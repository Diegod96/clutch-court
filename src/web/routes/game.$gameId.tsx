import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  BakedShot,
  FindingId,
  FoldedPlay,
  GameBundle,
  Manifest,
  Provider,
  PublishedClaim,
} from "../../shared/schemas.js";
import { stringifyRawSearch } from "../../shared/schemas.js";
import {
  defaultWindowForGame,
  expandRangeForCitation,
  formatRangeParam,
  type IdxRange,
  resolveRangeParam,
  sliceWindowPlays,
} from "../../shared/window.js";
import { DiagnosisPanel } from "../components/DiagnosisPanel.js";
import { HalfCourtSvg } from "../components/HalfCourtSvg.js";
import { MarginStintTimeline } from "../components/MarginStintTimeline.js";
import { PlayList } from "../components/PlayList.js";
import { ShotDietSlope } from "../components/ShotDietSlope.js";
import { getDiagnosisView } from "../data/diagnosis.js";
import { GameNotFoundError, SkewExhaustedError } from "../data/revisionClient.js";
import { formatSigned, type HalfCourtZone } from "../data/templates.js";
import { useRevisionClient } from "../router.js";

const routeApi = getRouteApi("/game/$gameId");

type WindowPreset = "full_q4" | "collapse" | "clutch";
type ActivePreset = WindowPreset | "custom";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; bundle: GameBundle; manifest: Manifest; leagueZoneFg: Record<HalfCourtZone, number> | undefined }
  | { status: "not_found"; gameId: string; revision: string }
  | { status: "error"; message: string; skew: boolean };

type LoadedGame = {
  gameId: string;
  revision: string | null;
  reloadToken: number;
  state: Exclude<LoadState, { status: "loading" }>;
};

type Plays = readonly FoldedPlay[];

// ---------- Pure helpers ----------

const sameRange = (a: IdxRange | null, b: IdxRange | null) =>
  a !== null && b !== null && a[0] === b[0] && a[1] === b[1];

function fullQ4Range(plays: Plays): IdxRange | null {
  const start = plays.findIndex((p) => p.period === 4);
  return start === -1 ? null : [start, plays.length - 1];
}

function collapseRange(bundle: GameBundle): IdxRange | null {
  const { collapseDetected, window } = bundle.collapseWindow;
  if (!collapseDetected || !window) return null;
  const s = bundle.plays.findIndex((p) => p.actionNumber === window.startActionNumber);
  const e = bundle.plays.findIndex((p) => p.actionNumber === window.endActionNumber);
  return s === -1 || e === -1 ? null : [Math.min(s, e), Math.max(s, e)];
}

function clutchRange(plays: Plays): IdxRange | null {
  const isClutch = (p: FoldedPlay) =>
    p.period === 4 && p.secondsRemaining <= 300 && Math.abs(p.preScoreHome - p.preScoreAway) <= 5;
  const first = plays.findIndex(isClutch);
  if (first === -1) return null;
  return [first, plays.findLastIndex(isClutch)];
}

const periodLabel = (period: number) => (period <= 4 ? `Q${period}` : `OT${period - 4}`);

function clockLabel(secondsRemaining: number): string {
  const total = Math.max(0, Math.floor(secondsRemaining));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function rangeLabel(plays: Plays, range: IdxRange): string {
  const a = plays[range[0]];
  const b = plays[range[1]];
  if (!a || !b) return "";
  return `${periodLabel(a.period)} ${clockLabel(a.secondsRemaining)} – ${periodLabel(b.period)} ${clockLabel(b.secondsRemaining)}`;
}

const PRESET_LABELS: Record<WindowPreset, string> = {
  full_q4: "Full Q4",
  collapse: "Collapse Window",
  clutch: "Clutch (≤5:00, ±5)",
};

// ---------- Page ----------

export function FilmRoomPage() {
  const { gameId } = routeApi.useParams();
  const client = useRevisionClient();
  const subscribe = useCallback((onChange: () => void) => client.subscribe(onChange), [client]);
  const getRevision = useCallback(() => client.getActiveRevision(), [client]);
  const revision = useSyncExternalStore(subscribe, getRevision);
  const [loaded, setLoaded] = useState<LoadedGame | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let active: { controller: AbortController; revision: string | null } | undefined;
    const load = (initialRevision: string | null) => {
      active?.controller.abort();
      const request = { controller: new AbortController(), revision: initialRevision };
      active = request;
      const { signal } = request.controller;
      const save = (state: LoadedGame["state"]) => {
        if (signal.aborted || request.revision !== client.getActiveRevision()) return;
        setLoaded({ gameId, revision: request.revision, reloadToken, state });
      };

      setLoaded(null);
      void client.loadGame(gameId, { signal }).then(async (result) => {
        if (!result || signal.aborted || result.manifest.revision !== request.revision) return;
        const baselines = await client.loadBaselines({ signal, recoverSkew: false }).catch(() => null);
        const leagueZoneFg = baselines?.revision === result.manifest.revision ? baselines.leagueZonePriors : undefined;
        save({ status: "ready", bundle: result.bundle, manifest: result.manifest, leagueZoneFg });
      }).catch((err: unknown) => {
        if (err instanceof GameNotFoundError) {
          if (err.revision === request.revision) save({ status: "not_found", gameId: err.gameId, revision: err.revision });
          return;
        }
        save({ status: "error", message: err instanceof Error ? err.message : String(err), skew: err instanceof SkewExhaustedError });
      });
    };

    const unsubscribe = client.subscribe(({ manifest }, gameLoadSignal) => {
      // Let a game load finish its own bounded skew recovery.
      if (active && (active.controller.signal === gameLoadSignal || active.revision === null)) {
        active.revision = manifest.revision;
      } else {
        load(manifest.revision);
      }
    });
    load(client.getActiveRevision());
    return () => {
      unsubscribe();
      active?.controller.abort();
    };
  }, [client, gameId, reloadToken]);

  const retry = useCallback(() => setReloadToken((n) => n + 1), []);
  const state: LoadState = loaded?.gameId === gameId && loaded.revision === revision && loaded.reloadToken === reloadToken
    ? loaded.state
    : { status: "loading" };

  if (state.status === "loading") {
    return (
      <div className="card p-6 text-sm text-zinc-400" data-testid="film-room-loading">
        Loading game <span className="font-mono">{gameId}</span>…
      </div>
    );
  }

  if (state.status === "not_found") {
    return (
      <div className="card mx-auto max-w-lg p-6" data-testid="game-not-found" role="alert">
        <h1 className="text-lg font-semibold text-zinc-50">Game Not Found</h1>
        <p className="mt-2 text-sm text-zinc-400">
          Game <span className="font-mono text-zinc-200">{state.gameId}</span> isn&apos;t in active revision{" "}
          <span className="font-mono text-zinc-200">{state.revision}</span>.
        </p>
        <Link
          to="/"
          data-testid="back-to-explorer"
          className="mt-4 inline-block rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm hover:bg-zinc-700"
        >
          Back to Collapse Explorer
        </Link>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="card mx-auto max-w-lg border-rose-500/40 p-6" data-testid="game-load-error" role="alert">
        <h1 className="text-lg font-semibold text-rose-300">
          {state.skew ? "Data revision kept changing" : "Couldn't load this game"}
        </h1>
        <p className="mt-2 text-sm text-zinc-400">{state.message}</p>
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={retry}
            className="rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm hover:bg-zinc-700"
          >
            Retry
          </button>
          <Link to="/" className="rounded-md px-3 py-1.5 text-sm text-zinc-400 hover:text-zinc-200">
            Back to Collapse Explorer
          </Link>
        </div>
      </div>
    );
  }

  return (
    <FilmRoom
      key={state.bundle.gameId}
      bundle={state.bundle}
      manifest={state.manifest}
      leagueZoneFg={state.leagueZoneFg}
    />
  );
}

function FilmRoom({
  bundle,
  manifest,
  leagueZoneFg,
}: {
  bundle: GameBundle;
  manifest: Manifest;
  leagueZoneFg: Record<HalfCourtZone, number> | undefined;
}) {
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const [expandedNotice, setExpandedNotice] = useState<string | null>(null);
  const [selectedStintKey, setSelectedStintKey] = useState<string | null>(null);
  const { plays } = bundle;

  const defaultRange = useMemo(
    () => defaultWindowForGame(plays, bundle.collapseWindow),
    [plays, bundle.collapseWindow],
  );
  const activeRange = useMemo(
    () => resolveRangeParam(plays, search.range, defaultRange),
    [plays, search.range, defaultRange],
  );
  const presets = useMemo(
    () => ({ full_q4: fullQ4Range(plays), collapse: collapseRange(bundle), clutch: clutchRange(plays) }),
    [plays, bundle],
  );
  const diagnosisScope: IdxRange = presets.collapse ?? defaultRange;

  const focusTeamId = bundle.collapseWindow.collapseDetected ? bundle.collapseWindow.loserTeamId : bundle.home.teamId;
  const focusTricode = focusTeamId === bundle.home.teamId ? bundle.home.tricode : bundle.away.tricode;

  const windowPlays = useMemo(
    () => sliceWindowPlays(plays, activeRange[0], activeRange[1]),
    [plays, activeRange],
  );
  const visiblePlayActions = useMemo(() => new Set(windowPlays.map((p) => p.actionNumber)), [windowPlays]);
  const activeWindowShots = useMemo(
    () => bundle.shots.filter((s) => s.teamId === focusTeamId && visiblePlayActions.has(s.actionNumber)),
    [bundle.shots, visiblePlayActions, focusTeamId],
  );
  const q1ToQ3Shots = useMemo(
    () => bundle.shots.filter((s) => s.teamId === focusTeamId && s.period <= 3),
    [bundle.shots, focusTeamId],
  );

  const diagnosisView = useMemo(() => getDiagnosisView(bundle, search.provider), [bundle, search.provider]);
  const { activeDiagnosis, claims } = diagnosisView;
  const requestedPlay = search.play !== undefined && visiblePlayActions.has(search.play) ? search.play : undefined;
  const requestedClaim = claims.find((c) => c.findingId === search.claim);
  const visibleCitation = (claim: PublishedClaim | undefined) =>
    claim?.exampleActionNumbers.find((an) => visiblePlayActions.has(an));
  const preferredCitation = visibleCitation(requestedClaim);
  const visibleClaim = requestedPlay === undefined && preferredCitation === undefined
    ? claims.find((claim) => visibleCitation(claim) !== undefined)
    : undefined;
  const activeClaim = requestedClaim ?? visibleClaim ?? claims[0];
  const effectiveClaim: FindingId | undefined = activeClaim?.findingId;
  const citedActionNumbers: readonly number[] = activeClaim?.exampleActionNumbers ?? [];

  const activePlayActionNumber: number | null =
    requestedPlay ?? preferredCitation ?? visibleCitation(visibleClaim) ?? windowPlays[0]?.actionNumber ?? null;

  const shotActions = useMemo(() => new Set(bundle.shots.map((s: BakedShot) => s.actionNumber)), [bundle.shots]);
  const activePlayIsNonShot = activePlayActionNumber !== null && !shotActions.has(activePlayActionNumber);

  const activePreset: ActivePreset = sameRange(activeRange, presets.full_q4)
    ? "full_q4"
    : sameRange(activeRange, presets.collapse)
      ? "collapse"
      : sameRange(activeRange, presets.clutch)
        ? "clutch"
        : "custom";
  const windowLabel = `${activePreset === "custom" ? "Custom Window" : PRESET_LABELS[activePreset]} · ${rangeLabel(plays, activeRange)}`;
  const brushDiffersFromScope = !sameRange(activeRange, diagnosisScope);

  // ---------- URL-backed handlers ----------

  const updateSearch = useCallback(
    (patch: { claim?: FindingId; play?: number; range?: string; provider?: Provider }) => {
      void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
    },
    [navigate],
  );

  const rangeParam = (range: IdxRange) => formatRangeParam(plays, range[0], range[1]);

  /** Selects a play, widening the brush (and flagging it) when the play sits outside it. */
  const selectWithExpansion = (actionNumber: number, extra: { claim?: FindingId } = {}) => {
    const { range, expanded } = expandRangeForCitation(plays, activeRange, actionNumber, diagnosisScope);
    if (expanded) {
      setExpandedNotice(`Expanded window to include #${actionNumber}`);
      updateSearch({ ...extra, play: actionNumber, range: rangeParam(range) });
    } else {
      updateSearch({ ...extra, play: actionNumber });
    }
  };

  const onRangeChange = (next: IdxRange) => {
    setExpandedNotice(null);
    updateSearch({ range: rangeParam(next) });
  };

  const onSelectPlay = (actionNumber: number) => selectWithExpansion(actionNumber, { claim: effectiveClaim });

  const onSelectClaim = (findingId: FindingId) => {
    const first = claims.find((c) => c.findingId === findingId)?.exampleActionNumbers[0];
    if (first === undefined) updateSearch({ claim: findingId });
    else selectWithExpansion(first, { claim: findingId });
  };

  const onSelectCitation = (findingId: FindingId, actionNumber: number) =>
    selectWithExpansion(actionNumber, { claim: findingId });

  const onProviderChange = (next: Provider) => updateSearch({ provider: next });

  const onResetToScope = () => {
    setExpandedNotice(null);
    updateSearch({ range: rangeParam(diagnosisScope) });
  };

  const onApplyPreset = (preset: WindowPreset) => {
    const range = presets[preset];
    if (!range) return;
    setExpandedNotice(null);
    updateSearch({ range: rangeParam(range) });
  };

  // ---------- Header data ----------

  const deepLinkSearch = stringifyRawSearch({
    claim: effectiveClaim,
    play: activePlayActionNumber ?? undefined,
    range: rangeParam(activeRange),
    provider: activeDiagnosis?.provider,
  });
  const deepLinkPath = `/game/${bundle.gameId}${deepLinkSearch}`;
  const deepLinkUrl = typeof window === "undefined" ? deepLinkPath : `${window.location.origin}${deepLinkPath}`;

  const { collapseWindow } = bundle;
  const disclosures = [
    bundle.upstreamScoreDriftCount > 0 && `${bundle.upstreamScoreDriftCount} upstream score drift`,
    bundle.quarantinedPossCount > 0 && `${bundle.quarantinedPossCount} quarantined possessions`,
    bundle.unresolvedAssistPlayerCount > 0 && `${bundle.unresolvedAssistPlayerCount} unresolved assists`,
  ].filter((d): d is string => typeof d === "string");

  const pill = "rounded-full border px-2.5 py-0.5 text-xs font-medium";

  return (
    <div className="flex flex-col gap-4" data-testid="film-room">
      <section className="card flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/" className="mr-1 text-sm text-zinc-400 hover:text-zinc-100">
            ← Explorer
          </Link>
          <span className={`${pill} border-zinc-700 bg-zinc-800 font-mono text-zinc-100`} data-testid="matchup-pill">
            {`${bundle.away.tricode} ${bundle.finalScoreAway} @ ${bundle.home.tricode} ${bundle.finalScoreHome} (FINAL)`}
          </span>
          {collapseWindow.collapseDetected ? (
            <span className={`${pill} border-amber-500/40 bg-amber-500/10 text-amber-300`}>
              {`${focusTricode} Blew Peak ${formatSigned(collapseWindow.peakQ4Lead)} Q4 Lead`}
            </span>
          ) : (
            <span className={`${pill} border-slate-500/40 bg-slate-500/10 text-slate-300`}>
              {`No Q4 Collapse · Peak ${formatSigned(collapseWindow.peakQ4Lead)}`}
            </span>
          )}
          <span
            className={`${pill} border-zinc-700 bg-zinc-900 font-mono text-[11px] text-zinc-400`}
            data-testid="game-revision-pill"
          >
            {`rev ${manifest.revision}`}
          </span>
          {disclosures.map((d) => (
            <span key={d} className={`${pill} border-orange-500/30 bg-orange-500/5 text-[11px] text-orange-300`}>
              {d}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-1.5">
          <span className="shrink-0 text-[11px] uppercase tracking-wide text-zinc-500">Deep link</span>
          <code
            className="scrollbar-thin min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-zinc-300"
            data-testid="deep-link-url"
          >
            {deepLinkSearch}
          </code>
          <button
            type="button"
            onClick={() => void navigator.clipboard?.writeText(deepLinkUrl)}
            className="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            Copy
          </button>
        </div>
      </section>

      <section className="card p-4">
        <MarginStintTimeline
          bundle={bundle}
          range={activeRange}
          activePlayActionNumber={activePlayActionNumber}
          citedActionNumbers={citedActionNumbers}
          selectedStintKey={selectedStintKey}
          onRangeChange={onRangeChange}
          onSelectPlay={onSelectPlay}
          onSelectStint={setSelectedStintKey}
          onApplyPreset={onApplyPreset}
          activePreset={activePreset}
        />
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4">
          <HalfCourtSvg
            shots={activeWindowShots}
            focusTeamTricode={focusTricode}
            windowLabel={windowLabel}
            activePlayActionNumber={activePlayActionNumber}
            citedActionNumbers={citedActionNumbers}
            onSelectPlay={onSelectPlay}
            activePlayIsNonShot={activePlayIsNonShot}
            leagueZoneFg={leagueZoneFg}
          />
        </section>
        <section className="card p-4">
          <DiagnosisPanel
            bundle={bundle}
            view={diagnosisView}
            activeClaim={effectiveClaim}
            activePlayActionNumber={activePlayActionNumber}
            brushDiffersFromScope={brushDiffersFromScope}
            expandedNotice={expandedNotice}
            onProviderChange={onProviderChange}
            onSelectClaim={onSelectClaim}
            onSelectCitation={onSelectCitation}
            onResetToScope={onResetToScope}
          />
        </section>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="card p-4">
          <ShotDietSlope
            q1ToQ3Shots={q1ToQ3Shots}
            activeWindowShots={activeWindowShots}
            activeWindowLabel={windowLabel}
            activeClaim={effectiveClaim}
          />
        </section>
        <section className="card p-4">
          <PlayList
            plays={windowPlays}
            homeTricode={bundle.home.tricode}
            awayTricode={bundle.away.tricode}
            activePlayActionNumber={activePlayActionNumber}
            citedActionNumbers={citedActionNumbers}
            onSelectPlay={onSelectPlay}
          />
        </section>
      </div>
    </div>
  );
}
