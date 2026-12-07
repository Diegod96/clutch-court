import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Gate 4: bi-directional `A → A (no-op) → B → A` rollback drill against the REAL built SPA (`dist/`),
 * served the way Cloudflare Workers Static Assets serves it with
 * `not_found_handling: "single-page-application"`: any missing file answers `200 text/html` with `dist/index.html`.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DIST = path.join(ROOT, "dist");
/** The committed DuckDB revision named in public/manifest.json (regenerate with `pnpm fixtures:web`). */
const FIXTURE_REVISION_ID = (JSON.parse(readFileSync(path.join(ROOT, "public", "manifest.json"), "utf8")) as { revision: string }).revision;
const FIXTURE_REVISION = path.join(ROOT, "public", "revisions", FIXTURE_REVISION_ID);

const G1 = "0022600110"; // NOP @ DEN
const G2 = "0022600335"; // MIN @ LAC
const G3 = "0022600181"; // MIN @ HOU

type ServerState = "A" | "A-noop" | "B" | "A-rollback";
type RevisionId = "rev-A" | "rev-B";

interface ManifestJson {
  revision: RevisionId;
  previousRevision: string | null;
  schemaVersion: number;
  checkedAt: string;
  latestGameDate: string;
  builtAt: string;
  upstreamTag: string;
  fileSha256: Record<string, string>;
  pendingGames: string[];
  quarantinedGames: { gameId: string; code: string; detail: string }[];
}

interface IndexEntry {
  gameId: string;
  [key: string]: unknown;
}

interface RequestRecord {
  path: string;
  status: number;
  contentType: string;
  receivedAt: number;
  respondedAt: number | null;
  clientAborted: boolean;
}

const STATES: Record<ServerState, { manifest: ManifestJson; revisions: Partial<Record<RevisionId, readonly string[]>> }> = {
  A: {
    manifest: manifest("rev-A", "rev-0", "2026-12-06T10:00:00Z"),
    revisions: { "rev-A": [G1, G2] },
  },
  // A re-bake that found nothing new: same revision, previousRevision carried forward (never rev-A, never null).
  "A-noop": {
    manifest: manifest("rev-A", "rev-0", "2026-12-06T11:00:00Z"),
    revisions: { "rev-A": [G1, G2] },
  },
  // B keeps exactly one prior revision (rev-A) alongside the new one.
  B: {
    manifest: manifest("rev-B", "rev-A", "2026-12-06T12:00:00Z"),
    revisions: { "rev-A": [G1, G2], "rev-B": [G1, G2, G3] },
  },
  // Rollback: rev-B is gone entirely, so its files fall through to the SPA fallback.
  "A-rollback": {
    manifest: manifest("rev-A", "rev-0", "2026-12-06T13:00:00Z"),
    revisions: { "rev-A": [G1, G2] },
  },
};

function manifest(revision: RevisionId, previousRevision: string | null, checkedAt: string): ManifestJson {
  return {
    revision,
    previousRevision,
    schemaVersion: 1,
    checkedAt,
    latestGameDate: "2026-12-02",
    builtAt: checkedAt,
    upstreamTag: "nba_stats_pbp",
    fileSha256: {},
    pendingGames: [],
    quarantinedGames: [],
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** In-test stand-in for Workers Static Assets with a switchable deploy state. */
class SkewServer {
  state: ServerState = "A";
  readonly delays = new Map<string, number>();
  readonly log: RequestRecord[] = [];
  private server: Server | null = null;
  private indexHtml = Buffer.alloc(0);
  private readonly fixtureIndex: IndexEntry[];
  private readonly games = new Map<string, Buffer>();

  constructor(fixtureIndex: IndexEntry[]) {
    this.fixtureIndex = fixtureIndex;
  }

  async start(): Promise<string> {
    this.indexHtml = await readFile(path.join(DIST, "index.html"));
    for (const id of [G1, G2, G3]) this.games.set(id, await readFile(path.join(FIXTURE_REVISION, "games", `${id}.json`)));
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  manifestRequests(sinceLogIndex = 0): number {
    return this.log.slice(sinceLogIndex).filter((r) => r.path === "/manifest.json").length;
  }

  find(pathname: string, sinceLogIndex = 0): RequestRecord[] {
    return this.log.slice(sinceLogIndex).filter((r) => r.path === pathname);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const record: RequestRecord = {
      path: pathname,
      status: 0,
      contentType: "",
      receivedAt: Date.now(),
      respondedAt: null,
      clientAborted: false,
    };
    this.log.push(record);
    res.on("error", () => {});
    res.on("close", () => {
      if (!res.writableEnded) record.clientAborted = true;
    });

    const delay = this.delays.get(pathname) ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));

    const { body, contentType } = await this.resolve(pathname);
    record.status = 200;
    record.contentType = contentType;
    record.respondedAt = Date.now();
    if (res.destroyed || req.socket.destroyed) return;
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
    res.end(body);
  }

  private async resolve(pathname: string): Promise<{ body: Buffer | string; contentType: string }> {
    const { manifest: m, revisions } = STATES[this.state];
    if (pathname === "/manifest.json") return json(m);

    const rev = pathname.match(/^\/revisions\/(rev-[AB])\/(index\.json|games\/(\d{10})\.json)$/);
    if (rev) {
      const gameIds = revisions[rev[1] as RevisionId];
      if (gameIds) {
        if (rev[2] === "index.json") {
          const games = this.fixtureIndex.filter((g) => gameIds.includes(g.gameId));
          return json({ revision: rev[1], schemaVersion: 1, games });
        }
        const gameId = rev[3] ?? "";
        const game = gameIds.includes(gameId) ? this.games.get(gameId) : undefined;
        if (game) return { body: game, contentType: MIME[".json"] ?? "application/json" };
      }
      return this.spaFallback();
    }
    if (pathname.startsWith("/revisions/")) return this.spaFallback();

    const file = path.normalize(path.join(DIST, pathname));
    if (file.startsWith(DIST + path.sep) && existsSync(file) && !file.endsWith(path.sep)) {
      try {
        const body = await readFile(file);
        return { body, contentType: MIME[path.extname(file)] ?? "application/octet-stream" };
      } catch {
        // directory or unreadable → fall through to the SPA shell
      }
    }
    return this.spaFallback();
  }

  private spaFallback(): { body: Buffer; contentType: string } {
    return { body: this.indexHtml, contentType: "text/html; charset=utf-8" };
  }
}

const json = (value: unknown) => ({ body: JSON.stringify(value), contentType: "application/json; charset=utf-8" });

// ---------- shared server + page error tracking ----------

let skew: SkewServer;
let baseURL: string;
const contexts: BrowserContext[] = [];

test.beforeAll(async () => {
  if (!existsSync(path.join(DIST, "index.html"))) {
    throw new Error("dist/index.html is missing: run `pnpm build` before `pnpm test:e2e`.");
  }
  const raw = JSON.parse(await readFile(path.join(FIXTURE_REVISION, "index.json"), "utf8")) as { games: IndexEntry[] };
  skew = new SkewServer(raw.games);
  baseURL = await skew.start();
});

test.afterAll(async () => {
  await skew?.stop();
});

test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
});

async function openTab(browser: Browser, errors: string[], label: string): Promise<Page> {
  const ctx = await browser.newContext({ baseURL, viewport: { width: 1280, height: 800 } });
  contexts.push(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (err) => errors.push(`${label} pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("favicon")) errors.push(`${label} console.error: ${msg.text()}`);
  });
  return page;
}

async function expectIndex(page: Page, revision: RevisionId, visible: readonly string[], absent: readonly string[]): Promise<void> {
  await expect(page.getByTestId("active-revision-badge")).toHaveText(`rev ${revision}`);
  await expect(page.getByTestId("revision-meta")).toContainText(`rev ${revision}`);
  for (const id of visible) await expect(page.getByTestId(`game-row-${id}`)).toBeVisible();
  for (const id of absent) await expect(page.getByTestId(`game-row-${id}`)).toHaveCount(0);
  await expect(page.locator('[data-testid^="game-row-"]')).toHaveCount(visible.length);
}

async function expectGame(page: Page, gameId: string, revision: RevisionId, matchup: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/game/${gameId}(\\?|$)`));
  await expect(page.getByTestId("film-room")).toBeVisible();
  await expect(page.getByTestId("matchup-pill")).toHaveText(matchup);
  await expect(page.getByTestId("game-revision-pill")).toHaveText(`rev ${revision}`);
  await expect(page.getByTestId("active-revision-badge")).toHaveText(`rev ${revision}`);
}

const goHome = (page: Page) => page.getByRole("link", { name: "ClutchCourt", exact: true }).click();

const MATCHUP: Record<string, string> = {
  [G1]: "NOP 135 @ DEN 141 (FINAL)",
  [G2]: "MIN 124 @ LAC 122 (FINAL)",
  [G3]: "MIN 117 @ HOU 107 (FINAL)",
};

// ---------- specs ----------

test.describe("Gate 4 · A → A(no-op) → B → A rollback drill", () => {
  test("revision pinning, 1-prior retention, rollback skew recovery with bounded manifest checks", async ({ browser }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];

    // 1. State A
    skew.state = "A";
    const tab1 = await openTab(browser, errors, "tab1");
    await test.step("A: Tab 1 boots on rev-A with G1 + G2 only", async () => {
      await tab1.goto("/");
      await expectIndex(tab1, "rev-A", [G1, G2], [G3]);
      await tab1.getByTestId(`game-row-${G1}`).click();
      await expectGame(tab1, G1, "rev-A", MATCHUP[G1] ?? "");
    });

    // 2. A → A-noop
    await test.step("A → A-noop: manifest keeps rev-A and previousRevision rev-0", async () => {
      skew.state = "A-noop";
      const res = await fetch(`${baseURL}/manifest.json`);
      expect(res.headers.get("content-type")).toContain("application/json");
      const m = (await res.json()) as ManifestJson;
      expect(m.revision).toBe("rev-A");
      expect(m.previousRevision).toBe("rev-0");
      expect(m.previousRevision).not.toBe("rev-A");
      expect(m.previousRevision).not.toBeNull();

      await goHome(tab1);
      await expectIndex(tab1, "rev-A", [G1, G2], [G3]);
      await tab1.getByTestId(`game-row-${G2}`).click();
      await expectGame(tab1, G2, "rev-A", MATCHUP[G2] ?? "");
      expect(errors).toEqual([]);
    });

    // 3. A-noop → B
    const tab2 = await openTab(browser, errors, "tab2");
    await test.step("A-noop → B: Tab 1 stays pinned on retained rev-A, then recovers forward to rev-B; fresh Tab 2 boots rev-B", async () => {
      skew.state = "B";
      const mark = skew.log.length;
      await goHome(tab1);
      await expectIndex(tab1, "rev-A", [G1, G2], [G3]);
      await tab1.getByTestId(`game-row-${G1}`).click();
      await expectGame(tab1, G1, "rev-A", MATCHUP[G1] ?? "");
      // Retained prior revision served the file directly: no skew check was needed.
      expect(skew.find(`/revisions/rev-A/games/${G1}.json`, mark).map((r) => r.contentType)).toEqual([
        "application/json; charset=utf-8",
      ]);
      expect(skew.manifestRequests(mark)).toBe(0);

      // Forward skew recovery on already-open Tab 1 (pinned to rev-A): navigating client-side to G3 (only in rev-B)
      // hits the SPA fallback for rev-A/G3, refetches /manifest.json, switches atomically to rev-B, and renders G3.
      const fwdMark = skew.log.length;
      await tab1.evaluate((g3) => {
        const g = globalThis as unknown as {
          history: { pushState(data: unknown, unused: string, url: string): void };
          dispatchEvent(ev: Event): boolean;
        };
        g.history.pushState({}, "", `/game/${g3}`);
        g.dispatchEvent(new Event("popstate"));
      }, G3);
      await expectGame(tab1, G3, "rev-B", MATCHUP[G3] ?? "");
      expect(skew.find(`/revisions/rev-A/games/${G3}.json`, fwdMark)[0]?.contentType).toBe("text/html; charset=utf-8");
      expect(skew.find(`/revisions/rev-B/games/${G3}.json`, fwdMark)[0]?.contentType).toBe("application/json; charset=utf-8");
      expect(skew.manifestRequests(fwdMark)).toBe(1);

      await tab2.goto("/");
      await expectIndex(tab2, "rev-B", [G1, G2, G3], []);
      await tab2.getByTestId(`game-row-${G3}`).click();
      await expectGame(tab2, G3, "rev-B", MATCHUP[G3] ?? "");
      await expect(tab2.getByTestId("insufficient-evidence-card")).toBeVisible();
    });

    // 4. B → A-rollback
    await test.step("B → A-rollback: already-open Tab 2 recovers backward to rev-A on G2; Tab 1 stops at Game Not Found on G3", async () => {
      skew.state = "A-rollback";
      await goHome(tab2);
      // Index is still the cached rev-B snapshot, so G2 and G3 are listed.
      await expectIndex(tab2, "rev-B", [G1, G2, G3], []);

      // Successful backward skew recovery on already-open Tab 2: clicking G2 (present in rev-A) switches cleanly to rev-A.
      const backOkMark = skew.log.length;
      await tab2.getByTestId(`game-row-${G2}`).click();
      await expectGame(tab2, G2, "rev-A", MATCHUP[G2] ?? "");
      expect(skew.find(`/revisions/rev-B/games/${G2}.json`, backOkMark)[0]?.contentType).toBe("text/html; charset=utf-8");
      expect(skew.find("/revisions/rev-A/index.json", backOkMark)).toHaveLength(1);
      expect(skew.find(`/revisions/rev-A/games/${G2}.json`, backOkMark)[0]?.contentType).toBe(
        "application/json; charset=utf-8",
      );
      expect(skew.manifestRequests(backOkMark)).toBe(1);

      // Missing-game rollback recovery on already-open Tab 1 (still pinned to rev-B): clicking G3 hits SPA fallback twice and stops.
      await goHome(tab1);
      await expectIndex(tab1, "rev-B", [G1, G2, G3], []);
      const mark = skew.log.length;
      await tab1.getByTestId(`game-row-${G3}`).click();

      const notFound = tab1.getByTestId("game-not-found");
      await expect(notFound).toBeVisible();
      await expect(notFound).toContainText(G3);
      await expect(notFound).toContainText("rev-A");
      await expect(tab1.getByTestId("active-revision-badge")).toHaveText("rev rev-A");

      const revBGame = skew.find(`/revisions/rev-B/games/${G3}.json`, mark);
      expect(revBGame).toHaveLength(1);
      expect(revBGame[0]?.status).toBe(200);
      expect(revBGame[0]?.contentType).toBe("text/html; charset=utf-8");
      expect(skew.find("/revisions/rev-A/index.json", mark)).toHaveLength(1);
      const revAGame = skew.find(`/revisions/rev-A/games/${G3}.json`, mark);
      expect(revAGame).toHaveLength(1);
      expect(revAGame[0]?.contentType).toBe("text/html; charset=utf-8");
      const manifestChecks = skew.manifestRequests(mark);
      console.log(`[gate4] manifest refetches during rollback skew: ${manifestChecks}`);
      expect(manifestChecks).toBeGreaterThanOrEqual(1);
      expect(manifestChecks).toBeLessThanOrEqual(2);
      // Stops immediately: nothing else is requested once rev-A also lacks G3.
      await tab1.waitForTimeout(300);
      expect(skew.manifestRequests(mark)).toBe(manifestChecks);

      await tab1.getByTestId("back-to-explorer").click();
      await expect(tab1).toHaveURL(/\/$/);
      await expectIndex(tab1, "rev-A", [G1, G2], [G3]);
    });

    expect(errors).toEqual([]);
  });

  test("late responses are dropped and missing games render Game Not Found after one manifest check", async ({ browser }) => {
    const errors: string[] = [];
    skew.state = "A-rollback";
    const page = await openTab(browser, errors, "tab3");
    await page.goto("/");
    await expectIndex(page, "rev-A", [G1, G2], [G3]);

    await test.step("G1 (delayed 400ms) is superseded by G2 and never paints", async () => {
      const g1Path = `/revisions/rev-A/games/${G1}.json`;
      const g2Path = `/revisions/rev-A/games/${G2}.json`;
      skew.delays.set(g1Path, 400);
      try {
        const mark = skew.log.length;
        const g1Requested = page.waitForRequest((r) => r.url().endsWith(g1Path));
        await page.getByTestId(`game-row-${G1}`).click();
        await g1Requested;
        await expect(page.getByTestId("film-room-loading")).toContainText(G1);

        await goHome(page);
        await page.getByTestId(`game-row-${G2}`).click();
        await expectGame(page, G2, "rev-A", MATCHUP[G2] ?? "");

        const g1 = skew.find(g1Path, mark)[0];
        const g2 = skew.find(g2Path, mark)[0];
        expect(g1).toBeDefined();
        expect(g2).toBeDefined();
        // G2 was requested while G1 was still held by the server.
        expect(g2?.receivedAt ?? Infinity).toBeLessThan((g1?.receivedAt ?? 0) + 400);

        await page.waitForTimeout(600);
        await expect(page).toHaveURL(new RegExp(`/game/${G2}(\\?|$)`));
        await expect(page.getByTestId("matchup-pill")).toHaveText(MATCHUP[G2] ?? "");
        await expect(page.getByTestId("film-room")).toHaveCount(1);
        expect(g1?.clientAborted, "superseded G1 fetch must be aborted by AbortController").toBe(true);
        console.log(`[gate4] late G1 request clientAborted=${String(g1?.clientAborted)}`);
      } finally {
        skew.delays.clear();
      }
    });

    await test.step("direct load of an unknown game: SPA shell → missing JSON → one manifest check → Game Not Found", async () => {
      const mark = skew.log.length;
      await page.goto("/game/9999999999");
      const notFound = page.getByTestId("game-not-found");
      await expect(notFound).toBeVisible();
      await expect(notFound).toContainText("9999999999");
      await expect(notFound).toContainText("rev-A");
      await expect(page.getByRole("heading", { name: "Game Not Found" })).toBeVisible();

      const shell = skew.find("/game/9999999999", mark);
      expect(shell).toHaveLength(1);
      expect(shell[0]?.contentType).toBe("text/html; charset=utf-8");
      const missing = skew.find("/revisions/rev-A/games/9999999999.json", mark);
      expect(missing).toHaveLength(1);
      expect(missing[0]?.status).toBe(200);
      expect(missing[0]?.contentType).toBe("text/html; charset=utf-8");
      // One manifest read to boot + exactly one skew check after the missing JSON.
      expect(skew.manifestRequests(mark)).toBe(2);
    });

    expect(errors).toEqual([]);
  });
});
