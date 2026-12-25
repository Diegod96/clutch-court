import { en } from "zod/locales";
import * as z from "zod/mini";

// `zod/mini` ships without messages, and the UI shows them. Set once here for every `zod/mini` schema in the app.
z.config(en());

// ---------- Primitives & enums ----------

// Shared by the schema modules, not part of `../schemas.ts`.
export const Count = z.number().check(z.int(), z.nonnegative());
export const Tricode = z.string().check(z.regex(/^[A-Z]{2,4}$/));
export const TeamSchema = z.object({ teamId: z.number().check(z.int()), tricode: z.string().check(z.minLength(2), z.maxLength(4)) });
export const distinct = (xs: readonly unknown[]) => new Set(xs).size === xs.length;

export const GameIdSchema = z.string().check(z.regex(/^\d{10}$/));
export const ActionNumberSchema = z.number().check(z.int(), z.positive());
const Sha256 = z.string().check(z.regex(/^[0-9a-f]{64}$/));

export const FindingIdSchema = z.enum([
  "rim_share_drop",
  "midrange_surge",
  "three_point_cold_spell",
  "turnover_spike",
  "assist_rate_drop",
  "lineup_stint_swing",
]);
export type FindingId = z.infer<typeof FindingIdSchema>;

export const ProviderSchema = z.enum(["anthropic", "openai"]);
export type Provider = z.infer<typeof ProviderSchema>;

// ---------- Manifest & index ----------

export const ManifestSchema = z.object({
  revision: z.string().check(z.minLength(1)),
  previousRevision: z.nullable(z.string().check(z.minLength(1))),
  schemaVersion: z.number().check(z.int(), z.positive()),
  checkedAt: z.iso.datetime(),
  latestGameDate: z.iso.date(),
  builtAt: z.iso.datetime(),
  upstreamTag: z.string().check(z.minLength(1)),
  fileSha256: z.record(z.string(), Sha256),
  pendingGames: z.array(GameIdSchema),
  quarantinedGames: z.array(
    z.object({ gameId: GameIdSchema, code: z.string().check(z.minLength(1)), detail: z.string() }),
  ),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const GameIndexEntrySchema = z.object({
  gameId: GameIdSchema,
  gameDate: z.iso.date(),
  home: TeamSchema,
  away: TeamSchema,
  finalScoreHome: Count,
  finalScoreAway: Count,
  collapseDetected: z.boolean(),
  peakQ4Lead: z.number().check(z.int()),
  findingCount: Count,
});
export type GameIndexEntry = z.infer<typeof GameIndexEntrySchema>;

export const GameIndexSchema = z.object({
  revision: z.string().check(z.minLength(1)),
  schemaVersion: z.number().check(z.int(), z.positive()),
  games: z.array(GameIndexEntrySchema),
});
export type GameIndex = z.infer<typeof GameIndexSchema>;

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
const PositiveIntSearchParam = z.catch(
  z.pipe(
    z.optional(
      z.transform((val: unknown) => {
        if (typeof val === "number") return Number.isSafeInteger(val) && val > 0 ? val : undefined;
        if (typeof val === "string" && /^[1-9]\d*$/.test(val)) {
          const n = Number(val);
          return Number.isSafeInteger(n) ? n : undefined;
        }
        return undefined;
      }),
    ),
    z.optional(ActionNumberSchema),
  ),
  undefined,
);

/** TanStack Router `validateSearch`: malformed params degrade to safe defaults, never throw. */
export const FilmRoomSearchSchema = z.object({
  claim: z.catch(z.optional(FindingIdSchema), undefined),
  play: PositiveIntSearchParam,
  /** `<startActionNumber>-<endActionNumber>`; resolved against the game in window.ts. */
  range: z.catch(z.optional(z.string().check(z.regex(/^\d+-\d+$/))), undefined),
  provider: z.catch(ProviderSchema, "anthropic"),
});
export type FilmRoomSearch = z.infer<typeof FilmRoomSearchSchema>;

export const SeasonSplitSchema = z.enum(["all", "q4", "clutch"]);
export type SeasonSplit = z.infer<typeof SeasonSplitSchema>;

// ---------- Shot Explorer URL search params ----------

export const ShotExplorerScopeSchema = z.enum(["league", "team", "player"]);
export type ShotExplorerScope = z.infer<typeof ShotExplorerScopeSchema>;

export const ShotExplorerMetricSchema = z.enum(["pps", "efg"]);
export type ShotExplorerMetric = z.infer<typeof ShotExplorerMetricSchema>;

/** TanStack Router `validateSearch`: malformed or repeated params degrade to safe defaults, never throw. */
export const ShotExplorerSearchSchema = z.object({
  scope: z.catch(ShotExplorerScopeSchema, "league"),
  team: z.catch(z.optional(Tricode), undefined),
  player: PositiveIntSearchParam,
  split: z.catch(SeasonSplitSchema, "all"),
  metric: z.catch(ShotExplorerMetricSchema, "pps"),
  minFga: z.catch(z.pipe(PositiveIntSearchParam, z.optional(z.number().check(z.lte(100)))), undefined),
});
export type ShotExplorerSearch = z.infer<typeof ShotExplorerSearchSchema>;

/** Accepts a raw query string (`?a=1&a=2` keeps repeats as arrays) or an already-parsed search object. */
export function parseShotExplorerSearch(raw: string | Readonly<Record<string, unknown>>): ShotExplorerSearch {
  const input = typeof raw === "string" ? parseRawSearch(raw) : raw;
  const result = ShotExplorerSearchSchema.safeParse(input);
  return result.success ? result.data : ShotExplorerSearchSchema.parse({});
}
