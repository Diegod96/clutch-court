import * as z from "zod/mini";
import { binShots, FALLBACK_LEAGUE_ZONE_FG } from "./hexbin.js";
import { GameIdSchema, type SeasonSplit } from "./schemas/core.js";
import { type ShotZone, ShotZoneSchema } from "./schemas/game.js";
import { type HalfCourtZone, SeasonShotSplitDataSchema } from "./schemas/season.js";
import { classifyShotZone, resolveCdnShotCoords } from "./zones.js";

// Slice 3 provisional live engine: deterministic analysis of cdn.nba.com live JSON.
// Zod + pure TS only (no DuckDB, no Node APIs) so the browser SPA and the Cloudflare Worker can both import it.
// No AI runs on provisional games; the nightly hoopR bake stays the source of truth.

export const PROVISIONAL_DATA_NOTE =
  "Provisional: computed live from cdn.nba.com play-by-play and box score. Lineup stint on/off swings and " +
  "official possession rates wait for the nightly SportsDataverse hoopR bake.";

/** Slice 1 collapse rule: the eventual loser led by >= 8 at some point in Q4. */
export const COLLAPSE_Q4_LEAD = 8;
/** A live Q4/OT game is on collapse watch once that lead is down to <= 5 (or gone). */
export const COLLAPSE_WATCH_MARGIN = 5;

const Count = z.number().check(z.int(), z.nonnegative());
const Rate = z.nullable(z.number().check(z.gte(0), z.lte(1)));
const Tricode = z.string().check(z.minLength(2), z.maxLength(4));

export const LiveGameStatusSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type LiveGameStatus = z.infer<typeof LiveGameStatusSchema>;

// ---------- Scoreboard contracts ----------

export const LiveScoreboardTeamSchema = z.object({
  teamId: z.number().check(z.int()),
  teamTricode: Tricode,
  teamCity: z.string(),
  teamName: z.string(),
  score: Count,
  wins: z.nullable(Count),
  losses: z.nullable(Count),
});
export type LiveScoreboardTeam = z.infer<typeof LiveScoreboardTeamSchema>;

export const LiveScoreboardGameSchema = z.object({
  gameId: GameIdSchema,
  gameStatus: LiveGameStatusSchema,
  gameStatusText: z.string(),
  period: Count,
  /** ISO-8601 duration (`PT05M12.00S`) or `""` when not running. */
  gameClock: z.string(),
  gameTimeUTC: z.string(),
  gameDate: z.iso.date(),
  homeTeam: LiveScoreboardTeamSchema,
  awayTeam: LiveScoreboardTeamSchema,
});
export type LiveScoreboardGame = z.infer<typeof LiveScoreboardGameSchema>;

export const LiveScoreboardResponseSchema = z.object({
  source: z.enum(["today", "recent"]),
  fetchedAt: z.iso.datetime(),
  /** Scoreboard date (today) or the latest included date (recent); null when nothing qualifies. */
  gameDate: z.nullable(z.iso.date()),
  games: z.array(LiveScoreboardGameSchema),
});
export type LiveScoreboardResponse = z.infer<typeof LiveScoreboardResponseSchema>;

// ---------- Provisional game contract ----------

export const LiveEventKindSchema = z.enum([
  "period_start",
  "period_end",
  "fg_made",
  "fg_missed",
  "free_throw",
  "turnover",
  "score",
]);
export type LiveEventKind = z.infer<typeof LiveEventKindSchema>;

export const MarginPointSchema = z.object({
  actionNumber: z.number().check(z.int()),
  period: z.number().check(z.int(), z.positive()),
  clockSeconds: z.number().check(z.nonnegative()),
  clockDisplay: z.string(),
  scoreHome: Count,
  scoreAway: Count,
  homeMargin: z.number().check(z.int()),
  description: z.string(),
  teamTricode: z.nullable(Tricode),
  eventKind: LiveEventKindSchema,
});
export type MarginPoint = z.infer<typeof MarginPointSchema>;

export const CollapseStatusSchema = z.enum(["provisional_collapse", "collapse_watch", "none"]);
export type CollapseStatus = z.infer<typeof CollapseStatusSchema>;

export const LiveCollapseSchema = z.object({
  collapseStatus: CollapseStatusSchema,
  /** Q4 peak lead of the team under watch (the eventual loser once Final); null when no team led in Q4. */
  peakLead: z.nullable(Count),
  peakLeadTeamTricode: z.nullable(Tricode),
  peakLeadPeriod: z.nullable(z.number().check(z.int(), z.positive())),
  peakLeadClock: z.nullable(z.string()),
  peakLeadActionNumber: z.nullable(z.number().check(z.int())),
  /** `peakLead − current margin` of that team (e.g. +19 → −6 is a 25-point swing). */
  swingMargin: z.nullable(z.number().check(z.int())),
});
export type LiveCollapse = z.infer<typeof LiveCollapseSchema>;

export const LiveShotSchema = z.object({
  actionNumber: z.number().check(z.int()),
  period: z.number().check(z.int(), z.positive()),
  clockDisplay: z.string(),
  teamTricode: Tricode,
  personId: z.number().check(z.int()),
  playerName: z.string(),
  /** Legacy tenths-of-a-foot coordinates, hoop at (0, 0). */
  x: z.nullable(z.number()),
  y: z.nullable(z.number()),
  shotValue: z.union([z.literal(2), z.literal(3)]),
  made: z.boolean(),
  zone: ShotZoneSchema,
  isClutch: z.boolean(),
  description: z.string(),
});
export type LiveShot = z.infer<typeof LiveShotSchema>;

export const LiveSplitSummarySchema = z.object({
  fga: Count,
  fgm: Count,
  fgPct: Rate,
  fg3a: Count,
  fg3m: Count,
  fg3Pct: Rate,
  efgPct: z.nullable(z.number().check(z.gte(0), z.lte(1.5))),
  rimShare: Rate,
  midrangeShare: Rate,
  assistedFgm: Count,
  assistedRate: Rate,
  turnovers: Count,
  /** Slice 2 hexbin + 5-zone breakdown (`binShots`). */
  chart: SeasonShotSplitDataSchema,
});
export type LiveSplitSummary = z.infer<typeof LiveSplitSummarySchema>;

export const LivePlayerSchema = z.object({
  personId: z.number().check(z.int()),
  name: z.string(),
  nameI: z.string(),
  jerseyNum: z.string(),
  starter: z.boolean(),
  oncourt: z.boolean(),
  /** Decimal minutes. */
  minutes: z.number().check(z.nonnegative()),
  points: Count,
  fgm: Count,
  fga: Count,
  fg3m: Count,
  fg3a: Count,
  assists: Count,
  turnovers: Count,
  rebounds: Count,
  plusMinus: z.number().check(z.int()),
});
export type LivePlayer = z.infer<typeof LivePlayerSchema>;

export const LiveTeamSchema = z.object({
  teamId: z.number().check(z.int()),
  teamTricode: Tricode,
  teamCity: z.string(),
  teamName: z.string(),
  score: Count,
  splits: z.object({ all: LiveSplitSummarySchema, q4: LiveSplitSummarySchema, clutch: LiveSplitSummarySchema }),
  onCourt: z.array(z.number().check(z.int())),
  starters: z.array(z.number().check(z.int())),
  /** Players who appeared, by points then minutes. */
  players: z.array(LivePlayerSchema),
});
export type LiveTeam = z.infer<typeof LiveTeamSchema>;

export const ProvisionalLiveGameSchema = z.object({
  provisional: z.literal(true),
  dataNote: z.string().check(z.minLength(1)),
  gameId: GameIdSchema,
  gameStatus: LiveGameStatusSchema,
  gameStatusText: z.string(),
  period: Count,
  gameClock: z.string(),
  homeTeam: LiveTeamSchema,
  awayTeam: LiveTeamSchema,
  timeline: z.array(MarginPointSchema),
  q4PeakLead: z.object({ home: Count, away: Count }),
  collapse: LiveCollapseSchema,
  shots: z.array(LiveShotSchema),
});
export type ProvisionalLiveGame = z.infer<typeof ProvisionalLiveGameSchema>;

// ---------- Raw cdn.nba.com shapes (only the fields we read) ----------

const RawNum = z.pipe(z.nullish(z.number()), z.transform((v) => v ?? 0));
const RawStr = z.pipe(z.nullish(z.string()), z.transform((v) => v ?? ""));

const RawScoreboardTeamSchema = z.object({
  teamId: z.number().check(z.int()),
  teamTricode: z.string(),
  teamCity: RawStr,
  teamName: RawStr,
  score: RawNum,
  wins: z.pipe(z.nullish(z.number().check(z.int())), z.transform((v) => v ?? null)),
  losses: z.pipe(z.nullish(z.number().check(z.int())), z.transform((v) => v ?? null)),
});

const RawScoreboardSchema = z.object({
  scoreboard: z.object({
    gameDate: z.string(),
    games: z.array(
      z.object({
        gameId: z.string(),
        gameStatus: z.number().check(z.int()),
        gameStatusText: RawStr,
        period: RawNum,
        gameClock: RawStr,
        gameTimeUTC: RawStr,
        homeTeam: RawScoreboardTeamSchema,
        awayTeam: RawScoreboardTeamSchema,
      }),
    ),
  }),
});

const RawScheduleSchema = z.object({
  leagueSchedule: z.object({
    gameDates: z.array(
      z.object({
        gameDate: z.string(),
        games: z.array(
          z.object({
            gameId: z.string(),
            gameStatus: z.number().check(z.int()),
            gameStatusText: RawStr,
            gameDateTimeUTC: RawStr,
            homeTeam: RawScoreboardTeamSchema,
            awayTeam: RawScoreboardTeamSchema,
          }),
        ),
      }),
    ),
  }),
});

const RawActionSchema = z.object({
  actionNumber: z.number().check(z.int()),
  orderNumber: z.optional(z.number()),
  clock: z.string(),
  period: z.number().check(z.int(), z.positive()),
  teamId: z.nullish(z.number().check(z.int())),
  teamTricode: z.nullish(z.string()),
  personId: z.nullish(z.number().check(z.int())),
  playerName: z.nullish(z.string()),
  playerNameI: z.nullish(z.string()),
  actionType: z.string(),
  subType: z.nullish(z.string()),
  x: z.nullish(z.number()),
  y: z.nullish(z.number()),
  side: z.nullish(z.string()),
  xLegacy: z.nullish(z.number()),
  yLegacy: z.nullish(z.number()),
  isFieldGoal: z.nullish(z.number()),
  shotResult: z.nullish(z.string()),
  scoreHome: z.nullish(z.union([z.string(), z.number()])),
  scoreAway: z.nullish(z.union([z.string(), z.number()])),
  assistPersonId: z.nullish(z.number().check(z.int())),
  description: RawStr,
});
type RawAction = z.infer<typeof RawActionSchema>;

const RawPlayByPlaySchema = z.object({
  game: z.object({ gameId: z.string(), actions: z.array(RawActionSchema) }),
});

const RawPlayerSchema = z.object({
  personId: z.number().check(z.int()),
  name: RawStr,
  nameI: RawStr,
  jerseyNum: RawStr,
  starter: RawStr,
  oncourt: RawStr,
  played: RawStr,
  statistics: z.pipe(
    z.nullish(
      z.object({
        minutes: RawStr,
        points: RawNum,
        fieldGoalsMade: RawNum,
        fieldGoalsAttempted: RawNum,
        threePointersMade: RawNum,
        threePointersAttempted: RawNum,
        assists: RawNum,
        turnovers: RawNum,
        reboundsTotal: RawNum,
        plusMinusPoints: RawNum,
      }),
    ),
    z.transform((v) => v ?? undefined),
  ),
});

const RawBoxTeamSchema = z.object({
  teamId: z.number().check(z.int()),
  teamTricode: z.string(),
  teamCity: RawStr,
  teamName: RawStr,
  score: RawNum,
  players: z.pipe(z.nullish(z.array(RawPlayerSchema)), z.transform((v) => v ?? [])),
});

const RawBoxscoreSchema = z.object({
  game: z.object({
    gameId: z.string(),
    gameStatus: z.number().check(z.int()),
    gameStatusText: RawStr,
    period: RawNum,
    gameClock: RawStr,
    homeTeam: RawBoxTeamSchema,
    awayTeam: RawBoxTeamSchema,
  }),
});

// ---------- Helpers ----------

function isoClockSeconds(clock: string): number | null {
  const m = /^PT(\d+)M(\d+(?:\.\d+)?)S$/.exec(clock);
  if (!m) return null;
  const seconds = Math.round((Number(m[1]) * 60 + Number(m[2])) * 100) / 100;
  return Number.isFinite(seconds) ? seconds : null;
}

/** Validate the raw feeds before caching, without replacing them with stripped schema output. */
export function validatedGameStatus(gameId: string, playbyplay: unknown, boxscore: unknown): number | null {
  const box = RawBoxscoreSchema.safeParse(boxscore);
  if (!box.success || box.data.game.gameId !== gameId) return null;
  const pbp = RawPlayByPlaySchema.safeParse(playbyplay);
  if (!pbp.success || pbp.data.game.gameId !== gameId) return null;
  if (pbp.data.game.actions.some((action) => isoClockSeconds(action.clock) === null)) return null;
  return box.data.game.gameStatus;
}

/** `"PT10M43.00S"` → 643, `"PT00M00.10S"` → 0.1. Throws on anything else. */
export function parseIsoClockSeconds(clock: string): number {
  const seconds = isoClockSeconds(clock);
  if (seconds === null) throw new RangeError(`invalid ISO clock "${clock}"`);
  return seconds;
}

/** 643 → `"10:43"`, 6.3 → `"0:06.3"`, 59.96 → `"1:00"`. */
export function formatClock(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const tenths = Math.round(clamped * 10);
  if (tenths < 600 && tenths % 10 !== 0) return `0:${(tenths / 10).toFixed(1).padStart(4, "0")}`;
  const whole = tenths <= 600 ? Math.floor(tenths / 10) : Math.floor(clamped + 1e-6);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const toStatus = (n: number): LiveGameStatus => (n === 2 || n === 3 ? n : 1);

const normalizeTeam = (t: z.infer<typeof RawScoreboardTeamSchema>): LiveScoreboardTeam => ({
  teamId: t.teamId,
  teamTricode: t.teamTricode,
  teamCity: t.teamCity,
  teamName: t.teamName,
  score: t.score,
  wins: t.wins,
  losses: t.losses,
});

/** Normalizes cdn.nba.com `todaysScoreboard_00.json`. */
export function normalizeScoreboard(raw: unknown, fetchedAt = new Date().toISOString()): LiveScoreboardResponse {
  const { scoreboard } = RawScoreboardSchema.parse(raw);
  return {
    source: "today",
    fetchedAt,
    gameDate: scoreboard.gameDate,
    games: scoreboard.games.map((g) => ({
      gameId: g.gameId,
      gameStatus: toStatus(g.gameStatus),
      gameStatusText: g.gameStatusText.trim(),
      period: g.period,
      gameClock: g.gameClock,
      gameTimeUTC: g.gameTimeUTC,
      gameDate: scoreboard.gameDate,
      homeTeam: normalizeTeam(g.homeTeam),
      awayTeam: normalizeTeam(g.awayTeam),
    })),
  };
}

/** Regular season (`002…`), Playoffs (`004…`), Play-In (`005…`), and NBA Cup final (`006…`). */
const RECENT_GAME_ID = /^00[2456]\d{7}$/;
export const RECENT_MAX_GAMES = 20;

/** `"12/08/2026 00:00:00"` → `"2026-12-08"`. */
const scheduleDate = (s: string): string | null => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  return m ? `${m[3]}-${m[1]}-${m[2]}` : null;
};

/**
 * Compact recent Final / Live games from cdn.nba.com `scheduleLeagueV2_1.json`, newest date first,
 * so off-days still have clickable games without the browser downloading the multi-MB schedule.
 */
export function extractRecentScheduleGames(
  scheduleJson: unknown,
  maxDates = 2,
  fetchedAt = new Date().toISOString(),
): LiveScoreboardResponse {
  const { leagueSchedule } = RawScheduleSchema.parse(scheduleJson);
  const dates = leagueSchedule.gameDates
    .map((d) => ({
      date: scheduleDate(d.gameDate),
      games: d.games.filter((g) => RECENT_GAME_ID.test(g.gameId) && (g.gameStatus === 2 || g.gameStatus === 3)),
    }))
    .filter((d): d is { date: string; games: typeof d.games } => d.date !== null && d.games.length > 0)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, Math.max(0, maxDates));

  const games = dates
    .flatMap(({ date, games: gs }) =>
      gs.map(
        (g): LiveScoreboardGame => ({
          gameId: g.gameId,
          gameStatus: toStatus(g.gameStatus),
          gameStatusText: g.gameStatusText.trim(),
          period: 0,
          gameClock: "",
          gameTimeUTC: g.gameDateTimeUTC,
          gameDate: date,
          homeTeam: normalizeTeam(g.homeTeam),
          awayTeam: normalizeTeam(g.awayTeam),
        }),
      ),
    )
    .slice(0, RECENT_MAX_GAMES);

  return { source: "recent", fetchedAt, gameDate: dates[0]?.date ?? null, games };
}

// ---------- Provisional game analysis ----------

const parseScore = (v: string | number | null | undefined, prev: number): number => {
  const n = typeof v === "number" ? v : Number.parseInt(v ?? "", 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : prev;
};

interface ScoredAction {
  a: RawAction;
  clockSeconds: number;
  preHome: number;
  preAway: number;
  postHome: number;
  postAway: number;
}

const isClutchAction = (s: ScoredAction) =>
  s.a.period >= 4 && s.clockSeconds <= 300 && Math.abs(s.preHome - s.preAway) <= 5;

const inSplit = (split: SeasonSplit, s: ScoredAction) =>
  split === "all" || (split === "q4" ? s.a.period === 4 : isClutchAction(s));

function eventKind(s: ScoredAction): LiveEventKind | null {
  const { a } = s;
  if (a.actionType === "period") return a.subType === "end" ? "period_end" : "period_start";
  if (a.isFieldGoal === 1 && (a.actionType === "2pt" || a.actionType === "3pt")) {
    return a.shotResult === "Made" ? "fg_made" : "fg_missed";
  }
  if (a.actionType === "turnover") return "turnover";
  const scored = s.postHome !== s.preHome || s.postAway !== s.preAway;
  if (!scored) return null;
  return a.actionType === "freethrow" ? "free_throw" : "score";
}

const ratio = (n: number, d: number) => (d > 0 ? n / d : null);

interface SplitShot {
  shot: LiveShot;
  assisted: boolean;
}

function summarizeSplit(
  shots: readonly SplitShot[],
  turnovers: number,
  priors: Record<HalfCourtZone, number>,
): LiveSplitSummary {
  const chart = binShots(
    shots.map(({ shot }) => ({ xLegacy: shot.x, yLegacy: shot.y, zone: shot.zone, shotValue: shot.shotValue, isMade: shot.made })),
    priors,
  );
  const fga = shots.length;
  const fgm = shots.filter((s) => s.shot.made).length;
  const fg3a = shots.filter((s) => s.shot.shotValue === 3).length;
  const fg3m = shots.filter((s) => s.shot.shotValue === 3 && s.shot.made).length;
  const assistedFgm = shots.filter((s) => s.shot.made && s.assisted).length;
  const zoneShare = (zone: HalfCourtZone) => chart.zones.find((z) => z.zone === zone)?.share ?? null;
  return {
    fga,
    fgm,
    fgPct: ratio(fgm, fga),
    fg3a,
    fg3m,
    fg3Pct: ratio(fg3m, fg3a),
    efgPct: ratio(fgm + 0.5 * fg3m, fga),
    rimShare: zoneShare("rim"),
    midrangeShare: zoneShare("midrange"),
    assistedFgm,
    assistedRate: ratio(assistedFgm, fgm),
    turnovers,
    chart,
  };
}

function toPlayer(p: z.infer<typeof RawPlayerSchema>): LivePlayer {
  const st = p.statistics;
  let seconds = 0;
  try {
    seconds = st?.minutes ? parseIsoClockSeconds(st.minutes) : 0;
  } catch {
    seconds = 0;
  }
  return {
    personId: p.personId,
    name: p.name,
    nameI: p.nameI,
    jerseyNum: p.jerseyNum,
    starter: p.starter === "1",
    oncourt: p.oncourt === "1",
    minutes: Math.round((seconds / 60) * 100) / 100,
    points: st?.points ?? 0,
    fgm: st?.fieldGoalsMade ?? 0,
    fga: st?.fieldGoalsAttempted ?? 0,
    fg3m: st?.threePointersMade ?? 0,
    fg3a: st?.threePointersAttempted ?? 0,
    assists: st?.assists ?? 0,
    turnovers: st?.turnovers ?? 0,
    rebounds: st?.reboundsTotal ?? 0,
    plusMinus: Math.round(st?.plusMinusPoints ?? 0),
  };
}

interface Peak {
  lead: number;
  s: ScoredAction | null;
}

/**
 * Deterministic provisional analysis of cdn.nba.com `playbyplay_{gameId}.json` + `boxscore_{gameId}.json`.
 * Actions are processed in feed array order (neither `actionNumber` nor `orderNumber` is monotonic upstream;
 * array order matches the hoopR bake's physical row order). Field goals use `actionType` for the shot value
 * (`pointsTotal` is the shooter's cumulative points) and exclude `heave` actions.
 */
export function buildProvisionalGameAnalysis(
  pbpRaw: unknown,
  boxscoreRaw: unknown,
  leagueZonePriors: Record<HalfCourtZone, number> = FALLBACK_LEAGUE_ZONE_FG,
): ProvisionalLiveGame {
  const pbp = RawPlayByPlaySchema.parse(pbpRaw).game;
  const box = RawBoxscoreSchema.parse(boxscoreRaw).game;
  if (pbp.gameId !== box.gameId) {
    throw new Error(`play-by-play gameId ${pbp.gameId} does not match box score gameId ${box.gameId}`);
  }
  const home = box.homeTeam;
  const away = box.awayTeam;

  // Running score in feed order; malformed score strings carry the previous value forward.
  let h = 0;
  let v = 0;
  const scored: ScoredAction[] = pbp.actions.map((a) => {
    const preHome = h;
    const preAway = v;
    h = parseScore(a.scoreHome, h);
    v = parseScore(a.scoreAway, v);
    return { a, clockSeconds: parseIsoClockSeconds(a.clock), preHome, preAway, postHome: h, postAway: v };
  });

  // Timeline.
  const timeline: MarginPoint[] = [];
  for (const s of scored) {
    const kind = eventKind(s);
    if (!kind) continue;
    timeline.push({
      actionNumber: s.a.actionNumber,
      period: s.a.period,
      clockSeconds: s.clockSeconds,
      clockDisplay: formatClock(s.clockSeconds),
      scoreHome: s.postHome,
      scoreAway: s.postAway,
      homeMargin: s.postHome - s.postAway,
      description: s.a.description,
      teamTricode: s.a.teamTricode || null,
      eventKind: kind,
    });
  }

  // Q4 peak leads (opening Q4 state anchored on period start; only scoring actions advance peak; last tie wins).
  const peaks = { home: { lead: 0, s: null } as Peak, away: { lead: 0, s: null } as Peak };
  const bump = (homeMargin: number, s: ScoredAction) => {
    if (homeMargin > 0 && homeMargin >= peaks.home.lead) peaks.home = { lead: homeMargin, s };
    if (-homeMargin > 0 && -homeMargin >= peaks.away.lead) peaks.away = { lead: -homeMargin, s };
  };
  const q4 = scored.filter((s) => s.a.period === 4);
  if (q4[0]) {
    const q4OpenAnchor = q4.find((s) => s.a.actionType === "period") ?? q4[0];
    bump(q4[0].preHome - q4[0].preAway, q4OpenAnchor);
  }
  for (const s of q4) {
    if (s.postHome !== s.preHome || s.postAway !== s.preAway) bump(s.postHome - s.postAway, s);
  }

  // Collapse status.
  const gameStatus = toStatus(box.gameStatus);
  const currentHomeMargin = gameStatus === 1 ? 0 : home.score - away.score;
  let focus: "home" | "away" | null = null;
  if (gameStatus === 3) {
    focus = currentHomeMargin < 0 ? "home" : currentHomeMargin > 0 ? "away" : null;
  } else {
    const marginOf = (side: "home" | "away") => (side === "home" ? currentHomeMargin : -currentHomeMargin);
    const watchSides =
      gameStatus === 2 && box.period >= 4
        ? (["home", "away"] as const).filter(
            (side) => peaks[side].lead >= COLLAPSE_Q4_LEAD && marginOf(side) <= COLLAPSE_WATCH_MARGIN,
          )
        : [];
    if (watchSides.length === 1) {
      focus = watchSides[0] ?? null;
    } else if (watchSides.length === 2) {
      const homeSwing = peaks.home.lead - currentHomeMargin;
      const awaySwing = peaks.away.lead - -currentHomeMargin;
      focus =
        peaks.home.lead !== peaks.away.lead
          ? peaks.home.lead > peaks.away.lead
            ? "home"
            : "away"
          : homeSwing >= awaySwing
            ? "home"
            : "away";
    } else if (peaks.home.lead > 0 || peaks.away.lead > 0) {
      focus = peaks.home.lead >= peaks.away.lead ? "home" : "away";
    }
  }
  const focusPeak = focus ? peaks[focus] : null;
  const focusMargin = focus === "home" ? currentHomeMargin : -currentHomeMargin;

  let collapseStatus: CollapseStatus = "none";
  if (focusPeak && focusPeak.lead >= COLLAPSE_Q4_LEAD) {
    if (gameStatus === 3) collapseStatus = "provisional_collapse";
    else if (gameStatus === 2 && box.period >= 4 && focusMargin <= COLLAPSE_WATCH_MARGIN) collapseStatus = "collapse_watch";
  }
  const peakS = focusPeak && focusPeak.lead > 0 ? focusPeak.s : null;
  const collapse: LiveCollapse = {
    collapseStatus,
    peakLead: peakS ? focusPeak!.lead : null,
    peakLeadTeamTricode: peakS ? (focus === "home" ? home : away).teamTricode : null,
    peakLeadPeriod: peakS ? peakS.a.period : null,
    peakLeadClock: peakS ? formatClock(peakS.clockSeconds) : null,
    peakLeadActionNumber: peakS ? peakS.a.actionNumber : null,
    swingMargin: peakS ? focusPeak!.lead - focusMargin : null,
  };

  // Shots + per-team splits.
  const shots: LiveShot[] = [];
  const teamShots = new Map<number, { s: ScoredAction; split: SplitShot }[]>();
  const teamTurnovers = new Map<number, ScoredAction[]>();
  for (const s of scored) {
    const { a } = s;
    if (a.teamId == null) continue;
    if (a.actionType === "turnover") {
      const list = teamTurnovers.get(a.teamId) ?? [];
      list.push(s);
      teamTurnovers.set(a.teamId, list);
      continue;
    }
    if (a.isFieldGoal !== 1 || (a.actionType !== "2pt" && a.actionType !== "3pt")) continue;
    const shotValue = a.actionType === "3pt" ? 3 : 2;
    const { x, y } = resolveCdnShotCoords(a);
    const zone: ShotZone = classifyShotZone({ x, y, shotValue, actionType: a.actionType });
    const shot: LiveShot = {
      actionNumber: a.actionNumber,
      period: a.period,
      clockDisplay: formatClock(s.clockSeconds),
      teamTricode: a.teamTricode || (a.teamId === home.teamId ? home.teamTricode : away.teamTricode),
      personId: a.personId ?? 0,
      playerName: a.playerNameI ?? a.playerName ?? "",
      x,
      y,
      shotValue,
      made: a.shotResult === "Made",
      zone,
      isClutch: isClutchAction(s),
      description: a.description,
    };
    shots.push(shot);
    const list = teamShots.get(a.teamId) ?? [];
    list.push({ s, split: { shot, assisted: (a.assistPersonId ?? 0) > 0 } });
    teamShots.set(a.teamId, list);
  }

  const buildTeam = (t: z.infer<typeof RawBoxTeamSchema>): LiveTeam => {
    const ts = teamShots.get(t.teamId) ?? [];
    const tos = teamTurnovers.get(t.teamId) ?? [];
    const split = (k: SeasonSplit) =>
      summarizeSplit(
        ts.filter(({ s }) => inSplit(k, s)).map(({ split: sp }) => sp),
        tos.filter((s) => inSplit(k, s)).length,
        leagueZonePriors,
      );
    const players = t.players
      .filter((p) => p.played === "1" || p.oncourt === "1" || p.starter === "1")
      .map(toPlayer)
      .sort((a, b) => b.points - a.points || b.minutes - a.minutes || a.personId - b.personId);
    return {
      teamId: t.teamId,
      teamTricode: t.teamTricode,
      teamCity: t.teamCity,
      teamName: t.teamName,
      score: t.score,
      splits: { all: split("all"), q4: split("q4"), clutch: split("clutch") },
      onCourt: t.players.filter((p) => p.oncourt === "1").map((p) => p.personId),
      starters: t.players.filter((p) => p.starter === "1").map((p) => p.personId),
      players,
    };
  };

  return {
    provisional: true,
    dataNote: PROVISIONAL_DATA_NOTE,
    gameId: box.gameId,
    gameStatus,
    gameStatusText: box.gameStatusText.trim(),
    period: box.period,
    gameClock: box.gameClock,
    homeTeam: buildTeam(home),
    awayTeam: buildTeam(away),
    timeline,
    q4PeakLead: { home: peaks.home.lead, away: peaks.away.lead },
    collapse,
    shots,
  };
}
