import {
  type BakedShot,
  type CollapseDossier,
  CollapseDossierSchema,
  type CollapseWindow,
  type DossierFinding,
  type FindingId,
  FindingIdSchema,
  type FoldedPlay,
  type TemplateId,
} from "../shared/schemas.js";

export const METRIC_VERSION = "v1-T8" as const;
export const MAX_DOSSIER_FINDINGS = 5;
const ALLOWED_TEMPLATE_IDS: TemplateId[] = ["primary_driver", "compounding_factor", "turning_point"];

/** Raw numerators / denominators from `metric_rows` (loser team; Q1–Q3 baseline vs Collapse Window). */
export interface DossierMetricRow {
  q1q3RimFga: number;
  q1q3MidrangeFga: number;
  q1q3EligibleHcFga: number;
  q1q3ThreeFga: number;
  q1q3ThreeFgm: number;
  q1q3TotalFgm: number;
  q1q3AssistedFgm: number;
  q1q3Tov: number;
  q1q3LiveBallTov: number;
  q1q3DeadBallTov: number;
  q1q3OffPoss: number;
  collapseRimFga: number;
  collapseMidrangeFga: number;
  collapseEligibleHcFga: number;
  collapseThreeFga: number;
  collapseThreeFgm: number;
  collapseTotalFgm: number;
  collapseAssistedFgm: number;
  collapseTov: number;
  collapseLiveBallTov: number;
  collapseDeadBallTov: number;
  collapseOffPoss: number;
}

/** Verified loser stint overlapping the Collapse Window, scored on Collapse-window possessions. */
export interface StintSwingCandidate {
  teamId: number;
  stintNo: number;
  period: number;
  lineupKey: string;
  playerIds: number[];
  startOrderIndex: number;
  endOrderIndex: number;
  startActionNumber: number;
  endActionNumber: number;
  collapseSpanStartOrderIndex: number;
  collapseSpanEndOrderIndex: number;
  collapseStintOffPoss: number;
  collapseStintDefPoss: number;
  collapseStintPlusMinus: number;
  swingRank: number;
}

export interface DossierInput {
  gameId: string;
  collapseWindow: CollapseWindow;
  collapseStartOrderIndex: number | null;
  collapseEndOrderIndex: number | null;
  metrics: DossierMetricRow | null;
  plays: readonly FoldedPlay[];
  shots: readonly BakedShot[];
  stintSwingCandidates: readonly StintSwingCandidate[];
}

type Ratio = { numerator: number; denominator: number; value: number | null };

const ratio = (numerator: number, denominator: number): Ratio => ({
  numerator,
  denominator,
  value: denominator === 0 ? null : numerator / denominator,
});

// Exact integer cross-multiplied rate/delta comparisons avoid IEEE-754 boundary drops (e.g. 0.2 - 0.3 > -0.1).
const deltaLePp = (w: Ratio, b: Ratio, pp: number) =>
  100 * (w.numerator * b.denominator - b.numerator * w.denominator) <= -pp * w.denominator * b.denominator;
const deltaGePp = (w: Ratio, b: Ratio, pp: number) =>
  100 * (w.numerator * b.denominator - b.numerator * w.denominator) >= pp * w.denominator * b.denominator;
const rateLePct = (r: Ratio, pct: number) => 100 * r.numerator <= pct * r.denominator;
const rateGePct = (r: Ratio, pct: number) => 100 * r.numerator >= pct * r.denominator;

const HALF_COURT_NON_RIM = new Set(["non_rim_paint", "midrange", "corner_3", "above_break_3"]);
const THREE_ZONES = new Set(["corner_3", "above_break_3"]);

interface Scored {
  finding: DossierFinding;
  severity: number;
}

/** Evaluates the 6-finding catalog (Plan §4.2D) for the eventual loser; 0–5 findings, strongest first. */
export function buildCollapseDossier(input: DossierInput): CollapseDossier {
  const cw = input.collapseWindow;
  const empty: CollapseDossier = { gameId: input.gameId, teamId: cw.loserTeamId, metricVersion: METRIC_VERSION, findings: [] };
  const start = input.collapseStartOrderIndex;
  const end = input.collapseEndOrderIndex;
  if (!cw.collapseDetected || !cw.window || start === null || end === null || !input.metrics) {
    return CollapseDossierSchema.parse(empty);
  }
  const m = input.metrics;
  const team = cw.loserTeamId;
  const window = { ...cw.window, label: `Q4 Peak +${cw.peakQ4Lead} → Final` };
  const inWindow = (oi: number) => oi >= start && oi <= end;
  const loserShots = input.shots.filter((s) => s.teamId === team && inWindow(s.orderIndex));
  const loserPlays = input.plays.filter((p) => p.teamId === team && inWindow(p.orderIndex));
  const actions = (xs: readonly { actionNumber: number; orderIndex: number }[]) =>
    [...xs].sort((a, b) => a.orderIndex - b.orderIndex).map((x) => x.actionNumber);

  const scored: Scored[] = [];
  const pushRate = (
    findingId: FindingId,
    w: Ratio,
    b: Ratio,
    minWindowDen: number,
    minBaselineDen: number,
    passes: (w: Ratio, b: Ratio) => boolean,
    thresholdMagnitude: number,
    eligibleActionNumbers: number[],
  ) => {
    if (w.denominator < minWindowDen || b.denominator < minBaselineDen) return;
    if (w.value === null || b.value === null) return;
    if (!passes(w, b) || eligibleActionNumbers.length === 0) return;
    const delta = w.value - b.value;
    scored.push({
      severity: Math.abs(delta) / thresholdMagnitude,
      finding: {
        findingId,
        teamId: team,
        metric: { kind: "rate", window: w, baseline: b, delta },
        window,
        allowedTemplateIds: [...ALLOWED_TEMPLATE_IDS],
        eligibleActionNumbers,
      },
    });
  };

  pushRate(
    "rim_share_drop",
    ratio(m.collapseRimFga, m.collapseEligibleHcFga),
    ratio(m.q1q3RimFga, m.q1q3EligibleHcFga),
    8,
    15,
    (w, b) => deltaLePp(w, b, 10),
    0.1,
    actions(loserShots.filter((s) => HALF_COURT_NON_RIM.has(s.zone))),
  );
  pushRate(
    "midrange_surge",
    ratio(m.collapseMidrangeFga, m.collapseEligibleHcFga),
    ratio(m.q1q3MidrangeFga, m.q1q3EligibleHcFga),
    8,
    15,
    (w, b) => deltaGePp(w, b, 10),
    0.1,
    actions(loserShots.filter((s) => s.zone === "midrange")),
  );
  pushRate(
    "three_point_cold_spell",
    ratio(m.collapseThreeFgm, m.collapseThreeFga),
    ratio(m.q1q3ThreeFgm, m.q1q3ThreeFga),
    5,
    8,
    (w, b) => rateLePct(w, 20) && deltaLePp(w, b, 15),
    0.15,
    actions(loserShots.filter((s) => THREE_ZONES.has(s.zone) && !s.isMade)),
  );
  pushRate(
    "turnover_spike",
    ratio(m.collapseTov, m.collapseOffPoss),
    ratio(m.q1q3Tov, m.q1q3OffPoss),
    8,
    20,
    (w, b) => rateGePct(w, 20) && deltaGePp(w, b, 8),
    0.08,
    actions(loserPlays.filter((p) => p.isTurnover)),
  );
  pushRate(
    "assist_rate_drop",
    ratio(m.collapseAssistedFgm, m.collapseTotalFgm),
    ratio(m.q1q3AssistedFgm, m.q1q3TotalFgm),
    4,
    10,
    (w, b) => deltaLePp(w, b, 15),
    0.15,
    actions(loserShots.filter((s) => s.isMade && !s.isAssisted)),
  );

  const worst = input.stintSwingCandidates
    .filter((s) => s.collapseStintOffPoss >= 5 && s.collapseStintPlusMinus <= -6)
    .sort(
      (a, b) =>
        a.collapseStintPlusMinus - b.collapseStintPlusMinus ||
        b.collapseStintOffPoss - a.collapseStintOffPoss ||
        a.startOrderIndex - b.startOrderIndex,
    )[0];
  if (worst) {
    const lo = worst.collapseSpanStartOrderIndex;
    const hi = worst.collapseSpanEndOrderIndex;
    const eligible = actions(
      input.plays.filter(
        (p) => p.teamId === team && p.orderIndex >= lo && p.orderIndex <= hi && ((p.isFieldGoal && !p.isMadeShot) || p.isTurnover),
      ),
    );
    if (eligible.length > 0) {
      scored.push({
        severity: Math.abs(worst.collapseStintPlusMinus) / 6,
        finding: {
          findingId: "lineup_stint_swing",
          teamId: team,
          metric: {
            kind: "stint_swing",
            plusMinus: worst.collapseStintPlusMinus,
            offPoss: worst.collapseStintOffPoss,
            defPoss: worst.collapseStintDefPoss,
          },
          window,
          allowedTemplateIds: [...ALLOWED_TEMPLATE_IDS],
          eligibleActionNumbers: eligible,
        },
      });
    }
  }

  const order = FindingIdSchema.options;
  const findings = scored
    .sort((a, b) => b.severity - a.severity || order.indexOf(a.finding.findingId) - order.indexOf(b.finding.findingId))
    .slice(0, MAX_DOSSIER_FINDINGS)
    .map((s) => s.finding);
  return CollapseDossierSchema.parse({ ...empty, findings });
}
