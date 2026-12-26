import { getRouteApi, Link, useLocation } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  FindingId,
  FoldedPlay,
  GameBundle,
  Manifest,
  Provider,
  PublishedClaim,
  SeasonBaselines,
} from "../../shared/schemas.js";
import { stringifyRawSearch } from "../../shared/schemas/core.js";
import {
  defaultWindowForGame,
  expandRangeForCitation,
  formatRangeParam,
  type IdxRange,
  resolveRangeParam,
  sliceWindowPlays,
} from "../../shared/window.js";
import { DiagnosisPanel } from "../components/DiagnosisPanel.js";
import { FinalScore, gameDateLabel, leadSummary } from "../components/GameSummary.js";
import { HalfCourtSvg } from "../components/HalfCourtSvg.js";
import { MarginStintTimeline } from "../components/MarginStintTimeline.js";
import { PlayList } from "../components/PlayList.js";
import { ShotDietSlope } from "../components/ShotDietSlope.js";
import { getDiagnosisView } from "../data/diagnosis.js";
import { GameNotFoundError, SkewExhaustedError } from "../data/revisionClient.js";
import { shotReference } from "../data/shotReference.js";
import { formatClock, formatPeriodLabel } from "../data/templates.js";
import { useRevisionClient } from "../router.js";

const routeApi = getRouteApi("/game/$gameId");

type WindowPreset = "full_q4" | "collapse" | "clutch";
type ActivePreset = WindowPreset | "custom";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; bundle: GameBundle; manifest: Manifest; reference: SeasonBaselines | null }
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

// Match the pre-action rule in seasonShots and Live. The brush spans intervening plays too.
export function isFilmClutch(p: FoldedPlay) {
  return p.period >= 4 && p.secondsRemaining <= 300 && Math.abs(p.preScoreHome - p.preScoreAway) <= 5;
}

export function clutchRange(plays: Plays): IdxRange | null {
  const first = plays.findIndex(isFilmClutch);
  return first === -1 ? null : [first, plays.findLastIndex(isFilmClutch)];
}

function rangeLabel(plays: Plays, range: IdxRange): string {
  const a = plays[range[0]];
  const b = plays[range[1]];
  if (!a || !b) return "";
  return `${formatPeriodLabel(a.period)} ${formatClock(a.secondsRemaining)} – ${formatPeriodLabel(b.period)} ${formatClock(b.secondsRemaining)}`;
}

const PRESET_LABELS: Record<WindowPreset, string> = {
  full_q4: "Full Q4",
  collapse: "Collapse Window",
  clutch: "Clutch · qualifying plays only",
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
        const reference = baselines?.revision === result.manifest.revision && baselines.gameCount > 0 ? baselines : null;
        save({ status: "ready", bundle: result.bundle, manifest: result.manifest, reference });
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
      <div role="status" className="grid gap-4 text-sm text-zinc-300" data-testid="film-room-loading">
        Loading game <span className="font-mono">{gameId}</span>…
        <div aria-hidden="true" className="h-16 w-72 max-w-full rounded bg-zinc-800" />
        <div aria-hidden="true" className="card min-h-72" />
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
      reference={state.reference}
    />
  );
}

function SharePlay({ url, search }: { url: string; search: string }) {
  const [result, setResult] = useState<"copied" | "manual" | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setResult("copied");
    } catch {
      setResult("manual");
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-2 text-sm">
      <button type="button" className="min-h-11 rounded-lg border border-zinc-700 px-3 font-medium hover:bg-zinc-800" onClick={copy}>
        <span aria-live="polite">{result === "copied" ? "Link copied" : "Copy play link"}</span>
      </button>
      <code className="sr-only" data-testid="deep-link-url">{search}</code>
      {result === "manual" && (
        <label role="status" className="grid w-full gap-1 text-xs text-zinc-300">
          Copy this link manually
          <input
            readOnly
            value={url}
            onFocus={(event) => event.target.select()}
            className="min-h-11 min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2"
          />
        </label>
      )}
    </div>
  );
}

function FilmRoom({
  bundle,
  manifest,
  reference,
}: {
  bundle: GameBundle;
  manifest: Manifest;
  reference: SeasonBaselines | null;
}) {
  const search = routeApi.useSearch();
  const explorerFilters = useLocation({ select: (location) => location.state.explorerFilters });
  const navigate = routeApi.useNavigate();
  const [expandedNotice, setExpandedNotice] = useState<string | null>(null);
  const [selectedStintKey, setSelectedStintKey] = useState<string | null>(null);
  const { plays } = bundle;
  const [jump, setJump] = useState(0);
  const hasOT = plays.some((p) => p.period > 4);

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

  const focusTeamId = bundle.collapseWindow.loserTeamId;
  const focusTricode = focusTeamId === bundle.home.teamId ? bundle.home.tricode : bundle.away.tricode;

  const windowPlays = useMemo(
    () => sliceWindowPlays(plays, activeRange[0], activeRange[1]),
    [plays, activeRange],
  );
  const visiblePlayActions = useMemo(() => new Set(windowPlays.map((p) => p.actionNumber)), [windowPlays]);
  const clutchActions = useMemo(() => new Set(plays.filter(isFilmClutch).map((p) => p.actionNumber)), [plays]);
  const windowShots = useMemo(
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

  const activePlay = windowPlays.find((p) => p.actionNumber === activePlayActionNumber);
  const opponent = activePlay?.teamId === bundle.home.teamId ? bundle.home : activePlay?.teamId === bundle.away.teamId ? bundle.away : null;
  const activePreset: ActivePreset = sameRange(activeRange, presets.collapse)
    ? "collapse"
    : sameRange(activeRange, presets.full_q4)
      ? "full_q4"
      : sameRange(activeRange, presets.clutch)
        ? "clutch"
        : "custom";
  const clutch = activePreset === "clutch";
  const activeWindowShots = useMemo(
    () => clutch ? windowShots.filter((s) => clutchActions.has(s.actionNumber)) : windowShots,
    [clutch, windowShots, clutchActions],
  );
  const presetLabel = activePreset === "custom" ? "Custom Window"
    : activePreset === "full_q4" && hasOT ? "Q4 + OT" : PRESET_LABELS[activePreset];
  const windowLabel = `${presetLabel} · ${rangeLabel(plays, activeRange)}`;
  const brushDiffersFromScope = !sameRange(activeRange, diagnosisScope);

  // ---------- URL-backed handlers ----------

  const updateSearch = useCallback(
    (patch: { claim?: FindingId; play?: number; range?: string; provider?: Provider }, reveal = true) => {
      void navigate({ search: (prev) => ({ ...prev, ...patch }), state: true, replace: true, resetScroll: false }).then(() => {
        if (reveal) setJump((n) => n + 1);
      });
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
    updateSearch({ range: rangeParam(next) }, false);
  };

  const onSelectPlay = (actionNumber: number) => selectWithExpansion(actionNumber, { claim: effectiveClaim });

  const onSelectClaim = (findingId: FindingId) => {
    const first = claims.find((c) => c.findingId === findingId)?.exampleActionNumbers[0];
    if (first === undefined) updateSearch({ claim: findingId });
    else selectWithExpansion(first, { claim: findingId });
  };

  const onSelectCitation = (findingId: FindingId, actionNumber: number) =>
    selectWithExpansion(actionNumber, { claim: findingId });

  const onProviderChange = (next: Provider) => updateSearch({ provider: next }, false);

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

  return (
    <div className="flex flex-col gap-4" data-testid="film-room">
      <header>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <Link to="/" search={explorerFilters ?? {}} className="inline-flex min-h-11 items-center text-sm font-medium text-zinc-300 hover:text-white">
            ← Explorer
          </Link>
          <SharePlay key={deepLinkUrl} url={deepLinkUrl} search={deepLinkSearch} />
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="stat-label">Film Room · {gameDateLabel(bundle.gameDate)}{manifest.upstreamTag.startsWith("fixtures:") && " · Sample game"}</div>
            <h1 data-testid="matchup-pill" className="page-title mt-1 flex flex-wrap items-baseline gap-2 max-sm:text-[32px]">
              <FinalScore game={bundle} /> <span className="font-sans text-xs font-semibold text-zinc-400">(FINAL)</span>
            </h1>
          </div>
          <p className="text-sm font-medium text-zinc-200 sm:text-base">
            <strong className={collapseWindow.collapseDetected ? "text-amber-300" : "text-zinc-300"}>
              {collapseWindow.collapseDetected ? "Q4 collapse" : "No collapse"}
            </strong>
            {" · "}{leadSummary(bundle, collapseWindow.peakQ4Lead)} in Q4
          </p>
        </div>
        {disclosures.length > 0 && <p className="mt-2 text-sm text-orange-300">{disclosures.join(" · ")}</p>}
        <nav aria-label="Film Room sections" className="mt-2 flex flex-wrap gap-x-5 text-sm font-semibold text-amber-300 lg:hidden">
          {["Shots", "Findings", "Plays"].map((label) => (
            <button
              key={label}
              type="button"
              className="min-h-11 hover:underline"
              onClick={() => {
                const target = document.getElementById(label);
                target?.focus({ preventScroll: true });
                target?.scrollIntoView({ block: "start" });
              }}
            >
              {label} ↓
            </button>
          ))}
        </nav>
      </header>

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
        jump={jump}
        clutchActions={clutchActions}
      />

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <div id="Shots" tabIndex={-1} className="grid gap-4">
          <HalfCourtSvg
            shots={windowShots}
            clutchActions={clutch ? clutchActions : undefined}
            activePlay={activePlay}
            opponentTricode={opponent?.teamId !== focusTeamId ? opponent?.tricode : undefined}
            baselineLabel={reference ? shotReference(reference, manifest) : undefined}
            referenceZones={reference?.league.all.zones}
            focusTeamTricode={focusTricode}
            windowLabel={windowLabel}
            activePlayActionNumber={activePlayActionNumber}
            citedActionNumbers={citedActionNumbers}
            onSelectPlay={onSelectPlay}
            leagueZoneFg={reference?.leagueZonePriors}
          />
          {reference && (
            <Link
              to="/shots"
              search={{ scope: "team", team: focusTricode, split: clutch ? "clutch" : "q4", metric: "pps" }}
              className="flex min-h-11 items-center justify-center rounded-lg border border-zinc-700 px-3 py-2 text-center text-sm font-semibold text-amber-300 hover:bg-zinc-800"
            >
              Explore {focusTricode} {clutch ? "clutch" : "fourth-quarter"} shots →
            </Link>
          )}
          <ShotDietSlope
            q1ToQ3Shots={q1ToQ3Shots}
            activeWindowShots={activeWindowShots}
            activeWindowLabel={windowLabel}
            activeClaim={effectiveClaim}
          />
        </div>
        <div className="grid min-w-0 gap-4">
          <div id="Findings" tabIndex={-1}>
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
          </div>
          <div id="Plays" tabIndex={-1}>
            <PlayList
              plays={windowPlays}
              clutchActions={clutch ? clutchActions : undefined}
              homeTricode={bundle.home.tricode}
              awayTricode={bundle.away.tricode}
              activePlayActionNumber={activePlayActionNumber}
              citedActionNumbers={citedActionNumbers}
              onSelectPlay={onSelectPlay}
            />
          </div>
        </div>
      </div>
      <p data-testid="game-revision-pill" className="font-mono text-xs text-zinc-500">rev {manifest.revision}</p>
    </div>
  );
}
