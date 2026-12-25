/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BakedShot,
  type GameBundle,
  GameBundleSchema,
  type PublishedDiagnosis,
} from "../../src/shared/schemas.js";
import { defaultWindowForGame, sliceWindowPlays } from "../../src/shared/window.js";
import { DiagnosisPanel } from "../../src/web/components/DiagnosisPanel.js";
import { HalfCourtSvg } from "../../src/web/components/HalfCourtSvg.js";
import { ShotDietSlope } from "../../src/web/components/ShotDietSlope.js";
import { getDiagnosisView } from "../../src/web/data/diagnosis.js";
import { RevisionClient } from "../../src/web/data/revisionClient.js";
import { HALF_COURT_ZONES, renderClaimFromDossier, summarizeShots } from "../../src/web/data/templates.js";
import { createAppRouter } from "../../src/web/router.js";

const ROOT = resolve(import.meta.dirname, "../..");
/** The committed DuckDB revision, read from public/manifest.json (regenerate with `pnpm fixtures:web`). */
const REVISION = (JSON.parse(readFileSync(resolve(ROOT, "public/manifest.json"), "utf8")) as { revision: string }).revision;
const GAMES = resolve(ROOT, "public/revisions", REVISION, "games");
const loadBundle = (gameId: string): GameBundle =>
  GameBundleSchema.parse(JSON.parse(readFileSync(resolve(GAMES, `${gameId}.json`), "utf8")));

const bundle = loadBundle("0022600110");
const insufficient = loadBundle("0022600181");

const loserTeamId = bundle.collapseWindow.loserTeamId;
const [startIdx, endIdx] = defaultWindowForGame(bundle.plays, bundle.collapseWindow);
const windowActions = new Set(sliceWindowPlays(bundle.plays, startIdx, endIdx).map((p) => p.actionNumber));

const loserShots = bundle.shots.filter((s) => s.teamId === loserTeamId);
const windowShots = loserShots.filter((s) => windowActions.has(s.actionNumber));
const q1ToQ3Shots = loserShots.filter((s) => s.period <= 3);

const findingMetric = (id: string) => {
  const finding = bundle.dossier.findings.find((f) => f.findingId === id);
  if (!finding || finding.metric.kind !== "rate") throw new Error(`missing rate finding ${id}`);
  return finding.metric;
};

// ---------- React harness ----------

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let mounted: { root: Root; container: HTMLElement } | null = null;

async function mount(ui: ReactElement): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
  });
  mounted = { root, container };
  return container;
}

afterEach(async () => {
  if (mounted) {
    const { root, container } = mounted;
    await act(async () => {
      root.unmount();
    });
    container.remove();
    mounted = null;
  }
  vi.restoreAllMocks();
});

const byTestId = (el: ParentNode, id: string) => el.querySelector(`[data-testid="${id}"]`);

// ---------- Client-vs-dossier shot parity ----------

describe("client vs dossier shot parity (0022600110)", () => {
  it("resolves the default window to the detected Collapse Window", () => {
    expect(bundle.collapseWindow.collapseDetected).toBe(true);
    expect(bundle.plays[startIdx]?.actionNumber).toBe(530);
    expect(bundle.plays[endIdx]?.actionNumber).toBe(807);
    expect(bundle.dossier.teamId).toBe(loserTeamId);
  });

  it("rim_share_drop window (4/26) and Q1–Q3 baseline (30/72) match summarizeShots exactly", () => {
    const metric = findingMetric("rim_share_drop");
    const win = summarizeShots(windowShots, loserTeamId);
    const base = summarizeShots(q1ToQ3Shots, loserTeamId);

    expect([metric.window.numerator, metric.window.denominator]).toEqual([4, 26]);
    expect([metric.baseline.numerator, metric.baseline.denominator]).toEqual([30, 72]);
    expect(win.zones.rim.fga).toBe(metric.window.numerator);
    expect(win.eligibleHalfCourtFga).toBe(metric.window.denominator);
    expect(base.zones.rim.fga).toBe(metric.baseline.numerator);
    expect(base.eligibleHalfCourtFga).toBe(metric.baseline.denominator);
    expect(win.zones.rim.share).not.toBeNull();
    // DuckDB stores unrounded ratios (numerator / denominator).
    expect(win.zones.rim.share ?? Number.NaN).toBeCloseTo(metric.window.value ?? Number.NaN, 12);
    expect(base.zones.rim.share ?? Number.NaN).toBeCloseTo(metric.baseline.value ?? Number.NaN, 12);
    expect(win.excludedHeaveCount + win.unknownCoordCount).toBe(0);
  });

  it("three_point_cold_spell window (1/9) and Q1–Q3 baseline (10/29) match corner_3 + above_break_3 exactly", () => {
    const metric = findingMetric("three_point_cold_spell");
    const threes = (s: ReturnType<typeof summarizeShots>) => ({
      fgm: s.zones.corner_3.fgm + s.zones.above_break_3.fgm,
      fga: s.zones.corner_3.fga + s.zones.above_break_3.fga,
    });
    const win = threes(summarizeShots(windowShots, loserTeamId));
    const base = threes(summarizeShots(q1ToQ3Shots, loserTeamId));

    expect([metric.window.numerator, metric.window.denominator]).toEqual([1, 9]);
    expect([metric.baseline.numerator, metric.baseline.denominator]).toEqual([10, 29]);
    expect(win).toEqual({ fgm: metric.window.numerator, fga: metric.window.denominator });
    expect(base).toEqual({ fgm: metric.baseline.numerator, fga: metric.baseline.denominator });
    expect(win.fgm / win.fga).toBeCloseTo(metric.window.value ?? Number.NaN, 12);
    expect(base.fgm / base.fga).toBeCloseTo(metric.baseline.value ?? Number.NaN, 12);
  });
});

// ---------- Template rendering ----------

const EXPECTED_BADGES: Record<string, string> = {
  rim_share_drop: "Rim share 15.4% (4/26) vs 41.7% (30/72) · -26.3 pts",
  three_point_cold_spell: "3P FG% 11.1% (1/9) vs 34.5% (10/29) · -23.4 pts",
  assist_rate_drop: "AST / FGM 50.0% (2/4) vs 68.9% (31/45) · -18.9 pts",
  lineup_stint_swing: "-6 · 7 off / 8 def poss",
};

describe("renderClaimFromDossier", () => {
  const diagnosed = bundle.diagnoses.filter(
    (d): d is Extract<PublishedDiagnosis, { status: "diagnosed" }> => d.status === "diagnosed",
  );

  it("has a diagnosed result for both providers", () => {
    expect(diagnosed.map((d) => d.provider).sort()).toEqual(["anthropic", "openai"]);
  });

  for (const provider of ["anthropic", "openai"] as const) {
    it(`renders every ${provider} claim with server-owned badges and verified actionNumbers`, () => {
      const diagnosis = diagnosed.find((d) => d.provider === provider);
      expect(diagnosis).toBeDefined();
      const playActions = new Set(bundle.plays.map((p) => p.actionNumber));
      for (const claim of diagnosis?.claims ?? []) {
        const rendered = renderClaimFromDossier(claim, bundle.dossier, bundle);
        expect(rendered, `${provider}/${claim.findingId}`).not.toBeNull();
        if (!rendered) continue;
        const finding = bundle.dossier.findings.find((f) => f.findingId === claim.findingId);
        const eligible = new Set(finding?.eligibleActionNumbers);

        expect(rendered.findingId).toBe(claim.findingId);
        expect(rendered.templateId).toBe(claim.templateId);
        expect(rendered.title.length).toBeGreaterThan(0);
        expect(rendered.metricBadge).toBe(EXPECTED_BADGES[claim.findingId]);
        expect(rendered.prose.trim().length).toBeGreaterThan(40);
        expect(rendered.prose).not.toMatch(/undefined|NaN|null|\$\{/);
        const cited = bundle.plays.find((p) => p.actionNumber === claim.exampleActionNumbers[0]);
        expect(rendered.prose).toContain(`Example: `);
        expect(rendered.prose).toContain(`“${cited?.description}”`);
        expect(rendered.scopeLabel).toBe(finding?.window.label);
        expect(rendered.exampleActionNumbers).toEqual(claim.exampleActionNumbers);
        for (const an of rendered.exampleActionNumbers) {
          expect(eligible.has(an), `${claim.findingId} #${an} eligible`).toBe(true);
          expect(playActions.has(an), `${claim.findingId} #${an} in plays`).toBe(true);
        }
      }
    });
  }

  it("refuses claims that drift from the dossier", () => {
    const claim = { findingId: "rim_share_drop" as const, templateId: "primary_driver" as const, exampleActionNumbers: [1] };
    expect(renderClaimFromDossier(claim, bundle.dossier, bundle)).toBeNull();
    expect(
      renderClaimFromDossier({ ...claim, findingId: "turnover_spike", exampleActionNumbers: [534] }, bundle.dossier, bundle),
    ).toBeNull();
  });

  it.each(["primary_driver", "compounding_factor", "turning_point"] as const)(
    "identifies the Q1–Q3 rim-share baseline in the %s template",
    (templateId) => {
      const claim = { findingId: "rim_share_drop" as const, templateId, exampleActionNumbers: [534] };
      const rendered = renderClaimFromDossier(claim, bundle.dossier, bundle);
      expect(rendered?.prose).toContain("Q1–Q3");
      expect(rendered?.prose).toContain("41.7%");
      expect(rendered?.prose).toContain("15.4%");
    },
  );

  // No committed game has these two findings, so their wording is pinned with made-up counts.
  it.each([
    {
      findingId: "midrange_surge",
      title: "Midrange surge",
      window: { numerator: 12, denominator: 26, value: 12 / 26 },
      baseline: { numerator: 18, denominator: 72, value: 18 / 72 },
      badge: "Midrange share 46.2% (12/26) vs 25.0% (18/72) · +21.2 pts",
      prose: {
        primary_driver:
          "NOP settled for midrange: 46.2% of half-court attempts (12/26) were midrange jumpers in the collapse window, up from 25.0% (18/72), a 21.2-point surge.",
        compounding_factor: "Midrange volume climbed to 46.2% (12/26) from 25.0% (18/72), 21.2 points more of the least efficient shot.",
        turning_point:
          "The offense tilted toward long twos: 12 of 26 half-court shots came from midrange (46.2%) once the lead peaked, against 25.0% before.",
      },
    },
    {
      findingId: "turnover_spike",
      title: "Turnover spike",
      window: { numerator: 9, denominator: 30, value: 9 / 30 },
      baseline: { numerator: 10, denominator: 80, value: 10 / 80 },
      badge: "TOV / poss 30.0% (9/30) vs 12.5% (10/80) · +17.5 pts",
      prose: {
        primary_driver:
          "NOP gave the ball away: 9 turnovers on 30 possessions (30.0%) in the collapse window, up from 10 on 80 (12.5%) before it.",
        compounding_factor: "Turnovers piled on: 9 in 30 possessions (30.0%) against 12.5% earlier, 17.5 points higher.",
        turning_point: "Giveaways flipped the momentum: NOP turned it over on 30.0% of possessions (9/30) after the peak, compared with 12.5% before.",
      },
    },
  ] as const)("renders exact $findingId wording in every template", ({ findingId, title, window, baseline, badge, prose }) => {
    const rim = bundle.dossier.findings.find((f) => f.findingId === "rim_share_drop")!;
    const templateIds = ["primary_driver", "compounding_factor", "turning_point"] as const;
    const finding = {
      ...rim,
      findingId,
      allowedTemplateIds: [...templateIds],
      metric: { kind: "rate" as const, window, baseline, delta: window.value - baseline.value },
    };
    for (const templateId of templateIds) {
      const claim = { findingId, templateId, exampleActionNumbers: [534] };
      const rendered = renderClaimFromDossier(claim, { ...bundle.dossier, findings: [finding] }, bundle);
      expect(rendered?.title).toBe(title);
      expect(rendered?.metricBadge).toBe(badge);
      expect(rendered?.prose.split(" Example: ")[0]).toBe(prose[templateId]);
    }
  });
});

// ---------- Component rendering ----------

describe("ShotDietSlope", () => {
  it("switches the active-window column to counts only below 8 FGA", async () => {
    const small = windowShots.filter((s) => s.zone !== "heave" && s.zone !== "unknown").slice(0, 5);
    const smallSummary = summarizeShots(small);
    expect(smallSummary.eligibleHalfCourtFga).toBeLessThan(8);

    const el = await mount(
      <ShotDietSlope
        q1ToQ3Shots={q1ToQ3Shots}
        activeWindowShots={small}
        activeWindowLabel="Custom"
        activeClaim="rim_share_drop"
      />,
    );

    const note = byTestId(el, "slope-small-sample-note");
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("the active window column");

    for (const zone of HALF_COURT_ZONES) {
      const [left, right] = Array.from(el.querySelectorAll(`g[data-zone="${zone}"] text`));
      const tally = smallSummary.zones[zone];
      expect(right?.textContent).toContain(`${tally.fgm}/${tally.fga}`);
      expect(right?.textContent).not.toContain("%");
      expect(left?.textContent).toMatch(/\d+%/);
    }
    expect(el.textContent).toContain(`Window · ${smallSummary.eligibleHalfCourtFga} FGA`);
    expect(el.querySelectorAll('g[data-emphasized="true"]')).toHaveLength(2);
  });

  it("shows shares (no note) for the full Collapse Window", async () => {
    const el = await mount(
      <ShotDietSlope q1ToQ3Shots={q1ToQ3Shots} activeWindowShots={windowShots} activeWindowLabel="Collapse" activeClaim={undefined} />,
    );
    expect(byTestId(el, "slope-small-sample-note")).toBeNull();
    expect(el.querySelector('g[data-zone="rim"]')?.textContent).toContain("15%");
  });
});

describe("HalfCourtSvg", () => {
  it("badges a heave and keeps it out of the zone FGA chips", async () => {
    const template = windowShots[0] as BakedShot;
    const heave: BakedShot = {
      ...template,
      actionNumber: 9_999,
      orderIndex: 9_999,
      xLegacy: 10,
      yLegacy: 600,
      shotDistance: 61,
      shotValue: 3,
      isMade: false,
      zone: "heave",
      isHeave: true,
    };
    const shots = [...windowShots, heave];
    const onSelectPlay = vi.fn();

    const el = await mount(
      <HalfCourtSvg
        shots={shots}
        focusTeamTricode="NOP"
        windowLabel="Collapse window"
        activePlayActionNumber={null}
        citedActionNumbers={[534]}
        onSelectPlay={onSelectPlay}
      />,
    );

    expect(byTestId(el, "heave-badge")?.textContent).toBe("+1 heave excl.");
    const chipFga = HALF_COURT_ZONES.reduce((n, zone) => {
      const text = byTestId(el, `zone-chip-${zone}`)?.querySelector("b")?.textContent ?? "";
      const fga = Number(text.split("/")[1]);
      return n + fga;
    }, 0);
    expect(chipFga).toBe(windowShots.length);
    expect(chipFga).toBe(26);
    expect(byTestId(el, "zone-chip-rim")?.querySelector("b")?.textContent).toBe(
      `${summarizeShots(windowShots).zones.rim.fgm}/4`,
    );
    expect(el.textContent).toContain("26 FGA");

    const marker = byTestId(el, "shot-marker-9999");
    expect(marker?.textContent).toContain("HEAVE");
    expect(marker?.querySelector("title")?.textContent).toContain("Heave (excluded)");
    await act(async () => {
      marker?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSelectPlay).toHaveBeenCalledExactlyOnceWith(9_999);
  });

  it("omits the heave badge when there are no heaves", async () => {
    const el = await mount(
      <HalfCourtSvg
        shots={windowShots}
        focusTeamTricode="NOP"
        windowLabel="Collapse window"
        activePlayActionNumber={null}
        citedActionNumbers={[]}
        onSelectPlay={() => {}}
      />,
    );
    expect(byTestId(el, "heave-badge")).toBeNull();
  });
});

describe("DiagnosisPanel", () => {
  const noop = () => {};
  const baseProps = {
    activeClaim: undefined,
    activePlayActionNumber: null,
    brushDiffersFromScope: false,
    expandedNotice: null,
    onSelectClaim: noop,
    onSelectCitation: noop,
    onResetToScope: noop,
  };

  const tab = (el: HTMLElement, label: string) =>
    Array.from(el.querySelectorAll<HTMLElement>('[role="tab"]')).find((t) => t.textContent === label);

  it("switches between Claude and GPT tabs via onProviderChange", async () => {
    const onProviderChange = vi.fn();
    const el = await mount(<DiagnosisPanel {...baseProps} bundle={bundle} view={getDiagnosisView(bundle, "anthropic")} onProviderChange={onProviderChange} />);

    expect(tab(el, "Claude")?.getAttribute("aria-selected")).toBe("true");
    expect(tab(el, "GPT")?.getAttribute("aria-selected")).toBe("false");
    expect(byTestId(el, "claim-card-rim_share_drop")).not.toBeNull();
    expect(el.textContent).toContain("Scripted example · Claude");
    expect(el.textContent).not.toContain("AI selection");
    expect(byTestId(el, "diagnosis-scope-pill")?.textContent).toBe("Scope: Collapse window · Q4 11:09 – OT 0:00");

    await act(async () => {
      tab(el, "GPT")?.click();
    });
    expect(onProviderChange).toHaveBeenCalledExactlyOnceWith("openai");

    await act(async () => {
      mounted?.root.render(<DiagnosisPanel {...baseProps} bundle={bundle} view={getDiagnosisView(bundle, "openai")} onProviderChange={onProviderChange} />);
    });
    expect(tab(el, "GPT")?.getAttribute("aria-selected")).toBe("true");
    expect(el.textContent).toContain("Scripted example · GPT");
    expect(el.textContent).not.toContain("AI selection");
    const firstCard = el.querySelector('[data-testid^="claim-card-"]');
    expect(firstCard?.getAttribute("data-testid")).toBe("claim-card-three_point_cold_spell");

    // Re-selecting the active tab is a no-op.
    await act(async () => {
      tab(el, "GPT")?.click();
    });
    expect(onProviderChange).toHaveBeenCalledTimes(1);

    await act(async () => {
      tab(el, "Claude")?.click();
    });
    expect(onProviderChange).toHaveBeenLastCalledWith("anthropic");
  });

  it.each([insufficient, { ...insufficient, diagnoses: [] }])("renders Insufficient Evidence once with or without providers", async (game) => {
    const el = await mount(<DiagnosisPanel {...baseProps} bundle={game} view={getDiagnosisView(game, "anthropic")} onProviderChange={noop} />);
    expect(byTestId(el, "insufficient-evidence-card")?.textContent).toContain("Insufficient Evidence");
    expect(el.querySelector('[data-testid^="claim-card-"]')).toBeNull();
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    expect(el.textContent).not.toContain("AI selection");
    expect(byTestId(el, "diagnosis-scope-pill")?.textContent?.startsWith("Scope: Full Q4 · ")).toBe(true);
  });

  it("shows play-linked deterministic findings when no AI diagnosis was published", async () => {
    const noAiBundle: GameBundle = { ...bundle, diagnoses: [] };
    const view = getDiagnosisView(noAiBundle, "openai");
    const onSelectCitation = vi.fn();
    const el = await mount(<DiagnosisPanel {...baseProps} bundle={noAiBundle} view={view} onProviderChange={noop} onSelectCitation={onSelectCitation} />);

    expect(el.textContent).toContain("Deterministic Collapse Findings");
    expect(el.textContent).not.toContain("AI selection");
    expect(el.textContent).not.toContain("Primary driver");
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    expect(byTestId(el, "insufficient-evidence-card")).toBeNull();
    expect(view.claims.map((claim) => claim.findingId)).toEqual(bundle.dossier.findings.map((finding) => finding.findingId));
    for (const claim of view.claims) {
      const finding = bundle.dossier.findings.find((entry) => entry.findingId === claim.findingId);
      expect(finding?.allowedTemplateIds).toContain(claim.templateId);
      const card = byTestId(el, `claim-card-${claim.findingId}`)!;
      expect(card).not.toBeNull();
      for (const an of claim.exampleActionNumbers) {
        expect(finding?.eligibleActionNumbers).toContain(an);
        expect(bundle.plays.some((play) => play.actionNumber === an)).toBe(true);
        expect(byTestId(card, `citation-chip-${an}`)).not.toBeNull();
      }
    }
    await act(async () => {
      (byTestId(byTestId(el, "claim-card-rim_share_drop")!, "citation-chip-534") as HTMLElement).click();
    });
    expect(onSelectCitation).toHaveBeenCalledExactlyOnceWith("rim_share_drop", 534);
  });

  it("attributes a successful published provider diagnosis to its model", async () => {
    const example = bundle.diagnoses.find((diagnosis) => diagnosis.provider === "openai")!;
    const game: GameBundle = { ...bundle, diagnoses: [{ ...example, modelId: "gpt-5.4" }] };
    const el = await mount(<DiagnosisPanel {...baseProps} bundle={game} view={getDiagnosisView(game, "anthropic")} onProviderChange={noop} />);

    expect(el.textContent).toContain("AI selection · GPT · gpt-5.4");
    expect(el.textContent).not.toContain("Scripted example");
  });

  it.each(["BUDGET_DEFERRED", "VALIDATION_EXHAUSTED"] as const)("labels the %s fallback", async (fallbackReason) => {
    const example = bundle.diagnoses.find((diagnosis) => diagnosis.provider === "openai")!;
    const game: GameBundle = { ...bundle, diagnoses: [{ ...example, modelId: "gpt-5.4", fallbackReason }] };
    const el = await mount(<DiagnosisPanel {...baseProps} bundle={game} view={getDiagnosisView(game, "anthropic")} onProviderChange={noop} />);

    expect(byTestId(el, "fallback-badge")?.textContent).toMatch(/^GPT · .*Deterministic fallback applied$/);
    expect(byTestId(el, "claim-card-three_point_cold_spell")).not.toBeNull();
    expect(el.textContent).not.toContain("AI selection");
    expect(el.textContent).not.toContain("Scripted example");
    expect(el.querySelector('[role="tablist"]')).toBeNull();
  });
});

// ---------- Router URL search params ----------

describe("createAppRouter search params", () => {
  const offlineClient = () =>
    new RevisionClient({
      fetchFn: () => Promise.reject(new Error("router search tests must not fetch")),
      onSchemaMismatch: () => {},
    });

  async function searchFor(path: string) {
    const router = createAppRouter(offlineClient(), createMemoryHistory({ initialEntries: [path] }));
    await router.load();
    const match = router.state.matches.find((m) => m.routeId === "/game/$gameId");
    return { router, match };
  }

  it("round-trips valid film-room params", async () => {
    const { router, match } = await searchFor(
      "/game/0022600110?play=534&range=532-807&provider=openai&claim=rim_share_drop",
    );
    expect(match?.params).toEqual({ gameId: "0022600110" });
    expect(match?.search).toEqual({ play: 534, range: "532-807", provider: "openai", claim: "rim_share_drop" });

    const href = router.buildLocation({
      to: "/game/$gameId",
      params: { gameId: "0022600110" },
      search: { play: 534, range: "532-807", provider: "openai", claim: "rim_share_drop" },
    }).href;
    const reparsed = await searchFor(href);
    expect(reparsed.match?.search).toEqual(match?.search);
  });

  it("degrades malformed params to safe defaults without throwing", async () => {
    const { match } = await searchFor("/game/0022600110?play=1e2&range=bad&provider=nope");
    expect(match?.status).not.toBe("error");
    expect(match?.search).toEqual({ provider: "anthropic", play: undefined, range: undefined, claim: undefined });
  });

  it("rejects repeated keys, signs, and leading zeros", async () => {
    const { match } = await searchFor("/game/0022600110?play=534&play=540&range=532-807&range=1-2&claim=bogus");
    expect(match?.search).toMatchObject({ play: undefined, range: undefined, claim: undefined, provider: "anthropic" });
    for (const play of ["-5", "+5", "05", "0", "5.0", "true"]) {
      const r = await searchFor(`/game/0022600110?play=${encodeURIComponent(play)}`);
      expect(r.match?.search.play, play).toBeUndefined();
    }
  });
});
