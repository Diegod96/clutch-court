import { ModelRefusalError } from "@langchain/core/errors";
import { describe, expect, it } from "vitest";
import { buildDiagnosisGraph, diagnoseDossier } from "../../../src/bake/ai/graph.js";
import { PublishedDiagnosisSchema } from "../../../src/shared/schemas.js";
import { makeDossier, messageText, PLAY_ACTIONS, queueRunner } from "./helpers.js";

const dossier = makeDossier();
const claim = (findingId: string, templateId: string, exampleActionNumbers: number[]) => ({
  findingId,
  templateId,
  exampleActionNumbers,
});
const VALID = {
  claims: [claim("rim_share_drop", "primary_driver", [101, 102]), claim("turnover_spike", "compounding_factor", [110])],
};
/** Full deterministic fallback for FINDINGS: first 4 findings, primary_driver (or first allowed), top 3 actions. */
const FULL_FALLBACK = [
  claim("rim_share_drop", "primary_driver", [101, 102, 103]),
  claim("midrange_surge", "compounding_factor", [105, 106]),
  claim("three_point_cold_spell", "primary_driver", [107, 108, 109]),
  claim("turnover_spike", "primary_driver", [110, 111]),
];

/** Runs the compiled graph, returning final state plus the node visit order. */
async function trace(queue: unknown[]) {
  const runner = queueRunner(queue);
  const graph = buildDiagnosisGraph({ runner });
  const nodes: string[] = [];
  let final: Awaited<ReturnType<typeof graph.invoke>> | undefined;
  const stream = await graph.stream({ dossier, playActionNumbers: PLAY_ACTIONS }, { streamMode: ["updates", "values"] });
  for await (const [mode, chunk] of stream) {
    if (mode === "updates") nodes.push(...Object.keys(chunk));
    else final = chunk;
  }
  if (!final) throw new Error("graph produced no state");
  return { runner, nodes, final };
}

describe("diagnoseDossier runner queue matrix", () => {
  it("1. zero findings short-circuits to insufficient_evidence with 0 calls", async () => {
    const runner = queueRunner([VALID]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier: makeDossier([]), runner });
    expect(runner.calls).toHaveLength(0);
    expect(attempts).toBe(0);
    expect(diagnosis).toEqual({
      status: "insufficient_evidence",
      claims: [],
      provider: "anthropic",
      modelId: "fake-model",
      promptVersion: "v1",
      fallbackReason: null,
      refusalAttempts: 0,
    });
  });

  it("2. clean happy path publishes in 1 call", async () => {
    const runner = queueRunner([VALID]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner, playActionNumbers: PLAY_ACTIONS });
    expect(runner.calls).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(diagnosis).toEqual({
      status: "diagnosed",
      claims: VALID.claims,
      provider: "anthropic",
      modelId: "fake-model",
      promptVersion: "v1",
      fallbackReason: null,
      refusalAttempts: 0,
    });
    expect(PublishedDiagnosisSchema.parse(diagnosis)).toEqual(diagnosis);
  });

  it("3a. schema parse failure is repaired on attempt 2 and the repair message names it", async () => {
    const runner = queueRunner([{ claims: "not-an-array" }, VALID]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner });
    expect(attempts).toBe(2);
    expect(diagnosis.fallbackReason).toBeNull();
    expect(diagnosis.claims).toEqual(VALID.claims);
    expect(runner.calls[0]).toHaveLength(2);
    expect(runner.calls[1]).toHaveLength(3);
    expect(messageText(runner.calls[1]?.[2])).toContain("SCHEMA_PARSE_FAILED");
  });

  it("3b. invalid citation is repaired on attempt 2 and the repair message lists the violation", async () => {
    const bad = { claims: [claim("rim_share_drop", "primary_driver", [101, 999])] };
    const runner = queueRunner([bad, VALID]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner, playActionNumbers: PLAY_ACTIONS });
    expect(attempts).toBe(2);
    expect(diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: null, claims: VALID.claims });
    const repair = messageText(runner.calls[1]?.[2]);
    expect(repair).toContain("ACTION_NOT_ELIGIBLE");
    expect(repair).toContain("999");
  });

  it("4a. unknown findingId / unapproved templateId is repaired on attempt 2", async () => {
    const bad = { claims: [claim("bench_mob", "primary_driver", [101]), claim("midrange_surge", "primary_driver", [105])] };
    const runner = queueRunner([bad, VALID]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner });
    expect(attempts).toBe(2);
    expect(diagnosis.claims).toEqual(VALID.claims);
    const repair = messageText(runner.calls[1]?.[2]);
    expect(repair).toContain("UNKNOWN_FINDING");
    expect(repair).toContain("TEMPLATE_NOT_ALLOWED");
  });

  it("4b. persistent invalid output keeps valid claims and replaces only failing slots", async () => {
    const bad = {
      claims: [
        claim("lineup_stint_swing", "turning_point", [113]),
        claim("bench_mob", "primary_driver", [101]),
        claim("assist_rate_drop", "compounding_factor", [112]),
      ],
    };
    const runner = queueRunner([bad, bad]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner, playActionNumbers: PLAY_ACTIONS });
    expect(attempts).toBe(2);
    expect(diagnosis).toMatchObject({ status: "diagnosed", fallbackReason: "VALIDATION_EXHAUSTED", refusalAttempts: 0 });
    expect(diagnosis.claims).toEqual([
      claim("lineup_stint_swing", "turning_point", [113]),
      claim("rim_share_drop", "primary_driver", [101, 102, 103]),
      claim("assist_rate_drop", "compounding_factor", [112]),
    ]);
  });

  it("5. PROVIDER_ERROR after an invalid attempt-1 candidate goes straight to fallback with the candidate cleared", async () => {
    const partial = { claims: [claim("midrange_surge", "turning_point", [105]), claim("rim_share_drop", "primary_driver", [999])] };
    const { runner, nodes, final } = await trace([partial, new Error("503 Service Unavailable")]);
    expect(runner.calls).toHaveLength(2);
    expect(nodes).toEqual(["generate_claims", "validate_claims", "generate_claims", "deterministic_fallback"]);
    expect(final.candidate).toBeNull();
    expect(final.providerOutcome).toBe("PROVIDER_ERROR");
    expect(final.fallbackReason).toBe("PROVIDER_ERROR");
    // Full deterministic fallback: the stale attempt-1 "turning_point" claim did not leak.
    expect(final.finalDiagnosis).toMatchObject({ status: "diagnosed", fallbackReason: "PROVIDER_ERROR", claims: FULL_FALLBACK });
  });

  it("6. PROVIDER_REFUSAL goes straight to fallback and counts the refusal", async () => {
    const { runner, nodes, final } = await trace([new ModelRefusalError("refused")]);
    expect(runner.calls).toHaveLength(1);
    expect(nodes).toEqual(["generate_claims", "deterministic_fallback"]);
    expect(final.candidate).toBeNull();
    expect(final.refusalAttempts).toBe(1);
    expect(final.finalDiagnosis).toMatchObject({
      status: "diagnosed",
      fallbackReason: "PROVIDER_REFUSAL",
      refusalAttempts: 1,
      claims: FULL_FALLBACK,
    });
  });

  it("exhausted schema parse failures fall back to the full deterministic cards", async () => {
    const runner = queueRunner([{ nope: true }, { nope: true }]);
    const { diagnosis, attempts } = await diagnoseDossier({ dossier, runner, playActionNumbers: PLAY_ACTIONS });
    expect(attempts).toBe(2);
    expect(diagnosis).toMatchObject({ fallbackReason: "VALIDATION_EXHAUSTED", claims: FULL_FALLBACK });
  });

  it("retains valid claims even when an overlong response starts with four invalid claims", async () => {
    const overlong = {
      claims: [
        claim("bench_1", "primary_driver", [101]),
        claim("bench_2", "primary_driver", [101]),
        claim("bench_3", "primary_driver", [101]),
        claim("bench_4", "primary_driver", [101]),
        claim("lineup_stint_swing", "turning_point", [113]),
        claim("assist_rate_drop", "compounding_factor", [112]),
      ],
    };
    const runner = queueRunner([overlong, overlong]);
    const { diagnosis } = await diagnoseDossier({ dossier, runner, playActionNumbers: PLAY_ACTIONS });
    expect(diagnosis.fallbackReason).toBe("VALIDATION_EXHAUSTED");
    expect(diagnosis.claims).toEqual([
      claim("lineup_stint_swing", "turning_point", [113]),
      claim("assist_rate_drop", "compounding_factor", [112]),
      claim("rim_share_drop", "primary_driver", [101, 102, 103]),
      claim("midrange_surge", "compounding_factor", [105, 106]),
    ]);
  });

  it("enforces the tracing gate on standalone diagnoseDossier and buildDiagnosisGraph invoke/stream calls", async () => {
    const prev = process.env.LANGCHAIN_TRACING_V2;
    try {
      process.env.LANGCHAIN_TRACING_V2 = "true";
      await diagnoseDossier({ dossier, runner: queueRunner([VALID]), playActionNumbers: PLAY_ACTIONS });
      expect(process.env.LANGCHAIN_TRACING_V2).toBe("false");

      const graph = buildDiagnosisGraph({ runner: queueRunner([VALID, VALID]) });
      process.env.LANGCHAIN_TRACING_V2 = "true";
      await graph.invoke({ dossier, playActionNumbers: PLAY_ACTIONS });
      expect(process.env.LANGCHAIN_TRACING_V2).toBe("false");

      process.env.LANGCHAIN_TRACING_V2 = "true";
      for await (const _chunk of await graph.stream({ dossier, playActionNumbers: PLAY_ACTIONS })) {
        // drain stream
      }
      expect(process.env.LANGCHAIN_TRACING_V2).toBe("false");
    } finally {
      if (prev === undefined) delete process.env.LANGCHAIN_TRACING_V2;
      else process.env.LANGCHAIN_TRACING_V2 = prev;
    }
  });
});
