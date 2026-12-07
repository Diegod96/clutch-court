// Shared offline helpers for the Gate 1 bake suite: fixture bakes and a tiny synthetic-game Parquet writer.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { type DuckDbBakeResult, runDuckDbBake } from "../../src/bake/duckdb.js";
import { type BakeSources, loadFixtureSources } from "../../src/bake/sources.js";

export const BAKE_TIMEOUT = 60_000;

const fixtureCache = new Map<string, Promise<DuckDbBakeResult>>();

/** Bakes one committed fixture dir (e.g. `fixtures/control-game`) once per test file. */
export function bakeFixture(dir: string): Promise<DuckDbBakeResult> {
  let p = fixtureCache.get(dir);
  if (!p) {
    p = loadFixtureSources([dir]).then((s) => runDuckDbBake(s));
    fixtureCache.set(dir, p);
  }
  return p;
}

/** Temp dirs created through {@link makeTempDir}; remove them with {@link cleanupTempDirs} in afterAll/afterEach. */
const tempDirs: string[] = [];
export async function makeTempDir(prefix = "clutch-bake-"): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
export async function cleanupTempDirs(): Promise<void> {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
}

// ---------- Synthetic game builder ----------

export const HOME = 1610000001;
export const AWAY = 1610000002;
export type Side = "h" | "v";
const teamOf = (s: Side) => (s === "h" ? HOME : AWAY);

interface PbpRow {
  season: number;
  game_id: string;
  order_index: number;
  action_number: number;
  period: number;
  clock: string;
  seconds_remaining: number;
  score_home: string;
  score_away: string;
  points_total: number;
  team_id: number;
  team_tricode: string;
  location: string;
  person_id: number;
  player_name: string;
  player_name_i: string;
  x_legacy: number | null;
  y_legacy: number | null;
  shot_distance: number | null;
  shot_result: string;
  is_field_goal: number;
  shot_value: number;
  description: string;
  action_type: string;
  sub_type: string;
  is_made_shot: boolean;
  is_missed_shot: boolean;
  is_free_throw: boolean;
  is_turnover: boolean;
  is_substitution: boolean;
}

interface LineupRow {
  season: number;
  game_id: string;
  action_number: number;
  period: number;
  home: number[];
  away: number[];
}

interface PossRow {
  game_id: string;
  period: number;
  possession_number: number;
  offense_team_id: number;
  defense_team_id: number;
  start_order_index: number;
  end_order_index: number;
  points: number;
  tov: number;
  count_as_possession: boolean;
  lineup_source: string;
}

export interface ShotOpts {
  x?: number;
  y?: number;
  /** Assister name appended as `(Name N AST)`. */
  assist?: string;
}

/**
 * Builds one synthetic game row by row. `order_index` = row index, `action_number` = row index + 1.
 * Possessions are derived from offensive events (shots, free throws, turnovers): a maximal run of the
 * same offense within a period is one possession; substitutions and period markers never split a run.
 */
export class GameBuilder {
  readonly rows: PbpRow[] = [];
  readonly lineups: LineupRow[] = [];
  private offEvents: { orderIndex: number; period: number; side: Side; pts: number; tov: boolean }[] = [];
  private period = 1;
  private sec = 720;
  private scoreH = 0;
  private scoreA = 0;
  home: number[] = [101, 102, 103, 104, 105];
  away: number[] = [201, 202, 203, 204, 205];

  constructor(readonly gameId = "0029900001") {}

  get lastActionNumber(): number {
    return this.rows.length;
  }
  get score(): { home: number; away: number } {
    return { home: this.scoreH, away: this.scoreA };
  }

  /** Sets the game clock (seconds remaining in the period) for the next row. */
  at(sec: number): this {
    this.sec = sec;
    return this;
  }

  private push(row: Partial<PbpRow> & Pick<PbpRow, "description" | "action_type">, side: Side | null): number {
    const oi = this.rows.length;
    const lineup = { home: [...this.home], away: [...this.away] };
    const mm = Math.floor(this.sec / 60);
    const ss = this.sec - mm * 60;
    const pid = side === "h" ? this.home[0] : side === "v" ? this.away[0] : 0;
    this.rows.push({
      season: 2027,
      game_id: this.gameId,
      order_index: oi,
      action_number: oi + 1,
      period: this.period,
      clock: `PT${String(mm).padStart(2, "0")}M${ss.toFixed(2).padStart(5, "0")}S`,
      seconds_remaining: this.sec,
      score_home: "",
      score_away: "",
      points_total: this.scoreH + this.scoreA,
      team_id: side ? teamOf(side) : 0,
      team_tricode: side === "h" ? "HOM" : side === "v" ? "AWY" : "",
      location: side ?? "",
      person_id: pid ?? 0,
      player_name: side ? `P${pid}` : "",
      player_name_i: side ? `X. P${pid}` : "",
      x_legacy: 0,
      y_legacy: 0,
      shot_distance: 0,
      shot_result: "",
      is_field_goal: 0,
      shot_value: 0,
      sub_type: "",
      is_made_shot: false,
      is_missed_shot: false,
      is_free_throw: false,
      is_turnover: false,
      is_substitution: false,
      ...row,
    });
    this.lineups.push({ season: 2027, game_id: this.gameId, action_number: oi + 1, period: this.period, ...lineup });
    this.sec = Math.max(0, this.sec - 5);
    return oi + 1;
  }

  private scored(side: Side, pts: number) {
    if (side === "h") this.scoreH += pts;
    else this.scoreA += pts;
    const r = this.rows.at(-1);
    if (r) {
      r.score_home = String(this.scoreH);
      r.score_away = String(this.scoreA);
      r.points_total = this.scoreH + this.scoreA;
    }
  }

  startPeriod(period: number): number {
    this.period = period;
    this.sec = period <= 4 ? 720 : 300;
    const an = this.push({ description: `Start of period ${period}`, action_type: "period", sub_type: "start" }, null);
    return an;
  }

  endPeriod(): number {
    this.sec = 0;
    return this.push({ description: `End of period ${this.period}`, action_type: "period", sub_type: "end" }, null);
  }

  /** Field goal attempt; returns its action number. */
  shot(side: Side, value: 2 | 3, made: boolean, opts: ShotOpts = {}): number {
    const x = opts.x ?? 0;
    const y = opts.y ?? (value === 3 ? 250 : 10);
    const name = `P${(side === "h" ? this.home : this.away)[0]}`;
    const base = `${name} ${value === 3 ? "3PT " : ""}Jump Shot`;
    const pts = made ? value : 0;
    const desc = made ? `${base} (${pts} PTS)${opts.assist ? ` (${opts.assist} 1 AST)` : ""}` : `MISS ${base}`;
    const an = this.push(
      {
        description: desc,
        action_type: made ? "Made Shot" : "Missed Shot",
        sub_type: "Jump Shot",
        x_legacy: x,
        y_legacy: y,
        shot_distance: Math.round(Math.sqrt(x * x + y * y) / 10),
        shot_result: made ? "Made" : "Missed",
        is_field_goal: 1,
        shot_value: value,
        is_made_shot: made,
        is_missed_shot: !made,
      },
      side,
    );
    if (made) this.scored(side, pts);
    this.offEvents.push({ orderIndex: an - 1, period: this.period, side, pts, tov: false });
    return an;
  }

  /** Free throw: made = +1 (is_made_shot stays false, like upstream); missed = `MISS ...` = 0. */
  ft(side: Side, made: boolean): number {
    const name = `P${(side === "h" ? this.home : this.away)[0]}`;
    const an = this.push(
      {
        description: made ? `${name} Free Throw 1 of 1 (1 PTS)` : `MISS ${name} Free Throw 1 of 1`,
        action_type: "Free Throw",
        sub_type: "Free Throw 1 of 1",
        shot_value: 1,
        is_free_throw: true,
      },
      side,
    );
    if (made) this.scored(side, 1);
    this.offEvents.push({ orderIndex: an - 1, period: this.period, side, pts: made ? 1 : 0, tov: false });
    return an;
  }

  tov(side: Side): number {
    const an = this.push(
      { description: `P${(side === "h" ? this.home : this.away)[0]} Bad Pass Turnover`, action_type: "Turnover", sub_type: "Bad Pass", is_turnover: true },
      side,
    );
    this.offEvents.push({ orderIndex: an - 1, period: this.period, side, pts: 0, tov: true });
    return an;
  }

  /** Substitution row (carries the post-substitution lineup), then that lineup stays on the floor. */
  sub(side: Side, lineup: number[]): number {
    if (side === "h") this.home = [...lineup];
    else this.away = [...lineup];
    return this.push({ description: "SUB", action_type: "Substitution", is_substitution: true }, side);
  }

  /** Scores `n` alternating possessions: `side` makes `value` each time, the other side misses. */
  run(side: Side, n: number, value: 2 | 3 = 2): this {
    const other: Side = side === "h" ? "v" : "h";
    for (let i = 0; i < n; i++) {
      this.shot(side, value, true);
      if (i < n - 1) this.shot(other, 2, false);
    }
    return this;
  }

  possessions(): PossRow[] {
    const out: (PossRow & { side: Side })[] = [];
    let cur: (PossRow & { side: Side }) | null = null;
    const numbers = new Map<number, number>();
    for (const e of this.offEvents) {
      if (cur && cur.side === e.side && cur.period === e.period) {
        cur.end_order_index = e.orderIndex;
        cur.points += e.pts;
        cur.tov += e.tov ? 1 : 0;
        continue;
      }
      const n = (numbers.get(e.period) ?? 0) + 1;
      numbers.set(e.period, n);
      cur = {
        side: e.side,
        game_id: this.gameId,
        period: e.period,
        possession_number: n,
        offense_team_id: teamOf(e.side),
        defense_team_id: teamOf(e.side === "h" ? "v" : "h"),
        start_order_index: e.orderIndex,
        end_order_index: e.orderIndex,
        points: e.pts,
        tov: e.tov ? 1 : 0,
        count_as_possession: true,
        lineup_source: "synthetic",
      };
      out.push(cur);
    }
    return out.map(({ side: _side, ...p }) => p);
  }

  /** Writes pbp/lineups/possessions Parquet files into `dir` and returns bake sources for them. */
  async write(dir: string, gameDate = "2026-11-15"): Promise<BakeSources> {
    const lineups = this.lineups.map((l) => {
      const row: Record<string, unknown> = { season: l.season, game_id: l.game_id, action_number: l.action_number, period: l.period };
      for (let i = 0; i < 5; i++) {
        row[`home_player_${i + 1}`] = l.home[i] ?? null;
        row[`away_player_${i + 1}`] = l.away[i] ?? null;
      }
      return row;
    });
    const files = {
      pbp: join(dir, "pbp.parquet"),
      lineups: join(dir, "lineups.parquet"),
      possessions: join(dir, "possessions.parquet"),
    };
    await writeParquet(dir, "pbp", this.rows, PBP_COLUMNS);
    await writeParquet(dir, "lineups", lineups, LINEUP_COLUMNS);
    await writeParquet(dir, "possessions", this.possessions(), POSS_COLUMNS);
    return {
      mode: "fixtures",
      upstreamTag: "synthetic-test",
      pbpFiles: [files.pbp],
      lineupFiles: [files.lineups],
      possessionFiles: [files.possessions],
      fileSha256: {},
      gameDates: { [this.gameId]: gameDate },
    };
  }
}

const PBP_COLUMNS: Record<string, string> = {
  season: "BIGINT", game_id: "VARCHAR", order_index: "BIGINT", action_number: "BIGINT", period: "BIGINT",
  clock: "VARCHAR", seconds_remaining: "DOUBLE", score_home: "VARCHAR", score_away: "VARCHAR", points_total: "BIGINT",
  team_id: "BIGINT", team_tricode: "VARCHAR", location: "VARCHAR", person_id: "BIGINT", player_name: "VARCHAR",
  player_name_i: "VARCHAR", x_legacy: "BIGINT", y_legacy: "BIGINT", shot_distance: "BIGINT", shot_result: "VARCHAR",
  is_field_goal: "BIGINT", shot_value: "BIGINT", description: "VARCHAR", action_type: "VARCHAR", sub_type: "VARCHAR",
  is_made_shot: "BOOLEAN", is_missed_shot: "BOOLEAN", is_free_throw: "BOOLEAN", is_turnover: "BOOLEAN", is_substitution: "BOOLEAN",
};
const LINEUP_COLUMNS: Record<string, string> = {
  season: "BIGINT", game_id: "VARCHAR", action_number: "BIGINT", period: "BIGINT",
  ...Object.fromEntries(["home", "away"].flatMap((s) => [1, 2, 3, 4, 5].map((i) => [`${s}_player_${i}`, "BIGINT"]))),
};
const POSS_COLUMNS: Record<string, string> = {
  game_id: "VARCHAR", period: "BIGINT", possession_number: "BIGINT", offense_team_id: "BIGINT", defense_team_id: "BIGINT",
  start_order_index: "BIGINT", end_order_index: "BIGINT", points: "BIGINT", tov: "BIGINT", count_as_possession: "BOOLEAN",
  lineup_source: "VARCHAR",
};

async function writeParquet(dir: string, name: string, rows: readonly object[], columns: Record<string, string>): Promise<void> {
  const json = join(dir, `${name}.json`);
  await writeFile(json, JSON.stringify(rows.map((r, i) => ({ ...r, __ord: i }))));
  const cols = Object.entries({ ...columns, __ord: "BIGINT" })
    .map(([k, t]) => `${k}: '${t}'`)
    .join(", ");
  const instance = await DuckDBInstance.create(":memory:");
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    await conn.run(
      `COPY (SELECT * EXCLUDE (__ord) FROM read_json('${json}', format = 'array', columns = {${cols}}) ORDER BY __ord)
       TO '${join(dir, `${name}.parquet`)}' (FORMAT parquet)`,
    );
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
  await rm(json, { force: true });
}

/** Writes a synthetic game to a fresh temp dir and runs the real DuckDB bake on it. */
export async function bakeSynthetic(b: GameBuilder): Promise<DuckDbBakeResult> {
  const dir = await makeTempDir("clutch-synth-");
  return runDuckDbBake(await b.write(dir));
}
