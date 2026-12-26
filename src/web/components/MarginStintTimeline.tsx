import { useLayoutEffect, useId, useMemo, useRef } from "react";
import type { JSX, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import type { FoldedPlay, GameBundle, Stint } from "../../shared/schemas.js";
import { snapPointerEnd, snapPointerStart, stepHandleByClockGroup, stepHandleByEvent } from "../../shared/window.js";
import { formatClock, formatPeriodLabel, formatSigned } from "../data/templates.js";
import { clutchRule } from "../data/shotReference.js";
import { moveChartFocus } from "./moveChartFocus.js";

export type TimelinePreset = "full_q4" | "collapse" | "clutch";

export interface MarginStintTimelineProps {
  bundle: GameBundle;
  range: readonly [number, number]; // inclusive [startIdx, endIdx] into bundle.plays
  activePlayActionNumber: number | null;
  citedActionNumbers: readonly number[];
  selectedStintKey: string | null;
  onRangeChange: (nextRange: readonly [number, number]) => void;
  onSelectPlay: (actionNumber: number) => void;
  onSelectStint: (stintKey: string | null) => void;
  onApplyPreset: (preset: TimelinePreset) => void;
  jump: number;
  clutchActions: ReadonlySet<number>;
  activePreset: TimelinePreset | "custom";
}

/** Stable key for a stint, used by `selectedStintKey` / `onSelectStint`. */
export function getStintKey(stint: Pick<Stint, "teamId" | "period" | "startActionNumber" | "endActionNumber">): string {
  return `${stint.teamId}:${stint.period}:${stint.startActionNumber}-${stint.endActionNumber}`;
}

// ---------- Geometry (viewBox units) ----------

const W = 960;
const L = 44;
const R = 18;
const PILL_Y = 2;
const BRACKET_Y = 24;
const PLOT_TOP = 36;
const PLOT_BOTTOM = 158;
const GANTT_TOP = 172;
const LANE_H = 15;
const LANE_STEP = 19;
const MAX_LANES = 4;
const Q4_SECONDS = 720;
const OT_SECONDS = 300;
const CLUTCH_SECONDS = 300;

type Handle = "start" | "end";

interface PeriodSpan {
  period: number;
  t0: number;
  len: number;
}

interface StintBar {
  key: string;
  stint: Stint;
  x0: number;
  width: number;
  lane: number;
  label: string;
}

interface TimelineModel {
  tlStart: number;
  tlEnd: number;
  totalSec: number;
  periods: PeriodSpan[];
  /** x per play index; plays before Q4 sit at the left edge. Monotonic non-decreasing. */
  xs: Float64Array;
  /** Focus-team margin after each play (index-aligned with `plays`). */
  margins: Int32Array;
  openMargin: number;
  idxByAction: Map<number, number>;
  focusTeamId: number;
  yLo: number;
  yHi: number;
  yTicks: number[];
  linePath: string;
  areaPath: string;
  stintBars: StintBar[];
  laneCount: number;
  playerNames: Map<number, string>;
}

const xOfT = (t: number, totalSec: number) => L + (t / totalSec) * (W - L - R);

function niceStep(span: number): number {
  const raw = span / 4;
  for (const s of [1, 2, 5, 10, 20]) if (raw <= s) return s;
  return 25;
}

function buildModel(bundle: GameBundle): TimelineModel | null {
  const plays = bundle.plays;
  const tlStart = plays.findIndex((p) => p.period >= 4);
  if (tlStart === -1) return null;
  const tlEnd = plays.length - 1;

  const focusTeamId = bundle.collapseWindow.loserTeamId;
  const focusIsHome = focusTeamId === bundle.home.teamId;
  const marginOf = (home: number, away: number) => (focusIsHome ? home - away : away - home);

  const periods: PeriodSpan[] = [];
  const spanByPeriod = new Map<number, PeriodSpan>();
  let total = 0;
  for (let i = tlStart; i <= tlEnd; i++) {
    const p = plays[i];
    if (!p || spanByPeriod.has(p.period)) continue;
    const span = { period: p.period, t0: total, len: p.period <= 4 ? Q4_SECONDS : OT_SECONDS };
    spanByPeriod.set(p.period, span);
    periods.push(span);
    total += span.len;
  }

  const xs = new Float64Array(plays.length);
  const margins = new Int32Array(plays.length);
  const idxByAction = new Map<number, number>();
  const playerNames = new Map<number, string>();
  const first = plays[tlStart];
  const openMargin = first ? marginOf(first.preScoreHome, first.preScoreAway) : 0;
  let lo = Math.min(0, openMargin);
  let hi = Math.max(0, openMargin);
  let lastX = L;
  plays.forEach((p, i) => {
    idxByAction.set(p.actionNumber, i);
    if (p.personId !== null && p.playerName) playerNames.set(p.personId, p.playerName);
    const m = marginOf(p.postScoreHome, p.postScoreAway);
    margins[i] = m;
    if (i < tlStart) {
      xs[i] = L;
      return;
    }
    const span = spanByPeriod.get(p.period);
    const x = span ? xOfT(span.t0 + (span.len - Math.min(span.len, p.secondsRemaining)), total) : lastX;
    lastX = Math.max(lastX, x);
    xs[i] = lastX;
    if (m < lo) lo = m;
    if (m > hi) hi = m;
  });
  for (const s of bundle.shots) if (!playerNames.has(s.personId)) playerNames.set(s.personId, s.playerName);

  const yLo = lo - 2;
  const yHi = hi + 2;
  const step = niceStep(yHi - yLo);
  const yTicks: number[] = [];
  for (let v = Math.ceil(yLo / step) * step; v <= yHi; v += step) yTicks.push(v);
  const y = (m: number) => PLOT_TOP + ((yHi - m) / (yHi - yLo)) * (PLOT_BOTTOM - PLOT_TOP);

  let linePath = `M${L} ${y(openMargin).toFixed(1)}`;
  for (let i = tlStart; i <= tlEnd; i++) {
    linePath += ` H${(xs[i] ?? L).toFixed(1)} V${y(margins[i] ?? 0).toFixed(1)}`;
  }
  linePath += ` H${W - R}`;
  const areaPath = `${linePath} V${y(0).toFixed(1)} H${L} Z`;

  // Team-5 stints for the focus team, clipped to Q4+OT, packed into non-overlapping lanes (label width included).
  const laneEnds: number[] = [];
  const stintBars: StintBar[] = [];
  const focusStints = bundle.stints
    .filter((s) => s.teamId === focusTeamId && s.period >= 4)
    .map((s) => ({ s, i0: idxByAction.get(s.startActionNumber), i1: idxByAction.get(s.endActionNumber) }))
    .filter((v): v is { s: Stint; i0: number; i1: number } => v.i0 !== undefined && v.i1 !== undefined)
    .sort((a, b) => a.i0 - b.i0);
  for (const { s, i0, i1 } of focusStints) {
    const x0 = xs[Math.min(i0, i1)] ?? L;
    const x1 = xs[Math.max(i0, i1)] ?? x0;
    const width = Math.max(3, x1 - x0);
    const label = s.verified
      ? `${s.stintOffPoss} poss · ${formatSigned(s.stintPlusMinus, 0)}`
      : "⚠ Unverified lineup gap";
    const needEnd = Math.max(x0 + width, x0 + label.length * 5.8 + 10) + 4;
    let lane = laneEnds.findIndex((end) => end <= x0);
    if (lane === -1) {
      if (laneEnds.length < MAX_LANES) {
        lane = laneEnds.length;
        laneEnds.push(0);
      } else {
        lane = laneEnds.reduce((best, end, i) => (end < (laneEnds[best] ?? Infinity) ? i : best), 0);
      }
    }
    laneEnds[lane] = Math.max(laneEnds[lane] ?? 0, needEnd);
    stintBars.push({ key: getStintKey(s), stint: s, x0, width, lane, label });
  }

  return {
    tlStart,
    tlEnd,
    totalSec: total,
    periods,
    xs,
    margins,
    openMargin,
    idxByAction,
    focusTeamId,
    yLo,
    yHi,
    yTicks,
    linePath,
    areaPath,
    stintBars,
    laneCount: Math.max(1, laneEnds.length),
    playerNames,
  };
}

/** Nearest timeline index to viewBox x; binary search over the monotonic `xs`. No allocations. */
function nearestIdx(xs: Float64Array, lo: number, hi: number, x: number): number {
  let a = lo;
  let b = hi;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if ((xs[mid] ?? 0) < x) a = mid + 1;
    else b = mid;
  }
  if (a > lo && Math.abs((xs[a - 1] ?? 0) - x) <= Math.abs((xs[a] ?? 0) - x)) return a - 1;
  return a;
}

const clampIdx = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

const playValueText = (p: FoldedPlay) => `#${p.actionNumber} · ${formatPeriodLabel(p.period)} ${formatClock(p.secondsRemaining)}`;

const PRESETS: readonly { preset: TimelinePreset; label: string; testId: string }[] = [
  { preset: "full_q4", label: "Full Q4", testId: "preset-full-q4" },
  { preset: "collapse", label: "Collapse Window", testId: "preset-collapse" },
  { preset: "clutch", label: "Clutch", testId: "preset-clutch" },
];

export function MarginStintTimeline(props: MarginStintTimelineProps): JSX.Element {
  const {
    bundle,
    range,
    activePlayActionNumber,
    citedActionNumbers,
    selectedStintKey,
    onRangeChange,
    onSelectPlay,
    onSelectStint,
    onApplyPreset,
    activePreset,
  } = props;
  const plays = bundle.plays;
  const cw = bundle.collapseWindow;
  const focusTricode = cw.loserTeamId === bundle.home.teamId ? bundle.home.tricode : bundle.away.tricode;
  const model = useMemo(() => buildModel(bundle), [bundle]);
  const svgRef = useRef<SVGSVGElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<SVGRectElement>(null);
  // Only deliberate jumps and initial deep links move the local scrollport.
  useLayoutEffect(() => {
    const port = scrollRef.current;
    const pill = pillRef.current;
    if (!port || !pill || port.scrollWidth <= port.clientWidth) return;
    const bounds = port.getBoundingClientRect();
    const label = pill.getBoundingClientRect();
    const handles = Array.from(port.querySelectorAll('[role="slider"]'), (el) => el.getBoundingClientRect());
    const left = Math.min(label.left, ...handles.map((h) => h.left));
    const right = Math.max(label.right, ...handles.map((h) => h.right));
    const target = right - left + 16 <= port.clientWidth ? { left, right } : label;
    const delta = Math.min(0, target.left - bounds.left - 8) || Math.max(0, target.right - bounds.right + 8);
    if (delta) port.scrollLeft = Math.max(0, Math.min(port.scrollWidth - port.clientWidth, port.scrollLeft + delta));
  }, [props.jump]);
  const dragRef = useRef<{ handle: Handle; left: number; width: number } | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const clipAbove = `cc-above-${uid}`;
  const clipBelow = `cc-below-${uid}`;

  const markers = useMemo(() => {
    if (!model) return [];
    const cited = new Set(citedActionNumbers);
    const out: { play: FoldedPlay; idx: number; kind: "miss" | "tov" | "cited"; isCited: boolean }[] = [];
    for (let i = model.tlStart; i <= model.tlEnd; i++) {
      const p = plays[i];
      if (!p) continue;
      const isCited = cited.has(p.actionNumber);
      const ours = p.teamId === model.focusTeamId;
      const kind = ours && p.isTurnover ? "tov" : ours && p.isFieldGoal && !p.isMadeShot ? "miss" : isCited ? "cited" : null;
      if (kind) out.push({ play: p, idx: i, kind, isCited });
    }
    return out;
  }, [model, plays, citedActionNumbers]);

  const hasOT = !!model?.periods.some((span) => span.period > 4);
  const markerStop = markers.find((m) => m.play.actionNumber === activePlayActionNumber) ?? markers[0];
  const markerLabel = (play: FoldedPlay) => `${playValueText(play)} · ${play.description}` +
    (activePreset === "clutch" && !props.clutchActions.has(play.actionNumber) ? " · Context only" : "");
  const header = (
    <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold text-zinc-100" title="Score margin and 5-man stints share one time axis">
        {hasOT ? "Q4 + OT" : "Q4"} Margin · {focusTricode} Stints
      </h2>
      <div className="segmented flex-wrap" role="group" aria-label="Window presets">
        {activePreset === "custom" && <span className="w-full px-1 text-xs text-zinc-300 sm:w-auto sm:self-center">Custom window</span>}
        {PRESETS.map(({ preset, label, testId }) => {
          const unavailable = !model || (preset === "collapse" && !cw.collapseDetected) ||
            (preset === "clutch" && !props.clutchActions.size);
          const on = activePreset === preset;
          return (
            <button
              key={preset}
              type="button"
              data-testid={testId}
              aria-pressed={on}
              disabled={unavailable}
              hidden={preset === "collapse" && unavailable}
              onClick={() => onApplyPreset(preset)}
              className="segment"
            >
              {preset === "full_q4" && hasOT ? "Q4 + OT" : label}
            </button>
          );
        })}
      </div>
      <p className="w-full text-xs text-zinc-300">
        Clutch · {clutchRule}
        {!props.clutchActions.size && " No plays qualified."}
        {activePreset === "clutch" && ` ${props.clutchActions.size} of ${range[1] - range[0] + 1} plays qualify. The timeline and list include intervening plays for context.`}
      </p>
    </header>
  );

  if (!model) {
    return (
      <section className="card min-w-0 p-3 sm:p-4">
        {header}
        <p className="py-6 text-center text-xs text-zinc-500">No fourth-quarter plays in this game.</p>
      </section>
    );
  }

  const { xs, margins, tlStart, tlEnd, totalSec, yLo, yHi } = model;
  const y = (m: number) => PLOT_TOP + ((yHi - m) / (yHi - yLo)) * (PLOT_BOTTOM - PLOT_TOP);
  const xAtIdx = (i: number) => (i < tlStart ? L : (xs[i] ?? L));
  const axisY = GANTT_TOP + model.laneCount * LANE_STEP + 4;
  const H = axisY + 22;
  const brushTop = PLOT_TOP - 8;

  // ---- Brush handles ----
  const startIdx = clampIdx(range[0], 0, plays.length - 1);
  const endIdx = clampIdx(range[1], 0, plays.length - 1);
  const bx0 = xAtIdx(startIdx);
  const bx1 = Math.max(bx0 + 2, xAtIdx(endIdx));

  const commit = (handle: Handle, next: number) => {
    const nextRange: readonly [number, number] =
      handle === "start" ? [Math.min(next, endIdx), endIdx] : [startIdx, Math.max(next, startIdx)];
    if (nextRange[0] !== startIdx || nextRange[1] !== endIdx) onRangeChange(nextRange);
  };

  const onHandlePointerDown = (handle: Handle) => (e: ReactPointerEvent<SVGGElement>) => {
    const svg = svgRef.current;
    if (!svg || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
    const rect = svg.getBoundingClientRect();
    dragRef.current = { handle, left: rect.left, width: rect.width };
  };

  const onHandlePointerMove = (e: ReactPointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.width <= 0) return;
    const vx = ((e.clientX - drag.left) / drag.width) * W;
    const hovered = nearestIdx(xs, tlStart, tlEnd, vx);
    const snapped = drag.handle === "start" ? snapPointerStart(plays, hovered) : snapPointerEnd(plays, hovered);
    commit(drag.handle, clampIdx(snapped, tlStart, tlEnd));
  };

  const onHandlePointerUp = (e: ReactPointerEvent<SVGGElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const onHandleKeyDown = (handle: Handle) => (e: ReactKeyboardEvent<SVGGElement>) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
    const delta = e.key === "ArrowLeft" ? -1 : 1;
    const cur = handle === "start" ? startIdx : endIdx;
    const stepped = e.shiftKey ? stepHandleByClockGroup(plays, cur, delta, handle) : stepHandleByEvent(plays, cur, delta);
    commit(handle, clampIdx(stepped, tlStart, tlEnd));
  };

  const firstTl = plays[tlStart];
  const lastTl = plays[tlEnd];

  const renderHandle = (handle: Handle) => {
    const idx = handle === "start" ? startIdx : endIdx;
    const play = plays[idx];
    const x = handle === "start" ? bx0 : bx1;
    if (!play) return null;
    return (
      <g
        key={handle}
        role="slider"
        tabIndex={0}
        aria-label={handle === "start" ? "Window start" : "Window end"}
        aria-orientation="horizontal"
        aria-valuemin={firstTl?.actionNumber}
        aria-valuemax={lastTl?.actionNumber}
        aria-valuenow={play.actionNumber}
        aria-valuetext={playValueText(play)}
        data-testid={`range-handle-${handle}`}
        data-action-number={play.actionNumber}
        data-play-index={idx}
        transform={`translate(${x.toFixed(1)},0)`}
        className="group cursor-ew-resize outline-none"
        style={{ touchAction: "none" }}
        onPointerDown={onHandlePointerDown(handle)}
        onPointerMove={onHandlePointerMove}
        onPointerUp={onHandlePointerUp}
        onPointerCancel={onHandlePointerUp}
        onKeyDown={onHandleKeyDown(handle)}
      >
        <title>{`${handle === "start" ? "Window start" : "Window end"} · ${playValueText(play)}`}</title>
        <rect x={-9} y={brushTop} width={18} height={axisY - brushTop} fill="transparent" />
        <line y1={brushTop} y2={axisY} className="stroke-sky-400/80" strokeWidth={1.5} />
        <rect
          x={-4}
          y={(PLOT_TOP + PLOT_BOTTOM) / 2 - 14}
          width={8}
          height={28}
          rx={2}
          className="fill-sky-400 stroke-zinc-950 group-focus-visible:fill-sky-200 group-focus-visible:stroke-sky-200"
          strokeWidth={1.5}
        />
      </g>
    );
  };

  // ---- Collapse window band & peak ----
  let collapseBand: JSX.Element | null = null;
  if (cw.collapseDetected && cw.window) {
    const i0 = model.idxByAction.get(cw.window.startActionNumber);
    const i1 = model.idxByAction.get(cw.window.endActionNumber);
    if (i0 !== undefined && i1 !== undefined) {
      const a = xAtIdx(Math.min(i0, i1));
      const b = xAtIdx(Math.max(i0, i1));
      const p0 = plays[Math.min(i0, i1)];
      const p1 = plays[Math.max(i0, i1)];
      collapseBand = (
        <g pointerEvents="none" data-testid="collapse-band">
          <rect x={a} y={PLOT_TOP} width={Math.max(2, b - a)} height={PLOT_BOTTOM - PLOT_TOP} className="fill-amber-500/10" />
          <line x1={a} x2={a} y1={PLOT_TOP} y2={PLOT_BOTTOM} className="stroke-amber-500/50" strokeDasharray="3 3" />
          {p0 && p1 && (
            <text x={a + 5} y={PLOT_BOTTOM - 5} className="fill-amber-400 text-[10px] font-medium">
              {`Collapse window ${formatPeriodLabel(p0.period)} ${formatClock(p0.secondsRemaining)}–${formatPeriodLabel(p1.period)} ${formatClock(p1.secondsRemaining)}`}
            </text>
          )}
        </g>
      );
    }
  }

  let peak: { x: number; m: number; label: string } | null = null;
  if (cw.collapseDetected) {
    const pi = cw.peakActionNumber === null ? undefined : model.idxByAction.get(cw.peakActionNumber);
    const p = pi === undefined ? undefined : plays[pi];
    peak =
      pi !== undefined && p
        ? { x: xAtIdx(pi), m: margins[pi] ?? cw.peakQ4Lead, label: `Peak ${formatSigned(cw.peakQ4Lead, 0)} · ${formatClock(p.secondsRemaining)}` }
        : { x: L, m: model.openMargin, label: `Peak ${formatSigned(cw.peakQ4Lead, 0)} · Q4 open` };
  } else {
    let best = model.openMargin;
    let bestIdx = -1;
    for (let i = tlStart; i <= tlEnd; i++) {
      const m = margins[i] ?? 0;
      if (m >= best) {
        best = m;
        bestIdx = i;
      }
    }
    if (best > 0) {
      const p = bestIdx === -1 ? undefined : plays[bestIdx];
      peak = { x: bestIdx === -1 ? L : xAtIdx(bestIdx), m: best, label: `Peak ${formatSigned(best, 0)}${p ? ` · ${formatClock(p.secondsRemaining)}` : ""}` };
    }
  }

  // ---- Clutch bracket (Q4 5:00–0:00) ----
  const q4 = model.periods.find((s) => s.period === 4);
  const clutchX0 = q4 ? xOfT(q4.t0 + q4.len - CLUTCH_SECONDS, totalSec) : null;
  const clutchX1 = q4 ? xOfT(q4.t0 + q4.len, totalSec) : null;

  // ---- Axis ticks ----
  const ticks: { x: number; label: string }[] = [];
  model.periods.forEach((span, i) => {
    const marks = span.period <= 4 ? [720, 540, 360, 180] : [300, 150];
    for (const s of marks) ticks.push({ x: xOfT(span.t0 + span.len - s, totalSec), label: formatClock(s) });
    if (i === model.periods.length - 1) ticks.push({ x: xOfT(span.t0 + span.len, totalSec), label: formatClock(0) });
  });

  // ---- Active needle ----
  const activeIdx = activePlayActionNumber === null ? undefined : model.idxByAction.get(activePlayActionNumber);
  const activePlay = activeIdx === undefined ? undefined : plays[activeIdx];
  let needle: JSX.Element | null = null;
  if (activePlay && activeIdx !== undefined && activeIdx >= tlStart) {
    const nx = xAtIdx(activeIdx);
    const text = playValueText(activePlay);
    const pw = text.length * 6.4 + 12;
    const px = Math.max(L, Math.min(W - R - pw, nx - pw / 2));
    needle = (
      <g pointerEvents="none" data-testid="timeline-needle">
        <line x1={nx} x2={nx} y1={PILL_Y + 14} y2={axisY} className="stroke-zinc-100" strokeWidth={1.25} strokeDasharray="4 3" />
        <rect ref={pillRef} x={px} y={PILL_Y} width={pw} height={15} rx={4} className="fill-zinc-100" />
        <text x={px + pw / 2} y={PILL_Y + 11} textAnchor="middle" className="fill-zinc-950 font-mono text-[10.5px] font-semibold">
          {text}
        </text>
      </g>
    );
  }

  const stintLabel = (bar: StintBar) => {
    const s = bar.stint;
    const play = plays[model.idxByAction.get(s.startActionNumber) ?? -1];
    const names = s.playerIds.map((id) => model.playerNames.get(id) ?? "Unknown player");
    return `${play ? playValueText(play) : formatPeriodLabel(s.period)} · ${bar.label} · ${names.join(", ")}`;
  };
  const selectedBar = selectedStintKey === null ? undefined : model.stintBars.find((b) => b.key === selectedStintKey);

  return (
    <section className="card min-w-0 p-3 sm:p-4">
      {header}
      <div ref={scrollRef} data-testid="timeline-scroll" className="scrollbar-thin overflow-x-auto">
        <div className="min-w-[760px] md:min-w-0">
        {/* Even the global 0.01ms reduced-motion transition leaves old SVG bounds during layout measurement. */}
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          role="group"
          aria-label={`${focusTricode} score margin and lineup stints, fourth quarter and overtime`}
          className="block h-auto w-full select-none [&_*]:transition-none"
        >
          <defs>
            <pattern id="cc-stint-hatch" width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={6} height={6} className="fill-zinc-900" />
              <line x1={0} y1={0} x2={0} y2={6} className="stroke-rose-400/70" strokeWidth={2} />
            </pattern>
            <clipPath id={clipAbove}>
              <rect x={0} y={0} width={W} height={y(0)} />
            </clipPath>
            <clipPath id={clipBelow}>
              <rect x={0} y={y(0)} width={W} height={H} />
            </clipPath>
          </defs>

          {collapseBand}

          {/* Grid */}
          <g pointerEvents="none">
            {model.yTicks.map((m) => (
              <g key={m}>
                <line x1={L} x2={W - R} y1={y(m)} y2={y(m)} className={m === 0 ? "stroke-zinc-400" : "stroke-zinc-800"} strokeWidth={m === 0 ? 1.25 : 1} />
                <text x={L - 6} y={y(m) + 3.5} textAnchor="end" className="fill-zinc-500 font-mono text-[10px]">
                  {m === 0 ? "0" : formatSigned(m, 0)}
                </text>
              </g>
            ))}
          </g>

          {/* Period dividers */}
          <g pointerEvents="none">
            {model.periods.map((span, i) => {
              const x = xOfT(span.t0, totalSec);
              return (
                <g key={span.period}>
                  {i > 0 && <line x1={x} x2={x} y1={BRACKET_Y - 4} y2={axisY} className="stroke-zinc-500" strokeWidth={1.5} />}
                  <text x={x + 4} y={BRACKET_Y + 7} className="fill-zinc-300 text-[10px] font-semibold tracking-wide">
                    {formatPeriodLabel(span.period)}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Clutch bracket */}
          {clutchX0 !== null && clutchX1 !== null && (
            <g pointerEvents="none" data-testid="clutch-bracket">
              <path d={`M${clutchX0} ${BRACKET_Y + 6} V${BRACKET_Y} H${clutchX1} V${BRACKET_Y + 6}`} className="fill-none stroke-sky-400/70" strokeWidth={1.25} />
              <text x={clutchX0 + 4} y={BRACKET_Y - 4} className="fill-sky-400 text-[10px]">
                Final 5 minutes
              </text>
            </g>
          )}

          {/* Margin series */}
          <g pointerEvents="none">
            <path d={model.areaPath} clipPath={`url(#${clipAbove})`} className="fill-sky-500/20" />
            <path d={model.areaPath} clipPath={`url(#${clipBelow})`} className="fill-amber-500/25" />
            <path d={model.linePath} className="fill-none stroke-zinc-100" strokeWidth={1.75} strokeLinejoin="round" />
          </g>

          {peak && (
            <g pointerEvents="none" data-testid="peak-marker">
              <circle cx={peak.x} cy={y(peak.m)} r={3.5} className="fill-amber-400" />
              <text x={peak.x + 6} y={y(peak.m) - 5} className="fill-amber-400 text-[10px] font-medium">
                {peak.label}
              </text>
            </g>
          )}

          {/* Key-play markers */}
          <g role="group" aria-label="Key plays. Use arrow keys to browse and Enter or Space to select.">
            {markers.map(({ play, idx, kind, isCited }) => {
              const cx = xAtIdx(idx);
              const cy = y(margins[idx] ?? 0);
              const isActive = play.actionNumber === activePlayActionNumber;
              return (
                <g
                  key={play.actionNumber}
                  data-testid={`timeline-marker-${play.actionNumber}`}
                  role="button"
                  aria-label={markerLabel(play)}
                  opacity={activePreset === "clutch" && !props.clutchActions.has(play.actionNumber) && !isActive ? 0.55 : 1}
                  aria-pressed={isActive}
                  tabIndex={markerStop?.play === play ? 0 : -1}
                  className="cursor-pointer focus-visible:outline-sky-300"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectPlay(play.actionNumber);
                    } else moveChartFocus(event);
                  }}
                  onClick={() => onSelectPlay(play.actionNumber)}
                >
                  <title>{markerLabel(play)}</title>
                  {isCited && <circle cx={cx} cy={cy} r={8} className="fill-none stroke-amber-400" strokeWidth={1.75} />}
                  <circle
                    cx={cx}
                    cy={cy}
                    r={isActive ? 5.5 : 4}
                    className={
                      kind === "tov"
                        ? "fill-rose-500 stroke-zinc-950"
                        : kind === "miss"
                          ? "fill-zinc-950 stroke-rose-400"
                          : "fill-amber-400 stroke-zinc-950"
                    }
                    strokeWidth={1.5}
                  />
                  {kind === "tov" && (
                    <text x={cx} y={cy - 9} textAnchor="middle" className="fill-zinc-400 text-[8.5px] font-semibold">
                      TOV
                    </text>
                  )}
                  <circle cx={cx} cy={cy} r={10} fill="transparent" />
                </g>
              );
            })}
          </g>

          {/* Stint Gantt */}
          <g>
            <text x={L - 6} y={GANTT_TOP + 11} textAnchor="end" className="fill-zinc-500 text-[9px] font-semibold">
              5-MAN
            </text>
            {model.stintBars.length === 0 && (
              <text x={L + 4} y={GANTT_TOP + 11} className="fill-zinc-500 text-[10px]">
                No lineup stints baked for {focusTricode} in Q4/OT
              </text>
            )}
            {model.stintBars.map((bar) => {
              const s = bar.stint;
              const quarantined = !s.verified;
              const selected = bar.key === selectedStintKey;
              const ry = GANTT_TOP + bar.lane * LANE_STEP;
              const fill = quarantined
                ? ""
                : s.stintPlusMinus > 0
                  ? "fill-sky-500/35"
                  : s.stintPlusMinus < 0
                    ? "fill-amber-500/35"
                    : "fill-zinc-600/40";
              const stroke = selected
                ? "stroke-zinc-100"
                : quarantined
                  ? "stroke-rose-400"
                  : s.stintPlusMinus > 0
                    ? "stroke-sky-400/70"
                    : s.stintPlusMinus < 0
                      ? "stroke-amber-400/70"
                      : "stroke-zinc-500";
              const shortLabel = quarantined ? "⚠" : formatSigned(s.stintPlusMinus);
              const label = bar.width >= bar.label.length * 5.5 + 6 ? bar.label : bar.width >= 24 ? shortLabel : "";
              return (
                <g
                  key={bar.key}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  aria-label={stintLabel(bar)}
                  data-stint-key={bar.key}
                  data-testid={quarantined ? "quarantined-stint" : "stint-bar"}
                  data-quarantined={quarantined ? "true" : undefined}
                  className="cursor-pointer focus-visible:outline-sky-300"
                  onClick={() => onSelectStint(bar.key)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectStint(bar.key);
                    }
                  }}
                >
                  <title>{quarantined ? `⚠ Unverified lineup gap · ${s.quarantineReason ?? "lineup conflict"}` : stintLabel(bar)}</title>
                  <rect
                    x={bar.x0}
                    y={ry}
                    width={bar.width}
                    height={LANE_H}
                    rx={3}
                    fill={quarantined ? "url(#cc-stint-hatch)" : undefined}
                    className={`${fill} ${stroke}`}
                    strokeWidth={selected ? 2 : 1}
                    strokeDasharray={quarantined ? "3 2" : undefined}
                  />
                  <text
                    x={bar.x0 + 4}
                    y={ry + 11}
                    className={`text-[10px] font-medium ${quarantined ? "fill-rose-300" : "fill-zinc-100"}`}
                    pointerEvents="none"
                  >
                    {label}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Brush */}
          <g pointerEvents="none">
            {bx0 > L && <rect x={L} y={brushTop} width={bx0 - L} height={axisY - brushTop} className="fill-zinc-950/55" />}
            {bx1 < W - R && <rect x={bx1} y={brushTop} width={W - R - bx1} height={axisY - brushTop} className="fill-zinc-950/55" />}
            <rect x={bx0} y={brushTop} width={bx1 - bx0} height={axisY - brushTop} rx={3} className="fill-sky-400/5 stroke-sky-400/50" strokeWidth={1} />
          </g>

          {/* Axis */}
          <g pointerEvents="none">
            <line x1={L} x2={W - R} y1={axisY} y2={axisY} className="stroke-zinc-700" />
            {ticks.map((t, i) => (
              <g key={`${t.x.toFixed(1)}-${i}`}>
                <line x1={t.x} x2={t.x} y1={axisY} y2={axisY + 4} className="stroke-zinc-600" />
                <text
                  x={t.x}
                  y={axisY + 15}
                  textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                  className="fill-zinc-500 font-mono text-[10px]"
                >
                  {t.label}
                </text>
              </g>
            ))}
          </g>

          {needle}
          {renderHandle("start")}
          {renderHandle("end")}
        </svg>
        </div>
      </div>
      <p aria-hidden="true" className="mt-1 text-right text-xs text-zinc-300 md:hidden">
        Swipe timeline →
      </p>

      <div className="flex flex-wrap gap-x-4 text-sm">
        {model.stintBars.length > 0 && <details className="min-w-0">
          <summary className="cursor-pointer py-3 text-amber-300">Browse lineups ({model.stintBars.length})</summary>
          <div className="max-h-60 overflow-y-auto">
            {model.stintBars.map((bar) => (
              <button type="button" key={bar.key} onClick={() => onSelectStint(bar.key)} aria-pressed={bar === selectedBar}
                className="block min-h-11 w-full border-t border-zinc-700 px-2 py-2 text-left aria-pressed:bg-sky-500/15">
                {stintLabel(bar)}
              </button>
            ))}
          </div>
        </details>}
        {markers.length > 0 && <details className="min-w-0">
          <summary className="cursor-pointer py-3 text-amber-300">Browse key plays ({markers.length})</summary>
          <div className="max-h-60 overflow-y-auto">
            {markers.map(({ play }) => (
              <button type="button" key={play.actionNumber} onClick={() => onSelectPlay(play.actionNumber)}
                aria-pressed={play.actionNumber === activePlayActionNumber}
                className="block min-h-11 w-full border-t border-zinc-700 px-2 py-2 text-left aria-pressed:bg-sky-500/15">
                {markerLabel(play)}
              </button>
            ))}
          </div>
        </details>}
      </div>
      <div data-testid="stint-detail" className="mt-2 min-h-5 text-xs text-zinc-300">
        {selectedBar ? (
          <StintDetail bar={selectedBar} playerNames={model.playerNames} onClose={() => onSelectStint(null)} />
        ) : (
          <span className="text-zinc-500">Drag the blue handles to change the window. Select a lineup bar to see who played.</span>
        )}
      </div>
    </section>
  );
}

function StintDetail(props: { bar: StintBar; playerNames: Map<number, string>; onClose: () => void }): JSX.Element {
  const { bar, playerNames, onClose } = props;
  const s = bar.stint;
  const names = s.playerIds.map((id) => playerNames.get(id) ?? String(id)).join(" · ");
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {!s.verified && (
        <span className="rounded border border-dashed border-rose-400 px-1.5 font-semibold text-rose-300">⚠ Unverified lineup gap</span>
      )}
      <span className="text-zinc-200" title={s.lineupKey}>
        {names || s.lineupKey}
      </span>
      {s.verified ? (
        <>
          <span>
            <b className="text-zinc-100">{s.stintOffPoss}</b> off / <b className="text-zinc-100">{s.stintDefPoss}</b> def poss
          </span>
          <span>
            +/− <b className={s.stintPlusMinus < 0 ? "text-amber-400" : s.stintPlusMinus > 0 ? "text-sky-400" : "text-zinc-100"}>{formatSigned(s.stintPlusMinus, 0)}</b>
          </span>
          <span>
            On/Off per 100 <b className="text-zinc-100">{s.onOffNet !== null ? formatSigned(s.onOffNet, 1) : "Unavailable"}</b>
          </span>
        </>
      ) : (
        <span className="text-rose-300">
          {s.quarantineReason ? `${s.quarantineReason} · ` : ""}excluded from on/off math, not imputed
        </span>
      )}
      <button
        type="button"
        onClick={onClose}
        aria-label="Clear stint selection"
        className="ml-auto rounded px-1.5 text-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
      >
        ✕
      </button>
    </div>
  );
}
