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
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const prev = Object.hasOwn(out, k) ? out[k] : undefined;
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

// ---------- Slice 2: season shot profiles (hexbin + EB shrinkage) ----------

export const BaselineVersionSchema = z.literal("v2-hex15-eb15");
export type BaselineVersion = z.infer<typeof BaselineVersionSchema>;

export const HalfCourtZoneSchema = z.enum(["rim", "non_rim_paint", "midrange", "corner_3", "above_break_3"]);
export type HalfCourtZone = z.infer<typeof HalfCourtZoneSchema>;

export const SeasonSplitSchema = z.enum(["all", "q4", "clutch"]);
export type SeasonSplit = z.infer<typeof SeasonSplitSchema>;

const Tricode = z.string().regex(/^[A-Z]{2,4}$/);
const PositiveInt = z.number().int().positive();

/** One pointy-top axial hex cell; `expectedPts` is the shot-mix-weighted league expectation (4 dp). */
export const HexBinRecordSchema = z
  .object({
    q: z.number().int(),
    r: z.number().int(),
    fga: PositiveInt,
    fgm: Count,
    pts: Count,
    twoFga: Count,
    threeFga: Count,
    expectedPts: z.number().nonnegative(),
  })
  .superRefine((b, ctx) => {
    if (b.fgm > b.fga) ctx.addIssue({ code: "custom", path: ["fgm"], message: "fgm must be <= fga" });
    if (b.twoFga + b.threeFga !== b.fga) {
      ctx.addIssue({ code: "custom", path: ["twoFga"], message: "twoFga + threeFga must equal fga" });
    }
    const minPts = 2 * b.fgm + Math.max(0, b.fgm - b.twoFga);
    const maxPts = 2 * b.fgm + Math.min(b.fgm, b.threeFga);
    if (b.pts < minPts || b.pts > maxPts) {
      ctx.addIssue({ code: "custom", path: ["pts"], message: `pts must be within [${minPts}, ${maxPts}]` });
    }
    const maxExpected = b.twoFga * 2 + b.threeFga * 3;
    if (b.expectedPts > maxExpected) {
      ctx.addIssue({ code: "custom", path: ["expectedPts"], message: `expectedPts must be <= ${maxExpected}` });
    }
  });
export type HexBinRecord = z.infer<typeof HexBinRecordSchema>;

export const ZoneSplitSummarySchema = z
  .object({
    zone: HalfCourtZoneSchema,
    fga: Count,
    fgm: Count,
    pts: Count,
    share: z.number().min(0).max(1).nullable(),
    fgPct: z.number().min(0).max(1).nullable(),
    pps: z.number().min(0).max(3).nullable(),
  })
  .superRefine((zRow, ctx) => {
    if (zRow.fgm > zRow.fga) ctx.addIssue({ code: "custom", path: ["fgm"], message: "fgm must be <= fga" });
    if (zRow.pts < zRow.fgm * 2 || zRow.pts > zRow.fgm * 3) {
      ctx.addIssue({ code: "custom", path: ["pts"], message: "pts must be within [fgm * 2, fgm * 3]" });
    }
    if ((zRow.fga === 0) !== (zRow.fgPct === null)) {
      ctx.addIssue({ code: "custom", path: ["fgPct"], message: "fgPct must be null iff fga === 0" });
    }
    if ((zRow.fga === 0) !== (zRow.pps === null)) {
      ctx.addIssue({ code: "custom", path: ["pps"], message: "pps must be null iff fga === 0" });
    }
  });
export type ZoneSplitSummary = z.infer<typeof ZoneSplitSummarySchema>;

/** `totalFga` counts every FGA (heaves and unknown-location shots included); zone shares use half-court FGA only. */
export const SeasonShotSplitDataSchema = z
  .object({
    totalFga: Count,
    totalFgm: Count,
    totalPts: Count,
    heaveCount: Count,
    unknownCoordCount: Count,
    zones: z.array(ZoneSplitSummarySchema).length(5),
    bins: z.array(HexBinRecordSchema),
  })
  .superRefine((s, ctx) => {
    if (s.totalFgm > s.totalFga) {
      ctx.addIssue({ code: "custom", path: ["totalFgm"], message: "totalFgm must be <= totalFga" });
    }
    if (s.totalPts < s.totalFgm * 2 || s.totalPts > s.totalFgm * 3) {
      ctx.addIssue({ code: "custom", path: ["totalPts"], message: "totalPts must be within [totalFgm * 2, totalFgm * 3]" });
    }
    const canonicalZones = HalfCourtZoneSchema.options;
    let zoneFga = 0;
    let zoneFgm = 0;
    let zonePts = 0;
    s.zones.forEach((zRow, i) => {
      if (zRow.zone !== canonicalZones[i]) {
        ctx.addIssue({ code: "custom", path: ["zones", i, "zone"], message: `expected zone "${canonicalZones[i]}"` });
      }
      zoneFga += zRow.fga;
      zoneFgm += zRow.fgm;
      zonePts += zRow.pts;
    });
    if (zoneFga + s.heaveCount + s.unknownCoordCount !== s.totalFga) {
      ctx.addIssue({
        code: "custom",
        path: ["totalFga"],
        message: "sum(zones.fga) + heaveCount + unknownCoordCount must equal totalFga",
      });
    }
    if (zoneFgm > s.totalFgm) {
      ctx.addIssue({ code: "custom", path: ["totalFgm"], message: "sum(zones.fgm) must be <= totalFgm" });
    }
    if (zonePts > s.totalPts) {
      ctx.addIssue({ code: "custom", path: ["totalPts"], message: "sum(zones.pts) must be <= totalPts" });
    }
    s.zones.forEach((zRow, i) => {
      if ((zoneFga === 0) !== (zRow.share === null)) {
        ctx.addIssue({ code: "custom", path: ["zones", i, "share"], message: "share must be null iff half-court fga === 0" });
      }
    });
    if (!distinct(s.bins.map((b) => `${b.q},${b.r}`))) {
      ctx.addIssue({ code: "custom", path: ["bins"], message: "duplicate (q, r) hex bin" });
    }
    const binFga = s.bins.reduce((n, b) => n + b.fga, 0);
    const binFgm = s.bins.reduce((n, b) => n + b.fgm, 0);
    const binPts = s.bins.reduce((n, b) => n + b.pts, 0);
    if (binFga !== zoneFga || binFgm !== zoneFgm || binPts !== zonePts) {
      ctx.addIssue({ code: "custom", path: ["bins"], message: "bin totals must match half-court zone totals" });
    }
  });
export type SeasonShotSplitData = z.infer<typeof SeasonShotSplitDataSchema>;

export const SeasonSplitsRecordSchema = z.object({
  all: SeasonShotSplitDataSchema,
  q4: SeasonShotSplitDataSchema,
  clutch: SeasonShotSplitDataSchema,
});
export type SeasonSplitsRecord = z.infer<typeof SeasonSplitsRecordSchema>;

export const SplitCountsSummarySchema = z
  .object({ fga: Count, fgm: Count, pts: Count })
  .superRefine((c, ctx) => {
    if (c.fgm > c.fga) ctx.addIssue({ code: "custom", path: ["fgm"], message: "fgm must be <= fga" });
    if (c.pts < c.fgm * 2 || c.pts > c.fgm * 3) {
      ctx.addIssue({ code: "custom", path: ["pts"], message: "pts must be within [fgm * 2, fgm * 3]" });
    }
  });
export type SplitCountsSummary = z.infer<typeof SplitCountsSummarySchema>;

const SplitCountsRecordSchema = z.object({
  all: SplitCountsSummarySchema,
  q4: SplitCountsSummarySchema,
  clutch: SplitCountsSummarySchema,
});

export const TeamBaselineSummarySchema = z.object({
  teamId: PositiveInt,
  tricode: Tricode,
  games: PositiveInt,
  splits: SplitCountsRecordSchema,
});
export type TeamBaselineSummary = z.infer<typeof TeamBaselineSummarySchema>;

export const PlayerBaselineIndexEntrySchema = z
  .object({
    personId: PositiveInt,
    playerName: z.string().min(1),
    teamTricodes: z.array(Tricode).min(1),
    primaryTricode: Tricode,
    splits: SplitCountsRecordSchema,
  })
  .superRefine((p, ctx) => {
    if (!distinct(p.teamTricodes)) {
      ctx.addIssue({ code: "custom", path: ["teamTricodes"], message: "teamTricodes must be distinct" });
    }
    if (!p.teamTricodes.includes(p.primaryTricode)) {
      ctx.addIssue({ code: "custom", path: ["primaryTricode"], message: "primaryTricode must appear in teamTricodes" });
    }
  });
export type PlayerBaselineIndexEntry = z.infer<typeof PlayerBaselineIndexEntrySchema>;

const ZoneFgRate = z.number().min(0).max(1);

/** Explicit 5-key object so the inferred type stays a non-optional `Record<HalfCourtZone, number>`. */
export const LeagueZonePriorsSchema = z.object({
  rim: ZoneFgRate,
  non_rim_paint: ZoneFgRate,
  midrange: ZoneFgRate,
  corner_3: ZoneFgRate,
  above_break_3: ZoneFgRate,
});
export type LeagueZonePriors = z.infer<typeof LeagueZonePriorsSchema>;

/** `baselines.json` */
export const SeasonBaselinesSchema = z
  .object({
    revision: z.string().min(1),
    schemaVersion: z.number().int().positive(),
    baselineVersion: BaselineVersionSchema,
    hexRadius: z.literal(15),
    ebPriorStrength: z.literal(15),
    gameCount: Count,
    leagueZonePriors: LeagueZonePriorsSchema,
    league: SeasonSplitsRecordSchema,
    teams: z.array(TeamBaselineSummarySchema),
    players: z.array(PlayerBaselineIndexEntrySchema),
  })
  .superRefine((b, ctx) => {
    if (!distinct(b.teams.map((t) => t.teamId))) {
      ctx.addIssue({ code: "custom", path: ["teams"], message: "duplicate teamId in teams" });
    }
    if (!distinct(b.teams.map((t) => t.tricode))) {
      ctx.addIssue({ code: "custom", path: ["teams"], message: "duplicate tricode in teams" });
    }
    if (!distinct(b.players.map((p) => p.personId))) {
      ctx.addIssue({ code: "custom", path: ["players"], message: "duplicate personId in players" });
    }
    const knownTeams = new Set(b.teams.map((t) => t.tricode));
    b.players.forEach((p, pi) => {
      p.teamTricodes.forEach((tri, ti) => {
        if (!knownTeams.has(tri)) {
          ctx.addIssue({
            code: "custom",
            path: ["players", pi, "teamTricodes", ti],
            message: `unknown team tricode "${tri}"`,
          });
        }
      });
    });
  });
export type SeasonBaselines = z.infer<typeof SeasonBaselinesSchema>;

export const PlayerShotProfileSchema = z.object({
  personId: PositiveInt,
  playerName: z.string().min(1),
  splits: SeasonSplitsRecordSchema,
});
export type PlayerShotProfile = z.infer<typeof PlayerShotProfileSchema>;

/** `teams/<TRICODE>.json` */
export const TeamShotProfileSchema = z
  .object({
    revision: z.string().min(1),
    schemaVersion: z.number().int().positive(),
    baselineVersion: BaselineVersionSchema,
    hexRadius: z.literal(15),
    ebPriorStrength: z.literal(15),
    teamId: PositiveInt,
    tricode: Tricode,
    games: PositiveInt,
    splits: SeasonSplitsRecordSchema,
    players: z.array(PlayerShotProfileSchema),
  })
  .superRefine((t, ctx) => {
    if (!distinct(t.players.map((p) => p.personId))) {
      ctx.addIssue({ code: "custom", path: ["players"], message: "duplicate personId in team players" });
    }
  });
export type TeamShotProfile = z.infer<typeof TeamShotProfileSchema>;

// ---------- Shot Explorer URL search params ----------

export const ShotExplorerScopeSchema = z.enum(["league", "team", "player"]);
export type ShotExplorerScope = z.infer<typeof ShotExplorerScopeSchema>;

export const ShotExplorerMetricSchema = z.enum(["pps", "efg"]);
export type ShotExplorerMetric = z.infer<typeof ShotExplorerMetricSchema>;

/** TanStack Router `validateSearch`: malformed or repeated params degrade to safe defaults, never throw. */
export const ShotExplorerSearchSchema = z.object({
  scope: ShotExplorerScopeSchema.catch("league"),
  team: Tricode.optional().catch(undefined),
  player: PositiveIntSearchParam,
  split: SeasonSplitSchema.catch("all"),
  metric: ShotExplorerMetricSchema.catch("pps"),
  minFga: PositiveIntSearchParam.pipe(z.number().max(100).optional()).catch(undefined),
});
export type ShotExplorerSearch = z.infer<typeof ShotExplorerSearchSchema>;

/** Accepts a raw query string (`?a=1&a=2` keeps repeats as arrays) or an already-parsed search object. */
export function parseShotExplorerSearch(raw: string | Readonly<Record<string, unknown>>): ShotExplorerSearch {
  const input = typeof raw === "string" ? parseRawSearch(raw) : raw;
  const result = ShotExplorerSearchSchema.safeParse(input);
  return result.success ? result.data : ShotExplorerSearchSchema.parse({});
}
