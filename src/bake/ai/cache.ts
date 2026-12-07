import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  type CollapseDossier,
  type GameBundle,
  type PublishedDiagnosis,
  PublishedDiagnosisSchema,
} from "../../shared/schemas.js";
import { DEFAULT_MAX_ATTEMPTS, diagnoseDossier, PROMPT_VERSION } from "./graph.js";
import { configureTracing, type StructuredDiagnosisRunner } from "./providers.js";
import { buildFallbackClaims, validateModelDiagnosis } from "./validators.js";

export const DEFAULT_MAX_AI_CALLS = 50;
export const MAX_REFUSAL_ATTEMPTS = 2;

/** JSON with object keys sorted recursively, so equal values always serialize identically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function computeDossierSha256(dossier: CollapseDossier): string {
  return createHash("sha256").update(canonicalJson(dossier)).digest("hex");
}

export interface DiagnosisCacheKey {
  gameId: string;
  dossierSha256: string;
  metricVersion: string;
  promptVersion: string;
  schemaVersion: number;
  /** `<provider>:<modelId>` */
  providerModel: string;
}

export const diagnosisCacheKey = (key: DiagnosisCacheKey): string => canonicalJson(key);

const DiagnosisCacheSchema = z.record(z.string(), PublishedDiagnosisSchema);
export type DiagnosisCache = Record<string, PublishedDiagnosis>;

export async function loadDiagnosisCache(path: string): Promise<DiagnosisCache> {
  try {
    return DiagnosisCacheSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function saveDiagnosisCache(path: string, cache: DiagnosisCache): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  await writeFile(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

/** Rebuilds cache entries from previously published bundles (clean CI runners start with no cache file). */
export function seedCacheFromBundles(
  bundles: readonly GameBundle[],
  { promptVersion = PROMPT_VERSION, schemaVersion }: { promptVersion?: string; schemaVersion: number },
): DiagnosisCache {
  const cache: DiagnosisCache = {};
  for (const bundle of bundles) {
    if (bundle.schemaVersion !== schemaVersion) continue;
    const dossierSha256 = computeDossierSha256(bundle.dossier);
    for (const diagnosis of bundle.diagnoses) {
      if (diagnosis.promptVersion !== promptVersion) continue;
      const key = diagnosisCacheKey({
        gameId: bundle.gameId,
        dossierSha256,
        metricVersion: bundle.dossier.metricVersion,
        promptVersion,
        schemaVersion,
        providerModel: `${diagnosis.provider}:${diagnosis.modelId}`,
      });
      cache[key] = diagnosis;
    }
  }
  return cache;
}

/** Cached entries worth another AI attempt: outages, deferrals, and refusals below the cap. */
export function shouldRetry(entry: PublishedDiagnosis): boolean {
  return (
    entry.fallbackReason === "PROVIDER_ERROR" ||
    entry.fallbackReason === "BUDGET_DEFERRED" ||
    (entry.fallbackReason === "PROVIDER_REFUSAL" && entry.refusalAttempts < MAX_REFUSAL_ATTEMPTS)
  );
}

export interface AiBudget {
  maxAiCalls: number;
  callsUsed: number;
}

export interface DiagnoseGameOptions {
  runner: StructuredDiagnosisRunner;
  cache: DiagnosisCache;
  budget: AiBudget;
  noAi?: boolean;
  promptVersion?: string;
  maxAttempts?: number;
  timeoutMs?: number;
}

export interface GameDiagnosisResult {
  gameId: string;
  diagnosis: PublishedDiagnosis;
  aiCalls: number;
  cacheHit: boolean;
}

/** Diagnoses one bundle; spends AI calls only on collapse games with findings and a cache miss/retry. */
export async function diagnoseGameBundle(
  bundle: GameBundle,
  { runner, cache, budget, noAi = false, promptVersion = PROMPT_VERSION, maxAttempts, timeoutMs }: DiagnoseGameOptions,
): Promise<GameDiagnosisResult> {
  const { dossier, gameId } = bundle;
  const playActionNumbers = bundle.plays.map((p) => p.actionNumber);
  const meta = { provider: runner.provider, modelId: runner.modelId, promptVersion };

  if (dossier.findings.length === 0) {
    const { diagnosis } = await diagnoseDossier({ dossier, runner, promptVersion });
    return { gameId, diagnosis, aiCalls: 0, cacheHit: false };
  }
  if (!bundle.collapseWindow.collapseDetected) {
    // Findings without a detected collapse: deterministic cards, no AI spend.
    const claims = buildFallbackClaims(null, dossier, playActionNumbers);
    const diagnosis = PublishedDiagnosisSchema.parse({ status: "diagnosed", claims, ...meta, fallbackReason: null, refusalAttempts: 0 });
    return { gameId, diagnosis, aiCalls: 0, cacheHit: false };
  }

  const key = diagnosisCacheKey({
    gameId,
    dossierSha256: computeDossierSha256(dossier),
    metricVersion: dossier.metricVersion,
    promptVersion,
    schemaVersion: bundle.schemaVersion,
    providerModel: `${runner.provider}:${runner.modelId}`,
  });
  const rawCached = cache[key];
  const cached =
    rawCached &&
    rawCached.status === "diagnosed" &&
    validateModelDiagnosis({ claims: rawCached.claims }, dossier, playActionNumbers).valid
      ? rawCached
      : undefined;
  if (cached && !shouldRetry(cached)) return { gameId, diagnosis: cached, aiCalls: 0, cacheHit: true };

  const priorRefusalAttempts = cached?.refusalAttempts ?? 0;
  const remaining = budget.maxAiCalls - budget.callsUsed;
  if (noAi || remaining <= 0) {
    const claims = buildFallbackClaims(null, dossier, playActionNumbers);
    const diagnosis = PublishedDiagnosisSchema.parse({
      status: "diagnosed",
      claims,
      ...meta,
      fallbackReason: "BUDGET_DEFERRED",
      refusalAttempts: priorRefusalAttempts,
    });
    cache[key] = diagnosis;
    return { gameId, diagnosis, aiCalls: 0, cacheHit: false };
  }

  const requestedMaxAttempts = maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const { diagnosis: rawDiagnosis, attempts } = await diagnoseDossier({
    dossier,
    runner,
    playActionNumbers,
    playsByAction: new Map(bundle.plays.map((p) => [p.actionNumber, p])),
    priorRefusalAttempts,
    promptVersion,
    // Never let the repair attempt overshoot the run's budget.
    maxAttempts: Math.min(requestedMaxAttempts, remaining),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  // If budget cut off a permitted repair attempt, defer so the next run can retry.
  const diagnosis =
    rawDiagnosis.fallbackReason === "VALIDATION_EXHAUSTED" && attempts < requestedMaxAttempts
      ? PublishedDiagnosisSchema.parse({ ...rawDiagnosis, fallbackReason: "BUDGET_DEFERRED" })
      : rawDiagnosis;
  budget.callsUsed += attempts;
  cache[key] = diagnosis;
  return { gameId, diagnosis, aiCalls: attempts, cacheHit: false };
}

export interface BatchDiagnosisOptions extends Omit<DiagnoseGameOptions, "cache" | "budget"> {
  bundles: readonly GameBundle[];
  cachePath: string;
  maxAiCalls?: number;
  /** Previously published bundles used to seed keys missing from the cache file. */
  priorBundles?: readonly GameBundle[];
}

export async function runBatchDiagnosis({
  bundles,
  cachePath,
  maxAiCalls = DEFAULT_MAX_AI_CALLS,
  priorBundles = [],
  ...gameOptions
}: BatchDiagnosisOptions): Promise<{ results: GameDiagnosisResult[]; callsUsed: number }> {
  configureTracing();
  const promptVersion = gameOptions.promptVersion ?? PROMPT_VERSION;
  const seeded: DiagnosisCache = Object.assign(
    {},
    ...[...new Set(bundles.map((b) => b.schemaVersion))].map((schemaVersion) =>
      seedCacheFromBundles(priorBundles, { promptVersion, schemaVersion }),
    ),
  );
  const cache: DiagnosisCache = { ...seeded, ...(await loadDiagnosisCache(cachePath)) };
  const budget: AiBudget = { maxAiCalls, callsUsed: 0 };
  const results: GameDiagnosisResult[] = [];
  for (const bundle of bundles) {
    results.push(await diagnoseGameBundle(bundle, { ...gameOptions, cache, budget }));
  }
  await saveDiagnosisCache(cachePath, cache);
  return { results, callsUsed: budget.callsUsed };
}
