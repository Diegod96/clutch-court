import type { BaseMessage } from "@langchain/core/messages";
import type { StructuredDiagnosisRunner } from "../../../src/bake/ai/providers.js";
import {
  type CollapseDossier,
  type DossierFinding,
  type FoldedPlay,
  type GameBundle,
  GameBundleSchema,
} from "../../../src/shared/schemas.js";

export const GAME_ID = "0022600101";

const rate = (n: number, d: number, bn: number, bd: number, delta: number) => ({
  kind: "rate" as const,
  window: { numerator: n, denominator: d, value: n / d },
  baseline: { numerator: bn, denominator: bd, value: bn / bd },
  delta,
});

const ALL = ["primary_driver", "compounding_factor", "turning_point"] as const;
const finding = (f: Omit<DossierFinding, "teamId" | "window"> & { label?: string }): DossierFinding => ({
  teamId: 1610612755,
  window: { startActionNumber: 100, endActionNumber: 115, label: f.label ?? "the final 6:12 of Q4" },
  findingId: f.findingId,
  metric: f.metric,
  allowedTemplateIds: f.allowedTemplateIds,
  eligibleActionNumbers: f.eligibleActionNumbers,
});

/** Six findings, one per FindingId, in dossier order. */
export const FINDINGS: DossierFinding[] = [
  finding({ findingId: "rim_share_drop", metric: rate(2, 10, 12, 30, -0.2), allowedTemplateIds: [...ALL], eligibleActionNumbers: [101, 102, 103, 104] }),
  finding({ findingId: "midrange_surge", metric: rate(6, 10, 6, 30, 0.4), allowedTemplateIds: ["compounding_factor", "turning_point"], eligibleActionNumbers: [105, 106] }),
  finding({ findingId: "three_point_cold_spell", metric: rate(1, 8, 9, 24, -0.25), allowedTemplateIds: [...ALL], eligibleActionNumbers: [107, 108, 109] }),
  finding({ findingId: "turnover_spike", metric: rate(4, 12, 5, 40, 0.208), allowedTemplateIds: [...ALL], eligibleActionNumbers: [110, 111] }),
  finding({ findingId: "assist_rate_drop", metric: rate(1, 5, 14, 20, -0.5), allowedTemplateIds: [...ALL], eligibleActionNumbers: [112] }),
  finding({
    findingId: "lineup_stint_swing",
    metric: { kind: "stint_swing", plusMinus: -9, offPoss: 10, defPoss: 11 },
    allowedTemplateIds: [...ALL],
    eligibleActionNumbers: [113, 114],
  }),
];

export const makeDossier = (findings: DossierFinding[] = FINDINGS): CollapseDossier => ({
  gameId: GAME_ID,
  teamId: 1610612755,
  metricVersion: "v1-T8",
  findings,
});

export function makePlay(actionNumber: number): FoldedPlay {
  return {
    actionNumber,
    orderIndex: actionNumber,
    period: 4,
    clock: `PT0${Math.floor((115 - actionNumber) / 3)}M00.00S`,
    secondsRemaining: 115 - actionNumber,
    teamId: 1610612755,
    location: "h",
    personId: 201939,
    playerName: "Player",
    description: `Play ${actionNumber}`,
    actionType: "2pt",
    subType: "jump shot",
    isFieldGoal: true,
    isMadeShot: false,
    isFreeThrow: false,
    ftMade: false,
    isTurnover: false,
    isSubstitution: false,
    preScoreHome: 100,
    preScoreAway: 98,
    postScoreHome: 100,
    postScoreAway: 98,
    stealPersonId: null,
    blockPersonId: null,
    secondaryDescription: null,
    lineupConflict: false,
  };
}

export const PLAYS: FoldedPlay[] = Array.from({ length: 16 }, (_, i) => makePlay(100 + i));
export const PLAY_ACTIONS = PLAYS.map((p) => p.actionNumber);

export function makeBundle(
  overrides: { gameId?: string; dossier?: CollapseDossier; collapseDetected?: boolean; schemaVersion?: number } = {},
): GameBundle {
  const gameId = overrides.gameId ?? GAME_ID;
  const collapseDetected = overrides.collapseDetected ?? true;
  return GameBundleSchema.parse({
    schemaVersion: overrides.schemaVersion ?? 1,
    gameId,
    gameDate: "2026-11-20",
    home: { teamId: 1610612755, tricode: "PHI" },
    away: { teamId: 1610612738, tricode: "BOS" },
    finalScoreHome: 104,
    finalScoreAway: 107,
    upstreamScoreDriftCount: 0,
    unresolvedAssistPlayerCount: 0,
    quarantinedPossCount: 0,
    plays: PLAYS,
    shots: [],
    stints: [],
    collapseWindow: {
      metricVersion: "v1-T8",
      loserTeamId: 1610612755,
      q4OpenMargin: 9,
      peakQ4Lead: 12,
      peakGameLead: 15,
      collapseDetected,
      peakActionNumber: collapseDetected ? 100 : null,
      window: collapseDetected ? { startActionNumber: 100, endActionNumber: 115 } : null,
      periods: collapseDetected ? [{ period: 4, startActionNumber: 100, endActionNumber: 115 }] : [],
    },
    clutchSplits: [],
    dossier: { ...(overrides.dossier ?? makeDossier()), gameId },
    diagnoses: [],
  });
}

/** Offline runner that replays a queue: values are returned, Errors are thrown. */
export function queueRunner(queue: unknown[], modelId = "fake-model") {
  const calls: BaseMessage[][] = [];
  const runner: StructuredDiagnosisRunner & { calls: BaseMessage[][] } = {
    provider: "anthropic",
    modelId,
    calls,
    async invoke(messages) {
      calls.push(messages);
      if (queue.length === 0) throw new Error("fake runner queue exhausted");
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return runner;
}

export const messageText = (m: BaseMessage | undefined) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content));
