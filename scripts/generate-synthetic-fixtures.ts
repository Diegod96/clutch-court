// 100% offline, deterministic: derive synthetic anomaly + negative fail-closed fixtures
// from fixtures/synthetic-base/ only, preserving physical order (ORDER BY file_row_number).
// Run: pnpm fixtures:generate
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";

const BASE_DIR = join("fixtures", "synthetic-base");
const BASE_GAME_ID = "0022600203";
const KINDS = ["pbp", "lineups", "possessions"] as const;
const TABLE = { pbp: "mp", lineups: "ml", possessions: "ms" } as const;
const SECONDARY = "TRIM(COALESCE(action_type, '')) = ''";
const lineup = (alias = "") =>
  `[${["home", "away"].flatMap((side) => [1, 2, 3, 4, 5].map((i) => `${alias}${side}_player_${i}`)).join(", ")}]`;

const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;

const instance = await DuckDBInstance.create(":memory:");
const conn = await instance.connect();

async function rows(sql: string) {
  return (await conn.runAndReadAll(sql)).getRowObjectsJson();
}
async function num(sql: string): Promise<number> {
  const v = Object.values((await rows(sql))[0] ?? {})[0];
  if (v === null || v === undefined) throw new Error(`no value for: ${sql}`);
  return Number(v);
}
/** Fresh mutable copies of the base tables (mp/ml/ms), each carrying its physical `frn`. */
async function reset() {
  for (const k of KINDS) await conn.run(`CREATE OR REPLACE TABLE ${TABLE[k]} AS SELECT * FROM base_${k}`);
}
async function emit(dir: string) {
  await mkdir(dir, { recursive: true });
  for (const k of KINDS) {
    await conn.run(
      `COPY (SELECT * EXCLUDE (frn) FROM ${TABLE[k]} ORDER BY frn)
       TO ${lit(join(dir, `${k}.parquet`))} (FORMAT PARQUET, COMPRESSION ZSTD, COMPRESSION_LEVEL 19)`,
    );
  }
}

type Entry = { dir: string; baseGameId: string; files: string[]; mutation: string; details: Record<string, unknown>; expected: Record<string, unknown> };
const anomalies: Entry[] = [];
const negatives: Entry[] = [];

async function fixture(
  group: "synthetic-anomalies" | "negative",
  name: string,
  mutation: string,
  expected: Record<string, unknown>,
  mutate: () => Promise<Record<string, unknown>>,
) {
  await reset();
  const details = await mutate();
  const dir = join("fixtures", group, name);
  await emit(dir);
  const entry = { dir: dir.replaceAll("\\", "/"), baseGameId: BASE_GAME_ID, files: KINDS.map((k) => `${k}.parquet`), mutation, details, expected };
  (group === "negative" ? negatives : anomalies).push(entry);
  console.log(entry.dir, JSON.stringify(details));
}

try {
  for (const k of KINDS) {
    await conn.run(
      `CREATE TABLE base_${k} AS
       SELECT *, file_row_number::INTEGER AS frn
       FROM read_parquet(${lit(join(BASE_DIR, `${k}.parquet`))}, file_row_number = true)`,
    );
    await conn.run(`ALTER TABLE base_${k} DROP COLUMN file_row_number`);
  }

  // ---------- Synthetic anomalies ----------
  await fixture(
    "synthetic-anomalies",
    "duplicate-player-stint",
    "lineups: home_player_2 := home_player_1 on every row of the first contiguous Q4 stint",
    { stintVerified: false, behavior: "<5 distinct home players -> stint quarantined (verified: false), hatched gap in UI" },
    async () => {
      const start = await num(`SELECT min(frn) FROM ml WHERE period = 4`);
      const end = await num(
        `SELECT coalesce(min(l.frn), (SELECT max(frn) + 1 FROM ml)) FROM ml l, (SELECT ${lineup()} AS lu FROM ml WHERE frn = ${start}) f
         WHERE l.period = 4 AND l.frn > ${start} AND ${lineup("l.")} IS DISTINCT FROM f.lu`,
      );
      const where = `period = 4 AND frn >= ${start} AND frn < ${end}`;
      const span = (await rows(`SELECT min(action_number)::INTEGER AS a, max(action_number)::INTEGER AS b, count(*)::INTEGER AS n FROM ml WHERE ${where}`))[0];
      await conn.run(`UPDATE ml SET home_player_2 = home_player_1 WHERE ${where}`);
      return { fileRowStart: start, fileRowEndExclusive: end, rows: span?.n, actionNumberMin: span?.a, actionNumberMax: span?.b };
    },
  );

  await fixture(
    "synthetic-anomalies",
    "steal-lineup-conflict",
    "lineups: away_player_5 := another away player on the first secondary STEAL row only",
    { lineupConflict: true, stintSplit: false, behavior: "parent lineup stays canonical; secondary row flagged lineupConflict: true" },
    async () => {
      const frn = await num(`SELECT min(frn) FROM mp WHERE ${SECONDARY} AND description LIKE '%STEAL%'`);
      const before = await num(`SELECT away_player_5 FROM ml WHERE frn = ${frn}`);
      const replacement = await num(
        `SELECT min(person_id) FROM mp WHERE location = 'v' AND person_id > 0
           AND person_id NOT IN (SELECT unnest([away_player_1, away_player_2, away_player_3, away_player_4, away_player_5]) FROM ml WHERE frn = ${frn})`,
      );
      await conn.run(`UPDATE ml SET away_player_5 = ${replacement} WHERE frn = ${frn}`);
      const actionNumber = await num(`SELECT action_number FROM mp WHERE frn = ${frn}`);
      return { fileRow: frn, actionNumber, awayPlayer5Before: before, awayPlayer5After: replacement };
    },
  );

  await fixture(
    "synthetic-anomalies",
    "upstream-score-drift",
    "pbp: score_home string decremented by 2 on the first Q4 home +1 scoring row (non-monotonic upstream score)",
    { upstreamScoreDriftCountGt: 0, eventScoreReconcilesWithPossessions: true, behavior: "event-semantic running score unaffected; drift disclosed" },
    async () => {
      const hit = (
        await rows(
          `WITH s AS (SELECT frn, period, TRY_CAST(NULLIF(TRIM(score_home), '') AS INTEGER) AS h FROM mp),
                w AS (SELECT *, last_value(h IGNORE NULLS) OVER (ORDER BY frn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev FROM s)
           SELECT frn, h, prev FROM w WHERE period = 4 AND h - prev = 1 ORDER BY frn LIMIT 1`,
        )
      )[0];
      if (!hit) throw new Error("no Q4 home +1 scoring row");
      const frn = Number(hit.frn);
      const after = Number(hit.h) - 2;
      await conn.run(`UPDATE mp SET score_home = '${after}' WHERE frn = ${frn}`);
      const actionNumber = await num(`SELECT action_number FROM mp WHERE frn = ${frn}`);
      return { fileRow: frn, actionNumber, priorScoreHome: Number(hit.prev), scoreHomeBefore: Number(hit.h), scoreHomeAfter: after };
    },
  );

  await fixture(
    "synthetic-anomalies",
    "blocked-heave",
    "pbp: parent Missed Shot of the first BLOCK pair := Heave (is_field_goal=0, shot_value=0, x_legacy=0, y_legacy=0)",
    { behavior: "X2: blocked heave folds BLOCK onto a non-FG Heave parent; excluded from shot-zone FG%" },
    async () => {
      const block = await num(`SELECT min(frn) FROM mp WHERE ${SECONDARY} AND description LIKE '%BLOCK%'`);
      const parent = await num(
        `SELECT p.frn FROM mp p JOIN mp b ON b.frn = ${block} AND p.period = b.period AND p.action_number = b.action_number
         WHERE p.action_type = 'Missed Shot'`,
      );
      await conn.run(`UPDATE mp SET action_type = 'Heave', is_field_goal = 0, shot_value = 0, x_legacy = 0, y_legacy = 0 WHERE frn = ${parent}`);
      const actionNumber = await num(`SELECT action_number FROM mp WHERE frn = ${parent}`);
      return { parentFileRow: parent, blockFileRow: block, actionNumber };
    },
  );

  // ---------- Negative fail-closed ----------
  await fixture("negative", "shifted-row", "lineups: swap physical order of the first adjacent row pair with distinct action_number", { code: "PAIRING_MISMATCH" }, async () => {
    const k = await num(
      `SELECT min(frn) FROM (SELECT frn, action_number, lead(action_number) OVER (ORDER BY frn) AS nxt FROM ml) WHERE nxt IS NOT NULL AND action_number <> nxt`,
    );
    await conn.run(`UPDATE ml SET frn = CASE WHEN frn = ${k} THEN ${k + 1} ELSE ${k} END WHERE frn IN (${k}, ${k + 1})`);
    return { swappedFileRows: [k, k + 1] };
  });

  await fixture("negative", "dropped-row", "lineups: delete the last row", { code: "PAIRING_ROW_COUNT_MISMATCH" }, async () => {
    const last = await num(`SELECT max(frn) FROM ml`);
    await conn.run(`DELETE FROM ml WHERE frn = ${last}`);
    return { droppedFileRow: last };
  });

  await fixture(
    "negative",
    "same-key-primary-swap",
    "pbp+lineups: second childless Q1 primary row with a different lineup takes the action_number of the first childless Q1 primary row",
    { code: "LINEUP_SWAP_AMBIGUITY" },
    async () => {
      const childless = `p.period = 1 AND TRIM(COALESCE(p.action_type, '')) <> ''
        AND NOT EXISTS (SELECT 1 FROM mp c WHERE c.period = p.period AND c.action_number = p.action_number AND TRIM(COALESCE(c.action_type, '')) = '')`;
      const a = await num(`SELECT min(p.frn) FROM mp p WHERE ${childless}`);
      const b = await num(
        `SELECT min(p.frn) FROM mp p JOIN ml l ON l.frn = p.frn, (SELECT ${lineup()} AS lu FROM ml WHERE frn = ${a}) f
         WHERE ${childless} AND p.frn > ${a}
           AND ${lineup("l.")} IS DISTINCT FROM f.lu`,
      );
      const keyA = await num(`SELECT action_number FROM mp WHERE frn = ${a}`);
      const keyB = await num(`SELECT action_number FROM mp WHERE frn = ${b}`);
      for (const t of ["mp", "ml"]) await conn.run(`UPDATE ${t} SET action_number = ${keyA} WHERE frn = ${b}`);
      return { period: 1, fileRowA: a, fileRowB: b, sharedActionNumber: keyA, originalActionNumberB: keyB };
    },
  );

  await fixture("negative", "missing-game", "lineups: 0 rows with identical schema (pbp + possessions intact)", { classification: "pending" }, async () => {
    await conn.run(`DELETE FROM ml`);
    return { lineupsRows: 0 };
  });

  await fixture("negative", "null-key", "pbp+lineups: action_number := NULL on the first Q2 row", { code: "PAIRING_NULL_KEY" }, async () => {
    const frn = await num(`SELECT min(frn) FROM mp WHERE period = 2`);
    const original = await num(`SELECT action_number FROM mp WHERE frn = ${frn}`);
    for (const t of ["mp", "ml"]) await conn.run(`UPDATE ${t} SET action_number = NULL WHERE frn = ${frn}`);
    return { fileRow: frn, originalActionNumber: original };
  });

  await fixture(
    "negative",
    "orphan-blank-action",
    "pbp: first Timeout row := action_type '' + description 'Unrecognized official review note'",
    { code: "FOLD_ORPHAN_BLANK" },
    async () => {
      const frn = await num(`SELECT min(frn) FROM mp WHERE action_type = 'Timeout'`);
      const actionNumber = await num(`SELECT action_number FROM mp WHERE frn = ${frn}`);
      await conn.run(`UPDATE mp SET action_type = '', description = 'Unrecognized official review note' WHERE frn = ${frn}`);
      return { fileRow: frn, actionNumber, originalActionType: "Timeout" };
    },
  );

  await fixture("negative", "possessions-score-diff", "possessions: points += 1 on the first scoring possession", { code: "POSSESSION_SCORE_MISMATCH" }, async () => {
    const frn = await num(`SELECT min(frn) FROM ms WHERE points > 0`);
    const before = await num(`SELECT points FROM ms WHERE frn = ${frn}`);
    const possessionNumber = await num(`SELECT possession_number FROM ms WHERE frn = ${frn}`);
    await conn.run(`UPDATE ms SET points = points + 1 WHERE frn = ${frn}`);
    return { fileRow: frn, possessionNumber, pointsBefore: before, pointsAfter: before + 1 };
  });
} finally {
  conn.closeSync();
  instance.closeSync();
}

const sourcePath = join("fixtures", "SOURCE.json");
const source = JSON.parse(await readFile(sourcePath, "utf8")) as Record<string, unknown>;
source.syntheticAnomalies = anomalies;
source.negativeFixtures = negatives;
await writeFile(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
console.log(`updated ${sourcePath}`);
