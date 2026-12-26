import { useMemo } from "react";
import type { JSX } from "react";
import { scaleDiverging } from "d3-scale";
import { interpolateRdBu } from "d3-scale-chromatic";
import type { BakedShot, FoldedPlay } from "../../shared/schemas.js";
import {
  HALF_COURT_ZONES,
  ZONE_LABELS,
  formatClock,
  formatPct,
  formatPeriodLabel,
  formatSigned,
  summarizeShots,
} from "../data/templates.js";
import { moveChartFocus } from "./moveChartFocus.js";
import type { HalfCourtZone } from "../data/templates.js";

export interface HalfCourtSvgProps {
  shots: readonly BakedShot[];
  focusTeamTricode: string;
  windowLabel: string;
  activePlayActionNumber: number | null;
  citedActionNumbers: readonly number[];
  onSelectPlay: (actionNumber: number) => void;
  activePlayIsNonShot?: boolean;
  activePlay?: FoldedPlay;
  opponentTricode?: string;
  clutchActions?: ReadonlySet<number>;
  baselineLabel?: string;
  referenceZones?: readonly { zone: string; fga: number }[];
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
    leagueZoneFg,
    activePlay,
    clutchActions,
  } = props;
  const counted = useMemo(() => clutchActions ? shots.filter((s) => clutchActions.has(s.actionNumber)) : shots,
    [shots, clutchActions]);
  const summary = useMemo(() => summarizeShots(counted, undefined, leagueZoneFg), [counted, leagueZoneFg]);
  const cited = useMemo(() => new Set(citedActionNumbers), [citedActionNumbers]);
  const isMapped = (s: BakedShot): s is BakedShot & { xLegacy: number; yLegacy: number } =>
    s.zone !== "unknown" && s.xLegacy !== null && s.yLegacy !== null;
  const plotted = shots.filter(isMapped);
  const selected = shots.find((shot) => shot.actionNumber === activePlayActionNumber);
  const selectedMarker = selected && isMapped(selected) ? selected : undefined;
  const context = (s: BakedShot) => clutchActions && !clutchActions.has(s.actionNumber);
  const describe = (s: BakedShot) =>
    `#${s.actionNumber} · ${formatPeriodLabel(s.period)} ${formatClock(s.secondsRemaining)} · ${s.playerName} · ${s.isMade ? "Made" : "Missed"} ${s.shotValue}PT` +
    (s.zone === "unknown" ? "" : s.isHeave ? " · Heave (excluded)" : ` · ${ZONE_LABELS[s.zone].name}`) +
    (isMapped(s) ? "" : " · Location unavailable") + (context(s) ? " · Context only" : "");
  function selectionSummary() {
    if (selected) return describe(selected);
    if (activePlayIsNonShot || (activePlay && !activePlay.isFieldGoal)) {
      return `#${activePlayActionNumber} is a non-shot play. ${activePlay?.description ?? ""}`;
    }
    if (activePlay) {
      const reason = props.opponentTricode ? `${props.opponentTricode} shot outside the ${focusTeamTricode} chart` : "Shot data unavailable";
      return `#${activePlay.actionNumber} · ${activePlay.description} · ${reason}`;
    }
    if (plotted.length) return "Select a shot to see the player, time and result.";
    return shots.length ? "No shot locations available. Browse attempts below." : null;
  }

  return (
    <section className="card p-3 sm:p-4">
      <header className="mb-3">
        <h2 className="text-base font-semibold text-zinc-100">{focusTeamTricode} shot chart · {summary.totalFga} FGA</h2>
        <p className="mt-1 text-xs text-zinc-300">{windowLabel}</p>
        <p className="mt-1 text-xs text-zinc-300">
          {plotted.length} of {shots.length} window attempts mapped · {summary.eligibleHalfCourtFga} FGA in half-court zones.
          {shots.length > counted.length && ` ${shots.length - counted.length} context attempts excluded from clutch totals.`}
        </p>
        {counted.length === 0 && <p className="mt-1 text-sm">No {focusTeamTricode} {clutchActions ? "clutch " : ""}attempts in this window.</p>}
      </header>

      <svg
        viewBox="0 0 500 470"
        role="group"
        aria-label={`${focusTeamTricode} shot chart, ${windowLabel}`}
        aria-description={plotted.length ? "Use arrow keys to browse shots and Enter or Space to select a play." : undefined}
        className="mx-auto block h-auto max-h-96 w-full"
      >
        <rect x={0} y={0} width={500} height={470} className="fill-zinc-800/40" />
        <g pointerEvents="none">
          {HALF_COURT_ZONES.map((zone) => {
            const tally = summary.zones[zone];
            const hasReference = leagueZoneFg && (!props.referenceZones || props.referenceZones.some((z) => z.zone === zone && z.fga > 0));
            const delta = hasReference && tally.fga > 0 ? tally.deltaVsLeague : null;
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
                    (delta === null ? "" : ` · ${formatSigned(delta * 100, 1)} pp vs all plays`)}
                </title>
              </path>
            );
          })}
        </g>
        <CourtLines />

        <g>
          {plotted.map((shot) => {
            const cx = HOOP_X + shot.xLegacy;
            const rawY = HOOP_Y + shot.yLegacy;
            const cy = shot.isHeave ? Math.min(452, Math.max(10, rawY)) : Math.min(460, Math.max(10, rawY));
            const isActive = shot.actionNumber === activePlayActionNumber;
            const isCited = cited.has(shot.actionNumber);
            const label = describe(shot);
            return (
              <g
                key={shot.actionNumber}
                data-testid={`shot-marker-${shot.actionNumber}`}
                role="button"
                tabIndex={shot === (selectedMarker ?? plotted[0]) ? 0 : -1}
                opacity={context(shot) && !isActive ? 0.55 : 1}
                aria-label={label}
                aria-pressed={isActive}
                className="cursor-pointer focus-visible:outline-sky-300"
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSelectPlay(shot.actionNumber);
                  } else moveChartFocus(event);
                }}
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
        </g>
      </svg>

      <p data-testid="selected-shot" aria-live="polite" className="mt-3 text-center text-sm text-zinc-200">
        {selectionSummary()}
        {!selected && activePlay && clutchActions && !clutchActions.has(activePlay.actionNumber) && " · Context only"}
      </p>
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

      <p className="mt-2 text-center text-xs text-zinc-400">
        {leagueZoneFg ? `Zone FG% vs ${props.baselineLabel ?? "Published games"}. Red is higher, blue is lower. Zones without attempts in either group are unshaded.`
          : "Zone comparison unavailable. No comparison colors shown."}
      </p>
      <div className="mt-2 flex min-h-4 flex-wrap items-center justify-center gap-2 text-xs text-zinc-400">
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
      </div>
      {shots.length > 0 && (
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer py-3 text-amber-300">Browse {focusTeamTricode} attempts ({shots.length})</summary>
          <div className="max-h-64 overflow-y-auto">
            {shots.map((shot) => (
              <button key={shot.actionNumber} type="button" onClick={() => onSelectPlay(shot.actionNumber)}
                aria-pressed={shot === selected}
                className="block min-h-11 w-full border-t border-zinc-700 px-2 py-2 text-left aria-pressed:bg-sky-500/15">
                {describe(shot)}
              </button>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
