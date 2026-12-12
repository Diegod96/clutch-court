import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { runBake } from "../../src/bake/cli.js";
import { runDuckDbBake } from "../../src/bake/duckdb.js";
import { loadFixtureSources } from "../../src/bake/sources.js";
import { BAKE_TIMEOUT, bakeSynthetic, cleanupTempDirs, GameBuilder, makeTempDir } from "./helpers.js";

const GAME_ID = "0022600265";
const FIXTURE_DIR = "fixtures/free-throw-reconciliation";
const quote = (path: string) => "'" + path.replaceAll("'", "''") + "'";

afterAll(cleanupTempDirs);

async function bakeGame(mutation?: { kind: "pbpFiles" | "possessionFiles"; sql: string }) {
  const sources = await loadFixtureSources([FIXTURE_DIR]);
  if (mutation) {
    const input = sources[mutation.kind][0]!;
    const output = join(await makeTempDir(), "mutated.parquet");
    const db = await DuckDBInstance.create(":memory:");
    const conn = await db.connect();
    try {
      await conn.run(`CREATE TABLE fixture AS FROM read_parquet(${quote(input)}, file_row_number = true)`);
      await conn.run(mutation.sql);
      await conn.run(`COPY (SELECT * EXCLUDE (file_row_number) FROM fixture ORDER BY file_row_number) TO ${quote(output)}`);
    } finally {
      conn.closeSync();
      db.closeSync();
    }
    sources[mutation.kind] = [output];
  }
  return runDuckDbBake(sources);
}

describe("generic free-throw reconciliation", { timeout: BAKE_TIMEOUT }, () => {
  it("reconciles ATL at OKC at the level of individual attempts and period-end scores", async () => {
    const result = await bakeGame();
    expect(result.statuses.map(({ gameId, status }) => [gameId, status])).toEqual([[GAME_ID, "ok"]]);
    const [game] = result.games;
    expect(game).toMatchObject({
      gameDate: "2026-11-18", finalScoreHome: 112, finalScoreAway: 117, upstreamScoreDriftCount: 0,
    });
    const attempts = game!.plays.filter((p) => p.isFreeThrow);
    expect(attempts.filter((p) => !p.ftMade).map((p) => p.actionNumber)).toEqual([
      18, 88, 90, 133, 144, 152, 229, 388, 437, 439, 503, 505, 687,
    ]);
    expect(attempts.filter((p) => p.ftMade)).toHaveLength(20);
    for (const p of attempts) {
      expect(p.postScoreHome - p.preScoreHome).toBe(p.ftMade && p.location === "h" ? 1 : 0);
      expect(p.postScoreAway - p.preScoreAway).toBe(p.ftMade && p.location === "v" ? 1 : 0);
    }
    expect(game!.plays.filter((p) => p.actionType === "period" && p.subType === "end")
      .map((p) => [p.actionNumber, p.postScoreHome, p.postScoreAway]))
      .toEqual([[171, 29, 31], [346, 51, 64], [523, 83, 83], [698, 112, 117]]);
  });

  it("keeps the four-game default fixture bake", async () => {
    const dir = await makeTempDir();
    const result = await runBake({
      mode: "fixtures", noAi: true, outDir: join(dir, "bake"), aiCachePath: join(dir, "ai.json"), log: () => {},
    });
    expect(result.index.games.map((game) => game.gameId).sort()).toEqual([
      "0022600110", "0022600181", "0022600203", "0022600335",
    ]);
  });

  it("accepts a corroborated miss in a zero-point uncounted possession", async () => {
    const result = await bakeGame({
      kind: "possessionFiles",
      sql: "UPDATE fixture SET count_as_possession = false WHERE possession_number = 6",
    });
    expect(result.quarantinedGames).toEqual([]);
    expect(result.games[0]).toMatchObject({ finalScoreHome: 112, finalScoreAway: 117 });
    expect(result.games[0]?.plays.find((p) => p.actionNumber === 18)?.ftMade).toBe(false);
  });

  it.each([
    {
      name: "a blank attempt with no rebound evidence, even when game totals agree",
      kind: "pbpFiles",
      sql: "UPDATE fixture SET action_type = 'Timeout' WHERE action_number = 19",
      actionNumber: 18,
    },
    {
      name: "a rebound at a different clock",
      kind: "pbpFiles",
      sql: "UPDATE fixture SET seconds_remaining = seconds_remaining - 1 WHERE action_number = 19",
      actionNumber: 18,
    },
    {
      name: "a blank attempt with a same-clock rebound after a substitution",
      kind: "pbpFiles",
      sql: `UPDATE fixture
        SET action_type = CASE action_number WHEN 19 THEN 'Substitution' ELSE 'Rebound' END,
            is_substitution = action_number = 19, is_turnover = false,
            seconds_remaining = 608, clock = 'PT10M08.00S'
        WHERE action_number IN (19, 20)`,
      actionNumber: 18,
    },
    {
      name: "a scoreboard increase contradicted by a rebound after a substitution",
      kind: "pbpFiles",
      sql: `UPDATE fixture
        SET action_type = CASE action_number WHEN 34 THEN 'Substitution' ELSE 'Rebound' END,
            is_substitution = action_number = 34, is_missed_shot = false, is_field_goal = 0,
            seconds_remaining = 547, clock = 'PT09M07.00S'
        WHERE action_number IN (34, 35)`,
      actionNumber: 33,
    },
    {
      name: "a populated scoreboard with no point increase",
      kind: "pbpFiles",
      sql: "UPDATE fixture SET score_home = '4' WHERE action_number = 32",
      actionNumber: 32,
    },
    {
      name: "a malformed scoreboard that would round to the expected value",
      kind: "pbpFiles",
      sql: "UPDATE fixture SET score_home = '5.1' WHERE action_number = 32",
      actionNumber: 32,
    },
    {
      name: "a technical attempt during an opposing possession",
      kind: "possessionFiles",
      sql: "UPDATE fixture SET offense_team_id = defense_team_id, defense_team_id = offense_team_id WHERE possession_number = 6",
      actionNumber: 18,
    },
    {
      name: "two overlapping same-team possessions",
      kind: "possessionFiles",
      sql: "INSERT INTO fixture SELECT * FROM fixture WHERE possession_number = 6",
      actionNumber: 18,
    },
    {
      name: "two overlapping possessions with different offensive teams",
      kind: "possessionFiles",
      sql: `INSERT INTO fixture SELECT * REPLACE (
        possession_number + 1000 AS possession_number, file_row_number + 1000 AS file_row_number,
        defense_team_id AS offense_team_id, offense_team_id AS defense_team_id
      ) FROM fixture WHERE possession_number = 6`,
      actionNumber: 18,
    },
    {
      name: "a generic make in an uncounted scoring possession",
      kind: "possessionFiles",
      sql: "UPDATE fixture SET count_as_possession = false WHERE possession_number = 10",
      actionNumber: 32,
    },
    {
      name: "a possession that credits offense and defense to the same team",
      kind: "possessionFiles",
      sql: "UPDATE fixture SET defense_team_id = offense_team_id WHERE possession_number = 10",
      actionNumber: 32,
    },
    {
      name: "a possession with no defending team",
      kind: "possessionFiles",
      sql: "UPDATE fixture SET defense_team_id = NULL WHERE possession_number = 10",
      actionNumber: 32,
    },
    {
      name: "conflicting possession points that cancel out in the game total",
      kind: "possessionFiles",
      sql: "UPDATE fixture SET points = 1 WHERE possession_number IN (6, 10)",
      actionNumber: 18,
    },
  ] as const)("quarantines $name", async ({ kind, sql, actionNumber }) => {
    const result = await bakeGame({ kind, sql });
    expect(result.games).toEqual([]);
    expect(result.quarantinedGames).toEqual([
      { gameId: GAME_ID, code: "FREE_THROW_UNRESOLVED", detail: expect.stringMatching(new RegExp(`\\b${actionNumber}\\b`)) },
    ]);
  });

  it("keeps explicit results and reports stale scores on an explicit miss", async () => {
    const b = new GameBuilder();
    b.startPeriod(1);
    const made = b.ft("h", true);
    const missed = b.ft("h", false);
    Object.assign(b.rows[made - 1]!, { description: "Missi Free Throw 1 of 1 (1 PTS)" });
    Object.assign(b.rows[missed - 1]!, { is_made_shot: true, score_home: "2", score_away: "0" });
    b.shot("v", 2, true);
    b.endPeriod();

    const result = await bakeSynthetic(b);
    expect(result.quarantinedGames).toEqual([]);
    const [game] = result.games;
    expect(game).toMatchObject({ finalScoreHome: 1, finalScoreAway: 2, upstreamScoreDriftCount: 1 });
    expect(game!.plays.filter((p) => p.isFreeThrow).map((p) => p.ftMade)).toEqual([true, false]);
  });
});
