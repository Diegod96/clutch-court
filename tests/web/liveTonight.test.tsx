/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildProvisionalGameAnalysis,
  extractRecentScheduleGames,
  normalizeScoreboard,
  type ProvisionalLiveGame,
} from "../../src/shared/live.js";
import { GameIndexSchema, ManifestSchema } from "../../src/shared/schemas.js";
import { fetchLiveScoreboard, fetchProvisionalGame, LiveApiError } from "../../src/web/data/liveClient.js";
import { RevisionClient } from "../../src/web/data/revisionClient.js";
import { formatPct } from "../../src/web/data/templates.js";
import { type AppRouter, createAppRouter, parseLiveSearch } from "../../src/web/router.js";

const ROOT = resolve(import.meta.dirname, "../..");
const PUBLIC = resolve(ROOT, "public");
const readJson = (path: string): unknown => JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));

const FETCHED_AT = "2026-12-09T00:00:00.000Z";
const DEN_NOP = "0022600110";
const PBP = readJson(`fixtures/live/pbp-${DEN_NOP}.json`);
const BOX = readJson(`fixtures/live/boxscore-${DEN_NOP}.json`);
const SCOREBOARD = normalizeScoreboard(readJson("fixtures/live/scoreboard.json"), FETCHED_AT);
const RECENT = extractRecentScheduleGames(readJson("fixtures/live/recent-schedule.json"), 2, FETCHED_AT);
const EXPECTED: ProvisionalLiveGame = buildProvisionalGameAnalysis(PBP, BOX);
const MANIFEST = ManifestSchema.parse(readJson("public/manifest.json"));
const INDEX = GameIndexSchema.parse(readJson(`public/revisions/${MANIFEST.revision}/index.json`));

// ---------- fetch mocks ----------

type Reply = { status: number; body: unknown };
type Routes = Record<string, Reply | (() => Reply)>;

const defaultRoutes = (): Routes => ({
  "/api/live/scoreboard": { status: 200, body: SCOREBOARD },
  "/api/live/recent": { status: 200, body: RECENT },
  [`/api/live/game/${DEN_NOP}`]: { status: 200, body: { playbyplay: PBP, boxscore: BOX, fetchedAt: FETCHED_AT } },
});

const response = ({ status, body }: Reply) =>
  ({
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
  }) as unknown as Response;

/** `/api/live/*` from `routes` (unknown games answer `404 game_not_started`); everything else from `public/`. */
function stubFetch(routes: Routes) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (route) return response(typeof route === "function" ? route() : route);
    if (url.startsWith("/api/live/game/")) return response({ status: 404, body: { error: "game_not_started" } });
    if (url.startsWith("/api/")) return response({ status: 404, body: { error: "not_found" } });
    const file = resolve(PUBLIC, `.${url}`);
    const ok = file.startsWith(PUBLIC) && existsSync(file);
    return response(ok ? { status: 200, body: JSON.parse(readFileSync(file, "utf8")) } : { status: 404, body: "Not Found" });
  });
  vi.stubGlobal("fetch", fn);
  return { fn: fn as unknown as typeof fetch, calls };
}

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
  vi.unstubAllGlobals();
});

const byTestId = (el: ParentNode, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function click(target: Element | null) {
  if (!target) throw new Error("click target missing");
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function renderLive(path: string, routes: Routes = defaultRoutes()) {
  const { fn, calls } = stubFetch(routes);
  const client = new RevisionClient({ fetchFn: fn, backoffMs: [], onSchemaMismatch: () => {} });
  const router: AppRouter = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }));
  const el = await mount(<RouterProvider router={router} />);
  await until(() => byTestId(el, "live-tonight") !== null, `${path} to render`);
  return { el, router, calls, client };
}

const liveSearch = (router: AppRouter) =>
  (router.state.matches.find((m) => m.routeId === "/live")?.search ?? {}) as Record<string, unknown>;

// ---------- liveClient ----------

describe("liveClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("validates the scoreboard and runs the deterministic analysis for a game", async () => {
    const { calls } = stubFetch(defaultRoutes());
    expect((await fetchLiveScoreboard()).games.map((g) => g.gameId)).toEqual(SCOREBOARD.games.map((g) => g.gameId));
    const game = await fetchProvisionalGame(DEN_NOP);
    expect(game.collapse).toEqual(EXPECTED.collapse);
    expect(calls).toEqual(["/api/live/scoreboard", `/api/live/game/${DEN_NOP}`]);
    expect(calls.some((u) => u.includes("stats.nba.com"))).toBe(false);
  });

  it("distinguishes game_not_started (404) from upstream_unavailable (502 / network / malformed)", async () => {
    stubFetch({
      "/api/live/game/0022600120": { status: 404, body: { error: "game_not_started" } },
      "/api/live/game/0022600121": { status: 502, body: { error: "upstream_unavailable" } },
      "/api/live/scoreboard": { status: 200, body: { games: "nope" } },
    });
    await expect(fetchProvisionalGame("0022600120")).rejects.toMatchObject({ kind: "game_not_started" });
    await expect(fetchProvisionalGame("0022600121")).rejects.toMatchObject({ kind: "upstream_unavailable", status: 502 });
    await expect(fetchLiveScoreboard()).rejects.toBeInstanceOf(LiveApiError);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(fetchLiveScoreboard()).rejects.toMatchObject({ kind: "upstream_unavailable", status: null });
  });

  it("parses /live search params, dropping malformed values", () => {
    expect(parseLiveSearch({ game: DEN_NOP, team: "away", split: "clutch", slate: "recent" })).toEqual({
      game: DEN_NOP,
      team: "away",
      split: "clutch",
      slate: "recent",
    });
    expect(parseLiveSearch({ game: "123", team: "both", split: "q3", slate: "tomorrow" })).toEqual({});
  });
});

// ---------- LiveTonightPage ----------

describe("LiveTonightPage (committed fixtures)", () => {
  it("renders today's Live / Final / Scheduled games, auto-selects the live game, and loads 0022600110 on click", async () => {
    const { el, router } = await renderLive("/live");
    await until(() => byTestId(el, "live-scoreboard") !== null, "scoreboard");
    expect(byTestId(el, "nav-live-tonight")?.getAttribute("aria-current")).toBe("page");
    expect(byTestId(el, "live-provisional-badge")?.textContent).toBe("Provisional · NBA Live CDN");
    for (const g of SCOREBOARD.games) expect(byTestId(el, `live-game-card-${g.gameId}`), g.gameId).not.toBeNull();
    expect(byTestId(el, "live-game-card-0022600111")?.textContent).toContain("LIVE");
    expect(byTestId(el, `live-game-card-${DEN_NOP}`)?.textContent).toContain("FINAL");
    expect(byTestId(el, "live-game-card-0022600120")?.textContent).toContain("UPCOMING");
    expect(byTestId(el, "live-game-card-0022600111")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "live-offday-banner")).toBeNull();
    expect(el.querySelector("footer")?.textContent).toContain("SportsDataverse hoopR-nba-stats-data, CC BY 4.0");
    expect(el.querySelector("footer")?.textContent).toContain("NBA Live CDN");

    await click(byTestId(el, `live-game-card-${DEN_NOP}`));
    await until(() => byTestId(el, "live-inspector") !== null, "inspector");
    expect(liveSearch(router).game).toBe(DEN_NOP);

    const banner = byTestId(el, "live-collapse-banner");
    expect(banner?.getAttribute("data-status")).toBe("provisional_collapse");
    expect(banner?.textContent).toContain(`NOP led by ${EXPECTED.collapse.peakLead} in Q4 (${EXPECTED.collapse.peakLeadClock})`);
    expect(banner?.textContent).toContain(`${EXPECTED.collapse.swingMargin}-point swing`);
    expect(byTestId(el, "live-margin-chart")).not.toBeNull();
    expect(byTestId(el, "live-peak-marker")).not.toBeNull();
    // Defaults to the collapse team (NOP, away) with no ?team=.
    expect(byTestId(el, "live-team-away")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId(el, "live-kpi-fg")?.textContent).toBe(formatPct(EXPECTED.awayTeam.splits.all.fgPct));
    // Closing 5 pills on a Final game.
    const closing = el.querySelectorAll('[data-testid^="live-oncourt-"]');
    expect(closing).toHaveLength(EXPECTED.awayTeam.onCourt.length);
    expect(closing[0]?.textContent).toBe("Closing 5");
  });

  it("switches team and split and updates KPIs and shots from the deterministic splits", async () => {
    const { el, router } = await renderLive(`/live?game=${DEN_NOP}`);
    await until(() => byTestId(el, "live-inspector") !== null, "inspector");

    for (const split of ["q4", "clutch"] as const) {
      await click(byTestId(el, `live-split-${split}`));
      await until(() => liveSearch(router).split === split, `split ${split}`);
      const s = EXPECTED.awayTeam.splits[split];
      expect(byTestId(el, "live-kpi-fg")?.textContent).toBe(formatPct(s.fgPct));
      expect(byTestId(el, "live-kpi-efg")?.textContent).toBe(formatPct(s.efgPct));
      expect(byTestId(el, "live-kpi-3pt")?.textContent).toBe(`${s.fg3m}/${s.fg3a}`);
      expect(byTestId(el, "live-kpi-tov")?.textContent).toBe(String(s.turnovers));
    }

    await click(byTestId(el, "live-team-home"));
    await until(() => liveSearch(router).team === "home", "team home");
    const den = EXPECTED.homeTeam.splits.clutch;
    expect(byTestId(el, "live-kpi-fg")?.textContent).toBe(formatPct(den.fgPct));
    expect(byTestId(el, "live-kpi-ast")?.textContent).toBe(formatPct(den.assistedRate));
    const denClutchShots = EXPECTED.shots.filter((s) => s.teamTricode === "DEN" && s.isClutch);
    const drawn = el.querySelectorAll('[data-testid="live-shot-chart"] [data-testid^="live-shot-"]');
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.length).toBeLessThanOrEqual(denClutchShots.length);
    expect(byTestId(el, "live-shot-chart")?.textContent).toContain(`${denClutchShots.length} FGA`);
  });

  it("links only final games in the current published index and follows revision changes", async () => {
    const revision = "live-room-next";
    const unpublished = RECENT.games[0]!;
    const live = SCOREBOARD.games.find((game) => game.gameStatus === 2)!;
    const entry = INDEX.games.find((game) => game.gameId === DEN_NOP)!;
    let activeManifest = MANIFEST;
    const { el, client } = await renderLive("/live", {
      ...defaultRoutes(),
      "/api/live/scoreboard": { status: 200, body: { ...SCOREBOARD, games: [...SCOREBOARD.games, unpublished] } },
      "/manifest.json": () => ({ status: 200, body: activeManifest }),
      [`/revisions/${MANIFEST.revision}/index.json`]: {
        status: 200,
        body: { ...INDEX, games: [...INDEX.games, { ...entry, gameId: live.gameId }] },
      },
      [`/revisions/${revision}/index.json`]: {
        status: 200,
        body: { ...INDEX, revision, games: [{ ...entry, gameId: unpublished.gameId }] },
      },
    });
    const link = (id: string) => byTestId(el, `live-film-room-link-${id}`);
    const status = (id: string) => byTestId(el, `live-film-room-status-${id}`)?.textContent;
    await until(() => link(DEN_NOP) !== null, "published Film Room link");
    expect(link(DEN_NOP)?.getAttribute("href")).toBe(`/game/${DEN_NOP}`);
    expect(link(unpublished.gameId)).toBeNull();
    expect(status(unpublished.gameId)).toBe("Film Room pending publication");
    expect(link(live.gameId)).toBeNull();
    expect(status(live.gameId)).toBeUndefined();
    expect(status("0022600120")).toBeUndefined();

    activeManifest = { ...MANIFEST, revision, previousRevision: MANIFEST.revision };
    await act(async () => {
      await client.loadIndex({ force: true });
    });
    expect(link(unpublished.gameId)?.getAttribute("href")).toBe(`/game/${unpublished.gameId}`);
    expect(link(DEN_NOP)).toBeNull();
    expect(status(DEN_NOP)).toBe("Film Room pending publication");
  });

  it("keeps provisional analysis usable when index refresh fails and rechecks on retry", async () => {
    let indexUnavailable = false;
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...defaultRoutes(),
      [`/revisions/${MANIFEST.revision}/index.json`]: () =>
        indexUnavailable ? { status: 503, body: { error: "unavailable" } } : { status: 200, body: INDEX },
    });
    const linkId = `live-film-room-link-${DEN_NOP}`;
    const statusId = `live-film-room-status-${DEN_NOP}`;
    await until(() => byTestId(el, linkId) !== null && byTestId(el, "live-inspector") !== null, "final game loaded");
    const before = calls.length;

    indexUnavailable = true;
    await click(byTestId(el, "live-refresh"));
    await until(() => byTestId(el, statusId)?.textContent === "Film Room status unavailable", "unavailable index");
    expect(byTestId(el, linkId)).toBeNull();
    expect(byTestId(el, "live-inspector")).not.toBeNull();
    expect(byTestId(el, "live-error")).toBeNull();
    expect(calls.slice(before)).toEqual(expect.arrayContaining(["/manifest.json", "/api/live/scoreboard", `/api/live/game/${DEN_NOP}`]));

    indexUnavailable = false;
    await click(byTestId(el, "live-refresh"));
    await until(() => byTestId(el, linkId) !== null, "Film Room link after retry");
    expect(byTestId(el, statusId)).toBeNull();
  });

  it("links a published final opened by a deep link when its game is outside the current slate", async () => {
    const { el } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...defaultRoutes(),
      "/api/live/scoreboard": {
        status: 200,
        body: { ...SCOREBOARD, games: SCOREBOARD.games.filter((game) => game.gameId !== DEN_NOP) },
      },
    });
    const linkId = `live-film-room-link-${DEN_NOP}`;
    await until(() => byTestId(el, linkId) !== null, "off-slate Film Room link");
    expect(byTestId(el, `live-game-card-${DEN_NOP}`)).toBeNull();
    expect(byTestId(el, linkId)?.getAttribute("href")).toBe(`/game/${DEN_NOP}`);
  });

  it("falls back to recent games with an off-day banner when today's scoreboard is empty", async () => {
    const { el, calls } = await renderLive("/live", {
      ...defaultRoutes(),
      "/api/live/scoreboard": { status: 200, body: { ...SCOREBOARD, games: [], gameDate: "2026-12-09" } },
    });
    await until(() => byTestId(el, "live-offday-banner") !== null, "off-day banner");
    expect(byTestId(el, "live-offday-banner")?.textContent).toContain("No NBA games scheduled today");
    expect(byTestId(el, "live-offday-banner")?.textContent).toContain("showing recent final games");
    for (const g of RECENT.games) expect(byTestId(el, `live-game-card-${g.gameId}`), g.gameId).not.toBeNull();
    await until(() => byTestId(el, "live-inspector-error") !== null, "final game with unavailable play-by-play");
    expect(byTestId(el, "live-tipoff-pending")).toBeNull();
    expect(calls).toContain("/api/live/recent");
  });

  it("shows a tip-off pending card for a scheduled game and for a game_not_started 404", async () => {
    const { el, calls } = await renderLive("/live?game=0022600120");
    await until(() => byTestId(el, "live-tipoff-pending") !== null, "tip-off card");
    expect(byTestId(el, "live-tipoff-pending")?.textContent).toContain("LAL @ ATL");
    expect(calls).not.toContain("/api/live/game/0022600120");

    await click(byTestId(el, "live-game-card-0022600111"));
    await until(() => calls.includes("/api/live/game/0022600111"), "live game fetch");
    await until(() => byTestId(el, "live-tipoff-pending") !== null && byTestId(el, "live-error") === null, "404 tip-off card");
    expect(byTestId(el, "live-tipoff-pending")?.textContent).toContain("MIN @ LAC");
  });

  it("renders a graceful error card with Retry and a link home when /api/live returns 502", async () => {
    let failing = true;
    const { el } = await renderLive("/live", {
      ...defaultRoutes(),
      "/api/live/scoreboard": () =>
        failing ? { status: 502, body: { error: "upstream_unavailable", status: 503 } } : { status: 200, body: SCOREBOARD },
    });
    await until(() => byTestId(el, "live-error") !== null, "error card");
    expect(byTestId(el, "live-error")?.getAttribute("role")).toBe("alert");
    expect(byTestId(el, "live-error-home")?.getAttribute("href")).toBe("/");

    failing = false;
    await click(byTestId(el, "live-retry"));
    await until(() => byTestId(el, "live-scoreboard") !== null, "scoreboard after retry");
    expect(byTestId(el, "live-error")).toBeNull();
  });

  it("switches from Today's Slate to Recent Games without firing a spurious today-game fetch", async () => {
    const { el, calls } = await renderLive("/live?game=0022600110");
    await until(() => byTestId(el, "live-inspector") !== null, "initial inspector");
    const callsBefore = calls.length;
    await click(byTestId(el, "slate-recent"));
    await until(() => byTestId(el, `live-game-card-${RECENT.games[0]!.gameId}`) !== null, "recent slate loaded");
    const newCalls = calls.slice(callsBefore);
    expect(newCalls).toContain("/api/live/recent");
    expect(newCalls).not.toContain("/api/live/game/0022600111");
  });

  it("polls live games every 30s, pauses when hidden, refreshes on visibility return, and cleans up on unmount", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
    try {
      const { el, calls } = await renderLive("/live");
      await until(() => byTestId(el, "live-scoreboard") !== null, "scoreboard");
      const afterBoot = calls.filter((u) => u === "/api/live/scoreboard").length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await until(() => calls.filter((u) => u === "/api/live/scoreboard").length > afterBoot, "30s poll");
      const afterPoll = calls.filter((u) => u === "/api/live/scoreboard").length;

      // Hidden tab skips polling; returning visible triggers an immediate catch-up refresh.
      vis = "hidden";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(calls.filter((u) => u === "/api/live/scoreboard").length).toBe(afterPoll);

      vis = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await until(() => calls.filter((u) => u === "/api/live/scoreboard").length > afterPoll, "visibility catch-up");
      const afterVis = calls.filter((u) => u === "/api/live/scoreboard").length;

      // Disabling auto-refresh stops further polling.
      await click(byTestId(el, "live-auto-refresh"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(calls.filter((u) => u === "/api/live/scoreboard").length).toBe(afterVis);

      // Re-enable, unmount, and verify timer/listener cleanup.
      await click(byTestId(el, "live-auto-refresh"));
      const beforeUnmount = calls.filter((u) => u === "/api/live/scoreboard").length;
      if (mounted) {
        const { root, container } = mounted;
        await act(async () => {
          root.unmount();
        });
        container.remove();
        mounted = null;
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(calls.filter((u) => u === "/api/live/scoreboard").length).toBe(beforeUnmount);
    } finally {
      if (origVis) Object.defineProperty(document, "visibilityState", origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });
});
