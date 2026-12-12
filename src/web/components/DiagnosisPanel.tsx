import { Tabs } from "@base-ui/react/tabs";
import type { JSX } from "react";
import { SCRIPTED_DIAGNOSIS_MODELS } from "../../shared/diagnosisProvenance.js";
import type { FindingId, GameBundle, Provider, PublishedClaim } from "../../shared/schemas.js";
import type { getDiagnosisView } from "../data/diagnosis.js";
import { formatClock, formatPeriodLabel, getCollapseScopeLabel, getFallbackReasonLabel, renderClaimFromDossier } from "../data/templates.js";

export interface DiagnosisPanelProps {
  bundle: GameBundle;
  view: ReturnType<typeof getDiagnosisView>;
  activeClaim: FindingId | undefined;
  activePlayActionNumber: number | null;
  brushDiffersFromScope: boolean;
  expandedNotice: string | null;
  onProviderChange: (provider: Provider) => void;
  onSelectClaim: (findingId: FindingId) => void;
  onSelectCitation: (findingId: FindingId, actionNumber: number) => void;
  onResetToScope: () => void;
}

const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: "Claude",
  openai: "GPT",
};

function InsufficientEvidence(): JSX.Element {
  return (
    <div data-testid="insufficient-evidence-card" className="rounded-md border border-zinc-700 bg-zinc-950 p-3">
      <p className="text-sm font-semibold text-zinc-100">Insufficient Evidence</p>
      <p className="mt-1 text-xs text-zinc-400">
        No collapse finding met its evidence threshold.
      </p>
      <p className="mt-2 font-mono text-[11px] text-zinc-500">0 triggered collapse findings · 0 LLM calls</p>
    </div>
  );
}

interface ClaimListProps {
  bundle: GameBundle;
  claims: readonly PublishedClaim[];
  showTemplateBadges: boolean;
  activeClaim: FindingId | undefined;
  activePlayActionNumber: number | null;
  onSelectClaim: (findingId: FindingId) => void;
  onSelectCitation: (findingId: FindingId, actionNumber: number) => void;
}

function ClaimList(props: ClaimListProps): JSX.Element {
  const { bundle, claims, showTemplateBadges, activeClaim, activePlayActionNumber, onSelectClaim, onSelectCitation } = props;
  const play = bundle.plays.find((p) => p.actionNumber === activePlayActionNumber);
  return (
    <ol className="flex flex-col gap-2">
      {claims.map((claim, i) => {
        const rendered = renderClaimFromDossier(claim, bundle.dossier, bundle);
        if (!rendered) return null;
        const isActive = claim.findingId === activeClaim;
        return (
          <li
            key={claim.findingId}
            data-testid={`claim-card-${claim.findingId}`}
            data-active={isActive ? "true" : undefined}
            tabIndex={0}
            aria-current={isActive ? "true" : undefined}
            onClick={() => onSelectClaim(claim.findingId)}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onSelectClaim(claim.findingId);
              }
            }}
            className={`cursor-pointer rounded-md border p-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-400 ${
              isActive ? "border-amber-400 bg-amber-500/5" : "border-zinc-800 bg-zinc-950 hover:border-zinc-600"
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                  isActive ? "bg-amber-400 text-zinc-950" : "bg-zinc-800 text-zinc-300"
                }`}
              >
                {i + 1}
              </span>
              <span className="text-sm font-semibold text-zinc-100">{rendered.title}</span>
              {showTemplateBadges && (
                <span className="ml-auto rounded border border-zinc-700 px-1.5 text-[11px] uppercase tracking-wide text-zinc-400">
                  {rendered.templateBadge}
                </span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                title="Metric computed deterministically in the bake"
                className="rounded bg-sky-500/15 px-1.5 text-[10px] font-bold tracking-wider text-sky-400"
              >
                SERVER
              </span>
              <span className="font-mono text-xs text-zinc-200">{rendered.metricBadge}</span>
              <span className="text-[10px] text-zinc-500">{rendered.scopeLabel}</span>
              <span className="flex w-full flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs text-zinc-300">Cited plays</span>
                {rendered.exampleActionNumbers.map((an) => {
                  const on = an === activePlayActionNumber && isActive;
                  return (
                    <button
                      key={an}
                      type="button"
                      data-testid={`citation-chip-${an}`}
                      title="Evidence play"
                      aria-label={`Show cited play #${an}`}
                      aria-pressed={on}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectCitation(claim.findingId, an);
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                      className={`min-h-10 rounded-md border px-2 font-mono text-xs transition-colors sm:min-h-8 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                        on
                          ? "border-amber-400 bg-amber-400 text-zinc-950"
                          : "border-amber-500/50 text-amber-400 hover:bg-amber-500/10"
                      }`}
                    >
                      #{an}
                    </button>
                  );
                })}
              </span>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-zinc-300">{rendered.prose}</p>
            {isActive && play && rendered.exampleActionNumbers.includes(play.actionNumber) && (
              <p data-testid="active-citation" aria-live="polite" className="mt-2 border-t border-zinc-700 pt-2 text-[13px]">
                <b className="text-amber-300">#{play.actionNumber} · {formatPeriodLabel(play.period)} {formatClock(play.secondsRemaining)}</b>{" "}
                {play.description}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function DiagnosisPanel(props: DiagnosisPanelProps): JSX.Element {
  const {
    bundle,
    view: { diagnoses, activeDiagnosis, claims },
    activeClaim,
    activePlayActionNumber,
    brushDiffersFromScope,
    expandedNotice,
    onProviderChange,
    onSelectClaim,
    onSelectCitation,
    onResetToScope,
  } = props;
  const fallbackLabel = activeDiagnosis ? getFallbackReasonLabel(activeDiagnosis.fallbackReason) : null;
  const scripted = activeDiagnosis && activeDiagnosis.modelId === SCRIPTED_DIAGNOSIS_MODELS[activeDiagnosis.provider];
  const showTabs = diagnoses.length > 1;
  const claimListProps = { bundle, activeClaim, activePlayActionNumber, onSelectClaim, onSelectCitation };

  return (
    <section className="card flex flex-col gap-2 p-3 sm:p-4">
      <Tabs.Root
        value={activeDiagnosis?.provider ?? ""}
        onValueChange={(value) => {
          const next = diagnoses.find((diagnosis) => diagnosis.provider === value);
          if (next && next.provider !== activeDiagnosis?.provider) onProviderChange(next.provider);
        }}
      >
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-zinc-100">
            {activeDiagnosis ? "Collapse Diagnosis" : "Deterministic Collapse Findings"}
          </h2>
          {showTabs && (
            <Tabs.List aria-label="Diagnosis provider" className="flex rounded-md border border-zinc-700 bg-zinc-950 p-0.5">
              {diagnoses.map(({ provider }) => (
                <Tabs.Tab
                  key={provider}
                  value={provider}
                  className="min-h-10 rounded px-3 text-sm font-medium text-zinc-400 sm:min-h-8 outline-none hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 data-[active]:bg-zinc-800 data-[active]:text-zinc-100 aria-selected:bg-zinc-800 aria-selected:text-zinc-100"
                >
                  {PROVIDER_LABELS[provider]}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          )}
        </header>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span
            data-testid="diagnosis-scope-pill"
            title="The diagnosis scope is fixed server-side and does not follow the brush"
            className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300"
          >
            {`Scope: ${getCollapseScopeLabel(bundle)}`}
          </span>
          {scripted && (
            <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300">
              {`Scripted example · ${PROVIDER_LABELS[activeDiagnosis.provider]}`}
            </span>
          )}
          {fallbackLabel && (
            <span
              data-testid="fallback-badge"
              className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-400"
            >
              {activeDiagnosis && !showTabs ? `${PROVIDER_LABELS[activeDiagnosis.provider]} · ${fallbackLabel}` : fallbackLabel}
            </span>
          )}
        </div>

        {brushDiffersFromScope && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-zinc-700 bg-zinc-800/60 px-2.5 py-1.5 text-xs text-zinc-300">
            <span>The chart and findings cover different time windows.</span>
            <button
              type="button"
              onClick={onResetToScope}
              className="min-h-10 rounded border border-zinc-600 px-2 text-xs text-zinc-100 hover:border-sky-400 hover:text-sky-300 focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              Reset to scope
            </button>
          </div>
        )}

        {expandedNotice && (
          <div
            data-testid="expanded-window-notice"
            role="status"
            className="mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-300"
          >
            {expandedNotice}
          </div>
        )}

        {showTabs ? (
          diagnoses.map(({ provider, claims, fallbackReason }) => (
            <Tabs.Panel key={provider} value={provider} className="mt-2 outline-none">
              <ClaimList {...claimListProps} claims={claims} showTemplateBadges={fallbackReason === null} />
            </Tabs.Panel>
          ))
        ) : (
          <div className="mt-2">
            {claims.length > 0 ? (
              <>
                {!activeDiagnosis && <p className="mb-2 text-xs text-zinc-400">No AI diagnosis was published for this game.</p>}
                <ClaimList {...claimListProps} claims={claims} showTemplateBadges={activeDiagnosis?.fallbackReason === null} />
              </>
            ) : (
              <InsufficientEvidence />
            )}
          </div>
        )}
      </Tabs.Root>

      {claims.length > 0 && (
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-2 text-[11px] text-zinc-400">
          <span>
            <span className="font-bold text-emerald-400">✓</span>
            {" Play citations verified against the Collapse Dossier"}
          </span>
          {!scripted && activeDiagnosis?.fallbackReason === null && (
            <span className="font-mono text-zinc-500">
              {`AI selection · ${PROVIDER_LABELS[activeDiagnosis.provider]} · ${activeDiagnosis.modelId}`}
            </span>
          )}
        </footer>
      )}
    </section>
  );
}
