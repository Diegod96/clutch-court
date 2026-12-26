import { useMemo } from "react";
import type { JSX } from "react";
import { scaleLinear } from "d3-scale";
import type { BakedShot, FindingId } from "../../shared/schemas.js";
import { HALF_COURT_ZONES, ZONE_LABELS, formatPct, summarizeShots } from "../data/templates.js";
import type { HalfCourtZone, ShotSummary } from "../data/templates.js";

export interface ShotDietSlopeProps {
  q1ToQ3Shots: readonly BakedShot[];
  activeWindowShots: readonly BakedShot[];
  activeWindowLabel: string;
  activeClaim: FindingId | undefined;
}

/** §4.4 rule 3: below this many eligible half-court FGA a column shows counts, never percentages. */
const SMALL_SAMPLE_FGA = 8;

const W = 360;
const H = 190;
const TOP = 16;
const BOTTOM = H - 28;
const X_LEFT = 108;
const X_RIGHT = W - 108;
const LABEL_GAP = 12;

const ZONE_STROKE: Record<HalfCourtZone, string> = {
  rim: "stroke-sky-400",
  non_rim_paint: "stroke-indigo-300",
  midrange: "stroke-amber-400",
  corner_3: "stroke-emerald-400",
  above_break_3: "stroke-fuchsia-300",
};
const ZONE_FILL: Record<HalfCourtZone, string> = {
  rim: "fill-sky-400",
  non_rim_paint: "fill-indigo-300",
  midrange: "fill-amber-400",
  corner_3: "fill-emerald-400",
  above_break_3: "fill-fuchsia-300",
};

function emphasizedZones(claim: FindingId | undefined): ReadonlySet<HalfCourtZone> {
  if (claim === "rim_share_drop" || claim === "midrange_surge") return new Set<HalfCourtZone>(["rim", "midrange"]);
  if (claim === "three_point_cold_spell") return new Set<HalfCourtZone>(["corner_3", "above_break_3"]);
  return new Set<HalfCourtZone>();
}

interface Label {
  zone: HalfCourtZone;
  y: number;
}

/** Nudges labels apart so none sit closer than `gap`, staying inside [lo, hi]. */
function relax(items: Label[], gap: number, lo: number, hi: number): Map<HalfCourtZone, number> {
  const sorted = [...items].sort((a, b) => a.y - b.y);
  for (let iter = 0; iter < 20; iter++) {
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1];
      const b = sorted[i];
      if (!a || !b) continue;
      const overlap = b.y - a.y;
      if (overlap < gap) {
        const shift = (gap - overlap) / 2;
        a.y -= shift;
        b.y += shift;
      }
    }
    for (const item of sorted) item.y = Math.min(hi, Math.max(lo, item.y));
  }
  return new Map(sorted.map((l) => [l.zone, l.y]));
}

function columnLabel(summary: ShotSummary, zone: HalfCourtZone, small: boolean): string {
  const tally = summary.zones[zone];
  return small ? `${tally.fgm}/${tally.fga}` : formatPct(tally.share, 0);
}

export function ShotDietSlope(props: ShotDietSlopeProps): JSX.Element {
  const { q1ToQ3Shots, activeWindowShots, activeWindowLabel, activeClaim } = props;
  const q1Summary = useMemo(() => summarizeShots(q1ToQ3Shots), [q1ToQ3Shots]);
  const winSummary = useMemo(() => summarizeShots(activeWindowShots), [activeWindowShots]);
  const q1Small = q1Summary.eligibleHalfCourtFga < SMALL_SAMPLE_FGA;
  const winSmall = winSummary.eligibleHalfCourtFga < SMALL_SAMPLE_FGA;
  const emph = emphasizedZones(activeClaim);

  const maxShare = Math.max(
    0.5,
    ...HALF_COURT_ZONES.map((z) => q1Summary.zones[z].share ?? 0),
    ...HALF_COURT_ZONES.map((z) => winSummary.zones[z].share ?? 0),
  );
  const y = scaleLinear().domain([0, maxShare]).range([BOTTOM, TOP]).nice();

  const leftY = relax(
    HALF_COURT_ZONES.map((zone) => ({ zone, y: y(q1Summary.zones[zone].share ?? 0) })),
    LABEL_GAP,
    TOP,
    BOTTOM,
  );
  const rightY = relax(
    HALF_COURT_ZONES.map((zone) => ({ zone, y: y(winSummary.zones[zone].share ?? 0) })),
    LABEL_GAP,
    TOP,
    BOTTOM,
  );

  return (
    <section className="card p-3 sm:p-4">
      <header className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-zinc-100">Shot Diet · share of FGA</h2>
        <span className="text-xs text-zinc-400">Q1–Q3 → {activeWindowLabel}</span>
      </header>
      <ul className="sr-only" aria-label="Shot diet by zone, Q1–Q3 then selected window">
        {HALF_COURT_ZONES.map((zone) => (
          <li key={zone}>{ZONE_LABELS[zone].name} · {columnLabel(q1Summary, zone, q1Small)} to {columnLabel(winSummary, zone, winSmall)}</li>
        ))}
      </ul>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Shot diet slope chart, Q1–Q3 versus ${activeWindowLabel}`} className="block h-auto w-full">
        {[X_LEFT, X_RIGHT].map((x) => (
          <line key={x} x1={x} x2={x} y1={TOP - 6} y2={BOTTOM + 4} className="stroke-zinc-700" strokeWidth={1} />
        ))}
        {HALF_COURT_ZONES.map((zone) => {
          const a = q1Summary.zones[zone].share;
          const b = winSummary.zones[zone].share;
          const on = emph.has(zone);
          const dim = emph.size > 0 && !on;
          const opacity = dim ? 0.72 : 1;
          const ly = leftY.get(zone) ?? BOTTOM;
          const ry = rightY.get(zone) ?? BOTTOM;
          return (
            <g key={zone} data-zone={zone} data-emphasized={on ? "true" : undefined} opacity={opacity}>
              {a !== null && b !== null && (
                <line x1={X_LEFT} y1={y(a)} x2={X_RIGHT} y2={y(b)} className={`fill-none ${ZONE_STROKE[zone]}`} strokeWidth={on ? 3.2 : 1.8} />
              )}
              {a !== null && <circle cx={X_LEFT} cy={y(a)} r={on ? 3.8 : 2.8} className={ZONE_FILL[zone]} />}
              {b !== null && <circle cx={X_RIGHT} cy={y(b)} r={on ? 3.8 : 2.8} className={ZONE_FILL[zone]} />}
              <text x={X_LEFT - 8} y={ly + 3.5} textAnchor="end" className={`text-[10.5px] ${on ? "fill-zinc-100 font-semibold" : "fill-zinc-400"}`}>
                {ZONE_LABELS[zone].short}{" "}
                <tspan className="font-mono">{columnLabel(q1Summary, zone, q1Small)}</tspan>
              </text>
              <text x={X_RIGHT + 8} y={ry + 3.5} className={`text-[10.5px] ${on ? "fill-zinc-100 font-semibold" : "fill-zinc-400"}`}>
                <tspan className="font-mono">{columnLabel(winSummary, zone, winSmall)}</tspan> {ZONE_LABELS[zone].short}
              </text>
            </g>
          );
        })}
        <text x={X_LEFT} y={H - 8} textAnchor="middle" className="fill-zinc-400 text-[10.5px] font-semibold">
          Q1–Q3 · {q1Summary.eligibleHalfCourtFga} FGA
        </text>
        <text x={X_RIGHT} y={H - 8} textAnchor="middle" className="fill-zinc-400 text-[10.5px] font-semibold">
          Window · {winSummary.eligibleHalfCourtFga} FGA
        </text>
      </svg>
      {(q1Small || winSmall) && (
        <p data-testid="slope-small-sample-note" className="mt-1 text-[11px] text-amber-400/90">
          Counts only (&lt; {SMALL_SAMPLE_FGA} FGA) in {q1Small && winSmall ? "both columns" : q1Small ? "the Q1–Q3 column" : "the active window column"}. Showing makes and attempts.
        </p>
      )}
    </section>
  );
}
