import { useMemo } from "react";
import type { JSX, KeyboardEvent } from "react";
import { scaleLinear } from "d3-scale";
import {
  axialToCourt,
  EB_PRIOR_STRENGTH,
  evaluateHexBin,
  HEX_CAP_MIN,
  HEX_CAP_SHARE,
  HEX_MAX_DRAW_RATIO,
  HEX_MIN_DRAW_RATIO,
  HEX_RADIUS,
  hexagonPath,
  hexBinKey,
  hexDrawRadius,
  type HexBinRecord,
} from "../../shared/hexbin.js";
import type { ShotExplorerMetric } from "../../shared/schemas.js";
import { formatPct, formatSigned } from "../data/templates.js";
import { moveChartFocus } from "./moveChartFocus.js";
import { CourtLines, HOOP_X, HOOP_Y } from "./HalfCourtSvg.js";

/** Shrunk ΔPPS stops: Cold Sky → Blue → Neutral Zinc-600 → Amber → Hot Orange (colorblind-safe on a dark canvas). */
export const HEX_DELTA_DOMAIN = [-0.25, -0.12, 0, 0.12, 0.25] as const;
export const HEX_DELTA_RANGE = ["#38bdf8", "#3b82f6", "#52525b", "#f59e0b", "#f97316"] as const;

const hexScale = scaleLinear<string>().domain([...HEX_DELTA_DOMAIN]).range([...HEX_DELTA_RANGE]).clamp(true);

/** Fill for an EB-shrunk ΔPPS (ΔeFG% = ΔPPS / 2 shares the same scale). Positive is warm, negative is cool. */
export function hexDeltaColor(shrunkDeltaPps: number): string {
  return hexScale(Number.isFinite(shrunkDeltaPps) ? shrunkDeltaPps : 0);
}

const GUTTER = "#18181b";
const SELECTED = "#f8fafc";
const FOCUS = "#38bdf8";

export interface HexbinCourtSvgProps {
  bins: readonly HexBinRecord[];
  metric: ShotExplorerMetric;
  minFga: number;
  /** `hexBinKey(q, r)` of the pinned hex. */
  selectedKey: string | null;
  hoveredKey: string | null;
  onHover: (key: string | null) => void;
  onSelect: (key: string | null) => void;
  heaveCount: number;
  unknownCoordCount: number;
  label: string;
}

const metricText = (metric: ShotExplorerMetric, deltaPps: number) =>
  metric === "pps" ? `${formatSigned(deltaPps, 3)} ΔPPS` : `${formatSigned((deltaPps / 2) * 100, 1)}% ΔeFG`;

export function HexbinCourtSvg(props: HexbinCourtSvgProps): JSX.Element {
  const { bins, metric, minFga, selectedKey, hoveredKey, onHover, onSelect, heaveCount, unknownCoordCount, label } = props;

  /** Sizes stay relative to the whole half-court sample, so filtering never inflates the remaining hexes. */
  const totalHalfCourtFga = useMemo(() => bins.reduce((n, b) => n + b.fga, 0), [bins]);
  const visible = useMemo(
    () =>
      bins
        .filter((b) => b.fga >= minFga)
        .map((bin) => {
          const key = hexBinKey(bin.q, bin.r);
          const { cx, cy } = axialToCourt(bin.q, bin.r);
          return {
            bin,
            key,
            x: HOOP_X + cx,
            y: HOOP_Y + cy,
            d: hexagonPath(hexDrawRadius(bin.fga, totalHalfCourtFga)),
            evaluation: evaluateHexBin(bin),
          };
        }),
    [bins, minFga, totalHalfCourtFga],
  );
  const selected = visible.find((v) => v.key === selectedKey);
  const hovered = visible.find((v) => v.key === hoveredKey && v.key !== selectedKey);

  const toggle = (key: string) => {
    if (key === selectedKey) onHover(null);
    onSelect(key === selectedKey ? null : key);
  };
  const onKeyDown = (event: KeyboardEvent<SVGElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onSelect(null);
      onHover(null);
    }
  };

  const capFga = Math.max(HEX_CAP_MIN, Math.round(HEX_CAP_SHARE * totalHalfCourtFga));
  const sizeSteps = [
    { label: "Low", r: HEX_RADIUS * HEX_MIN_DRAW_RATIO },
    { label: "Med", r: hexDrawRadius(Math.max(1, Math.round(capFga / 3)), totalHalfCourtFga) },
    { label: "High", r: HEX_RADIUS * HEX_MAX_DRAW_RATIO },
  ];
  const legendLabels =
    metric === "pps" ? { lo: "-0.25", hi: "+0.25 ΔPPS" } : { lo: "-12.5%", hi: "+12.5% ΔeFG%" };
  const gradient = `linear-gradient(to right, ${HEX_DELTA_RANGE.join(", ")})`;

  return (
    <div className="flex flex-col gap-2" data-testid="hexbin-court">
      <svg
        viewBox="0 0 500 470"
        role="group"
        aria-label={label}
        className="mx-auto block h-auto max-h-[32rem] w-full rounded-lg bg-zinc-950"
        onKeyDown={onKeyDown}
        onMouseLeave={() => onHover(null)}
      >
        <rect x={0} y={0} width={500} height={470} className="fill-zinc-950" />
        <g data-testid="hex-layer">
          {visible.map(({ bin, key, x, y, d, evaluation }) => {
            const isSelected = key === selectedKey;
            return (
              <path
                key={key}
                d={d}
                transform={`translate(${x},${y})`}
                fill={hexDeltaColor(evaluation.shrunkDeltaPps)}
                stroke={isSelected ? SELECTED : GUTTER}
                strokeWidth={isSelected ? 2.5 : 1.2}
                tabIndex={key === (selected?.key ?? visible[0]?.key) ? 0 : -1}
                role="button"
                aria-pressed={isSelected}
                aria-label={`Hex ${bin.q},${bin.r}: ${bin.fgm} of ${bin.fga} (${formatPct(evaluation.rawFgPct)}), ${metricText(metric, evaluation.shrunkDeltaPps)} vs league`}
                data-testid={`hex-bin-${bin.q}-${bin.r}`}
                data-fga={bin.fga}
                className="cursor-pointer outline-none transition-[stroke] focus-visible:stroke-[#38bdf8] focus-visible:[stroke-width:2.5]"
                onMouseEnter={() => onHover(key)}
                onFocus={() => onHover(key)}
                onBlur={() => onHover(null)}
                onClick={() => toggle(key)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    toggle(key);
                  } else moveChartFocus(event);
                }}
              />
            );
          })}
        </g>
        <g className="pointer-events-none opacity-65">
          <CourtLines />
        </g>
        <g className="pointer-events-none" fill="none">
          {hovered && (
            <path d={hovered.d} transform={`translate(${hovered.x},${hovered.y})`} stroke={FOCUS} strokeWidth={2} />
          )}
          {selected && (
            <path d={selected.d} transform={`translate(${selected.x},${selected.y})`} stroke={SELECTED} strokeWidth={2.5} />
          )}
        </g>
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[11px] text-zinc-400">
        <div className="flex flex-wrap items-center gap-2" data-testid="hex-color-legend">
          <span className="font-mono tabular-nums">{legendLabels.lo}</span>
          <span className="h-2 w-20 rounded-full sm:w-28" style={{ backgroundImage: gradient }} aria-hidden="true" />
          <span className="font-mono tabular-nums">{legendLabels.hi}</span>
          <span className="rounded border border-zinc-700 px-1.5 py-0.5 font-mono text-zinc-300">EB k={EB_PRIOR_STRENGTH}</span>
        </div>
        <div className="flex items-center gap-2" data-testid="hex-size-legend">
          {sizeSteps.map((s) => (
            <span key={s.label} className="flex items-center gap-1">
              <svg viewBox="-15 -15 30 30" className="size-4" aria-hidden="true">
                <path d={hexagonPath(s.r)} className="fill-zinc-500" />
              </svg>
              {s.label}
            </span>
          ))}
          <span className="text-zinc-500">FGA</span>
        </div>
        <div className="flex items-center gap-1.5">
          {heaveCount > 0 && (
            <span
              data-testid="hex-heave-chip"
              title="Backcourt heaves are excluded from hexes and zones"
              className="rounded border border-dashed border-zinc-600 px-1.5 py-0.5"
            >
              Heaves {heaveCount}
            </span>
          )}
          {unknownCoordCount > 0 && (
            <span
              data-testid="hex-unknown-chip"
              title="Shots with missing upstream coordinates are not binned"
              className="rounded border border-dashed border-zinc-600 px-1.5 py-0.5"
            >
              Unknown coords {unknownCoordCount}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
