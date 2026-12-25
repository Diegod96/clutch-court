import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRefusalError } from "@langchain/core/errors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeDossierSha256,
  type DiagnosisCache,
  diagnoseGameBundle,
  diagnosisCacheKey,
  loadDiagnosisCache,
  saveDiagnosisCache,
  seedCacheFromBundles,
} from "../../../src/bake/ai/cache.js";
import { DEFAULT_MODELS } from "../../../src/bake/ai/providers.js";
import { SCRIPTED_DIAGNOSIS_MODELS } from "../../../src/shared/diagnosisProvenance.js";
import { type GameBundle, GameBundleSchema, GameIndexSchema, ManifestSchema } from "../../../src/shared/schemas.js";
import { FINDINGS, makeBundle, makeDossier, queueRunner } from "./helpers.js";

const VALID = { claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [101, 102] }] };

let dir: string;
let cachePath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clutch-court-ai-cache-"));
  cachePath = join(dir, "fresh", "diagnosis-cache.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Round-trips the cache through disk, as between two nightly bakes. */
const persisted = async (cache: DiagnosisCache) => {
  await saveDiagnosisCache(cachePath, cache);
  return loadDiagnosisCache(cachePath);
};

/** One `diagnoseGameBundle` call with its own offline runner and budget. */
const diagnose = async (
  bundle: GameBundle,
  queue: unknown[],
  cache: DiagnosisCache,
  { maxAiCalls = 50, ...options }: { maxAiCalls?: number; noAi?: boolean; promptVersion?: string } = {},
) => {
  const runner = queueRunner(queue);
  const budget = { maxAiCalls, callsUsed: 0 };
  const result = await diagnoseGameBundle(bundle, { runner, cache, budget, ...options });
  return { ...result, callsUsed: budget.callsUsed, runner };
};

describe("dossier hashing", () => {
  it("is independent of object key order", () => {
    const d = makeDossier();
    const reordered = { findings: d.findings, metricVersion: d.metricVersion, teamId: d.teamId, gameId: d.gameId };
    expect(computeDossierSha256(reordered)).toBe(computeDossierSha256(d));
    expect(computeDossierSha256(d)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("diagnosis cache", () => {
  it("keeps published web fixture diagnoses separate from both real provider cache keys", async () => {
    const readJson = async (url: URL): Promise<unknown> => JSON.parse(await readFile(url, "utf8"));
    const manifestUrl = new URL("../../../public/manifest.json", import.meta.url);
    const { revision } = ManifestSchema.parse(await readJson(manifestUrl));
    const revisionUrl = new URL(`revisions/${revision}/`, manifestUrl);
    const { games } = GameIndexSchema.parse(await readJson(new URL("index.json", revisionUrl)));
    const bundles = await Promise.all(games.map(async ({ gameId }) =>
      GameBundleSchema.parse(await readJson(new URL(`games/${gameId}.json`, revisionUrl))),
    ));
    for (const bundle of bundles) {
      expect(Object.fromEntries(bundle.diagnoses.map(({ provider, modelId }) => [provider, modelId]))).toEqual(SCRIPTED_DIAGNOSIS_MODELS);
    }
    const flagship = bundles.find((bundle) => bundle.gameId === "0022600110")!;

    let cache = seedCacheFromBundles(bundles, { schemaVersion: flagship.schemaVersion });
    for (const provider of ["anthropic", "openai"] as const) {
      const scripted = flagship.diagnoses.find((diagnosis) => diagnosis.provider === provider)!;
      const runner = { ...queueRunner([{ claims: scripted.claims }], DEFAULT_MODELS[provider]), provider };
      const firstBudget = { maxAiCalls: 50, callsUsed: 0 };
      const first = await diagnoseGameBundle(flagship, { runner, cache, budget: firstBudget });
      expect(firstBudget.callsUsed).toBe(1);
      expect(first).toMatchObject({ cacheHit: false, diagnosis: { provider, modelId: DEFAULT_MODELS[provider], fallbackReason: null } });

      cache = await persisted(cache);
      const secondBudget = { maxAiCalls: 50, callsUsed: 0 };
      const second = await diagnoseGameBundle(flagship, { runner, cache, budget: secondBudget });
      expect(secondBudget.callsUsed).toBe(0);
      expect(second).toMatchObject({ cacheHit: true, diagnosis: first.diagnosis });
    }
  });

  it("hits the dossier-hash cache on run 2 (0 calls), including from seeded bundles on a clean runner", async () => {
    const bundle = makeBundle();
    const cache = await loadDiagnosisCache(cachePath);
    expect(cache).toEqual({});
    const run1 = await diagnose(bundle, [VALID], cache);
    expect(run1.callsUsed).toBe(1);
    expect(run1.diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: null, claims: VALID.claims });

    const run2 = await diagnose(bundle, [], await persisted(cache));
    expect(run2.callsUsed).toBe(0);
    expect(run2.runner.calls).toHaveLength(0);
    expect(run2).toMatchObject({ cacheHit: true, diagnosis: run1.diagnosis });

    // Clean runner: no cache file, restored from the previously published bundle.
    const published = { ...makeBundle(), diagnoses: [run1.diagnosis] };
    const clean = await diagnose(bundle, [], seedCacheFromBundles([published], { schemaVersion: bundle.schemaVersion }));
    expect(clean.callsUsed).toBe(0);
    expect(clean.cacheHit).toBe(true);
  });

  it("invalidates on dossier change and makes a fresh call", async () => {
    const cache: DiagnosisCache = {};
    await diagnose(makeBundle(), [VALID], cache);
    const [rim, ...rest] = FINDINGS;
    if (!rim || rim.metric.kind !== "rate") throw new Error("fixture");
    const changed = makeBundle({
      dossier: makeDossier([{ ...rim, metric: { ...rim.metric, window: { numerator: 3, denominator: 10, value: 0.3 } } }, ...rest]),
    });
    const reloaded = await persisted(cache);
    const run2 = await diagnose(changed, [VALID], reloaded);
    expect(run2.callsUsed).toBe(1);
    expect(run2.cacheHit).toBe(false);
    expect(Object.keys(await persisted(reloaded))).toHaveLength(2);
  });

  it("defers games past --max-ai-calls as BUDGET_DEFERRED and backfills them on run 2", async () => {
    const a = makeBundle({ gameId: "0022600101" });
    const b = makeBundle({ gameId: "0022600102" });
    const cache: DiagnosisCache = {};
    const budget = { maxAiCalls: 1, callsUsed: 0 };
    const runner = queueRunner([VALID]);
    const run1 = [
      await diagnoseGameBundle(a, { runner, cache, budget }),
      await diagnoseGameBundle(b, { runner, cache, budget }),
    ];
    expect(budget.callsUsed).toBe(1);
    expect(run1.map((r) => r.diagnosis.fallbackReason)).toEqual([null, "BUDGET_DEFERRED"]);
    expect(run1[1]?.aiCalls).toBe(0);

    const reloaded = await persisted(cache);
    const run2 = [await diagnose(a, [], reloaded), await diagnose(b, [VALID], reloaded)];
    expect(run2.map((r) => r.callsUsed)).toEqual([0, 1]);
    expect(run2.map((r) => [r.cacheHit, r.aiCalls, r.diagnosis.fallbackReason])).toEqual([
      [true, 0, null],
      [false, 1, null],
    ]);
  });

  it("--no-ai defers without calling the provider", async () => {
    const run = await diagnose(makeBundle(), [VALID], {}, { noAi: true });
    expect(run.runner.calls).toHaveLength(0);
    expect(run.diagnosis.fallbackReason).toBe("BUDGET_DEFERRED");
  });

  it("retries PROVIDER_ERROR entries on run 2", async () => {
    const cache: DiagnosisCache = {};
    const run1 = await diagnose(makeBundle(), [new Error("503 Service Unavailable")], cache);
    expect(run1.diagnosis.fallbackReason).toBe("PROVIDER_ERROR");
    const run2 = await diagnose(makeBundle(), [VALID], await persisted(cache));
    expect(run2.callsUsed).toBe(1);
    expect(run2.diagnosis.fallbackReason).toBeNull();
  });

  it("retries PROVIDER_REFUSAL while refusalAttempts < 2, then stops on run 3", async () => {
    const refusal = () => new ModelRefusalError("refused");
    const cache: DiagnosisCache = {};
    const run1 = await diagnose(makeBundle(), [refusal()], cache);
    expect(run1.diagnosis).toMatchObject({ fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 1 });

    const second = await persisted(cache);
    const run2 = await diagnose(makeBundle(), [refusal()], second);
    expect(run2.callsUsed).toBe(1);
    expect(run2.diagnosis).toMatchObject({ fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 2 });

    const run3 = await diagnose(makeBundle(), [VALID], await persisted(second));
    expect(run3.callsUsed).toBe(0);
    expect(run3.runner.calls).toHaveLength(0);
    expect(run3).toMatchObject({ cacheHit: true, diagnosis: { fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 2 } });
  });

  it("spends no AI calls on zero-finding or non-collapse games", async () => {
    const empty = makeBundle({ gameId: "0022600103", dossier: makeDossier([]) });
    const noCollapse = makeBundle({ gameId: "0022600104", collapseDetected: false });
    const runs = [await diagnose(empty, [VALID], {}), await diagnose(noCollapse, [VALID], {})];
    expect(runs.map((r) => r.callsUsed)).toEqual([0, 0]);
    expect(runs.flatMap((r) => r.runner.calls)).toHaveLength(0);
    expect(runs[0]?.diagnosis).toMatchObject({ status: "insufficient_evidence", claims: [] });
    expect(runs[1]?.diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: null });
  });

  it("marks a budget-truncated repair as BUDGET_DEFERRED so the next run retries", async () => {
    const invalid = { claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [999] }] };
    const cache: DiagnosisCache = {};
    const run1 = await diagnose(makeBundle(), [invalid], cache, { maxAiCalls: 1 });
    expect(run1.callsUsed).toBe(1);
    expect(run1.diagnosis.fallbackReason).toBe("BUDGET_DEFERRED");

    const run2 = await diagnose(makeBundle(), [VALID], await persisted(cache));
    expect(run2.callsUsed).toBe(1);
    expect(run2).toMatchObject({ cacheHit: false, diagnosis: { fallbackReason: null, claims: VALID.claims } });
  });

  it("does not seed prior bundles whose promptVersion is missing or differs from the current promptVersion", async () => {
    const bundle = makeBundle();
    const { schemaVersion } = bundle;
    const { diagnosis: v1Diagnosis } = await diagnose(bundle, [VALID], {}, { promptVersion: "v1" });

    const publishedV1 = { ...makeBundle(), diagnoses: [v1Diagnosis] };
    const seededV2 = seedCacheFromBundles([publishedV1], { promptVersion: "v2", schemaVersion });
    const runV2 = await diagnose(bundle, [VALID], seededV2, { promptVersion: "v2" });
    expect(runV2.callsUsed).toBe(1);
    expect(runV2.cacheHit).toBe(false);
    expect(runV2.diagnosis.promptVersion).toBe("v2");

    const { promptVersion: _omitted, ...legacyDiagnosis } = v1Diagnosis;
    const publishedLegacy = { ...makeBundle(), diagnoses: [legacyDiagnosis] };
    const seededLegacy = seedCacheFromBundles([publishedLegacy], { promptVersion: "v1", schemaVersion });
    const runLegacy = await diagnose(bundle, [VALID], seededLegacy, { promptVersion: "v1" });
    expect(runLegacy.callsUsed).toBe(1);
    expect(runLegacy.cacheHit).toBe(false);
  });

  it("treats a schema-valid cache entry with ineligible or unknown play citations as a miss", async () => {
    const bundle = makeBundle();
    const key = diagnosisCacheKey({
      gameId: bundle.gameId,
      dossierSha256: computeDossierSha256(bundle.dossier),
      metricVersion: bundle.dossier.metricVersion,
      promptVersion: "v1",
      schemaVersion: bundle.schemaVersion,
      providerModel: "anthropic:fake-model",
    });
    const cache = await persisted({
      [key]: {
        status: "diagnosed",
        claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [999] }],
        provider: "anthropic",
        modelId: "fake-model",
        promptVersion: "v1",
        fallbackReason: null,
        refusalAttempts: 0,
      },
    });

    const run = await diagnose(bundle, [VALID], cache);
    expect(run.callsUsed).toBe(1);
    expect(run).toMatchObject({ cacheHit: false, diagnosis: { fallbackReason: null, claims: VALID.claims } });
  });
});
