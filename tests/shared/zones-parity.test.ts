import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyShotZones, type ShotZoneInput } from "../../src/bake/duckdb.js";
import { ManifestSchema, type ShotZone } from "../../src/shared/schemas.js";
import { classifyShotZone, resolveCdnShotCoords } from "../../src/shared/zones.js";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

// Same boundary table as tests/bake/zones-and-assists.test.ts: [label, x, y, shotValue, expected zone].
const BOUNDARY_CASES: [string, number | null, number | null, 2 | 3, ShotZone][] = [
  ["1 heave: y = 418 (3PT)", 0, 418, 3, "heave"],
  ["1 heave: y = 418 (2PT)", 30, 418, 2, "heave"],
  ["1 heave boundary: y = 417.5 is not a heave", 0, 417.5, 3, "above_break_3"],
  ["2 unknown: x null", null, 100, 2, "unknown"],
  ["2 unknown: y null", 100, null, 3, "unknown"],
  ["3 sentinel guard: 3PT at (0, 0)", 0, 0, 3, "unknown"],
  ["3 sentinel guard: 3PT at 21.9 ft", 219, 0, 3, "unknown"],
  ["4 corner 3: (220, 92.5)", 220, 92.5, 3, "corner_3"],
  ["4 corner 3: (-220, 0)", -220, 0, 3, "corner_3"],
  ["4 corner 3 boundary: (220, 93) is above the break", 220, 93, 3, "above_break_3"],
  ["5 above the break: (0, 250)", 0, 250, 3, "above_break_3"],
  ["6 rim: 2PT at (0, 0) is a valid tip", 0, 0, 2, "rim"],
  ["6 rim boundary: 4.0 ft", 40, 0, 2, "rim"],
  ["6 rim boundary: 4.1 ft is paint", 41, 0, 2, "non_rim_paint"],
  ["7 paint corner: (80, 137.5)", 80, 137.5, 2, "non_rim_paint"],
  ["7 paint corner: (-80, -52.5)", -80, -52.5, 2, "non_rim_paint"],
  ["7 paint boundary: |x| = 81 is midrange", 81, 100, 2, "midrange"],
  ["7 paint boundary: y = 138 is midrange", 0, 138, 2, "midrange"],
  ["8 midrange: (150, 100)", 150, 100, 2, "midrange"],
];

interface CdnAction {
  actionNumber: number;
  actionType: string;
  isFieldGoal: number;
  x: number | null;
  y: number | null;
  side: string | null;
  xLegacy: number | null;
  yLegacy: number | null;
}

const liveActions = (readJson("fixtures/live/pbp-0022600110.json") as { game: { actions: CdnAction[] } }).game.actions;
const liveFieldGoals = liveActions.filter((a) => a.isFieldGoal === 1);

const { revision } = ManifestSchema.parse(readJson("public/manifest.json"));
const revisionDir = `public/revisions/${revision}/games`;
const bundleShots = readdirSync(revisionDir).flatMap(
  (f) => (readJson(join(revisionDir, f)) as { shots: { xLegacy: number | null; yLegacy: number | null; shotValue: 2 | 3 }[] }).shots,
);

async function expectParity(inputs: ShotZoneInput[]): Promise<void> {
  const sql = await classifyShotZones(inputs);
  const ts = inputs.map((s) => classifyShotZone({ x: s.xLegacy, y: s.yLegacy, shotValue: s.shotValue }));
  expect(ts).toEqual(sql.map((r) => r.zone));
}

describe("classifyShotZone ↔ DuckDB shot_zone macro parity", () => {
  it("matches every boundary case and its expected zone", async () => {
    const inputs = BOUNDARY_CASES.map(([, x, y, sv]) => ({ xLegacy: x, yLegacy: y, shotValue: sv }));
    await expectParity(inputs);
    expect(inputs.map((s) => classifyShotZone({ x: s.xLegacy, y: s.yLegacy, shotValue: s.shotValue }))).toEqual(
      BOUNDARY_CASES.map((c) => c[4]),
    );
  });

  it("matches DuckDB on every committed bundle shot", async () => {
    expect(bundleShots.length).toBeGreaterThan(700);
    await expectParity(bundleShots.map((s) => ({ xLegacy: s.xLegacy, yLegacy: s.yLegacy, shotValue: s.shotValue })));
  });

  it("matches DuckDB on every cdn.nba.com live fixture field goal (resolved coordinates)", async () => {
    expect(liveFieldGoals).toHaveLength(198);
    await expectParity(
      liveFieldGoals.map((a) => {
        const { x, y } = resolveCdnShotCoords(a);
        return { xLegacy: x, yLegacy: y, shotValue: a.actionType === "3pt" ? 3 : 2 };
      }),
    );
  });

  it("classifies actionType heave as a heave regardless of coordinates", () => {
    expect(classifyShotZone({ x: null, y: null, shotValue: 3, actionType: "heave" })).toBe("heave");
    expect(classifyShotZone({ x: 0, y: 10, shotValue: 2, actionType: "heave" })).toBe("heave");
    expect(liveActions.filter((a) => a.actionType === "heave")).toHaveLength(3);
  });

  it("classifies non-finite coordinates as unknown and ignores non-finite legacy coords", () => {
    expect(classifyShotZone({ x: Number.NaN, y: 10, shotValue: 3 })).toBe("unknown");
    expect(classifyShotZone({ x: 0, y: Number.POSITIVE_INFINITY, shotValue: 2 })).toBe("unknown");
    expect(resolveCdnShotCoords({ xLegacy: Number.NaN, yLegacy: 10, x: null, y: null, side: "left" })).toEqual({
      x: null,
      y: null,
    });
  });
});

describe("resolveCdnShotCoords", () => {
  it("prefers integer xLegacy / yLegacy", () => {
    expect(resolveCdnShotCoords({ x: 1, y: 2, side: "left", xLegacy: -87, yLegacy: 233 })).toEqual({ x: -87, y: 233 });
  });

  it("derives legacy coordinates from x / y / side, matching every feed-provided legacy pair", () => {
    const withLegacy = liveFieldGoals.filter((a) => a.xLegacy != null && a.yLegacy != null);
    expect(withLegacy).toHaveLength(194);
    for (const a of withLegacy) {
      expect(resolveCdnShotCoords({ x: a.x, y: a.y, side: a.side }), `action ${a.actionNumber}`).toEqual({
        x: a.xLegacy,
        y: a.yLegacy,
      });
    }
  });

  it("falls back for the 4 fixture shots without legacy coordinates (hoopR bundle values)", () => {
    const expected: Record<number, { x: number; y: number }> = {
      15: { x: -250, y: -5 },
      17: { x: 250, y: 55 },
      358: { x: -250, y: 74 },
      713: { x: -250, y: 2 },
    };
    const missing = liveFieldGoals.filter((a) => a.xLegacy == null);
    expect(missing.map((a) => a.actionNumber)).toEqual([15, 17, 358, 713]);
    for (const a of missing) expect(resolveCdnShotCoords(a)).toEqual(expected[a.actionNumber]);
  });

  it("returns nulls without usable coordinates or side", () => {
    expect(resolveCdnShotCoords({ x: null, y: null, side: null })).toEqual({ x: null, y: null });
    expect(resolveCdnShotCoords({ x: 10, y: 20, side: null })).toEqual({ x: null, y: null });
    expect(Object.is(resolveCdnShotCoords({ x: 5.5851, y: 50.05, side: "left" }).x, -0)).toBe(false);
  });
});
