import { extractRecentScheduleGames, normalizeScoreboard } from "../shared/live.js";

// Cloudflare Worker: proxies cdn.nba.com live JSON for /api/live/* (run_worker_first) and leaves every
// other path to the static-assets SPA. Never calls stats.nba.com. No AI runs on provisional live games.

const CDN = "https://cdn.nba.com/static/json";
export const SCOREBOARD_URL = `${CDN}/liveData/scoreboard/todaysScoreboard_00.json`;
export const SCHEDULE_URL = `${CDN}/staticData/scheduleLeagueV2_1.json`;
export const playByPlayUrl = (gameId: string) => `${CDN}/liveData/playbyplay/playbyplay_${gameId}.json`;
export const boxscoreUrl = (gameId: string) => `${CDN}/liveData/boxscore/boxscore_${gameId}.json`;

export const UPSTREAM_HEADERS: Readonly<Record<string, string>> = {
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json",
};

type Fetcher = typeof fetch;

export interface EdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export const UPSTREAM_TIMEOUT_MS = 8_000;

class UpstreamError extends Error {
  constructor(readonly status: number) {
    super(`upstream responded ${status}`);
  }
}

const json = (body: unknown, status = 200, cacheControl = "no-store"): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl },
  });

async function fetchUpstream(fetcher: Fetcher, url: string): Promise<unknown> {
  const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) : undefined;
  const res = await fetcher(url, { headers: UPSTREAM_HEADERS, ...(signal ? { signal } : {}) });
  if (!res.ok) throw new UpstreamError(res.status);
  return res.json();
}

function isValidGamePayloads(gameId: string, playbyplay: unknown, boxscore: unknown): boolean {
  const pbpGame = (playbyplay as { game?: { gameId?: unknown; actions?: unknown } } | null)?.game;
  const boxGame = (boxscore as { game?: { gameId?: unknown; homeTeam?: unknown; awayTeam?: unknown } } | null)?.game;
  return (
    pbpGame?.gameId === gameId &&
    Array.isArray(pbpGame.actions) &&
    boxGame?.gameId === gameId &&
    Boolean(boxGame.homeTeam && typeof boxGame.homeTeam === "object") &&
    Boolean(boxGame.awayTeam && typeof boxGame.awayTeam === "object")
  );
}

const upstreamFailure = (err: unknown) =>
  json({ error: "upstream_unavailable", status: err instanceof UpstreamError ? err.status : null }, 502);

function defaultEdgeCache(): EdgeCacheLike | undefined {
  return (globalThis as { caches?: { default?: EdgeCacheLike } }).caches?.default;
}

async function computeLiveApiResponse(pathname: string, fetcher: Fetcher): Promise<Response> {
  if (pathname === "/api/live/scoreboard") {
    try {
      return json(normalizeScoreboard(await fetchUpstream(fetcher, SCOREBOARD_URL)), 200, "public, max-age=15");
    } catch (err) {
      return upstreamFailure(err);
    }
  }

  if (pathname === "/api/live/recent") {
    try {
      return json(extractRecentScheduleGames(await fetchUpstream(fetcher, SCHEDULE_URL)), 200, "public, max-age=900");
    } catch (err) {
      return upstreamFailure(err);
    }
  }

  const gameMatch = /^\/api\/live\/game\/([^/]+)$/.exec(pathname);
  if (gameMatch) {
    const gameId = gameMatch[1] ?? "";
    if (!/^\d{10}$/.test(gameId)) return json({ error: "invalid_game_id" }, 400);
    try {
      const [playbyplay, boxscore] = await Promise.all([
        fetchUpstream(fetcher, playByPlayUrl(gameId)),
        fetchUpstream(fetcher, boxscoreUrl(gameId)),
      ]);
      if (!isValidGamePayloads(gameId, playbyplay, boxscore)) {
        return json({ error: "upstream_unavailable", status: 502 }, 502);
      }
      const status = (boxscore as { game?: { gameStatus?: unknown } } | null)?.game?.gameStatus;
      const maxAge = status === 3 ? 300 : 10;
      return json({ playbyplay, boxscore, fetchedAt: new Date().toISOString() }, 200, `public, max-age=${maxAge}`);
    } catch (err) {
      // cdn.nba.com's S3 origin answers 403/404 until the game tips off.
      if (err instanceof UpstreamError && (err.status === 403 || err.status === 404)) {
        return json({ error: "game_not_started" }, 404, "public, max-age=30");
      }
      return upstreamFailure(err);
    }
  }

  return json({ error: "not_found" }, 404);
}

/** Handles `/api/live/*`; exported so tests inject a mock fetcher and Vite dev/preview reuse it. */
export async function handleLiveApiRequest(
  request: Request,
  fetcher: Fetcher = fetch,
  ctx?: ExecutionContextLike,
  edgeCache: EdgeCacheLike | undefined = defaultEdgeCache(),
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json; charset=utf-8", Allow: "GET" },
    });
  }

  // Query-stripped cache key so arbitrary ?cb=... params cannot bust the Cloudflare edge cache.
  const cacheKey = edgeCache ? new Request(new URL(url.pathname, url.origin).toString(), { method: "GET" }) : null;
  if (edgeCache && cacheKey) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) return cached;
  }

  const response = await computeLiveApiResponse(url.pathname, fetcher);
  const cc = response.headers.get("Cache-Control") ?? "";
  if (edgeCache && cacheKey && cc.includes("public, max-age=")) {
    const putPromise = edgeCache.put(cacheKey, response.clone());
    if (ctx) ctx.waitUntil(putPromise);
    else await putPromise;
  }
  return response;
}

// Static assets answer every non-/api path before the Worker runs (wrangler.jsonc `run_worker_first`).
export default {
  fetch(request: Request, _env: unknown, ctx?: ExecutionContextLike): Promise<Response> {
    return handleLiveApiRequest(request, fetch, ctx);
  },
};
