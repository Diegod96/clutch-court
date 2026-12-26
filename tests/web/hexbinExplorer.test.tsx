/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { evaluateHexBin, mergeZoneSplits } from "../../src/shared/hexbin.js";
import {
  type BakedShot,
  type GameBundle,
  GameBundleSchema,
  type HexBinRecord,
  type SeasonBaselines,
  SeasonBaselinesSchema,
  type SeasonShotSplitData,
  type TeamShotProfile,
  TeamShotProfileSchema,
} from "../../src/shared/schemas.js";
import { defaultWindowForGame, sliceWindowPlays } from "../../src/shared/window.js";
import { HalfCourtSvg, zoneDeltaColor } from "../../src/web/components/HalfCourtSvg.js";
import { hexDeltaColor } from "../../src/web/components/HexbinCourtSvg.js";
import { RevisionClient } from "../../src/web/data/revisionClient.js";
import { formatPct, formatSigned } from "../../src/web/data/templates.js";
import { type AppRouter, createAppRouter } from "../../src/web/router.js";

const ROOT = resolve(import.meta.dirname, "../..");
const PUBLIC = resolve(ROOT, "public");
/** The committed revision named in public/manifest.json (Slice 2 baselines + team files baked by `pnpm fixtures:web`). */
const REVISION = (JSON.parse(readFileSync(resolve(PUBLIC, "manifest.json"), "utf8")) as { revision: string }).revision;
const REV_DIR = resolve(PUBLIC, "revisions", REVISION);
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const baselines: SeasonBaselines = SeasonBaselinesSchema.parse(readJson(resolve(REV_DIR, "baselines.json")));
const team = (tricode: string): TeamShotProfile =>
  TeamShotProfileSchema.parse(readJson(resolve(REV_DIR, "teams", `${tricode}.json`)));
const DEN = team("DEN");
const HOU = team("HOU");

const baselinesPath = `/revisions/${REVISION}/baselines.json`;
const teamPath = (tricode: string) => `/revisions/${REVISION}/teams/${tricode}.json`;

// ---------- React + router harness ----------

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
});

type Override = { status: number; body: unknown };

/** Serves the committed `public/` tree; `overrides` swap individual paths (status 404 for a legacy revision). */
function publicFetch(overrides: Record<string, Override> = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const override = overrides[url];
    const file = resolve(PUBLIC, `.${url}`);
    const status = override?.status ?? (file.startsWith(PUBLIC) && existsSync(file) ? 200 : 404);
    const body = override ? override.body : status === 200 ? readJson(file) : "Not Found";
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers({ "content-type": status === 200 ? "application/json" : "text/plain" }),
      json: async () => body,
    } as unknown as Response;
  }) as typeof fetch;
}

const byTestId = (el: ParentNode, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const hexes = (el: ParentNode) => Array.from(el.querySelectorAll<SVGPathElement>('[data-testid^="hex-bin-"]'));

/** Flushes router + fetch microtasks inside act until `check` passes. */
async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function renderShots(path: string, overrides: Record<string, Override> = {}) {
  const client = new RevisionClient({ fetchFn: publicFetch(overrides), backoffMs: [], onSchemaMismatch: () => {} });
  const router: AppRouter = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }));
  const el = await mount(<RouterProvider router={router} />);
  await until(
    () =>
      byTestId(el, "shot-explorer") !== null ||
      byTestId(el, "baselines-unavailable") !== null ||
      byTestId(el, "shot-explorer-error") !== null,
    `${path} to load`,
  );
  return { el, router };
}

async function click(target: Element | null) {
  if (!target) throw new Error("click target missing");
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function key(target: Element | null, k: string) {
  if (!target) throw new Error("key target missing");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  });
}

async function typeInto(input: HTMLInputElement | null, value: string) {
  if (!input) throw new Error("input missing");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function selectValue(select: HTMLSelectElement | null, value: string) {
  if (!select) throw new Error("select missing");
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** The validated `/shots` search (`parseShotExplorerSearch` output), not the raw query strings. */
const searchOf = (router: AppRouter) =>
  (router.state.matches.find((m) => m.routeId === "/shots")?.search ?? {}) as Record<string, unknown>;

/** Hex count, per-zone FGA cells and KPI totals all match one split payload. */
async function expectView(el: HTMLElement, view: SeasonShotSplitData, minFga = 1) {
  const visible = view.bins.filter((b) => b.fga >= minFga);
  await until(() => hexes(el).length === visible.length && byTestId(el, "kpi-total-fga")?.textContent === String(view.totalFga), "view");
  expect(byTestId(el, "kpi-visible-hexes")?.textContent).toBe(String(visible.length));
  for (const z of view.zones) expect(byTestId(el, `zone-fga-${z.zone}`)?.textContent, z.zone).toBe(String(z.fga));
  const drawnFga = hexes(el).reduce((n, h) => n + Number(h.getAttribute("data-fga")), 0);
  expect(drawnFga).toBe(visible.reduce((n, b) => n + b.fga, 0));
}

const busiest = (bins: readonly HexBinRecord[]) => [...bins].sort((a, b) => b.fga - a.fga || a.r - b.r || a.q - b.q)[0]!;

function expectInspector(el: HTMLElement, bin: HexBinRecord) {
  const ev = evaluateHexBin(bin);
  expect(byTestId(el, "inspector-fg")?.textContent).toBe(`${bin.fgm}/${bin.fga} (${formatPct(ev.rawFgPct)})`);
  expect(byTestId(el, "inspector-mix")?.textContent).toBe(`${bin.twoFga} / ${bin.threeFga}`);
  expect(byTestId(el, "inspector-raw-pps")?.textContent).toBe(ev.rawPps.toFixed(3));
  expect(byTestId(el, "inspector-expected-pps")?.textContent).toBe(ev.expectedPps.toFixed(3));
  expect(byTestId(el, "inspector-delta-pps")?.textContent).toBe(formatSigned(ev.shrunkDeltaPps, 3));
  expect(byTestId(el, "inspector-delta-efg")?.textContent).toBe(`${formatSigned(ev.shrunkDeltaEfg * 100, 1)} pp`);
  expect(byTestId(el, "inspector-weight")?.textContent).toBe(
    `${formatPct(ev.shrinkageWeight, 0)} sample · ${formatPct(1 - ev.shrinkageWeight, 0)} prior`,
  );
}

const rgb = (color: string | null) => {
  const m = color?.match(/rgb\((\d+), (\d+), (\d+)\)/);
  if (!m) throw new Error(`not an rgb() color: ${color}`);
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
};

// ---------- Shot Explorer ----------

describe("ShotExplorerPage (committed fixtures)", () => {
  it.each([true, false])("only shows a latest game date when the unfiltered index has games (empty %s)", async (empty) => {
    const index = readJson(resolve(REV_DIR, "index.json")) as { games: unknown[] };
    const client = new RevisionClient({ fetchFn: publicFetch({
      [`/revisions/${REVISION}/index.json`]: { status: 200, body: empty ? { ...index, games: [] } : index },
    }) });
    const router = createAppRouter(client, createMemoryHistory({ initialEntries: ["/?team=BOS"] }));
    const el = await mount(<RouterProvider router={router} />);
    await until(() => byTestId(el, "revision-meta") !== null, "index loaded");
    expect(byTestId(el, "revision-meta")?.textContent?.includes("Latest game")).toBe(!empty);
    expect(byTestId(el, "revision-meta")?.textContent).toContain(REVISION);
    expect(el.textContent).toContain(empty ? "No games are available" : "No games match");
  });

  it("cancels transient pointer previews on mark exit and filtering", async () => {
    const { el } = await renderShots("/shots");
    const [a, b] = hexes(el);
    await click(a!);
    const pointer = (type: string) => act(async () => { b!.dispatchEvent(new MouseEvent(type, { bubbles: true })); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await pointer("mouseover");
      await act(async () => vi.advanceTimersByTimeAsync(299));
      expect(byTestId(el, "hex-preview")?.textContent).toContain("Pinned");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(byTestId(el, "hex-preview")?.textContent).toContain("FGA");
      await pointer("mouseout");
      expect(byTestId(el, "hex-preview")?.textContent).toContain("Pinned");
      await pointer("mouseover");
      expect(byTestId(el, "hex-preview")?.textContent).toContain("FGA");
      await pointer("mouseout");
    } finally {
      vi.useRealTimers();
    }
    await click(byTestId(el, "split-clutch"));
    await expectView(el, baselines.league.clutch);
    expect(byTestId(el, "inspector-empty")).not.toBeNull();
  });

  it("leaves modified arrow shortcuts to the browser while plain arrows move chart focus", async () => {
    const { el } = await renderShots("/shots");
    const marks = hexes(el);
    const current = marks[1]!;
    await act(async () => current.focus());
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      for (const key of ["ArrowLeft", "ArrowRight"]) {
        const event = new KeyboardEvent("keydown", { key, [modifier]: true, bubbles: true, cancelable: true });
        await act(async () => { current.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(current);
      }
    }
    await key(current, "ArrowLeft");
    expect(document.activeElement).toBe(marks[0]);
  });

  it("renders the League view: hexes, KPIs, and 5-zone counts match baselines.json", async () => {
    const { el } = await renderShots("/shots");
    expect(byTestId(el, "scope-league")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "nav-shot-explorer")?.getAttribute("aria-current")).toBe("page");
    expect(el.textContent).toContain("CC BY 4.0");
    expect(byTestId(el, "nav-film-room")?.textContent).toBe("Collapse Explorer");
    const github = byTestId(el, "header-github-link");
    expect(github?.getAttribute("href")).toBe("https://github.com/Diegod96/clutch-court");
    expect(github?.getAttribute("target")).toBe("_blank");
    expect(github?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(github?.getAttribute("aria-label")).toMatch(/GitHub/);
    const footer = el.querySelector("footer");
    expect(footer?.textContent).toContain("SportsDataverse hoopR-nba-stats-data, CC BY 4.0");
    expect(byTestId(el, "footer-data-link")?.getAttribute("href")).toBe("https://github.com/sportsdataverse/sportsdataverse-data");
    expect(byTestId(el, "footer-license-link")?.getAttribute("href")).toBe("https://creativecommons.org/licenses/by/4.0/");
    expect(byTestId(el, "footer-github-link")?.getAttribute("href")).toBe("https://github.com/Diegod96/clutch-court");
    await expectView(el, baselines.league.all);
    expect(byTestId(el, "kpi-total-fga")?.textContent).toBe("715");
    expect(el.textContent).toContain("Fixture sample (includes synthetic data) · 4 games through 2026-12-02 · all periods");
    expect(byTestId(el, "team-collapse-links")).toBeNull();
    expect(byTestId(el, "inspector-empty")).not.toBeNull();
    expect(byTestId(el, "hex-color-legend")?.textContent).toContain("+0.25 ΔPPS");
    expect(byTestId(el, "hex-color-legend")?.textContent).toContain("EB k=15");
  });

  it("switches to Team (DEN), toggles splits / metric / min FGA, and pins a hex with exact evaluateHexBin numbers", async () => {
    const { el, router } = await renderShots("/shots");
    await click(byTestId(el, "scope-team"));
    await until(() => byTestId(el, "team-select") !== null, "team select");
    // No team in the URL → first team in baselines.teams.
    await expectView(el, team(baselines.teams[0]!.tricode).splits.all);

    await selectValue(el.querySelector<HTMLSelectElement>('[data-testid="team-select"]'), "DEN");
    await expectView(el, DEN.splits.all);
    expect(searchOf(router)).toMatchObject({ scope: "team", team: "DEN" });
    expect(byTestId(el, "view-title")?.textContent).toBe("DEN · 1 game");
    expect(byTestId(el, "team-game-link-0022600110")?.textContent).toContain("Collapse");

    await click(byTestId(el, "split-q4"));
    await expectView(el, DEN.splits.q4);
    await click(byTestId(el, "split-clutch"));
    await expectView(el, DEN.splits.clutch);
    expect(searchOf(router)).toMatchObject({ split: "clutch" });

    await click(byTestId(el, "split-all"));
    await expectView(el, DEN.splits.all);
    await click(byTestId(el, "metric-efg"));
    await until(() => byTestId(el, "hex-color-legend")?.textContent?.includes("+12.5 pp ΔeFG%") === true, "eFG legend");
    expect(searchOf(router)).toMatchObject({ metric: "efg" });

    await click(byTestId(el, "min-fga-2"));
    await expectView(el, DEN.splits.all, 2);
    expect(searchOf(router)).toMatchObject({ minFga: 2 });

    const bin = busiest(DEN.splits.all.bins);
    const hex = byTestId(el, `hex-bin-${bin.q}-${bin.r}`);
    expect(hex?.getAttribute("fill")).toBe(hexDeltaColor(evaluateHexBin(bin).shrunkDeltaPps));
    await click(hex);
    await until(() => byTestId(el, "inspector-fg") !== null, "inspector");
    expect(hex?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "inspector-mode")?.textContent).toBe(`Pinned · hex ${bin.q},${bin.r}`);
    expectInspector(el, bin);

    // Escape clears; Enter re-pins.
    await key(hex, "Escape");
    await until(() => byTestId(el, "inspector-empty") !== null, "cleared inspector");
    await key(hex, "Enter");
    await until(() => byTestId(el, "inspector-fg") !== null, "re-pinned inspector");
    expectInspector(el, bin);

    // Metric toggle keeps the active pin; changing split, minFga, or scope clears it.
    await click(byTestId(el, "metric-pps"));
    expect(byTestId(el, "inspector-fg")).not.toBeNull();
    await click(byTestId(el, "split-q4"));
    await until(() => byTestId(el, "inspector-empty") !== null, "split switch clears pin");
    await click(byTestId(el, "min-fga-1"));
    const q4Bin = busiest(DEN.splits.q4.bins);
    await click(byTestId(el, `hex-bin-${q4Bin.q}-${q4Bin.r}`));
    await until(() => byTestId(el, "inspector-fg") !== null, "pinned q4 hex");
    await click(byTestId(el, "scope-league"));
    await until(() => byTestId(el, "inspector-empty") !== null, "scope switch clears pin");
  });

  it("Player view: defaults to the top-FGA player, searches, selects, and switches splits", async () => {
    const { el, router } = await renderShots("/shots?scope=player");
    const top = [...baselines.players].sort((a, b) => b.splits.all.fga - a.splits.all.fga || a.personId - b.personId)[0]!;
    await until(() => byTestId(el, "view-title")?.textContent?.startsWith(top.playerName) === true, "default player");
    const topProfile = team(top.primaryTricode).players.find((p) => p.personId === top.personId)!;
    await expectView(el, topProfile.splits.all);

    await typeInto(el.querySelector<HTMLInputElement>('[data-testid="player-search"]'), "murr");
    // Two Murrays in the fixtures (DEN and NOP); the list filters by name or tricode.
    await until(() => el.querySelectorAll('[data-testid^="player-option-"]').length === 2, "filtered list");
    expect(byTestId(el, "player-option-1627749")?.textContent).toContain("NOP");
    await click(byTestId(el, "player-option-1627750"));
    await until(() => byTestId(el, "view-title")?.textContent === "Murray · DEN", "Murray");
    expect(searchOf(router)).toMatchObject({ scope: "player", player: 1627750 });
    const murray = DEN.players.find((p) => p.personId === 1627750)!;
    await expectView(el, murray.splits.all);
    expect(document.activeElement).toBe(byTestId(el, "view-title"));
    await click(Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.includes("Change player"))!);
    expect(document.activeElement).toBe(byTestId(el, "player-search"));
    expect((document.activeElement as HTMLInputElement).value).toBe("murr");
    await click(byTestId(el, "split-q4"));
    await expectView(el, murray.splits.q4);
    expect(byTestId(el, "traded-badge")).toBeNull();
  });

  it("clears an incompatible player across Team mode and reconciles a conflicting URL", async () => {
    const { el, router } = await renderShots("/shots?scope=player&team=DEN&player=1627750&minFga=3");
    await click(byTestId(el, "scope-team"));
    await selectValue(el.querySelector("select"), "HOU");
    await click(byTestId(el, "scope-player"));
    expect(searchOf(router).player).toBeUndefined();
    const top = [...HOU.players].sort((a, b) => b.splits.all.totalFga - a.splits.all.totalFga || a.personId - b.personId)[0]!;
    await expectView(el, top.splits.all, 3);
    expect(byTestId(el, "min-fga-3")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, `player-option-${top.personId}`)?.getAttribute("aria-selected")).toBe("true");
    await act(async () => { await router.navigate({ to: "/shots", search: { scope: "player", team: "HOU", player: 1627750 } }); });
    await until(() => searchOf(router).player === undefined, "conflicting player removed");
    await expectView(el, top.splits.all);
  });

  it("keeps pinned details while previewing a different hex and clears preview first", async () => {
    const { el } = await renderShots("/shots");
    const [a, b] = hexes(el);
    await click(a!);
    const pinned = byTestId(el, "inspector-mode")?.textContent;
    await act(async () => b!.focus());
    expect(byTestId(el, "inspector-mode")?.textContent).toBe(pinned);
    expect(byTestId(el, "hex-preview")?.textContent).toContain("FGA");
    await key(b!, "Escape");
    expect(a!.getAttribute("aria-pressed")).toBe("true");
    await key(b!, "Escape");
    expect(a!.getAttribute("aria-pressed")).toBe("false");
    const rows = el.querySelectorAll("details button[data-hex]");
    expect(rows).toHaveLength(hexes(el).length);
    await click(rows[1]!);
    expect(b!.getAttribute("aria-pressed")).toBe("true");
  });

  it("withholds a partial traded profile if one team omits the player", async () => {
    const players = baselines.players.map((p) => p.personId === 1627750 ? { ...p, teamTricodes: ["DEN", "HOU"] } : p);
    const { el } = await renderShots("/shots?scope=player&player=1627750", {
      [baselinesPath]: { status: 200, body: { ...baselines, players } },
    });
    await until(() => byTestId(el, "team-profile-empty") !== null, "missing player split");
    expect(byTestId(el, "shot-summary-kpis")).toBeNull();
  });

  it("merges a traded player's team files with mergeZoneSplits (DEN + HOU)", async () => {
    const murrayEntry = baselines.players.find((p) => p.personId === 1627750)!;
    const tradedBaselines = {
      ...baselines,
      players: baselines.players.map((p) => (p.personId === 1627750 ? { ...murrayEntry, teamTricodes: ["DEN", "HOU"] } : p)),
    };
    const houDonor = HOU.players.find((p) => p.personId === 1627832)!;
    const houWithMurray = { ...HOU, players: [...HOU.players, { ...houDonor, personId: 1627750, playerName: "Murray" }] };
    const { el } = await renderShots("/shots?scope=player&player=1627750", {
      [baselinesPath]: { status: 200, body: tradedBaselines },
      [teamPath("HOU")]: { status: 200, body: houWithMurray },
    });

    await until(() => byTestId(el, "traded-badge") !== null, "traded badge");
    expect(byTestId(el, "traded-badge")?.textContent).toBe("Traded · DEN + HOU · All teams combined");
    const denPart = DEN.players.find((p) => p.personId === 1627750)!.splits.all;
    const merged = mergeZoneSplits([denPart, houDonor.splits.all]);
    expect(merged.totalFga).toBe(denPart.totalFga + houDonor.splits.all.totalFga);
    await expectView(el, merged);

    // A hex both teams shot from shows the summed FGA.
    expect(byTestId(el, "hex-bin-0-10")?.getAttribute("data-fga")).toBe("3");
    await click(byTestId(el, "scope-team"));
    await selectValue(el.querySelector("select"), "HOU");
    await click(byTestId(el, "scope-player"));
    await expectView(el, merged);
    // Cross-links cover games of both teams.
    expect(byTestId(el, "team-game-link-0022600110")).not.toBeNull();
    expect(byTestId(el, "team-game-link-0022600181")).not.toBeNull();
  });

  it("shows inline alerts for an unknown team or player, and Reset returns to the League view", async () => {
    const t = await renderShots("/shots?scope=team&team=BOS");
    expect(byTestId(t.el, "unknown-team-alert")?.getAttribute("role")).toBe("alert");
    expect(byTestId(t.el, "unknown-team-alert")?.textContent).toContain("BOS");
    await click(byTestId(t.el, "reset-to-league"));
    await expectView(t.el, baselines.league.all);
    expect(searchOf(t.router)).toMatchObject({ scope: "league" });
    expect(searchOf(t.router).team).toBeUndefined();
    await act(async () => mounted?.root.unmount());
    mounted?.container.remove();
    mounted = null;

    const p = await renderShots("/shots?scope=player&player=999");
    expect(byTestId(p.el, "unknown-player-alert")?.textContent).toContain("999");
    expect(hexes(p.el)).toHaveLength(0);
  });

  it("degrades a malformed URL to the League defaults", async () => {
    const { el, router } = await renderShots("/shots?scope=bogus&team=den&player=1e2&minFga=-5&split=ot&metric=fg");
    await expectView(el, baselines.league.all);
    expect(byTestId(el, "scope-league")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "split-all")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "metric-pps")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "min-fga-1")?.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(searchOf(router)).toMatchObject({ scope: "league", split: "all", metric: "pps" });
  });

  it("renders an unavailable card on a legacy Slice 1 revision (no baselines.json)", async () => {
    const { el } = await renderShots("/shots", { [baselinesPath]: { status: 404, body: "Not Found" } });
    expect(byTestId(el, "baselines-unavailable")?.textContent).toContain(REVISION);
    expect(byTestId(el, "baselines-unavailable")?.querySelector('a[href="/"]')).not.toBeNull();
  });

  it("renders em-dashes with zero NaN/Infinity on a 0-FGA empty split", async () => {
    const zeroClutchPlayer = baselines.players.find((p) => p.splits.clutch.fga === 0)!;
    const { el } = await renderShots(`/shots?scope=player&player=${zeroClutchPlayer.personId}&split=clutch`);
    await until(() => byTestId(el, "kpi-total-fga")?.textContent === "0", "zero clutch player");
    const text = el.textContent ?? "";
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Infinity");
    expect(byTestId(el, "kpi-fg-pct")?.textContent).toBe("—");
    expect(byTestId(el, "kpi-pps")?.textContent).toBe("—");
    expect(byTestId(el, "kpi-delta-pps")?.textContent).toBe("—");
    expect(hexes(el)).toHaveLength(0);
  });
});

// ---------- Hex color scale ----------

describe("hexDeltaColor", () => {
  it("is warm above league, cool below, and neutral zinc at zero (clamped beyond ±0.25)", () => {
    const hot = rgb(hexDeltaColor(0.25));
    const cold = rgb(hexDeltaColor(-0.25));
    expect(hot.r).toBeGreaterThan(hot.b);
    expect(cold.b).toBeGreaterThan(cold.r);
    expect(hexDeltaColor(0)).toBe("rgb(82, 82, 91)");
    expect(hexDeltaColor(0.25)).toBe("rgb(249, 115, 22)");
    expect(hexDeltaColor(-0.25)).toBe("rgb(56, 189, 248)");
    expect(hexDeltaColor(5)).toBe(hexDeltaColor(0.25));
    expect(hexDeltaColor(-5)).toBe(hexDeltaColor(-0.25));
    expect(hexDeltaColor(Number.NaN)).toBe(hexDeltaColor(0));
  });
});

// ---------- Film Room HalfCourtSvg: baselines priors + RdBu polarity ----------

describe("HalfCourtSvg league priors and color polarity", () => {
  const bundle: GameBundle = GameBundleSchema.parse(readJson(resolve(REV_DIR, "games", "0022600110.json")));
  const [s, e] = defaultWindowForGame(bundle.plays, bundle.collapseWindow);
  const windowActions = new Set(sliceWindowPlays(bundle.plays, s, e).map((p) => p.actionNumber));
  // NOP collapse window: Paint 2/10, Mid 1/3.
  const shots: BakedShot[] = bundle.shots.filter(
    (shot) => shot.teamId === bundle.collapseWindow.loserTeamId && windowActions.has(shot.actionNumber),
  );

  const zonePath = (el: HTMLElement, zone: string) => el.querySelector(`path[data-zone="${zone}"]`);
  const props = {
    shots,
    focusTeamTricode: "NOP",
    windowLabel: "Collapse window",
    activePlayActionNumber: null,
    citedActionNumbers: [],
    onSelectPlay: () => {},
  };

  it("shades above-league zones red and below-league zones blue using the supplied leagueZoneFg", async () => {
    const leagueZoneFg = { rim: 0.6, non_rim_paint: 0.05, midrange: 0.9, corner_3: 0.3, above_break_3: 0.3 };
    const el = await mount(<HalfCourtSvg {...props} leagueZoneFg={leagueZoneFg} />);

    const paint = zonePath(el, "non_rim_paint");
    expect(paint?.querySelector("title")?.textContent).toContain("2/10 · +15.0 pp vs all plays");
    const warm = rgb(paint?.getAttribute("fill") ?? null);
    expect(warm.r).toBeGreaterThan(warm.b);

    const mid = zonePath(el, "midrange");
    expect(mid?.querySelector("title")?.textContent).toContain("1/3 · -56.7 pp vs all plays");
    const cool = rgb(mid?.getAttribute("fill") ?? null);
    expect(cool.b).toBeGreaterThan(cool.r);
  });

  it("keeps raw totals without comparison colors when no priors are passed", async () => {
    const el = await mount(<HalfCourtSvg {...props} />);
    const paint = zonePath(el, "non_rim_paint");
    expect(paint?.querySelector("title")?.textContent).toBe("Paint (non-rim): 2/10");
    expect(paint?.getAttribute("fill")).toBe("transparent");
    expect(el.textContent).toContain("Zone comparison unavailable");
  });

  it("zoneDeltaColor maps positive deltas to the red end of RdBu", () => {
    const hot = rgb(zoneDeltaColor(0.2));
    const cold = rgb(zoneDeltaColor(-0.2));
    expect(hot.r).toBeGreaterThan(hot.b);
    expect(cold.b).toBeGreaterThan(cold.r);
  });
});
