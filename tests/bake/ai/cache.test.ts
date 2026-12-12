import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRefusalError } from "@langchain/core/errors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeDossierSha256, diagnosisCacheKey, loadDiagnosisCache, runBatchDiagnosis, saveDiagnosisCache } from "../../../src/bake/ai/cache.js";
import { DEFAULT_MODELS } from "../../../src/bake/ai/providers.js";
import { SCRIPTED_DIAGNOSIS_MODELS } from "../../../src/shared/diagnosisProvenance.js";
import { type GameBundle, GameBundleSchema, GameIndexSchema, ManifestSchema } from "../../../src/shared/schemas.js";
import { FINDINGS, makeBundle, makeDossier, queueRunner } from "./helpers.js";

const VALID = { claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [101, 102] }] };

let dir: string;
let cachePath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clutch-court-ai-cache-"));
  cachePath = join(dir, "diagnosis-cache.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const batch = (
  bundles: GameBundle[],
  queue: unknown[],
  extra: { maxAiCalls?: number; noAi?: boolean; priorBundles?: GameBundle[]; path?: string; promptVersion?: string } = {},
) => {
  const runner = queueRunner(queue);
  const { path = cachePath, ...rest } = extra;
  return runBatchDiagnosis({ bundles, runner, cachePath: path, ...rest }).then((r) => ({ ...r, runner }));
};

describe("dossier hashing", () => {
  it("is independent of object key order", () => {
    const d = makeDossier();
    const reordered = { findings: d.findings, metricVersion: d.metricVersion, teamId: d.teamId, gameId: d.gameId };
    expect(computeDossierSha256(reordered)).toBe(computeDossierSha256(d));
    expect(computeDossierSha256(d)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("runBatchDiagnosis cache", () => {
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

    for (const provider of ["anthropic", "openai"] as const) {
      const scripted = flagship.diagnoses.find((diagnosis) => diagnosis.provider === provider)!;
      const runner = { ...queueRunner([{ claims: scripted.claims }], DEFAULT_MODELS[provider]), provider };
      const first = await runBatchDiagnosis({ bundles: [flagship], runner, priorBundles: bundles, cachePath });
      expect(first.callsUsed).toBe(1);
      expect(first.results[0]).toMatchObject({ cacheHit: false, diagnosis: { provider, modelId: DEFAULT_MODELS[provider], fallbackReason: null } });

      const second = await runBatchDiagnosis({ bundles: [flagship], runner, priorBundles: bundles, cachePath });
      expect(second.callsUsed).toBe(0);
      expect(second.results[0]).toMatchObject({ cacheHit: true, diagnosis: first.results[0]?.diagnosis });
    }
  });

  it("hits the dossier-hash cache on run 2 (0 calls), including from seeded bundles on a clean runner", async () => {
    const bundle = makeBundle();
    const run1 = await batch([bundle], [VALID]);
    expect(run1.callsUsed).toBe(1);
    expect(run1.results[0]?.diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: null, claims: VALID.claims });

    const run2 = await batch([bundle], []);
    expect(run2.callsUsed).toBe(0);
    expect(run2.runner.calls).toHaveLength(0);
    expect(run2.results[0]).toMatchObject({ cacheHit: true, diagnosis: run1.results[0]?.diagnosis });

    // Clean runner: no cache file, restored from the previously published bundle.
    const firstDiagnosis = run1.results[0]?.diagnosis;
    if (!firstDiagnosis) throw new Error("run 1 produced no diagnosis");
    const published = { ...makeBundle(), diagnoses: [firstDiagnosis] };
    const clean = await batch([bundle], [], { priorBundles: [published], path: join(dir, "fresh", "cache.json") });
    expect(clean.callsUsed).toBe(0);
    expect(clean.results[0]?.cacheHit).toBe(true);
  });

  it("invalidates on dossier change and makes a fresh call", async () => {
    await batch([makeBundle()], [VALID]);
    const [rim, ...rest] = FINDINGS;
    if (!rim || rim.metric.kind !== "rate") throw new Error("fixture");
    const changed = makeBundle({
      dossier: makeDossier([{ ...rim, metric: { ...rim.metric, window: { numerator: 3, denominator: 10, value: 0.3 } } }, ...rest]),
    });
    const run2 = await batch([changed], [VALID]);
    expect(run2.callsUsed).toBe(1);
    expect(run2.results[0]?.cacheHit).toBe(false);
    expect(Object.keys(await loadDiagnosisCache(cachePath))).toHaveLength(2);
  });

  it("defers games past --max-ai-calls as BUDGET_DEFERRED and backfills them on run 2", async () => {
    const a = makeBundle({ gameId: "0022600101" });
    const b = makeBundle({ gameId: "0022600102" });
    const run1 = await batch([a, b], [VALID], { maxAiCalls: 1 });
    expect(run1.callsUsed).toBe(1);
    expect(run1.results.map((r) => r.diagnosis.fallbackReason)).toEqual([null, "BUDGET_DEFERRED"]);
    expect(run1.results[1]?.aiCalls).toBe(0);

    const run2 = await batch([a, b], [VALID]);
    expect(run2.callsUsed).toBe(1);
    expect(run2.results.map((r) => [r.cacheHit, r.aiCalls, r.diagnosis.fallbackReason])).toEqual([
      [true, 0, null],
      [false, 1, null],
    ]);
  });

  it("--no-ai defers without calling the provider", async () => {
    const run = await batch([makeBundle()], [VALID], { noAi: true });
    expect(run.runner.calls).toHaveLength(0);
    expect(run.results[0]?.diagnosis.fallbackReason).toBe("BUDGET_DEFERRED");
  });

  it("retries PROVIDER_ERROR entries on run 2", async () => {
    const run1 = await batch([makeBundle()], [new Error("503 Service Unavailable")]);
    expect(run1.results[0]?.diagnosis.fallbackReason).toBe("PROVIDER_ERROR");
    const run2 = await batch([makeBundle()], [VALID]);
    expect(run2.callsUsed).toBe(1);
    expect(run2.results[0]?.diagnosis.fallbackReason).toBeNull();
  });

  it("retries PROVIDER_REFUSAL while refusalAttempts < 2, then stops on run 3", async () => {
    const refusal = () => new ModelRefusalError("refused");
    const run1 = await batch([makeBundle()], [refusal()]);
    expect(run1.results[0]?.diagnosis).toMatchObject({ fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 1 });

    const run2 = await batch([makeBundle()], [refusal()]);
    expect(run2.callsUsed).toBe(1);
    expect(run2.results[0]?.diagnosis).toMatchObject({ fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 2 });

    const run3 = await batch([makeBundle()], [VALID]);
    expect(run3.callsUsed).toBe(0);
    expect(run3.runner.calls).toHaveLength(0);
    expect(run3.results[0]).toMatchObject({ cacheHit: true, diagnosis: { fallbackReason: "PROVIDER_REFUSAL", refusalAttempts: 2 } });
  });

  it("spends no AI calls on zero-finding or non-collapse games", async () => {
    const empty = makeBundle({ gameId: "0022600103", dossier: makeDossier([]) });
    const noCollapse = makeBundle({ gameId: "0022600104", collapseDetected: false });
    const run = await batch([empty, noCollapse], [VALID]);
    expect(run.callsUsed).toBe(0);
    expect(run.runner.calls).toHaveLength(0);
    expect(run.results[0]?.diagnosis).toMatchObject({ status: "insufficient_evidence", claims: [] });
    expect(run.results[1]?.diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: null });
  });

  it("marks a budget-truncated repair as BUDGET_DEFERRED so the next run retries", async () => {
    const invalid = { claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [999] }] };
    const run1 = await batch([makeBundle()], [invalid], { maxAiCalls: 1 });
    expect(run1.callsUsed).toBe(1);
    expect(run1.results[0]?.diagnosis.fallbackReason).toBe("BUDGET_DEFERRED");

    const run2 = await batch([makeBundle()], [VALID]);
    expect(run2.callsUsed).toBe(1);
    expect(run2.results[0]).toMatchObject({ cacheHit: false, diagnosis: { fallbackReason: null, claims: VALID.claims } });
  });

  it("does not seed prior bundles whose promptVersion is missing or differs from the current promptVersion", async () => {
    const bundle = makeBundle();
    const runV1 = await batch([bundle], [VALID], { promptVersion: "v1" });
    const v1Diagnosis = runV1.results[0]?.diagnosis;
    if (!v1Diagnosis) throw new Error("run 1 produced no diagnosis");

    const publishedV1 = { ...makeBundle(), diagnoses: [v1Diagnosis] };
    const runV2 = await batch([bundle], [VALID], {
      priorBundles: [publishedV1],
      promptVersion: "v2",
      path: join(dir, "clean-v2", "cache.json"),
    });
    expect(runV2.callsUsed).toBe(1);
    expect(runV2.results[0]?.cacheHit).toBe(false);
    expect(runV2.results[0]?.diagnosis.promptVersion).toBe("v2");

    const { promptVersion: _omitted, ...legacyDiagnosis } = v1Diagnosis;
    const publishedLegacy = { ...makeBundle(), diagnoses: [legacyDiagnosis] };
    const runLegacy = await batch([bundle], [VALID], {
      priorBundles: [publishedLegacy],
      promptVersion: "v1",
      path: join(dir, "clean-legacy", "cache.json"),
    });
    expect(runLegacy.callsUsed).toBe(1);
    expect(runLegacy.results[0]?.cacheHit).toBe(false);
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
    await saveDiagnosisCache(cachePath, {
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

    const run = await batch([bundle], [VALID]);
    expect(run.callsUsed).toBe(1);
    expect(run.results[0]).toMatchObject({ cacheHit: false, diagnosis: { fallbackReason: null, claims: VALID.claims } });
  });
});
