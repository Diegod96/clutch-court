import { afterAll, describe, expect, it } from "vitest";
import type { BakedGameData } from "../../src/bake/duckdb.js";
import { buildCollapseDossier, type DossierInput, type StintSwingCandidate } from "../../src/bake/dossier.js";
import { type BakedShot, type ClutchSplit, type FoldedPlay, GameBundleSchema, type Stint } from "../../src/shared/schemas.js";
import { AWAY, BAKE_TIMEOUT, bakeSynthetic, cleanupTempDirs, GameBuilder, HOME } from "./helpers.js";

afterAll(cleanupTempDirs);

async function bakeOne(b: GameBuilder): Promise<BakedGameData> {
  const r = await bakeSynthetic(b);
  expect(r.quarantinedGames).toEqual([]);
  expect(r.pendingGames).toEqual([]);
  expect(r.games).toHaveLength(1);
  const g = r.games[0];
  if (!g) throw new Error("no game");
  GameBundleSchema.parse(g);
  return g;
}

/** Empty Q1–Q3 (period markers only), leaving the Q4 opening margin at 0. */
const quietQ1toQ3 = (b: GameBuilder) => {
  for (const p of [1, 2, 3]) {
    b.startPeriod(p);
    b.endPeriod();
  }
};

describe("Collapse Window edge cases (Plan Gate 1)", { timeout: BAKE_TIMEOUT }, () => {
  it("1. inherited end-Q3 lead >= 8 never re-attained by a Q4 score: detected, peakActionNumber null, window starts at first Q4 event", async () => {
    const b = new GameBuilder();
    b.startPeriod(1);
    b.run("h", 5); // home 10-0
    b.endPeriod();
    b.startPeriod(2);
    b.endPeriod();
    b.startPeriod(3);
    b.endPeriod();
    const q4Start = b.startPeriod(4);
    b.run("v", 6); // away 12-10
    const last = b.endPeriod();

    const g = await bakeOne(b);
    expect(g.collapseWindow).toEqual({
      metricVersion: "v1-T8",
      loserTeamId: HOME,
      q4OpenMargin: 10,
      peakQ4Lead: 10,
      peakGameLead: 10,
      collapseDetected: true,
      peakActionNumber: null,
      window: { startActionNumber: q4Start, endActionNumber: last },
      periods: [{ period: 4, startActionNumber: q4Start, endActionNumber: last }],
    });
  });

  it("2. repeated Q4 peak anchors on the LAST peak-creating basket; window starts strictly after it", async () => {
    const b = new GameBuilder();
    b.startPeriod(1);
    b.run("h", 2); // +4
    b.endPeriod();
    b.startPeriod(2);
    b.endPeriod();
    b.startPeriod(3);
    b.endPeriod();
    b.startPeriod(4);
    b.shot("h", 2, true); // +6
    b.shot("h", 2, true); // +8
    const basketA = b.shot("h", 2, true); // +10
    b.shot("v", 2, true); // +8
    const basketB = b.shot("h", 2, true); // +10 again
    const afterB = b.shot("v", 2, true);
    b.run("v", 6); // away pulls ahead
    const last = b.endPeriod();

    const g = await bakeOne(b);
    const cw = g.collapseWindow;
    expect(cw.loserTeamId).toBe(HOME);
    expect(cw.peakQ4Lead).toBe(10);
    expect(cw.collapseDetected).toBe(true);
    expect(cw.peakActionNumber).toBe(basketB);
    expect(cw.peakActionNumber).not.toBe(basketA);
    expect(cw.window).toEqual({ startActionNumber: afterB, endActionNumber: last });
    expect(afterB).toBeGreaterThan(basketB);
  });

  it.each([
    { peak: 8, detected: true },
    { peak: 7, detected: false },
  ])("3. exact boundary: peakQ4Lead = $peak -> collapseDetected $detected", async ({ peak, detected }) => {
    const b = new GameBuilder();
    quietQ1toQ3(b);
    b.startPeriod(4);
    b.run("h", 3); // +6
    const peakShot = peak === 8 ? b.shot("h", 2, true) : (b.ft("h", true), b.lastActionNumber); // +8 or +7
    b.run("v", 5); // away wins
    b.endPeriod();

    const g = await bakeOne(b);
    expect(g.finalScoreHome).toBeLessThan(g.finalScoreAway);
    expect(g.collapseWindow.peakQ4Lead).toBe(peak);
    expect(g.collapseWindow.collapseDetected).toBe(detected);
    expect(g.collapseWindow.peakActionNumber).toBe(detected ? peakShot : null);
    if (!detected) {
      expect(g.collapseWindow.window).toBeNull();
      expect(g.collapseWindow.periods).toEqual([]);
      expect(g.dossier.findings).toEqual([]);
    }
  });

  it("4. led by +10 in Q4, lost the lead, rallied and won: no collapse (the loser never led by 8)", async () => {
    const b = new GameBuilder();
    quietQ1toQ3(b);
    b.startPeriod(4);
    b.run("h", 5); // home +10
    b.run("v", 6); // away +2 (12-10)
    b.shot("h", 3, true); // home wins 13-12
    b.endPeriod();

    const g = await bakeOne(b);
    expect([g.finalScoreHome, g.finalScoreAway]).toEqual([13, 12]);
    expect(g.collapseWindow.loserTeamId).toBe(AWAY);
    expect(g.collapseWindow.peakQ4Lead).toBe(2);
    expect(g.collapseWindow.collapseDetected).toBe(false);
    expect(g.collapseWindow.window).toBeNull();
  });

  it("5. comeback ending in OT: Q4 and OT spans split; clutch splits use the PRE-action margin <= 5 and final 5:00", async () => {
    const b = new GameBuilder();
    quietQ1toQ3(b);
    b.startPeriod(4);
    b.at(700).run("h", 5); // home +10 (10-0), well before the final 5:00
    const peak = b.lastActionNumber;
    b.at(330).shot("v", 2, true); // +8, clock > 300: never clutch
    b.shot("v", 2, true); // +6 at 325
    // Pre-action margin 6 -> NOT clutch, even though the post-action margin (4) would be.
    b.at(300).shot("v", 2, true); // 10-6
    // Pre-action margin 4 -> clutch, even though the post-action margin (7) would not be.
    b.shot("h", 3, true); // 13-6 at 295
    b.shot("v", 2, true); // pre 7 -> not clutch (13-8)
    b.shot("v", 2, true); // pre 5 -> clutch (13-10)
    b.shot("v", 3, true); // pre 3 -> clutch (13-13)
    const q4End = b.endPeriod();
    const otStart = b.startPeriod(5);
    b.shot("v", 2, true); // pre 0 -> clutch
    b.shot("h", 2, false); // pre 2 -> clutch
    b.shot("v", 2, true); // pre 2 -> clutch (13-17)
    const last = b.endPeriod();

    const g = await bakeOne(b);
    expect([g.finalScoreHome, g.finalScoreAway]).toEqual([13, 17]);
    const cw = g.collapseWindow;
    expect(cw.collapseDetected).toBe(true);
    expect(cw.loserTeamId).toBe(HOME);
    expect(cw.peakQ4Lead).toBe(10);
    expect(cw.peakActionNumber).toBe(peak);
    expect(cw.window).toEqual({ startActionNumber: peak + 1, endActionNumber: last });
    expect(cw.periods).toEqual([
      { period: 4, startActionNumber: peak + 1, endActionNumber: q4End },
      { period: 5, startActionNumber: otStart, endActionNumber: last },
    ]);

    const split = (teamId: number, segment: ClutchSplit["segment"]) => {
      const s = g.clutchSplits.find((c) => c.teamId === teamId && c.segment === segment);
      if (!s) throw new Error(`missing clutch split ${teamId}/${segment}`);
      const { teamId: _t, segment: _s, ...stats } = s;
      return stats;
    };
    expect(g.clutchSplits).toHaveLength(4);
    expect(split(HOME, "Q4")).toEqual({ fga: 1, fgm: 1, fg3a: 1, fg3m: 1, tov: 0, pts: 3 });
    expect(split(AWAY, "Q4")).toEqual({ fga: 2, fgm: 2, fg3a: 1, fg3m: 1, tov: 0, pts: 5 });
    expect(split(HOME, "OT")).toEqual({ fga: 1, fgm: 0, fg3a: 0, fg3m: 0, tov: 0, pts: 0 });
    expect(split(AWAY, "OT")).toEqual({ fga: 2, fgm: 2, fg3a: 0, fg3m: 0, tov: 0, pts: 4 });
  });

  it("6. OT-only lead >= 8 (never led by 8 in Q4): no collapse", async () => {
    const b = new GameBuilder();
    quietQ1toQ3(b);
    b.startPeriod(4);
    b.shot("h", 2, true); // +2
    b.shot("v", 2, true); // tied
    b.endPeriod();
    b.startPeriod(5);
    b.run("h", 4); // home +8 in OT
    b.run("v", 5); // away wins
    b.endPeriod();

    const g = await bakeOne(b);
    expect(g.finalScoreHome).toBeLessThan(g.finalScoreAway);
    expect(g.collapseWindow.loserTeamId).toBe(HOME);
    expect(g.collapseWindow.peakQ4Lead).toBe(2);
    expect(g.collapseWindow.peakGameLead).toBe(8);
    expect(g.collapseWindow.collapseDetected).toBe(false);
    expect(g.collapseWindow.periods).toEqual([]);
  });
});

describe("Gate 1 basketball math (synthetic, real SQL)", { timeout: BAKE_TIMEOUT }, () => {
  it("event-semantic FT scoring: MISS = 0, made FT = +1 with is_made_shot false, reconciled with possessions", async () => {
    const b = new GameBuilder();
    b.startPeriod(1);
    const ftMade = b.ft("h", true);
    const ftMiss = b.ft("h", false);
    b.ft("v", true);
    b.shot("v", 2, true);
    b.endPeriod();

    const g = await bakeOne(b); // status ok => event score matched the possessions totals
    expect([g.finalScoreHome, g.finalScoreAway]).toEqual([1, 3]);
    const made = g.plays.find((p) => p.actionNumber === ftMade);
    const miss = g.plays.find((p) => p.actionNumber === ftMiss);
    expect(made).toMatchObject({ isFreeThrow: true, isMadeShot: false, ftMade: true, preScoreHome: 0, postScoreHome: 1 });
    expect(miss).toMatchObject({ isFreeThrow: true, isMadeShot: false, ftMade: false, preScoreHome: 1, postScoreHome: 1 });
    expect(g.shots.some((s) => s.actionNumber === ftMade || s.actionNumber === ftMiss)).toBe(false);
  });

  it("a possession spanning a mid-possession substitution is attributed ONCE, to the lineup on the floor at end_order_index", async () => {
    const b = new GameBuilder();
    const lineupA = [...b.home];
    const lineupB = [101, 102, 103, 104, 106];
    b.startPeriod(1);
    b.shot("h", 2, false); // home possession 1 (lineup A), 0 pts
    b.shot("v", 2, true); // away possession 1, 2 pts (home def on A)
    b.ft("h", false); // home possession 2 starts on lineup A ...
    b.sub("h", lineupB);
    b.ft("h", true); // ... and ends on lineup B, 1 pt
    b.endPeriod();

    const g = await bakeOne(b);
    const homeStints = g.stints.filter((s) => s.teamId === HOME);
    const stintA = homeStints.find((s) => s.lineupKey === lineupA.join("-"));
    const stintB = homeStints.find((s) => s.lineupKey === lineupB.join("-"));
    expect(stintA).toMatchObject({ stintOffPoss: 1, stintDefPoss: 1, stintPlusMinus: -2 });
    expect(stintB).toMatchObject({ stintOffPoss: 1, stintDefPoss: 0, stintPlusMinus: 1 });
    const total = homeStints.reduce((n, s) => n + s.stintOffPoss, 0);
    expect(total).toBe(2);
  });

  describe("per-100 on/off", () => {
    const A = [101, 102, 103, 104, 105];
    const B = [101, 102, 103, 104, 106];
    const C = [101, 102, 103, 104, 107];
    const C_DUP = [101, 101, 103, 104, 107];

    /** Q1: A (+20 on 10 off / 0 on 9 def), B (0 on 10 off / 22 on 11 def), then C for `cRuns` home makes. */
    const onOffGame = (c: number[], cRuns: number) => {
      const b = new GameBuilder();
      b.home = [...A];
      b.startPeriod(1);
      b.run("h", 10);
      b.sub("h", B);
      b.run("v", 11);
      b.sub("h", c);
      b.run("h", cRuns);
      b.shot("v", 2, false);
      b.endPeriod();
      return b;
    };
    const unit = (stints: readonly Stint[], lineup: number[]) => {
      const s = stints.find((x) => x.teamId === HOME && x.lineupKey === [...lineup].sort((p, q) => p - q).join("-"));
      if (!s) throw new Error(`no stint ${lineup.join("-")}`);
      return s;
    };

    it("exact onOffNet for units with >= 8 on/off possessions on both ends; null for a < 8 unit", async () => {
      const g = await bakeOne(onOffGame(C, 2));
      // A: 20 pts on 10 off / 0 on 9 def; off-court = B + C (verified): 4 pts on 12 off / 22 on 13 def.
      const a = unit(g.stints, A);
      const bb = unit(g.stints, B);
      const c = unit(g.stints, C);
      expect(a).toMatchObject({ onOffPoss: 10, onDefPoss: 9, offOffPoss: 12, offDefPoss: 13 });
      expect(a.onOffNet).toBeCloseTo((100 * 20) / 10 - 0 - ((100 * 4) / 12 - (100 * 22) / 13), 9);
      expect(bb).toMatchObject({ onOffPoss: 10, onDefPoss: 11, offOffPoss: 12, offDefPoss: 11 });
      expect(bb.onOffNet).toBeCloseTo(0 - (100 * 22) / 11 - ((100 * 24) / 12 - 0), 9);
      expect(bb.onOffNet).toBeCloseTo(-400, 9);
      expect(c).toMatchObject({ onOffPoss: 2, verified: true, onOffNet: null });
      // Away ran one unit all game: no off-court sample.
      expect(g.stints.filter((s) => s.teamId === AWAY).every((s) => s.onOffNet === null)).toBe(true);
    });

    it("team with <= 15% quarantined possessions keeps verified on/off (unverified unit excluded from off-court)", async () => {
      const g = await bakeOne(onOffGame(C_DUP, 2));
      const dup = g.stints.find((s) => s.teamId === HOME && !s.verified);
      expect(dup).toMatchObject({ verified: false, onOffNet: null });
      expect(dup?.quarantineReason).not.toBeNull();
      const a = unit(g.stints, A);
      expect(a.offOffPoss).toBe(10); // B only
      expect(a.onOffNet).toBeCloseTo(200 - (0 - 200), 9);
    });

    it("team with > 15% quarantined possessions: ALL onOffNet suppressed for that team-game, verified stints included", async () => {
      const g = await bakeOne(onOffGame(C_DUP, 6));
      const home = g.stints.filter((s) => s.teamId === HOME);
      const quarantined = home.reduce((n, s) => n + s.quarantinedPossCount, 0);
      const total = home.reduce((n, s) => n + s.stintOffPoss + s.stintDefPoss, 0);
      expect(quarantined / total).toBeGreaterThan(0.15);
      expect(g.quarantinedPossCount).toBe(quarantined);
      const verified = home.filter((s) => s.verified);
      expect(verified.length).toBeGreaterThanOrEqual(2);
      // A and B still clear every >= 8 denominator, so only the 15% rule can null them.
      for (const s of verified) {
        expect(Math.min(s.onOffPoss, s.onDefPoss, s.offOffPoss, s.offDefPoss)).toBeGreaterThanOrEqual(8);
      }
      expect(home.every((s) => s.onOffNet === null)).toBe(true);
    });
  });
});

// ---------- Dossier Finding Catalog (buildCollapseDossier) ----------

const play = (actionNumber: number, over: Partial<FoldedPlay> = {}): FoldedPlay => ({
  actionNumber,
  orderIndex: actionNumber - 1,
  period: 4,
  clock: "PT05M00.00S",
  secondsRemaining: 300,
  teamId: HOME,
  location: "h",
  personId: 101,
  playerName: "P101",
  description: "",
  actionType: "Missed Shot",
  subType: "",
  isFieldGoal: false,
  isMadeShot: false,
  isFreeThrow: false,
  ftMade: false,
  isTurnover: false,
  isSubstitution: false,
  preScoreHome: 0,
  preScoreAway: 0,
  postScoreHome: 0,
  postScoreAway: 0,
  stealPersonId: null,
  blockPersonId: null,
  secondaryDescription: null,
  lineupConflict: false,
  ...over,
});

const shotOf = (p: FoldedPlay, zone: BakedShot["zone"]): BakedShot => ({
  actionNumber: p.actionNumber,
  orderIndex: p.orderIndex,
  period: p.period,
  secondsRemaining: p.secondsRemaining,
  teamId: p.teamId ?? HOME,
  personId: 101,
  playerName: "P101",
  xLegacy: 150,
  yLegacy: 100,
  shotDistance: 18,
  shotValue: zone === "corner_3" || zone === "above_break_3" ? 3 : 2,
  isMade: p.isMadeShot,
  zone,
  isHeave: false,
  isAssisted: false,
  assistPersonId: null,
  assistStatus: "none",
});

const NEUTRAL_METRICS = {
  q1q3RimFga: 8, q1q3MidrangeFga: 4, q1q3EligibleHcFga: 20, q1q3ThreeFga: 8, q1q3ThreeFgm: 3,
  q1q3TotalFgm: 15, q1q3AssistedFgm: 10, q1q3Tov: 4, q1q3LiveBallTov: 2, q1q3DeadBallTov: 2, q1q3OffPoss: 40,
  collapseRimFga: 4, collapseMidrangeFga: 2, collapseEligibleHcFga: 10, collapseThreeFga: 2, collapseThreeFgm: 0,
  collapseTotalFgm: 4, collapseAssistedFgm: 3, collapseTov: 1, collapseLiveBallTov: 1, collapseDeadBallTov: 0, collapseOffPoss: 12,
};

const swing = (over: Partial<StintSwingCandidate> & Pick<StintSwingCandidate, "collapseStintPlusMinus" | "collapseStintOffPoss">): StintSwingCandidate => ({
  teamId: HOME,
  stintNo: 1,
  period: 4,
  lineupKey: "101-102-103-104-105",
  playerIds: [101, 102, 103, 104, 105],
  startOrderIndex: 10,
  endOrderIndex: 19,
  startActionNumber: 11,
  endActionNumber: 20,
  collapseSpanStartOrderIndex: 10,
  collapseSpanEndOrderIndex: 19,
  collapseStintDefPoss: 6,
  swingRank: 1,
  ...over,
});

/** 30 Q4 plays (orderIndex 0..29); collapse window = orderIndex 5..29. */
function dossierInput(over: Partial<DossierInput> = {}): DossierInput {
  const plays = Array.from({ length: 30 }, (_, i) => play(i + 1, { actionType: "Rebound" }));
  return {
    gameId: "0029900001",
    collapseWindow: {
      metricVersion: "v1-T8",
      loserTeamId: HOME,
      q4OpenMargin: 4,
      peakQ4Lead: 12,
      peakGameLead: 12,
      collapseDetected: true,
      peakActionNumber: 5,
      window: { startActionNumber: 6, endActionNumber: 30 },
      periods: [{ period: 4, startActionNumber: 6, endActionNumber: 30 }],
    },
    collapseStartOrderIndex: 5,
    collapseEndOrderIndex: 29,
    metrics: { ...NEUTRAL_METRICS },
    plays,
    shots: [],
    stintSwingCandidates: [],
    ...over,
  };
}

/** Replaces plays by action number. */
const withPlays = (base: readonly FoldedPlay[], ...changed: FoldedPlay[]) =>
  base.map((p) => changed.find((c) => c.actionNumber === p.actionNumber) ?? p);

describe("Dossier Finding Catalog (buildCollapseDossier)", () => {
  it("neutral metrics yield no findings", () => {
    expect(buildCollapseDossier(dossierInput()).findings).toEqual([]);
  });

  it("midrange_surge + turnover_spike + lineup_stint_swing, ordered by severity, eligible actions in the window only", () => {
    const base = dossierInput();
    const mid1 = play(8, { isFieldGoal: true, actionType: "Missed Shot" });
    const mid2 = play(12, { isFieldGoal: true, isMadeShot: true, actionType: "Made Shot" });
    const midBefore = play(3, { isFieldGoal: true, actionType: "Missed Shot" }); // before the window
    const tov1 = play(15, { isTurnover: true, actionType: "Turnover" });
    const tov2 = play(22, { isTurnover: true, actionType: "Turnover" });
    const oppTov = play(23, { isTurnover: true, actionType: "Turnover", teamId: AWAY, location: "v" });
    const plays = withPlays(base.plays, mid1, mid2, midBefore, tov1, tov2, oppTov);
    const dossier = buildCollapseDossier({
      ...base,
      plays,
      shots: [shotOf(midBefore, "midrange"), shotOf(mid1, "midrange"), shotOf(mid2, "midrange")],
      metrics: { ...NEUTRAL_METRICS, collapseMidrangeFga: 5, q1q3MidrangeFga: 2, collapseTov: 4, q1q3Tov: 2 },
      stintSwingCandidates: [swing({ collapseStintPlusMinus: -9, collapseStintOffPoss: 6 })],
    });

    expect(dossier.findings.map((f) => f.findingId)).toEqual(["midrange_surge", "turnover_spike", "lineup_stint_swing"]);
    const [mid, tov, sw] = dossier.findings;
    expect(mid?.metric).toEqual({
      kind: "rate",
      window: { numerator: 5, denominator: 10, value: 0.5 },
      baseline: { numerator: 2, denominator: 20, value: 0.1 },
      delta: expect.closeTo(0.4, 12),
    });
    expect(mid?.eligibleActionNumbers).toEqual([8, 12]);
    expect(mid?.window).toEqual({ startActionNumber: 6, endActionNumber: 30, label: "Q4 Peak +12 → Final" });
    expect(tov?.metric).toMatchObject({ kind: "rate", window: { numerator: 4, denominator: 12 }, baseline: { numerator: 2, denominator: 40 } });
    expect(tov?.eligibleActionNumbers).toEqual([15, 22]);
    expect(sw?.metric).toEqual({ kind: "stint_swing", plusMinus: -9, offPoss: 6, defPoss: 6 });
    expect(sw?.eligibleActionNumbers).toEqual([15]); // tov1 is the only loser miss/TOV in orderIndex 10..19
  });

  it("drops a finding whose eligibleActionNumbers would be empty", () => {
    const dossier = buildCollapseDossier(
      dossierInput({ metrics: { ...NEUTRAL_METRICS, collapseMidrangeFga: 5, q1q3MidrangeFga: 2, collapseTov: 4, q1q3Tov: 2 } }),
    );
    expect(dossier.findings).toEqual([]); // thresholds pass, but no midrange shots / turnovers in the window
    const swingOnly = buildCollapseDossier(dossierInput({ stintSwingCandidates: [swing({ collapseStintPlusMinus: -9, collapseStintOffPoss: 6 })] }));
    expect(swingOnly.findings).toEqual([]); // no missed FG / TOV inside the stint's collapse span
  });

  it("inclusive rate boundaries are immune to floating-point subtraction error (30% -> 20% and 20% -> 30%)", () => {
    const base = dossierInput();
    const mid = play(10, { isFieldGoal: true, actionType: "Missed Shot" });
    const plays = withPlays(base.plays, mid);
    const d = buildCollapseDossier({
      ...base,
      plays,
      shots: [shotOf(mid, "midrange")],
      // Rim: 2/10 (20%) vs 6/20 (30%) -> exact -10 pp; Midrange: 3/10 (30%) vs 4/20 (20%) -> exact +10 pp.
      metrics: {
        ...NEUTRAL_METRICS,
        collapseRimFga: 2,
        collapseMidrangeFga: 3,
        collapseEligibleHcFga: 10,
        q1q3RimFga: 6,
        q1q3MidrangeFga: 4,
        q1q3EligibleHcFga: 20,
      },
    });
    expect(new Set(d.findings.map((f) => f.findingId))).toEqual(new Set(["rim_share_drop", "midrange_surge"]));
  });

  describe("lineup_stint_swing", () => {
    /** One loser missed FG per candidate span so the chosen stint is identifiable. */
    const spans = [
      { lo: 5, hi: 9, miss: 7 },
      { lo: 10, hi: 14, miss: 12 },
      { lo: 15, hi: 19, miss: 17 },
      { lo: 20, hi: 24, miss: 22 },
    ];
    const input = (cands: StintSwingCandidate[]) => {
      const base = dossierInput();
      const misses = spans.map((s) => play(s.miss + 1, { isFieldGoal: true, actionType: "Missed Shot" }));
      return { ...base, plays: withPlays(base.plays, ...misses), stintSwingCandidates: cands };
    };
    const cand = (i: number, pm: number, off: number, start: number) => {
      const s = spans[i];
      if (!s) throw new Error("span");
      return swing({
        collapseStintPlusMinus: pm,
        collapseStintOffPoss: off,
        collapseStintDefPoss: i,
        startOrderIndex: start,
        collapseSpanStartOrderIndex: s.lo,
        collapseSpanEndOrderIndex: s.hi,
      });
    };
    const chosen = (cands: StintSwingCandidate[]) => buildCollapseDossier(input(cands)).findings.find((f) => f.findingId === "lineup_stint_swing");

    it("tie-break: lowest plusMinus -> highest offPoss -> earliest startOrderIndex", () => {
      // Lowest plusMinus wins over more possessions.
      expect(chosen([cand(0, -7, 9, 5), cand(1, -10, 5, 10)])?.metric).toMatchObject({ plusMinus: -10, offPoss: 5, defPoss: 1 });
      // Equal plusMinus: highest offPoss.
      expect(chosen([cand(0, -8, 6, 5), cand(1, -8, 7, 10)])?.metric).toMatchObject({ offPoss: 7, defPoss: 1 });
      // Equal plusMinus and offPoss: earliest startOrderIndex, regardless of input order.
      const f = chosen([cand(3, -8, 7, 20), cand(2, -8, 7, 15), cand(1, -8, 7, 16)]);
      expect(f?.metric).toEqual({ kind: "stint_swing", plusMinus: -8, offPoss: 7, defPoss: 2 });
      expect(f?.eligibleActionNumbers).toEqual([18]);
    });

    it("signed stint_swing metric, min denominator offPoss >= 5 and plusMinus <= -6", () => {
      expect(chosen([cand(0, -6, 5, 5)])?.metric).toEqual({ kind: "stint_swing", plusMinus: -6, offPoss: 5, defPoss: 0 });
      expect(chosen([cand(0, -12, 4, 5)])).toBeUndefined(); // below the offPoss >= 5 denominator
      expect(chosen([cand(0, -5, 20, 5)])).toBeUndefined(); // swing too small
      // Small-sample stint (<5 offPoss) must not mask a qualifying stint (>=5 offPoss).
      expect(chosen([cand(0, -12, 4, 5), cand(1, -7, 6, 10)])?.metric).toEqual({
        kind: "stint_swing",
        plusMinus: -7,
        offPoss: 6,
        defPoss: 1,
      });
    });
  });

  it("no collapse -> empty dossier for the loser team", () => {
    const base = dossierInput();
    const d = buildCollapseDossier({
      ...base,
      collapseWindow: { ...base.collapseWindow, collapseDetected: false, peakActionNumber: null, window: null, periods: [] },
      collapseStartOrderIndex: null,
      collapseEndOrderIndex: null,
    });
    expect(d).toEqual({ gameId: "0029900001", teamId: HOME, metricVersion: "v1-T8", findings: [] });
  });
});
