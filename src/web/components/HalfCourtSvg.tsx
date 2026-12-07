import { useMemo } from "react";
import type { JSX } from "react";
import { scaleDiverging } from "d3-scale";
import { interpolateRdBu } from "d3-scale-chromatic";
import type { BakedShot } from "../../shared/schemas.js";
import {
  HALF_COURT_ZONES,
  LEAGUE_AVG_ZONE_FG,
  ZONE_LABELS,
  formatClock,
  formatPct,
  formatPeriodLabel,
  formatSigned,
  summarizeShots,
} from "../data/templates.js";
import type { HalfCourtZone } from "../data/templates.js";

export interface HalfCourtSvgProps {
  shots: readonly BakedShot[];
  focusTeamTricode: string;
  windowLabel: string;
  activePlayActionNumber: number | null;
  citedActionNumbers: readonly number[];
  onSelectPlay: (actionNumber: number) => void;
  activePlayIsNonShot?: boolean;
  /** League zone FG% for the zone shading; defaults to the static fallback when season baselines are unavailable. */
  leagueZoneFg?: Record<HalfCourtZone, number>;
}

/** Court units (10 = 1 ft) of the hoop inside the shared 500×470 half-court viewBox. */
export const HOOP_X = 250;
export const HOOP_Y = 52.5;

const CHIP_LABEL: Record<HalfCourtZone, string> = {
  rim: "Rim",
  non_rim_paint: "Paint",
  midrange: "Mid",
  corner_3: "C3",
  above_break_3: "AB3",
};

/** Baked half-court zone regions in court units (10 = 1 ft, hoop at 250,52.5). */
const RIM_CIRCLE = `M210 ${HOOP_Y} A40 40 0 1 0 290 ${HOOP_Y} A40 40 0 1 0 210 ${HOOP_Y} Z`;
const PAINT_RECT = "M170 0 H330 V190 H170 Z";
const ARC_INTERIOR = "M30 0 V142 A237.5 237.5 0 0 0 470 142 V0 Z";
const ZONE_PATHS: Record<HalfCourtZone, string> = {
  rim: RIM_CIRCLE,
  non_rim_paint: `${PAINT_RECT} ${RIM_CIRCLE}`,
  midrange: `${ARC_INTERIOR} ${PAINT_RECT}`,
  corner_3: "M0 0 H30 V142 H0 Z M470 0 H500 V142 H470 Z",
  above_break_3: "M0 142 H30 A237.5 237.5 0 0 0 470 142 H500 V470 H0 Z",
};

/** `interpolateRdBu` runs red (0) → blue (1), so the domain is reversed: above league is warm, below is cool. */
export const zoneDeltaColor = scaleDiverging<string>([0.2, 0, -0.2], interpolateRdBu).clamp(true);

const xPath = (x: number, y: number, s: number) => `M${x - s} ${y - s} L${x + s} ${y + s} M${x + s} ${y - s} L${x - s} ${y + s}`;

export function CourtLines(): JSX.Element {
  const line = "fill-none stroke-zinc-500/60";
  return (
    <g pointerEvents="none" strokeWidth={2.2}>
      <rect x={1.5} y={1.5} width={497} height={467} className={line} />
      <rect x={170} y={0} width={160} height={190} className={line} />
      <path d="M190 190 A60 60 0 0 0 310 190" className={line} />
      <path d="M190 190 A60 60 0 0 1 310 190" className={line} strokeDasharray="8 7" />
      <path d="M210 40 V52.5 A40 40 0 0 0 290 52.5 V40" className={line} />
      <path d="M30 0 V142 A237.5 237.5 0 0 0 470 142 V0" className={line} />
      <path d="M190 470 A60 60 0 0 1 310 470" className={line} />
      <path d="M230 470 A20 20 0 0 1 270 470" className={line} />
      <path d="M220 40 H280" className="fill-none stroke-zinc-300/80" strokeWidth={3} />
      <path d="M250 40 V45" className={line} />
      <circle cx={HOOP_X} cy={HOOP_Y} r={7.5} className="fill-none stroke-amber-500" strokeWidth={2.4} />
    </g>
  );
}

export function HalfCourtSvg(props: HalfCourtSvgProps): JSX.Element {
  const {
    shots,
    focusTeamTricode,
    windowLabel,
    activePlayActionNumber,
    citedActionNumbers,
    onSelectPlay,
    activePlayIsNonShot,
    leagueZoneFg = LEAGUE_AVG_ZONE_FG,
  } = props;
  const summary = useMemo(() => summarizeShots(shots, undefined, leagueZoneFg), [shots, leagueZoneFg]);
  const cited = useMemo(() => new Set(citedActionNumbers), [citedActionNumbers]);
  const plotted = shots.filter((s) => s.zone !== "unknown");

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-3">
      <header className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-zinc-100">
          Half-Court · {focusTeamTricode}{" "}
          <span className="font-normal text-zinc-400">
            · {windowLabel} · {summary.eligibleHalfCourtFga} FGA
          </span>
        </h3>
        <span className="text-[10px] text-zinc-500">zone shade = FG% vs league</span>
      </header>

      <svg
        viewBox="0 0 500 470"
        role="img"
        aria-label={`${focusTeamTricode} shot chart, ${windowLabel}`}
        className="mx-auto block h-auto max-h-80 w-full"
      >
        <rect x={0} y={0} width={500} height={470} className="fill-zinc-800/40" />
        <g pointerEvents="none">
          {HALF_COURT_ZONES.map((zone) => {
            const tally = summary.zones[zone];
            const delta = tally.fga > 0 ? tally.deltaVsLeague : null;
            return (
              <path
                key={zone}
                d={ZONE_PATHS[zone]}
                fillRule="evenodd"
                fill={delta === null ? "transparent" : zoneDeltaColor(delta)}
                fillOpacity={0.22}
                data-zone={zone}
              >
                <title>
                  {`${ZONE_LABELS[zone].name}: ${tally.fgm}/${tally.fga}` +
                    (delta === null ? "" : ` · ${formatSigned(delta * 100, 1)} pts vs league`)}
                </title>
              </path>
            );
          })}
        </g>
        <CourtLines />

        {plotted.map((shot) => {
          const cx = HOOP_X + (shot.xLegacy ?? 0);
          const rawY = HOOP_Y + (shot.yLegacy ?? 0);
          const cy = shot.isHeave ? Math.min(452, Math.max(10, rawY)) : Math.min(460, Math.max(10, rawY));
          const isActive = shot.actionNumber === activePlayActionNumber;
          const isCited = cited.has(shot.actionNumber);
          const label = `#${shot.actionNumber} · ${formatPeriodLabel(shot.period)} ${formatClock(shot.secondsRemaining)} · ${shot.playerName} · ${
            shot.isHeave ? "Heave (excluded)" : ZONE_LABELS[shot.zone].name
          } · ${shot.isMade ? "Made" : "Missed"}`;
          return (
            <g
              key={shot.actionNumber}
              data-testid={`shot-marker-${shot.actionNumber}`}
              className="cursor-pointer"
              onClick={() => onSelectPlay(shot.actionNumber)}
            >
              <title>{label}</title>
              {isActive && (
                <circle cx={cx} cy={cy} r={19} className="fill-none stroke-sky-300" strokeWidth={2.5} strokeDasharray="5 4" />
              )}
              {isCited && <circle cx={cx} cy={cy} r={14} className="fill-none stroke-amber-400" strokeWidth={2.5} />}
              {shot.isHeave ? (
                <>
                  <path d={xPath(cx, cy, 7)} className="fill-none stroke-zinc-400" strokeWidth={2.5} strokeDasharray="3 2" />
                  <text x={cx + 12} y={cy + 4} className="fill-zinc-400 text-[13px] font-semibold tracking-wide">
                    HEAVE
                  </text>
                </>
              ) : shot.isMade ? (
                <circle cx={cx} cy={cy} r={8} className="fill-emerald-500/80 stroke-emerald-300" strokeWidth={1.5} />
              ) : (
                <path d={xPath(cx, cy, 7)} className="fill-none stroke-rose-400" strokeWidth={3} strokeLinecap="round" />
              )}
              <circle cx={cx} cy={cy} r={14} fill="transparent" />
            </g>
          );
        })}
      </svg>

      <div className="mt-2 flex flex-wrap items-center justify-center gap-1.5">
        {HALF_COURT_ZONES.map((zone) => {
          const tally = summary.zones[zone];
          return (
            <span
              key={zone}
              data-testid={`zone-chip-${zone}`}
              title={`${ZONE_LABELS[zone].name} · FG ${formatPct(tally.fgPct, 0)}`}
              className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-400"
            >
              {CHIP_LABEL[zone]}{" "}
              <b className="font-mono font-semibold tabular-nums text-zinc-100">
                {tally.fgm}/{tally.fga}
              </b>
            </span>
          );
        })}
        {summary.excludedHeaveCount > 0 && (
          <span
            data-testid="heave-badge"
            title="Backcourt heaves are excluded from zone math"
            className="rounded border border-dashed border-zinc-600 px-1.5 py-0.5 text-[11px] text-zinc-400"
          >
            +{summary.excludedHeaveCount} heave excl.
          </span>
        )}
        {summary.unknownCoordCount > 0 && (
          <span
            title="Shots with missing upstream coordinates are not plotted"
            className="rounded border border-dashed border-zinc-600 px-1.5 py-0.5 text-[11px] text-zinc-400"
          >
            +{summary.unknownCoordCount} unknown coord
          </span>
        )}
      </div>

      <div className="mt-1.5 flex min-h-4 justify-center text-[11px] text-zinc-400">
        {activePlayIsNonShot && activePlayActionNumber !== null ? (
          <span>#{activePlayActionNumber} is a non-shot play — shown on the timeline and play list</span>
        ) : (
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <span className="inline-block size-2 rounded-full bg-emerald-500" /> made
            </span>
            <span className="flex items-center gap-1">
              <span className="font-bold text-rose-400">×</span> miss
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block size-2.5 rounded-full border-2 border-amber-400" /> cited
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block size-2.5 rounded-full border-2 border-dashed border-sky-300" /> selected
            </span>
          </span>
        )}
      </div>
    </section>
  );
}
