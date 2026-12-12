import type {
  BakedShot,
  CollapseDossier,
  DossierFinding,
  FindingId,
  FoldedPlay,
  GameBundle,
  PublishedClaim,
  PublishedDiagnosis,
  ShotZone,
  TemplateId,
} from "../../shared/schemas.js";
import { DOSSIER_BASELINE_LABEL } from "../../shared/diagnosisClaims.js";
import { FALLBACK_LEAGUE_ZONE_FG, HALF_COURT_ZONES, type HalfCourtZone } from "../../shared/hexbin.js";

export { HALF_COURT_ZONES, type HalfCourtZone };

// Server-owned wording: every number below comes from the baked dossier / bundle, never from model prose.

export const ZONE_LABELS: Record<ShotZone, { name: string; short: string }> = {
  rim: { name: "Rim", short: "RIM" },
  non_rim_paint: { name: "Paint (non-rim)", short: "PAINT" },
  midrange: { name: "Midrange", short: "MID" },
  corner_3: { name: "Corner 3", short: "C3" },
  above_break_3: { name: "Above-the-break 3", short: "AB3" },
  heave: { name: "Heave", short: "HEAVE" },
  unknown: { name: "Unknown location", short: "UNK" },
};

/** Static fallback league zone FG% (shared with the bake); season baselines supply real priors when available. */
export const LEAGUE_AVG_ZONE_FG: Record<HalfCourtZone, number> = FALLBACK_LEAGUE_ZONE_FG;

export interface ZoneTally {
  zone: HalfCourtZone;
  fgm: number;
  fga: number;
  fgPct: number | null;
  share: number | null;
  deltaVsLeague: number | null;
}

export interface ShotSummary {
  zones: Record<HalfCourtZone, ZoneTally>;
  eligibleHalfCourtFga: number;
  eligibleHalfCourtFgm: number;
  excludedHeaveCount: number;
  unknownCoordCount: number;
  totalFga: number;
}

export interface RenderedClaim {
  findingId: FindingId;
  templateId: TemplateId;
  title: string;
  templateBadge: string;
  metricBadge: string;
  prose: string;
  scopeLabel: string;
  scopeStartAction: number;
  scopeEndAction: number;
  exampleActionNumbers: number[];
}

// ---------- Formatting ----------

/** `11:04` above a minute, `0:42` / `0:05.2` inside the last minute (tenths only when present). */
export function formatClock(secondsRemaining: number): string {
  const s = Math.max(0, Number.isFinite(secondsRemaining) ? secondsRemaining : 0);
  const tenths = Math.round(s * 10) / 10;
  if (tenths < 60 && !Number.isInteger(tenths)) return `0:${tenths.toFixed(1).padStart(4, "0")}`;
  const whole = Math.floor(tenths);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** `Q1`–`Q4`, then `OT`, `2OT`, `3OT`… */
export function formatPeriodLabel(period: number): string {
  if (period <= 4) return `Q${period}`;
  return period === 5 ? "OT" : `${period - 4}OT`;
}

/** `+19`, `-8`, `0` (no sign on zero, including values that round to zero). */
export function formatSigned(n: number, decimals = 0): string {
  const fixed = Math.abs(n).toFixed(decimals);
  if (Number(fixed) === 0) return (0).toFixed(decimals);
  return `${n > 0 ? "+" : "-"}${fixed}`;
}

/** `0.4107` → `41.1%`; `null` → `—`. */
export function formatPct(value: number | null, decimals = 1): string {
  return value === null || !Number.isFinite(value) ? "—" : `${(value * 100).toFixed(decimals)}%`;
}

const isHalfCourt = (zone: ShotZone): zone is HalfCourtZone => (HALF_COURT_ZONES as readonly string[]).includes(zone);

/**
 * Zone FG% and shares over half-court attempts only; heaves and unknown coordinates are counted but excluded.
 * `deltaVsLeague` compares against `leagueZoneFg` (season baselines' priors, else the static fallback).
 */
export function summarizeShots(
  shots: readonly BakedShot[],
  teamId?: number,
  leagueZoneFg: Record<HalfCourtZone, number> = LEAGUE_AVG_ZONE_FG,
): ShotSummary {
  const scoped = teamId === undefined ? shots : shots.filter((s) => s.teamId === teamId);
  const counts = Object.fromEntries(HALF_COURT_ZONES.map((z) => [z, { fga: 0, fgm: 0 }])) as Record<
    HalfCourtZone,
    { fga: number; fgm: number }
  >;
  let excludedHeaveCount = 0;
  let unknownCoordCount = 0;
  for (const s of scoped) {
    if (s.isHeave || s.zone === "heave") excludedHeaveCount++;
    else if (s.zone === "unknown") unknownCoordCount++;
    else if (isHalfCourt(s.zone)) {
      counts[s.zone].fga++;
      if (s.isMade) counts[s.zone].fgm++;
    }
  }
  const eligibleHalfCourtFga = HALF_COURT_ZONES.reduce((n, z) => n + counts[z].fga, 0);
  const eligibleHalfCourtFgm = HALF_COURT_ZONES.reduce((n, z) => n + counts[z].fgm, 0);
  const zones = Object.fromEntries(
    HALF_COURT_ZONES.map((zone): [HalfCourtZone, ZoneTally] => {
      const { fga, fgm } = counts[zone];
      const fgPct = fga === 0 ? null : fgm / fga;
      return [
        zone,
        {
          zone,
          fgm,
          fga,
          fgPct,
          share: eligibleHalfCourtFga === 0 ? null : fga / eligibleHalfCourtFga,
          deltaVsLeague: fgPct === null ? null : fgPct - leagueZoneFg[zone],
        },
      ];
    }),
  ) as Record<HalfCourtZone, ZoneTally>;
  return {
    zones,
    eligibleHalfCourtFga,
    eligibleHalfCourtFgm,
    excludedHeaveCount,
    unknownCoordCount,
    totalFga: scoped.length,
  };
}

// ---------- Labels ----------

const FINDING_TITLES: Record<FindingId, string> = {
  rim_share_drop: "Rim pressure dried up",
  midrange_surge: "Midrange surge",
  three_point_cold_spell: "Three-point cold spell",
  turnover_spike: "Turnover spike",
  assist_rate_drop: "Assist rate drop",
  lineup_stint_swing: "Lineup stint swing",
};

const TEMPLATE_BADGES: Record<TemplateId, string> = {
  primary_driver: "Primary driver",
  compounding_factor: "Compounding factor",
  turning_point: "Turning point",
};

export function getFindingTitle(findingId: FindingId): string {
  return FINDING_TITLES[findingId];
}

const spanLabel = (a: FoldedPlay, b: FoldedPlay) =>
  `${formatPeriodLabel(a.period)} ${formatClock(a.secondsRemaining)} – ${formatPeriodLabel(b.period)} ${formatClock(b.secondsRemaining)}`;

/** Mirrors `defaultWindowForGame`: Collapse window when detected, else Full Q4, else the full game. */
export function getCollapseScopeLabel(bundle: GameBundle): string {
  const { plays, collapseWindow } = bundle;
  const last = plays.at(-1);
  if (!last) return "Full game";
  if (collapseWindow.collapseDetected && collapseWindow.window) {
    const start = plays.find((p) => p.actionNumber === collapseWindow.window?.startActionNumber);
    const end = plays.find((p) => p.actionNumber === collapseWindow.window?.endActionNumber);
    if (start && end) return `Collapse window · ${spanLabel(start, end)}`;
  }
  const q4 = plays.find((p) => p.period === 4);
  return q4 ? `Full Q4 · ${spanLabel(q4, last)}` : "Full game";
}

const FALLBACK_LABELS: Record<NonNullable<PublishedDiagnosis["fallbackReason"]>, string> = {
  PROVIDER_ERROR: "Provider error · Deterministic fallback",
  PROVIDER_REFUSAL: "Provider declined · Deterministic fallback",
  VALIDATION_EXHAUSTED: "Model output failed validation · Deterministic fallback applied",
  BUDGET_DEFERRED: "AI budget deferred · Deterministic fallback applied",
};

export function getFallbackReasonLabel(reason: PublishedDiagnosis["fallbackReason"]): string | null {
  return reason === null ? null : FALLBACK_LABELS[reason];
}

// ---------- Claim rendering ----------

type RateMetric = Extract<DossierFinding["metric"], { kind: "rate" }>;
type SwingMetric = Extract<DossierFinding["metric"], { kind: "stint_swing" }>;

interface RateVars {
  team: string;
  w: string;
  b: string;
  wn: number;
  wd: number;
  bn: number;
  bd: number;
  /** Absolute change in percentage points, one decimal. */
  pts: string;
}

interface SwingVars {
  team: string;
  pm: string;
  off: number;
  def: number;
  total: number;
  scope: string;
}

const RATE_PROSE: Record<Exclude<FindingId, "lineup_stint_swing">, Record<TemplateId, (v: RateVars) => string>> = {
  rim_share_drop: {
    primary_driver: (v) =>
      `${v.team} stopped getting to the rim: rim attempts fell to ${v.w} of half-court shots (${v.wn}/${v.wd}) in the collapse window, down from ${v.b} (${v.bn}/${v.bd}) in ${DOSSIER_BASELINE_LABEL}, a ${v.pts}-point drop.`,
    compounding_factor: (v) =>
      `${v.team}'s rim share sank to ${v.w} (${v.wn}/${v.wd}), ${v.pts} points below its ${DOSSIER_BASELINE_LABEL} share of ${v.b} (${v.bn}/${v.bd}).`,
    turning_point: (v) =>
      `The shot diet turned when ${v.team} left the paint: only ${v.wn} of ${v.wd} half-court attempts came at the rim (${v.w}), against ${v.b} in ${DOSSIER_BASELINE_LABEL}.`,
  },
  midrange_surge: {
    primary_driver: (v) =>
      `${v.team} settled for midrange: ${v.w} of half-court attempts (${v.wn}/${v.wd}) were midrange jumpers in the collapse window, up from ${v.b} (${v.bn}/${v.bd}), a ${v.pts}-point surge.`,
    compounding_factor: (v) =>
      `Midrange volume climbed to ${v.w} (${v.wn}/${v.wd}) from ${v.b} (${v.bn}/${v.bd}), ${v.pts} points more of the least efficient shot.`,
    turning_point: (v) =>
      `The offense tilted toward long twos: ${v.wn} of ${v.wd} half-court shots came from midrange (${v.w}) once the lead peaked, against ${v.b} before.`,
  },
  three_point_cold_spell: {
    primary_driver: (v) =>
      `${v.team} went cold from three: ${v.wn}-for-${v.wd} (${v.w}) in the collapse window after ${v.bn}-for-${v.bd} (${v.b}) before it, a ${v.pts}-point drop.`,
    compounding_factor: (v) =>
      `The three-ball deserted ${v.team} too: ${v.wn}-for-${v.wd} (${v.w}) against ${v.bn}-for-${v.bd} (${v.b}) earlier, ${v.pts} points worse.`,
    turning_point: (v) =>
      `Missed threes let the lead slip: ${v.team} made ${v.wn} of ${v.wd} (${v.w}) after the peak, down from ${v.b} before it.`,
  },
  turnover_spike: {
    primary_driver: (v) =>
      `${v.team} gave the ball away: ${v.wn} turnovers on ${v.wd} possessions (${v.w}) in the collapse window, up from ${v.bn} on ${v.bd} (${v.b}) before it.`,
    compounding_factor: (v) =>
      `Turnovers piled on: ${v.wn} in ${v.wd} possessions (${v.w}) against ${v.b} earlier, ${v.pts} points higher.`,
    turning_point: (v) =>
      `Giveaways flipped the momentum: ${v.team} turned it over on ${v.w} of possessions (${v.wn}/${v.wd}) after the peak, compared with ${v.b} before.`,
  },
  assist_rate_drop: {
    primary_driver: (v) =>
      `${v.team}'s ball movement stalled: ${v.wn} of ${v.wd} made field goals were assisted (${v.w}) in the collapse window, down from ${v.b} (${v.bn}/${v.bd}).`,
    compounding_factor: (v) =>
      `Fewer makes came off passes: ${v.wn}/${v.wd} assisted (${v.w}) against ${v.b} (${v.bn}/${v.bd}) earlier, ${v.pts} points lower.`,
    turning_point: (v) =>
      `The offense went one-on-one: ${v.team} assisted on ${v.wn} of ${v.wd} makes (${v.w}) after the lead peaked, compared with ${v.b} before.`,
  },
};

const SWING_PROSE: Record<TemplateId, (v: SwingVars) => string> = {
  primary_driver: (v) =>
    `One ${v.team} lineup bled the lead: it went ${v.pm} over ${v.off} offensive and ${v.def} defensive possessions (${v.scope}).`,
  compounding_factor: (v) =>
    `A single ${v.team} unit made it worse, finishing ${v.pm} across ${v.total} possessions (${v.scope}).`,
  turning_point: (v) =>
    `The swing started with one lineup: ${v.team} was ${v.pm} in ${v.off} offensive and ${v.def} defensive possessions (${v.scope}).`,
};

const RATE_METRIC_NAMES: Record<Exclude<FindingId, "lineup_stint_swing">, string> = {
  rim_share_drop: "Rim share",
  midrange_surge: "Midrange share",
  three_point_cold_spell: "3P FG%",
  turnover_spike: "TOV / poss",
  assist_rate_drop: "AST / FGM",
};

const teamTricode = (bundle: GameBundle, teamId: number) =>
  bundle.home.teamId === teamId ? bundle.home.tricode : bundle.away.teamId === teamId ? bundle.away.tricode : "The team";

const rateVars = (team: string, m: RateMetric): RateVars => ({
  team,
  w: formatPct(m.window.value),
  b: formatPct(m.baseline.value),
  wn: m.window.numerator,
  wd: m.window.denominator,
  bn: m.baseline.numerator,
  bd: m.baseline.denominator,
  pts: m.delta === null ? "—" : Math.abs(m.delta * 100).toFixed(1),
});

const rateBadge = (findingId: Exclude<FindingId, "lineup_stint_swing">, m: RateMetric) =>
  `${RATE_METRIC_NAMES[findingId]} ${formatPct(m.window.value)} (${m.window.numerator}/${m.window.denominator}) vs ${formatPct(
    m.baseline.value,
  )} (${m.baseline.numerator}/${m.baseline.denominator})${m.delta === null ? "" : ` · ${formatSigned(m.delta * 100, 1)} pts`}`;

const swingBadge = (m: SwingMetric) => `${formatSigned(m.plusMinus)} · ${m.offPoss} off / ${m.defPoss} def poss`;

const citation = (play: FoldedPlay | undefined) =>
  play ? ` Example: ${formatPeriodLabel(play.period)} ${formatClock(play.secondsRemaining)}, “${play.description}”.` : "";

/**
 * Renders a published claim with approved wording filled from the dossier finding it cites.
 * Returns `null` when the claim does not match the dossier (unknown finding, disallowed template,
 * or no example play that is both eligible and present in the bundle).
 */
export function renderClaimFromDossier(
  claim: PublishedClaim,
  dossier: CollapseDossier,
  bundle: GameBundle,
): RenderedClaim | null {
  const finding = dossier.findings.find((f) => f.findingId === claim.findingId);
  if (!finding || !finding.allowedTemplateIds.includes(claim.templateId)) return null;
  const eligible = new Set(finding.eligibleActionNumbers);
  const byAction = new Map(bundle.plays.map((p) => [p.actionNumber, p]));
  const examples = [...new Set(claim.exampleActionNumbers)].filter((an) => eligible.has(an) && byAction.has(an));
  if (examples.length === 0) return null;

  const team = teamTricode(bundle, finding.teamId);
  const metric = finding.metric;
  let prose: string;
  let metricBadge: string;
  if (metric.kind === "stint_swing") {
    if (finding.findingId !== "lineup_stint_swing") return null;
    prose = SWING_PROSE[claim.templateId]({
      team,
      pm: formatSigned(metric.plusMinus),
      off: metric.offPoss,
      def: metric.defPoss,
      total: metric.offPoss + metric.defPoss,
      scope: finding.window.label,
    });
    metricBadge = swingBadge(metric);
  } else {
    if (finding.findingId === "lineup_stint_swing") return null;
    prose = RATE_PROSE[finding.findingId][claim.templateId](rateVars(team, metric));
    metricBadge = rateBadge(finding.findingId, metric);
  }

  return {
    findingId: finding.findingId,
    templateId: claim.templateId,
    title: getFindingTitle(finding.findingId),
    templateBadge: TEMPLATE_BADGES[claim.templateId],
    metricBadge,
    prose: `${prose}${citation(byAction.get(examples[0]!))}`,
    scopeLabel: finding.window.label,
    scopeStartAction: finding.window.startActionNumber,
    scopeEndAction: finding.window.endActionNumber,
    exampleActionNumbers: examples,
  };
}
