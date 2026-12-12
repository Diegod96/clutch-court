import { DOSSIER_BASELINE_LABEL } from "../../shared/diagnosisClaims.js";
import type {
  CollapseDossier,
  DossierFinding,
  FindingId,
  FoldedPlay,
  PublishedClaim,
  PublishedDiagnosis,
  TemplateId,
} from "../../shared/schemas.js";

export { buildFallbackClaims, MAX_CLAIMS, MAX_EXAMPLE_ACTIONS, validateModelDiagnosis } from "../../shared/diagnosisClaims.js";
export type { ValidationResult, Violation, ViolationCode } from "../../shared/diagnosisClaims.js";

// ---------- Server-owned sentence templates ----------

type PlayText = Pick<FoldedPlay, "period" | "clock" | "description">;

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const ratio = (r: { numerator: number; denominator: number; value: number | null }) =>
  r.value === null ? `${r.numerator}/${r.denominator}` : `${r.numerator}/${r.denominator} (${pct(r.value)})`;
const points = (delta: number | null) =>
  delta === null ? "" : `, a ${delta >= 0 ? "+" : "-"}${Math.abs(delta * 100).toFixed(1)} point change`;
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

function rateMetric(f: DossierFinding) {
  if (f.metric.kind !== "rate") throw new Error(`${f.findingId} needs a rate metric`);
  return f.metric;
}

function swingMetric(f: DossierFinding) {
  if (f.metric.kind !== "stint_swing") throw new Error(`${f.findingId} needs a stint_swing metric`);
  return f.metric;
}

const rateSentence = (subject: string, f: DossierFinding, baseline = "earlier in the game") => {
  const m = rateMetric(f);
  return `${subject} ${ratio(m.window)} in ${f.window.label}, against ${ratio(m.baseline)} ${baseline}${points(m.delta)}`;
};

/** One core sentence per finding, built only from deterministic metric numbers and the window label. */
const FINDING_SENTENCES: Record<FindingId, (f: DossierFinding) => string> = {
  rim_share_drop: (f) => rateSentence("Shots at the rim fell to", f, `in ${DOSSIER_BASELINE_LABEL}`),
  midrange_surge: (f) => rateSentence("Midrange attempts rose to", f),
  three_point_cold_spell: (f) => rateSentence("Three-point shooting went", f),
  turnover_spike: (f) => rateSentence("Turnovers rose to", f),
  assist_rate_drop: (f) => rateSentence("Assisted field goals fell to", f),
  lineup_stint_swing: (f) => {
    const m = swingMetric(f);
    return `One lineup stint finished ${signed(m.plusMinus)} over ${m.offPoss} offensive and ${m.defPoss} defensive possessions in ${f.window.label}`;
  },
};

const TEMPLATE_FRAMES: Record<TemplateId, (core: string) => string> = {
  primary_driver: (core) => `Primary driver: ${core}.`,
  compounding_factor: (core) => `Compounding factor: ${core}.`,
  turning_point: (core) => `Turning point: ${core}.`,
};

function citePlay(actionNumber: number, playsByAction?: ReadonlyMap<number, PlayText>): string {
  const play = playsByAction?.get(actionNumber);
  return play ? `#${actionNumber} (Q${play.period} ${play.clock}, ${play.description})` : `#${actionNumber}`;
}

/** Renders one published claim from the approved template table; no model prose is ever used. */
export function renderClaimText(
  claim: PublishedClaim,
  finding: DossierFinding,
  playsByAction?: ReadonlyMap<number, PlayText>,
): string {
  if (claim.findingId !== finding.findingId) {
    throw new Error(`claim ${claim.findingId} rendered against finding ${finding.findingId}`);
  }
  const plays = claim.exampleActionNumbers.map((an) => citePlay(an, playsByAction)).join("; ");
  return `${TEMPLATE_FRAMES[claim.templateId](FINDING_SENTENCES[finding.findingId](finding))} Example plays: ${plays}.`;
}

/** One rendered line per claim, in claim order; empty for insufficient_evidence. */
export function renderDiagnosisText(
  diagnosis: PublishedDiagnosis,
  dossier: CollapseDossier,
  playsByAction?: ReadonlyMap<number, PlayText>,
): string[] {
  return diagnosis.claims.map((claim) => {
    const finding = dossier.findings.find((f) => f.findingId === claim.findingId);
    if (!finding) throw new Error(`claim ${claim.findingId} is not in the dossier`);
    return renderClaimText(claim, finding, playsByAction);
  });
}
