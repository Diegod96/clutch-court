import * as z from "zod/mini";
import { Count, distinct, Tricode } from "./core.js";

const PositiveInt = z.number().check(z.int(), z.positive());

// ---------- Slice 2: season shot profiles (hexbin + EB shrinkage) ----------

export const BaselineVersionSchema = z.literal("v2-hex15-eb15");
export type BaselineVersion = z.infer<typeof BaselineVersionSchema>;

export const HalfCourtZoneSchema = z.enum(["rim", "non_rim_paint", "midrange", "corner_3", "above_break_3"]);
export type HalfCourtZone = z.infer<typeof HalfCourtZoneSchema>;

/** One pointy-top axial hex cell; `expectedPts` is the shot-mix-weighted league expectation (4 dp). */
export const HexBinRecordSchema = z
  .object({
    q: z.number().check(z.int()),
    r: z.number().check(z.int()),
    fga: PositiveInt,
    fgm: Count,
    pts: Count,
    twoFga: Count,
    threeFga: Count,
    expectedPts: z.number().check(z.nonnegative()),
  })
  .check(z.superRefine((b, ctx) => {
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
  }));
export type HexBinRecord = z.infer<typeof HexBinRecordSchema>;

export const ZoneSplitSummarySchema = z
  .object({
    zone: HalfCourtZoneSchema,
    fga: Count,
    fgm: Count,
    pts: Count,
    share: z.nullable(z.number().check(z.gte(0), z.lte(1))),
    fgPct: z.nullable(z.number().check(z.gte(0), z.lte(1))),
    pps: z.nullable(z.number().check(z.gte(0), z.lte(3))),
  })
  .check(z.superRefine((zRow, ctx) => {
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
  }));
export type ZoneSplitSummary = z.infer<typeof ZoneSplitSummarySchema>;

/** `totalFga` counts every FGA (heaves and unknown-location shots included); zone shares use half-court FGA only. */
export const SeasonShotSplitDataSchema = z
  .object({
    totalFga: Count,
    totalFgm: Count,
    totalPts: Count,
    heaveCount: Count,
    unknownCoordCount: Count,
    zones: z.array(ZoneSplitSummarySchema).check(z.length(5)),
    bins: z.array(HexBinRecordSchema),
  })
  .check(z.superRefine((s, ctx) => {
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
  }));
export type SeasonShotSplitData = z.infer<typeof SeasonShotSplitDataSchema>;

export const SeasonSplitsRecordSchema = z.object({
  all: SeasonShotSplitDataSchema,
  q4: SeasonShotSplitDataSchema,
  clutch: SeasonShotSplitDataSchema,
});
export type SeasonSplitsRecord = z.infer<typeof SeasonSplitsRecordSchema>;

export const SplitCountsSummarySchema = z
  .object({ fga: Count, fgm: Count, pts: Count })
  .check(z.superRefine((c, ctx) => {
    if (c.fgm > c.fga) ctx.addIssue({ code: "custom", path: ["fgm"], message: "fgm must be <= fga" });
    if (c.pts < c.fgm * 2 || c.pts > c.fgm * 3) {
      ctx.addIssue({ code: "custom", path: ["pts"], message: "pts must be within [fgm * 2, fgm * 3]" });
    }
  }));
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
    playerName: z.string().check(z.minLength(1)),
    teamTricodes: z.array(Tricode).check(z.minLength(1)),
    primaryTricode: Tricode,
    splits: SplitCountsRecordSchema,
  })
  .check(z.superRefine((p, ctx) => {
    if (!distinct(p.teamTricodes)) {
      ctx.addIssue({ code: "custom", path: ["teamTricodes"], message: "teamTricodes must be distinct" });
    }
    if (!p.teamTricodes.includes(p.primaryTricode)) {
      ctx.addIssue({ code: "custom", path: ["primaryTricode"], message: "primaryTricode must appear in teamTricodes" });
    }
  }));
export type PlayerBaselineIndexEntry = z.infer<typeof PlayerBaselineIndexEntrySchema>;

const ZoneFgRate = z.number().check(z.gte(0), z.lte(1));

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
    revision: z.string().check(z.minLength(1)),
    schemaVersion: z.number().check(z.int(), z.positive()),
    baselineVersion: BaselineVersionSchema,
    hexRadius: z.literal(15),
    ebPriorStrength: z.literal(15),
    gameCount: Count,
    leagueZonePriors: LeagueZonePriorsSchema,
    league: SeasonSplitsRecordSchema,
    teams: z.array(TeamBaselineSummarySchema),
    players: z.array(PlayerBaselineIndexEntrySchema),
  })
  .check(z.superRefine((b, ctx) => {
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
  }));
export type SeasonBaselines = z.infer<typeof SeasonBaselinesSchema>;

export const PlayerShotProfileSchema = z.object({
  personId: PositiveInt,
  playerName: z.string().check(z.minLength(1)),
  splits: SeasonSplitsRecordSchema,
});
export type PlayerShotProfile = z.infer<typeof PlayerShotProfileSchema>;

/** `teams/<TRICODE>.json` */
export const TeamShotProfileSchema = z
  .object({
    revision: z.string().check(z.minLength(1)),
    schemaVersion: z.number().check(z.int(), z.positive()),
    baselineVersion: BaselineVersionSchema,
    hexRadius: z.literal(15),
    ebPriorStrength: z.literal(15),
    teamId: PositiveInt,
    tricode: Tricode,
    games: PositiveInt,
    splits: SeasonSplitsRecordSchema,
    players: z.array(PlayerShotProfileSchema),
  })
  .check(z.superRefine((t, ctx) => {
    if (!distinct(t.players.map((p) => p.personId))) {
      ctx.addIssue({ code: "custom", path: ["players"], message: "duplicate personId in team players" });
    }
  }));
export type TeamShotProfile = z.infer<typeof TeamShotProfileSchema>;
