/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_SCHEMA_VERSION,
  BaselinesUnavailableError,
  baselinesUrl,
  GameNotFoundError,
  MAX_SKEW_RETRIES,
  RevisionClient,
  SchemaMismatchError,
  SkewExhaustedError,
  TeamNotFoundError,
  teamProfileUrl,
  attachPreloadErrorHandler,
} from "../../src/web/data/revisionClient.js";

const ROOT = resolve(import.meta.dirname, "../..");
const readJson = (rel: string): unknown => JSON.parse(readFileSync(resolve(ROOT, rel), "utf8"));

const BASE_MANIFEST = readJson("public/manifest.json") as Record<string, unknown>;
/** The committed DuckDB revision (regenerate with `pnpm fixtures:web`). */
const FIXTURE_REVISION = BASE_MANIFEST.revision as string;
const BASE_INDEX = readJson(`public/revisions/${FIXTURE_REVISION}/index.json`) as Record<string, unknown>;
const BUNDLE_110 = readJson(`public/revisions/${FIXTURE_REVISION}/games/0022600110.json`);
const BUNDLE_181 = readJson(`public/revisions/${FIXTURE_REVISION}/games/0022600181.json`);

const BASELINES = readJson(`public/revisions/${FIXTURE_REVISION}/baselines.json`) as Record<string, unknown>;
const TEAM_JSON = (tricode: string) =>
  readJson(`public/revisions/${FIXTURE_REVISION}/teams/${tricode}.json`) as Record<string, unknown>;

const G1 = "0022600110";
const G2 = "0022600181";

const manifestFor = (revision: string, schemaVersion = APP_SCHEMA_VERSION) => ({
  ...BASE_MANIFEST,
  revision,
  schemaVersion,
});
const indexFor = (revision: string, schemaVersion = APP_SCHEMA_VERSION) => ({ ...BASE_INDEX, revision, schemaVersion });

const baselinesFor = (revision: string) => ({ ...BASELINES, revision });
const teamFor = (revision: string, tricode: string) => ({ ...TEAM_JSON(tricode), revision });

// ---------- Fake fetch ----------

type Reply = { status?: number; contentType?: string; body?: unknown };

const json = (body: unknown): Reply => ({ status: 200, contentType: "application/json", body });
const html = (): Reply => ({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html>" });
const notFound = (): Reply => ({ status: 404, contentType: "text/plain", body: "Not Found" });

function toResponse(reply: Reply): Response {
  const status = reply.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": reply.contentType ?? "application/json" }),
    json: async () => {
      if (typeof reply.body === "string") throw new SyntaxError("Unexpected token <");
      return reply.body;
    },
  } as unknown as Response;
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}

/** Routes by URL path; a handler is a function so it can change per call (sequenced manifests, deferreds). */
function fakeFetch(routes: Record<string, (call: Call) => Reply | Promise<Reply>>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const call = { url, init };
    calls.push(call);
    const handler = routes[url];
    if (!handler) throw new Error(`Unexpected fetch ${url}`);
    return toResponse(await handler(call));
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const gameUrl = (rev: string, gameId: string) => `/revisions/${rev}/games/${gameId}.json`;
const indexUrl = (rev: string) => `/revisions/${rev}/index.json`;
const urls = (calls: Call[]) => calls.map((c) => c.url);

/** Manifest replies that advance through `revisions` on each call, sticking on the last. */
function sequence(revisions: string[]) {
  let i = 0;
  return () => json(manifestFor(revisions[Math.min(i++, revisions.length - 1)]!));
}

const client = (fetchFn: typeof fetch, extra: ConstructorParameters<typeof RevisionClient>[0] = {}) =>
  new RevisionClient({ fetchFn, backoffMs: [], onSchemaMismatch: () => {}, ...extra });

// ---------- loadIndex ----------

describe("RevisionClient.loadIndex", () => {
  it("pins the active revision and caches the index until force", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => json(indexFor("rev-b")),
    });
    const c = client(f.fn);
    expect(c.getActiveRevision()).toBeNull();

    const first = await c.loadIndex();
    expect(first.manifest.revision).toBe("rev-a");
    expect(c.getActiveRevision()).toBe("rev-a");
    expect(c.getIndex()?.revision).toBe("rev-a");
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]?.init?.cache).toBe("no-store");
    expect(f.calls[1]?.init?.cache).toBe("default");

    const cached = await c.loadIndex();
    expect(cached).toStrictEqual(first);
    expect(cached.index).toBe(first.index);
    expect(f.calls).toHaveLength(2);

    const forced = await c.loadIndex({ force: true });
    expect(forced.manifest.revision).toBe("rev-b");
    expect(c.getActiveRevision()).toBe("rev-b");
    expect(urls(f.calls)).toEqual(["/manifest.json", indexUrl("rev-a"), "/manifest.json", indexUrl("rev-b")]);
  });

  it.each(["rev-c", "rev-b", "rev-d"])("rechecks a delayed index after game recovery when the manifest now says %s", async (latest) => {
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Reply>();
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b", "rev-c", latest]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => {
        started.resolve();
        return delayed.promise;
      },
      [indexUrl("rev-c")]: () => json(indexFor("rev-c")),
      [indexUrl("rev-d")]: () => json(indexFor("rev-d")),
      [gameUrl("rev-a", G1)]: notFound,
      [gameUrl("rev-c", G1)]: () => json(BUNDLE_110),
    });
    const c = client(f.fn);
    await c.loadIndex();
    const refresh = c.loadIndex({ force: true });
    await started.promise;
    expect((await c.loadGame(G1))?.manifest.revision).toBe("rev-c");
    const changes: string[] = [];
    c.subscribe(({ index }) => changes.push(index.revision));
    delayed.resolve(json(indexFor("rev-b")));
    expect((await refresh).index.revision).toBe(latest);
    expect(c.getActiveRevision()).toBe(latest);
    expect(changes).toEqual(latest === "rev-c" ? [] : [latest]);
    expect(urls(f.calls).filter((url) => url === "/manifest.json")).toHaveLength(4);
  });

  it("dedupes concurrent loads into one manifest + index fetch", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
    });
    const c = client(f.fn);
    const [a, b] = await Promise.all([c.loadIndex(), c.loadIndex()]);
    expect(a).toBe(b);
    expect(f.calls).toHaveLength(2);
  });

  it("prefixes baseUrl without doubling slashes", async () => {
    const f = fakeFetch({
      "https://cdn.test/manifest.json": () => json(manifestFor("rev-a")),
      [`https://cdn.test${indexUrl("rev-a")}`]: () => json(indexFor("rev-a")),
    });
    await client(f.fn, { baseUrl: "https://cdn.test//" }).loadIndex();
    expect(f.calls).toHaveLength(2);
  });

  it("rejects a 200 text/html manifest (SPA fallback)", async () => {
    const f = fakeFetch({ "/manifest.json": html });
    const c = client(f.fn);
    await expect(c.loadIndex()).rejects.toThrow("Manifest not found at /manifest.json");
    expect(c.getActiveRevision()).toBeNull();
  });

  it("rejects a 200 text/html index (SPA fallback)", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: html,
    });
    const c = client(f.fn);
    await expect(c.loadIndex()).rejects.toThrow("Index not found for revision rev-a");
    expect(c.getActiveRevision()).toBeNull();
  });

  it("rejects an index whose revision disagrees with the manifest", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-z")),
    });
    await expect(client(f.fn).loadIndex()).rejects.toThrow("Index revision rev-z does not match rev-a");
  });

  it("surfaces non-404 HTTP failures", async () => {
    const f = fakeFetch({ "/manifest.json": () => ({ status: 503, contentType: "text/plain", body: "busy" }) });
    await expect(client(f.fn).loadIndex()).rejects.toThrow("GET /manifest.json failed with HTTP 503");
  });

  it("only reloads once across incompatible boots until a healthy commit", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    let version = APP_SCHEMA_VERSION + 1;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a", version)),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
    });
    const boot = () => new RevisionClient({ fetchFn: f.fn }).loadIndex();
    try {
      await expect(boot()).rejects.toBeInstanceOf(SchemaMismatchError);
      await expect(boot()).rejects.toBeInstanceOf(SchemaMismatchError);
      expect(reload).toHaveBeenCalledTimes(1);
      version = APP_SCHEMA_VERSION;
      await boot();
      version++;
      await expect(boot()).rejects.toBeInstanceOf(SchemaMismatchError);
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      reload.mockRestore();
      window.sessionStorage.clear();
    }
  });

  it("calls onSchemaMismatch and throws SchemaMismatchError on a manifest schema bump", async () => {
    const onSchemaMismatch = vi.fn();
    const f = fakeFetch({ "/manifest.json": () => json(manifestFor("rev-a", APP_SCHEMA_VERSION + 1)) });
    const c = client(f.fn, { onSchemaMismatch });

    const err = await c.loadIndex().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaMismatchError);
    expect(err).toMatchObject({ remoteVersion: APP_SCHEMA_VERSION + 1, appVersion: APP_SCHEMA_VERSION });
    expect(onSchemaMismatch).toHaveBeenCalledExactlyOnceWith(APP_SCHEMA_VERSION + 1, APP_SCHEMA_VERSION);
    expect(f.calls).toHaveLength(1);
    expect(c.getActiveRevision()).toBeNull();
  });

  it("calls onSchemaMismatch and throws SchemaMismatchError on an index schema bump", async () => {
    const onSchemaMismatch = vi.fn();
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a", APP_SCHEMA_VERSION + 1)),
    });
    await expect(client(f.fn, { onSchemaMismatch }).loadIndex()).rejects.toBeInstanceOf(SchemaMismatchError);
    expect(onSchemaMismatch).toHaveBeenCalledExactlyOnceWith(APP_SCHEMA_VERSION + 1, APP_SCHEMA_VERSION);
  });

  it("rejects immediately when the caller's signal is already aborted", async () => {
    const f = fakeFetch({});
    const controller = new AbortController();
    controller.abort();
    await expect(client(f.fn).loadIndex({ signal: controller.signal })).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });
});

// ---------- loadGame ----------

describe("RevisionClient.loadGame", () => {
  it("loads a game from the pinned revision without a revision switch", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: () => json(BUNDLE_110),
    });
    const result = await client(f.fn).loadGame(G1);
    expect(result?.revisionSwitched).toBe(false);
    expect(result?.bundle.gameId).toBe(G1);
    expect(result?.manifest.revision).toBe("rev-a");
    expect(urls(f.calls)).toEqual(["/manifest.json", indexUrl("rev-a"), gameUrl("rev-a", G1)]);
  });

  it.each([
    ["404", notFound],
    ["200 text/html", html],
  ])("true miss (%s) with an unchanged manifest throws GameNotFoundError with no retry loop", async (_label, miss) => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: miss,
    });
    const listener = vi.fn();
    const c = client(f.fn);
    await c.loadIndex();
    c.subscribe(listener);
    f.calls.length = 0;

    const err = await c.loadGame(G1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GameNotFoundError);
    expect(err).toMatchObject({ gameId: G1, revision: "rev-a" });
    // Exactly one game fetch and one no-store manifest refetch: no retry loop.
    expect(urls(f.calls)).toEqual([gameUrl("rev-a", G1), "/manifest.json"]);
    expect(f.calls[1]?.init?.cache).toBe("no-store");
    expect(listener).not.toHaveBeenCalled();
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("recovers from deploy skew: swaps revision + index atomically, notifies subscribers, and succeeds", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => json(indexFor("rev-b")),
      [gameUrl("rev-a", G1)]: html,
      [gameUrl("rev-b", G1)]: () => json(BUNDLE_110),
    });
    const c = client(f.fn);
    await c.loadIndex();
    const seen: Array<[string, string]> = [];
    c.subscribe((snap) => seen.push([snap.manifest.revision, snap.index.revision]));
    f.calls.length = 0;

    const result = await c.loadGame(G1);
    expect(result).not.toBeNull();
    expect(result?.revisionSwitched).toBe(true);
    expect(result?.manifest.revision).toBe("rev-b");
    expect(result?.index.revision).toBe("rev-b");
    expect(result?.bundle.gameId).toBe(G1);
    expect(c.getActiveRevision()).toBe("rev-b");
    expect(c.getIndex()?.revision).toBe("rev-b");
    expect(seen).toEqual([["rev-b", "rev-b"]]);
    expect(urls(f.calls)).toEqual([gameUrl("rev-a", G1), "/manifest.json", indexUrl("rev-b"), gameUrl("rev-b", G1)]);
    expect(f.calls[1]?.init?.cache).toBe("no-store");

    // The new revision is now the cached one.
    f.calls.length = 0;
    expect((await c.loadIndex()).manifest.revision).toBe("rev-b");
    expect(f.calls).toHaveLength(0);
  });

  it("switches cleanly to the new revision and throws GameNotFoundError(gameId, newRev) when the game is gone there too", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => json(indexFor("rev-b")),
      [gameUrl("rev-a", G1)]: html,
      [gameUrl("rev-b", G1)]: notFound,
    });
    const listener = vi.fn();
    const c = client(f.fn);
    await c.loadIndex();
    c.subscribe(listener);
    f.calls.length = 0;

    const err = await c.loadGame(G1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GameNotFoundError);
    expect(err).toMatchObject({ gameId: G1, revision: "rev-b" });
    expect(c.getActiveRevision()).toBe("rev-b");
    expect(c.getIndex()?.revision).toBe("rev-b");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(urls(f.calls)).toEqual([
      gameUrl("rev-a", G1),
      "/manifest.json",
      indexUrl("rev-b"),
      gameUrl("rev-b", G1),
      "/manifest.json",
    ]);
  });

  it(`stops persistent skew after MAX_SKEW_RETRIES (${MAX_SKEW_RETRIES}) with SkewExhaustedError`, async () => {
    const revs = ["rev-a", "rev-b", "rev-c", "rev-d", "rev-e"];
    const routes: Record<string, () => Reply> = { "/manifest.json": sequence(revs) };
    for (const r of revs) {
      routes[indexUrl(r)] = () => json(indexFor(r));
      routes[gameUrl(r, G1)] = html;
    }
    const f = fakeFetch(routes);
    const listener = vi.fn();
    const c = client(f.fn);
    await c.loadIndex();
    c.subscribe(listener);
    f.calls.length = 0;

    const err = await c.loadGame(G1).catch((e: unknown) => e);
    expect(MAX_SKEW_RETRIES).toBe(3);
    expect(err).toBeInstanceOf(SkewExhaustedError);
    expect((err as SkewExhaustedError).retries).toBe(3);
    // Four revisions tried (a → b → c → d), the fifth manifest read trips the bound.
    expect(f.calls.filter((call) => call.url.includes("/games/")).map((call) => call.url)).toEqual(
      ["rev-a", "rev-b", "rev-c", "rev-d"].map((r) => gameUrl(r, G1)),
    );
    expect(f.calls.filter((call) => call.url === "/manifest.json")).toHaveLength(4);
    expect(urls(f.calls)).not.toContain(indexUrl("rev-e"));
    expect(c.getActiveRevision()).toBe("rev-d");
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("calls onSchemaMismatch and throws SchemaMismatchError when the refetched manifest bumps the schema", async () => {
    let n = 0;
    const onSchemaMismatch = vi.fn();
    const f = fakeFetch({
      "/manifest.json": () => json(n++ === 0 ? manifestFor("rev-a") : manifestFor("rev-b", 2)),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: html,
    });
    const c = client(f.fn, { onSchemaMismatch });
    await c.loadIndex();

    const err = await c.loadGame(G1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaMismatchError);
    expect(onSchemaMismatch).toHaveBeenCalledExactlyOnceWith(2, APP_SCHEMA_VERSION);
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("aborts a superseded load and drops its late response (returns null) while the newer load resolves", async () => {
    let releaseG1: ((reply: Reply) => void) | undefined;
    let g1Signal: AbortSignal | undefined;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: ({ init }) => {
        g1Signal = init?.signal ?? undefined;
        return new Promise<Reply>((resolve) => {
          releaseG1 = resolve;
        });
      },
      [gameUrl("rev-a", G2)]: () => json(BUNDLE_181),
    });
    const c = client(f.fn);
    await c.loadIndex();

    const p1 = c.loadGame(G1);
    await vi.waitFor(() => expect(releaseG1).toBeTypeOf("function"));
    expect(g1Signal?.aborted).toBe(false);

    const p2 = c.loadGame(G2);
    expect(g1Signal?.aborted).toBe(true);

    const r2 = await p2;
    expect(r2?.bundle.gameId).toBe(G2);
    expect(r2?.revisionSwitched).toBe(false);

    releaseG1?.(json(BUNDLE_110));
    await expect(p1).resolves.toBeNull();
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("rethrows when the caller's own signal aborts", async () => {
    let release: ((reply: Reply) => void) | undefined;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: () =>
        new Promise<Reply>((resolve) => {
          release = resolve;
        }),
    });
    const c = client(f.fn);
    await c.loadIndex();
    const controller = new AbortController();
    const p = c.loadGame(G1, { signal: controller.signal });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    controller.abort(new Error("route left"));
    release?.(json(BUNDLE_110));
    await expect(p).rejects.toThrow("route left");
  });

  it("recovers when a rollback removes the new revision's index between manifest read and index fetch (loadIndex)", async () => {
    let manifestReads = 0;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor(manifestReads++ === 0 ? "rev-b" : "rev-a")),
      [indexUrl("rev-b")]: html,
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
    });
    const c = client(f.fn);
    const snap = await c.loadIndex();
    expect(snap.manifest.revision).toBe("rev-a");
    expect(c.getActiveRevision()).toBe("rev-a");
    expect(f.calls.filter((call) => call.url === "/manifest.json")).toHaveLength(2);
  });

  it("recovers during loadGame skew retry when the intermediate revision's index disappears mid-rollback", async () => {
    // Boot on rev-c, game missing -> manifest says rev-b, rev-b index returns SPA HTML -> manifest says rev-a -> rev-a succeeds.
    const manifestSeq = ["rev-c", "rev-b", "rev-a"];
    let manifestReads = 0;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor(manifestSeq[Math.min(manifestReads++, manifestSeq.length - 1)]!)),
      [indexUrl("rev-c")]: () => json(indexFor("rev-c")),
      [gameUrl("rev-c", G1)]: html,
      [indexUrl("rev-b")]: html,
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: () => json(BUNDLE_110),
    });
    const c = client(f.fn);
    await c.loadIndex();
    const res = await c.loadGame(G1);
    expect(res?.manifest.revision).toBe("rev-a");
    expect(res?.bundle.gameId).toBe(G1);
    expect(res?.revisionSwitched).toBe(true);
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("rejects a bundle whose gameId or schemaVersion mismatches the request/app", async () => {
    const onSchemaMismatch = vi.fn();
    const fWrongId = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: () => json(BUNDLE_181),
    });
    const c1 = client(fWrongId.fn);
    await expect(c1.loadGame(G1)).rejects.toThrow(/does not match requested/);

    const fWrongSchema = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [gameUrl("rev-a", G1)]: () => json({ ...(BUNDLE_110 as Record<string, unknown>), schemaVersion: 2 }),
    });
    const c2 = client(fWrongSchema.fn, { onSchemaMismatch });
    await expect(c2.loadGame(G1)).rejects.toBeInstanceOf(SchemaMismatchError);
    expect(onSchemaMismatch).not.toHaveBeenCalled();
  });
});

// ---------- loadBaselines ----------

const bUrl = (rev: string) => baselinesUrl(rev);
const tUrl = (rev: string, tricode: string) => teamProfileUrl(rev, tricode);

describe("RevisionClient.loadBaselines", () => {
  it("exposes revision-scoped URL helpers", () => {
    expect(baselinesUrl("rev-a")).toBe("/revisions/rev-a/baselines.json");
    expect(teamProfileUrl("rev-a", "DEN")).toBe("/revisions/rev-a/teams/DEN.json");
  });

  it("pins the revision first, parses baselines, caches per revision, and dedupes concurrent loads", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => json(indexFor("rev-b")),
      [bUrl("rev-a")]: () => json(baselinesFor("rev-a")),
      [bUrl("rev-b")]: () => json(baselinesFor("rev-b")),
    });
    const c = client(f.fn);
    const [a, b] = await Promise.all([c.loadBaselines(), c.loadBaselines()]);
    expect(a).toBe(b);
    expect(a.revision).toBe("rev-a");
    expect(a.leagueZonePriors.rim).toBeCloseTo(0.6683, 4);
    expect(urls(f.calls)).toEqual(["/manifest.json", indexUrl("rev-a"), bUrl("rev-a")]);

    f.calls.length = 0;
    expect(await c.loadBaselines()).toBe(a);
    expect(f.calls).toHaveLength(0);

    // A revision switch invalidates the cache.
    await c.loadIndex({ force: true });
    const next = await c.loadBaselines();
    expect(next.revision).toBe("rev-b");
    expect(urls(f.calls)).toEqual(["/manifest.json", indexUrl("rev-b"), bUrl("rev-b")]);
  });

  it("rejects baselines whose revision disagrees with the active revision", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [bUrl("rev-a")]: () => json(baselinesFor("rev-z")),
    });
    await expect(client(f.fn).loadBaselines()).rejects.toThrow("Baselines revision rev-z does not match rev-a");
  });

  it.each([
    ["404", notFound],
    ["200 text/html", html],
  ])("legacy Slice 1 revision (%s, manifest unchanged) throws BaselinesUnavailableError after one manifest check", async (_l, miss) => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [bUrl("rev-a")]: miss,
    });
    const c = client(f.fn);
    const err = await c.loadBaselines().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaselinesUnavailableError);
    expect(err).toMatchObject({ revision: "rev-a" });
    expect(urls(f.calls)).toEqual(["/manifest.json", indexUrl("rev-a"), bUrl("rev-a"), "/manifest.json"]);
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("recovers from deploy skew: follows the new manifest, commits its index, and loads its baselines", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [indexUrl("rev-b")]: () => json(indexFor("rev-b")),
      [bUrl("rev-a")]: html,
      [bUrl("rev-b")]: () => json(baselinesFor("rev-b")),
    });
    const c = client(f.fn);
    const seen: string[] = [];
    c.subscribe((snap) => seen.push(snap.manifest.revision));
    const data = await c.loadBaselines();
    expect(data.revision).toBe("rev-b");
    expect(c.getActiveRevision()).toBe("rev-b");
    expect(seen).toEqual(["rev-a", "rev-b"]);
    expect(urls(f.calls)).toEqual([
      "/manifest.json",
      indexUrl("rev-a"),
      bUrl("rev-a"),
      "/manifest.json",
      indexUrl("rev-b"),
      bUrl("rev-b"),
    ]);
  });

  it(`stops persistent baselines skew after MAX_SKEW_RETRIES (${MAX_SKEW_RETRIES})`, async () => {
    const revs = ["rev-a", "rev-b", "rev-c", "rev-d", "rev-e"];
    const routes: Record<string, () => Reply> = { "/manifest.json": sequence(revs) };
    for (const r of revs) {
      routes[indexUrl(r)] = () => json(indexFor(r));
      routes[bUrl(r)] = html;
    }
    const err = await client(fakeFetch(routes).fn).loadBaselines().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkewExhaustedError);
    expect((err as SkewExhaustedError).retries).toBe(MAX_SKEW_RETRIES);
  });

  it("recoverSkew: false treats a miss as unavailable without a manifest check (Film Room decoration)", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [bUrl("rev-a")]: html,
    });
    const c = client(f.fn);
    await c.loadIndex();
    f.calls.length = 0;
    await expect(c.loadBaselines({ recoverSkew: false })).rejects.toBeInstanceOf(BaselinesUnavailableError);
    expect(urls(f.calls)).toEqual([bUrl("rev-a")]);
    expect(c.getActiveRevision()).toBe("rev-a");
  });

  it("lets one caller abort without cancelling the shared load", async () => {
    let release: ((reply: Reply) => void) | undefined;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [bUrl("rev-a")]: () =>
        new Promise<Reply>((resolve) => {
          release = resolve;
        }),
    });
    const c = client(f.fn);
    const controller = new AbortController();
    const aborted = c.loadBaselines({ signal: controller.signal });
    const other = c.loadBaselines();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    controller.abort(new Error("left /shots"));
    await expect(aborted).rejects.toThrow("left /shots");
    release?.(json(baselinesFor("rev-a")));
    expect((await other).revision).toBe("rev-a");
    expect(f.calls.filter((call) => call.url === bUrl("rev-a"))).toHaveLength(1);
  });
});

// ---------- loadTeamProfiles ----------

describe("RevisionClient.loadTeamProfiles", () => {
  const seasonRoutes = (rev: string, extra: Record<string, (call: Call) => Reply | Promise<Reply>> = {}) => ({
    [indexUrl(rev)]: () => json(indexFor(rev)),
    [bUrl(rev)]: () => json(baselinesFor(rev)),
    [tUrl(rev, "DEN")]: () => json(teamFor(rev, "DEN")),
    [tUrl(rev, "HOU")]: () => json(teamFor(rev, "HOU")),
    [tUrl(rev, "MIN")]: () => json(teamFor(rev, "MIN")),
    ...extra,
  });

  it("rejects a correct tricode with another numeric team ID before caching", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      ...seasonRoutes("rev-a", { [tUrl("rev-a", "DEN")]: () => json({ ...teamFor("rev-a", "DEN"), teamId: 42 }) }),
    });
    await expect(client(f.fn).loadTeamProfile("DEN")).rejects.toThrow("team ID");
  });

  it("fetches every tricode of a traded player concurrently (deduped) and caches them", async () => {
    const f = fakeFetch({ "/manifest.json": () => json(manifestFor("rev-a")), ...seasonRoutes("rev-a") });
    const c = client(f.fn);
    const profiles = await c.loadTeamProfiles(["DEN", "HOU", "DEN"]);
    expect(profiles?.map((p) => p.tricode)).toEqual(["DEN", "HOU"]);
    expect(f.calls.filter((call) => call.url.includes("/teams/")).map((call) => call.url)).toEqual([
      tUrl("rev-a", "DEN"),
      tUrl("rev-a", "HOU"),
    ]);

    f.calls.length = 0;
    const again = await c.loadTeamProfile("HOU");
    expect(again).toBe(profiles?.[1]);
    expect(f.calls).toHaveLength(0);
  });

  it("invalidates cached teams when the active revision switches", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      ...seasonRoutes("rev-a"),
      ...seasonRoutes("rev-b"),
    });
    const c = client(f.fn);
    const first = await c.loadTeamProfile("DEN");
    expect(first?.revision).toBe("rev-a");
    await c.loadIndex({ force: true });
    f.calls.length = 0;
    const second = await c.loadTeamProfile("DEN");
    expect(second?.revision).toBe("rev-b");
    expect(urls(f.calls)).toEqual([bUrl("rev-b"), tUrl("rev-b", "DEN")]);
  });

  it("throws TeamNotFoundError for malformed tricodes (no fetch) and tricodes missing from baselines.teams", async () => {
    const f = fakeFetch({ "/manifest.json": () => json(manifestFor("rev-a")), ...seasonRoutes("rev-a") });
    const c = client(f.fn);
    const malformed = await c.loadTeamProfiles(["den"]).catch((e: unknown) => e);
    expect(malformed).toBeInstanceOf(TeamNotFoundError);
    expect(malformed).toMatchObject({ tricode: "den" });
    expect(f.calls).toHaveLength(0);

    const unknown = await c.loadTeamProfiles(["DEN", "BOS"]).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(TeamNotFoundError);
    expect(unknown).toMatchObject({ tricode: "BOS", revision: "rev-a" });
    expect(urls(f.calls).some((u) => u.includes("/teams/"))).toBe(false);
  });

  it("throws TeamNotFoundError when a listed team file is still missing on the latest manifest", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      ...seasonRoutes("rev-a", { [tUrl("rev-a", "HOU")]: html }),
    });
    const err = await client(f.fn).loadTeamProfiles(["DEN", "HOU"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TeamNotFoundError);
    expect(err).toMatchObject({ tricode: "HOU", revision: "rev-a" });
  });

  it("recovers from deploy skew on a team file and retries against the new revision", async () => {
    const f = fakeFetch({
      "/manifest.json": sequence(["rev-a", "rev-b"]),
      ...seasonRoutes("rev-a", { [tUrl("rev-a", "DEN")]: html }),
      ...seasonRoutes("rev-b"),
    });
    const c = client(f.fn);
    const profiles = await c.loadTeamProfiles(["DEN"]);
    expect(profiles?.[0]?.revision).toBe("rev-b");
    expect(c.getActiveRevision()).toBe("rev-b");
    expect(urls(f.calls)).toEqual([
      "/manifest.json",
      indexUrl("rev-a"),
      bUrl("rev-a"),
      tUrl("rev-a", "DEN"),
      "/manifest.json",
      indexUrl("rev-b"),
      bUrl("rev-b"),
      tUrl("rev-b", "DEN"),
    ]);
  });

  it("a newer selection aborts and supersedes the old one (null) without cancelling siblings within a call", async () => {
    /** One deferred resolver per DEN fetch, in request order. */
    const denReleases: Array<(reply: Reply) => void> = [];
    const signals: Record<string, AbortSignal | undefined> = {};
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      ...seasonRoutes("rev-a", {
        [tUrl("rev-a", "DEN")]: ({ init }) => {
          signals.DEN = init?.signal ?? undefined;
          return new Promise<Reply>((resolve) => {
            denReleases.push(resolve);
          });
        },
        [tUrl("rev-a", "HOU")]: ({ init }) => {
          signals.HOU = init?.signal ?? undefined;
          return json(teamFor("rev-a", "HOU"));
        },
      }),
    });
    const c = client(f.fn);

    // Siblings: HOU resolves first, DEN later; neither cancels the other.
    const traded = c.loadTeamProfiles(["DEN", "HOU"]);
    await vi.waitFor(() => expect(denReleases).toHaveLength(1));
    expect(signals.HOU?.aborted).toBe(false);
    expect(signals.DEN?.aborted).toBe(false);
    denReleases[0]?.(json(teamFor("rev-a", "DEN")));
    expect((await traded)?.map((p) => p.tricode)).toEqual(["DEN", "HOU"]);

    // Supersede: a fresh client so DEN is not cached.
    const c2 = client(f.fn);
    const stale = c2.loadTeamProfiles(["DEN", "HOU"]);
    await vi.waitFor(() => expect(denReleases).toHaveLength(2));
    const fresh = c2.loadTeamProfiles(["MIN"]);
    expect(signals.DEN?.aborted).toBe(true);
    expect((await fresh)?.map((p) => p.tricode)).toEqual(["MIN"]);
    denReleases[1]?.(json(teamFor("rev-a", "DEN")));
    await expect(stale).resolves.toBeNull();
  });

  it("rethrows when the caller's own signal aborts", async () => {
    let release: ((reply: Reply) => void) | undefined;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      ...seasonRoutes("rev-a", {
        [tUrl("rev-a", "DEN")]: () =>
          new Promise<Reply>((resolve) => {
            release = resolve;
          }),
      }),
    });
    const controller = new AbortController();
    const p = client(f.fn).loadTeamProfiles(["DEN"], { signal: controller.signal });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    controller.abort(new Error("route left"));
    release?.(json(teamFor("rev-a", "DEN")));
    await expect(p).rejects.toThrow("route left");
  });

  it("propagates BaselinesUnavailableError on a legacy Slice 1 revision", async () => {
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      [indexUrl("rev-a")]: () => json(indexFor("rev-a")),
      [bUrl("rev-a")]: notFound,
    });
    await expect(client(f.fn).loadTeamProfile("DEN")).rejects.toBeInstanceOf(BaselinesUnavailableError);
  });

  it("rejects immediately on an already-aborted signal with zero fetches and without cancelling active loads", async () => {
    let releaseDen: ((reply: Reply) => void) | undefined;
    const f = fakeFetch({
      "/manifest.json": () => json(manifestFor("rev-a")),
      ...seasonRoutes("rev-a", {
        [tUrl("rev-a", "DEN")]: () =>
          new Promise<Reply>((resolve) => {
            releaseDen = resolve;
          }),
      }),
    });
    const c = client(f.fn);
    const active = c.loadTeamProfiles(["DEN"]);
    await vi.waitFor(() => expect(releaseDen).toBeTypeOf("function"));
    const callsBefore = f.calls.length;

    const aborted = new AbortController();
    aborted.abort(new Error("pre-aborted"));
    await expect(c.loadTeamProfiles(["HOU"], { signal: aborted.signal })).rejects.toThrow("pre-aborted");
    expect(f.calls.length).toBe(callsBefore);

    releaseDen?.(json(teamFor("rev-a", "DEN")));
    expect((await active)?.map((p) => p.tricode)).toEqual(["DEN"]);
  });
});

// ---------- attachPreloadErrorHandler ----------

describe("attachPreloadErrorHandler", () => {
  let now = 1_800_000_000_000;

  beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  function fakeWindow() {
    const reload = vi.fn();
    const target = Object.assign(new EventTarget(), {
      sessionStorage: window.sessionStorage,
      location: { reload },
    });
    return { win: target as unknown as Window, reload };
  }

  const fire = (win: Window) => {
    const event = new Event("vite:preloadError", { cancelable: true });
    win.dispatchEvent(event);
    return event;
  };

  it.each(["getItem", "setItem"] as const)("leaves preload errors uncanceled if storage %s throws", (method) => {
    const { win, reload } = fakeWindow();
    Object.defineProperty(win, "sessionStorage", { value: { getItem: () => null, [method]: () => { throw new Error("blocked"); } } });
    const detach = attachPreloadErrorHandler(win);
    expect(fire(win).defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    detach();
  });

  it("reloads once and ignores a second preload error inside the cooldown window", () => {
    const { win, reload } = fakeWindow();
    const detach = attachPreloadErrorHandler(win);

    const first = fire(win);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(first.defaultPrevented).toBe(true);

    now += 30_000;
    const second = fire(win);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);

    now += 31_000;
    fire(win);
    expect(reload).toHaveBeenCalledTimes(2);

    detach();
    now += 120_000;
    fire(win);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
