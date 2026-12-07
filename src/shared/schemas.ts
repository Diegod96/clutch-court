import { z } from "zod";

// ---------- Primitives & enums ----------

export const GameIdSchema = z.string().regex(/^\d{10}$/);
export const ActionNumberSchema = z.number().int().positive();
const Count = z.number().int().nonnegative();
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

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

export const FindingIdSchema = z.enum([
  "rim_share_drop",
  "midrange_surge",
  "three_point_cold_spell",
  "turnover_spike",
  "assist_rate_drop",
  "lineup_stint_swing",
]);
export type FindingId = z.infer<typeof FindingIdSchema>;

export const TemplateIdSchema = z.enum(["primary_driver", "compounding_factor", "turning_point"]);
export type TemplateId = z.infer<typeof TemplateIdSchema>;

export const FallbackReasonSchema = z.enum([
  "PROVIDER_ERROR",
  "PROVIDER_REFUSAL",
  "VALIDATION_EXHAUSTED",
  "BUDGET_DEFERRED",
]);
export type FallbackReason = z.infer<typeof FallbackReasonSchema>;

export const ProviderSchema = z.enum(["anthropic", "openai"]);
export type Provider = z.infer<typeof ProviderSchema>;

export const AssistStatusSchema = z.enum(["resolved", "unresolved", "none"]);

// ---------- Manifest & index ----------

export const ManifestSchema = z.object({
  revision: z.string().min(1),
  previousRevision: z.string().min(1).nullable(),
  schemaVersion: z.number().int().positive(),
  checkedAt: z.iso.datetime(),
  latestGameDate: z.iso.date(),
  builtAt: z.iso.datetime(),
  upstreamTag: z.string().min(1),
  fileSha256: z.record(z.string(), Sha256),
  pendingGames: z.array(GameIdSchema),
  quarantinedGames: z.array(
    z.object({ gameId: GameIdSchema, code: z.string().min(1), detail: z.string() }),
  ),
});
export type Manifest = z.infer<typeof ManifestSchema>;

const TeamSchema = z.object({ teamId: z.number().int(), tricode: z.string().min(2).max(4) });

export const GameIndexEntrySchema = z.object({
  gameId: GameIdSchema,
  gameDate: z.iso.date(),
  home: TeamSchema,
  away: TeamSchema,
  finalScoreHome: Count,
  finalScoreAway: Count,
  collapseDetected: z.boolean(),
  peakQ4Lead: z.number().int(),
  findingCount: Count,
});
export type GameIndexEntry = z.infer<typeof GameIndexEntrySchema>;

export const GameIndexSchema = z.object({
  revision: z.string().min(1),
  schemaVersion: z.number().int().positive(),
  games: z.array(GameIndexEntrySchema),
});
export type GameIndex = z.infer<typeof GameIndexSchema>;

// ---------- Baked game data ----------

export const FoldedPlaySchema = z.object({
  actionNumber: ActionNumberSchema,
  orderIndex: z.number().int(),
  period: z.number().int().positive(),
  clock: z.string(),
  secondsRemaining: z.number().nonnegative(),
  teamId: z.number().int().nullable(),
  location: z.enum(["h", "v"]).nullable(),
  personId: z.number().int().nullable(),
  playerName: z.string().nullable(),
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
  stealPersonId: z.number().int().nullable(),
  blockPersonId: z.number().int().nullable(),
  secondaryDescription: z.string().nullable(),
  lineupConflict: z.boolean(),
});
export type FoldedPlay = z.infer<typeof FoldedPlaySchema>;

export const BakedShotSchema = z.object({
  actionNumber: ActionNumberSchema,
  orderIndex: z.number().int(),
  period: z.number().int().positive(),
  secondsRemaining: z.number().nonnegative(),
  teamId: z.number().int(),
  personId: z.number().int(),
  playerName: z.string(),
  /** Tenths of a foot from the hoop at (0,0); null when upstream coordinates are missing. */
  xLegacy: z.number().nullable(),
  yLegacy: z.number().nullable(),
  shotDistance: z.number().nullable(),
  shotValue: z.union([z.literal(2), z.literal(3)]),
  isMade: z.boolean(),
  zone: ShotZoneSchema,
  isHeave: z.boolean(),
  isAssisted: z.boolean(),
  assistPersonId: z.number().int().nullable(),
  assistStatus: AssistStatusSchema,
});
export type BakedShot = z.infer<typeof BakedShotSchema>;

export const StintSchema = z.object({
  teamId: z.number().int(),
  period: z.number().int().positive(),
  /** Sorted 5-ID tuple `p1-p2-p3-p4-p5`. */
  lineupKey: z.string(),
  playerIds: z.array(z.number().int()),
  startOrderIndex: z.number().int(),
  endOrderIndex: z.number().int(),
  startActionNumber: ActionNumberSchema,
  endActionNumber: ActionNumberSchema,
  verified: z.boolean(),
  quarantineReason: z.string().nullable(),
  stintOffPoss: Count,
  stintDefPoss: Count,
  stintPlusMinus: z.number().int(),
  /** Per-100 on/off swing; null below the >= 8 possession denominators or when suppressed. */
  onOffNet: z.number().nullable(),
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
  loserTeamId: z.number().int(),
  q4OpenMargin: z.number().int(),
  peakQ4Lead: z.number().int(),
  peakGameLead: z.number().int(),
  collapseDetected: z.boolean(),
  /** Last occurrence of peakQ4Lead; null when it is the Q4 opening state or no collapse. */
  peakActionNumber: ActionNumberSchema.nullable(),
  /** Whole window; null when collapseDetected is false. */
  window: ActionSpanSchema.nullable(),
  /** Q4 regulation and each OT period, in game order. Empty when collapseDetected is false. */
  periods: z.array(ActionSpanSchema.extend({ period: z.number().int().min(4) })),
});
export type CollapseWindow = z.infer<typeof CollapseWindowSchema>;

export const ClutchSplitSchema = z.object({
  teamId: z.number().int(),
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
  value: z.number().nullable(),
});

export const RateFindingMetricSchema = z.object({
  kind: z.literal("rate"),
  window: RatioSchema,
  baseline: RatioSchema,
  delta: z.number().nullable(),
});

export const StintSwingFindingMetricSchema = z.object({
  kind: z.literal("stint_swing"),
  /** Signed stint point differential (e.g., <= -6). */
  plusMinus: z.number().int(),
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
    teamId: z.number().int(),
    metric: FindingMetricSchema,
    window: ActionSpanSchema.extend({ label: z.string().min(1) }),
    allowedTemplateIds: z.array(TemplateIdSchema).min(1),
    eligibleActionNumbers: z.array(ActionNumberSchema).min(1),
  })
  .superRefine((f, ctx) => {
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
  });
export type DossierFinding = z.infer<typeof DossierFindingSchema>;

export const CollapseDossierSchema = z.object({
  gameId: GameIdSchema,
  teamId: z.number().int(),
  metricVersion: z.literal("v1-T8"),
  findings: z
    .array(DossierFindingSchema)
    .refine((fs) => new Set(fs.map((f) => f.findingId)).size === fs.length, "dossier findingIds must be unique"),
});
export type CollapseDossier = z.infer<typeof CollapseDossierSchema>;

/**
 * Model-facing structured-output schema. Deliberately flat: every field required,
 * no unions / refine / transform, so OpenAI and Anthropic strict JSON Schema accept it.
 * Membership and template checks happen deterministically after parsing.
 */
export const ModelDiagnosisSchema = z.object({
  claims: z.array(
    z.object({
      findingId: z.string(),
      templateId: z.string(),
      exampleActionNumbers: z.array(z.number().int().positive()),
    }),
  ),
});
export type ModelDiagnosis = z.infer<typeof ModelDiagnosisSchema>;

const distinct = (xs: readonly unknown[]) => new Set(xs).size === xs.length;

export const PublishedClaimSchema = z.object({
  findingId: FindingIdSchema,
  templateId: TemplateIdSchema,
  exampleActionNumbers: z
    .array(ActionNumberSchema)
    .min(1)
    .max(3)
    .refine(distinct, "exampleActionNumbers must be distinct"),
});
export type PublishedClaim = z.infer<typeof PublishedClaimSchema>;

const DiagnosisMeta = {
  provider: ProviderSchema,
  modelId: z.string().min(1),
  promptVersion: z.string().min(1).optional(),
  fallbackReason: FallbackReasonSchema.nullable(),
  refusalAttempts: Count,
};

export const PublishedDiagnosisSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("diagnosed"),
    claims: z
      .array(PublishedClaimSchema)
      .min(1)
      .max(4)
      .refine((cs) => distinct(cs.map((c) => c.findingId)), "findingIds must be unique"),
    ...DiagnosisMeta,
  }),
  z.object({
    status: z.literal("insufficient_evidence"),
    claims: z.array(PublishedClaimSchema).max(0),
    ...DiagnosisMeta,
  }),
]);
export type PublishedDiagnosis = z.infer<typeof PublishedDiagnosisSchema>;

// ---------- Per-game bundle ----------

export const GameBundleSchema = z
  .object({
    schemaVersion: z.number().int().positive(),
    gameId: GameIdSchema,
    gameDate: z.iso.date(),
    home: TeamSchema,
    away: TeamSchema,
    finalScoreHome: Count,
    finalScoreAway: Count,
    upstreamScoreDriftCount: Count,
    unresolvedAssistPlayerCount: Count,
    quarantinedPossCount: Count,
    plays: z.array(FoldedPlaySchema).min(1),
    shots: z.array(BakedShotSchema),
    stints: z.array(StintSchema),
    collapseWindow: CollapseWindowSchema,
    clutchSplits: z.array(ClutchSplitSchema),
    dossier: CollapseDossierSchema,
    diagnoses: z.array(PublishedDiagnosisSchema),
  })
  .superRefine((bundle, ctx) => {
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
  });
export type GameBundle = z.infer<typeof GameBundleSchema>;

// ---------- Film Room URL search params ----------

/** Preserves raw query strings for TanStack Router (repeated keys stay arrays so schemas reject them). */
export function parseRawSearch(searchStr: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(searchStr)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

export function stringifyRawSearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(search)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** Strict positive-integer search param: rejects booleans, arrays, floats, signs, and leading zeros. */
const PositiveIntSearchParam = z
  .preprocess((val) => {
    if (typeof val === "number") return Number.isSafeInteger(val) && val > 0 ? val : undefined;
    if (typeof val === "string" && /^[1-9]\d*$/.test(val)) {
      const n = Number(val);
      return Number.isSafeInteger(n) ? n : undefined;
    }
    return undefined;
  }, ActionNumberSchema.optional())
  .catch(undefined);

/** TanStack Router `validateSearch`: malformed params degrade to safe defaults, never throw. */
export const FilmRoomSearchSchema = z.object({
  claim: FindingIdSchema.optional().catch(undefined),
  play: PositiveIntSearchParam,
  /** `<startActionNumber>-<endActionNumber>`; resolved against the game in window.ts. */
  range: z
    .string()
    .regex(/^\d+-\d+$/)
    .optional()
    .catch(undefined),
  provider: ProviderSchema.catch("anthropic"),
});
export type FilmRoomSearch = z.infer<typeof FilmRoomSearchSchema>;
