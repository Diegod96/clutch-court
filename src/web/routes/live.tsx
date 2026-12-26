import { getRouteApi, Link } from "@tanstack/react-router";
import { type JSX, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  LiveScoreboardGame,
  LiveScoreboardResponse,
  LiveShot,
  LiveTeam,
  ProvisionalLiveGame,
} from "../../shared/live.js";
import type { GameIndexEntry, SeasonBaselines } from "../../shared/schemas.js";
import { CourtLines, HOOP_X, HOOP_Y } from "../components/HalfCourtSvg.js";
import { fetchLiveScoreboard, fetchProvisionalGame, fetchRecentGames, LiveApiError } from "../data/liveClient.js";
import type { RevisionClient } from "../data/revisionClient.js";
import {
  formatPct,
  formatPeriodLabel,
  formatSigned,
  HALF_COURT_ZONES,
  type HalfCourtZone,
  ZONE_LABELS,
} from "../data/templates.js";
import { clutchRule, shotReference } from "../data/shotReference.js";
import { segmentKeys } from "../segmentKeys.js";
import { LiveSkeleton, type LiveSearch, useRevisionClient } from "../router.js";

// Slice 3 "Live Tonight": provisional same-night analysis from the /api/live/* proxy (cdn.nba.com).
// Everything here is deterministic TypeScript; no AI runs on provisional games.

const routeApi = getRouteApi("/live");

const AUTO_REFRESH_MS = 30_000;
const PUBLICATION_REFRESH_MS = 120_000;

type Side = "home" | "away";
type Split = "all" | "q4" | "clutch";
type Priors = { data: SeasonBaselines; label: string } | "loading" | "unavailable";
type IndexStatus = "checking" | "unavailable";
type PublishedGameIds = ReadonlySet<string> | IndexStatus;

type SlateState =
  | { status: "loading" }
  | { status: "error"; error: LiveApiError | Error }
  | { status: "ready"; mode: "today" | "recent"; slate: LiveScoreboardResponse; offDayDate: string | null; stale?: boolean };

type GameState =
  | { status: "idle" }
  | { status: "loading"; gameId: string }
  | { status: "not_started"; gameId: string }
  | { status: "error"; gameId: string; error: Error }
  | { status: "ready"; gameId: string; game: ProvisionalLiveGame };

const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

function formatIsoDate(iso: string | null): string {
  if (!iso) return "today";
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function formatTipoff(utc: string): string | null {
  const d = new Date(utc);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/** Default selection: first Live game, else first Final game, else the first game. */
const autoSelect = (games: readonly LiveScoreboardGame[]) =>
  games.find((g) => g.gameStatus === 2) ?? games.find((g) => g.gameStatus === 3) ?? games[0] ?? null;

function useVisiblePolling(enabled: boolean, interval: number, refresh: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const trigger = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const timer = setInterval(trigger, interval);
    document.addEventListener("visibilitychange", trigger);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", trigger);
    };
  }, [enabled, interval, refresh]);
}

function useLivePublication(client: RevisionClient, slateMode: NonNullable<LiveSearch["slate"]>) {
  const subscribe = useCallback((onChange: () => void) => client.subscribe(onChange), [client]);
  const getIndex = useCallback(() => client.getIndex(), [client]);
  const index = useSyncExternalStore(subscribe, getIndex);
  const revision = index?.revision ?? null;
  const [checkState, setCheckState] = useState<"checking" | { failedRevision: string | null } | null>("checking");
  const request = useRef<AbortController | null>(null);

  const checkPublication = useCallback((kind: "fresh" | "poll") => {
    const fresh = kind === "fresh";
    if (!fresh && request.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (fresh) setCheckState("checking");
    const { signal } = controller;
    void client.loadIndex({ force: true, afterInflight: fresh, signal }).then(
      () => {
        if (!signal.aborted) setCheckState(null);
      },
      () => {
        if (!signal.aborted) setCheckState({ failedRevision: client.getActiveRevision() });
      },
    ).finally(() => {
      if (request.current === controller) request.current = null;
    });
  }, [client]);

  useEffect(() => () => request.current?.abort(), [client]);
  useEffect(() => checkPublication("fresh"), [checkPublication, slateMode]);

  const publishedGameIds = useMemo<PublishedGameIds>(() => {
    if (checkState === "checking") return checkState;
    if (checkState?.failedRevision === revision) return "unavailable";
    return index ? new Set(index.games.map((game) => game.gameId)) : "checking";
  }, [checkState, index, revision]);
  return { index, publishedGameIds, checkPublication };
}

function useLeaguePriors(client: RevisionClient, revision: string | null, retry: number): Priors {
  const [result, setResult] = useState<{ revision: string; retry: number; value: Priors } | null>(null);
  useEffect(() => {
    if (revision === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.loadBaselines({ signal, recoverSkew: false }).then((data) => {
      if (signal.aborted || data.revision !== revision || client.getActiveRevision() !== revision) return;
      const value: Priors = data.gameCount ? { data, label: shotReference(data, client.getManifest()) } : "unavailable";
      setResult({ revision, retry, value });
    }).catch(() => {
      if (!signal.aborted) setResult({ revision, retry, value: "unavailable" });
    });
    return () => controller.abort();
  }, [client, revision, retry]);
  return result && result.revision === revision && result.retry === retry ? result.value : "loading";
}

export function LiveTonightPage(): JSX.Element {
  const search: LiveSearch = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const client = useRevisionClient();
  const slateMode = search.slate ?? "today";
  const split: Split = search.split ?? "all";
  const { index, publishedGameIds, checkPublication } = useLivePublication(client, slateMode);
  const [baselinesRetry, setBaselinesRetry] = useState(0);
  const loadedPriors = useLeaguePriors(client, index?.revision ?? null, baselinesRetry);

  const priors = !index && publishedGameIds === "unavailable" ? "unavailable" : loadedPriors;

  const update = useCallback(
    (patch: Partial<LiveSearch>, replace = false) => void navigate({ search: (prev: LiveSearch) => ({ ...prev, ...patch }), replace, resetScroll: false }),
    [navigate],
  );

  // ---------- Slate ----------
  const [slateTick, setSlateTick] = useState(0);
  const [slateState, setSlateState] = useState<SlateState>({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSlateState((prev) => (prev.status === "ready" && prev.mode === slateMode ? prev : { status: "loading" }));
    (async () => {
      if (slateMode === "recent") return { slate: await fetchRecentGames(signal), offDayDate: null };
      const today = await fetchLiveScoreboard(signal);
      if (today.games.length > 0) return { slate: today, offDayDate: null };
      return { slate: await fetchRecentGames(signal), offDayDate: today.gameDate ?? "" };
    })().then(
      ({ slate, offDayDate }) => {
        if (!signal.aborted) setSlateState({ status: "ready", mode: slateMode, slate, offDayDate });
      },
      (err: unknown) => {
        if (signal.aborted || isAbort(err)) return;
        setSlateState((prev) => prev.status === "ready" && prev.mode === slateMode
          ? { ...prev, stale: true }
          : { status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      },
    );
    return () => controller.abort();
  }, [slateMode, slateTick]);

  const slateReady = slateState.status === "ready" && slateState.mode === slateMode;
  const games = slateReady ? slateState.slate.games : [];
  const fallbackGame = useMemo(() => autoSelect(games), [games]);
  const selectedId = search.game ?? fallbackGame?.gameId ?? null;
  const selectedCard = games.find((g) => g.gameId === selectedId) ?? null;

  // ---------- Selected game ----------
  const [gameTick, setGameTick] = useState(0);
  const [gameState, setGameState] = useState<GameState>({ status: "idle" });
  const [lastBoxStatus, setLastBoxStatus] = useState<Pick<ProvisionalLiveGame, "gameId" | "gameStatus"> | null>(null);
  const scheduled = selectedCard?.gameStatus === 1;
  useEffect(() => {
    if (!slateReady) return;
    if (!selectedId) {
      setGameState({ status: "idle" });
      return;
    }
    if (scheduled) {
      setGameState({ status: "not_started", gameId: selectedId });
      return;
    }
    const controller = new AbortController();
    setGameState((prev) => (prev.status === "ready" && prev.gameId === selectedId ? prev : { status: "loading", gameId: selectedId }));
    fetchProvisionalGame(selectedId, undefined, controller.signal).then(
      (game) => {
        if (controller.signal.aborted) return;
        setLastBoxStatus({ gameId: selectedId, gameStatus: game.gameStatus });
        setGameState({ status: "ready", gameId: selectedId, game });
      },
      (err: unknown) => {
        if (controller.signal.aborted || isAbort(err)) return;
        if (err instanceof LiveApiError && err.kind === "game_not_started") {
          setGameState({ status: "not_started", gameId: selectedId });
        } else {
          setGameState({ status: "error", gameId: selectedId, error: err instanceof Error ? err : new Error(String(err)) });
        }
      },
    );
    return () => controller.abort();
  }, [slateReady, selectedId, scheduled, gameTick]);

  // ---------- Refresh ----------
  const inspectedGame = gameState.status === "ready" && gameState.gameId === selectedId ? gameState.game : null;
  const offSlateFinalId = selectedCard === null && inspectedGame?.gameStatus === 3 ? inspectedGame.gameId : null;
  const finalGameIds = useMemo(() => {
    const ids = new Set(games.filter((game) => game.gameStatus === 3).map((game) => game.gameId));
    if (offSlateFinalId) ids.add(offSlateFinalId);
    return ids;
  }, [games, offSlateFinalId]);
  const previousFinals = useRef<{ mode: typeof slateMode; ids: ReadonlySet<string> } | null>(null);
  useEffect(() => {
    if (!slateReady) return;
    const previous = previousFinals.current;
    previousFinals.current = { mode: slateMode, ids: finalGameIds };
    if (previous?.mode === slateMode && [...finalGameIds].some((id) => !previous.ids.has(id))) {
      checkPublication("fresh");
    }
  }, [checkPublication, finalGameIds, slateMode, slateReady]);

  const refresh = useCallback(() => {
    checkPublication("fresh");
    setBaselinesRetry((n) => n + 1);
    setSlateTick((n) => n + 1);
    setGameTick((n) => n + 1);
  }, [checkPublication]);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const boxStatus = lastBoxStatus?.gameId === selectedId ? lastBoxStatus.gameStatus : undefined;
  const selectedLive = !scheduled && boxStatus !== 3 && (boxStatus === 2 || selectedCard?.gameStatus === 2);
  const slateLive = games.some((g) => g.gameStatus === 2 || (g.gameStatus === 1 && slateMode === "today"));
  const refreshSlate = useCallback(() => setSlateTick((n) => n + 1), []);
  const refreshGame = useCallback(() => setGameTick((n) => n + 1), []);
  useVisiblePolling(autoRefresh && slateLive, AUTO_REFRESH_MS, refreshSlate);
  useVisiblePolling(autoRefresh && selectedLive, AUTO_REFRESH_MS, refreshGame);

  const hasPendingFinals = [...finalGameIds].some((id) => typeof publishedGameIds === "string" || !publishedGameIds.has(id));
  const recheckPendingFinals = useCallback(() => checkPublication("poll"), [checkPublication]);
  useVisiblePolling(autoRefresh && hasPendingFinals, PUBLICATION_REFRESH_MS, recheckPendingFinals);

  return (
    <div className="flex flex-col gap-4" data-testid="live-tonight">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="page-title">Live Tonight</h1>
          <span
            data-testid="live-provisional-badge"
            className="rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-200"
            title="Lineup on/off swings and official possession rates wait for the nightly SportsDataverse bake"
          >
            Provisional · NBA Live CDN
          </span>
        </div>
        <p className="text-sm text-zinc-300 sm:text-base">
          Pick a game for live scores and shot charts. Open Film Room for published finals.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="segmented" role="group" aria-label="Slate">
            {(
              [
                ["today", "Today's Slate"],
                ["recent", "Recent Games"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                data-testid={`slate-${mode}`}
                aria-pressed={slateMode === mode}
                onClick={() => update({ slate: mode === "today" ? undefined : mode, game: undefined, team: undefined })}
                className="segment"
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="live-refresh"
            onClick={refresh}
            className="min-h-11 rounded-lg border border-zinc-700 px-3 text-sm font-medium text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
          >
            Refresh
          </button>
          <label
            className="flex min-h-10 cursor-pointer items-center gap-2 text-sm text-zinc-300 sm:ml-auto"
            title="Live scores refresh every 30 seconds. Pending Film Room availability refreshes every two minutes."
          >
            <input
              type="checkbox"
              data-testid="live-auto-refresh"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="size-4 accent-amber-400"
            />
            Auto-refresh
          </label>
        </div>
      </header>

      {(slateState.status === "loading" || (slateState.status === "ready" && !slateReady)) && <LiveSkeleton />}
      {slateState.status === "error" && <LiveErrorCard onRetry={refresh} />}
      {slateReady && (
        <>
          {slateState.stale && (
            <div role="alert" data-testid="stale-slate" className="card px-3 text-sm text-amber-200">
              Scoreboard refresh failed. Showing scores from <time>{slateState.slate.fetchedAt}</time>.
              <button type="button" className="min-h-11 px-3 underline" onClick={refreshSlate}>Retry scoreboard</button>
            </div>
          )}
          {slateState.offDayDate !== null && (
            <div
              data-testid="live-offday-banner"
              role="status"
              className="card border-sky-500/30 px-3 py-2 text-sm text-sky-200"
            >
              No NBA games scheduled today ({formatIsoDate(slateState.offDayDate || null)}), so we’re showing recent final games.
            </div>
          )}
          {games.length === 0 ? (
            <div className="card p-4 text-sm text-zinc-400" data-testid="live-empty">
              No live or recent games are available right now.
            </div>
          ) : (
            <Scoreboard
              games={games}
              publishedGameIds={publishedGameIds}
              selectedId={selectedId}
              onSelect={(id) => update({ game: id, team: undefined })}
            />
          )}
          <div id="selected-game" className="min-w-0" tabIndex={-1}>
            <Inspector
              state={gameState}
              selectedId={selectedId}
              card={selectedCard}
              publishedEntry={selectedCard === null ? index?.games.find((game) => game.gameId === selectedId) : undefined}
              publishedGameIds={publishedGameIds}
              split={split}
              team={search.team}
              priors={priors}
              onTeam={(team) => update({ team }, true)}
              onSplit={(s) => update({ split: s === "all" ? undefined : s }, true)}
              onRetry={refreshGame}
            />
          </div>
        </>
      )}
    </div>
  );
}

function LiveErrorCard({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="card mx-auto w-full max-w-lg border-rose-500/40 p-5" role="alert" data-testid="live-error">
      <h2 className="text-base font-semibold text-rose-200">Live feed unavailable</h2>
      <p className="mt-1 text-sm text-zinc-400">
        The NBA Live CDN didn&apos;t answer. Try again in a moment, or browse the baked games in the Collapse Explorer.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="live-retry"
          onClick={onRetry}
          className="rounded-md bg-amber-400/15 px-3 py-1.5 text-sm font-medium text-amber-200 ring-1 ring-amber-400/50 hover:bg-amber-400/25"
        >
          Retry
        </button>
        <Link to="/" data-testid="live-error-home" className="rounded-md px-3 py-1.5 text-sm text-zinc-300 hover:text-amber-300">
          Back to Collapse Explorer
        </Link>
      </div>
    </div>
  );
}

// ---------- Scoreboard strip ----------

function StatusBadge({ status }: { status: LiveScoreboardGame["gameStatus"] }) {
  if (status === 2) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
        <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" /> LIVE
      </span>
    );
  }
  if (status === 3) return <span className="rounded-full bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-300">FINAL</span>;
  return <span className="rounded-full bg-slate-700/50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-300">UPCOMING</span>;
}

function Scoreboard({
  games,
  publishedGameIds,
  selectedId,
  onSelect,
}: {
  games: readonly LiveScoreboardGame[];
  publishedGameIds: PublishedGameIds;
  selectedId: string | null;
  onSelect: (gameId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const selected = games.find((g) => g.gameId === selectedId);
  const shown = games.slice(0, expanded ? games.length : 6);
  if (selected && !shown.includes(selected)) shown[5] = selected;
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(205px,1fr))] sm:gap-3" data-testid="live-scoreboard">
      {shown.map((g) => {
        const active = g.gameId === selectedId;
        return (
          <div
            key={g.gameId}
            className={`card flex min-w-0 flex-col transition-colors ${
              active ? "border-amber-400 bg-amber-400/10 ring-1 ring-amber-400" : "hover:border-zinc-600"
            }`}
          >
            <button
              type="button"
              data-testid={`live-game-card-${g.gameId}`}
              aria-pressed={active}
              onClick={() => onSelect(g.gameId)}
              className="flex min-w-0 grow flex-col rounded-xl p-2 text-left sm:p-3 focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              <span className="flex flex-wrap items-center justify-between gap-1">
                <StatusBadge status={g.gameStatus} />
                <span className="text-[11px] font-medium text-zinc-300 sm:text-xs">{g.gameStatus === 3 ? g.gameDate : g.gameStatusText}</span>
              </span>
              <span className="mt-1.5 flex flex-col gap-1 font-display text-xl leading-tight font-bold tabular-nums sm:text-2xl">
                {[g.awayTeam, g.homeTeam].map((t, i) => (
                  <span key={t.teamId} className="flex items-baseline justify-between gap-2">
                    <span className="text-zinc-100">
                      {t.teamTricode}
                      <span className="sr-only">{i === 1 ? " home" : " away"}</span>
                    </span>
                    <span className="text-zinc-50">{g.gameStatus === 1 ? "" : t.score}</span>
                  </span>
                ))}
              </span>
              {g.gameStatus === 3 && g.gameStatusText.toLowerCase() !== "final" && <span className="mt-1 text-xs text-zinc-400">{g.gameStatusText}</span>}
            </button>
            {active && games.length > 4 && (
              <a href="#selected-game" className="min-h-11 px-2 py-3 text-center text-xs text-amber-300">View selected game</a>
            )}
            {g.gameStatus === 3 && (
              <div className="grid min-h-12 border-t border-zinc-800 sm:min-h-0">
                <FinalGameFilmRoom game={g} publishedGameIds={publishedGameIds} />
              </div>
            )}
          </div>
        );
      })}
      {games.length > 6 && (
        <button className="col-span-full min-h-11 text-sm text-amber-300" type="button"
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer games" : `Show all ${games.length} games`}
        </button>
      )}
    </div>
  );
}

function FinalGameFilmRoom({
  game,
  publishedGameIds,
}: {
  game: LiveScoreboardGame | ProvisionalLiveGame | GameIndexEntry;
  publishedGameIds: PublishedGameIds;
}) {
  if (typeof publishedGameIds !== "string" && publishedGameIds.has(game.gameId)) {
    const away = "awayTeam" in game ? game.awayTeam.teamTricode : game.away.tricode;
    const home = "homeTeam" in game ? game.homeTeam.teamTricode : game.home.tricode;
    return (
      <Link
        to="/game/$gameId"
        params={{ gameId: game.gameId }}
        aria-label={`Open Film Room for ${away} at ${home}`}
        data-testid={`live-film-room-link-${game.gameId}`}
        className="flex min-h-11 items-center justify-between rounded-b-xl px-2.5 py-2 text-xs font-semibold text-amber-300 sm:text-sm hover:bg-amber-400/10 hover:underline focus-visible:outline-2 focus-visible:outline-sky-400"
      >
        Open Film Room <span aria-hidden="true">→</span>
      </Link>
    );
  }
  return (
    <p data-testid={`live-film-room-status-${game.gameId}`} className="px-2.5 py-2 text-xs text-zinc-400">
      {publishedGameIds === "checking"
        ? "Checking Film Room…"
        : publishedGameIds === "unavailable"
          ? "Film Room status unavailable"
          : "Film Room pending publication"}
    </p>
  );
}

// ---------- Inspector ----------

function Inspector(props: {
  state: GameState;
  selectedId: string | null;
  card: LiveScoreboardGame | null;
  publishedEntry: GameIndexEntry | undefined;
  publishedGameIds: PublishedGameIds;
  split: Split;
  team: Side | undefined;
  priors: Priors;
  onTeam: (side: Side) => void;
  onSplit: (split: Split) => void;
  onRetry: () => void;
}) {
  const { state, selectedId, card, publishedEntry, publishedGameIds } = props;
  if (state.status === "idle") return null;
  if (state.status === "loading" || (selectedId !== null && state.gameId !== selectedId)) {
    return <div data-testid="live-inspector-loading" className="card h-64 animate-pulse" role="status" aria-label="Loading game" />;
  }
  if (state.status === "not_started" && card && card.gameStatus !== 3) {
    const tip = formatTipoff(card.gameTimeUTC);
    return (
      <div data-testid="live-tipoff-pending" className="card p-5 text-center">
        <h2 className="text-lg font-semibold text-zinc-100">
          {card.gameStatus === 2 ? "Waiting for live play-by-play" : "Tip-off pending"}
        </h2>
        <p className="mt-1 text-sm text-zinc-400">
          {card.awayTeam.teamTricode} @ {card.homeTeam.teamTricode}
          {card.gameStatusText ? ` · ${card.gameStatusText}` : ""}
          {card.gameStatus === 1 && tip ? ` · ${tip}` : ""}
        </p>
        {card.gameStatus === 2 ? (
          <button type="button" onClick={props.onRetry} className="mt-2 min-h-11 px-3 text-sm font-medium text-amber-300 hover:underline">
            Retry play-by-play
          </button>
        ) : (
          <p className="mt-1 text-sm text-zinc-400">Play-by-play appears here once the game starts.</p>
        )}
      </div>
    );
  }
  if (state.status === "error" || state.status === "not_started") {
    return (
      <div data-testid="live-inspector-error" role="alert" className="card border-rose-500/40 p-4 text-sm">
        <p className="text-rose-200">Couldn&apos;t load this game from the NBA Live CDN.</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={props.onRetry}
            className="rounded-md bg-amber-400/15 px-3 py-1 text-xs font-medium text-amber-200 ring-1 ring-amber-400/50"
          >
            Retry
          </button>
          {publishedEntry && <FinalGameFilmRoom game={publishedEntry} publishedGameIds={publishedGameIds} />}
        </div>
      </div>
    );
  }
  return (
    <>
      {card === null && state.game.gameStatus === 3 && (
        <div className="card">
          <FinalGameFilmRoom game={state.game} publishedGameIds={props.publishedGameIds} />
        </div>
      )}
      <GameInspector {...props} game={state.game} />
    </>
  );
}

function GameInspector({
  game,
  split,
  team,
  priors,
  onTeam,
  onSplit,
}: {
  game: ProvisionalLiveGame;
  split: Split;
  team: Side | undefined;
  priors: Priors;
  onTeam: (side: Side) => void;
  onSplit: (split: Split) => void;
}) {
  const focusSide: Side =
    game.collapse.peakLeadTeamTricode === game.awayTeam.teamTricode && game.collapse.peakLeadTeamTricode !== null ? "away" : "home";
  const side = team ?? focusSide;
  const t = side === "home" ? game.homeTeam : game.awayTeam;
  const shots = game.shots.filter(
    (s) => s.teamTricode === t.teamTricode && (split === "all" || (split === "q4" ? s.period === 4 : s.isClutch)),
  );
  const splitLabel = split === "all" ? "All" : split === "q4" ? "Q4" : "Clutch";

  return (
    <section data-testid="live-inspector" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-3xl font-bold text-zinc-50">
          {game.awayTeam.teamTricode} {game.awayTeam.score} @ {game.homeTeam.teamTricode} {game.homeTeam.score}
          <span className="ml-2 font-sans text-sm font-normal text-zinc-400">{game.gameStatusText}</span>
        </h2>
        <span className="font-mono text-[11px] text-zinc-500">{game.gameId}</span>
      </div>

      <CollapseBanner game={game} />
      <MarginChart game={game} />

      <div className="flex flex-wrap items-center gap-2" aria-label="Team and split">
        <div className="segmented" role="group" aria-label="Team">
          {(["away", "home"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-testid={`live-team-${s}`}
              aria-pressed={side === s}
              onClick={() => onTeam(s)}
              className="segment"
            >
              {(s === "home" ? game.homeTeam : game.awayTeam).teamTricode}
              <span className="ml-1 text-[11px] font-normal">{s === "home" ? "Home" : "Away"}</span>
            </button>
          ))}
        </div>
        <div className="segmented" role="group" aria-label="Split" onKeyDown={segmentKeys}>
          {(["all", "q4", "clutch"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-testid={`live-split-${s}`}
              aria-pressed={split === s}
              tabIndex={split === s ? 0 : -1}
              onClick={() => onSplit(s)}
              className="segment"
            >
              {s === "all" ? "All" : s === "q4" ? "Q4" : "Clutch"}
            </button>
          ))}
        </div>
      </div>

      <p role="status" className="text-sm text-zinc-300">
        {t.teamTricode} · {splitLabel} · {shots.length} FGA{split === "clutch" && ` · ${clutchRule}`}
      </p>
      <SplitKpis team={t} split={split} />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <LiveShotChart shots={shots} label={`${t.teamTricode} · ${splitLabel}`} />
        <LiveZoneTable team={t} split={split} priors={priors} />
      </div>

      <PlayersTable team={t} final={game.gameStatus === 3} />

      <p className="text-[11px] text-zinc-500" data-testid="live-data-note">
        {game.dataNote}
      </p>
    </section>
  );
}

function CollapseBanner({ game }: { game: ProvisionalLiveGame }) {
  const c = game.collapse;
  const peak = `${c.peakLeadTeamTricode} led by ${c.peakLead} in Q4${c.peakLeadClock ? ` (${c.peakLeadClock})` : ""}`;
  if (c.collapseStatus === "collapse_watch") {
    return (
      <div
        data-testid="live-collapse-banner"
        data-status="collapse_watch"
        role="status"
        className="rounded-xl border border-amber-400/70 bg-amber-400/15 px-3 py-2 text-sm text-amber-100"
      >
        <b className="font-semibold text-amber-300">Collapse watch</b> · {peak} · swing{" "}
        <span className="font-mono">{c.swingMargin}</span> pts
      </div>
    );
  }
  if (c.collapseStatus === "provisional_collapse") {
    return (
      <div
        data-testid="live-collapse-banner"
        data-status="provisional_collapse"
        role="status"
        className="rounded-xl border border-rose-500/50 bg-rose-500/10 px-3 py-2 text-sm text-rose-100"
      >
        <span className="mr-1.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-rose-200 ring-1 ring-rose-400/40">
          Provisional collapse
        </span>
        {peak} and lost · <span className="font-mono">{c.swingMargin}</span>-point swing
      </div>
    );
  }
  return (
    <div
      data-testid="live-collapse-banner"
      data-status="none"
      className="rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400"
    >
      No collapse signal · Q4 peak lead {game.homeTeam.teamTricode} {game.q4PeakLead.home} · {game.awayTeam.teamTricode}{" "}
      {game.q4PeakLead.away}
    </div>
  );
}

/** Elapsed game seconds: 12:00 quarters, 5:00 overtimes. */
const elapsed = (period: number, clockSeconds: number) =>
  period <= 4 ? (period - 1) * 720 + (720 - clockSeconds) : 2880 + (period - 5) * 300 + (300 - clockSeconds);

function MarginChart({ game }: { game: ProvisionalLiveGame }) {
  const W = 900;
  const H = 170;
  const PAD_Y = 14;
  const points = game.timeline;
  const maxPeriod = Math.max(4, ...points.map((p) => p.period));
  const total = elapsed(maxPeriod, 0);
  const maxAbs = Math.max(5, ...points.map((p) => Math.abs(p.homeMargin)));
  const x = (t: number) => (t / total) * W;
  const y = (m: number) => H / 2 - (m / maxAbs) * (H / 2 - PAD_Y);
  let d = `M${x(0)} ${y(0)}`;
  for (const p of points) {
    d += ` H${x(elapsed(p.period, p.clockSeconds)).toFixed(1)} V${y(p.homeMargin).toFixed(1)}`;
  }
  const peak = points.find((p) => p.actionNumber === game.collapse.peakLeadActionNumber) ?? null;
  const singleton = points.length === 1 ? points[0] : null;
  const periods = Array.from({ length: maxPeriod }, (_, i) => i + 1);

  return (
    <section className="card p-3" data-testid="live-margin-chart">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">
        Score margin <span className="font-normal text-zinc-400">· {game.homeTeam.teamTricode} perspective</span>
      </h3>
      {points.length === 0 ? <p className="text-sm text-zinc-400">No score updates yet.</p> : (
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-xs text-zinc-300 sm:text-sm" data-testid="live-margin-scroll">
          <div className="flex flex-col justify-between py-1 text-right">
            <span>{game.homeTeam.teamTricode} +{maxAbs}</span>
            <span>Tie</span>
            <span>{game.awayTeam.teamTricode} +{maxAbs}</span>
          </div>
          <div className="relative">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              role="img"
              aria-label="Home score margin by game time"
              className="block h-32 w-full sm:h-48"
            >
              <rect x={x(2160)} y={0} width={x(2880) - x(2160)} height={H} className="fill-amber-400/5" />
              {periods.slice(1).map((p) => (
                <line
                  key={p}
                  x1={x(elapsed(p, p <= 4 ? 720 : 300))}
                  x2={x(elapsed(p, p <= 4 ? 720 : 300))}
                  y1={0}
                  y2={H}
                  vectorEffect="non-scaling-stroke"
                  className="stroke-zinc-800"
                />
              ))}
              <line x1={0} x2={W} y1={y(0)} y2={y(0)} className="stroke-zinc-600" strokeDasharray="4 3" />
              <path d={d} vectorEffect="non-scaling-stroke" className="fill-none stroke-sky-400" strokeWidth={1.8} />
            </svg>
            {singleton && (
              <span data-testid="live-single-point" className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-sky-400"
                style={{ left: `${100 * elapsed(singleton.period, singleton.clockSeconds) / total}%`, top: `${100 * y(singleton.homeMargin) / H}%` }} />
            )}
            {peak && (
              <span
                data-testid="live-peak-marker"
                className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-zinc-950 bg-amber-400"
                style={{ left: `${100 * elapsed(peak.period, peak.clockSeconds) / total}%`, top: `${100 * y(peak.homeMargin) / H}%` }}
                title={`Q4 peak: ${game.collapse.peakLeadTeamTricode} +${game.collapse.peakLead} (${game.collapse.peakLeadClock})`}
              />
            )}
          </div>
          <div className="col-start-2 flex pt-1 text-center text-zinc-400">
            {periods.map((period) => (
              <span key={period} style={{ width: `${100 * (period <= 4 ? 720 : 300) / total}%` }}>
                {formatPeriodLabel(period)}
              </span>
            ))}
          </div>
        </div>
      )}
      {points.length > 0 && (
        <details className="mt-2 text-sm text-zinc-300">
          <summary className="py-2">Score margin by play ({points.length})</summary>
          <ol className="max-h-48 overflow-y-auto" tabIndex={0} aria-label="Home margin by play">
            {points.map((p) => <li key={p.actionNumber}>#{p.actionNumber} · {formatPeriodLabel(p.period)} {p.clockDisplay} · {formatSigned(p.homeMargin, 0)}</li>)}
          </ol>
        </details>
      )}
    </section>
  );
}

function SplitKpis({ team, split }: { team: LiveTeam; split: Split }) {
  const s = team.splits[split];
  const items: readonly { id: string; label: string; value: string; sub?: string; hint?: string }[] = [
    { id: "fg", label: "FG%", value: formatPct(s.fgPct), sub: `${s.fgm}/${s.fga}` },
    { id: "efg", label: "eFG%", value: formatPct(s.efgPct) },
    { id: "3pt", label: "3PT", value: `${s.fg3m}/${s.fg3a}`, sub: formatPct(s.fg3Pct) },
    { id: "rim", label: "Rim share", value: formatPct(s.rimShare), hint: "Share of half-court FGA at the rim" },
    { id: "mid", label: "Midrange share", value: formatPct(s.midrangeShare), hint: "Share of half-court FGA from midrange" },
    { id: "ast", label: "Ast'd %", value: formatPct(s.assistedRate), hint: "Share of made field goals that were assisted" },
    { id: "tov", label: "TOV", value: String(s.turnovers) },
  ];
  return (
    <div data-testid="live-kpis" className="card grid grid-cols-3 gap-px sm:grid-cols-4 overflow-hidden bg-zinc-800 lg:grid-cols-7">
      {items.map((k) => (
        <div key={k.id} className={`bg-zinc-900 px-1.5 py-2 sm:px-3 ${k.id === "tov" ? "col-span-3 sm:col-span-2 lg:col-span-1" : ""}`} title={k.hint}>
          <div className="stat-label max-sm:tracking-normal">{k.label}</div>
          <div className="mt-0.5 text-base font-semibold tabular-nums text-zinc-50 sm:text-lg" data-testid={`live-kpi-${k.id}`}>
            {k.value}
          </div>
          {k.sub && <div className="font-mono text-[11px] text-zinc-500">{k.sub}</div>}
        </div>
      ))}
    </div>
  );
}

const xPath = (x: number, y: number, s: number) => `M${x - s} ${y - s} L${x + s} ${y + s} M${x + s} ${y - s} L${x - s} ${y + s}`;
const isHalfCourt = (zone: LiveShot["zone"]): zone is HalfCourtZone => (HALF_COURT_ZONES as readonly string[]).includes(zone);

function LiveShotChart({ shots, label }: { shots: readonly LiveShot[]; label: string }) {
  const plotted = shots.filter((s) => s.x !== null && s.y !== null && isHalfCourt(s.zone));
  const heaves = shots.filter((s) => s.zone === "heave").length;
  const mapped = new Set(plotted.map((s) => s.actionNumber));
  return (
    <section className="card p-3" data-testid="live-shot-chart">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">
        Shot chart <span className="font-normal text-zinc-400">· {label} · {shots.length} FGA</span>
      </h3>
      <p className="mb-2 text-sm text-zinc-300">
        {shots.length === 0 ? "No attempts for this split." :
          `${plotted.length} of ${shots.length} mapped · ${heaves} heaves · ${shots.length - plotted.length - heaves} unknown locations`}
      </p>
      <svg viewBox="0 0 500 470" role="img" aria-label={`${label} shot chart`} className="mx-auto block h-auto max-h-80 w-full">
        <rect x={0} y={0} width={500} height={470} className="fill-zinc-800/40" />
        <CourtLines />
        {plotted.map((s) => {
          const cx = HOOP_X + (s.x ?? 0);
          const cy = Math.min(460, Math.max(10, HOOP_Y + (s.y ?? 0)));
          return (
            <g key={s.actionNumber} data-testid={`live-shot-${s.actionNumber}`} data-made={s.made}>
              <title>{`#${s.actionNumber} · ${formatPeriodLabel(s.period)} ${s.clockDisplay} · ${s.playerName} · ${ZONE_LABELS[s.zone].name} · ${s.made ? "Made" : "Missed"}`}</title>
              {s.made ? (
                <circle cx={cx} cy={cy} r={7} className="fill-emerald-500/80 stroke-emerald-300" strokeWidth={1.5} />
              ) : (
                <path d={xPath(cx, cy, 6)} className="fill-none stroke-rose-400" strokeWidth={2.5} strokeLinecap="round" />
              )}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex justify-center gap-3 text-[11px] text-zinc-400">
        <span className="flex items-center gap-1">
          <span className="inline-block size-2 rounded-full bg-emerald-500" /> made
        </span>
        <span className="flex items-center gap-1">
          <span className="font-bold text-rose-400">×</span> miss
        </span>
      </div>
      {shots.length > 0 && (
        <details className="text-sm text-zinc-300">
          <summary className="min-h-11 py-3">Browse attempts ({shots.length})</summary>
          <ol className="max-h-56 divide-y divide-zinc-700 overflow-y-auto" tabIndex={0} aria-label={`${label} attempts`}>
            {shots.map((shot) => (
              <li key={shot.actionNumber} className="min-h-11 py-2">
                #{shot.actionNumber} · {formatPeriodLabel(shot.period)} {shot.clockDisplay} · {shot.playerName} · {shot.made ? "Made" : "Missed"} {shot.shotValue}PT · {ZONE_LABELS[shot.zone].name}
                {!mapped.has(shot.actionNumber) && " · Not mapped"}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

function LiveZoneTable({ team, split, priors }: { team: LiveTeam; split: Split; priors: Priors }) {
  const zones = team.splits[split].chart.zones;
  const th = "px-1.5 py-1 text-right font-medium";
  return (
    <section className="card p-3" data-testid="live-zone-breakdown">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">5-Zone Breakdown</h3>
      <p className="mb-2 text-xs text-zinc-300">
        {priors === "loading" ? "Loading comparison…" : priors === "unavailable" ?
          "Comparison unavailable. Refresh to retry." : `${priors.label}. FG% differences in percentage points.`}
      </p>
      <p className="mb-1 text-xs text-zinc-400 min-[410px]:hidden">Swipe for more stats →</p>
      <div className="scrollbar-thin overflow-x-auto" tabIndex={0} role="region" aria-label="Live shot zones">
        <table className="w-full min-w-[360px] text-xs tabular-nums">
          <thead className="stat-label">
            <tr>
              <th className="sticky left-0 bg-zinc-900 px-1.5 py-1 text-left font-medium">Zone</th>
              <th className={th}>FGM/FGA</th>
              <th className={th}>Share</th>
              <th className={th}>FG%</th>
              <th className={th}>ΔFG% (pp)</th>
            </tr>
          </thead>
          <tbody>
            {HALF_COURT_ZONES.map((zone) => {
              const row = zones.find((z) => z.zone === zone);
              const reference = typeof priors === "string" ? null : priors.data;
              const deltaPp = row?.fgPct == null || !reference?.league.all.zones.find((z) => z.zone === zone)?.fga
                ? null : (row.fgPct - reference.leagueZonePriors[zone]) * 100;
              const tone =
                deltaPp === null || Math.abs(deltaPp) < 0.05 ? "text-zinc-300" : deltaPp > 0 ? "text-orange-300" : "text-sky-300";
              return (
                <tr key={zone} className="border-t border-zinc-800/70">
                  <td className="sticky left-0 bg-zinc-900 px-1.5 py-2 text-zinc-200">{ZONE_LABELS[zone].name}</td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-100" data-testid={`live-zone-${zone}`}>
                    {row?.fgm ?? 0}/{row?.fga ?? 0}
                  </td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{formatPct(row?.share ?? null)}</td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{formatPct(row?.fgPct ?? null)}</td>
                  <td className={`px-1.5 py-1 text-right font-mono ${tone}`}>{deltaPp === null ? "—" : formatSigned(deltaPp, 1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function PlayersTable({ team, final }: { team: LiveTeam; final: boolean }) {
  const players = [...team.players].sort((a, b) => Number(b.oncourt) - Number(a.oncourt));
  const th = "px-1.5 py-1 text-right font-medium";
  return (
    <section className="card p-3" data-testid="live-players">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">
        {final ? "Closing 5" : "On-Court 5"} · Full-game box score · {team.teamTricode}
      </h3>
      <p className="mb-1 text-xs text-zinc-400 sm:hidden">Swipe for more stats →</p>
      <div className="scrollbar-thin overflow-x-auto" tabIndex={0} role="region" aria-label="Player box score">
        <table className="w-full min-w-[520px] text-xs tabular-nums">
          <thead className="stat-label">
            <tr>
              <th className="sticky left-0 bg-zinc-900 px-1.5 py-1 text-left font-medium">Player</th>
              <th className={th}>PTS</th>
              <th className={th}>FG</th>
              <th className={th}>3PT</th>
              <th className={th}>AST</th>
              <th className={th}>TOV</th>
              <th className={th}>REB</th>
              <th className={th}>+/-</th>
            </tr>
          </thead>
          <tbody>
            {players.map((p) => (
              <tr
                key={p.personId}
                data-testid={`live-player-${p.personId}`}
                className={`border-t border-zinc-800/70 ${p.oncourt ? "bg-[color-mix(in_srgb,var(--color-amber-400)_5%,var(--color-zinc-900))]" : "bg-zinc-900"}`}
              >
                <td className="sticky left-0 bg-inherit px-1.5 py-2 text-zinc-200 max-sm:max-w-28 sm:whitespace-nowrap">
                  {p.nameI || p.name}
                  {p.oncourt && (
                    <span
                      data-testid={`live-oncourt-${p.personId}`}
                      className="ml-1.5 inline-block whitespace-nowrap rounded-full bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                    >
                      {final ? "Closing 5" : "On Court"}
                    </span>
                  )}
                  {p.starter && <span className="ml-1 text-[11px] font-normal">starter</span>}
                </td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-50">{p.points}</td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">
                  {p.fgm}/{p.fga}
                </td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">
                  {p.fg3m}/{p.fg3a}
                </td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{p.assists}</td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{p.turnovers}</td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{p.rebounds}</td>
                <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{formatSigned(p.plusMinus)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
