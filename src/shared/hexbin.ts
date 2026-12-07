import type {
  HalfCourtZone,
  HexBinRecord,
  SeasonShotSplitData,
  ShotZone,
  ZoneSplitSummary,
} from "./schemas.js";

export type { HalfCourtZone, HexBinRecord, SeasonShotSplitData, ZoneSplitSummary };

// Shared by src/bake (writes season profiles) and src/web (draws them). Pure, deterministic, dependency-free.
// Coordinates are `x_legacy` / `y_legacy` tenths of a foot with the hoop at (0, 0).

export const BASELINE_VERSION = "v2-hex15-eb15" as const;
/** Hex center-to-vertex radius in tenths of a foot (1.5 ft). Flat-to-flat width is 15·√3 ≈ 25.98. */
export const HEX_RADIUS = 15;
/** Empirical Bayes prior strength `k`, in pseudo-attempts at the league expectation. */
export const EB_PRIOR_STRENGTH = 15;

export const HALF_COURT_ZONES = [
  "rim",
  "non_rim_paint",
  "midrange",
  "corner_3",
  "above_break_3",
] as const satisfies readonly HalfCourtZone[];

/** Only used when a league zone has 0 FGA (minimal test slates); mirrors `LEAGUE_AVG_ZONE_FG` in web templates. */
export const FALLBACK_LEAGUE_ZONE_FG: Record<HalfCourtZone, number> = {
  rim: 0.65,
  non_rim_paint: 0.43,
  midrange: 0.42,
  corner_3: 0.39,
  above_break_3: 0.36,
};

export const HEX_MAX_DRAW_RATIO = 0.92;
export const HEX_MIN_DRAW_RATIO = 0.34;
export const HEX_CAP_SHARE = 0.015;
export const HEX_CAP_MIN = 10;

const SQRT3 = Math.sqrt(3);

const noNegZero = (n: number) => (n === 0 ? 0 : n);

function assertFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) throw new RangeError(`non-finite ${label} (${value})`);
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be positive and finite (${value})`);
  }
}

// ---------- Lattice ----------

/**
 * Nearest pointy-top hex (axial `q`, `r`) via Red Blob Games cube rounding.
 * Computed on `|x|` and mirrored (cube `q ↔ s`) for `x < 0`, so the left and right sides of the court
 * bin identically even on exact edge ties and float noise.
 */
export function courtToAxial(xLegacy: number, yLegacy: number, radius = HEX_RADIUS): { q: number; r: number } {
  if (!Number.isFinite(xLegacy) || !Number.isFinite(yLegacy)) {
    throw new RangeError(`non-finite court coordinate (${xLegacy}, ${yLegacy})`);
  }
  assertPositiveFinite(radius, "radius");
  const ax = Math.abs(xLegacy);
  const qf = ((SQRT3 / 3) * ax - (1 / 3) * yLegacy) / radius;
  const rf = ((2 / 3) * yLegacy) / radius;
  const sf = -qf - rf;

  let qi = Math.round(qf);
  let ri = Math.round(rf);
  const si = Math.round(sf);
  const dq = Math.abs(qi - qf);
  const dr = Math.abs(ri - rf);
  const ds = Math.abs(si - sf);
  if (dq > dr && dq > ds) qi = -ri - si;
  else if (dr > ds) ri = -qi - si;
  // else s would be reset; q and r already stand.

  const q = xLegacy < 0 ? -qi - ri : qi;
  return { q: noNegZero(q), r: noNegZero(ri) };
}

export function axialToCourt(q: number, r: number, radius = HEX_RADIUS): { cx: number; cy: number } {
  assertFinite(q, "q");
  assertFinite(r, "r");
  assertPositiveFinite(radius, "radius");
  return { cx: noNegZero(radius * SQRT3 * (q + r / 2)), cy: noNegZero(radius * 1.5 * r) };
}

const round3 = (v: number) => noNegZero(Math.round(v * 1000) / 1000);

/** Relative pointy-top hexagon path centered at (0, 0), e.g. `<path transform="translate(cx,cy)" d={...} />`. */
export function hexagonPath(drawRadius: number): string {
  assertPositiveFinite(drawRadius, "drawRadius");
  const verts = Array.from({ length: 6 }, (_, i) => {
    const theta = (i * Math.PI) / 3;
    return [round3(drawRadius * Math.sin(theta)), round3(-drawRadius * Math.cos(theta))] as const;
  });
  let d = "";
  let px = 0;
  let py = 0;
  verts.forEach(([x, y], i) => {
    d += `${i === 0 ? "m" : "l"}${round3(x - px)},${round3(y - py)}`;
    px = x;
    py = y;
  });
  return `${d}z`;
}

export const hexBinKey = (q: number, r: number): string => `${q},${r}`;

// ---------- Binning ----------

export interface HexbinShotInput {
  xLegacy: number | null;
  yLegacy: number | null;
  zone: ShotZone;
  shotValue: 2 | 3;
  isMade: boolean;
}

const round4 = (v: number) => noNegZero(Math.round(v * 1e4) / 1e4);

const byRowThenCol = (a: HexBinRecord, b: HexBinRecord) => a.r - b.r || a.q - b.q;

const isHalfCourtZone = (zone: ShotZone): zone is HalfCourtZone => zone !== "heave" && zone !== "unknown";

type ZoneCounts = Pick<ZoneSplitSummary, "fga" | "fgm" | "pts">;

function summarizeZones(counts: Record<HalfCourtZone, ZoneCounts>): ZoneSplitSummary[] {
  const eligibleFga = HALF_COURT_ZONES.reduce((n, z) => n + counts[z].fga, 0);
  return HALF_COURT_ZONES.map((zone) => {
    const { fga, fgm, pts } = counts[zone];
    return {
      zone,
      fga,
      fgm,
      pts,
      share: eligibleFga > 0 ? fga / eligibleFga : null,
      fgPct: fga > 0 ? fgm / fga : null,
      pps: fga > 0 ? pts / fga : null,
    };
  });
}

const emptyZoneCounts = (): Record<HalfCourtZone, ZoneCounts> => ({
  rim: { fga: 0, fgm: 0, pts: 0 },
  non_rim_paint: { fga: 0, fgm: 0, pts: 0 },
  midrange: { fga: 0, fgm: 0, pts: 0 },
  corner_3: { fga: 0, fgm: 0, pts: 0 },
  above_break_3: { fga: 0, fgm: 0, pts: 0 },
});

/**
 * Bins one split's shots. `totalFga` / `totalFgm` / `totalPts` cover every FGA; heaves and shots with
 * an `unknown` zone or missing / non-finite coordinates are counted but kept out of zones and bins.
 */
export function binShots(
  shots: readonly HexbinShotInput[],
  leagueZonePriors: Record<HalfCourtZone, number>,
  radius = HEX_RADIUS,
): SeasonShotSplitData {
  assertPositiveFinite(radius, "radius");
  let totalFgm = 0;
  let totalPts = 0;
  let heaveCount = 0;
  let unknownCoordCount = 0;
  const zones = emptyZoneCounts();
  const bins = new Map<string, HexBinRecord>();

  for (const shot of shots) {
    const pts = shot.isMade ? shot.shotValue : 0;
    if (shot.isMade) totalFgm++;
    totalPts += pts;

    const { xLegacy: x, yLegacy: y, zone } = shot;
    if (zone === "heave") {
      heaveCount++;
      continue;
    }
    if (!isHalfCourtZone(zone) || x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
      unknownCoordCount++;
      continue;
    }

    const z = zones[zone];
    z.fga++;
    z.fgm += shot.isMade ? 1 : 0;
    z.pts += pts;

    const { q, r } = courtToAxial(x, y, radius);
    const key = hexBinKey(q, r);
    let bin = bins.get(key);
    if (!bin) {
      bin = { q, r, fga: 0, fgm: 0, pts: 0, twoFga: 0, threeFga: 0, expectedPts: 0 };
      bins.set(key, bin);
    }
    bin.fga++;
    bin.fgm += shot.isMade ? 1 : 0;
    bin.pts += pts;
    if (shot.shotValue === 3) bin.threeFga++;
    else bin.twoFga++;
    bin.expectedPts += shot.shotValue * leagueZonePriors[zone];
  }

  return {
    totalFga: shots.length,
    totalFgm,
    totalPts,
    heaveCount,
    unknownCoordCount,
    zones: summarizeZones(zones),
    bins: [...bins.values()].map((b) => ({ ...b, expectedPts: round4(b.expectedPts) })).sort(byRowThenCol),
  };
}

/** Additive per-`(q, r)` merge (traded players' team files). */
export function mergeHexBins(binLists: readonly (readonly HexBinRecord[])[]): HexBinRecord[] {
  const merged = new Map<string, HexBinRecord>();
  for (const list of binLists) {
    for (const b of list) {
      const q = noNegZero(b.q);
      const r = noNegZero(b.r);
      const key = hexBinKey(q, r);
      const m = merged.get(key);
      if (!m) {
        merged.set(key, { ...b, q, r });
        continue;
      }
      m.fga += b.fga;
      m.fgm += b.fgm;
      m.pts += b.pts;
      m.twoFga += b.twoFga;
      m.threeFga += b.threeFga;
      m.expectedPts += b.expectedPts;
    }
  }
  return [...merged.values()].map((b) => ({ ...b, expectedPts: round4(b.expectedPts) })).sort(byRowThenCol);
}

/** Merges whole split payloads; zone `share` / `fgPct` / `pps` are recomputed from the summed counts. */
export function mergeZoneSplits(splitLists: readonly SeasonShotSplitData[]): SeasonShotSplitData {
  const zones = emptyZoneCounts();
  let totalFga = 0;
  let totalFgm = 0;
  let totalPts = 0;
  let heaveCount = 0;
  let unknownCoordCount = 0;
  for (const split of splitLists) {
    totalFga += split.totalFga;
    totalFgm += split.totalFgm;
    totalPts += split.totalPts;
    heaveCount += split.heaveCount;
    unknownCoordCount += split.unknownCoordCount;
    for (const z of split.zones) {
      const acc = zones[z.zone];
      acc.fga += z.fga;
      acc.fgm += z.fgm;
      acc.pts += z.pts;
    }
  }
  return {
    totalFga,
    totalFgm,
    totalPts,
    heaveCount,
    unknownCoordCount,
    zones: summarizeZones(zones),
    bins: mergeHexBins(splitLists.map((s) => s.bins)),
  };
}

// ---------- Empirical Bayes display metrics ----------

export interface HexBinEvaluation {
  rawFgPct: number;
  rawPps: number;
  expectedPps: number;
  /** `(pts − expectedPts) / (fga + k)`: the delta shrunk toward 0 by `k` pseudo-attempts at league expectation. */
  shrunkDeltaPps: number;
  shrunkPps: number;
  /** eFG% delta: PPS / 2. */
  shrunkDeltaEfg: number;
  /** `fga / (fga + k)`. */
  shrinkageWeight: number;
}

export function evaluateHexBin(bin: HexBinRecord, priorStrength = EB_PRIOR_STRENGTH): HexBinEvaluation {
  if (!Number.isFinite(priorStrength) || priorStrength < 0) {
    throw new RangeError(`priorStrength must be non-negative and finite (${priorStrength})`);
  }
  const expectedPps = bin.fga > 0 ? bin.expectedPts / bin.fga : 0;
  const denom = bin.fga + priorStrength;
  const shrunkDeltaPps = denom > 0 ? (bin.pts - bin.expectedPts) / denom : 0;
  return {
    rawFgPct: bin.fga > 0 ? bin.fgm / bin.fga : 0,
    rawPps: bin.fga > 0 ? bin.pts / bin.fga : 0,
    expectedPps,
    shrunkDeltaPps,
    shrunkPps: expectedPps + shrunkDeltaPps,
    shrunkDeltaEfg: shrunkDeltaPps / 2,
    shrinkageWeight: denom > 0 ? bin.fga / denom : 0,
  };
}

/** Area-proportional draw radius, capped so a rim-dominant hex cannot swamp the scale. */
export function hexDrawRadius(fga: number, totalHalfCourtFga: number, radius = HEX_RADIUS): number {
  assertPositiveFinite(radius, "radius");
  const safeFga = Number.isFinite(fga) ? Math.max(fga, 0) : 0;
  const safeTotal = Number.isFinite(totalHalfCourtFga) ? Math.max(totalHalfCourtFga, 0) : 0;
  const maxR = radius * HEX_MAX_DRAW_RATIO;
  const minR = radius * HEX_MIN_DRAW_RATIO;
  const nCap = Math.max(HEX_CAP_MIN, Math.round(HEX_CAP_SHARE * safeTotal));
  const raw = maxR * Math.sqrt(Math.min(safeFga, nCap) / nCap);
  return Math.min(Math.max(raw, minR), maxR);
}
