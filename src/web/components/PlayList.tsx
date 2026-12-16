import { useEffect, useRef } from "react";
import type { JSX } from "react";
import type { FoldedPlay } from "../../shared/schemas.js";
import { formatClock, formatPeriodLabel } from "../data/templates.js";

export interface PlayListProps {
  plays: readonly FoldedPlay[];
  homeTricode: string;
  awayTricode: string;
  activePlayActionNumber: number | null;
  citedActionNumbers: readonly number[];
  onSelectPlay: (actionNumber: number) => void;
}

type Badge = { label: "Made" | "Miss" | "FT" | "TOV" | "Sub" | "Event"; className: string };

function actionBadge(play: FoldedPlay): Badge {
  if (play.isFieldGoal) {
    return play.isMadeShot
      ? { label: "Made", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" }
      : { label: "Miss", className: "border-rose-500/40 bg-rose-500/10 text-rose-400" };
  }
  if (play.isFreeThrow) {
    return play.ftMade
      ? { label: "FT", className: "border-emerald-500/30 bg-emerald-500/5 text-emerald-300" }
      : { label: "FT", className: "border-rose-500/30 bg-rose-500/5 text-rose-300" };
  }
  if (play.isTurnover) return { label: "TOV", className: "border-amber-500/40 bg-amber-500/10 text-amber-400" };
  if (play.isSubstitution) return { label: "Sub", className: "border-zinc-700 bg-zinc-800 text-zinc-400" };
  return { label: "Event", className: "border-zinc-700 bg-zinc-900 text-zinc-400" };
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('[role="slider"]') !== null;
}

export function PlayList(props: PlayListProps): JSX.Element {
  const { plays, homeTricode, awayTricode, activePlayActionNumber, citedActionNumbers, onSelectPlay } = props;
  const listRef = useRef<HTMLUListElement | null>(null);
  const rowRefs = useRef(new Map<number, HTMLLIElement>());
  const cited = new Set(citedActionNumbers);
  const activeIdx = activePlayActionNumber === null ? -1 : plays.findIndex((p) => p.actionNumber === activePlayActionNumber);

  const step = (delta: 1 | -1) => {
    if (plays.length === 0) return;
    const nextIdx =
      activeIdx === -1 ? (delta > 0 ? 0 : plays.length - 1) : Math.min(Math.max(activeIdx + delta, 0), plays.length - 1);
    const next = plays[nextIdx];
    if (next && next.actionNumber !== activePlayActionNumber) onSelectPlay(next.actionNumber);
  };

  // Latest step closure for the global listener, so the listener binds once.
  const stepRef = useRef(step);
  stepRef.current = step;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (isTypingTarget(e.target)) return;
      if (e.key === "j") {
        e.preventDefault();
        stepRef.current(1);
      } else if (e.key === "k") {
        e.preventDefault();
        stepRef.current(-1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (activePlayActionNumber === null) return;
    const list = listRef.current;
    const el = rowRefs.current.get(activePlayActionNumber);
    if (!list || !el) return;
    if (list.contains(document.activeElement)) el.focus({ preventScroll: true });
    const listRect = list.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (elRect.top < listRect.top) {
      list.scrollTop -= listRect.top - elRect.top;
    } else if (elRect.bottom > listRect.bottom) {
      list.scrollTop += elRect.bottom - listRect.bottom;
    }
  }, [activePlayActionNumber]);

  return (
    <section className="card flex min-h-0 flex-col">
      <header className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
        <h2 className="text-base font-semibold text-zinc-100">
          Plays <span className="font-normal text-zinc-400">· {plays.length} in window</span>
        </h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="play-prev-btn"
            aria-label="Previous play (k)"
            onClick={() => step(-1)}
            className="min-h-10 min-w-11 rounded border border-zinc-700 px-2 font-mono text-xs text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
          >
            ↑ k
          </button>
          <button
            type="button"
            data-testid="play-next-btn"
            aria-label="Next play (j)"
            onClick={() => step(1)}
            className="min-h-10 min-w-11 rounded border border-zinc-700 px-2 font-mono text-xs text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
          >
            ↓ j
          </button>
        </div>
      </header>
      <ul
        ref={listRef}
        role="listbox"
        aria-label="Plays in active window"
        data-testid="play-list"
        className="max-h-96 min-h-0 flex-1 overflow-y-auto"
      >
        {plays.length === 0 && <li className="px-3 py-6 text-center text-xs text-zinc-500">No plays in this window.</li>}
        {plays.map((play) => {
          const isActive = play.actionNumber === activePlayActionNumber;
          const isCited = cited.has(play.actionNumber);
          const badge = actionBadge(play);
          return (
            <li
              key={play.actionNumber}
              ref={(el) => {
                if (el) rowRefs.current.set(play.actionNumber, el);
                else rowRefs.current.delete(play.actionNumber);
              }}
              role="option"
              aria-selected={isActive}
              tabIndex={isActive || (activeIdx === -1 && play === plays[0]) ? 0 : -1}
              data-testid={`play-row-${play.actionNumber}`}
              onClick={() => onSelectPlay(play.actionNumber)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                  e.preventDefault();
                  step(e.key === "ArrowDown" ? 1 : -1);
                } else if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectPlay(play.actionNumber);
                }
              }}
              className={`cursor-pointer border-b border-l-2 border-b-zinc-800/60 px-3 py-1.5 text-xs outline-none transition-colors focus-visible:bg-zinc-800 ${
                isActive ? "border-l-sky-400 bg-sky-500/10" : isCited ? "border-l-amber-400/70 hover:bg-zinc-800/60" : "border-l-transparent hover:bg-zinc-800/60"
              }`}
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={`font-mono tabular-nums ${isActive ? "text-sky-300" : "text-zinc-400"}`}>#{play.actionNumber}</span>
                <span className="font-mono tabular-nums text-zinc-500">
                  {formatPeriodLabel(play.period)} {formatClock(play.secondsRemaining)}
                </span>
                <span className={`rounded border px-1.5 text-[10px] font-semibold uppercase tracking-wide ${badge.className}`}>
                  {badge.label}
                </span>
                {isCited && (
                  <span className="rounded bg-amber-500/15 px-1 text-[10px] font-semibold text-amber-400" title="Cited by a claim">
                    cited
                  </span>
                )}
                <span className="ml-auto font-mono whitespace-nowrap tabular-nums text-zinc-300">
                  {awayTricode} {play.postScoreAway} – {homeTricode} {play.postScoreHome}
                </span>
              </div>
              <p className="mt-1 text-[13px] leading-5 text-zinc-200">{play.description}</p>
              {play.secondaryDescription && <p className="text-[11px] text-zinc-400">{play.secondaryDescription}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
