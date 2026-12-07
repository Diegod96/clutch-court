import { describe, expect, it } from "vitest";
import {
  clockGroupBounds,
  defaultWindowForGame,
  expandRangeForCitation,
  formatRangeParam,
  resolveRangeParam,
  sliceWindowPlays,
  snapPointerEnd,
  snapPointerStart,
  stepHandleByClockGroup,
  stepHandleByEvent,
} from "../../src/shared/window.js";

// Synthetic dense Q4: four events tied at Q4 0:42 (foul, sub, FT1, FT2) at idx 3..6.
const plays = [
  { actionNumber: 400, period: 3, secondsRemaining: 0, description: "End of Q3" },
  { actionNumber: 410, period: 4, secondsRemaining: 720, description: "Start of Q4" },
  { actionNumber: 500, period: 4, secondsRemaining: 65, description: "Jump shot" },
  { actionNumber: 510, period: 4, secondsRemaining: 42, description: "Shooting foul" },
  { actionNumber: 512, period: 4, secondsRemaining: 42, description: "SUB" },
  { actionNumber: 513, period: 4, secondsRemaining: 42, description: "Free throw 1 of 2" },
  { actionNumber: 514, period: 4, secondsRemaining: 42, description: "Free throw 2 of 2" },
  { actionNumber: 520, period: 4, secondsRemaining: 30, description: "Turnover" },
  { actionNumber: 530, period: 4, secondsRemaining: 0, description: "End of Q4" },
];
const noCollapse = { collapseDetected: false, window: null };

describe("defaultWindowForGame", () => {
  it("uses Full Q4 for a non-collapse game", () => {
    expect(defaultWindowForGame(plays, noCollapse)).toEqual([1, 8]);
  });

  it("uses the Collapse Window when detected", () => {
    const cw = { collapseDetected: true, window: { startActionNumber: 500, endActionNumber: 530 } };
    expect(defaultWindowForGame(plays, cw)).toEqual([2, 8]);
  });

  it("uses the full game when there is no Q4", () => {
    expect(defaultWindowForGame(plays.slice(0, 1), noCollapse)).toEqual([0, 0]);
  });
});

describe("tied-clock snapping", () => {
  it("groups contiguous events sharing (period, secondsRemaining)", () => {
    for (const idx of [3, 4, 5, 6]) expect(clockGroupBounds(plays, idx)).toEqual({ firstIdx: 3, lastIdx: 6 });
    expect(clockGroupBounds(plays, 7)).toEqual({ firstIdx: 7, lastIdx: 7 });
  });

  it("snaps start to the first and end to the last event of the group", () => {
    expect(snapPointerStart(plays, 5)).toBe(3);
    expect(snapPointerEnd(plays, 4)).toBe(6);
  });
});

describe("pointer ↔ keyboard URL equivalence", () => {
  const pointerUrl = formatRangeParam(plays, snapPointerStart(plays, 5), snapPointerEnd(plays, 4));
  const [defStart, defEnd] = defaultWindowForGame(plays, noCollapse);

  it("pointer drag onto the tied group yields 510-514", () => {
    expect(pointerUrl).toBe("510-514");
  });

  it("Shift+Arrow clock-group steps reproduce the pointer URL", () => {
    const start = stepHandleByClockGroup(plays, defStart, 2, "start");
    const end = stepHandleByClockGroup(plays, defEnd, -2, "end");
    expect(formatRangeParam(plays, start, end)).toBe(pointerUrl);
  });

  it("Arrow single-event steps reproduce the same URL", () => {
    let start = defStart;
    let end = defEnd;
    for (let i = 0; i < 2; i++) start = stepHandleByEvent(plays, start, 1);
    for (let i = 0; i < 2; i++) end = stepHandleByEvent(plays, end, -1);
    expect(formatRangeParam(plays, start, end)).toBe(pointerUrl);
  });

  it("clamps at the game edges", () => {
    expect(stepHandleByEvent(plays, 0, -1)).toBe(0);
    expect(stepHandleByEvent(plays, 8, 5)).toBe(8);
    expect(stepHandleByClockGroup(plays, 8, 3, "end")).toBe(8);
    expect(stepHandleByClockGroup(plays, 4, -10, "start")).toBe(0);
  });
});

describe("resolveRangeParam", () => {
  const fallback = [1, 8] as const;

  it("round-trips formatRangeParam", () => {
    expect(resolveRangeParam(plays, "510-514", fallback)).toEqual([3, 6]);
  });

  it("swaps an inverted range", () => {
    expect(resolveRangeParam(plays, "514-510", fallback)).toEqual([3, 6]);
  });

  it("clamps out-of-range endpoints individually while preserving valid endpoints (S2)", () => {
    expect(resolveRangeParam(plays, "520-999", fallback)).toEqual([7, 8]);
    expect(resolveRangeParam(plays, "999-510", fallback)).toEqual([3, 8]);
    expect(resolveRangeParam(plays, "1-510", fallback)).toEqual([0, 3]);
    expect(resolveRangeParam(plays, "1-999", fallback)).toEqual([0, 8]);
  });

  it("falls back on interior-unknown, malformed, or missing params", () => {
    for (const p of ["511-514", "510-515", "abc", "510-", undefined]) {
      expect(resolveRangeParam(plays, p, fallback)).toBe(fallback);
    }
  });
});

describe("sliceWindowPlays & expandRangeForCitation", () => {
  it("slices inclusively", () => {
    expect(sliceWindowPlays(plays, 3, 6).map((p) => p.actionNumber)).toEqual([510, 512, 513, 514]);
  });

  it("expands to the diagnosis scope when the citation is outside the brush", () => {
    expect(expandRangeForCitation(plays, [7, 8], 510, [2, 8])).toEqual({ range: [2, 8], expanded: true });
  });

  it("keeps the brush when the citation is inside it or unknown", () => {
    expect(expandRangeForCitation(plays, [7, 8], 520, [2, 8])).toEqual({ range: [7, 8], expanded: false });
    expect(expandRangeForCitation(plays, [7, 8], 999, [2, 8])).toEqual({ range: [7, 8], expanded: false });
  });
});
