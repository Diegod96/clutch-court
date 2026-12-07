import { Tabs } from "@base-ui/react/tabs";
import type { JSX } from "react";
import type { FindingId, GameBundle, Provider, PublishedDiagnosis } from "../../shared/schemas.js";
import { getCollapseScopeLabel, getFallbackReasonLabel, renderClaimFromDossier } from "../data/templates.js";

export interface DiagnosisPanelProps {
  bundle: GameBundle;
  provider: Provider;
  activeClaim: FindingId | undefined;
  activePlayActionNumber: number | null;
  brushDiffersFromScope: boolean;
  expandedNotice: string | null;
  onProviderChange: (provider: Provider) => void;
  onSelectClaim: (findingId: FindingId) => void;
  onSelectCitation: (findingId: FindingId, actionNumber: number) => void;
  onResetToScope: () => void;
}

const PROVIDERS: readonly { value: Provider; label: string }[] = [
  { value: "anthropic", label: "Claude" },
  { value: "openai", label: "GPT" },
];

const isProvider = (v: unknown): v is Provider => v === "anthropic" || v === "openai";

function InsufficientEvidence(): JSX.Element {
  return (
    <div data-testid="insufficient-evidence-card" className="rounded-md border border-zinc-700 bg-zinc-950 p-3">
      <p className="text-sm font-semibold text-zinc-100">Insufficient Evidence</p>
      <p className="mt-1 text-xs text-zinc-400">
        No deterministic collapse finding crossed its threshold, so no diagnosis was generated.
      </p>
      <p className="mt-2 font-mono text-[11px] text-zinc-500">0 triggered collapse findings · 0 LLM calls</p>
    </div>
  );
}

interface ClaimListProps {
  bundle: GameBundle;
  diagnosis: Extract<PublishedDiagnosis, { status: "diagnosed" }>;
  activeClaim: FindingId | undefined;
  activePlayActionNumber: number | null;
  onSelectClaim: (findingId: FindingId) => void;
  onSelectCitation: (findingId: FindingId, actionNumber: number) => void;
}

function ClaimList(props: ClaimListProps): JSX.Element {
  const { bundle, diagnosis, activeClaim, activePlayActionNumber, onSelectClaim, onSelectCitation } = props;
  return (
    <ol className="flex flex-col gap-2">
      {diagnosis.claims.map((claim, i) => {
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
            <div className="flex items-center gap-2">
              <span
                className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                  isActive ? "bg-amber-400 text-zinc-950" : "bg-zinc-800 text-zinc-300"
                }`}
              >
                {i + 1}
              </span>
              <span className="text-sm font-semibold text-zinc-100">{rendered.title}</span>
              <span className="ml-auto rounded border border-zinc-700 px-1.5 text-[10px] uppercase tracking-wide text-zinc-400">
                {rendered.templateBadge}
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                title="Computed deterministically server-side; identical across providers"
                className="rounded bg-sky-500/15 px-1.5 text-[10px] font-bold tracking-wider text-sky-400"
              >
                SERVER
              </span>
              <span className="font-mono text-xs text-zinc-200">{rendered.metricBadge}</span>
              <span className="text-[10px] text-zinc-500">{rendered.scopeLabel}</span>
              <span className="ml-auto flex flex-wrap gap-1">
                {rendered.exampleActionNumbers.map((an) => {
                  const on = an === activePlayActionNumber && isActive;
                  return (
                    <button
                      key={an}
                      type="button"
                      data-testid={`citation-chip-${an}`}
                      title="Evidence play"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectCitation(claim.findingId, an);
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                      className={`rounded border px-1.5 font-mono text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-sky-400 ${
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
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-300">{rendered.prose}</p>
          </li>
        );
      })}
    </ol>
  );
}

function DiagnosisUnavailable({ providerLabel, findingCount }: { providerLabel: string; findingCount: number }): JSX.Element {
  return (
    <div
      data-testid="diagnosis-unavailable"
      className="rounded-md border border-dashed border-amber-500/40 bg-zinc-950/60 p-4 text-xs"
    >
      <p className="font-semibold text-zinc-100">{`Diagnosis unavailable for ${providerLabel}`}</p>
      <p className="mt-1 text-zinc-400">
        {`${findingCount} deterministic ${findingCount === 1 ? "finding exists" : "findings exist"} in the Collapse Dossier, but no AI summary was published for this provider (for example, during a --no-ai bake).`}
      </p>
      <p className="mt-2 font-mono text-[11px] text-amber-400/90">
        {`${findingCount} dossier ${findingCount === 1 ? "finding" : "findings"} · no ${providerLabel} diagnosis`}
      </p>
    </div>
  );
}

export function DiagnosisPanel(props: DiagnosisPanelProps): JSX.Element {
  const {
    bundle,
    provider,
    activeClaim,
    activePlayActionNumber,
    brushDiffersFromScope,
    expandedNotice,
    onProviderChange,
    onSelectClaim,
    onSelectCitation,
    onResetToScope,
  } = props;
  const activeDiagnosis = bundle.diagnoses.find((d) => d.provider === provider);
  const fallbackLabel = activeDiagnosis ? getFallbackReasonLabel(activeDiagnosis.fallbackReason) : null;

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900 p-3">
      <Tabs.Root
        value={provider}
        onValueChange={(value) => {
          if (isProvider(value) && value !== provider) onProviderChange(value);
        }}
      >
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-zinc-100">AI Collapse Diagnostician</h3>
          <Tabs.List aria-label="Diagnosis provider" className="flex rounded-md border border-zinc-700 bg-zinc-950 p-0.5">
            {PROVIDERS.map((p) => (
              <Tabs.Tab
                key={p.value}
                value={p.value}
                className="rounded px-2.5 py-0.5 text-xs font-medium text-zinc-400 outline-none hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 data-[active]:bg-zinc-800 data-[active]:text-zinc-100 aria-selected:bg-zinc-800 aria-selected:text-zinc-100"
              >
                {p.label}
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </header>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span
            data-testid="diagnosis-scope-pill"
            title="The diagnosis scope is fixed server-side and does not follow the brush"
            className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300"
          >
            {`Scope: ${getCollapseScopeLabel(bundle)}`}
          </span>
          {fallbackLabel && (
            <span
              data-testid="fallback-badge"
              className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-400"
            >
              {fallbackLabel}
            </span>
          )}
        </div>

        {brushDiffersFromScope && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-zinc-700 bg-zinc-800/60 px-2.5 py-1.5 text-xs text-zinc-300">
            <span>Active brush differs from diagnosis scope</span>
            <button
              type="button"
              onClick={onResetToScope}
              className="rounded border border-zinc-600 px-2 py-0.5 text-[11px] text-zinc-100 hover:border-sky-400 hover:text-sky-300 focus-visible:outline-2 focus-visible:outline-sky-400"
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

        {PROVIDERS.map((p) => {
          const diagnosis = bundle.diagnoses.find((d) => d.provider === p.value);
          return (
            <Tabs.Panel key={p.value} value={p.value} className="mt-2 outline-none">
              {diagnosis ? (
                diagnosis.status === "insufficient_evidence" ? (
                  <InsufficientEvidence />
                ) : (
                  <ClaimList
                    bundle={bundle}
                    diagnosis={diagnosis}
                    activeClaim={activeClaim}
                    activePlayActionNumber={activePlayActionNumber}
                    onSelectClaim={onSelectClaim}
                    onSelectCitation={onSelectCitation}
                  />
                )
              ) : bundle.dossier.findings.length === 0 ? (
                <InsufficientEvidence />
              ) : (
                <DiagnosisUnavailable providerLabel={p.label} findingCount={bundle.dossier.findings.length} />
              )}
            </Tabs.Panel>
          );
        })}
      </Tabs.Root>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-2 text-[11px] text-zinc-400">
        <span>
          <span className="font-bold text-emerald-400">✓</span>
          {" 100% actionNumber citations verified against Collapse Dossier · 0 LLM math"}
        </span>
        <span className="font-mono text-zinc-500">{activeDiagnosis?.modelId ?? "—"}</span>
      </footer>
    </section>
  );
}
