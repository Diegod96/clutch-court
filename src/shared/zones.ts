import type { ShotZone } from "./schemas.js";

// Pure-TS port of the `shot_zone` macro in sql/02_shots_and_zones.sql (first match wins).
// Coordinates are `x_legacy` / `y_legacy` tenths of a foot with the hoop at (0, 0). Browser- and Worker-safe.

export interface ShotZoneClassifierInput {
  x: number | null | undefined;
  y: number | null | undefined;
  shotValue: number;
  /** cdn.nba.com `actionType`; `"heave"` always classifies as a heave. */
  actionType?: string | null;
}

const distFt = (x: number, y: number) => Math.sqrt(x * x + y * y) / 10;

export function classifyShotZone({ x, y, shotValue, actionType }: ShotZoneClassifierInput): ShotZone {
  if (actionType === "heave") return "heave";
  if (y != null && Number.isFinite(y) && y > 417.5) return "heave";
  if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return "unknown";
  if (shotValue === 3) {
    if (distFt(x, y) < 22.0) return "unknown";
    if (Math.abs(x) >= 220 && y <= 92.5) return "corner_3";
    return "above_break_3";
  }
  if (shotValue === 2) {
    if (distFt(x, y) <= 4.0) return "rim";
    if (Math.abs(x) <= 80 && y >= -52.5 && y <= 137.5) return "non_rim_paint";
    return "midrange";
  }
  return "unknown";
}

export interface CdnShotCoordsInput {
  x?: number | null;
  y?: number | null;
  side?: string | null;
  xLegacy?: number | null;
  yLegacy?: number | null;
}

/**
 * hoopR-compatible legacy coordinates for a cdn.nba.com action: integer `xLegacy` / `yLegacy` when present,
 * otherwise derived from the 0–100 court-percentage `x` / `y` and the shooting `side`.
 */
export function resolveCdnShotCoords(action: CdnShotCoordsInput): { x: number | null; y: number | null } {
  if (
    action.xLegacy != null &&
    action.yLegacy != null &&
    Number.isFinite(action.xLegacy) &&
    Number.isFinite(action.yLegacy)
  ) {
    return { x: action.xLegacy, y: action.yLegacy };
  }
  const { x, y, side } = action;
  if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return { x: null, y: null };
  if (side === "left") return { x: round(-(y - 50) * 5), y: round((x * 0.94 - 5.25) * 10) };
  if (side === "right") return { x: round((y - 50) * 5), y: round(((100 - x) * 0.94 - 5.25) * 10) };
  return { x: null, y: null };
}

/** `Math.round` without `-0`. */
const round = (v: number) => Math.round(v) || 0;
