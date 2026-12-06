import { type BaseMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { END, START, StateGraph, StateSchema } from "@langchain/langgraph";
import { z } from "zod";
import {
  CollapseDossierSchema,
  type CollapseDossier,
  type FallbackReason,
  type FoldedPlay,
  ModelDiagnosisSchema,
  type PublishedDiagnosis,
  PublishedDiagnosisSchema,
} from "../../shared/schemas.js";
import { classifyProviderError, configureTracing, type StructuredDiagnosisRunner } from "./providers.js";
import { buildFallbackClaims, MAX_CLAIMS, MAX_EXAMPLE_ACTIONS, validateModelDiagnosis } from "./validators.js";

export const PROMPT_VERSION = "v1";
export const DEFAULT_MAX_ATTEMPTS = 2;
export const DEFAULT_TIMEOUT_MS = 20_000;

type PlayText = Pick<FoldedPlay, "period" | "clock" | "description">;

const ViolationSchema = z.object({
  code: z.string(),
  message: z.string(),
  claimIndex: z.number().int().optional(),
});

export const DiagnosisState = new StateSchema({
  dossier: CollapseDossierSchema,
  playActionNumbers: z.array(z.number().int()).nullable().default(null),
  candidate: ModelDiagnosisSchema.nullable().default(null),
  /** Last-write-wins: each validation or parse failure replaces the previous list. */
  violations: z.array(ViolationSchema).default([]),
  attempts: z.number().int().default(0),
  providerOutcome: z.enum(["ok", "PROVIDER_ERROR", "PROVIDER_REFUSAL", "SCHEMA_PARSE_FAILED"]).nullable().default(null),
  fallbackReason: z.enum(["PROVIDER_ERROR", "PROVIDER_REFUSAL", "VALIDATION_EXHAUSTED"]).nullable().default(null),
  refusalAttempts: z.number().int().default(0),
  finalDiagnosis: PublishedDiagnosisSchema.nullable().default(null),
});
type State = typeof DiagnosisState.State;

const SYSTEM_PROMPT = [
  "You are a basketball analyst diagnosing why a team lost a fourth-quarter lead.",
  "You may ONLY select from the deterministic findings provided. Never invent findings, numbers, or plays.",
  `Return 1 to ${MAX_CLAIMS} claims ordered by importance. Each claim must:`,
  "- use a findingId from the dossier, at most once across all claims;",
  "- use a templateId from that finding's allowedTemplateIds;",
  `- cite 1 to ${MAX_EXAMPLE_ACTIONS} distinct exampleActionNumbers taken from that finding's eligibleActionNumbers.`,
  "Respond only through the structured output format.",
].join("\n");

export function buildMessages(
  state: Pick<State, "dossier" | "attempts" | "violations">,
  playsByAction?: ReadonlyMap<number, PlayText>,
): BaseMessage[] {
  const findings = state.dossier.findings.map((f) => ({
    findingId: f.findingId,
    window: f.window.label,
    metric: f.metric,
    allowedTemplateIds: f.allowedTemplateIds,
    eligibleActionNumbers: f.eligibleActionNumbers,
    ...(playsByAction
      ? {
          eligiblePlays: f.eligibleActionNumbers.flatMap((an) => {
            const p = playsByAction.get(an);
            return p ? [{ actionNumber: an, period: p.period, clock: p.clock, description: p.description }] : [];
          }),
        }
      : {}),
  }));
  const messages: BaseMessage[] = [
    new SystemMessage(SYSTEM_PROMPT),
    new HumanMessage(JSON.stringify({ gameId: state.dossier.gameId, teamId: state.dossier.teamId, findings }, null, 2)),
  ];
  if (state.attempts > 0) {
    messages.push(
      new HumanMessage(
        `Your previous diagnosis was rejected. Fix every violation below and return a complete corrected diagnosis.\n${JSON.stringify({ violations: state.violations }, null, 2)}`,
      ),
    );
  }
  return messages;
}

export interface DiagnosisGraphOptions {
  runner: StructuredDiagnosisRunner;
  playsByAction?: ReadonlyMap<number, PlayText>;
  promptVersion?: string;
  maxAttempts?: number;
  timeoutMs?: number;
}

export function buildDiagnosisGraph({
  runner,
  playsByAction,
  promptVersion = PROMPT_VERSION,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: DiagnosisGraphOptions) {
  const publish = (state: State, claims: PublishedDiagnosis["claims"], fallbackReason: FallbackReason | null) =>
    PublishedDiagnosisSchema.parse({
      status: "diagnosed",
      claims,
      provider: runner.provider,
      modelId: runner.modelId,
      promptVersion,
      fallbackReason,
      refusalAttempts: state.refusalAttempts,
    });

  const compiled = new StateGraph(DiagnosisState)
    .addNode("generate_claims", async (state) => {
      const attempts = state.attempts + 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`provider timed out after ${timeoutMs}ms`)), timeoutMs);
      try {
        const raw = await runner.invoke(buildMessages(state, playsByAction), { signal: controller.signal });
        const parsed = ModelDiagnosisSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            candidate: null,
            providerOutcome: "SCHEMA_PARSE_FAILED" as const,
            violations: [{ code: "SCHEMA_PARSE_FAILED", message: z.prettifyError(parsed.error) }],
            attempts,
          };
        }
        return { candidate: parsed.data, providerOutcome: "ok" as const, attempts };
      } catch (error) {
        const outcome = classifyProviderError(error);
        const message = error instanceof Error ? error.message : String(error);
        if (outcome === "SCHEMA_PARSE_FAILED") {
          return { candidate: null, providerOutcome: outcome, violations: [{ code: outcome, message }], attempts };
        }
        if (outcome === "PROVIDER_REFUSAL") {
          return { candidate: null, providerOutcome: outcome, attempts, refusalAttempts: state.refusalAttempts + 1 };
        }
        return { candidate: null, providerOutcome: outcome, attempts };
      } finally {
        clearTimeout(timer);
      }
    })
    .addNode("validate_claims", (state) => {
      if (!state.candidate) throw new Error("validate_claims reached without a candidate");
      const { violations, validClaims } = validateModelDiagnosis(state.candidate, state.dossier, state.playActionNumbers);
      if (violations.length > 0) return { violations };
      return { violations, fallbackReason: null, finalDiagnosis: publish(state, validClaims, null) };
    })
    .addNode("deterministic_fallback", (state) => {
      const fallbackReason =
        state.providerOutcome === "PROVIDER_ERROR" || state.providerOutcome === "PROVIDER_REFUSAL"
          ? state.providerOutcome
          : "VALIDATION_EXHAUSTED";
      const claims = buildFallbackClaims(state.candidate, state.dossier, state.playActionNumbers);
      return { fallbackReason, finalDiagnosis: publish(state, claims, fallbackReason) };
    })
    .addEdge(START, "generate_claims")
    .addConditionalEdges(
      "generate_claims",
      (state) => {
        if (state.providerOutcome === "PROVIDER_ERROR" || state.providerOutcome === "PROVIDER_REFUSAL") {
          return "deterministic_fallback";
        }
        if (state.providerOutcome === "SCHEMA_PARSE_FAILED") {
          return state.attempts < maxAttempts ? "generate_claims" : "deterministic_fallback";
        }
        return "validate_claims";
      },
      ["generate_claims", "validate_claims", "deterministic_fallback"],
    )
    .addConditionalEdges(
      "validate_claims",
      (state) => {
        if (state.finalDiagnosis) return END;
        return state.attempts < maxAttempts ? "generate_claims" : "deterministic_fallback";
      },
      ["generate_claims", "deterministic_fallback", END],
    )
    .addEdge("deterministic_fallback", END)
    .compile();

  return {
    invoke: ((...args: Parameters<typeof compiled.invoke>) => {
      configureTracing();
      return compiled.invoke(...args);
    }) as typeof compiled.invoke,
    stream: ((...args: Parameters<typeof compiled.stream>) => {
      configureTracing();
      return compiled.stream(...args);
    }) as typeof compiled.stream,
  };
}

export interface DiagnoseDossierInput extends DiagnosisGraphOptions {
  dossier: CollapseDossier;
  playActionNumbers?: readonly number[];
  priorRefusalAttempts?: number;
}

/** Runs the 3-node graph; `attempts` is the number of runner invocations made. */
export async function diagnoseDossier(
  input: DiagnoseDossierInput,
): Promise<{ diagnosis: PublishedDiagnosis; attempts: number }> {
  configureTracing();
  const { dossier, runner } = input;
  if (dossier.findings.length === 0) {
    const diagnosis = PublishedDiagnosisSchema.parse({
      status: "insufficient_evidence",
      claims: [],
      provider: runner.provider,
      modelId: runner.modelId,
      promptVersion: input.promptVersion ?? PROMPT_VERSION,
      fallbackReason: null,
      refusalAttempts: 0,
    });
    return { diagnosis, attempts: 0 };
  }
  const final = await buildDiagnosisGraph(input).invoke({
    dossier,
    playActionNumbers: input.playActionNumbers ? [...input.playActionNumbers] : null,
    refusalAttempts: input.priorRefusalAttempts ?? 0,
  });
  return { diagnosis: PublishedDiagnosisSchema.parse(final.finalDiagnosis), attempts: final.attempts };
}
