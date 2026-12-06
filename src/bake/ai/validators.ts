import type {
  CollapseDossier,
  DossierFinding,
  FindingId,
  FoldedPlay,
  ModelDiagnosis,
  PublishedClaim,
  PublishedDiagnosis,
  TemplateId,
} from "../../shared/schemas.js";

export const MAX_CLAIMS = 4;
export const MAX_EXAMPLE_ACTIONS = 3;

export type ViolationCode =
  | "SCHEMA_PARSE_FAILED"
  | "CLAIM_COUNT"
  | "UNKNOWN_FINDING"
  | "DUPLICATE_FINDING"
  | "TEMPLATE_NOT_ALLOWED"
  | "ACTION_COUNT"
  | "DUPLICATE_ACTION"
  | "ACTION_NOT_ELIGIBLE"
  | "ACTION_NOT_IN_PLAYS";

export interface Violation {
  code: ViolationCode;
  message: string;
  /** Index into candidate.claims; absent for whole-response violations. */
  claimIndex?: number;
}

export interface ValidationResult {
  valid: boolean;
  violations: Violation[];
  /** Claims that passed every check, in candidate order (first occurrence wins per findingId). */
  validClaims: PublishedClaim[];
  failingIndices: number[];
}

/** Deterministic claim checks against the dossier (and bundle plays when given). */
export function validateModelDiagnosis(
  candidate: ModelDiagnosis,
  dossier: CollapseDossier,
  playActionNumbers?: readonly number[] | null,
): ValidationResult {
  const violations: Violation[] = [];
  const validClaims: PublishedClaim[] = [];
  const failingIndices: number[] = [];
  const plays = playActionNumbers ? new Set(playActionNumbers) : null;
  const seen = new Set<string>();

  const n = candidate.claims.length;
  if (n < 1 || n > MAX_CLAIMS) {
    violations.push({ code: "CLAIM_COUNT", message: `expected 1..${MAX_CLAIMS} claims, got ${n}` });
  }

  candidate.claims.forEach((claim, claimIndex) => {
    const fail = (code: ViolationCode, message: string) => violations.push({ code, message, claimIndex });
    const before = violations.length;
    const finding = dossier.findings.find((f) => f.findingId === claim.findingId);

    if (!finding) {
      fail("UNKNOWN_FINDING", `claims[${claimIndex}].findingId "${claim.findingId}" is not in the dossier`);
    } else {
      if (seen.has(finding.findingId)) {
        fail("DUPLICATE_FINDING", `claims[${claimIndex}].findingId "${claim.findingId}" is already used by an earlier claim`);
      }
      seen.add(finding.findingId);

      const templateId = finding.allowedTemplateIds.find((t) => t === claim.templateId);
      if (!templateId) {
        fail(
          "TEMPLATE_NOT_ALLOWED",
          `claims[${claimIndex}].templateId "${claim.templateId}" is not allowed for ${finding.findingId} (allowed: ${finding.allowedTemplateIds.join(", ")})`,
        );
      }

      const actions = claim.exampleActionNumbers;
      if (actions.length < 1 || actions.length > MAX_EXAMPLE_ACTIONS) {
        fail("ACTION_COUNT", `claims[${claimIndex}] must cite 1..${MAX_EXAMPLE_ACTIONS} actions, got ${actions.length}`);
      }
      if (new Set(actions).size !== actions.length) {
        fail("DUPLICATE_ACTION", `claims[${claimIndex}].exampleActionNumbers must be distinct`);
      }
      const eligible = new Set(finding.eligibleActionNumbers);
      for (const an of actions) {
        if (!Number.isInteger(an) || !eligible.has(an)) {
          fail("ACTION_NOT_ELIGIBLE", `claims[${claimIndex}] cites action ${an}, not eligible for ${finding.findingId}`);
        } else if (plays && !plays.has(an)) {
          fail("ACTION_NOT_IN_PLAYS", `claims[${claimIndex}] cites action ${an}, not present in the game's plays`);
        }
      }

      if (violations.length === before && templateId) {
        validClaims.push({ findingId: finding.findingId, templateId, exampleActionNumbers: [...actions] });
      }
    }
    if (violations.length !== before) failingIndices.push(claimIndex);
  });

  return { valid: violations.length === 0, violations, validClaims, failingIndices };
}

/** Deterministic card for one finding: `primary_driver` when allowed, top 1..3 eligible actions. Null if none cite a play. */
function synthesizeClaim(finding: DossierFinding, plays: ReadonlySet<number> | null): PublishedClaim | null {
  const actions = [...new Set(finding.eligibleActionNumbers)].filter((an) => !plays || plays.has(an));
  const templateId: TemplateId = finding.allowedTemplateIds.includes("primary_driver")
    ? "primary_driver"
    : (finding.allowedTemplateIds[0] ?? "primary_driver");
  return actions.length === 0
    ? null
    : { findingId: finding.findingId, templateId, exampleActionNumbers: actions.slice(0, MAX_EXAMPLE_ACTIONS) };
}

/**
 * Per-claim fallback. With a candidate, valid claims keep their slot and each failing slot is
 * replaced by the next uncovered dossier finding; with no valid claims (or no candidate) every
 * slot is synthesized from the dossier, up to 4 findings.
 */
export function buildFallbackClaims(
  candidate: ModelDiagnosis | null,
  dossier: CollapseDossier,
  playActionNumbers?: readonly number[] | null,
): PublishedClaim[] {
  const plays = playActionNumbers ? new Set(playActionNumbers) : null;
  const result = candidate ? validateModelDiagnosis(candidate, dossier, playActionNumbers) : null;
  const kept = result ? result.validClaims.slice(0, MAX_CLAIMS) : [];
  const covered = new Set<FindingId>(kept.map((c) => c.findingId));
  const spare = dossier.findings.filter((f) => !covered.has(f.findingId));

  const nextReplacement = (): PublishedClaim | null => {
    while (spare.length > 0) {
      const next = spare.shift();
      if (next) {
        const synthesized = synthesizeClaim(next, plays);
        if (synthesized) return synthesized;
      }
    }
    return null;
  };

  if (candidate && kept.length > 0 && candidate.claims.length <= MAX_CLAIMS) {
    let v = 0;
    const failing = new Set(result?.failingIndices ?? []);
    const claims: PublishedClaim[] = [];
    for (let i = 0; i < candidate.claims.length; i++) {
      const claim = failing.has(i) ? nextReplacement() : kept[v++];
      if (claim) claims.push(claim);
    }
    return claims;
  }

  const claims = [...kept];
  while (claims.length < MAX_CLAIMS) {
    const replacement = nextReplacement();
    if (!replacement) break;
    claims.push(replacement);
  }
  return claims;
}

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

const rateSentence = (subject: string, f: DossierFinding) => {
  const m = rateMetric(f);
  return `${subject} ${ratio(m.window)} in ${f.window.label}, against ${ratio(m.baseline)} earlier in the game${points(m.delta)}`;
};

/** One core sentence per finding, built only from deterministic metric numbers and the window label. */
const FINDING_SENTENCES: Record<FindingId, (f: DossierFinding) => string> = {
  rim_share_drop: (f) => rateSentence("Shots at the rim fell to", f),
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
