import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import * as z from "zod/mini";
import type { GameIndexEntry } from "../../shared/schemas.js";
import { FinalScore, gameDateLabel, leadSummary } from "../components/GameSummary.js";
import type { RevisionSnapshot } from "../data/revisionClient.js";
import { useRevisionClient } from "../router.js";

const routeApi = getRouteApi("/");

const optionalDate = z.catch(z.optional(z.iso.date()), undefined);
export const CollapseExplorerSearchSchema = z.object({
  filter: z.catch(z.optional(z.enum(["collapse", "control"])), undefined),
  team: z.catch(z.optional(z.string().check(z.toUpperCase(), z.regex(/^[A-Z]{2,4}$/))), undefined),
  sort: z.catch(z.optional(z.literal("recent")), undefined),
  from: optionalDate,
  to: optionalDate,
});
export type CollapseExplorerSearch = z.infer<typeof CollapseExplorerSearchSchema>;

declare module "@tanstack/react-router" {
  interface HistoryState {
    explorerFilters?: CollapseExplorerSearch;
  }
}

type Filter = "all" | NonNullable<CollapseExplorerSearch["filter"]>;
const FILTERS: readonly { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "collapse", label: "Q4 Collapses" },
  { id: "control", label: "Non-Collapse / Control" },
];

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400";
const fieldControl = `min-h-11 w-full min-w-0 font-normal tracking-normal normal-case rounded-md border border-zinc-700 bg-zinc-950 px-2 text-base text-zinc-100 sm:min-h-[42px] sm:text-sm ${focusRing}`;
const dateLabel = "grid min-w-0 gap-1 stat-label max-[375px]:col-span-full max-[375px]:grid-cols-[6rem_1fr] max-[375px]:items-center";
type LoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: RevisionSnapshot }
  | { status: "error"; message: string };

function sortGames(games: readonly GameIndexEntry[], sort: CollapseExplorerSearch["sort"]): GameIndexEntry[] {
  return [...games].sort(
    (a, b) =>
      (sort === "recent" ? b.gameDate.localeCompare(a.gameDate) : 0) ||
      Number(b.collapseDetected) - Number(a.collapseDetected) ||
      b.peakQ4Lead - a.peakQ4Lead ||
      b.gameDate.localeCompare(a.gameDate),
  );
}

function ExplorerSkeleton() {
  return (
    <div data-testid="explorer-loading" role="status" aria-label="Loading revision index" className="flex animate-pulse flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="h-7 w-52 max-w-full rounded-md bg-zinc-800/80" />
        <div className="h-4 w-96 max-w-full rounded bg-zinc-800/60" />
      </div>
      <div className="card h-56 lg:h-24" />
      <div className="flex flex-col gap-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-2">
              <div className="h-4 w-44 max-w-full rounded bg-zinc-800/80" />
              <div className="h-3 w-28 rounded bg-zinc-800/60" />
            </div>
            <div className="h-5 w-36 rounded-full bg-zinc-800/70" />
          </div>
        ))}
      </div>
      <span className="sr-only">Loading revision index…</span>
    </div>
  );
}

const gameGrid = "grid grid-cols-[minmax(0,1fr)_5.75rem] items-center gap-x-2 gap-y-2 md:grid-cols-[1fr_2fr_1.7fr_1fr_6rem] md:gap-4";

function GameRow({ game, maxLead, filters }: { game: GameIndexEntry; maxLead: number; filters: CollapseExplorerSearch }) {
  const collapse = game.collapseDetected;
  return (
    <Link
      to="/game/$gameId"
      params={{ gameId: game.gameId }}
      state={{ explorerFilters: filters }}
      data-testid={`game-row-${game.gameId}`}
      className={`group ${gameGrid} relative px-3 py-4 transition-colors hover:bg-zinc-800/70 focus-visible:z-10 focus-visible:-outline-offset-2 sm:px-5 md:py-5`}
    >
      <time className="col-start-1 row-start-1 w-fit text-xs text-zinc-400 lg:text-sm" dateTime={game.gameDate}>{gameDateLabel(game.gameDate)}</time>
      <span className="col-span-2 row-start-2 text-[26px] md:col-span-1 md:row-auto md:text-2xl lg:text-3xl">
        <FinalScore game={game} />
      </span>
      <span className="flex max-w-60 flex-col gap-1.5 pr-3 text-sm font-medium">
        <span>{leadSummary(game, game.peakQ4Lead)}<span className="md:sr-only"> in Q4</span></span>
        <span className="h-1 overflow-hidden rounded-full bg-zinc-700/75" aria-hidden="true">
          <span
            className={`block h-full rounded-full ${collapse ? "bg-amber-400" : "bg-sky-400"}`}
            style={{ width: `${100 * Math.max(0, game.peakQ4Lead) / maxLead}%` }}
          />
        </span>
      </span>
      <span className="col-span-2 col-start-1 row-start-1 justify-self-end text-right text-xs md:col-auto md:row-auto md:justify-self-start md:text-left lg:text-sm">
        <span className={collapse ? "font-semibold text-amber-300" : "text-zinc-400"}>{collapse ? "Q4 collapse" : "No collapse"}</span>
        {game.findingCount > 0 && (
          <span className="text-xs text-zinc-300 md:block">
            <span className="md:hidden"> · </span>{game.findingCount} {game.findingCount === 1 ? "finding" : "findings"}
          </span>
        )}
      </span>
      <span className="flex items-center justify-end gap-1.5 text-sm font-semibold text-amber-300 group-hover:text-white">
        Film Room <span className="transition-transform group-hover:translate-x-1" aria-hidden="true">→</span>
      </span>
    </Link>
  );
}

export function CollapseExplorerPage() {
  const client = useRevisionClient();
  const filters = routeApi.useSearch();
  const { filter = "all", team, from, to, sort } = filters;
  const navigate = routeApi.useNavigate();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [expanded, setExpanded] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
    client
      .loadIndex({ signal: controller.signal, force: reloadToken > 0 })
      .then((snapshot) => {
        if (!controller.signal.aborted) setState({ status: "ready", snapshot });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
      });
    const unsubscribe = client.subscribe((snapshot) => {
      if (!controller.signal.aborted) setState({ status: "ready", snapshot });
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [client, reloadToken]);

  const retry = useCallback(() => setReloadToken((n) => n + 1), []);

  const games = state.status === "ready" ? state.snapshot.index.games : [];
  const teams = useMemo(() => [...new Set(games.flatMap((game) => [game.home.tricode, game.away.tricode]))].sort(), [games]);
  const visible = useMemo(
    () => sortGames(games.filter((game) =>
      (filter === "all" || game.collapseDetected === (filter === "collapse")) &&
      (!team || game.home.tricode === team || game.away.tricode === team) &&
      (!from || game.gameDate >= from) &&
      (!to || game.gameDate <= to),
    ), sort),
    [games, filter, team, from, to, sort],
  );

  function updateFilters(patch: CollapseExplorerSearch) {
    void navigate({ search: (previous) => ({ ...previous, ...patch }), replace: true, resetScroll: false });
  }

  if (state.status === "loading") {
    return <ExplorerSkeleton />;
  }
  if (state.status === "error") {
    return (
      <div className="card border-rose-500/40 p-6" role="alert">
        <h1 className="text-lg font-semibold text-rose-300">Couldn&apos;t load the game index</h1>
        <p className="mt-1 text-sm text-zinc-400">{state.message}</p>
        <button
          type="button"
          onClick={retry}
          className="mt-4 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm hover:bg-zinc-700"
        >
          Retry
        </button>
      </div>
    );
  }

  const { manifest } = state.snapshot;
  const maxLead = games.reduce((max, game) => Math.max(max, game.peakQ4Lead), 8);
  const collapseCount = games.filter((g) => g.collapseDetected).length;
  const reversedDates = Boolean(from && to && from > to);
  const dateErrorId = reversedDates ? "explorer-date-error" : undefined;

  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title">Collapse Explorer</h1>
          <p className="mt-2 text-sm text-zinc-300 sm:text-base">
            A team collapses when it leads by <strong className="font-semibold text-amber-300">8+ points</strong> in Q4 and loses.
          </p>
        </div>
        <div className="hidden items-center sm:flex">
          <div>
            <div className="stat-label">Q4 collapses · all games</div>
            <div className="font-display text-4xl font-bold text-amber-400">{collapseCount}</div>
          </div>
        </div>
      </header>

      <section className="card grid grid-cols-2 items-end gap-2 p-2.5 sm:grid-cols-[1fr_1fr_1fr_auto] sm:gap-4 sm:p-4 lg:grid-cols-[auto_1fr_1fr_1fr_auto]" aria-label="Game filters">
        <div className="col-span-full grid gap-1 lg:col-span-1">
          <span className="stat-label hidden lg:block">Game type</span>
          <div className="segmented" role="group" aria-label="Game type">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-label={f.label}
                aria-pressed={filter === f.id}
                onClick={() => updateFilters({ filter: f.id === "all" ? undefined : f.id })}
                className="segment max-sm:min-h-11"
              >
                {f.id === "control" ? "Non-collapse" : f.label}
              </button>
            ))}
          </div>
        </div>
        <label className="grid min-w-0 gap-1 stat-label">
          Team
          <select className={`${fieldControl} max-sm:h-11`} value={team ?? ""} onChange={(e) => updateFilters({ team: e.target.value || undefined })}>
            <option value="">All teams</option>
            {team && !teams.includes(team) && <option value={team}>{team} (unavailable)</option>}
            {teams.map((code) => <option key={code} value={code}>{code}</option>)}
          </select>
        </label>
        <label className={dateLabel}>
          Start date
          <input
            type="date"
            className={fieldControl}
            value={from ?? ""}
            aria-invalid={reversedDates || undefined}
            aria-describedby={dateErrorId}
            onChange={(e) => updateFilters({ from: e.target.value || undefined })}
          />
        </label>
        <label className={dateLabel}>
          End date
          <input
            type="date"
            className={fieldControl}
            value={to ?? ""}
            aria-invalid={reversedDates || undefined}
            aria-describedby={dateErrorId}
            onChange={(e) => updateFilters({ to: e.target.value || undefined })}
          />
        </label>
        <button
          type="button"
          onClick={() => void navigate({ search: {}, replace: true, resetScroll: false })}
          className={`col-start-2 row-start-2 min-h-11 rounded-md px-2 text-sm font-semibold text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white sm:col-auto sm:row-auto sm:min-h-[42px] ${focusRing}`}
        >
          Reset filters
        </button>
        {reversedDates && (
          <p id={dateErrorId} className="col-span-full text-sm text-amber-300">Start date must be on or before the end date.</p>
        )}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <p role="status" className="text-xs text-zinc-300 sm:text-sm">
          {visible.length > 30 && !expanded
            ? `${visible.length} matches · first 30`
            : <><span className="max-[360px]:sr-only">Showing </span>{visible.length} of {games.length} games</>}
        </p>
        <label className="flex items-center gap-2 text-sm">
          <span className="hidden text-zinc-400 sm:inline">Sort by</span>
          <select
            aria-label="Sort games"
            value={sort ?? "lead"}
            onChange={(e) => updateFilters({ sort: e.target.value === "recent" ? "recent" : undefined })}
            className="max-sm:h-11 rounded-md bg-zinc-950 px-1 text-base font-semibold sm:min-h-9 sm:text-sm"
          >
            <option value="lead">Biggest Q4 lead</option>
            <option value="recent">Newest first</option>
          </select>
        </label>
      </div>

      {visible.length === 0 ? (
        <div className="card p-6 text-sm text-zinc-400">
          {games.length === 0 ? "No games are available in this revision." : (
            <>
              <h2 className="font-semibold text-zinc-100">No games match your filters</h2>
              <p className="mt-1">Try a different team or date range, or reset the filters to see all games.</p>
            </>
          )}
        </div>
      ) : (
        <div className="card -mt-3 divide-y divide-zinc-800 overflow-hidden">
          <div aria-hidden="true" className={`${gameGrid} stat-label hidden bg-zinc-800/40 px-5 py-3 md:grid`}>
            <span>Date</span><span>Final score</span><span>Largest Q4 lead lost</span><span>Result</span><span className="w-24" />
          </div>
          {(expanded ? visible : visible.slice(0, 30)).map((game) => (
            <GameRow key={game.gameId} game={game} maxLead={maxLead} filters={filters} />
          ))}
          {visible.length > 30 && (
            <button className="min-h-11 w-full text-sm font-semibold text-amber-300" type="button"
              aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Show first 30" : `Show all ${visible.length} games`}
            </button>
          )}
        </div>
      )}
      <p data-testid="revision-meta" className="text-xs text-zinc-500">
        {manifest.upstreamTag.startsWith("fixtures:") && "Fixture sample · "}
        {games.length > 0 && <>Latest game {gameDateLabel(manifest.latestGameDate)} · </>}<span className="inline-block font-mono">rev {manifest.revision}</span>
      </p>
    </div>
  );
}
