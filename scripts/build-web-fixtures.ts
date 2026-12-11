// 100% offline, deterministic: bake the committed Parquet fixtures into the static web bundle
// (public/manifest.json + public/revisions/<rev>/{index.json, games/<gameId>.json}) through the real
// DuckDB bake (`runBake`) and the real LangGraph diagnostician, driven by two scripted offline runners.
// Run: pnpm fixtures:web
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseMessage } from "@langchain/core/messages";
import type { StructuredDiagnosisRunner } from "../src/bake/ai/providers.js";
import { runBake } from "../src/bake/cli.js";
import { REPO_ROOT } from "../src/bake/sources.js";
import { SCRIPTED_DIAGNOSIS_MODELS } from "../src/shared/diagnosisProvenance.js";
import type { FindingId, Provider, TemplateId } from "../src/shared/schemas.js";

const FIXTURE_DIRS = [
  "fixtures/flagship-collapse",
  "fixtures/boundary-peak7",
  "fixtures/control-game",
  "fixtures/synthetic-anomalies/duplicate-player-stint",
];

/** Scripted claim order + template per provider, so the Claude and GPT tabs visibly differ. */
const SCRIPTS: Record<Provider, readonly [FindingId, TemplateId][]> = {
  anthropic: [
    ["rim_share_drop", "primary_driver"],
    ["three_point_cold_spell", "compounding_factor"],
    ["assist_rate_drop", "compounding_factor"],
    ["lineup_stint_swing", "turning_point"],
  ],
  openai: [
    ["three_point_cold_spell", "primary_driver"],
    ["rim_share_drop", "compounding_factor"],
    ["lineup_stint_swing", "turning_point"],
    ["assist_rate_drop", "compounding_factor"],
  ],
};

interface PromptFinding {
  findingId: string;
  allowedTemplateIds: string[];
  eligibleActionNumbers: number[];
}

/** Offline runner: parses the dossier JSON from the prompt (graph.ts `buildMessages`) and returns scripted claims. */
function scriptedRunner(provider: Provider): StructuredDiagnosisRunner {
  return {
    provider,
    modelId: SCRIPTED_DIAGNOSIS_MODELS[provider],
    async invoke(messages: BaseMessage[]) {
      const { findings } = JSON.parse(String(messages[1]?.content)) as { findings: PromptFinding[] };
      const byId = new Map(findings.map((f) => [f.findingId, f]));
      const claims = SCRIPTS[provider].flatMap(([findingId, templateId]) => {
        const f = byId.get(findingId);
        if (!f) return [];
        if (!f.allowedTemplateIds.includes(templateId)) throw new Error(`${findingId}: template ${templateId} not allowed`);
        // Anthropic cites the first eligible plays, OpenAI the last ones (distinct, 1..3).
        const n = Math.min(3, f.eligibleActionNumbers.length);
        const picks = provider === "anthropic" ? f.eligibleActionNumbers.slice(0, n) : f.eligibleActionNumbers.slice(-n);
        return [{ findingId, templateId, exampleActionNumbers: picks }];
      });
      return { claims };
    },
  };
}

async function main() {
  const { checkedAtUtc } = JSON.parse(await readFile(join(REPO_ROOT, "fixtures", "SOURCE.json"), "utf8")) as { checkedAtUtc: string };
  const publicDir = join(REPO_ROOT, "public");
  // Single clean revision: no carry-forward of whatever was committed before.
  await rm(join(publicDir, "manifest.json"), { force: true });
  await rm(join(publicDir, "revisions"), { recursive: true, force: true });

  const cacheDir = await mkdtemp(join(tmpdir(), "clutchcourt-web-fixtures-"));
  try {
    const r = await runBake({
      mode: "fixtures",
      fixtureDirs: FIXTURE_DIRS,
      outDir: "public",
      now: () => new Date(checkedAtUtc),
      aiCachePath: join(cacheDir, "diagnoses.json"),
      aiRunners: [scriptedRunner("anthropic"), scriptedRunner("openai")],
    });
    for (const e of r.index.games) {
      console.log(
        `${e.gameId} ${e.away.tricode}@${e.home.tricode} ${e.finalScoreAway}-${e.finalScoreHome} peakQ4=${e.peakQ4Lead} collapse=${e.collapseDetected} findings=${e.findingCount}`,
      );
    }
    console.log(`wrote public/manifest.json + public/revisions/${r.revision}/ (previous ${r.previousRevision ?? "none"}, ${r.aiCallsUsed} scripted responses)`);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

await main();
