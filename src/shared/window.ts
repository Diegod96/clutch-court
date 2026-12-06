import type { CollapseWindow, FoldedPlay } from "./schemas.js";

/** Inclusive folded-array indices `[startIdx, endIdx]`. */
export type IdxRange = readonly [startIdx: number, endIdx: number];

type Plays = readonly Pick<FoldedPlay, "actionNumber" | "period" | "secondsRemaining">[];

const at = (plays: Plays, idx: number) => {
  const play = plays[idx];
  if (!play) throw new RangeError(`play index ${idx} out of bounds (0..${plays.length - 1})`);
  return play;
};

const clamp = (idx: number, plays: Plays) => Math.min(Math.max(idx, 0), plays.length - 1);

const indexOfAction = (plays: Plays, actionNumber: number) =>
  plays.findIndex((p) => p.actionNumber === actionNumber);

/** Collapse Window when detected, else Full Q4 (first period-4 event → final event), else the full game. */
export function defaultWindowForGame(
  plays: Plays,
  collapseWindow: Pick<CollapseWindow, "collapseDetected" | "window">,
): IdxRange {
  const last = plays.length - 1;
  at(plays, last); // asserts non-empty
  if (collapseWindow.collapseDetected && collapseWindow.window) {
    const start = indexOfAction(plays, collapseWindow.window.startActionNumber);
    const end = indexOfAction(plays, collapseWindow.window.endActionNumber);
    if (start !== -1 && end !== -1) return [Math.min(start, end), Math.max(start, end)];
  }
  const q4 = plays.findIndex((p) => p.period === 4);
  return [q4 === -1 ? 0 : q4, last];
}

const resolveActionEndpoint = (plays: Plays, actionNumber: number): number => {
  const exact = indexOfAction(plays, actionNumber);
  if (exact !== -1) return exact;
  let min = Infinity;
  let max = -Infinity;
  for (const p of plays) {
    if (p.actionNumber < min) min = p.actionNumber;
    if (p.actionNumber > max) max = p.actionNumber;
  }
  if (actionNumber < min) return 0;
  if (actionNumber > max) return plays.length - 1;
  return -1;
};

/**
 * Parses `<startActionNumber>-<endActionNumber>`; clamps out-of-range endpoints individually,
 * swaps inverted ranges, and falls back on malformed or interior-unknown action IDs.
 */
export function resolveRangeParam(plays: Plays, rangeParam: string | undefined, fallback: IdxRange): IdxRange {
  const m = rangeParam?.match(/^(\d+)-(\d+)$/);
  if (!m || plays.length === 0) return fallback;
  const a = resolveActionEndpoint(plays, Number(m[1]));
  const b = resolveActionEndpoint(plays, Number(m[2]));
  if (a === -1 || b === -1) return fallback;
  return [Math.min(a, b), Math.max(a, b)];
}

export function formatRangeParam(plays: Plays, startIdx: number, endIdx: number): string {
  return `${at(plays, startIdx).actionNumber}-${at(plays, endIdx).actionNumber}`;
}

/** Contiguous events sharing the same `(period, secondsRemaining)` clock reading. */
export function clockGroupBounds(plays: Plays, idx: number): { firstIdx: number; lastIdx: number } {
  const { period, secondsRemaining } = at(plays, idx);
  const same = (i: number) => {
    const p = plays[i];
    return p !== undefined && p.period === period && p.secondsRemaining === secondsRemaining;
  };
  let firstIdx = idx;
  let lastIdx = idx;
  while (same(firstIdx - 1)) firstIdx--;
  while (same(lastIdx + 1)) lastIdx++;
  return { firstIdx, lastIdx };
}

/** Pointer drags: start handle snaps to the first event of its clock group. */
export const snapPointerStart = (plays: Plays, idx: number) => clockGroupBounds(plays, idx).firstIdx;

/** Pointer drags: end handle snaps to the last event of its clock group. */
export const snapPointerEnd = (plays: Plays, idx: number) => clockGroupBounds(plays, idx).lastIdx;

/** Arrow keys: step one individual event, clamped to the game. */
export function stepHandleByEvent(plays: Plays, idx: number, delta: number): number {
  at(plays, idx);
  return clamp(idx + delta, plays);
}

/**
 * Shift+Arrow: step `delta` whole clock groups and land on the group edge the handle snaps to
 * (`"start"` → first event, `"end"` → last event), so keyboard stops equal pointer-snapped stops.
 */
export function stepHandleByClockGroup(
  plays: Plays,
  idx: number,
  delta: number,
  edge: "start" | "end" = "start",
): number {
  let group = clockGroupBounds(plays, idx);
  for (let i = 0; i < Math.abs(delta); i++) {
    const next = delta > 0 ? group.lastIdx + 1 : group.firstIdx - 1;
    if (next < 0 || next >= plays.length) break;
    group = clockGroupBounds(plays, next);
  }
  return edge === "start" ? group.firstIdx : group.lastIdx;
}

export function sliceWindowPlays<P>(plays: readonly P[], startIdx: number, endIdx: number): P[] {
  return plays.slice(startIdx, endIdx + 1);
}

/**
 * A citation outside the active brush resets the range to the claim's diagnosis scope
 * (widened to include the citation if needed). `expanded` drives the "Expanded window" notice.
 */
export function expandRangeForCitation(
  plays: Plays,
  currentRange: IdxRange,
  citationActionNumber: number,
  diagnosisScope: IdxRange,
): { range: IdxRange; expanded: boolean } {
  const idx = indexOfAction(plays, citationActionNumber);
  if (idx === -1 || (idx >= currentRange[0] && idx <= currentRange[1])) {
    return { range: currentRange, expanded: false };
  }
  return {
    range: [Math.min(diagnosisScope[0], idx), Math.max(diagnosisScope[1], idx)],
    expanded: true,
  };
}
