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
import { GameIndexSchema, ManifestSchema, SeasonBaselinesSchema } from "../../src/shared/schemas.js";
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
const BASELINES_PATH = `/revisions/${MANIFEST.revision}/baselines.json`;
const BASELINES = SeasonBaselinesSchema.parse(readJson(`public${BASELINES_PATH}`));
const NEXT_REVISION = "live-room-next";
const NEXT_MANIFEST = { ...MANIFEST, revision: NEXT_REVISION, previousRevision: MANIFEST.revision };
const NEXT_BASELINES_PATH = `/revisions/${NEXT_REVISION}/baselines.json`;
const NEXT_BASELINES = { ...BASELINES, revision: NEXT_REVISION, leagueZonePriors: { ...BASELINES.leagueZonePriors, rim: 0.5 } };
const INDEX_PATH = `/revisions/${MANIFEST.revision}/index.json`;
const NEXT_INDEX_PATH = `/revisions/${NEXT_REVISION}/index.json`;
const FINAL_GAME = SCOREBOARD.games.find((game) => game.gameId === DEN_NOP)!;
const GAME_PATH = `/api/live/game/${DEN_NOP}`;
const NEXT_BUNDLE_PATH = `/revisions/${NEXT_REVISION}/games/${DEN_NOP}.json`;
const BUNDLE = readJson(`public/revisions/${MANIFEST.revision}/games/${DEN_NOP}.json`);

// ---------- fetch mocks ----------

type Reply = { status: number; body: unknown };
type Routes = Record<string, Reply | (() => Reply | Promise<Reply>)>;

const defaultRoutes = (): Routes => ({
  "/api/live/scoreboard": { status: 200, body: SCOREBOARD },
  "/api/live/recent": { status: 200, body: RECENT },
  [GAME_PATH]: { status: 200, body: { playbyplay: PBP, boxscore: BOX, fetchedAt: FETCHED_AT } },
});

const revisionRoutes = (isNext: () => boolean): Routes => ({
  ...defaultRoutes(),
  "/manifest.json": () => ({ status: 200, body: isNext() ? NEXT_MANIFEST : MANIFEST }),
  [NEXT_INDEX_PATH]: { status: 200, body: { ...INDEX, revision: NEXT_REVISION } },
  [NEXT_BASELINES_PATH]: { status: 200, body: NEXT_BASELINES },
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
    if (route) return response(typeof route === "function" ? await route() : route);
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

const filmRoomLink = (el: ParentNode) => byTestId(el, `live-film-room-link-${DEN_NOP}`);
const publicationStatus = (el: ParentNode) => byTestId(el, `live-film-room-status-${DEN_NOP}`)?.textContent;
const rimDelta = (el: ParentNode) => byTestId(el, "live-zone-rim")?.closest("tr")?.lastElementChild?.textContent;
const badgeRevision = (el: ParentNode) => byTestId(el, "active-revision-badge")?.textContent;
const filmRoomRevision = (el: ParentNode) => byTestId(el, "game-revision-pill")?.textContent;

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

  it.each([0, 1])("shows the correct margin and empty court for %i opening events", async (count) => {
    const actions = (PBP as { game: { actions: unknown[] } }).game.actions.slice(0, count);
    const { el } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...defaultRoutes(),
      [GAME_PATH]: { status: 200, body: { playbyplay: { game: { gameId: DEN_NOP, actions } }, boxscore: BOX, fetchedAt: FETCHED_AT } },
    });
    await until(() => byTestId(el, "live-inspector") !== null, "opening events");
    expect(byTestId(el, "live-single-point") !== null).toBe(count === 1);
    expect(byTestId(el, "live-margin-chart")?.textContent?.includes("No score updates yet")).toBe(count === 0);
    expect(byTestId(el, "live-shot-chart")?.textContent).toContain("No attempts for this split");
  });

  it("navigates split choices with one Tab stop and counts qualifying OT shots", async () => {
    const { el, router } = await renderLive(`/live?game=${DEN_NOP}`);
    await until(() => byTestId(el, "live-inspector") !== null, "inspector");
    const all = byTestId(el, "live-split-all")!;
    expect(all.parentElement?.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    await act(async () => { all.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    await until(() => liveSearch(router).split === "clutch", "clutch via End");
    expect(document.activeElement).toBe(byTestId(el, "live-split-clutch"));
    expect(el.textContent).toContain("NOP · Clutch · 10 FGA · Final 5:00 of Q4 and each OT");
    const list = byTestId(el, "live-shot-chart")!.querySelectorAll("li");
    expect(list).toHaveLength(10);
    expect(Array.from(list).filter((li) => li.textContent?.includes("OT"))).toHaveLength(9);
    expect(el.textContent).toContain("Full-game box score");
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

  it("links only final games in the published index and revalidates when switching slates", async () => {
    const unpublished = RECENT.games[0]!;
    const live = SCOREBOARD.games.find((game) => game.gameStatus === 2)!;
    const entry = INDEX.games.find((game) => game.gameId === DEN_NOP)!;
    let published = false;
    const { el, calls } = await renderLive("/live", {
      ...revisionRoutes(() => published),
      "/api/live/scoreboard": { status: 200, body: { ...SCOREBOARD, games: [...SCOREBOARD.games, unpublished] } },
      "/api/live/recent": { status: 200, body: { ...RECENT, games: [FINAL_GAME, unpublished] } },
      [INDEX_PATH]: {
        status: 200,
        body: { ...INDEX, games: [...INDEX.games, { ...entry, gameId: live.gameId }] },
      },
      [NEXT_INDEX_PATH]: {
        status: 200,
        body: { ...INDEX, revision: NEXT_REVISION, games: [{ ...entry, gameId: unpublished.gameId }] },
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

    published = true;
    await click(byTestId(el, "slate-recent"));
    await until(() => link(unpublished.gameId) !== null, "publication after slate transition");
    expect(link(unpublished.gameId)?.getAttribute("href")).toBe(`/game/${unpublished.gameId}`);
    expect(link(DEN_NOP)).toBeNull();
    expect(status(DEN_NOP)).toBe("Film Room pending publication");
    expect(calls.filter((url) => url === "/manifest.json")).toHaveLength(2);
  });

  it("invalidates old priors at the revision switch and uses the new committed baselines", async () => {
    let published = false;
    const nextBaselines = Promise.withResolvers<Reply>();
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...revisionRoutes(() => published),
      [NEXT_BASELINES_PATH]: () => nextBaselines.promise,
    });
    await until(() => rimDelta(el) === "+15.5", "rim delta from the old published baselines");

    published = true;
    await click(byTestId(el, "live-refresh"));
    await until(() => calls.includes(NEXT_BASELINES_PATH) && filmRoomLink(el) !== null, "new revision committed");
    expect(rimDelta(el)).toBe("—");

    await act(async () => nextBaselines.resolve({ status: 200, body: NEXT_BASELINES }));
    await until(() => rimDelta(el) === "+32.4", "rim delta from the new published baselines");
    expect(calls.filter((url) => url === "/manifest.json")).toHaveLength(2);
  });

  it("discards a late response for the previous revision's baselines", async () => {
    let published = false;
    const oldBaselines = Promise.withResolvers<Reply>();
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...revisionRoutes(() => published),
      [BASELINES_PATH]: () => oldBaselines.promise,
    });
    await until(() => calls.includes(BASELINES_PATH) && filmRoomLink(el) !== null, "old baselines request in flight");

    published = true;
    await click(byTestId(el, "live-refresh"));
    await until(() => rimDelta(el) === "+32.4", "new baselines");
    await act(async () => oldBaselines.resolve({ status: 200, body: BASELINES }));
    expect(rimDelta(el)).toBe("+32.4");
  });

  it("retries failed baselines on manual Refresh without changing the revision", async () => {
    let unavailable = true;
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...revisionRoutes(() => true),
      [NEXT_BASELINES_PATH]: () => unavailable ? { status: 503, body: {} } : { status: 200, body: NEXT_BASELINES },
    });
    await until(() => calls.includes(NEXT_BASELINES_PATH) && rimDelta(el) === "—", "no substitute for unavailable baselines");

    unavailable = false;
    await click(byTestId(el, "live-refresh"));
    await until(() => rimDelta(el) === "+32.4", "restored priors on the same revision");
    expect(badgeRevision(el)).toBe(`rev ${NEXT_REVISION}`);
    expect(calls.filter((url) => url === NEXT_BASELINES_PATH)).toHaveLength(2);
    expect(calls.filter((url) => url === "/manifest.json")).toHaveLength(2);
  });

  it("reloads the open Film Room when a pending publication poll commits after navigation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let published = false;
      const nextIndex = Promise.withResolvers<Reply>();
      const nextBaselines = Promise.withResolvers<Reply>();
      const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
        ...revisionRoutes(() => published),
        "/api/live/scoreboard": { status: 200, body: { ...SCOREBOARD, games: [FINAL_GAME, RECENT.games[0]] } },
        [NEXT_INDEX_PATH]: () => nextIndex.promise,
        [NEXT_BUNDLE_PATH]: { status: 200, body: BUNDLE },
        [NEXT_BASELINES_PATH]: () => nextBaselines.promise,
      });
      await until(() => filmRoomLink(el) !== null && rimDelta(el) === "+15.5", "initial Live Tonight revision");
      published = true;
      await act(async () => vi.advanceTimersByTimeAsync(120_000));
      expect(calls).toContain(NEXT_INDEX_PATH);

      await click(filmRoomLink(el));
      await until(() => filmRoomRevision(el) === `rev ${MANIFEST.revision}`, "Film Room on the previous revision");
      await act(async () => nextIndex.resolve({ status: 200, body: { ...INDEX, revision: NEXT_REVISION } }));
      await until(() => calls.includes(NEXT_BASELINES_PATH) && badgeRevision(el) === `rev ${NEXT_REVISION}`, "new revision loading");
      expect(byTestId(el, "film-room-loading")).not.toBeNull();
      expect(filmRoomRevision(el)).toBeUndefined();

      await act(async () => nextBaselines.resolve({ status: 200, body: NEXT_BASELINES }));
      await until(() => filmRoomRevision(el) === badgeRevision(el), "Film Room aligned with the new revision");
      expect(filmRoomRevision(el)).toBe(`rev ${NEXT_REVISION}`);
      expect(calls.filter((url) => url === NEXT_BUNDLE_PATH)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["game error", "baselines"] as const)("discards late Film Room %s after rollback", async (delayed) => {
    let published = false;
    const late = Promise.withResolvers<Reply>();
    const { el, calls, client } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...revisionRoutes(() => published),
      [NEXT_BUNDLE_PATH]: () => delayed === "game error" ? late.promise : { status: 200, body: BUNDLE },
      [NEXT_BASELINES_PATH]: () => delayed === "baselines" ? late.promise : { status: 200, body: NEXT_BASELINES },
    });
    await until(() => filmRoomLink(el) !== null, "published Film Room link");
    await click(filmRoomLink(el));
    await until(() => filmRoomRevision(el) === `rev ${MANIFEST.revision}`, "initial Film Room");

    published = true;
    await act(async () => { await client.loadIndex({ force: true }); });
    await until(() => calls.includes(delayed === "game error" ? NEXT_BUNDLE_PATH : NEXT_BASELINES_PATH), "new Film Room request in flight");
    expect(filmRoomRevision(el)).toBeUndefined();

    published = false;
    await act(async () => { await client.loadIndex({ force: true }); });
    await until(() => filmRoomRevision(el) === `rev ${MANIFEST.revision}`, "Film Room after rollback");
    await act(async () => late.resolve(delayed === "game error" ? { status: 503, body: {} } : { status: 200, body: NEXT_BASELINES }));
    expect(filmRoomRevision(el)).toBe(`rev ${MANIFEST.revision}`);
    expect(filmRoomRevision(el)).toBe(badgeRevision(el));
    expect(byTestId(el, "game-load-error")).toBeNull();
  });

  it("ignores a delayed Shot Explorer skew recovery after Live refreshes the same revision", async () => {
    let published = true;
    let baselinesMissing = true;
    const oldIndex = Promise.withResolvers<Reply>();
    const { fn, calls } = stubFetch({
      ...revisionRoutes(() => published),
      [NEXT_BASELINES_PATH]: () => {
        if (!baselinesMissing) return { status: 200, body: NEXT_BASELINES };
        published = false;
        return { status: 404, body: {} };
      },
      [INDEX_PATH]: () => oldIndex.promise,
    });
    const client = new RevisionClient({ fetchFn: fn, backoffMs: [], onSchemaMismatch: () => {} });
    const router = createAppRouter(client, createMemoryHistory({ initialEntries: ["/shots"] }));
    const el = await mount(<RouterProvider router={router} />);
    await until(() => calls.includes(INDEX_PATH), "Shot Explorer awaiting the old revision's replacement index");

    published = true;
    baselinesMissing = false;
    await click(byTestId(el, "nav-live-tonight"));
    await until(() => filmRoomLink(el) !== null, "Live Tonight on the published revision");
    await click(byTestId(el, `live-game-card-${DEN_NOP}`));
    await until(() => rimDelta(el) === "+32.4", "Live Tonight using the published priors");
    await click(byTestId(el, "live-refresh"));
    await until(() => calls.filter((url) => url === NEXT_INDEX_PATH).length === 3 && filmRoomLink(el) !== null, "same-revision refresh confirmed");

    await act(async () => oldIndex.resolve({ status: 200, body: INDEX }));
    expect(badgeRevision(el)).toBe(`rev ${NEXT_REVISION}`);
    expect(rimDelta(el)).toBe("+32.4");
  });

  it.each([200, 503])("coalesces manual refreshes behind an older index response (HTTP %i)", async (status) => {
    let published = false;
    const oldIndex = Promise.withResolvers<Reply>();
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...revisionRoutes(() => published),
      [INDEX_PATH]: () => oldIndex.promise,
    });
    await until(() => calls.includes(INDEX_PATH) && publicationStatus(el) === "Checking Film Room…", "older index in flight");

    published = true;
    await click(byTestId(el, "live-refresh"));
    await click(byTestId(el, "live-refresh"));
    expect(calls.filter((url) => url === "/manifest.json")).toHaveLength(1);

    await act(async () => oldIndex.resolve({ status, body: { ...INDEX, games: [] } }));
    await until(() => filmRoomLink(el) !== null, "link from the subsequent manifest read");
    expect(filmRoomLink(el)?.getAttribute("href")).toBe(`/game/${DEN_NOP}`);
    expect(calls.filter((url) => url === "/manifest.json")).toHaveLength(2);
    expect(calls.filter((url) => url === NEXT_INDEX_PATH)).toHaveLength(1);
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

  it.each([
    [404, "game_not_started"],
    [502, "upstream_unavailable"],
  ])("offers Film Room and retry if the off-slate provisional feed returns %i", async (status, error) => {
    let recovered = false;
    const { el, calls } = await renderLive(`/live?game=${DEN_NOP}`, {
      ...defaultRoutes(),
      "/api/live/scoreboard": {
        status: 200,
        body: { ...SCOREBOARD, games: SCOREBOARD.games.filter((game) => game.gameId !== DEN_NOP) },
      },
      [GAME_PATH]: () => recovered ? { status: 200, body: { playbyplay: PBP, boxscore: BOX, fetchedAt: FETCHED_AT } }
        : { status, body: { error } },
    });
    await until(() => filmRoomLink(el) !== null, "Film Room link in the provisional feed error");
    const alert = byTestId(el, "live-inspector-error");
    expect(alert?.contains(filmRoomLink(el))).toBe(true);
    expect(filmRoomLink(el)?.getAttribute("href")).toBe(`/game/${DEN_NOP}`);
    expect(byTestId(el, "live-tipoff-pending")).toBeNull();

    recovered = true;
    await click(alert?.querySelector("button") ?? null);
    await until(() => byTestId(el, "live-inspector") !== null, "provisional game recovered after retry");
    expect(filmRoomLink(el)).not.toBeNull();
    expect(calls.filter((url) => url === GAME_PATH)).toHaveLength(2);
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

  it("distinguishes a scheduled tip-off from delayed live play-by-play", async () => {
    const { el, calls } = await renderLive("/live?game=0022600120");
    await until(() => byTestId(el, "live-tipoff-pending") !== null, "tip-off card");
    expect(byTestId(el, "live-tipoff-pending")?.textContent).toContain("LAL @ ATL");
    expect(byTestId(el, "live-tipoff-pending")?.textContent).toContain("Tip-off pending");
    expect(calls).not.toContain("/api/live/game/0022600120");

    await click(byTestId(el, "live-game-card-0022600111"));
    await until(() => calls.includes("/api/live/game/0022600111"), "live game fetch");
    await until(() => byTestId(el, "live-tipoff-pending") !== null && byTestId(el, "live-error") === null, "404 tip-off card");
    const waiting = byTestId(el, "live-tipoff-pending");
    expect(waiting?.textContent).toContain("MIN @ LAC");
    expect(waiting?.textContent).toContain("Waiting for live play-by-play");
    await click(waiting?.querySelector("button") ?? null);
    await until(() => calls.filter((url) => url === "/api/live/game/0022600111").length === 2, "manual play-by-play retry");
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

  it("refreshes a scheduled-only slate, retains stale cards on failure and stops on final", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let status = 1;
      let fail = false;
      const { el, calls } = await renderLive("/live", {
        ...defaultRoutes(),
        "/api/live/scoreboard": () => fail ? { status: 502, body: {} } : {
          status: 200, body: { ...SCOREBOARD, games: [{ ...FINAL_GAME, gameStatus: status }] },
        },
      });
      await until(() => byTestId(el, "live-tipoff-pending") !== null, "scheduled slate");
      expect(calls).not.toContain(GAME_PATH);
      const tick = () => act(async () => vi.advanceTimersByTimeAsync(30_000));
      await click(byTestId(el, "live-auto-refresh"));
      await tick();
      expect(calls.filter((url) => url === "/api/live/scoreboard")).toHaveLength(1);
      await click(byTestId(el, "live-auto-refresh"));
      fail = true;
      await tick();
      expect(byTestId(el, "stale-slate")?.textContent).toContain(FETCHED_AT);
      expect(byTestId(el, "live-scoreboard")).not.toBeNull();
      status = 2;
      fail = false;
      await tick();
      await until(() => byTestId(el, "live-inspector") !== null, "automatic tip-off");
      expect(byTestId(el, "stale-slate")).toBeNull();
      status = 3;
      await tick();
      const count = calls.filter((url) => url === "/api/live/scoreboard").length;
      await tick();
      expect(calls.filter((url) => url === "/api/live/scoreboard")).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps polling a scheduled box score when the scoreboard is already live", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const card = { ...FINAL_GAME, gameStatus: 2, period: 1, gameStatusText: "1st Quarter" };
      const box = (BOX as { game: Record<string, unknown> }).game;
      const scheduled = { ...box, gameStatus: 1, period: 0, gameStatusText: "Scheduled" };
      const live = { ...box, gameStatus: 2, period: 1, gameStatusText: "1st Quarter" };
      let reads = 0;
      const { el } = await renderLive("/live", {
        ...defaultRoutes(),
        "/api/live/scoreboard": { status: 200, body: { ...SCOREBOARD, games: [card] } },
        [GAME_PATH]: () => ({
          status: 200,
          body: { playbyplay: PBP, boxscore: { game: ++reads === 1 ? scheduled : live }, fetchedAt: FETCHED_AT },
        }),
      });
      const title = () => byTestId(el, "live-inspector")?.querySelector("h2")?.textContent;
      await until(() => title()?.includes("Scheduled") === true, "lagging box score");
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(reads).toBe(2);
      expect(title()).toContain("1st Quarter");
    } finally {
      vi.useRealTimers();
    }
  });

  it("revalidates a newly final game, catches up a lagging inspector, and then polls only for publication", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const setVisibility = (state: DocumentVisibilityState) => act(async () => {
      visibility = state;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    try {
      let final = false;
      let published = false;
      let boxState: "live" | "unavailable" | "final" = "live";
      const liveGame = { ...FINAL_GAME, gameStatus: 2, gameStatusText: "4th Quarter" };
      const liveBox = { game: { ...(BOX as { game: Record<string, unknown> }).game, gameStatus: 2, gameStatusText: "4th Quarter" } };
      const { el, calls } = await renderLive("/live", {
        ...revisionRoutes(() => published),
        [INDEX_PATH]: { status: 200, body: { ...INDEX, games: [] } },
        "/api/live/scoreboard": () => ({ status: 200, body: { ...SCOREBOARD, games: [final ? FINAL_GAME : liveGame] } }),
        [GAME_PATH]: () => boxState === "unavailable"
          ? { status: 502, body: { error: "upstream_unavailable" } }
          : { status: 200, body: { playbyplay: PBP, boxscore: boxState === "final" ? BOX : liveBox, fetchedAt: FETCHED_AT } },
      });
      const manifestReads = () => calls.filter((url) => url === "/manifest.json").length;
      const provisionalReads = () => calls.filter((url) => url.startsWith("/api/live/")).length;
      const scoreboardReads = () => calls.filter((url) => url === "/api/live/scoreboard").length;
      const inspectorTitle = () => byTestId(el, "live-inspector")?.querySelector("h2")?.textContent;
      await until(() => rimDelta(el) === "+15.5", "initial live game and revision ready");
      expect(filmRoomLink(el)).toBeNull();

      final = true;
      await advance(30_000);
      await until(() => manifestReads() === 2 && publicationStatus(el) === "Film Room pending publication", "newly final game revalidated");
      expect(inspectorTitle()).toContain("4th Quarter");
      const finalSlateReads = scoreboardReads();

      boxState = "unavailable";
      await advance(30_000);
      await until(() => byTestId(el, "live-inspector-error") !== null, "transient error from the lagging feed");
      boxState = "final";
      await advance(30_000);
      await until(() => inspectorTitle()?.includes("Final") === true, "lagging box score caught up");
      expect(scoreboardReads()).toBe(finalSlateReads);
      const afterFinal = provisionalReads();

      await click(byTestId(el, "live-auto-refresh"));
      await setVisibility("hidden");
      await setVisibility("visible");
      await advance(120_000);
      expect(manifestReads()).toBe(2);

      await click(byTestId(el, "live-auto-refresh"));
      await setVisibility("hidden");
      await advance(120_000);
      expect(manifestReads()).toBe(2);
      await setVisibility("visible");
      await until(() => manifestReads() === 3, "publication rechecked on visibility return");

      published = true;
      await advance(119_999);
      expect(manifestReads()).toBe(3);
      await advance(1);
      await until(() => filmRoomLink(el) !== null, "publication picked up by the two-minute timer");
      expect(filmRoomLink(el)?.getAttribute("href")).toBe(`/game/${DEN_NOP}`);
      await advance(240_000);
      expect(manifestReads()).toBe(4);
      expect(provisionalReads()).toBe(afterFinal);
    } finally {
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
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
