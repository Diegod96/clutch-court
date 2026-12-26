import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  EB_PRIOR_STRENGTH,
  evaluateHexBin,
  hexBinKey,
  mergeZoneSplits,
  type HexBinRecord,
  type SeasonShotSplitData,
} from "../../shared/hexbin.js";
import type {
  GameIndexEntry,
  PlayerBaselineIndexEntry,
  SeasonBaselines,
  SeasonSplit,
  ShotExplorerMetric,
  ShotExplorerScope,
  ShotExplorerSearch,
  TeamShotProfile,
} from "../../shared/schemas.js";
import { HexbinCourtSvg } from "../components/HexbinCourtSvg.js";
import { BaselinesUnavailableError, TeamNotFoundError } from "../data/revisionClient.js";
import { HALF_COURT_ZONES, ZONE_LABELS, formatPct, formatSigned } from "../data/templates.js";
import { ShotSkeleton, useRevisionClient } from "../router.js";

import { clutchRule, shotReference } from "../data/shotReference.js";
import { segmentKeys } from "../segmentKeys.js";

const routeApi = getRouteApi("/shots");

const SCOPES: readonly { id: ShotExplorerScope; label: string }[] = [
  { id: "league", label: "League" },
  { id: "team", label: "Team" },
  { id: "player", label: "Player" },
];

export const SPLIT_LABELS: Record<SeasonSplit, string> = { all: "All periods", q4: "4th Quarter", clutch: "Clutch" };
const SPLITS: readonly SeasonSplit[] = ["all", "q4", "clutch"];
const METRICS: readonly { id: ShotExplorerMetric; label: string }[] = [
  { id: "pps", label: "ΔPPS" },
  { id: "efg", label: "ΔeFG%" },
];
export const MIN_FGA_OPTIONS = [1, 2, 5, 10] as const;

type BaseState =
  | { status: "loading" }
  | { status: "ready"; baselines: SeasonBaselines; games: readonly GameIndexEntry[] }
  | { status: "unavailable"; revision: string }
  | { status: "error"; message: string };

type TeamsState =
  | { status: "idle" }
  | { status: "loading"; key: string }
  | { status: "ready"; key: string; profiles: TeamShotProfile[] }
  | { status: "error"; key: string; message: string };

type Selection =
  | { kind: "league" }
  | { kind: "team"; tricode: string }
  | { kind: "player"; entry: PlayerBaselineIndexEntry }
  | { kind: "unknown_team"; tricode: string | null }
  | { kind: "unknown_player"; personId: number | null };

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** `formatSigned` with a trailing unit; `—` for null. */
const signed = (value: number | null, decimals: number, unit = "") =>
  value === null || !Number.isFinite(value) ? "—" : `${formatSigned(value, decimals)}${unit}`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const fixed = (value: number | null, decimals: number) =>
  value === null || !Number.isFinite(value) ? "—" : value.toFixed(decimals);

// ---------- Page (data loading) ----------

export function ShotExplorerPage() {
  const client = useRevisionClient();
  const [state, setState] = useState<BaseState>({ status: "loading" });
  const [reload, setReload] = useState({ token: 0, force: false });
  const loadedRevRef = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState({ status: "loading" });
    Promise.all([
      client.loadIndex({ signal, force: reload.force }),
      client.loadBaselines({ signal, force: reload.force }),
    ])
      .then(([snapshot, baselines]) => {
        if (signal.aborted) return;
        loadedRevRef.current = baselines.revision;
        // Baselines may have followed deploy skew to a newer revision: read the index it committed.
        const index = client.getIndex() ?? snapshot.index;
        setState({ status: "ready", baselines, games: index.revision === baselines.revision ? index.games : [] });
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        if (err instanceof BaselinesUnavailableError) {
          loadedRevRef.current = err.revision;
          setState({ status: "unavailable", revision: err.revision });
        } else {
          setState({ status: "error", message: errorMessage(err) });
        }
      });
    // A revision switch AFTER initial load (e.g. skew recovered while loading team files) reloads baselines.
    const unsubscribe = client.subscribe((snap) => {
      if (!signal.aborted && loadedRevRef.current !== null && snap.manifest.revision !== loadedRevRef.current) {
        setReload((r) => ({ token: r.token + 1, force: false }));
      }
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [client, reload]);

  const retry = useCallback(() => setReload((r) => ({ token: r.token + 1, force: true })), []);

  if (state.status === "loading") return <ShotSkeleton />;
  if (state.status === "unavailable") {
    return (
      <div className="card mx-auto max-w-lg p-6" data-testid="baselines-unavailable">
        <h1 className="text-lg font-semibold text-zinc-50">Season Shot Explorer unavailable</h1>
        <p className="mt-2 text-sm text-zinc-400">
          Active revision <span className="font-mono text-zinc-200">{state.revision}</span> was baked before season
          shot profiles existed, so there are no hexbins to show yet. The film room still works.
        </p>
        <Link
          to="/"
          className="mt-4 inline-block rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm hover:bg-zinc-700"
        >
          Back to Collapse Film Room
        </Link>
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="card mx-auto max-w-lg border-rose-500/40 p-6" role="alert" data-testid="shot-explorer-error">
        <h1 className="text-lg font-semibold text-rose-300">Couldn&apos;t load season shot profiles</h1>
        <p className="mt-2 text-sm text-zinc-400">{state.message}</p>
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
  return <ShotExplorer baselines={state.baselines} games={state.games} />;
}

// ---------- Explorer ----------

function resolveSelection(
  search: ShotExplorerSearch,
  baselines: SeasonBaselines,
  teamFilter: string | undefined,
): Selection {
  if (search.scope === "team") {
    if (search.team !== undefined && !baselines.teams.some((t) => t.tricode === search.team)) {
      return { kind: "unknown_team", tricode: search.team };
    }
    const tricode = search.team ?? baselines.teams[0]?.tricode;
    return tricode === undefined ? { kind: "unknown_team", tricode: null } : { kind: "team", tricode };
  }
  if (search.scope === "player") {
    if (search.player !== undefined) {
      const entry = baselines.players.find((p) => p.personId === search.player);
      if (!entry) return { kind: "unknown_player", personId: search.player };
      if (!teamFilter || entry.teamTricodes.includes(teamFilter)) return { kind: "player", entry };
    }
    const pool = teamFilter ? baselines.players.filter((p) => p.teamTricodes.includes(teamFilter)) : baselines.players;
    const top = [...pool].sort((a, b) => b.splits.all.fga - a.splits.all.fga || a.personId - b.personId)[0];
    return top ? { kind: "player", entry: top } : { kind: "unknown_player", personId: null };
  }
  return { kind: "league" };
}

function selectionTricodes(selection: Selection): readonly string[] | null {
  if (selection.kind === "team") return [selection.tricode];
  if (selection.kind === "player") return selection.entry.teamTricodes;
  return null;
}

function ShotExplorer({ baselines, games }: { baselines: SeasonBaselines; games: readonly GameIndexEntry[] }) {
  const client = useRevisionClient();
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const [teams, setTeams] = useState<TeamsState>({ status: "idle" });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const viewTitleRef = useRef<HTMLHeadingElement>(null);

  const { split, metric } = search;
  const minFga = search.minFga ?? 1;
  const teamFilter =
    search.team !== undefined && baselines.teams.some((t) => t.tricode === search.team) ? search.team : undefined;
  const selection = useMemo(() => resolveSelection(search, baselines, teamFilter), [search, baselines, teamFilter]);
  const tricodes = selectionTricodes(selection);
  const teamsKey = tricodes ? `${baselines.revision}:${tricodes.join("+")}` : null;
  const viewKey = `${baselines.revision}:${selection.kind}:${
    selection.kind === "team" ? selection.tricode : selection.kind === "player" ? selection.entry.personId : ""
  }:${split}:${minFga}`;

  useEffect(() => {
    setSelectedKey(null);
    setHoveredKey(null);
  }, [viewKey]);

  useEffect(() => {
    if (teamsKey === null) {
      setTeams({ status: "idle" });
      return;
    }
    const wanted = teamsKey.slice(teamsKey.lastIndexOf(":") + 1).split("+");
    const controller = new AbortController();
    setTeams({ status: "loading", key: teamsKey });
    client
      .loadTeamProfiles(wanted, { signal: controller.signal })
      .then((profiles) => {
        // null → superseded by a newer selection.
        if (profiles === null || controller.signal.aborted) return;
        setTeams({ status: "ready", key: teamsKey, profiles });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          err instanceof TeamNotFoundError
            ? `Team file for ${err.tricode} is missing from revision ${err.revision ?? "—"}.`
            : errorMessage(err);
        setTeams({ status: "error", key: teamsKey, message });
      });
    return () => controller.abort();
  }, [client, teamsKey]);

  const teamError = teams.status === "error" && teams.key === teamsKey;
  const teamReady = teams.status === "ready" && teams.key === teamsKey;

  const view: SeasonShotSplitData | null = useMemo(() => {
    if (selection.kind === "league") return baselines.league[split];
    if (!teamReady) return null;
    if (selection.kind === "team") return teams.profiles[0]?.splits[split] ?? null;
    if (selection.kind === "player") {
      const parts = teams.profiles
        .map((t) => t.players.find((p) => p.personId === selection.entry.personId)?.splits[split])
        .filter((s): s is SeasonShotSplitData => s !== undefined);
      if (parts.length !== selection.entry.teamTricodes.length || parts.length === 0) return null;
      return parts.length === 1 ? parts[0]! : mergeZoneSplits(parts);
    }
    return null;
  }, [selection, baselines, split, teams, teamReady]);

  const update = useCallback(
    (patch: Partial<ShotExplorerSearch>) => {
      void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true, resetScroll: false });
    },
    [navigate],
  );
  useEffect(() => {
    if (search.scope !== "player" || !search.team) return;
    if (!teamFilter) update({ team: undefined });
    else if (search.player !== undefined && baselines.players.some((p) => p.personId === search.player && !p.teamTricodes.includes(teamFilter))) {
      update({ player: undefined });
    }
  }, [search, baselines.players, teamFilter, update]);

  const resetToLeague = () => update({ scope: "league", team: undefined, player: undefined });

  const visibleBins = useMemo(() => (view ? view.bins.filter((b) => b.fga >= minFga) : []), [view, minFga]);
  const inspectedKey = selectedKey ?? hoveredKey;
  const inspected = visibleBins.find((b) => hexBinKey(b.q, b.r) === inspectedKey) ?? null;

  const viewTitle =
    selection.kind === "team"
      ? `${selection.tricode} · ${plural(baselines.teams.find((t) => t.tricode === selection.tricode)?.games ?? 0, "game")}`
      : selection.kind === "player"
        ? `${selection.entry.playerName} · ${selection.entry.teamTricodes.join(" / ")}`
        : `League · ${plural(baselines.gameCount, "game")}`;

  return (
    <div className="flex flex-col gap-4" data-testid="shot-explorer">
      <header>
        <h1 className="page-title">Season Shot Explorer</h1>
        <p className="mt-1 text-sm text-zinc-300">
          {shotReference(baselines, client.getManifest())}. Bigger hexes mean more attempts. <span className="text-amber-300">Orange</span> is above expectation for this sample,
          {" "}<span className="text-sky-300">blue</span> is below.
        </p>
      </header>

      <Controls
        baselines={baselines}
        search={search}
        selection={selection}
        teamFilter={teamFilter}
        minFga={minFga}
        update={update}
        viewTitleRef={viewTitleRef}
      />

      {selection.kind === "unknown_team" && (
        <InlineAlert testId="unknown-team-alert" onReset={resetToLeague}>
          {selection.tricode === null
            ? "This revision has no team shot profiles."
            : `Team ${selection.tricode} isn't in the season baselines for revision ${baselines.revision}.`}
        </InlineAlert>
      )}
      {selection.kind === "unknown_player" && (
        <InlineAlert testId="unknown-player-alert" onReset={resetToLeague}>
          {selection.personId === null
            ? "No players match this filter."
            : `Player ${selection.personId} isn't in the season baselines for revision ${baselines.revision}.`}
        </InlineAlert>
      )}
      {teamError && (
        <InlineAlert testId="team-load-error" onReset={resetToLeague}>
          {teams.message}
        </InlineAlert>
      )}

      {selection.kind !== "unknown_team" && selection.kind !== "unknown_player" && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <h2
              ref={viewTitleRef}
              tabIndex={-1}
              className="font-display text-2xl font-bold text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
              data-testid="view-title"
            >
              {viewTitle}
            </h2>
            <span className="text-sm text-zinc-300">
              {SPLIT_LABELS[split]}{split === "clutch" && ` · ${clutchRule}`}
            </span>
            {selection.kind === "player" && selection.entry.teamTricodes.length > 1 && (
              <span
                data-testid="traded-badge"
                className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300"
              >
                {`Traded · ${selection.entry.teamTricodes.join(" + ")} · All teams combined`}
              </span>
            )}
          </div>

          {view === null ? (
            teamError ? null : teamReady ? (
              <InlineAlert testId="team-profile-empty" onReset={resetToLeague}>
                Shot profile data isn&apos;t available for this selection in revision {baselines.revision}.
              </InlineAlert>
            ) : (
              <div role="status" className="card min-h-80 p-6 text-sm text-zinc-400" data-testid="shot-view-loading">
                Loading team shot profiles…
              </div>
            )
          ) : (
            <>
              <KpiBar view={view} visibleHexes={visibleBins.length} />
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
                <section className="card p-3">
                  {visibleBins.length === 0 && (
                    <div role="status" className="mb-3 rounded-lg bg-zinc-800 p-3 text-sm">
                      {view.bins.length === 0 ? (
                        <p>No mapped half-court shots for this selection. Try a different split or player.</p>
                      ) : (
                        <>
                          <p>No hex has {minFga} or more attempts. The totals still include all shots.</p>
                          <button
                            type="button"
                            className="min-h-11 font-semibold text-amber-300 hover:underline"
                            onClick={() => {
                              update({ minFga: undefined });
                              viewTitleRef.current?.focus();
                            }}
                          >
                            Show all hexes
                          </button>
                        </>
                      )}
                    </div>
                  )}
                  <HexbinCourtSvg
                    key={viewKey}
                    bins={view.bins}
                    metric={metric}
                    minFga={minFga}
                    selectedKey={selectedKey}
                    hoveredKey={hoveredKey}
                    onHover={setHoveredKey}
                    onSelect={setSelectedKey}
                    heaveCount={view.heaveCount}
                    unknownCoordCount={view.unknownCoordCount}
                    label={`${viewTitle} hexbin shot chart, ${SPLIT_LABELS[split]}`}
                  />
                </section>
                <div className="flex flex-col gap-4">
                  {visibleBins.length > 0 && (
                    <HexInspector
                      bin={inspected}
                      pinned={inspected !== null && inspectedKey === selectedKey}
                      onClear={() => {
                        setSelectedKey(null);
                        setHoveredKey(null);
                        viewTitleRef.current?.focus();
                      }}
                    />
                  )}
                  <ZoneBreakdown view={view} baselines={baselines} />
                  {tricodes && <TeamGameLinks games={games} tricodes={tricodes} />}
                </div>
              </div>
            </>
          )}
        </>
      )}
      <details className="text-sm text-zinc-400">
        <summary className="w-fit py-2 font-medium text-zinc-300">How to read these numbers</summary>
        <p>PPS is points per shot. Effective field goal percentage (eFG%) gives extra weight to made threes.
          The Δ compares each location to the all-period sample for the same shot mix.</p>
        <p className="mt-2">Small samples are pulled toward the sample average using empirical Bayes (k = {EB_PRIOR_STRENGTH}).
          The minimum attempts filter hides hexes on the map only. Totals include all attempts in the selected split.</p>
        <p className="mt-2 font-mono text-xs">rev {baselines.revision} · {baselines.baselineVersion}</p>
      </details>
    </div>
  );
}

function InlineAlert({ testId, onReset, children }: { testId: string; onReset: () => void; children: ReactNode }) {
  return (
    <div
      role="alert"
      data-testid={testId}
      className="card flex flex-wrap items-center justify-between gap-3 border-orange-500/40 p-4 text-sm text-orange-200"
    >
      <span>{children}</span>
      <button
        type="button"
        data-testid="reset-to-league"
        onClick={onReset}
        className="rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700"
      >
        Reset to League view
      </button>
    </div>
  );
}

// ---------- Controls ----------

function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  testIdPrefix,
}: {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T | undefined;
  onChange: (next: T) => void;
  testIdPrefix: string;
}) {
  return (
    <div className="flex grow flex-col gap-1">
      <span className="stat-label">{label}</span>
      <div role="group" aria-label={label} className="segmented" onKeyDown={segmentKeys}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            data-testid={`${testIdPrefix}${o.id}`}
            aria-pressed={value === o.id}
            tabIndex={value === o.id ? 0 : -1}
            onClick={() => onChange(o.id)}
            className="segment max-sm:px-1"
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Controls({
  baselines,
  search,
  selection,
  teamFilter,
  minFga,
  update,
  viewTitleRef,
}: {
  viewTitleRef: React.RefObject<HTMLHeadingElement | null>;
  baselines: SeasonBaselines;
  search: ShotExplorerSearch;
  selection: Selection;
  teamFilter: string | undefined;
  minFga: number;
  update: (patch: Partial<ShotExplorerSearch>) => void;
}) {
  const [query, setQuery] = useState("");
  const { scope, split } = search;
  const [editing, setEditing] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSelection = useRef(false);
  const collapsed = !editing && selection.kind === "player" && search.player === selection.entry.personId;
  useEffect(() => {
    if (editing) searchRef.current?.focus();
    if (collapsed && focusSelection.current) {
      focusSelection.current = false;
      viewTitleRef.current?.focus();
    }
  }, [editing, collapsed, viewTitleRef]);
  const thresholds = [...new Set<number>([...MIN_FGA_OPTIONS, minFga])].sort((a, b) => a - b);
  const selectedTeam = selection.kind === "team" ? selection.tricode : teamFilter;
  const selectedPlayer = selection.kind === "player" ? selection.entry.personId : undefined;

  const players = useMemo(() => {
    const q = query.trim().toLowerCase();
    return baselines.players
      .filter((p) => (teamFilter ? p.teamTricodes.includes(teamFilter) : true))
      .filter(
        (p) => q === "" || p.playerName.toLowerCase().includes(q) || p.teamTricodes.some((t) => t.toLowerCase().includes(q)),
      )
      .sort((a, b) => b.splits[split].fga - a.splits[split].fga || a.playerName.localeCompare(b.playerName));
  }, [baselines.players, teamFilter, query, split]);

  // A season can have hundreds of players. Keep the results to one tab stop.
  const tabPlayer = players.find((player) => player.personId === selectedPlayer) ?? players[0];

  const onTeamChange = (value: string) => {
    setQuery("");
    setEditing(false);
    const tricode = value === "" ? undefined : value;
    const keepPlayer =
      tricode === undefined || baselines.players.some((p) => p.personId === search.player && p.teamTricodes.includes(tricode));
    update(keepPlayer ? { team: tricode } : { team: tricode, player: undefined });
  };

  return (
    <section className="card flex flex-col gap-3 p-3" aria-label="Shot explorer controls">
      <div className="flex flex-wrap items-end gap-2 sm:gap-4">
        <Segmented
          label="Scope"
          options={SCOPES}
          value={scope}
          onChange={(next) => update({ scope: next })}
          testIdPrefix="scope-"
        />
        {scope !== "league" && (
          <label className="flex grow flex-col gap-1">
            <span className="stat-label">
              {scope === "team" ? "Team" : "Team filter"}
            </span>
            <select
              data-testid="team-select"
              value={selectedTeam ?? ""}
              onChange={(e) => onTeamChange(e.target.value)}
              className="min-h-[46px] rounded-md border border-zinc-700 bg-zinc-950 px-2 text-base sm:min-h-[42px] sm:text-sm text-zinc-100 focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              {scope === "player" && <option value="">All teams</option>}
              {scope === "team" && selectedTeam === undefined && <option value="">Choose a team</option>}
              {baselines.teams.map((t) => (
                <option key={t.tricode} value={t.tricode}>
                  {t.tricode}
                </option>
              ))}
            </select>
          </label>
        )}
        <Segmented
          label="Split"
          options={SPLITS.map((s) => ({ id: s, label: SPLIT_LABELS[s] }))}
          value={split}
          onChange={(next) => update({ split: next })}
          testIdPrefix="split-"
        />
        <Segmented
          label="Metric"
          options={METRICS}
          value={search.metric}
          onChange={(next) => update({ metric: next })}
          testIdPrefix="metric-"
        />
        <Segmented
          label="Min FGA / hex"
          options={thresholds.map((n) => ({ id: n, label: `${n}+` }))}
          value={minFga}
          onChange={(next) => update({ minFga: next === 1 ? undefined : next })}
          testIdPrefix="min-fga-"
        />
      </div>

      {scope === "player" && (
        <div className="flex flex-col gap-2">
          {collapsed && (
            <button type="button" className="min-h-11 self-start text-sm font-semibold text-amber-300"
              onClick={() => setEditing(true)}>
              Change player · {selection.entry.playerName} ({selection.entry.teamTricodes.join(" / ")})
            </button>
          )}
          <div hidden={collapsed}>
            <input
              ref={searchRef}
              type="search"
              data-testid="player-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter player list by name or team…"
              aria-label="Search player list"
              className="min-h-11 w-full max-w-sm rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-base sm:text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-sky-400"
            />
            <div
              role="listbox"
              aria-label="Players"
              aria-description="Use up and down arrows to browse. Press Enter to select."
              className="scrollbar-thin mt-2 grid max-h-48 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3"
            >
              {players.length === 0 ? (
                <span className="px-1 text-xs text-zinc-500">No players match “{query}”.</span>
              ) : (
                players.map((p) => {
                  const active = p.personId === selectedPlayer;
                  return (
                    <button
                      key={p.personId}
                      type="button"
                      role="option"
                      aria-selected={active}
                      tabIndex={p === tabPlayer ? 0 : -1}
                      onKeyDown={(event) => {
                        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                        event.preventDefault();
                        const button = event.currentTarget;
                        const next = event.key === "ArrowDown" ? button.nextElementSibling : button.previousElementSibling;
                        if (next instanceof HTMLButtonElement) next.focus();
                      }}
                      data-testid={`player-option-${p.personId}`}
                      onClick={() => {
                        focusSelection.current = true;
                        setEditing(false);
                        update({ player: p.personId });
                      }}
                      className={`flex min-h-11 items-center justify-between gap-2 rounded-md border px-2 py-1 text-left text-sm focus-visible:outline-2 focus-visible:outline-sky-400 ${
                        active
                          ? "border-amber-400/60 bg-amber-400/10 text-amber-100"
                          : "border-zinc-800 bg-zinc-950 text-zinc-200 hover:border-zinc-600"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{p.playerName}</span>
                        {p.teamTricodes.map((t) => (
                          <span key={t} className="rounded border border-zinc-700 px-1 font-mono text-[10px] text-zinc-400">
                            {t}
                          </span>
                        ))}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums text-zinc-400">{p.splits[split].fga} FGA</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------- Panels ----------

/** Half-court shot-mix-adjusted ΔPPS: (points − league-expected points) / half-court FGA. */
export function mixAdjustedDeltaPps(bins: readonly HexBinRecord[]): number | null {
  const fga = bins.reduce((n, b) => n + b.fga, 0);
  if (fga === 0) return null;
  const pts = bins.reduce((n, b) => n + b.pts, 0);
  const expected = bins.reduce((n, b) => n + b.expectedPts, 0);
  return (pts - expected) / fga;
}

function KpiBar({ view, visibleHexes }: { view: SeasonShotSplitData; visibleHexes: number }) {
  const fga = view.totalFga;
  const items: readonly { id: string; label: string; value: string; hint?: string }[] = [
    { id: "total-fga", label: "Total FGA", value: String(fga) },
    { id: "fg-pct", label: "FG%", value: formatPct(fga > 0 ? view.totalFgm / fga : null) },
    { id: "efg-pct", label: "eFG%", value: formatPct(fga > 0 ? view.totalPts / (2 * fga) : null) },
    { id: "pps", label: "PPS", value: fixed(fga > 0 ? view.totalPts / fga : null, 2) },
    {
      id: "delta-pps",
      label: "ΔPPS",
      value: signed(mixAdjustedDeltaPps(view.bins), 3),
      hint: "Half-court points vs all-period sample expectation for the same shot mix, per FGA",
    },
    { id: "visible-hexes", label: "Hexes", value: String(visibleHexes) },
  ];
  return (
    <div data-testid="shot-summary-kpis" className="card grid grid-cols-3 gap-px overflow-hidden bg-zinc-800 lg:grid-cols-6">
      {items.map((k) => (
        <div key={k.id} className="bg-zinc-900 px-2 py-2 sm:px-4" title={k.hint}>
          <div className="stat-label max-sm:tracking-normal">{k.label}</div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-zinc-50" data-testid={`kpi-${k.id}`}>
            {k.value}
          </div>
        </div>
      ))}
    </div>
  );
}

function InspectorRow({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-zinc-800/70 py-1 last:border-b-0">
      <dt className="text-xs text-zinc-400">{label}</dt>
      <dd className="font-mono text-xs tabular-nums text-zinc-100" data-testid={`inspector-${id}`}>
        {children}
      </dd>
    </div>
  );
}

function HexInspector({ bin, pinned, onClear }: { bin: HexBinRecord | null; pinned: boolean; onClear: () => void }) {
  const evaluation = bin ? evaluateHexBin(bin) : null;
  return (
    <section className="card p-3 lg:min-h-64" data-testid="hex-inspector" aria-live="polite">
      <header className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="text-base font-semibold text-zinc-100">Hex Inspector</h3>
        {pinned && (
          <button type="button" className="min-h-10 px-1 text-sm font-medium text-amber-300 hover:underline" onClick={onClear}>
            Clear pin
          </button>
        )}
        {bin && (
          <span className="text-xs text-zinc-400" data-testid="inspector-mode">
            {`${pinned ? "Pinned" : "Hover"} · hex ${bin.q},${bin.r}`}
          </span>
        )}
      </header>
      {bin && evaluation ? (
        <dl>
          <InspectorRow id="fg" label="FGM / FGA (FG%)">
            {`${bin.fgm}/${bin.fga} (${formatPct(evaluation.rawFgPct)})`}
          </InspectorRow>
          <InspectorRow id="mix" label="2PT / 3PT mix">
            {`${bin.twoFga} / ${bin.threeFga}`}
          </InspectorRow>
          <InspectorRow id="raw-pps" label="Raw PPS">
            {evaluation.rawPps.toFixed(3)}
          </InspectorRow>
          <InspectorRow id="expected-pps" label="Sample expected PPS">
            {evaluation.expectedPps.toFixed(3)}
          </InspectorRow>
          <InspectorRow id="delta-pps" label="Adjusted ΔPPS">
            {signed(evaluation.shrunkDeltaPps, 3)}
          </InspectorRow>
          <InspectorRow id="delta-efg" label="Adjusted ΔeFG%">
            {signed(evaluation.shrunkDeltaEfg * 100, 1, " pp")}
          </InspectorRow>
          <InspectorRow id="weight" label={`Sample weight n / (n + ${EB_PRIOR_STRENGTH})`}>
            {`${formatPct(evaluation.shrinkageWeight, 0)} sample · ${formatPct(1 - evaluation.shrinkageWeight, 0)} prior`}
          </InspectorRow>
        </dl>
      ) : (
        <p className="text-sm text-zinc-400" data-testid="inspector-empty">
          Tap a hex to pin its stats. Use arrow keys to browse, Enter to pin and Escape to clear.
        </p>
      )}
    </section>
  );
}

function ZoneBreakdown({ view, baselines }: { view: SeasonShotSplitData; baselines: SeasonBaselines }) {
  const leagueZones = new Map(baselines.league.all.zones.map((z) => [z.zone, z]));
  const th = "px-1.5 py-1 text-right font-medium";
  return (
    <section className="card p-3" data-testid="zone-breakdown">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">5-Zone Breakdown</h3>
      <p className="mb-2 text-xs text-zinc-400">Against all periods in the sample. Differences in percentage points.</p>
      <p className="mb-1 text-xs text-zinc-400 min-[510px]:hidden">Swipe for more stats →</p>
      <div className="scrollbar-thin overflow-x-auto" tabIndex={0} role="region" aria-label="Shot zone comparison" data-testid="zone-breakdown-scroll">
        <table className="w-full min-w-[460px] text-xs tabular-nums">
          <thead className="stat-label">
            <tr>
              <th className="sticky left-0 bg-zinc-900 px-1.5 py-1 text-left font-medium">Zone</th>
              <th className={th}>FGA</th>
              <th className={th}>Share</th>
              <th className={th}>FG%</th>
              <th className={th}>ΔFG% (pp)</th>
              <th className={th}>PPS / sample</th>
            </tr>
          </thead>
          <tbody>
            {HALF_COURT_ZONES.map((zone) => {
              const row = view.zones.find((z) => z.zone === zone);
              const prior = baselines.leagueZonePriors[zone];
              const deltaPp = !leagueZones.get(zone)?.fga || row?.fgPct == null ? null : (row.fgPct - prior) * 100;
              const tone =
                deltaPp === null || Math.abs(deltaPp) < 0.05 ? "text-zinc-300" : deltaPp > 0 ? "text-orange-300" : "text-sky-300";
              return (
                <tr key={zone} data-testid={`zone-row-${zone}`} className="border-t border-zinc-800/70">
                  <td className="sticky left-0 bg-zinc-900 px-1.5 py-2 text-zinc-200">{ZONE_LABELS[zone].name}</td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-100" data-testid={`zone-fga-${zone}`}>
                    {row?.fga ?? 0}
                  </td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{formatPct(row?.share ?? null)}</td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-300">{formatPct(row?.fgPct ?? null)}</td>
                  <td className={`px-1.5 py-1 text-right font-mono ${tone}`}>{signed(deltaPp, 1)}</td>
                  <td className="px-1.5 py-1 text-right font-mono text-zinc-300">
                    {`${fixed(row?.pps ?? null, 2)} / ${fixed(leagueZones.get(zone)?.pps ?? null, 2)}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function TeamGameLinks({ games, tricodes }: { games: readonly GameIndexEntry[]; tricodes: readonly string[] }) {
  const [expanded, setExpanded] = useState(false);
  const wanted = new Set(tricodes);
  const matching = games
    .filter((g) => wanted.has(g.home.tricode) || wanted.has(g.away.tricode))
    .sort((a, b) => Number(b.collapseDetected) - Number(a.collapseDetected) || b.gameDate.localeCompare(a.gameDate));
  return (
    <section className="card p-3" data-testid="team-collapse-links">
      <h3 className="mb-2 text-base font-semibold text-zinc-100">Team games</h3>
      {matching.length === 0 ? (
        <p className="text-xs text-zinc-500">No published games for {tricodes.join(" / ")} in this revision.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {(expanded ? matching : matching.slice(0, 5)).map((g) => (
            <li key={g.gameId}>
              <Link
                to="/game/$gameId"
                params={{ gameId: g.gameId }}
                data-testid={`team-game-link-${g.gameId}`}
                className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-sm hover:border-zinc-600"
              >
                <span className="font-mono text-zinc-100">
                  {`${g.away.tricode} ${g.finalScoreAway} @ ${g.home.tricode} ${g.finalScoreHome}`}
                  <span className="ml-2 text-zinc-500">{g.gameDate}</span>
                </span>
                {g.collapseDetected && (
                  <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                    Collapse
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {matching.length > 5 && (
        <button type="button" className="min-h-11 text-sm text-amber-300" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `Show all ${matching.length} games`}
        </button>
      )}
    </section>
  );
}
