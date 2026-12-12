import { readFileSync } from "node:fs";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import {
  type BakedShot,
  type ClutchSplit,
  type CollapseWindow,
  CollapseWindowSchema,
  type FoldedPlay,
  type GameBundle,
  GameBundleSchema,
  type GameIndexEntry,
  type ShotZone,
  ShotZoneSchema,
  type Stint,
} from "../shared/schemas.js";
import { type AssistInputShot, resolveAssistsForGame } from "./assists.js";
import { buildCollapseDossier, type DossierMetricRow, METRIC_VERSION, type StintSwingCandidate } from "./dossier.js";
import { type BakeSources, BakeSourceError, DEFAULT_SEASON, isSeasonEndYear } from "./sources.js";

export { METRIC_VERSION };
export const SCHEMA_VERSION = 1;

export const SQL_FILES = [
  "01_pair_and_fold.sql",
  "02_shots_and_zones.sql",
  "03_stints_and_quarantine.sql",
  "04_metrics.sql",
] as const;
const sqlPath = (file: string) => new URL(`../../sql/${file}`, import.meta.url);
export const readSql = (file: (typeof SQL_FILES)[number]) => readFileSync(sqlPath(file), "utf8");

const ZONE_MACROS_MARKER = "-- @zone-macros-end";
/** The zone macro definitions from `sql/02_shots_and_zones.sql` (the exact logic `baked_shots` uses). */
export function zoneMacrosSql(): string {
  const sql = readSql("02_shots_and_zones.sql");
  const idx = sql.indexOf(ZONE_MACROS_MARKER);
  if (idx === -1) throw new Error(`missing ${ZONE_MACROS_MARKER} in 02_shots_and_zones.sql`);
  return sql.slice(0, idx);
}

export interface QuarantinedGame {
  gameId: string;
  code: string;
  detail: string;
}

export interface GameStatusRow {
  gameId: string;
  status: "ok" | "pending" | "quarantined";
  code: string | null;
  detail: string;
}

/** All `GameBundle` fields (diagnoses empty) plus bake diagnostics. `GameBundleSchema.parse()` strips the extras. */
export interface BakedGameData extends GameBundle {
  indexEntry: GameIndexEntry;
  excludedHeaveCount: number;
  unknownCoordCount: number;
  liveBallTovCount: number;
  deadBallTovCount: number;
  collapseStartOrderIndex: number | null;
  collapseEndOrderIndex: number | null;
  metrics: (DossierMetricRow & { loserTeamId: number }) | null;
  stintSwingCandidates: StintSwingCandidate[];
}

export interface DuckDbBakeResult {
  games: BakedGameData[];
  pendingGames: string[];
  quarantinedGames: QuarantinedGame[];
  /** ok + quarantined (pending games are not final). */
  totalFinalGames: number;
  statuses: GameStatusRow[];
}

type Row = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) throw new TypeError(`expected a number, got ${JSON.stringify(v)}`);
  return n;
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const bool = (v: unknown): boolean => v === true;

const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const fileList = (files: readonly string[]) => `[${files.map(lit).join(", ")}]`;

async function rows(conn: DuckDBConnection, sql: string): Promise<Row[]> {
  return (await conn.runAndReadAll(sql)).getRowObjectsJson() as Row[];
}

const groupBy = <T>(xs: readonly Row[], map: (r: Row) => T): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const r of xs) {
    const k = str(r.game_id);
    let list = out.get(k);
    if (!list) out.set(k, (list = []));
    list.push(map(r));
  }
  return out;
};

async function assertRawSeason(conn: DuckDBConnection, table: string, season: number): Promise<void> {
  const columns = await rows(conn, `SELECT name FROM pragma_table_info(${lit(table)}) WHERE lower(name) = 'season'`);
  if (columns.length === 0) throw new BakeSourceError(`${table}: missing season column (expected ${season})`);
  const [counts] = await rows(conn, `SELECT count(*) AS total,
    count(*) FILTER (WHERE CAST(season AS VARCHAR) IS DISTINCT FROM ${lit(String(season))}) AS invalid
    FROM ${table}`);
  if (!counts || num(counts.total) === 0) throw new BakeSourceError(`${table}: no rows to verify for season ${season}`);
  if (num(counts.invalid) > 0) {
    throw new BakeSourceError(`${table}: ${String(counts.invalid)} rows have missing or mismatched season (expected ${season})`);
  }
}

async function loadRawTables(conn: DuckDBConnection, sources: BakeSources, liveSeason: number | null): Promise<void> {
  const load = async (table: string, files: readonly string[]) => {
    if (files.length === 0) throw new BakeSourceError(`no input files for ${table}`);
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ${table} AS SELECT * FROM read_parquet(${fileList(files)}, filename = true, file_row_number = true)`,
    );
    if (liveSeason !== null) await assertRawSeason(conn, table, liveSeason);
    // One file per dataset-game: a game split across files would defeat the physical-order pairing.
    const split = await rows(
      conn,
      `SELECT game_id FROM ${table} WHERE game_id IS NOT NULL GROUP BY game_id HAVING count(DISTINCT filename) > 1 ORDER BY game_id LIMIT 5`,
    );
    if (split.length > 0) {
      throw new BakeSourceError(`${table}: games span multiple files: ${split.map((r) => str(r.game_id)).join(", ")}`);
    }
  };
  await load("raw_pbp", sources.pbpFiles);
  await load("raw_lineups", sources.lineupFiles);
  await load("raw_possessions", sources.possessionFiles);
}

async function loadTeamGameLogDates(conn: DuckDBConnection, file: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const res = await rows(
    conn,
    `SELECT DISTINCT lpad(CAST(game_id AS VARCHAR), 10, '0') AS game_id,
       CAST(TRY_CAST(left(CAST(game_date AS VARCHAR), 10) AS DATE) AS VARCHAR) AS game_date
     FROM read_parquet(${lit(file)}) WHERE game_id IS NOT NULL ORDER BY 1, 2`,
  );
  for (const r of res) {
    const d = strOrNull(r.game_date);
    if (d && !out.has(str(r.game_id))) out.set(str(r.game_id), d);
  }
  return out;
}

const toPlay = (r: Row): FoldedPlay => ({
  actionNumber: num(r.action_number),
  orderIndex: num(r.order_index),
  period: num(r.period),
  clock: str(r.clock),
  secondsRemaining: num(r.seconds_remaining),
  teamId: numOrNull(r.team_id),
  location: r.location === "h" || r.location === "v" ? r.location : null,
  personId: numOrNull(r.person_id),
  playerName: strOrNull(r.player_name),
  description: str(r.description),
  actionType: str(r.action_type),
  subType: str(r.sub_type),
  isFieldGoal: num(r.is_field_goal) === 1,
  isMadeShot: bool(r.is_made_shot),
  isFreeThrow: bool(r.is_free_throw),
  ftMade: bool(r.ft_made),
  isTurnover: bool(r.is_turnover),
  isSubstitution: bool(r.is_substitution),
  preScoreHome: num(r.pre_score_home),
  preScoreAway: num(r.pre_score_away),
  postScoreHome: num(r.post_score_home),
  postScoreAway: num(r.post_score_away),
  stealPersonId: numOrNull(r.steal_person_id),
  blockPersonId: numOrNull(r.block_person_id),
  secondaryDescription: strOrNull(r.secondary_description),
  lineupConflict: bool(r.lineup_conflict),
});

const toShot = (r: Row): AssistInputShot => {
  const sv = num(r.shot_value);
  if (sv !== 2 && sv !== 3) throw new TypeError(`unexpected shot_value ${sv}`);
  return {
    actionNumber: num(r.action_number),
    orderIndex: num(r.order_index),
    period: num(r.period),
    secondsRemaining: num(r.seconds_remaining),
    teamId: num(r.team_id),
    personId: num(r.person_id),
    playerName: str(r.player_name),
    xLegacy: numOrNull(r.x_legacy),
    yLegacy: numOrNull(r.y_legacy),
    shotDistance: numOrNull(r.shot_distance),
    shotValue: sv,
    isMade: bool(r.is_made),
    zone: ShotZoneSchema.parse(r.zone),
    isHeave: bool(r.is_heave),
    description: str(r.description),
  };
};

const toStint = (r: Row): Stint => ({
  teamId: num(r.team_id),
  period: num(r.period),
  lineupKey: str(r.lineup_key),
  playerIds: (r.player_ids as unknown[]).map(num),
  startOrderIndex: num(r.start_order_index),
  endOrderIndex: num(r.end_order_index),
  startActionNumber: num(r.start_action_number),
  endActionNumber: num(r.end_action_number),
  verified: bool(r.verified),
  quarantineReason: strOrNull(r.quarantine_reason),
  stintOffPoss: num(r.stint_off_poss),
  stintDefPoss: num(r.stint_def_poss),
  stintPlusMinus: num(r.stint_plus_minus),
  onOffNet: numOrNull(r.on_off_net),
  onOffPoss: num(r.on_off_poss),
  onDefPoss: num(r.on_def_poss),
  offOffPoss: num(r.off_off_poss),
  offDefPoss: num(r.off_def_poss),
  quarantinedPossCount: num(r.quarantined_poss_count),
});

const toClutch = (r: Row): ClutchSplit => ({
  teamId: num(r.team_id),
  segment: r.segment === "OT" ? "OT" : "Q4",
  fga: num(r.fga),
  fgm: num(r.fgm),
  fg3a: num(r.fg3a),
  fg3m: num(r.fg3m),
  tov: num(r.tov),
  pts: num(r.pts),
});

const toSwing = (r: Row): StintSwingCandidate => ({
  teamId: num(r.team_id),
  stintNo: num(r.stint_no),
  period: num(r.period),
  lineupKey: str(r.lineup_key),
  playerIds: (r.player_ids as unknown[]).map(num),
  startOrderIndex: num(r.start_order_index),
  endOrderIndex: num(r.end_order_index),
  startActionNumber: num(r.start_action_number),
  endActionNumber: num(r.end_action_number),
  collapseSpanStartOrderIndex: num(r.collapse_span_start_order_index),
  collapseSpanEndOrderIndex: num(r.collapse_span_end_order_index),
  collapseStintOffPoss: num(r.collapse_stint_off_poss),
  collapseStintDefPoss: num(r.collapse_stint_def_poss),
  collapseStintPlusMinus: num(r.collapse_stint_plus_minus),
  swingRank: num(r.swing_rank),
});

const METRIC_KEYS = [
  "q1q3RimFga", "q1q3MidrangeFga", "q1q3EligibleHcFga", "q1q3ThreeFga", "q1q3ThreeFgm", "q1q3TotalFgm",
  "q1q3AssistedFgm", "q1q3Tov", "q1q3LiveBallTov", "q1q3DeadBallTov", "q1q3OffPoss",
  "collapseRimFga", "collapseMidrangeFga", "collapseEligibleHcFga", "collapseThreeFga", "collapseThreeFgm",
  "collapseTotalFgm", "collapseAssistedFgm", "collapseTov", "collapseLiveBallTov", "collapseDeadBallTov", "collapseOffPoss",
] as const satisfies readonly (keyof DossierMetricRow)[];
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const toMetrics = (r: Row): DossierMetricRow & { loserTeamId: number } => {
  const out = { loserTeamId: num(r.loser_team_id) } as DossierMetricRow & { loserTeamId: number };
  for (const k of METRIC_KEYS) out[k] = num(r[snake(k)]);
  return out;
};

/** Runs the deterministic DuckDB bake (sql/01..04) over the given Parquet sources. */
export async function runDuckDbBake(
  sources: BakeSources,
  options: { season?: number; gameDates?: ReadonlyMap<string, string> } = {},
): Promise<DuckDbBakeResult> {
  const liveSeason = sources.mode === "live" ? options.season ?? DEFAULT_SEASON : null;
  if (liveSeason !== null && !isSeasonEndYear(liveSeason)) throw new BakeSourceError("invalid live bake season");
  const instance = await DuckDBInstance.create(":memory:");
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    const c = conn;
    await loadRawTables(c, sources, liveSeason);

    const gameDates = new Map<string, string>(Object.entries(sources.gameDates));
    if (sources.teamGameLogsFile) {
      for (const [g, d] of await loadTeamGameLogDates(c, sources.teamGameLogsFile)) if (!gameDates.has(g)) gameDates.set(g, d);
    }
    for (const [g, d] of options.gameDates ?? []) gameDates.set(g, d);

    for (const file of SQL_FILES) await c.run(readSql(file));

    const statuses: GameStatusRow[] = (await rows(c, "SELECT * FROM game_statuses ORDER BY game_id")).map((r) => ({
      gameId: str(r.game_id),
      status: r.status === "ok" ? "ok" : r.status === "pending" ? "pending" : "quarantined",
      code: strOrNull(r.code),
      detail: str(r.detail),
    }));

    const plays = groupBy(await rows(c, "SELECT * EXCLUDE (home_players, away_players) FROM folded_plays ORDER BY game_id, order_index"), toPlay);
    const playRows = groupBy(
      await rows(c, "SELECT game_id, order_index, team_id, is_turnover, steal_person_id FROM folded_plays WHERE is_turnover"),
      (r) => r,
    );
    const shots = groupBy(await rows(c, "SELECT * FROM baked_shots ORDER BY game_id, order_index"), toShot);
    const rosters = groupBy(await rows(c, "SELECT * FROM roster"), (r) => ({
      teamId: numOrNull(r.team_id),
      personId: numOrNull(r.person_id),
      playerName: strOrNull(r.player_name),
      playerNameI: strOrNull(r.player_name_i),
    }));
    const stints = groupBy(await rows(c, "SELECT * FROM stints ORDER BY game_id, start_order_index, team_id"), toStint);
    const clutch = groupBy(await rows(c, "SELECT * FROM clutch_splits"), toClutch);
    const periods = groupBy(await rows(c, "SELECT * FROM collapse_window_periods ORDER BY game_id, period"), (r) => ({
      period: num(r.period),
      startActionNumber: num(r.start_action_number),
      endActionNumber: num(r.end_action_number),
    }));
    const swings = groupBy(await rows(c, "SELECT * FROM stint_swing_candidates ORDER BY game_id, swing_rank"), toSwing);
    const one = async (sql: string) => new Map([...groupBy(await rows(c, sql), (r) => r)].map(([k, v]) => [k, v[0] as Row]));
    const meta = await one("SELECT * FROM game_meta");
    const windows = await one("SELECT * FROM collapse_windows");
    const bounds = await one("SELECT * FROM collapse_window_bounds");
    const metricRows = await one("SELECT * FROM metric_rows");
    const quarantine = await one("SELECT * FROM game_quarantine");

    const games: BakedGameData[] = [];
    const pendingGames: string[] = [];
    const quarantinedGames: QuarantinedGame[] = [];

    for (const s of statuses) {
      if (s.status === "pending") {
        pendingGames.push(s.gameId);
        continue;
      }
      if (s.status === "quarantined") {
        quarantinedGames.push({ gameId: s.gameId, code: s.code ?? "UNKNOWN", detail: s.detail });
        continue;
      }
      const gameDate = gameDates.get(s.gameId);
      if (!gameDate) {
        // Not publishable without a calendar date: wait for the game-log release instead of guessing.
        s.status = "pending";
        s.detail = "missing game_date";
        pendingGames.push(s.gameId);
        continue;
      }
      const m = meta.get(s.gameId);
      const w = windows.get(s.gameId);
      if (!m || !w) throw new Error(`internal: ok game ${s.gameId} has no game_meta/collapse_windows row`);
      const gamePlays = plays.get(s.gameId) ?? [];
      const { shots: gameShots, unresolvedAssistPlayerCount } = resolveAssistsForGame(
        shots.get(s.gameId) ?? [],
        rosters.get(s.gameId) ?? [],
      );
      const b = bounds.get(s.gameId);
      const collapseDetected = bool(w.collapse_detected) && b !== undefined;
      const collapseWindow: CollapseWindow = CollapseWindowSchema.parse({
        metricVersion: METRIC_VERSION,
        loserTeamId: num(w.loser_team_id),
        q4OpenMargin: num(w.q4_open_margin),
        peakQ4Lead: num(w.peak_q4_lead),
        peakGameLead: num(w.peak_game_lead),
        collapseDetected,
        peakActionNumber: collapseDetected ? numOrNull(w.peak_action_number) : null,
        window: collapseDetected && b ? { startActionNumber: num(b.start_action_number), endActionNumber: num(b.end_action_number) } : null,
        periods: collapseDetected ? (periods.get(s.gameId) ?? []) : [],
      });
      const mr = metricRows.get(s.gameId);
      const metrics = mr ? toMetrics(mr) : null;
      const collapseStartOrderIndex = collapseDetected ? numOrNull(w.collapse_start_order_index) : null;
      const collapseEndOrderIndex = collapseDetected ? numOrNull(w.collapse_end_order_index) : null;
      const stintSwingCandidates = swings.get(s.gameId) ?? [];

      const dossier = buildCollapseDossier({
        gameId: s.gameId,
        collapseWindow,
        collapseStartOrderIndex,
        collapseEndOrderIndex,
        metrics,
        plays: gamePlays,
        shots: gameShots,
        stintSwingCandidates,
      });

      const home = { teamId: num(m.home_team_id), tricode: str(m.home_tricode) };
      const away = { teamId: num(m.away_team_id), tricode: str(m.away_tricode) };
      const bundle: GameBundle = GameBundleSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        gameId: s.gameId,
        gameDate,
        home,
        away,
        finalScoreHome: num(m.final_score_home),
        finalScoreAway: num(m.final_score_away),
        upstreamScoreDriftCount: num(m.upstream_score_drift_count),
        unresolvedAssistPlayerCount,
        quarantinedPossCount: num(quarantine.get(s.gameId)?.quarantined_poss_count ?? 0),
        plays: gamePlays,
        shots: gameShots,
        stints: stints.get(s.gameId) ?? [],
        collapseWindow,
        clutchSplits: clutch.get(s.gameId) ?? [],
        dossier,
        diagnoses: [],
      });
      const tovs = playRows.get(s.gameId) ?? [];
      games.push({
        ...bundle,
        indexEntry: gameIndexEntry(bundle),
        excludedHeaveCount: num(m.excluded_heave_count),
        unknownCoordCount: gameShots.filter((x: BakedShot) => x.zone === "unknown").length,
        liveBallTovCount: tovs.filter((r) => r.steal_person_id !== null).length,
        deadBallTovCount: tovs.filter((r) => r.steal_person_id === null).length,
        collapseStartOrderIndex,
        collapseEndOrderIndex,
        metrics,
        stintSwingCandidates,
      });
    }

    return {
      games,
      pendingGames,
      quarantinedGames,
      totalFinalGames: games.length + quarantinedGames.length,
      statuses,
    };
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
}

export function gameIndexEntry(bundle: GameBundle): GameIndexEntry {
  return {
    gameId: bundle.gameId,
    gameDate: bundle.gameDate,
    home: bundle.home,
    away: bundle.away,
    finalScoreHome: bundle.finalScoreHome,
    finalScoreAway: bundle.finalScoreAway,
    collapseDetected: bundle.collapseWindow.collapseDetected,
    peakQ4Lead: bundle.collapseWindow.peakQ4Lead,
    findingCount: bundle.dossier.findings.length,
  };
}

export interface ShotZoneInput {
  xLegacy: number | null;
  yLegacy: number | null;
  shotValue: number;
}

/** Classifies shots on an open connection with the exact `sql/02_shots_and_zones.sql` zone macros. */
export async function classifyShotZonesInDuckDb(
  conn: DuckDBConnection,
  inputs: readonly ShotZoneInput[],
): Promise<{ zone: ShotZone; isHeave: boolean }[]> {
  if (inputs.length === 0) return [];
  await conn.run(zoneMacrosSql());
  const v = (n: number | null) => {
    if (n === null) return "NULL::DOUBLE";
    if (!Number.isFinite(n)) throw new TypeError(`non-finite coordinate ${n}`);
    return `${n}::DOUBLE`;
  };
  const values = inputs.map((s, i) => `(${i}, ${v(s.xLegacy)}, ${v(s.yLegacy)}, ${v(s.shotValue)})`).join(", ");
  const res = await rows(
    conn,
    `SELECT i, shot_zone(x, y, sv) AS zone, shot_is_heave(x, y, sv) AS is_heave
     FROM (VALUES ${values}) AS t(i, x, y, sv) ORDER BY i`,
  );
  return res.map((r) => ({ zone: ShotZoneSchema.parse(r.zone), isHeave: bool(r.is_heave) }));
}

/** Standalone variant of {@link classifyShotZonesInDuckDb} (opens and closes its own in-memory DuckDB). */
export async function classifyShotZones(inputs: readonly ShotZoneInput[]): Promise<{ zone: ShotZone; isHeave: boolean }[]> {
  const instance = await DuckDBInstance.create(":memory:");
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    return await classifyShotZonesInDuckDb(conn, inputs);
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
}
