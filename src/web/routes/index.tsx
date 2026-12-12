import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import type { GameIndexEntry } from "../../shared/schemas.js";
import type { RevisionSnapshot } from "../data/revisionClient.js";
import { useRevisionClient } from "../router.js";

const routeApi = getRouteApi("/");

const optionalDate = z.iso.date().optional().catch(undefined);
export const CollapseExplorerSearchSchema = z.object({
  filter: z.enum(["collapse", "control"]).optional().catch(undefined),
  team: z.string().toUpperCase().regex(/^[A-Z]{2,4}$/).optional().catch(undefined),
  from: optionalDate,
  to: optionalDate,
});
export type CollapseExplorerSearch = z.infer<typeof CollapseExplorerSearchSchema>;

type Filter = "all" | NonNullable<CollapseExplorerSearch["filter"]>;
const FILTERS: readonly { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "collapse", label: "Q4 Collapses" },
  { id: "control", label: "Non-Collapse / Control" },
];

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400";
const fieldControl = `min-h-11 w-full min-w-0 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 text-base text-zinc-100 sm:min-h-9 sm:text-sm ${focusRing}`;
const kpiGrid = "grid grid-cols-1 gap-2 min-[360px]:grid-cols-3 sm:gap-3";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: RevisionSnapshot }
  | { status: "error"; message: string };

function sortGames(games: readonly GameIndexEntry[]): GameIndexEntry[] {
  return [...games].sort(
    (a, b) =>
      Number(b.collapseDetected) - Number(a.collapseDetected) ||
      b.peakQ4Lead - a.peakQ4Lead ||
      b.gameDate.localeCompare(a.gameDate),
  );
}

function KpiCard({ label, value, subtitle }: { label: string; value: number; subtitle?: string }) {
  return (
    <div className="card min-w-0 p-2.5 sm:p-4">
      <div className="text-[10px] font-medium uppercase tracking-wide text-zinc-400 sm:text-xs">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-zinc-50 sm:text-3xl">{value}</div>
      {subtitle ? <div className="mt-1 text-[11px] text-zinc-500 sm:text-xs">{subtitle}</div> : null}
    </div>
  );
}

function ExplorerSkeleton() {
  return (
    <div data-testid="explorer-loading" role="status" aria-label="Loading revision index" className="flex animate-pulse flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="h-7 w-52 max-w-full rounded-md bg-zinc-800/80" />
        <div className="h-4 w-96 max-w-full rounded bg-zinc-800/60" />
      </div>
      <div className={kpiGrid}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="card flex min-w-0 flex-col gap-2 p-2.5 sm:p-4">
            <div className="h-3 w-24 max-w-full rounded bg-zinc-800" />
            <div className="h-8 w-12 rounded bg-zinc-800/80" />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {[16, 24, 36].map((w) => (
          <div key={w} className="h-6 rounded-full bg-zinc-800/70" style={{ width: `${w * 4}px` }} />
        ))}
      </div>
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

const badge = "rounded-full border px-2 py-0.5 text-[11px] font-medium";

function StatusBadges({ game }: { game: GameIndexEntry }) {
  if (game.collapseDetected) {
    return (
      <>
        <span className={`${badge} border-amber-500/40 bg-amber-500/10 text-amber-300`}>
          {`Q4 Collapse · Peak +${game.peakQ4Lead}`}
        </span>
        <span className={`${badge} border-emerald-500/40 bg-emerald-500/10 text-emerald-300`}>
          {`${game.findingCount} Findings`}
        </span>
      </>
    );
  }
  if (game.peakQ4Lead >= 5) {
    return (
      <span className={`${badge} border-slate-500/40 bg-slate-500/10 text-slate-300`}>
        {`Peak +${game.peakQ4Lead} · Below T8`}
      </span>
    );
  }
  return (
    <span className={`${badge} border-sky-500/40 bg-sky-500/10 text-sky-300`}>Control Game · 0 Findings</span>
  );
}

function GameRow({ game }: { game: GameIndexEntry }) {
  return (
    <Link
      to="/game/$gameId"
      params={{ gameId: game.gameId }}
      data-testid={`game-row-${game.gameId}`}
      className="card flex flex-col gap-2 p-4 transition-colors hover:border-zinc-600 hover:bg-zinc-900 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0">
        <div className="font-mono text-sm font-semibold text-zinc-100">
          {`${game.away.tricode} ${game.finalScoreAway} @ ${game.home.tricode} ${game.finalScoreHome}`}
        </div>
        <div className="mt-0.5 text-xs text-zinc-500">
          {game.gameDate} · <span className="font-mono">{game.gameId}</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <StatusBadges game={game} />
      </div>
    </Link>
  );
}

export function CollapseExplorerPage() {
  const client = useRevisionClient();
  const { filter = "all", team, from, to } = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const [state, setState] = useState<LoadState>({ status: "loading" });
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
    )),
    [games, filter, team, from, to],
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
  const collapseCount = games.filter((g) => g.collapseDetected).length;
  const reversedDates = Boolean(from && to && from > to);
  const dateErrorId = reversedDates ? "explorer-date-error" : undefined;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Collapse Explorer</h1>
          <p className="text-sm text-zinc-400">Every baked game, ranked by how badly the Q4 lead slipped away.</p>
        </div>
        <div
          data-testid="revision-meta"
          className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1 font-mono text-[11px] text-zinc-400"
        >
          {`rev ${manifest.revision} · latest ${manifest.latestGameDate}`}
        </div>
      </div>

      <div className={kpiGrid}>
        <KpiCard label="Games Baked" value={games.length} />
        <KpiCard label="Q4 Collapses" value={collapseCount} subtitle="≥ 8-pt Q4 lead blown (v1-T8)" />
        <KpiCard label="stats.nba.com Calls" value={0} subtitle="Static revision-pinned JSON" />
      </div>

      <section className="card flex flex-col gap-3 p-3 sm:p-4" aria-label="Game filters">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Game type">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => updateFilters({ filter: f.id === "all" ? undefined : f.id })}
              className={`min-h-11 rounded-full border px-3 py-1 text-xs font-medium transition-colors sm:min-h-9 ${focusRing} ${
                filter === f.id
                  ? "border-amber-400/60 bg-amber-400/15 text-amber-200"
                  : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="grid items-end gap-3 min-[380px]:grid-cols-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,10rem)_minmax(0,10rem)_auto] sm:justify-start">
          <label className="grid min-w-0 gap-1 text-sm text-zinc-300 min-[380px]:col-span-2 sm:col-span-1">
            Team
            <select className={fieldControl} value={team ?? ""} onChange={(e) => updateFilters({ team: e.target.value || undefined })}>
              <option value="">All teams</option>
              {team && !teams.includes(team) && <option value={team}>{team} (unavailable)</option>}
              {teams.map((code) => <option key={code} value={code}>{code}</option>)}
            </select>
          </label>
          <label className="grid min-w-0 gap-1 text-sm text-zinc-300">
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
          <label className="grid min-w-0 gap-1 text-sm text-zinc-300">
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
            className={`min-h-11 justify-self-start rounded-md border border-zinc-700 px-2.5 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 sm:min-h-9 ${focusRing}`}
          >
            Reset filters
          </button>
        </div>
        {reversedDates && (
          <p id={dateErrorId} className="text-sm text-amber-300">Start date must be on or before the end date.</p>
        )}
      </section>

      <p role="status" className="text-sm text-zinc-400">Showing {visible.length} of {games.length} games</p>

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
        <div className="flex flex-col gap-2">
          {visible.map((game) => (
            <GameRow key={game.gameId} game={game} />
          ))}
        </div>
      )}
    </div>
  );
}
