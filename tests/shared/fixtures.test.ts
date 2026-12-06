import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

type Entry = { dir: string; files: string[]; details: Record<string, unknown>; expected: Record<string, unknown> };
type Source = {
  note: string;
  republishStatus: string;
  releases: Record<string, { url: string; sha256: string; sizeBytes: number; columns: string[] }>;
  games: {
    dir: string;
    gameId: string;
    rowCounts: Record<string, number>;
    orderedRowSha256: Record<string, string>;
  }[];
  syntheticAnomalies: Entry[];
  negativeFixtures: Entry[];
};
const source = JSON.parse(readFileSync(`${ROOT}fixtures/SOURCE.json`, "utf8")) as Source;
const KINDS = ["pbp", "lineups", "possessions"] as const;
const LINEUP = `[${["home", "away"].flatMap((s) => [1, 2, 3, 4, 5].map((i) => `${s}_player_${i}`)).join(", ")}]`;
const SECONDARY = "TRIM(COALESCE(action_type, '')) = ''";

/** Opens an in-memory DuckDB with views P/L/S (+ positional join J) over one fixture dir; always closes. */
async function withFixture<T>(dir: string, fn: (q: (sql: string) => Promise<Record<string, number>>) => Promise<T>) {
  const instance = await DuckDBInstance.create(":memory:");
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    const c = conn;
    const src = (k: string) => `read_parquet('${ROOT}${dir}/${k}.parquet', file_row_number = true)`;
    await c.run(`CREATE VIEW P AS SELECT *, file_row_number AS frn FROM ${src("pbp")}`);
    await c.run(`CREATE VIEW L AS SELECT *, file_row_number AS frn, ${LINEUP} AS lu FROM ${src("lineups")}`);
    await c.run(`CREATE VIEW S AS SELECT *, file_row_number AS frn FROM ${src("possessions")}`);
    await c.run(`CREATE VIEW J AS SELECT P.*, L.lu FROM P JOIN L USING (frn)`);
    const q = async (sql: string) => {
      const row = (await c.runAndReadAll(sql)).getRowObjectsJson()[0] ?? {};
      return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
    };
    return await fn(q);
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
}

const INTEGRITY = `SELECT
  (SELECT count(*) FROM P) AS pbp_rows,
  (SELECT count(*) FROM L) AS lineup_rows,
  (SELECT count(DISTINCT game_id) FROM (SELECT game_id FROM P UNION ALL SELECT game_id FROM L UNION ALL SELECT game_id FROM S)) AS game_ids,
  (SELECT count(*) FROM P FULL JOIN L USING (frn)
     WHERE P.game_id IS DISTINCT FROM L.game_id OR P.action_number IS DISTINCT FROM L.action_number
        OR P.period IS DISTINCT FROM L.period OR P.season IS DISTINCT FROM L.season) AS positional_mismatches,
  (SELECT count(*) FROM (SELECT order_index <= lag(order_index) OVER (ORDER BY frn) AS inv FROM P) WHERE inv) AS order_inversions`;

// Each injected condition is 0 on synthetic-base and the listed value on its fixture.
const CONDITIONS: Record<string, { sql: string; expected: Record<string, number> }> = {
  "duplicate-player-stint": {
    sql: `SELECT count(*) AS n FROM L WHERE period = 4 AND len(list_distinct(lu[1:5])) < 5`,
    expected: { n: 21 },
  },
  "steal-lineup-conflict": {
    sql: `SELECT count(*) AS n FROM J s JOIN J p ON p.period = s.period AND p.action_number = s.action_number
          AND TRIM(COALESCE(p.action_type, '')) <> ''
          WHERE TRIM(COALESCE(s.action_type, '')) = '' AND s.description LIKE '%STEAL%' AND s.lu IS DISTINCT FROM p.lu`,
    expected: { n: 1 },
  },
  "upstream-score-drift": {
    sql: `SELECT count(*) AS n FROM (SELECT h, last_value(h IGNORE NULLS) OVER (ORDER BY frn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev
          FROM (SELECT frn, TRY_CAST(NULLIF(TRIM(score_home), '') AS INTEGER) AS h FROM P)) WHERE h < prev`,
    expected: { n: 1 },
  },
  "blocked-heave": {
    sql: `SELECT count(*) AS n FROM P p WHERE p.action_type = 'Heave' AND p.is_field_goal = 0 AND p.shot_value = 0
          AND p.x_legacy = 0 AND p.y_legacy = 0 AND EXISTS (SELECT 1 FROM P b WHERE b.period = p.period
          AND b.action_number = p.action_number AND TRIM(COALESCE(b.action_type, '')) = '' AND b.description LIKE '%BLOCK%')`,
    expected: { n: 1 },
  },
  "shifted-row": {
    sql: `SELECT count(*) AS n FROM P JOIN L USING (frn) WHERE P.action_number IS DISTINCT FROM L.action_number`,
    expected: { n: 2 },
  },
  "dropped-row": { sql: `SELECT (SELECT count(*) FROM P) - (SELECT count(*) FROM L) AS n`, expected: { n: 1 } },
  "same-key-primary-swap": {
    sql: `SELECT count(*) AS n FROM (SELECT period, action_number FROM J WHERE TRIM(COALESCE(action_type, '')) <> ''
          GROUP BY ALL HAVING count(*) > 1 AND count(DISTINCT lu) > 1)`,
    expected: { n: 1 },
  },
  "missing-game": { sql: `SELECT (SELECT count(*) FROM L) = 0 AND (SELECT count(*) FROM P) > 0 AS n`, expected: { n: 1 } },
  "null-key": {
    sql: `SELECT (SELECT count(*) FROM P WHERE action_number IS NULL) AS pbp, (SELECT count(*) FROM L WHERE action_number IS NULL) AS lineups`,
    expected: { pbp: 1, lineups: 1 },
  },
  "orphan-blank-action": {
    sql: `SELECT count(*) AS n FROM P WHERE ${SECONDARY} AND description NOT LIKE '%STEAL%' AND description NOT LIKE '%BLOCK%'`,
    expected: { n: 1 },
  },
  "possessions-score-diff": {
    sql: `SELECT (SELECT sum(points) FROM S) - (SELECT TRY_CAST(score_home AS INTEGER) + TRY_CAST(score_away AS INTEGER)
          FROM P WHERE NULLIF(TRIM(score_home), '') IS NOT NULL ORDER BY frn DESC LIMIT 1) AS n`,
    expected: { n: 1 },
  },
};

const mutated = [...source.syntheticAnomalies, ...source.negativeFixtures];

describe("fixtures/SOURCE.json", () => {
  it("records complete post-republish provenance", () => {
    expect(source.note).toBe("Provenance snapshot only; upstream overwrites daily");
    expect(source.republishStatus).toBe("complete");
    expect(Object.keys(source.releases).sort()).toEqual(["lineups", "pbp", "possessions"]);
    for (const r of Object.values(source.releases)) expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(source.games.map((g) => g.dir.split("/").pop())).toEqual(["flagship-collapse", "boundary-peak7", "control-game", "synthetic-base"]);
    expect(source.syntheticAnomalies).toHaveLength(4);
    expect(source.negativeFixtures).toHaveLength(7);
    expect(mutated.map((e) => e.dir.split("/").pop()).sort()).toEqual(Object.keys(CONDITIONS).sort());
  });

  it("lists only fixture files that exist", () => {
    for (const g of source.games) for (const k of KINDS) expect(existsSync(`${ROOT}${g.dir}/${k}.parquet`), `${g.dir}/${k}`).toBe(true);
    for (const e of mutated) for (const f of e.files) expect(existsSync(`${ROOT}${e.dir}/${f}`), `${e.dir}/${f}`).toBe(true);
  });
});

async function hashFixtureKind(dir: string, kind: (typeof KINDS)[number], columns: readonly string[]): Promise<string> {
  const instance = await DuckDBInstance.create(":memory:");
  let conn: DuckDBConnection | undefined;
  try {
    conn = await instance.connect();
    const rows = (
      await conn.runAndReadAll(
        `SELECT ${columns.join(", ")} FROM read_parquet('${ROOT}${dir}/${kind}.parquet', file_row_number = true) ORDER BY file_row_number`,
      )
    ).getRowObjectsJson();
    const h = createHash("sha256");
    for (const row of rows) {
      h.update(JSON.stringify(row));
      h.update("\n");
    }
    return h.digest("hex");
  } finally {
    conn?.closeSync();
    instance.closeSync();
  }
}

describe.each(source.games)("positive fixture $dir", (game) => {
  it("pairs pbp/lineups positionally and keeps physical order", async () => {
    const r = await withFixture(game.dir, (q) => q(INTEGRITY));
    expect(r).toEqual({
      pbp_rows: game.rowCounts.pbp,
      lineup_rows: game.rowCounts.pbp,
      game_ids: 1,
      positional_mismatches: 0,
      order_inversions: 0,
    });
  });

  it("matches pinned source ordered-row SHA-256 digests for pbp, lineups, and possessions (S5)", async () => {
    for (const kind of KINDS) {
      const cols = source.releases[kind]?.columns ?? [];
      expect(cols.length).toBeGreaterThan(0);
      const actual = await hashFixtureKind(game.dir, kind, cols);
      expect(actual, `${game.dir}/${kind}`).toBe(game.orderedRowSha256[kind]);
    }
  });
});

describe.each(mutated)("mutated fixture $dir", (entry) => {
  const name = entry.dir.split("/").pop() ?? "";
  it("contains exactly its injected condition (absent from synthetic-base)", async () => {
    const cond = CONDITIONS[name];
    if (!cond) throw new Error(`no condition for ${name}`);
    const base = await withFixture("fixtures/synthetic-base", (q) => q(cond.sql));
    expect(Object.values(base).every((v) => v === 0)).toBe(true);
    expect(await withFixture(entry.dir, (q) => q(cond.sql))).toEqual(cond.expected);
  });
});
