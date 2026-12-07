// Manual, re-runnable: download pinned season Parquet to $TMPDIR/clutch_extract/,
// verify SHA-256, and write compact projected single-game slices into fixtures/.
// Run: node --experimental-strip-types scripts/extract-fixtures.ts
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";

const BASE = "https://github.com/sportsdataverse/sportsdataverse-data/releases/download";

// Pinned post-republish provenance (Step 0, 2026-12-06). Upstream overwrites daily:
// a hash mismatch fails closed instead of silently re-slicing different data.
const RELEASES = {
  pbp: {
    tag: "nba_stats_pbp",
    asset: "nba_play_by_play_2027.parquet",
    updatedAt: "2026-12-06T15:17:41Z",
    sizeBytes: 5512225,
    sha256: "ae4ed021626e92144e69f7e68b99d4242ec601548738723f4864d98290dba0fa",
  },
  lineups: {
    tag: "nba_stats_game_lineups",
    asset: "nba_lineups_2027.parquet",
    updatedAt: "2026-12-06T15:18:11Z",
    sizeBytes: 288116,
    sha256: "7b251ba4fd7a66ad4695cbbb3c3f10e57d58ec8bc37b9c0448e1e57de12678b3",
  },
  possessions: {
    tag: "nba_stats_possessions",
    asset: "nba_possessions_2027.parquet",
    updatedAt: "2026-12-06T15:18:05Z",
    sizeBytes: 1270268,
    sha256: "0c319c95fbf226e4473822fd908264d8841b6bdd22ededb6cf9b9d61d31075c6",
  },
} as const;

type Kind = keyof typeof RELEASES;

// Plan v3.1 §4.1 projections (+ season, so pbp/lineups share 4 columns).
const COLUMNS: Record<Kind, readonly string[]> = {
  pbp: [
    "season", "game_id", "order_index", "action_number", "period", "clock", "seconds_remaining",
    "score_home", "score_away", "points_total", "team_id", "team_tricode", "location", "person_id",
    "player_name", "player_name_i", "x_legacy", "y_legacy", "shot_distance", "shot_result",
    "is_field_goal", "shot_value", "description", "action_type", "sub_type", "is_made_shot",
    "is_missed_shot", "is_free_throw", "is_turnover", "is_substitution",
  ],
  lineups: [
    "season", "game_id", "action_number", "period",
    "home_player_1", "home_player_2", "home_player_3", "home_player_4", "home_player_5",
    "away_player_1", "away_player_2", "away_player_3", "away_player_4", "away_player_5",
  ],
  possessions: [
    "game_id", "period", "possession_number", "offense_team_id", "defense_team_id",
    "start_order_index", "end_order_index", "points", "tov", "count_as_possession", "lineup_source",
  ],
};

const GAMES = [
  { dir: "flagship-collapse", gameId: "0022600110", note: "NOP @ DEN, OT, peak Q4 lead +19, 135-141" },
  { dir: "boundary-peak7", gameId: "0022600335", note: "MIN @ LAC, peak Q4 lead +7, 124-122" },
  { dir: "control-game", gameId: "0022600181", note: "MIN @ HOU, control game, 0 findings, 117-107" },
  { dir: "synthetic-base", gameId: "0022600203", note: "LAL @ ATL, clean regulation, 28 steals & 12 blocks, 0 drift" },
] as const;

const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const sha256 = (buf: Uint8Array | string) => createHash("sha256").update(buf).digest("hex");

async function hashOrderedRows(
  conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  sql: string,
): Promise<{ count: number; sha256: string }> {
  const rows = (await conn.runAndReadAll(sql)).getRowObjectsJson();
  const h = createHash("sha256");
  for (const row of rows) {
    h.update(JSON.stringify(row));
    h.update("\n");
  }
  return { count: rows.length, sha256: h.digest("hex") };
}

async function ensureAsset(kind: Kind): Promise<string> {
  const r = RELEASES[kind];
  const cached = join(tmpdir(), "clutch_step0", r.asset);
  const target = join(tmpdir(), "clutch_extract", r.asset);
  for (const path of [cached, target]) {
    if (existsSync(path) && sha256(await readFile(path)) === r.sha256) return path;
  }
  const url = `${BASE}/${r.tag}/${r.asset}`;
  console.log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const got = sha256(buf);
  if (buf.byteLength !== r.sizeBytes || got !== r.sha256) {
    throw new Error(`${r.asset}: expected ${r.sizeBytes}B sha256 ${r.sha256}, got ${buf.byteLength}B ${got} (upstream overwritten?)`);
  }
  await mkdir(join(tmpdir(), "clutch_extract"), { recursive: true });
  await writeFile(target, buf);
  return target;
}

const paths = {} as Record<Kind, string>;
for (const kind of Object.keys(RELEASES) as Kind[]) paths[kind] = await ensureAsset(kind);

const instance = await DuckDBInstance.create(":memory:");
const conn = await instance.connect();
const games: Record<string, unknown>[] = [];
try {
  for (const g of GAMES) {
    const outDir = join("fixtures", g.dir);
    await mkdir(outDir, { recursive: true });
    const rowCounts: Record<string, number> = {};
    const orderedRowSha256: Record<string, string> = {};
    for (const kind of Object.keys(RELEASES) as Kind[]) {
      const out = join(outDir, `${kind}.parquet`);
      const selectSql = `SELECT ${COLUMNS[kind].join(", ")}
               FROM read_parquet(${lit(paths[kind])}, file_row_number = true)
               WHERE game_id = ${lit(g.gameId)}
               ORDER BY file_row_number`;
      const srcDigest = await hashOrderedRows(conn, selectSql);
      await conn.run(`COPY (${selectSql}) TO ${lit(out)} (FORMAT PARQUET, COMPRESSION ZSTD, COMPRESSION_LEVEL 19)`);
      const outDigest = await hashOrderedRows(
        conn,
        `SELECT ${COLUMNS[kind].join(", ")}
         FROM read_parquet(${lit(out)}, file_row_number = true)
         ORDER BY file_row_number`,
      );
      if (outDigest.count !== srcDigest.count || outDigest.sha256 !== srcDigest.sha256) {
        throw new Error(`${g.dir}/${kind}: extracted digest mismatch vs pinned source`);
      }
      rowCounts[kind] = outDigest.count;
      orderedRowSha256[kind] = srcDigest.sha256;
    }
    games.push({ dir: `fixtures/${g.dir}`, gameId: g.gameId, note: g.note, rowCounts, orderedRowSha256 });
    console.log(g.dir, g.gameId, rowCounts);
  }
} finally {
  conn.closeSync();
  instance.closeSync();
}

// Preserve synthetic/negative sections written by generate-synthetic-fixtures.ts.
const sourcePath = join("fixtures", "SOURCE.json");
const prior = existsSync(sourcePath) ? (JSON.parse(await readFile(sourcePath, "utf8")) as Record<string, unknown>) : {};
const source = {
  note: "Provenance snapshot only; upstream overwrites daily",
  republishStatus: "complete",
  checkedAtUtc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  license: "CC BY 4.0 — sportsdataverse/hoopR-nba-stats-data via sportsdataverse/sportsdataverse-data",
  rowOrder: "ORDER BY file_row_number (upstream physical order)",
  releases: Object.fromEntries(
    (Object.keys(RELEASES) as Kind[]).map((k) => {
      const r = RELEASES[k];
      return [k, { tag: r.tag, url: `${BASE}/${r.tag}/${r.asset}`, updatedAt: r.updatedAt, sizeBytes: r.sizeBytes, sha256: r.sha256, columns: COLUMNS[k] }];
    }),
  ),
  sharedPbpLineupColumns: ["game_id", "action_number", "period", "season"],
  games,
  syntheticAnomalies: prior.syntheticAnomalies ?? [],
  negativeFixtures: prior.negativeFixtures ?? [],
};
await writeFile(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
console.log(`wrote ${sourcePath}`);
