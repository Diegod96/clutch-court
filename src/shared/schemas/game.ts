import * as z from "zod/mini";
import { ActionNumberSchema, Count, distinct, FindingIdSchema, GameIdSchema, ProviderSchema, TeamSchema } from "./core.js";

// ---------- Enums ----------

export const ShotZoneSchema = z.enum([
  "rim",
  "non_rim_paint",
  "midrange",
  "corner_3",
  "above_break_3",
  "heave",
  "unknown",
]);
export type ShotZone = z.infer<typeof ShotZoneSchema>;

export const TemplateIdSchema = z.enum(["primary_driver", "compounding_factor", "turning_point"]);
export type TemplateId = z.infer<typeof TemplateIdSchema>;

export const FallbackReasonSchema = z.enum([
  "PROVIDER_ERROR",
  "PROVIDER_REFUSAL",
  "VALIDATION_EXHAUSTED",
  "BUDGET_DEFERRED",
]);
export type FallbackReason = z.infer<typeof FallbackReasonSchema>;

export const AssistStatusSchema = z.enum(["resolved", "unresolved", "none"]);

// ---------- Baked game data ----------

export const FoldedPlaySchema = z.object({
  actionNumber: ActionNumberSchema,
  orderIndex: z.number().check(z.int()),
  period: z.number().check(z.int(), z.positive()),
  clock: z.string(),
  secondsRemaining: z.number().check(z.nonnegative()),
  teamId: z.nullable(z.number().check(z.int())),
  location: z.nullable(z.enum(["h", "v"])),
  personId: z.nullable(z.number().check(z.int())),
  playerName: z.nullable(z.string()),
  description: z.string(),
  actionType: z.string(),
  subType: z.string(),
  isFieldGoal: z.boolean(),
  isMadeShot: z.boolean(),
  isFreeThrow: z.boolean(),
  ftMade: z.boolean(),
  isTurnover: z.boolean(),
  isSubstitution: z.boolean(),
  /** Event-semantic running score (immune to upstream score-string drift). */
  preScoreHome: Count,
  preScoreAway: Count,
  postScoreHome: Count,
  postScoreAway: Count,
  /** Folded secondary STEAL/BLOCK annotation. */
  stealPersonId: z.nullable(z.number().check(z.int())),
  blockPersonId: z.nullable(z.number().check(z.int())),
  secondaryDescription: z.nullable(z.string()),
  lineupConflict: z.boolean(),
});
export type FoldedPlay = z.infer<typeof FoldedPlaySchema>;

export const BakedShotSchema = z.object({
  actionNumber: ActionNumberSchema,
  orderIndex: z.number().check(z.int()),
  period: z.number().check(z.int(), z.positive()),
  secondsRemaining: z.number().check(z.nonnegative()),
  teamId: z.number().check(z.int()),
  personId: z.number().check(z.int()),
  playerName: z.string(),
  /** Tenths of a foot from the hoop at (0,0); null when upstream coordinates are missing. */
  xLegacy: z.nullable(z.number()),
  yLegacy: z.nullable(z.number()),
  shotDistance: z.nullable(z.number()),
  shotValue: z.union([z.literal(2), z.literal(3)]),
  isMade: z.boolean(),
  zone: ShotZoneSchema,
  isHeave: z.boolean(),
  isAssisted: z.boolean(),
  assistPersonId: z.nullable(z.number().check(z.int())),
  assistStatus: AssistStatusSchema,
});
export type BakedShot = z.infer<typeof BakedShotSchema>;

export const StintSchema = z.object({
  teamId: z.number().check(z.int()),
  period: z.number().check(z.int(), z.positive()),
  /** Sorted 5-ID tuple `p1-p2-p3-p4-p5`. */
  lineupKey: z.string(),
  playerIds: z.array(z.number().check(z.int())),
  startOrderIndex: z.number().check(z.int()),
  endOrderIndex: z.number().check(z.int()),
  startActionNumber: ActionNumberSchema,
  endActionNumber: ActionNumberSchema,
  verified: z.boolean(),
  quarantineReason: z.nullable(z.string()),
  stintOffPoss: Count,
  stintDefPoss: Count,
  stintPlusMinus: z.number().check(z.int()),
  /** Per-100 on/off swing; null below the >= 8 possession denominators or when suppressed. */
  onOffNet: z.nullable(z.number()),
  onOffPoss: Count,
  onDefPoss: Count,
  offOffPoss: Count,
  offDefPoss: Count,
  quarantinedPossCount: Count,
});
export type Stint = z.infer<typeof StintSchema>;

const ActionSpanSchema = z.object({
  startActionNumber: ActionNumberSchema,
  endActionNumber: ActionNumberSchema,
});

export const CollapseWindowSchema = z.object({
  metricVersion: z.literal("v1-T8"),
  loserTeamId: z.number().check(z.int()),
  q4OpenMargin: z.number().check(z.int()),
  peakQ4Lead: z.number().check(z.int()),
  peakGameLead: z.number().check(z.int()),
  collapseDetected: z.boolean(),
  /** Last occurrence of peakQ4Lead; null when it is the Q4 opening state or no collapse. */
  peakActionNumber: z.nullable(ActionNumberSchema),
  /** Whole window; null when collapseDetected is false. */
  window: z.nullable(ActionSpanSchema),
  /** Q4 regulation and each OT period, in game order. Empty when collapseDetected is false. */
  periods: z.array(z.extend(ActionSpanSchema, { period: z.number().check(z.int(), z.gte(4)) })),
});
export type CollapseWindow = z.infer<typeof CollapseWindowSchema>;

export const ClutchSplitSchema = z.object({
  teamId: z.number().check(z.int()),
  segment: z.enum(["Q4", "OT"]),
  fga: Count,
  fgm: Count,
  fg3a: Count,
  fg3m: Count,
  tov: Count,
  pts: Count,
});
export type ClutchSplit = z.infer<typeof ClutchSplitSchema>;

// ---------- Dossier & diagnosis ----------

const RatioSchema = z.object({
  numerator: Count,
  denominator: Count,
  /** numerator / denominator; null when the denominator is 0. */
  value: z.nullable(z.number()),
});

export const RateFindingMetricSchema = z.object({
  kind: z.literal("rate"),
  window: RatioSchema,
  baseline: RatioSchema,
  delta: z.nullable(z.number()),
});

export const StintSwingFindingMetricSchema = z.object({
  kind: z.literal("stint_swing"),
  /** Signed stint point differential (e.g., <= -6). */
  plusMinus: z.number().check(z.int()),
  offPoss: Count,
  defPoss: Count,
});

export const FindingMetricSchema = z.discriminatedUnion("kind", [
  RateFindingMetricSchema,
  StintSwingFindingMetricSchema,
]);
export type FindingMetric = z.infer<typeof FindingMetricSchema>;

export const DossierFindingSchema = z
  .object({
    findingId: FindingIdSchema,
    teamId: z.number().check(z.int()),
    metric: FindingMetricSchema,
    window: z.extend(ActionSpanSchema, { label: z.string().check(z.minLength(1)) }),
    allowedTemplateIds: z.array(TemplateIdSchema).check(z.minLength(1)),
    eligibleActionNumbers: z.array(ActionNumberSchema).check(z.minLength(1)),
  })
  .check(z.superRefine((f, ctx) => {
    const wantsSwing = f.findingId === "lineup_stint_swing";
    if (wantsSwing !== (f.metric.kind === "stint_swing")) {
      ctx.addIssue({
        code: "custom",
        path: ["metric", "kind"],
        message: wantsSwing
          ? 'lineup_stint_swing must use metric.kind = "stint_swing"'
          : `${f.findingId} must use metric.kind = "rate"`,
      });
    }
  }));
export type DossierFinding = z.infer<typeof DossierFindingSchema>;

export const CollapseDossierSchema = z.object({
  gameId: GameIdSchema,
  teamId: z.number().check(z.int()),
  metricVersion: z.literal("v1-T8"),
  findings: z
    .array(DossierFindingSchema)
    .check(z.refine((fs) => new Set(fs.map((f) => f.findingId)).size === fs.length, "dossier findingIds must be unique")),
});
export type CollapseDossier = z.infer<typeof CollapseDossierSchema>;

export const PublishedClaimSchema = z.object({
  findingId: FindingIdSchema,
  templateId: TemplateIdSchema,
  exampleActionNumbers: z
    .array(ActionNumberSchema)
    .check(z.minLength(1), z.maxLength(3), z.refine(distinct, "exampleActionNumbers must be distinct")),
});
export type PublishedClaim = z.infer<typeof PublishedClaimSchema>;

const DiagnosisMeta = {
  provider: ProviderSchema,
  modelId: z.string().check(z.minLength(1)),
  promptVersion: z.optional(z.string().check(z.minLength(1))),
  fallbackReason: z.nullable(FallbackReasonSchema),
  refusalAttempts: Count,
};

export const PublishedDiagnosisSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("diagnosed"),
    claims: z
      .array(PublishedClaimSchema)
      .check(z.minLength(1), z.maxLength(4), z.refine((cs) => distinct(cs.map((c) => c.findingId)), "findingIds must be unique")),
    ...DiagnosisMeta,
  }),
  z.object({
    status: z.literal("insufficient_evidence"),
    claims: z.array(PublishedClaimSchema).check(z.maxLength(0)),
    ...DiagnosisMeta,
  }),
]);
export type PublishedDiagnosis = z.infer<typeof PublishedDiagnosisSchema>;

// ---------- Per-game bundle ----------

export const GameBundleSchema = z
  .object({
    schemaVersion: z.number().check(z.int(), z.positive()),
    gameId: GameIdSchema,
    gameDate: z.iso.date(),
    home: TeamSchema,
    away: TeamSchema,
    finalScoreHome: Count,
    finalScoreAway: Count,
    upstreamScoreDriftCount: Count,
    unresolvedAssistPlayerCount: Count,
    quarantinedPossCount: Count,
    plays: z.array(FoldedPlaySchema).check(z.minLength(1)),
    shots: z.array(BakedShotSchema),
    stints: z.array(StintSchema),
    collapseWindow: CollapseWindowSchema,
    clutchSplits: z.array(ClutchSplitSchema),
    dossier: CollapseDossierSchema,
    diagnoses: z.array(PublishedDiagnosisSchema),
  })
  .check(z.superRefine((bundle, ctx) => {
    const playActions = new Set(bundle.plays.map((p) => p.actionNumber));
    const byId = new Map(bundle.dossier.findings.map((f) => [f.findingId, f]));

    bundle.dossier.findings.forEach((finding, fi) => {
      finding.eligibleActionNumbers.forEach((an, ai) => {
        if (!playActions.has(an)) {
          ctx.addIssue({
            code: "custom",
            path: ["dossier", "findings", fi, "eligibleActionNumbers", ai],
            message: `eligible actionNumber ${an} is not present in bundle.plays`,
          });
        }
      });
    });

    bundle.diagnoses.forEach((diag, di) => {
      if (diag.status === "insufficient_evidence") {
        if (bundle.dossier.findings.length > 0) {
          ctx.addIssue({
            code: "custom",
            path: ["diagnoses", di, "status"],
            message: "insufficient_evidence is only valid when dossier.findings is empty",
          });
        }
        return;
      }
      diag.claims.forEach((claim, ci) => {
        const finding = byId.get(claim.findingId);
        if (!finding) {
          ctx.addIssue({
            code: "custom",
            path: ["diagnoses", di, "claims", ci, "findingId"],
            message: `findingId ${claim.findingId} is not present in dossier.findings`,
          });
          return;
        }
        if (!finding.allowedTemplateIds.includes(claim.templateId)) {
          ctx.addIssue({
            code: "custom",
            path: ["diagnoses", di, "claims", ci, "templateId"],
            message: `templateId ${claim.templateId} is not allowed for ${claim.findingId}`,
          });
        }
        const eligible = new Set(finding.eligibleActionNumbers);
        claim.exampleActionNumbers.forEach((an, ai) => {
          if (!eligible.has(an) || !playActions.has(an)) {
            ctx.addIssue({
              code: "custom",
              path: ["diagnoses", di, "claims", ci, "exampleActionNumbers", ai],
              message: `actionNumber ${an} must appear in both ${claim.findingId}.eligibleActionNumbers and bundle.plays`,
            });
          }
        });
      });
    });
  }));
export type GameBundle = z.infer<typeof GameBundleSchema>;
