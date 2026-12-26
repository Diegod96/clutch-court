import { useEffect, useMemo, useRef } from "react";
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
  metric === "pps" ? `${formatSigned(deltaPps, 3)} ΔPPS` : `${formatSigned((deltaPps / 2) * 100, 1)} pp ΔeFG`;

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

  const timer = useRef<number | undefined>(undefined);
  const warmUntil = useRef(0);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const leave = () => {
    cancel();
    if (hovered) warmUntil.current = Date.now() + 450;
    onHover(null);
  };
  const preview = (key: string) => {
    cancel();
    if (Date.now() < warmUntil.current) onHover(key);
    else timer.current = window.setTimeout(() => onHover(key), 300);
  };
  const toggle = (key: string) => {
    leave();
    onSelect(key === selectedKey ? null : key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      leave();
      if (!hovered) onSelect(null);
    }
  };

  const capFga = Math.max(HEX_CAP_MIN, Math.round(HEX_CAP_SHARE * totalHalfCourtFga));
  const sizeSteps = [
    { label: "Low", r: HEX_RADIUS * HEX_MIN_DRAW_RATIO },
    { label: "Med", r: hexDrawRadius(Math.max(1, Math.round(capFga / 3)), totalHalfCourtFga) },
    { label: "High", r: HEX_RADIUS * HEX_MAX_DRAW_RATIO },
  ];
  const legendLabels =
    metric === "pps" ? { lo: "-0.25", hi: "+0.25 ΔPPS" } : { lo: "-12.5 pp", hi: "+12.5 pp ΔeFG%" };
  const gradient = `linear-gradient(to right, ${HEX_DELTA_RANGE.join(", ")})`;

  return (
    <div className="flex flex-col gap-2" data-testid="hexbin-court" onKeyDown={onKeyDown}>
      <svg
        viewBox="0 0 500 470"
        role="group"
        aria-label={label}
        className="mx-auto block h-auto max-h-[32rem] w-full rounded-lg bg-zinc-950"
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
                aria-label={`Hex ${bin.q},${bin.r}: ${bin.fgm} of ${bin.fga} (${formatPct(evaluation.rawFgPct)}), ${metricText(metric, evaluation.shrunkDeltaPps)} vs all-period sample`}
                data-testid={`hex-bin-${bin.q}-${bin.r}`}
                data-fga={bin.fga}
                className="cursor-pointer outline-none transition-[stroke] focus-visible:stroke-[#38bdf8] focus-visible:[stroke-width:2.5]"
                onMouseEnter={() => preview(key)}
                onMouseLeave={leave}
                onFocus={() => { cancel(); onHover(key); }}
                onBlur={leave}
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
      {visible.length > 0 && (
        <div data-testid="hex-preview" className="min-h-10 text-xs tabular-nums text-zinc-300" aria-live="polite">
          {hovered
            ? `Hex ${hovered.bin.q},${hovered.bin.r} · ${hovered.bin.fga} FGA · ${metricText(metric, hovered.evaluation.shrunkDeltaPps)}`
            : selected ? `Pinned · hex ${selected.bin.q},${selected.bin.r} · ${selected.bin.fgm}/${selected.bin.fga} FG`
              : "Choose a hex on the court or browse the list to pin its stats."}
        </div>
      )}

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
      {visible.length > 0 && (
        <details>
          <summary className="min-h-11 py-3 text-sm text-amber-300">Browse hexes ({visible.length})</summary>
          <div className="scrollbar-thin max-h-56 overflow-y-auto" role="toolbar" aria-label="Hexes" aria-orientation="vertical"
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
              const row = event.target as HTMLButtonElement;
              const target = event.key === "ArrowDown" ? row.nextElementSibling : event.key === "ArrowUp" ? row.previousElementSibling
                : event.key === "Home" ? event.currentTarget.firstElementChild : event.key === "End" ? event.currentTarget.lastElementChild : null;
              if (target instanceof HTMLButtonElement) {
                event.preventDefault();
                target.focus();
              }
            }}>
            {visible.map(({ key, bin, evaluation }) => (
              <button type="button" key={key} data-hex={key} aria-pressed={key === selectedKey}
                className="block min-h-11 w-full border-t border-zinc-700 px-2 text-left text-sm tabular-nums focus-visible:-outline-offset-2 aria-pressed:bg-zinc-800"
                tabIndex={key === (selected?.key ?? visible[0]?.key) ? 0 : -1}
                onFocus={() => onHover(key)} onBlur={leave} onClick={() => toggle(key)}>
                Hex {bin.q},{bin.r} · {bin.fgm} of {bin.fga} · {metricText(metric, evaluation.shrunkDeltaPps)}
              </button>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
