import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildProvisionalGameAnalysis,
  extractRecentScheduleGames,
  formatClock,
  LiveScoreboardResponseSchema,
  normalizeScoreboard,
  parseIsoClockSeconds,
  ProvisionalLiveGameSchema,
} from "../../src/shared/live.js";
import { type GameBundle, GameBundleSchema, ManifestSchema } from "../../src/shared/schemas.js";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const FETCHED_AT = "2026-12-09T18:00:00.000Z";

const pbp = readJson("fixtures/live/pbp-0022600110.json") as { game: { gameId: string; actions: Record<string, unknown>[] } };
const box = readJson("fixtures/live/boxscore-0022600110.json") as { game: Record<string, unknown> & { homeTeam: object; awayTeam: object } };
const { revision } = ManifestSchema.parse(readJson("public/manifest.json"));
const bundle: GameBundle = GameBundleSchema.parse(readJson(`public/revisions/${revision}/games/0022600110.json`));

describe("parseIsoClockSeconds / formatClock", () => {
  it("parses ISO-8601 game clocks", () => {
    expect(parseIsoClockSeconds("PT10M43.00S")).toBe(643);
    expect(parseIsoClockSeconds("PT00M00.10S")).toBe(0.1);
    expect(parseIsoClockSeconds("PT12M00.00S")).toBe(720);
    expect(() => parseIsoClockSeconds("")).toThrow(RangeError);
    expect(() => parseIsoClockSeconds("10:43")).toThrow(RangeError);
  });

  it("formats display clocks", () => {
    expect(formatClock(643)).toBe("10:43");
    expect(formatClock(6.3)).toBe("0:06.3");
    expect(formatClock(0)).toBe("0:00");
  });
});

describe("buildProvisionalGameAnalysis ↔ published DEN–NOP OT bundle (0022600110)", () => {
  const game = ProvisionalLiveGameSchema.parse(buildProvisionalGameAnalysis(pbp, box));
  const teams = [game.homeTeam, game.awayTeam];

  it("is flagged provisional with the hoopR data note", () => {
    expect(game.provisional).toBe(true);
    expect(game.dataNote).toMatch(/hoopR/);
    expect(game.gameStatus).toBe(3);
  });

  it("matches the final score and teams", () => {
    expect([game.homeTeam.teamTricode, game.homeTeam.score]).toEqual([bundle.home.tricode, bundle.finalScoreHome]);
    expect([game.awayTeam.teamTricode, game.awayTeam.score]).toEqual([bundle.away.tricode, bundle.finalScoreAway]);
    const last = game.timeline.at(-1);
    expect([last?.scoreHome, last?.scoreAway]).toEqual([141, 135]);
  });

  it("matches every baked shot (coordinates, zone, result) and the per-team 2PT/3PT/made/assisted counts", () => {
    const baked = new Map(bundle.shots.map((s) => [s.actionNumber, s]));
    expect(game.shots).toHaveLength(bundle.shots.length);
    for (const s of game.shots) {
      const b = baked.get(s.actionNumber);
      expect([s.x, s.y, s.zone, s.made, s.shotValue], `action ${s.actionNumber}`).toEqual([
        b?.xLegacy,
        b?.yLegacy,
        b?.zone,
        b?.isMade,
        b?.shotValue,
      ]);
    }
    for (const t of teams) {
      const bs = bundle.shots.filter((s) => s.teamId === t.teamId);
      const all = t.splits.all;
      expect({ fga: all.fga, fgm: all.fgm, fg3a: all.fg3a, fg3m: all.fg3m, ast: all.assistedFgm }).toEqual({
        fga: bs.length,
        fgm: bs.filter((s) => s.isMade).length,
        fg3a: bs.filter((s) => s.shotValue === 3).length,
        fg3m: bs.filter((s) => s.shotValue === 3 && s.isMade).length,
        ast: bs.filter((s) => s.isAssisted).length,
      });
      expect(all.chart.zones.map((z) => z.fga)).toEqual(
        all.chart.zones.map((z) => bs.filter((s) => s.zone === z.zone).length),
      );
      expect(t.splits.q4.fga).toBe(bs.filter((s) => s.period === 4).length);
    }
  });

  it("matches the baked clutch splits (Q4 + OT) for FGA, FGM, 3PA and turnovers", () => {
    for (const t of teams) {
      const rows = bundle.clutchSplits.filter((c) => c.teamId === t.teamId);
      const sum = (k: "fga" | "fgm" | "fg3a" | "tov") => rows.reduce((n, r) => n + r[k], 0);
      const c = t.splits.clutch;
      expect([c.fga, c.fgm, c.fg3a, c.turnovers]).toEqual([sum("fga"), sum("fgm"), sum("fg3a"), sum("tov")]);
    }
    expect(game.homeTeam.splits.clutch.fga).toBe(11);
    expect(game.awayTeam.splits.clutch.turnovers).toBe(4);
  });

  it("detects the provisional collapse with the baked peak Q4 lead", () => {
    expect(bundle.collapseWindow.collapseDetected).toBe(true);
    expect(game.collapse).toMatchObject({
      collapseStatus: "provisional_collapse",
      peakLead: bundle.collapseWindow.peakQ4Lead,
      peakLeadTeamTricode: "NOP",
      peakLeadPeriod: 4,
      peakLeadActionNumber: bundle.collapseWindow.peakActionNumber,
      swingMargin: 19 + 6,
    });
    expect(game.timeline.some((p) => p.actionNumber === game.collapse.peakLeadActionNumber)).toBe(true);
    expect(game.q4PeakLead).toEqual({ home: 0, away: 19 });
  });

  it("reports the closing five and starters from the box score (matching the last baked stints)", () => {
    for (const t of teams) {
      const lastStint = bundle.stints.filter((s) => s.teamId === t.teamId).at(-1);
      expect([...t.onCourt].sort()).toEqual([...(lastStint?.playerIds ?? [])].sort());
      expect(t.starters).toHaveLength(5);
      expect(t.players[0]?.points).toBeGreaterThanOrEqual(t.players[1]?.points ?? 0);
    }
  });

  it("keeps feed array order (actionNumber is not monotonic upstream)", () => {
    const actions = pbp.game.actions;
    const order = new Map(actions.map((a, i) => [a.actionNumber as number, i]));
    expect(actions.some((a, i) => i > 0 && (a.actionNumber as number) < (actions[i - 1]?.actionNumber as number))).toBe(true);
    for (const list of [game.timeline, game.shots]) {
      const idx = list.map((p) => order.get(p.actionNumber) ?? -1);
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
    }
  });

  it("rejects mismatched play-by-play and box score games", () => {
    const other = { ...box, game: { ...box.game, gameId: "0022600111" } };
    expect(() => buildProvisionalGameAnalysis(pbp, other)).toThrow(/does not match/);
  });
});

describe("in-progress collapse watch", () => {
  // Cut the real feed at the first Q4 moment NOP's 19-point lead is down to <= 5, and mark the game live.
  const actions = pbp.game.actions;
  const cut = actions.findIndex((a) => a.period === 4 && Number(a.scoreAway) - Number(a.scoreHome) <= 5);
  const at = actions[cut] as { scoreHome: string; scoreAway: string; clock: string };
  const livePbp = { game: { ...pbp.game, actions: actions.slice(0, cut + 1) } };
  const liveBox = {
    game: {
      ...box.game,
      gameStatus: 2,
      gameStatusText: "Q4",
      period: 4,
      gameClock: at.clock,
      homeTeam: { ...box.game.homeTeam, score: Number(at.scoreHome) },
      awayTeam: { ...box.game.awayTeam, score: Number(at.scoreAway) },
    },
  };

  it("flags collapse_watch for the team that led by >= 8 in Q4", () => {
    expect(cut).toBeGreaterThan(0);
    const game = ProvisionalLiveGameSchema.parse(buildProvisionalGameAnalysis(livePbp, liveBox));
    expect(game.gameStatus).toBe(2);
    expect(game.collapse.collapseStatus).toBe("collapse_watch");
    expect(game.collapse.peakLeadTeamTricode).toBe("NOP");
    expect(game.collapse.peakLead).toBe(19);
    expect(game.collapse.swingMargin).toBe(19 - (Number(at.scoreAway) - Number(at.scoreHome)));
  });

  it("is none before the lead shrinks to the watch margin", () => {
    const earlier = { game: { ...pbp.game, actions: actions.slice(0, cut) } };
    const prev = actions[cut - 1] as { scoreHome: string; scoreAway: string };
    const earlierBox = {
      game: {
        ...liveBox.game,
        homeTeam: { ...box.game.homeTeam, score: Number(prev.scoreHome) },
        awayTeam: { ...box.game.awayTeam, score: Number(prev.scoreAway) },
      },
    };
    expect(buildProvisionalGameAnalysis(earlier, earlierBox).collapse.collapseStatus).toBe("none");
  });
});

describe("scoreboard normalization", () => {
  it("normalizes the live / final / scheduled fixture scoreboard", () => {
    const sb = LiveScoreboardResponseSchema.parse(normalizeScoreboard(readJson("fixtures/live/scoreboard.json"), FETCHED_AT));
    expect(sb.source).toBe("today");
    expect(sb.fetchedAt).toBe(FETCHED_AT);
    expect(sb.games.map((g) => [g.gameId, g.gameStatus])).toEqual([
      ["0022600111", 2],
      ["0022600110", 3],
      ["0022600120", 1],
    ]);
    expect(sb.games[1]).toMatchObject({
      homeTeam: { teamTricode: "DEN", score: 141 },
      awayTeam: { teamTricode: "NOP", score: 135 },
    });
  });

  it("handles an off-day empty scoreboard (2026-12-09)", () => {
    const raw = { scoreboard: { gameDate: "2026-12-09", leagueId: "00", games: [] } };
    expect(normalizeScoreboard(raw, FETCHED_AT)).toEqual({ source: "today", fetchedAt: FETCHED_AT, gameDate: "2026-12-09", games: [] });
  });

  it("extracts the latest completed regular-season / Cup dates from the schedule", () => {
    const recent = LiveScoreboardResponseSchema.parse(
      extractRecentScheduleGames(readJson("fixtures/live/recent-schedule.json"), 2, FETCHED_AT),
    );
    expect(recent.source).toBe("recent");
    expect(recent.gameDate).toBe("2026-12-08");
    expect([...new Set(recent.games.map((g) => g.gameDate))]).toEqual(["2026-12-08", "2026-12-07"]);
    expect(recent.games.every((g) => g.gameStatus === 3 && g.gameId.startsWith("002"))).toBe(true);
    expect(recent.games[0]).toMatchObject({ gameId: "0022601229", homeTeam: { teamTricode: "ATL", score: 97 } });
    expect(extractRecentScheduleGames(readJson("fixtures/live/recent-schedule.json"), 1, FETCHED_AT).games).toHaveLength(2);
    expect(extractRecentScheduleGames({ leagueSchedule: { gameDates: [] } }, 2, FETCHED_AT)).toEqual({
      source: "recent",
      fetchedAt: FETCHED_AT,
      gameDate: null,
      games: [],
    });
  });

  it("detects seesaw Q4 live collapse_watch when the non-max-lead team blows an 8+ lead", () => {
    const pbpSeesaw = {
      game: {
        gameId: "0022600999",
        actions: [
          { actionNumber: 1, period: 4, clock: "PT12M00.00S", actionType: "period", subType: "start", scoreHome: "80", scoreAway: "70", isFieldGoal: 0, description: "Start Q4" },
          { actionNumber: 2, period: 4, clock: "PT09M00.00S", actionType: "3pt", shotResult: "Made", isFieldGoal: 1, teamId: 2, teamTricode: "AWY", scoreHome: "80", scoreAway: "88", description: "Away 3" },
          { actionNumber: 3, period: 4, clock: "PT02M00.00S", actionType: "2pt", shotResult: "Made", isFieldGoal: 1, teamId: 1, teamTricode: "HOM", scoreHome: "95", scoreAway: "88", description: "Home 2" },
        ],
      },
    };
    const boxSeesaw = {
      game: {
        gameId: "0022600999",
        gameStatus: 2,
        gameStatusText: "Q4 2:00",
        period: 4,
        gameClock: "PT02M00.00S",
        homeTeam: { teamId: 1, teamTricode: "HOM", teamCity: "Home", teamName: "Club", score: 95, players: [{ personId: 11, name: "Inactive Guy", nameI: "I. Guy", played: "0", oncourt: "0", starter: "0", statistics: null }] },
        awayTeam: { teamId: 2, teamTricode: "AWY", teamCity: "Away", teamName: "Club", score: 88, players: [] },
      },
    };
    const res = buildProvisionalGameAnalysis(pbpSeesaw, boxSeesaw);
    expect(res.collapse).toMatchObject({
      collapseStatus: "collapse_watch",
      peakLead: 8,
      peakLeadTeamTricode: "AWY",
      swingMargin: 15,
    });
  });

  it("formats sub-minute rounding boundary 59.96s as 1:00 and includes Playoff/Play-In recent games", () => {
    expect(formatClock(59.96)).toBe("1:00");
    expect(formatClock(59.94)).toBe("0:59.9");
    const playoffSchedule = {
      leagueSchedule: {
        gameDates: [
          {
            gameDate: "04/20/2027 00:00:00",
            games: [
              {
                gameId: "0042600101",
                gameStatus: 3,
                gameStatusText: "Final",
                homeTeam: { teamId: 1, teamTricode: "BOS", teamCity: "Boston", teamName: "Celtics", score: 110, wins: 1, losses: 0 },
                awayTeam: { teamId: 2, teamTricode: "NYK", teamCity: "New York", teamName: "Knicks", score: 104, wins: 0, losses: 1 },
              },
              {
                gameId: "0052600101",
                gameStatus: 3,
                gameStatusText: "Final",
                homeTeam: { teamId: 3, teamTricode: "MIA", teamCity: "Miami", teamName: "Heat", score: 101, wins: 1, losses: 0 },
                awayTeam: { teamId: 4, teamTricode: "ATL", teamCity: "Atlanta", teamName: "Hawks", score: 98, wins: 0, losses: 1 },
              },
            ],
          },
        ],
      },
    };
    const recent = extractRecentScheduleGames(playoffSchedule, 1, FETCHED_AT);
    expect(recent.games.map((g) => g.gameId)).toEqual(["0042600101", "0052600101"]);
  });
});
