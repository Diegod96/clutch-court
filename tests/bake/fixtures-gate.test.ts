import { describe, expect, it } from "vitest";
import type { BakedGameData, DuckDbBakeResult } from "../../src/bake/duckdb.js";
import { GameBundleSchema } from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT, bakeFixture } from "./helpers.js";

async function okGame(dir: string): Promise<BakedGameData> {
  const r = await bakeFixture(dir);
  expect(r.pendingGames).toEqual([]);
  expect(r.quarantinedGames).toEqual([]);
  expect(r.statuses.map((s) => s.status)).toEqual(["ok"]);
  expect(r.games).toHaveLength(1);
  const g = r.games[0];
  if (!g) throw new Error(`${dir}: no game`);
  GameBundleSchema.parse(g);
  return g;
}

describe("positive fixtures", { timeout: BAKE_TIMEOUT }, () => {
  it.each([
    ["fixtures/flagship-collapse", "0022600110"],
    ["fixtures/boundary-peak7", "0022600335"],
    ["fixtures/control-game", "0022600181"],
    ["fixtures/synthetic-base", "0022600203"],
  ])("%s bakes ok as %s and passes GameBundleSchema", async (dir, gameId) => {
    const g = await okGame(dir);
    expect(g.gameId).toBe(gameId);
    expect(GameBundleSchema.parse(g).gameId).toBe(gameId);
  });

  describe("flagship-collapse (0022600110)", () => {
    const dir = "fixtures/flagship-collapse";

    it("collapseWindow", async () => {
      const g = await okGame(dir);
      expect(g.collapseWindow).toEqual({
        metricVersion: "v1-T8",
        loserTeamId: 1610612740,
        q4OpenMargin: 19,
        peakQ4Lead: 19,
        peakGameLead: 23,
        collapseDetected: true,
        peakActionNumber: 528,
        window: { startActionNumber: 530, endActionNumber: 807 },
        periods: [
          { period: 4, startActionNumber: 530, endActionNumber: 707 },
          { period: 5, startActionNumber: 708, endActionNumber: 807 },
        ],
      });
    });

    it("team-5 stints only, all verified, zero quarantined possessions", async () => {
      const g = await okGame(dir);
      expect(g.stints.length).toBeGreaterThan(0);
      const teams = new Set([g.home.teamId, g.away.teamId]);
      for (const s of g.stints) {
        expect(teams.has(s.teamId)).toBe(true);
        expect(s.playerIds).toHaveLength(5);
        expect(new Set(s.playerIds).size).toBe(5);
        expect(s.playerIds).toEqual([...s.playerIds].sort((a, b) => a - b));
        expect(s.lineupKey).toBe(s.playerIds.join("-"));
        expect(s.lineupKey.split("-")).toHaveLength(5); // never a 10-man combined key
        expect(s).toMatchObject({ verified: true, quarantineReason: null, quarantinedPossCount: 0 });
      }
      expect(g.quarantinedPossCount).toBe(0);
    });

    it("expected dossier findings with verified action numbers and consistent metrics", async () => {
      const g = await okGame(dir);
      const ids = g.dossier.findings.map((f) => f.findingId);
      expect(g.dossier.findings).toHaveLength(4);
      expect(new Set(ids)).toEqual(
        new Set(["rim_share_drop", "three_point_cold_spell", "assist_rate_drop", "lineup_stint_swing"]),
      );
      expect(g.dossier.teamId).toBe(g.collapseWindow.loserTeamId);
      const playActions = new Set(g.plays.map((p) => p.actionNumber));
      for (const f of g.dossier.findings) {
        expect(f.teamId).toBe(1610612740);
        expect(f.eligibleActionNumbers.length).toBeGreaterThan(0);
        for (const an of f.eligibleActionNumbers) expect(playActions.has(an)).toBe(true);
        if (f.findingId === "lineup_stint_swing") {
          expect(f.metric).toEqual({ kind: "stint_swing", plusMinus: -6, offPoss: 7, defPoss: 8 });
          continue;
        }
        expect(f.metric.kind).toBe("rate");
        if (f.metric.kind !== "rate") continue;
        for (const r of [f.metric.window, f.metric.baseline]) {
          expect(r.denominator).toBeGreaterThan(0);
          expect(r.numerator).toBeLessThanOrEqual(r.denominator);
          expect(r.value).toBeCloseTo(r.numerator / r.denominator, 12);
        }
        expect(f.metric.delta).toBeCloseTo((f.metric.window.value ?? 0) - (f.metric.baseline.value ?? 0), 12);
        expect(f.metric.delta).toBeLessThan(0); // all three rate findings are drops
      }
    });

    it("bake diagnostics: 3 excluded heaves, no score drift, every assist resolved", async () => {
      const g = await okGame(dir);
      expect(g.excludedHeaveCount).toBe(3);
      expect(g.upstreamScoreDriftCount).toBe(0);
      expect(g.unresolvedAssistPlayerCount).toBe(0);
    });

    it("clutch splits have Q4 and OT segments for both teams", async () => {
      const g = await okGame(dir);
      const keys = new Set(g.clutchSplits.map((c) => `${c.teamId}:${c.segment}`));
      for (const t of [g.home.teamId, g.away.teamId]) {
        expect(keys.has(`${t}:Q4`)).toBe(true);
        expect(keys.has(`${t}:OT`)).toBe(true);
      }
    });
  });

  it("boundary-peak7 (0022600335): peak +7 is not a collapse", async () => {
    const g = await okGame("fixtures/boundary-peak7");
    expect(g.collapseWindow).toMatchObject({
      collapseDetected: false,
      peakQ4Lead: 7,
      peakActionNumber: null,
      window: null,
      periods: [],
    });
    expect(g.dossier.findings).toEqual([]);
  });

  it("control-game (0022600181): no collapse, no findings", async () => {
    const g = await okGame("fixtures/control-game");
    expect(g.collapseWindow).toMatchObject({ collapseDetected: false, peakQ4Lead: 3 });
    expect(g.dossier.findings).toEqual([]);
  });

  it("synthetic-base (0022600203): no collapse, no findings, no drift", async () => {
    const g = await okGame("fixtures/synthetic-base");
    expect(g.collapseWindow).toMatchObject({ collapseDetected: false, peakQ4Lead: -2 });
    expect(g.dossier.findings).toEqual([]);
    expect(g.upstreamScoreDriftCount).toBe(0);
  });
});

describe("synthetic anomalies (fail-open, disclosed)", { timeout: BAKE_TIMEOUT }, () => {
  it("duplicate-player-stint: at least one stint quarantined with suppressed on/off", async () => {
    const g = await okGame("fixtures/synthetic-anomalies/duplicate-player-stint");
    const bad = g.stints.filter((s) => !s.verified);
    expect(bad.length).toBeGreaterThanOrEqual(1);
    for (const s of bad) {
      expect(s.quarantineReason).not.toBeNull();
      expect(s.onOffNet).toBeNull();
      expect(s.quarantinedPossCount).toBeGreaterThan(0);
    }
    expect(g.quarantinedPossCount).toBeGreaterThan(0);
  });

  it("steal-lineup-conflict: action 14 flagged, stint NOT split, parent lineup stays canonical", async () => {
    const g = await okGame("fixtures/synthetic-anomalies/steal-lineup-conflict");
    const base = await okGame("fixtures/synthetic-base");
    const a14 = g.plays.find((p) => p.actionNumber === 14);
    expect(a14?.lineupConflict).toBe(true);
    expect(a14?.stealPersonId).not.toBeNull();
    expect(base.plays.find((p) => p.actionNumber === 14)?.lineupConflict).toBe(false);
    expect(g.stints).toHaveLength(base.stints.length);
    expect(g.stints).toEqual(base.stints);
    expect(g.plays.filter((p) => p.lineupConflict).map((p) => p.actionNumber)).toEqual([14]);
  });

  it("upstream-score-drift: drift disclosed, event-semantic score unaffected and monotonic", async () => {
    const g = await okGame("fixtures/synthetic-anomalies/upstream-score-drift");
    expect(g.upstreamScoreDriftCount).toBe(1);
    expect([g.finalScoreHome, g.finalScoreAway]).toEqual([114, 124]);
    let prev = { h: 0, a: 0 };
    for (const p of g.plays) {
      expect(p.preScoreHome).toBe(prev.h);
      expect(p.preScoreAway).toBe(prev.a);
      expect(p.postScoreHome).toBeGreaterThanOrEqual(p.preScoreHome);
      expect(p.postScoreAway).toBeGreaterThanOrEqual(p.preScoreAway);
      prev = { h: p.postScoreHome, a: p.postScoreAway };
    }
    expect(prev).toEqual({ h: 114, a: 124 });
  });

  it("blocked-heave: BLOCK folds onto a non-FG Heave parent that is excluded from shots", async () => {
    const g = await okGame("fixtures/synthetic-anomalies/blocked-heave");
    const base = await okGame("fixtures/synthetic-base");
    const a27 = g.plays.find((p) => p.actionNumber === 27);
    expect(a27).toMatchObject({ actionType: "Heave", isFieldGoal: false });
    expect(a27?.blockPersonId).not.toBeNull();
    expect(a27?.secondaryDescription).toContain("BLOCK");
    expect(g.shots.some((s) => s.actionNumber === 27)).toBe(false);
    expect(base.shots.some((s) => s.actionNumber === 27)).toBe(true);
    expect(g.excludedHeaveCount).toBe(base.excludedHeaveCount + 1);
  });
});

describe("negative fixtures fail closed", { timeout: BAKE_TIMEOUT }, () => {
  const expectQuarantined = (r: DuckDbBakeResult, code: string) => {
    expect(r.games).toEqual([]);
    expect(r.pendingGames).toEqual([]);
    expect(r.quarantinedGames).toHaveLength(1);
    expect(r.quarantinedGames[0]).toMatchObject({ gameId: "0022600203", code });
  };

  it.each([
    ["shifted-row", "PAIRING_MISMATCH"],
    ["dropped-row", "PAIRING_ROW_COUNT_MISMATCH"],
    ["same-key-primary-swap", "LINEUP_SWAP_AMBIGUITY"],
    ["null-key", "PAIRING_NULL_KEY"],
    ["orphan-blank-action", "FOLD_ORPHAN_BLANK"],
    ["possessions-score-diff", "POSSESSION_SCORE_MISMATCH"],
  ])("%s -> quarantined %s", async (name, code) => {
    expectQuarantined(await bakeFixture(`fixtures/negative/${name}`), code);
  });

  it("missing-game -> pending, not quarantined", async () => {
    const r = await bakeFixture("fixtures/negative/missing-game");
    expect(r.pendingGames).toContain("0022600203");
    expect(r.quarantinedGames).toEqual([]);
    expect(r.games).toEqual([]);
  });
});
