import * as z from "zod/mini";
import type { HalfCourtZone } from "../../shared/schemas.js";
import {
  buildProvisionalGameAnalysis,
  type LiveScoreboardResponse,
  LiveScoreboardResponseSchema,
  type ProvisionalLiveGame,
} from "../../shared/live.js";

// Browser client for the same-origin `/api/live/*` Worker proxy (cdn.nba.com live JSON). Never calls stats.nba.com.

export type LiveApiErrorKind = "game_not_started" | "upstream_unavailable";

export class LiveApiError extends Error {
  readonly kind: LiveApiErrorKind;
  readonly status: number | null;
  constructor(kind: LiveApiErrorKind, status: number | null, message?: string) {
    super(message ?? `live API ${kind}${status === null ? "" : ` (${status})`}`);
    this.name = "LiveApiError";
    this.kind = kind;
    this.status = status;
  }
}

const GamePayloadSchema = z.object({ playbyplay: z.unknown(), boxscore: z.unknown(), fetchedAt: z.string() });

const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

async function getJson(url: string, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) });
  } catch (err) {
    if (isAbort(err) || signal?.aborted) throw err;
    throw new LiveApiError("upstream_unavailable", null, err instanceof Error ? err.message : undefined);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch (err) {
    if (isAbort(err) || signal?.aborted) throw err;
    body = null;
  }
  return { status: res.status, body };
}

async function fetchSlate(url: string, signal?: AbortSignal): Promise<LiveScoreboardResponse> {
  const { status, body } = await getJson(url, signal);
  if (status !== 200) throw new LiveApiError("upstream_unavailable", status);
  const parsed = LiveScoreboardResponseSchema.safeParse(body);
  if (!parsed.success) throw new LiveApiError("upstream_unavailable", status, "malformed live slate response");
  return parsed.data;
}

/** `GET /api/live/scoreboard`: today's cdn.nba.com scoreboard. */
export const fetchLiveScoreboard = (signal?: AbortSignal) => fetchSlate("/api/live/scoreboard", signal);

/** `GET /api/live/recent`: the latest Final / Live games from the league schedule (off-day fallback). */
export const fetchRecentGames = (signal?: AbortSignal) => fetchSlate("/api/live/recent", signal);

/**
 * `GET /api/live/game/:gameId` → deterministic `buildProvisionalGameAnalysis`. Throws `LiveApiError` with
 * `game_not_started` (404 before tip-off) or `upstream_unavailable` (502, network, or a malformed payload).
 */
export async function fetchProvisionalGame(
  gameId: string,
  leagueZonePriors?: Record<HalfCourtZone, number>,
  signal?: AbortSignal,
): Promise<ProvisionalLiveGame> {
  if (!/^\d{10}$/.test(gameId)) throw new LiveApiError("upstream_unavailable", 400, `invalid gameId ${gameId}`);
  const { status, body } = await getJson(`/api/live/game/${gameId}`, signal);
  if (status === 404 && (body as { error?: unknown } | null)?.error === "game_not_started") {
    throw new LiveApiError("game_not_started", 404);
  }
  if (status !== 200) throw new LiveApiError("upstream_unavailable", status);
  const payload = GamePayloadSchema.safeParse(body);
  if (!payload.success) throw new LiveApiError("upstream_unavailable", status, "malformed live game response");
  try {
    return buildProvisionalGameAnalysis(payload.data.playbyplay, payload.data.boxscore, leagueZonePriors);
  } catch (err) {
    throw new LiveApiError("upstream_unavailable", status, err instanceof Error ? err.message : "live game analysis failed");
  }
}
