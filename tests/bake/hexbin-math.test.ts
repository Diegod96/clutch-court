import { describe, expect, it } from "vitest";
import {
  axialToCourt,
  BASELINE_VERSION,
  binShots,
  courtToAxial,
  EB_PRIOR_STRENGTH,
  evaluateHexBin,
  FALLBACK_LEAGUE_ZONE_FG,
  HALF_COURT_ZONES,
  HEX_RADIUS,
  hexagonPath,
  hexBinKey,
  type HexBinRecord,
  type HexbinShotInput,
  hexDrawRadius,
  mergeHexBins,
  mergeZoneSplits,
} from "../../src/shared/hexbin.js";
import {
  BaselineVersionSchema,
  HalfCourtZoneSchema,
  HexBinRecordSchema,
  parseShotExplorerSearch,
  type SeasonBaselines,
  SeasonBaselinesSchema,
  SeasonShotSplitDataSchema,
  type SeasonSplitsRecord,
  type ShotZone,
  type TeamShotProfile,
  TeamShotProfileSchema,
} from "../../src/shared/schemas.js";

const PRIORS = FALLBACK_LEAGUE_ZONE_FG;
const shot = (
  xLegacy: number | null,
  yLegacy: number | null,
  zone: ShotZone,
  shotValue: 2 | 3,
  isMade: boolean,
): HexbinShotInput => ({ xLegacy, yLegacy, zone, shotValue, isMade });

/** Deterministic LCG so fixtures never depend on Math.random. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("canonical constants", () => {
  it("pins the v2 baseline geometry and prior strength", () => {
    expect(BASELINE_VERSION).toBe("v2-hex15-eb15");
    expect(BaselineVersionSchema.parse(BASELINE_VERSION)).toBe(BASELINE_VERSION);
    expect(HEX_RADIUS).toBe(15);
    expect(EB_PRIOR_STRENGTH).toBe(15);
    expect([...HALF_COURT_ZONES]).toEqual(HalfCourtZoneSchema.options);
    expect(FALLBACK_LEAGUE_ZONE_FG).toEqual({
      rim: 0.65,
      non_rim_paint: 0.43,
      midrange: 0.42,
      corner_3: 0.39,
      above_break_3: 0.36,
    });
    // Flat-to-flat width fits inside the 30-tenth corner-3 strip.
    expect(HEX_RADIUS * Math.sqrt(3)).toBeLessThan(30);
  });
});

describe("pointy-top axial lattice", () => {
  it("maps the hoop to (0, 0) with no negative zeros", () => {
    const a = courtToAxial(0, 0);
    expect(a).toEqual({ q: 0, r: 0 });
    expect(Object.is(a.q, -0) || Object.is(a.r, -0)).toBe(false);
    const c = axialToCourt(0, 0);
    expect(c).toEqual({ cx: 0, cy: 0 });
    expect(Object.is(c.cx, -0) || Object.is(c.cy, -0)).toBe(false);
    // -0 inputs too.
    const n = courtToAxial(-0, -0);
    expect(Object.is(n.q, -0) || Object.is(n.r, -0)).toBe(false);
  });

  it("places neighbouring centers one flat-to-flat width apart", () => {
    const dx = HEX_RADIUS * Math.sqrt(3);
    expect(axialToCourt(1, 0).cx).toBeCloseTo(dx, 12);
    expect(axialToCourt(0, 1)).toEqual({ cx: dx / 2, cy: 22.5 });
    expect(courtToAxial(dx, 0)).toEqual({ q: 1, r: 0 });
    expect(courtToAxial(dx / 2, 22.5)).toEqual({ q: 0, r: 1 });
  });

  it("assigns every point to the hex whose center is within one radius", () => {
    const rand = lcg(7);
    for (let i = 0; i < 2000; i++) {
      const x = (rand() - 0.5) * 500;
      const y = rand() * 470 - 52.5;
      const { q, r } = courtToAxial(x, y);
      const { cx, cy } = axialToCourt(q, r);
      expect(Math.hypot(x - cx, y - cy)).toBeLessThanOrEqual(HEX_RADIUS + 1e-9);
    }
  });

  it("mirrors exactly across x = 0 in every zone, including corner 3s and edge ties", () => {
    const tieX = (HEX_RADIUS * Math.sqrt(3)) / 2; // vertical edge between row-0 hexes
    const samples: [number, number][] = [
      [220, 0], // corner 3
      [225, 85], // corner 3, top of strip
      [230, 92.5],
      [40, 0], // rim
      [12, 30], // rim, near a 3-way vertex
      [80, 137.5], // paint corner
      [60, 60], // non-rim paint
      [150, 100], // midrange
      [190, 150],
      [5, 230], // midrange below the arc
      [5, 238], // above the break, just over the arc
      [168, 168], // above the break wing
      [120, 300], // deep above the break
      [tieX, 0], // exact edge tie
      [tieX * 3, 45], // exact edge tie, row 2
    ];
    for (let x = 1; x <= 250; x += 7) for (let y = -50; y <= 420; y += 11) samples.push([x, y]);

    for (const [x, y] of samples) {
      const right = courtToAxial(x, y);
      const left = courtToAxial(-x, y);
      expect(left.r).toBe(right.r);
      const rc = axialToCourt(right.q, right.r);
      const lc = axialToCourt(left.q, left.r);
      expect(lc.cx).toBeCloseTo(-rc.cx, 9);
      expect(lc.cy).toBe(rc.cy);
    }
  });

  it("rejects non-finite coordinates", () => {
    expect(() => courtToAxial(Number.NaN, 0)).toThrow(RangeError);
    expect(() => courtToAxial(0, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it("keys bins as `q,r`", () => {
    expect(hexBinKey(-3, 7)).toBe("-3,7");
  });
});

describe("hexagonPath", () => {
  it("returns a closed relative pointy-top path with 6 vertices at radius R", () => {
    for (const R of [HEX_RADIUS * 0.92, HEX_RADIUS * 0.34, 7.25, 1]) {
      const d = hexagonPath(R);
      expect(d).toMatch(/^m-?[\d.]+,-?[\d.]+(l-?[\d.]+,-?[\d.]+){5}z$/);
      const pairs = [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
      expect(pairs).toHaveLength(6);
      let x = 0;
      let y = 0;
      const verts = pairs.map(([dx, dy]) => {
        x += dx;
        y += dy;
        return [x, y] as const;
      });
      for (const [vx, vy] of verts) expect(Math.abs(Math.hypot(vx, vy) - R)).toBeLessThanOrEqual(1e-3);
      // Pointy top: first vertex straight up.
      expect(verts[0]?.[0]).toBe(0);
      expect(verts[0]?.[1]).toBeCloseTo(-R, 3);
    }
    expect(hexagonPath(13.8)).toBe("m0,-13.8l11.951,6.9l0,13.8l-11.951,6.9l-11.951,-6.9l0,-13.8z");
  });
});

describe("binShots", () => {
  it("excludes heaves and unknown locations from zones and bins but counts them", () => {
    const out = binShots(
      [
        shot(0, 0, "rim", 2, true),
        shot(10, 5, "rim", 2, false),
        shot(0, 450, "heave", 3, true),
        shot(30, 420, "heave", 2, false),
        shot(null, 100, "unknown", 2, true),
        shot(100, null, "midrange", 2, false), // null coords with a half-court zone
        shot(Number.NaN, 100, "midrange", 2, false),
        shot(150, 100, "midrange", 2, true),
        shot(220, 10, "corner_3", 3, true),
      ],
      PRIORS,
    );
    expect(out.totalFga).toBe(9);
    expect(out.totalFgm).toBe(5);
    expect(out.totalPts).toBe(2 + 3 + 2 + 2 + 3);
    expect(out.heaveCount).toBe(2);
    expect(out.unknownCoordCount).toBe(3);
    expect(out.zones.map((z) => z.zone)).toEqual([...HALF_COURT_ZONES]);
    const eligible = out.zones.reduce((n, z) => n + z.fga, 0);
    expect(eligible).toBe(4);
    expect(out.bins.reduce((n, b) => n + b.fga, 0)).toBe(4);
    const rim = out.zones[0];
    expect(rim).toEqual({ zone: "rim", fga: 2, fgm: 1, pts: 2, share: 0.5, fgPct: 0.5, pps: 1 });
    expect(out.zones[1]).toEqual({ zone: "non_rim_paint", fga: 0, fgm: 0, pts: 0, share: 0, fgPct: null, pps: null });
    expect(SeasonShotSplitDataSchema.parse(out)).toEqual(out);
  });

  it("emits null shares and no bins for an empty or all-heave split", () => {
    const out = binShots([shot(0, 500, "heave", 3, false)], PRIORS);
    expect(out.bins).toEqual([]);
    expect(out.zones.every((z) => z.share === null && z.fgPct === null && z.pps === null)).toBe(true);
    expect(binShots([], PRIORS).totalFga).toBe(0);
  });

  it("sorts bins by (r asc, q asc)", () => {
    const rand = lcg(42);
    const shots = Array.from({ length: 300 }, () => shot((rand() - 0.5) * 480, rand() * 300 - 40, "midrange", 2, rand() < 0.4));
    const { bins } = binShots(shots, PRIORS);
    const sorted = [...bins].sort((a, b) => a.r - b.r || a.q - b.q);
    expect(bins).toEqual(sorted);
    expect(new Set(bins.map((b) => hexBinKey(b.q, b.r))).size).toBe(bins.length);
  });
});

describe("Empirical Bayes shrinkage", () => {
  it("weights a mixed 2PT/3PT arc hex by its exact shot mix", () => {
    const out = binShots(
      [
        shot(5, 230, "midrange", 2, true),
        shot(5, 232, "midrange", 2, false),
        shot(-5, 228, "midrange", 2, false),
        shot(1, 238, "above_break_3", 3, true), // 23.8 ft, inside the hex top edge (239.4 at x = 1)
        shot(-1, 239, "above_break_3", 3, false),
      ],
      PRIORS,
    );
    expect(out.bins).toHaveLength(1);
    const bin = out.bins[0] as HexBinRecord;
    expect(bin).toMatchObject({ fga: 5, fgm: 2, pts: 5, twoFga: 3, threeFga: 2 });
    const expectedPts = 3 * 2 * 0.42 + 2 * 3 * 0.36; // 4.68
    expect(bin.expectedPts).toBe(4.68);
    const e = evaluateHexBin(bin);
    expect(e.rawFgPct).toBe(0.4);
    expect(e.rawPps).toBe(1);
    expect(e.expectedPps).toBeCloseTo(expectedPts / 5, 12);
    expect(e.shrunkDeltaPps).toBeCloseTo((5 - expectedPts) / (5 + 15), 12); // 0.016
    expect(e.shrunkDeltaEfg).toBeCloseTo(e.shrunkDeltaPps / 2, 15);
    expect(e.shrinkageWeight).toBe(0.25);
    expect(e.shrunkPps).toBeCloseTo(expectedPts / 5 + 0.016, 12);
  });

  const bin = (fga: number, fgm: number, threes: number, expectedPts: number): HexBinRecord => ({
    q: 0,
    r: 10,
    fga,
    fgm,
    pts: fgm * 3,
    twoFga: fga - threes,
    threeFga: threes,
    expectedPts,
  });

  it("n = 1: one made 3 barely moves off the league expectation", () => {
    const e = evaluateHexBin(bin(1, 1, 1, 1.08));
    expect(e.shrinkageWeight).toBe(1 / 16);
    expect(e.shrunkDeltaPps).toBeCloseTo(1.92 / 16, 12); // 0.12 vs raw +1.92
    expect(e.shrunkDeltaEfg).toBeCloseTo(0.06, 12);
  });

  it("n = 15: the sample and the prior carry equal weight", () => {
    const e = evaluateHexBin(bin(15, 7, 15, 16.2));
    expect(e.shrinkageWeight).toBe(0.5);
    expect(e.shrunkDeltaPps).toBeCloseTo((21 - 16.2) / 30, 12);
    expect(e.shrunkDeltaPps).toBeCloseTo((e.rawPps - e.expectedPps) * e.shrinkageWeight, 12);
  });

  it("n = 100: the delta approaches the raw delta", () => {
    const e = evaluateHexBin(bin(100, 40, 100, 108));
    expect(e.shrinkageWeight).toBeCloseTo(100 / 115, 15);
    expect(e.shrunkDeltaPps).toBeCloseTo(12 / 115, 12);
    expect(e.shrunkDeltaPps).toBeCloseTo((e.rawPps - e.expectedPps) * e.shrinkageWeight, 12);
    expect(e.shrunkDeltaPps).toBeLessThan(e.rawPps - e.expectedPps);
  });

  it("honours a custom prior strength", () => {
    expect(evaluateHexBin(bin(10, 5, 10, 10.8), 0).shrinkageWeight).toBe(1);
  });
});

describe("traded-player additive merge", () => {
  // 4-dp priors (as baked) keep every expectedPts a multiple of 1e-4, so per-team rounding cannot drift.
  const priors = { rim: 0.6543, non_rim_paint: 0.4312, midrange: 0.4107, corner_3: 0.3891, above_break_3: 0.3634 };
  const rand = lcg(2026);
  const zones: ShotZone[] = ["rim", "non_rim_paint", "midrange", "corner_3", "above_break_3", "heave", "unknown"];
  const shots: HexbinShotInput[] = Array.from({ length: 400 }, (_, i) => {
    const zone = zones[i % zones.length] as ShotZone;
    const three = zone === "corner_3" || zone === "above_break_3" || (zone === "heave" && rand() < 0.8);
    const x = zone === "unknown" ? null : Math.round((rand() - 0.5) * 480);
    const y = zone === "unknown" ? null : Math.round(rand() * 300 - 40);
    return shot(x, y, zone, three ? 3 : 2, rand() < 0.45);
  });
  const teamA = shots.filter((_, i) => i % 3 === 0);
  const teamB = shots.filter((_, i) => i % 3 !== 0);

  it("binning all shots equals binning each team and merging", () => {
    const together = binShots(shots, priors);
    const merged = mergeZoneSplits([binShots(teamA, priors), binShots(teamB, priors)]);
    expect(merged).toEqual(together);
    expect(mergeHexBins([binShots(teamB, priors).bins, binShots(teamA, priors).bins])).toEqual(together.bins);
    expect(merged.bins.map((b) => evaluateHexBin(b).shrunkDeltaPps)).toEqual(
      together.bins.map((b) => evaluateHexBin(b).shrunkDeltaPps),
    );
    expect(together.heaveCount + together.unknownCoordCount + together.zones.reduce((n, z) => n + z.fga, 0)).toBe(
      together.totalFga,
    );
  });

  it("merging nothing yields an empty split and does not mutate inputs", () => {
    expect(mergeZoneSplits([])).toEqual(binShots([], priors));
    const a = binShots(teamA, priors);
    const snapshot = structuredClone(a);
    mergeZoneSplits([a, a]);
    expect(a).toEqual(snapshot);
  });
});

describe("hexDrawRadius", () => {
  const maxR = HEX_RADIUS * 0.92;
  const minR = HEX_RADIUS * 0.34;

  it("clamps to [minR, maxR]", () => {
    expect(hexDrawRadius(0, 1000)).toBe(minR);
    expect(hexDrawRadius(-4, 1000)).toBe(minR);
    expect(hexDrawRadius(1, 0)).toBe(minR); // 13.8·√0.1 ≈ 4.36 < 5.1
    expect(hexDrawRadius(10, 0)).toBe(maxR);
    expect(hexDrawRadius(10_000, 0)).toBe(maxR);
    expect(maxR).toBeCloseTo(13.8, 12);
    expect(minR).toBeCloseTo(5.1, 12);
  });

  it("caps at max(10, round(1.5% of half-court FGA)) so rim volume cannot swamp the scale", () => {
    // nCap = 30 for 2000 FGA.
    expect(hexDrawRadius(30, 2000)).toBe(maxR);
    expect(hexDrawRadius(500, 2000)).toBe(maxR);
    expect(hexDrawRadius(15, 2000)).toBeCloseTo(maxR * Math.sqrt(0.5), 12);
    // Small slates fall back to the floor of 10.
    expect(hexDrawRadius(5, 100)).toBeCloseTo(maxR * Math.sqrt(0.5), 12);
  });

  it("sanitizes non-finite counts and rejects invalid radius/priorStrength inputs", () => {
    expect(hexDrawRadius(Number.NaN, 1000)).toBe(minR);
    expect(hexDrawRadius(5, Number.NaN)).toBeCloseTo(maxR * Math.sqrt(0.5), 12);
    expect(() => hexDrawRadius(5, 1000, 0)).toThrow(RangeError);
    expect(() => hexDrawRadius(5, 1000, -15)).toThrow(RangeError);
    expect(() => courtToAxial(10, 10, 0)).toThrow(RangeError);
    expect(() => courtToAxial(10, 10, -5)).toThrow(RangeError);
    expect(() => axialToCourt(0, 0, 0)).toThrow(RangeError);
    expect(() => axialToCourt(Number.NaN, 0)).toThrow(RangeError);
    expect(() => hexagonPath(0)).toThrow(RangeError);
    expect(() => hexagonPath(-3)).toThrow(RangeError);
    expect(() => hexagonPath(Number.NaN)).toThrow(RangeError);
    expect(() => binShots([], PRIORS, 0)).toThrow(RangeError);

    const zeroBin: HexBinRecord = { q: 0, r: 0, fga: 0, fgm: 0, pts: 0, twoFga: 0, threeFga: 0, expectedPts: 0 };
    expect(evaluateHexBin(zeroBin, 0)).toEqual({
      rawFgPct: 0,
      rawPps: 0,
      expectedPps: 0,
      shrunkDeltaPps: 0,
      shrunkPps: 0,
      shrunkDeltaEfg: 0,
      shrinkageWeight: 0,
    });
    expect(() => evaluateHexBin(zeroBin, -1)).toThrow(RangeError);
    expect(() => evaluateHexBin(zeroBin, Number.NaN)).toThrow(RangeError);

    const mergedNegZero = mergeHexBins([[{ q: -0, r: -0, fga: 1, fgm: 1, pts: 2, twoFga: 1, threeFga: 0, expectedPts: 1.3 }]]);
    expect(Object.is(mergedNegZero[0]?.q, 0)).toBe(true);
    expect(Object.is(mergedNegZero[0]?.r, 0)).toBe(true);
  });
});

describe("Slice 2 Zod contracts", () => {
  const validBin: HexBinRecord = { q: 0, r: 0, fga: 4, fgm: 2, pts: 5, twoFga: 3, threeFga: 1, expectedPts: 4.98 };

  it("HexBinRecordSchema enforces its invariants", () => {
    expect(HexBinRecordSchema.safeParse(validBin).success).toBe(true);
    const bad: Partial<HexBinRecord>[] = [
      { fgm: 5 }, // fgm > fga
      { twoFga: 2 }, // 2 + 1 !== 4
      { pts: 10 }, // > 3·2 + 1·3
      { fgm: 0, pts: 2 }, // pts impossible when fgm === 0
      { fgm: 2, pts: 3 }, // pts < 2 * fgm
      { fgm: 2, pts: 6 }, // only 1 threeFga so max pts for 2 fgm is 5
      { expectedPts: 9.01 }, // > twoFga * 2 + threeFga * 3 (9)
      { fga: 0, fgm: 0, pts: 0, twoFga: 0, threeFga: 0 }, // empty bins are never emitted
      { q: 0.5 },
      { expectedPts: -1 },
    ];
    for (const patch of bad) expect(HexBinRecordSchema.safeParse({ ...validBin, ...patch }).success).toBe(false);
  });

  const split = binShots([shot(0, 0, "rim", 2, true), shot(220, 10, "corner_3", 3, false)], PRIORS);
  const splits: SeasonSplitsRecord = { all: split, q4: split, clutch: binShots([], PRIORS) };
  const counts = { fga: 2, fgm: 1, pts: 2 };
  const baselines: SeasonBaselines = {
    revision: "r1",
    schemaVersion: 2,
    baselineVersion: "v2-hex15-eb15",
    hexRadius: 15,
    ebPriorStrength: 15,
    gameCount: 1,
    leagueZonePriors: PRIORS,
    league: splits,
    teams: [
      { teamId: 1610612743, tricode: "DEN", games: 1, splits: { all: counts, q4: counts, clutch: counts } },
      { teamId: 1610612747, tricode: "LAL", games: 1, splits: { all: counts, q4: counts, clutch: counts } },
    ],
    players: [
      {
        personId: 203999,
        playerName: "Test Player",
        teamTricodes: ["DEN", "LAL"],
        primaryTricode: "DEN",
        splits: { all: counts, q4: counts, clutch: counts },
      },
    ],
  };
  const team: TeamShotProfile = {
    revision: "r1",
    schemaVersion: 2,
    baselineVersion: "v2-hex15-eb15",
    hexRadius: 15,
    ebPriorStrength: 15,
    teamId: 1610612743,
    tricode: "DEN",
    games: 1,
    splits,
    players: [{ personId: 203999, playerName: "Test Player", splits }],
  };

  it("accepts baked baselines and team profiles", () => {
    expect(SeasonBaselinesSchema.parse(baselines)).toEqual(baselines);
    expect(TeamShotProfileSchema.parse(team)).toEqual(team);
  });

  it("rejects version, geometry, prior, uniqueness, and cross-field drift", () => {
    const { midrange: _, ...fourPriors } = PRIORS;
    const dupZones = [split.zones[0]!, split.zones[0]!, split.zones[2]!, split.zones[3]!, split.zones[4]!];
    const badBaselines = [
      { baselineVersion: "v1-hex20" },
      { hexRadius: 20 },
      { ebPriorStrength: 10 },
      { leagueZonePriors: fourPriors },
      { leagueZonePriors: { ...PRIORS, rim: 1.2 } },
      { league: { ...splits, all: { ...split, zones: split.zones.slice(0, 4) } } },
      { league: { ...splits, all: { ...split, zones: dupZones } } },
      { league: { ...splits, all: { ...split, totalFga: split.totalFga + 1 } } },
      { league: { ...splits, all: { ...split, bins: [...split.bins, split.bins[0]!] } } },
      { players: [{ ...baselines.players[0]!, teamTricodes: [] }] },
      { players: [{ ...baselines.players[0]!, teamTricodes: ["DEN", "DEN"] }] },
      { players: [{ ...baselines.players[0]!, teamTricodes: ["DEN"], primaryTricode: "LAL" }] },
      { players: [{ ...baselines.players[0]!, teamTricodes: ["DEN", "BOS"] }] },
      { teams: [baselines.teams[0]!, baselines.teams[0]!] },
      { players: [baselines.players[0]!, baselines.players[0]!] },
    ];
    for (const patch of badBaselines) expect(SeasonBaselinesSchema.safeParse({ ...baselines, ...patch }).success).toBe(false);
    for (const patch of [
      { tricode: "den" },
      { games: 0 },
      { teamId: 0 },
      { players: [{ personId: 1, playerName: "", splits }] },
      { players: [team.players[0]!, team.players[0]!] },
    ]) {
      expect(TeamShotProfileSchema.safeParse({ ...team, ...patch }).success).toBe(false);
    }
  });
});

describe("parseShotExplorerSearch", () => {
  it("degrades malformed params to safe defaults", () => {
    expect(parseShotExplorerSearch("?scope=bogus&team=den&player=1e2&minFga=-5&split=ot&metric=fg")).toEqual({
      scope: "league",
      split: "all",
      metric: "pps",
    });
  });

  it("rejects repeated keys instead of picking one", () => {
    const out = parseShotExplorerSearch("?team=DEN&team=LAL&player=1&player=2&scope=team&scope=player&minFga=5&minFga=6");
    expect(out).toEqual({ scope: "league", split: "all", metric: "pps" });
    expect(out.team).toBeUndefined();
    expect(out.player).toBeUndefined();
  });

  it("ignores prototype keys, whitespace, non-ASCII, and empty strings safely", () => {
    expect(parseShotExplorerSearch("")).toEqual({ scope: "league", split: "all", metric: "pps" });
    expect(parseShotExplorerSearch("?__proto__=1&constructor=2&toString=3&team=DEN")).toEqual({
      scope: "league",
      team: "DEN",
      split: "all",
      metric: "pps",
    });
    expect(parseShotExplorerSearch("?team=%20DEN%20&player=%205%20")).toEqual({
      scope: "league",
      split: "all",
      metric: "pps",
    });
    expect(parseShotExplorerSearch("?team=D%C3%89N")).toEqual({
      scope: "league",
      split: "all",
      metric: "pps",
    });
  });

  it("round-trips a valid deep link", () => {
    expect(parseShotExplorerSearch("?scope=player&team=DEN&player=203999&split=clutch&metric=efg&minFga=25")).toEqual({
      scope: "player",
      team: "DEN",
      player: 203999,
      split: "clutch",
      metric: "efg",
      minFga: 25,
    });
    expect(parseShotExplorerSearch({ scope: "team", team: "LAL", minFga: 1 })).toEqual({
      scope: "team",
      team: "LAL",
      split: "all",
      metric: "pps",
      minFga: 1,
    });
  });

  it("bounds minFga to integers in [1, 100]", () => {
    expect(parseShotExplorerSearch("?minFga=100").minFga).toBe(100);
    for (const bad of ["0", "101", "1.5", "007", "1e1", "", "abc"]) {
      expect(parseShotExplorerSearch(`?minFga=${bad}`).minFga).toBeUndefined();
    }
  });

  it("never throws on non-object input", () => {
    expect(parseShotExplorerSearch({})).toEqual({ scope: "league", split: "all", metric: "pps" });
    expect(parseShotExplorerSearch(null as never)).toEqual({ scope: "league", split: "all", metric: "pps" });
  });
});
