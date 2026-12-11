import { getRouteApi, Link } from "@tanstack/react-router";
import { type JSX, useCallback, useEffect, useMemo, useState } from "react";
import type {
  LiveScoreboardGame,
  LiveScoreboardResponse,
  LiveShot,
  LiveTeam,
  ProvisionalLiveGame,
} from "../../shared/live.js";
import type { GameIndex } from "../../shared/schemas.js";
import { CourtLines, HOOP_X, HOOP_Y } from "../components/HalfCourtSvg.js";
import { fetchLiveScoreboard, fetchProvisionalGame, fetchRecentGames, LiveApiError } from "../data/liveClient.js";
import {
  formatPct,
  formatPeriodLabel,
  formatSigned,
  HALF_COURT_ZONES,
  type HalfCourtZone,
  LEAGUE_AVG_ZONE_FG,
  ZONE_LABELS,
} from "../data/templates.js";
import { type LiveSearch, useRevisionClient } from "../router.js";

// Slice 3 "Live Tonight": provisional same-night analysis from the /api/live/* proxy (cdn.nba.com).
// Everything here is deterministic TypeScript; no AI runs on provisional games.

const routeApi = getRouteApi("/live");

const AUTO_REFRESH_MS = 30_000;

type Side = "home" | "away";
type Split = "all" | "q4" | "clutch";
type Priors = Record<HalfCourtZone, number>;
type IndexStatus = "checking" | "unavailable";
type PublishedGameIds = ReadonlySet<string> | IndexStatus;

type SlateState =
  | { status: "loading" }
  | { status: "error"; error: LiveApiError | Error }
  | { status: "ready"; mode: "today" | "recent"; slate: LiveScoreboardResponse; offDayDate: string | null };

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

export function LiveTonightPage(): JSX.Element {
  const search: LiveSearch = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const client = useRevisionClient();
  const slateMode = search.slate ?? "today";
  const split: Split = search.split ?? "all";

  const update = useCallback(
    (patch: Partial<LiveSearch>, replace = false) => void navigate({ search: (prev: LiveSearch) => ({ ...prev, ...patch }), replace }),
    [navigate],
  );

  // League zone priors from the committed season baselines (optional decoration: never moves the revision).
  const [priors, setPriors] = useState<Priors | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    client
      .loadBaselines({ signal: controller.signal, recoverSkew: false })
      .then((b) => {
        if (!controller.signal.aborted) setPriors(b.leagueZonePriors);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPriors(null);
      });
    return () => controller.abort();
  }, [client]);

  const [indexTick, setIndexTick] = useState(0);
  const [filmRoomIndex, setFilmRoomIndex] = useState<GameIndex | IndexStatus>("checking");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const unsubscribe = client.subscribe(({ index }) => setFilmRoomIndex(index));
    client.loadIndex({ force: true, signal }).then(
      ({ index }) => {
        if (!signal.aborted) setFilmRoomIndex(client.getIndex() ?? index);
      },
      () => {
        if (!signal.aborted) setFilmRoomIndex("unavailable");
      },
    );
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [client, indexTick]);
  const publishedGameIds = useMemo(
    () => typeof filmRoomIndex === "string" ? filmRoomIndex : new Set(filmRoomIndex.games.map((game) => game.gameId)),
    [filmRoomIndex],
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
        setSlateState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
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
        if (!controller.signal.aborted) setGameState({ status: "ready", gameId: selectedId, game });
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
  const refresh = useCallback(() => {
    setFilmRoomIndex("checking");
    setIndexTick((n) => n + 1);
    setSlateTick((n) => n + 1);
    setGameTick((n) => n + 1);
  }, []);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const selectedLive =
    (gameState.status === "ready" && gameState.gameId === selectedId && gameState.game.gameStatus === 2) ||
    selectedCard?.gameStatus === 2;
  const slateLive = games.some((g) => g.gameStatus === 2);
  const shouldPoll = autoRefresh && (selectedLive || slateLive);
  useEffect(() => {
    if (!shouldPoll) return;
    const trigger = () => {
      if (document.visibilityState !== "visible") return;
      setSlateTick((n) => n + 1);
      if (selectedLive) setGameTick((n) => n + 1);
    };
    const timer = setInterval(trigger, AUTO_REFRESH_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") trigger();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [shouldPoll, selectedLive]);

  return (
    <div className="flex flex-col gap-4" data-testid="live-tonight">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl">Live Tonight</h1>
          <span
            data-testid="live-provisional-badge"
            className="rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-200"
            title="Lineup on/off swings and official possession rates wait for the nightly SportsDataverse bake"
          >
            Provisional · NBA Live CDN
          </span>
        </div>
        <p className="text-sm text-zinc-400">
          Same-night box score, margin, and shot splits computed live from cdn.nba.com. Lineup on/off and official
          possession rates wait for the nightly SportsDataverse bake.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-md border border-zinc-800 p-0.5" role="group" aria-label="Slate">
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
                className={toggleClass(slateMode === mode)}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="live-refresh"
            onClick={refresh}
            className="rounded-md border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
          >
            Refresh
          </button>
          <label className="flex items-center gap-1.5 text-xs text-zinc-400">
            <input
              type="checkbox"
              data-testid="live-auto-refresh"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="accent-amber-400"
            />
            Auto-refresh (30s)
          </label>
        </div>
      </header>

      {(slateState.status === "loading" || (slateState.status === "ready" && !slateReady)) && <LiveSkeleton />}
      {slateState.status === "error" && <LiveErrorCard onRetry={refresh} />}
      {slateReady && (
        <>
          {slateState.offDayDate !== null && (
            <div
              data-testid="live-offday-banner"
              role="status"
              className="card border-sky-500/30 px-3 py-2 text-sm text-sky-200"
            >
              No NBA games scheduled today ({formatIsoDate(slateState.offDayDate || null)}) — showing recent final games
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
          <Inspector
            state={gameState}
            selectedId={selectedId}
            card={selectedCard}
            publishedGameIds={publishedGameIds}
            split={split}
            team={search.team}
            priors={priors ?? LEAGUE_AVG_ZONE_FG}
            onTeam={(team) => update({ team }, true)}
            onSplit={(s) => update({ split: s === "all" ? undefined : s }, true)}
            onRetry={() => setGameTick((n) => n + 1)}
          />
        </>
      )}
    </div>
  );
}

const toggleClass = (active: boolean) =>
  `whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-sky-400 ${
    active ? "bg-amber-400/15 text-amber-200 ring-1 ring-amber-400/50" : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
  }`;

function LiveSkeleton() {
  return (
    <div data-testid="live-loading" role="status" aria-label="Loading live games" className="flex animate-pulse flex-col gap-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card h-20" />
        ))}
      </div>
      <div className="card h-64" />
      <span className="sr-only">Loading live games…</span>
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
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" data-testid="live-scoreboard">
      {games.map((g) => {
        const active = g.gameId === selectedId;
        return (
          <div
            key={g.gameId}
            className={`card flex min-w-0 flex-col transition-colors ${
              active ? "border-amber-400/70 bg-amber-400/5" : "hover:border-zinc-600"
            }`}
          >
            <button
              type="button"
              data-testid={`live-game-card-${g.gameId}`}
              aria-pressed={active}
              onClick={() => onSelect(g.gameId)}
              className="flex grow flex-col rounded-xl px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              <span className="flex items-center justify-between gap-1">
                <StatusBadge status={g.gameStatus} />
                <span className="truncate text-[10px] text-zinc-500">{g.gameStatus === 3 ? g.gameDate : g.gameStatusText}</span>
              </span>
              <span className="mt-1.5 flex flex-col gap-0.5 font-mono text-sm tabular-nums">
                {[g.awayTeam, g.homeTeam].map((t, i) => (
                  <span key={t.teamId} className="flex items-baseline justify-between gap-2">
                    <span className="text-zinc-200">
                      {i === 1 && <span className="mr-0.5 text-zinc-500">@</span>}
                      {t.teamTricode}
                    </span>
                    <span className="text-zinc-50">{g.gameStatus === 1 ? "" : t.score}</span>
                  </span>
                ))}
              </span>
              {g.gameStatus === 3 && <span className="mt-1 block truncate text-[10px] text-zinc-500">{g.gameStatusText}</span>}
            </button>
            {g.gameStatus === 3 && (
              <div className="grid min-h-12 border-t border-zinc-800 sm:min-h-0">
                <FinalGameFilmRoom game={g} publishedGameIds={publishedGameIds} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function FinalGameFilmRoom({
  game,
  publishedGameIds,
}: {
  game: LiveScoreboardGame | ProvisionalLiveGame;
  publishedGameIds: PublishedGameIds;
}) {
  if (typeof publishedGameIds !== "string" && publishedGameIds.has(game.gameId)) {
    return (
      <Link
        to="/game/$gameId"
        params={{ gameId: game.gameId }}
        aria-label={`Open Film Room for ${game.awayTeam.teamTricode} at ${game.homeTeam.teamTricode}`}
        data-testid={`live-film-room-link-${game.gameId}`}
        className="block rounded-b-xl px-2.5 py-2 text-xs font-medium text-amber-300 hover:bg-amber-400/10 hover:underline focus-visible:outline-2 focus-visible:outline-sky-400"
      >
        Open Film Room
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
  publishedGameIds: PublishedGameIds;
  split: Split;
  team: Side | undefined;
  priors: Priors;
  onTeam: (side: Side) => void;
  onSplit: (split: Split) => void;
  onRetry: () => void;
}) {
  const { state, selectedId, card } = props;
  if (state.status === "idle") return null;
  if (state.status === "loading" || (selectedId !== null && state.gameId !== selectedId)) {
    return <div data-testid="live-inspector-loading" className="card h-64 animate-pulse" role="status" aria-label="Loading game" />;
  }
  if (state.status === "not_started" && card?.gameStatus !== 3) {
    const tip = card ? formatTipoff(card.gameTimeUTC) : null;
    return (
      <div data-testid="live-tipoff-pending" className="card p-5 text-center">
        <h2 className="text-base font-semibold text-zinc-100">Tip-off pending</h2>
        <p className="mt-1 text-sm text-zinc-400">
          {card ? `${card.awayTeam.teamTricode} @ ${card.homeTeam.teamTricode}` : `Game ${state.gameId}`}
          {card && card.gameStatus === 1 && card.gameStatusText ? ` · ${card.gameStatusText}` : ""}
          {tip ? ` · ${tip}` : ""}
        </p>
        <p className="mt-1 text-xs text-zinc-500">Play-by-play appears here once the game starts.</p>
      </div>
    );
  }
  if (state.status === "error" || state.status === "not_started") {
    return (
      <div data-testid="live-inspector-error" role="alert" className="card border-rose-500/40 p-4 text-sm">
        <p className="text-rose-200">Couldn&apos;t load this game from the NBA Live CDN.</p>
        <button
          type="button"
          onClick={props.onRetry}
          className="mt-2 rounded-md bg-amber-400/15 px-3 py-1 text-xs font-medium text-amber-200 ring-1 ring-amber-400/50"
        >
          Retry
        </button>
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
        <h2 className="text-lg font-semibold text-zinc-50">
          {game.awayTeam.teamTricode} {game.awayTeam.score} @ {game.homeTeam.teamTricode} {game.homeTeam.score}
          <span className="ml-2 text-sm font-normal text-zinc-400">{game.gameStatusText}</span>
        </h2>
        <span className="font-mono text-[11px] text-zinc-500">{game.gameId}</span>
      </div>

      <CollapseBanner game={game} />
      <MarginChart game={game} />

      <div className="flex flex-wrap items-center gap-2" aria-label="Team and split">
        <div className="flex rounded-md border border-zinc-800 p-0.5" role="group" aria-label="Team">
          {(["away", "home"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-testid={`live-team-${s}`}
              aria-pressed={side === s}
              onClick={() => onTeam(s)}
              className={toggleClass(side === s)}
            >
              {(s === "home" ? game.homeTeam : game.awayTeam).teamTricode}
              <span className="ml-1 text-[10px] text-zinc-500">{s === "home" ? "Home" : "Away"}</span>
            </button>
          ))}
        </div>
        <div className="flex rounded-md border border-zinc-800 p-0.5" role="group" aria-label="Split">
          {(["all", "q4", "clutch"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-testid={`live-split-${s}`}
              aria-pressed={split === s}
              onClick={() => onSplit(s)}
              className={toggleClass(split === s)}
            >
              {s === "all" ? "All" : s === "q4" ? "Q4" : "Clutch"}
            </button>
          ))}
        </div>
      </div>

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
  const PAD_L = 68;
  const PAD_R = 8;
  const PAD_Y = 14;
  const points = game.timeline;
  const maxPeriod = Math.max(4, ...points.map((p) => p.period));
  const total = elapsed(maxPeriod, 0);
  const maxAbs = Math.max(5, ...points.map((p) => Math.abs(p.homeMargin)));
  const x = (t: number) => PAD_L + (t / total) * (W - PAD_L - PAD_R);
  const y = (m: number) => H / 2 - (m / maxAbs) * (H / 2 - PAD_Y);
  let d = `M${x(0)} ${y(0)}`;
  for (const p of points) {
    d += ` H${x(elapsed(p.period, p.clockSeconds)).toFixed(1)} V${y(p.homeMargin).toFixed(1)}`;
  }
  const peak = points.find((p) => p.actionNumber === game.collapse.peakLeadActionNumber) ?? null;
  const periods = Array.from({ length: maxPeriod }, (_, i) => i + 1);

  return (
    <section className="card p-3" data-testid="live-margin-chart">
      <h3 className="mb-1 text-sm font-semibold text-zinc-100">
        Score margin <span className="font-normal text-zinc-400">· {game.homeTeam.teamTricode} perspective</span>
      </h3>
      <div className="scrollbar-thin overflow-x-auto" data-testid="live-margin-scroll">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Home score margin by game time" className="block h-auto w-full min-w-[560px]">
        <rect x={x(2160)} y={0} width={x(2880) - x(2160)} height={H} className="fill-amber-400/5" />
        {periods.slice(1).map((p) => (
          <line key={p} x1={x(elapsed(p, p <= 4 ? 720 : 300))} x2={x(elapsed(p, p <= 4 ? 720 : 300))} y1={0} y2={H} className="stroke-zinc-800" />
        ))}
        <line x1={PAD_L} x2={W - PAD_R} y1={y(0)} y2={y(0)} className="stroke-zinc-600" strokeDasharray="4 3" />
        <path d={d} className="fill-none stroke-sky-400" strokeWidth={1.8} />
        {peak && (
          <g data-testid="live-peak-marker">
            <circle cx={x(elapsed(peak.period, peak.clockSeconds))} cy={y(peak.homeMargin)} r={4.5} className="fill-amber-400 stroke-zinc-950" />
            <title>{`Q4 peak: ${game.collapse.peakLeadTeamTricode} +${game.collapse.peakLead} (${game.collapse.peakLeadClock})`}</title>
          </g>
        )}
        <text x={PAD_L - 6} y={PAD_Y + 4} textAnchor="end" className="fill-zinc-400 text-[13px]">
          {game.homeTeam.teamTricode} +{maxAbs}
        </text>
        <text x={PAD_L - 6} y={H - PAD_Y + 2} textAnchor="end" className="fill-zinc-400 text-[13px]">
          {game.awayTeam.teamTricode} +{maxAbs}
        </text>
        {periods.map((p) => (
          <text
            key={p}
            x={(x(elapsed(p, p <= 4 ? 720 : 300)) + x(elapsed(p, 0))) / 2}
            y={H - 2}
            textAnchor="middle"
            className="fill-zinc-500 text-[13px]"
          >
            {formatPeriodLabel(p)}
          </text>
        ))}
      </svg>
      </div>
    </section>
  );
}

function SplitKpis({ team, split }: { team: LiveTeam; split: Split }) {
  const s = team.splits[split];
  const items: readonly { id: string; label: string; value: string; sub?: string; hint?: string }[] = [
    { id: "fg", label: "FG%", value: formatPct(s.fgPct), sub: `${s.fgm}/${s.fga}` },
    { id: "efg", label: "eFG%", value: formatPct(s.efgPct) },
    { id: "3pt", label: "3PT", value: `${s.fg3m}/${s.fg3a}`, sub: formatPct(s.fg3Pct) },
    { id: "rim", label: "Rim %", value: formatPct(s.rimShare), hint: "Share of half-court FGA at the rim" },
    { id: "mid", label: "Mid %", value: formatPct(s.midrangeShare), hint: "Share of half-court FGA from midrange" },
    { id: "ast", label: "Ast'd %", value: formatPct(s.assistedRate), hint: "Share of made field goals that were assisted" },
    { id: "tov", label: "TOV", value: String(s.turnovers) },
  ];
  return (
    <div data-testid="live-kpis" className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
      {items.map((k) => (
        <div key={k.id} className="card px-3 py-2" title={k.hint}>
          <div className="text-[10px] font-medium uppercase tracking-wide text-zinc-500">{k.label}</div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-zinc-50" data-testid={`live-kpi-${k.id}`}>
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
  return (
    <section className="card p-3" data-testid="live-shot-chart">
      <h3 className="mb-1 text-sm font-semibold text-zinc-100">
        Shot chart <span className="font-normal text-zinc-400">· {label} · {shots.length} FGA</span>
      </h3>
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
    </section>
  );
}

function LiveZoneTable({ team, split, priors }: { team: LiveTeam; split: Split; priors: Priors }) {
  const zones = team.splits[split].chart.zones;
  const th = "px-1.5 py-1 text-right font-medium";
  return (
    <section className="card p-3" data-testid="live-zone-breakdown">
      <h3 className="mb-1.5 text-sm font-semibold text-zinc-100">5-Zone Breakdown</h3>
      <div className="scrollbar-thin overflow-x-auto">
        <table className="w-full min-w-[360px] text-xs tabular-nums">
          <thead className="text-[10px] uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-1.5 py-1 text-left font-medium">Zone</th>
              <th className={th}>FGM/FGA</th>
              <th className={th}>Share</th>
              <th className={th}>FG%</th>
              <th className={th}>vs Lg</th>
            </tr>
          </thead>
          <tbody>
            {HALF_COURT_ZONES.map((zone) => {
              const row = zones.find((z) => z.zone === zone);
              const deltaPp = row?.fgPct == null ? null : (row.fgPct - priors[zone]) * 100;
              const tone =
                deltaPp === null || Math.abs(deltaPp) < 0.05 ? "text-zinc-300" : deltaPp > 0 ? "text-orange-300" : "text-sky-300";
              return (
                <tr key={zone} className="border-t border-zinc-800/70">
                  <td className="px-1.5 py-1 text-zinc-200">{ZONE_LABELS[zone].name}</td>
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
      <h3 className="mb-1.5 text-sm font-semibold text-zinc-100">
        {final ? "Closing 5" : "On-Court 5"} &amp; box score · {team.teamTricode}
      </h3>
      <div className="scrollbar-thin overflow-x-auto">
        <table className="w-full min-w-[520px] text-xs tabular-nums">
          <thead className="text-[10px] uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-1.5 py-1 text-left font-medium">Player</th>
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
                className={`border-t border-zinc-800/70 ${p.oncourt ? "bg-amber-400/5" : ""}`}
              >
                <td className="whitespace-nowrap px-1.5 py-1 text-zinc-200">
                  {p.nameI || p.name}
                  {p.oncourt && (
                    <span
                      data-testid={`live-oncourt-${p.personId}`}
                      className="ml-1.5 rounded-full bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                    >
                      {final ? "Closing 5" : "On Court"}
                    </span>
                  )}
                  {p.starter && <span className="ml-1 text-[10px] text-zinc-500">starter</span>}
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
