import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LiveScoreboardResponseSchema } from "../../src/shared/live.js";
import {
  boxscoreUrl,
  handleLiveApiRequest,
  playByPlayUrl,
  SCHEDULE_URL,
  SCOREBOARD_URL,
} from "../../src/worker/index.js";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const GAME_ID = "0022600110";

interface Call {
  url: string;
  headers: Headers;
}

/** Offline fetcher: serves canned upstream responses by URL and records every call. */
function mockFetcher(routes: Record<string, unknown | number>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    const body = routes[url];
    if (body === undefined) throw new Error(`unexpected upstream fetch ${url}`);
    if (typeof body === "number") return new Response("<Error>AccessDenied</Error>", { status: body });
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetcher, calls };
}

const get = (path: string, fetcher: typeof fetch, method = "GET") =>
  handleLiveApiRequest(new Request(`https://clutch.example${path}`, { method }), fetcher);

describe("route validation", () => {
  it.each(["/api/live/game/123", "/api/live/game/00226001100", "/api/live/game/002260011a"])("rejects invalid gameId %s with 400", async (path) => {
    const { fetcher, calls } = mockFetcher({});
    const res = await get(path, fetcher);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_game_id" });
    expect(calls).toEqual([]);
  });

  it("returns 405 for non-GET methods", async () => {
    const { fetcher, calls } = mockFetcher({});
    const res = await get("/api/live/scoreboard", fetcher, "POST");
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    expect(calls).toEqual([]);
  });

  it("returns a 404 JSON body for unknown /api routes", async () => {
    const { fetcher, calls } = mockFetcher({});
    const res = await get("/api/live/nope", fetcher);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(calls).toEqual([]);
  });
});

describe("GET /api/live/scoreboard", () => {
  it("normalizes todaysScoreboard_00.json with browser-like upstream headers", async () => {
    const { fetcher, calls } = mockFetcher({ [SCOREBOARD_URL]: readJson("fixtures/live/scoreboard.json") });
    const res = await get("/api/live/scoreboard", fetcher);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=15");
    const body = LiveScoreboardResponseSchema.parse(await res.json());
    expect(body.source).toBe("today");
    expect(body.games).toHaveLength(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get("Referer")).toBe("https://www.nba.com/");
    expect(calls[0]?.headers.get("Origin")).toBe("https://www.nba.com");
    expect(calls[0]?.headers.get("Accept")).toBe("application/json");
    expect(calls[0]?.headers.get("User-Agent")).toMatch(/Mozilla/);
    expect(calls.every((c) => new URL(c.url).hostname === "cdn.nba.com")).toBe(true);
  });

  it("maps upstream failures to 502", async () => {
    const { fetcher } = mockFetcher({ [SCOREBOARD_URL]: 500 });
    const res = await get("/api/live/scoreboard", fetcher);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_unavailable", status: 500 });
  });
});

describe("GET /api/live/recent", () => {
  it("returns a compact recent-games response from the schedule", async () => {
    const { fetcher, calls } = mockFetcher({ [SCHEDULE_URL]: readJson("fixtures/live/recent-schedule.json") });
    const res = await get("/api/live/recent", fetcher);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=900");
    const body = LiveScoreboardResponseSchema.parse(await res.json());
    expect(body.source).toBe("recent");
    expect(body.gameDate).toBe("2026-12-08");
    expect(body.games.length).toBeGreaterThan(0);
    expect(body.games.length).toBeLessThanOrEqual(20);
    expect(calls[0]?.headers.get("Referer")).toBe("https://www.nba.com/");
  });
});

describe("GET /api/live/game/:gameId", () => {
  const pbp = readJson(`fixtures/live/pbp-${GAME_ID}.json`) as { game: { actions: object[] } };
  const box = readJson(`fixtures/live/boxscore-${GAME_ID}.json`) as { game: Record<string, unknown> & { awayTeam: object } };

  it("returns play-by-play + box score for a final game with a 300 s cache", async () => {
    const { fetcher, calls } = mockFetcher({ [playByPlayUrl(GAME_ID)]: pbp, [boxscoreUrl(GAME_ID)]: box });
    const res = await get(`/api/live/game/${GAME_ID}`, fetcher);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const body = (await res.json()) as { playbyplay: unknown; boxscore: unknown; fetchedAt: string };
    expect(body.playbyplay).toEqual(pbp);
    expect(body.boxscore).toEqual(box);
    expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);
    expect(calls.map((c) => c.url).sort()).toEqual([boxscoreUrl(GAME_ID), playByPlayUrl(GAME_ID)].sort());
    expect(calls.every((c) => c.headers.get("Referer") === "https://www.nba.com/")).toBe(true);
  });

  it("uses a 10 s cache while the game is live", async () => {
    const liveBox = { game: { ...box.game, gameStatus: 2 } };
    const { fetcher } = mockFetcher({ [playByPlayUrl(GAME_ID)]: pbp, [boxscoreUrl(GAME_ID)]: liveBox });
    const res = await get(`/api/live/game/${GAME_ID}`, fetcher);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=10");
  });

  it.each([403, 404])("maps a pre-tip S3 %i to 404 game_not_started", async (status) => {
    const { fetcher } = mockFetcher({ [playByPlayUrl(GAME_ID)]: status, [boxscoreUrl(GAME_ID)]: status });
    const res = await get(`/api/live/game/${GAME_ID}`, fetcher);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=30");
    expect(await res.json()).toEqual({ error: "game_not_started" });
  });

  it("maps other upstream errors to 502 upstream_unavailable", async () => {
    const { fetcher } = mockFetcher({ [playByPlayUrl(GAME_ID)]: pbp, [boxscoreUrl(GAME_ID)]: 503 });
    const res = await get(`/api/live/game/${GAME_ID}`, fetcher);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_unavailable", status: 503 });
  });

  it("maps network failures to 502", async () => {
    const fetcher = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const res = await get(`/api/live/game/${GAME_ID}`, fetcher);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_unavailable", status: null });
  });

  function mockCache() {
    const store = new Map<string, Response>();
    const edgeCache = {
      match: async (req: Request) => store.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => {
        store.set(req.url, res);
      },
    };
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };
    return { store, edgeCache, pending, ctx };
  }

  const wrongId = "0022600181";
  const wrongPbp = { game: { ...pbp.game, gameId: wrongId } };
  const wrongBox = { game: { ...box.game, gameId: wrongId } };
  const withAction = (fields: object) => ({
    game: { ...pbp.game, actions: [...pbp.game.actions, { ...pbp.game.actions[0], ...fields }] },
  });

  it.each([
    ["missing game", {}, { game: {} }],
    ["wrong play-by-play ID", wrongPbp, box],
    ["wrong box score ID", pbp, wrongBox],
    ["both IDs wrong", wrongPbp, wrongBox],
    ["missing team fields", pbp, { game: { ...box.game, homeTeam: {} } }],
    ["invalid player", pbp, { game: { ...box.game, awayTeam: { ...box.game.awayTeam, players: [{ personId: "bad" }] } } }],
    ["invalid action", withAction({ period: 0 }), box],
    ["invalid clock", withAction({ clock: "bad" }), box],
    ["overflowing clock", withAction({ clock: `PT${"9".repeat(310)}M00S` }), box],
  ] as const)("rejects %s without caching and allows a valid retry", async (_, playbyplay, boxscore) => {
    const { store, edgeCache, pending, ctx } = mockCache();
    const url = `https://clutch.example/api/live/game/${GAME_ID}`;
    const routes: Record<string, unknown> = { [playByPlayUrl(GAME_ID)]: playbyplay, [boxscoreUrl(GAME_ID)]: boxscore };
    const { fetcher, calls } = mockFetcher(routes);
    const request = () => handleLiveApiRequest(new Request(url), fetcher, ctx, edgeCache);
    const failure = await request();
    expect(failure.status).toBe(502);
    expect(failure.headers.get("Cache-Control")).toBe("no-store");
    expect(await failure.json()).toEqual({ error: "upstream_unavailable", status: 502 });
    expect(store.size).toBe(0);
    expect(pending).toHaveLength(0);

    routes[playByPlayUrl(GAME_ID)] = pbp;
    routes[boxscoreUrl(GAME_ID)] = box;
    const retry = await request();
    expect(retry.status).toBe(200);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(store.has(url)).toBe(true);
    const hit = await request();
    expect(await hit.text()).toBe(await retry.text());
    expect(calls).toHaveLength(4);
  });

  it("uses the edge cache with a query-stripped key", async () => {
    const { store, edgeCache, pending, ctx } = mockCache();
    const { fetcher, calls } = mockFetcher({ [SCOREBOARD_URL]: readJson("fixtures/live/scoreboard.json") });

    const first = await handleLiveApiRequest(
      new Request("https://clutch.example/api/live/scoreboard?cb=1"),
      fetcher,
      ctx,
      edgeCache,
    );
    await Promise.all(pending);
    const second = await handleLiveApiRequest(
      new Request("https://clutch.example/api/live/scoreboard?cb=2"),
      fetcher,
      ctx,
      edgeCache,
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(store.has("https://clutch.example/api/live/scoreboard")).toBe(true);
  });
});
