// Repeatable recruiter-showcase capture: `pnpm build && pnpm showcase:capture [--url <baseUrl>] [--live-api] [--no-video]`.
//
// - Serves the built `dist/` with `vite preview` on 127.0.0.1:4179 (unless --url is given) and stops it in `finally`.
// - Route-mocks every `/api/live/*` call from the committed `fixtures/live/` files (unless --live-api), so the run is
//   fully offline and deterministic even on NBA off-days. Requests to cdn.nba.com / stats.nba.com are always aborted.
// - Writes 1440×900 @2x screenshots to docs/media/, a 1200×630 Open Graph card to public/og-card.png, and a ~20 s
//   1280×720 walkthrough to tmp/clutchcourt-demo.mp4 (transcoded with ffmpeg when it is on PATH; tmp/ is gitignored).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { extractRecentScheduleGames, normalizeScoreboard } from "../src/shared/live.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MEDIA_DIR = join(ROOT, "docs", "media");
const TMP_DIR = join(ROOT, "tmp");
const OG_CARD = join(ROOT, "public", "og-card.png");
const DEMO_MP4 = join(TMP_DIR, "clutchcourt-demo.mp4");
const PORT = 4179;
const FLAGSHIP = "0022600110"; // NOP @ DEN — the flagship 4th-quarter collapse
const MAX_MP4_BYTES = 5 * 1024 * 1024;

const args = process.argv.slice(2);
const urlFlag = args.indexOf("--url");
const externalUrl = urlFlag >= 0 ? args[urlFlag + 1] : undefined;
if (urlFlag >= 0) {
  if (!externalUrl || externalUrl.startsWith("-")) {
    throw new Error("--url needs a base URL, e.g. --url https://example.workers.dev");
  }
  let parsed: URL;
  try {
    parsed = new URL(externalUrl);
  } catch {
    throw new Error(`--url is not a valid URL: ${externalUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--url must use http:// or https://: ${externalUrl}`);
  }
}
const useLiveApi = args.includes("--live-api");
const skipVideo = args.includes("--no-video");

// ---------- offline /api/live fixtures ----------

const readFixture = (name: string): unknown => JSON.parse(readFileSync(join(ROOT, "fixtures", "live", name), "utf8"));
const FETCHED_AT = "2026-12-09T00:00:00.000Z";
const LIVE_PBP = readFixture(`pbp-${FLAGSHIP}.json`);
const LIVE_BOX = readFixture(`boxscore-${FLAGSHIP}.json`);
const LIVE_SCOREBOARD = normalizeScoreboard(readFixture("scoreboard.json"), FETCHED_AT);
const LIVE_RECENT = extractRecentScheduleGames(readFixture("recent-schedule.json"), 2, FETCHED_AT);

async function installRoutes(context: BrowserContext): Promise<void> {
  // Never let the browser reach the NBA directly; stats.nba.com is off-limits (AGENTS.md rule 1).
  await context.route(/(cdn\.nba\.com|stats\.nba\.com)/, (route) => route.abort());
  if (useLiveApi) return;
  await context.route("**/api/live/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/api/live/scoreboard") return reply(200, LIVE_SCOREBOARD);
    if (pathname === "/api/live/recent") return reply(200, LIVE_RECENT);
    if (pathname === `/api/live/game/${FLAGSHIP}`) {
      return reply(200, { playbyplay: LIVE_PBP, boxscore: LIVE_BOX, fetchedAt: FETCHED_AT });
    }
    if (pathname.startsWith("/api/live/game/")) return reply(404, { error: "game_not_started" });
    return reply(404, { error: "not_found" });
  });
}

// ---------- preview server ----------

async function waitForServer(url: string, server: ChildProcess | null, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server && (server.exitCode !== null || server.signalCode !== null)) {
      throw new Error(
        `preview server exited before answering at ${url} (code=${String(server.exitCode)}, signal=${String(server.signalCode)})`,
      );
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`preview server did not answer at ${url} within ${timeoutMs} ms`);
}

function startPreview(): ChildProcess {
  if (!existsSync(join(ROOT, "dist", "index.html"))) throw new Error("dist/ is missing: run `pnpm build` first");
  const vite = join(ROOT, "node_modules", ".bin", "vite");
  const child = spawn(vite, ["preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
  });
  child.on("exit", (code) => {
    if (code && code !== 0 && !stopping.has(child)) console.error(`vite preview exited with code ${code}`);
  });
  return child;
}

const stopping = new WeakSet<ChildProcess>();

async function stopPreview(child: ChildProcess): Promise<void> {
  stopping.add(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

// ---------- page helpers ----------

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);
const byTestId = (page: Page, id: string) => page.getByTestId(id);

/** Lets fonts, SVG transitions and hover styles settle before a still. */
async function settle(page: Page): Promise<void> {
  // Runs in the browser; tsconfig.bake.json has no DOM lib, so reach the globals through a narrow cast.
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await page.waitForLoadState("networkidle");
  await pause(page, 600);
}

async function scrollTop(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0));
}

/** Clicks the busiest visible hex (largest FGA) to pin the inspector card. */
async function pinBusiestHex(page: Page): Promise<void> {
  const bins = page.locator('[data-testid^="hex-bin-"]');
  await bins.first().waitFor();
  let testId: string | null = null;
  let bestFga = -1;
  for (const bin of await bins.all()) {
    const fga = Number(await bin.getAttribute("data-fga"));
    if (fga > bestFga) [bestFga, testId] = [fga, await bin.getAttribute("data-testid")];
  }
  if (!testId) throw new Error("no hex bins rendered");
  await byTestId(page, testId).click();
}

/** Activates the first AI finding and its first cited play so the court + timeline highlight the evidence. */
async function highlightFirstFinding(page: Page): Promise<void> {
  const claim = page.locator('[data-testid^="claim-card-"]').first();
  await claim.waitFor();
  await claim.click();
  const chip = claim.locator('[data-testid^="citation-chip-"]').first();
  if (await chip.count()) await chip.click();
}

// ---------- stills ----------

async function captureStills(browser: Browser, baseUrl: string): Promise<void> {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  await installRoutes(context);
  const page = await context.newPage();
  const shot = async (name: string) => {
    const path = join(MEDIA_DIR, name);
    await page.screenshot({ path, type: "png" });
    console.log(`  ✓ docs/media/${name}`);
  };

  await page.goto("/");
  await page.locator('[data-testid^="game-row-"]').first().waitFor();
  await settle(page);
  await shot("collapse-explorer.png");

  await page.goto(`/game/${FLAGSHIP}`);
  await byTestId(page, "film-room").waitFor();
  await highlightFirstFinding(page);
  await settle(page);
  await scrollTop(page);
  await shot("film-room.png");

  await page.goto("/shots?scope=team&team=DEN&split=all");
  await page.locator('[data-testid^="hex-bin-"]').first().waitFor();
  await pinBusiestHex(page);
  await page.mouse.move(0, 0);
  await settle(page);
  await scrollTop(page);
  await shot("hexbin-explorer.png");

  await page.goto(`/live?game=${FLAGSHIP}`);
  await byTestId(page, "live-collapse-banner").waitFor();
  await byTestId(page, "live-shot-chart").waitFor();
  await settle(page);
  await shot("live-tonight.png");

  await context.close();
}

// ---------- Open Graph card ----------

function ogCardHtml(filmRoomDataUrl: string, hexbinDataUrl: string): string {
  const pills = ["TypeScript", "React 19", "DuckDB", "LangGraph", "Cloudflare Workers"]
    .map((p) => `<span class="pill">${p}</span>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 1200px; height: 630px; overflow: hidden; }
  body { background: #09090b; color: #fafafa; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; position: relative; }
  .glow { position: absolute; inset: 0; background:
    radial-gradient(600px 360px at 0% 0%, rgba(245,158,11,.16), transparent 70%),
    radial-gradient(520px 360px at 100% 100%, rgba(56,189,248,.14), transparent 70%); }
  .bar { position: absolute; left: 0; top: 0; width: 1200px; height: 8px; background: linear-gradient(90deg, #f59e0b, #fbbf24 45%, #38bdf8); }
  .copy { position: absolute; left: 64px; top: 72px; width: 470px; }
  .eyebrow { font: 600 15px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .14em; text-transform: uppercase; color: #f59e0b; }
  h1 { margin-top: 20px; font-size: 76px; line-height: 1; font-weight: 800; letter-spacing: -.035em; }
  h1 span { color: #fbbf24; }
  .sub { margin-top: 22px; font-size: 25px; line-height: 1.35; color: #d4d4d8; font-weight: 500; }
  .pills { position: absolute; left: 64px; bottom: 64px; width: 470px; display: flex; flex-wrap: wrap; gap: 10px; }
  .pill { padding: 8px 14px; border: 1px solid #3f3f46; border-radius: 999px; background: rgba(24,24,27,.85);
    font: 600 16px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #e4e4e7; }
  .shots { position: absolute; left: 580px; top: 56px; width: 580px; height: 518px; }
  .frame { position: absolute; border-radius: 14px; overflow: hidden; border: 1px solid #3f3f46;
    box-shadow: 0 30px 60px rgba(0,0,0,.55), 0 0 0 1px rgba(255,255,255,.03); background: #18181b; }
  .frame img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; }
  .film { left: 0; top: 0; width: 520px; height: 325px; border-color: rgba(245,158,11,.55); }
  .hex { left: 140px; top: 210px; width: 440px; height: 275px; border-color: rgba(56,189,248,.55); }
  .url { position: absolute; right: 40px; bottom: 30px; font: 500 15px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #71717a; }
</style></head><body>
  <div class="glow"></div><div class="bar"></div>
  <div class="copy">
    <div class="eyebrow">NBA · Clutch Analytics</div>
    <h1>Clutch<span>Court</span></h1>
    <p class="sub">NBA 4th-Quarter Collapse Film Room · EB Hexbin Shot Explorer · Live Tonight</p>
  </div>
  <div class="pills">${pills}</div>
  <div class="shots">
    <div class="frame film"><img src="${filmRoomDataUrl}" alt=""></div>
    <div class="frame hex"><img src="${hexbinDataUrl}" alt=""></div>
  </div>
  <div class="url">clutch-court.clutch-court.workers.dev</div>
</body></html>`;
}

async function captureOgCard(browser: Browser): Promise<void> {
  const dataUrl = (name: string) => `data:image/png;base64,${readFileSync(join(MEDIA_DIR, name)).toString("base64")}`;
  const context = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.setContent(ogCardHtml(dataUrl("film-room.png"), dataUrl("hexbin-explorer.png")), { waitUntil: "load" });
  await page.screenshot({ path: OG_CARD, type: "png", clip: { x: 0, y: 0, width: 1200, height: 630 } });
  await context.close();
  console.log("  ✓ public/og-card.png");
}

// ---------- demo walkthrough video ----------

async function recordDemo(browser: Browser, baseUrl: string): Promise<void> {
  mkdirSync(TMP_DIR, { recursive: true });
  const videoDir = join(TMP_DIR, "showcase-video");
  rmSync(videoDir, { recursive: true, force: true });
  const size = { width: 1280, height: 720 };
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport: size,
    colorScheme: "dark",
    recordVideo: { dir: videoDir, size },
  });
  await installRoutes(context);
  const page = await context.newPage();

  // 1. Collapse Explorer (~2.5 s) → flagship DEN vs NOP.
  await page.goto("/");
  const flagshipRow = byTestId(page, `game-row-${FLAGSHIP}`);
  await flagshipRow.waitFor();
  await pause(page, 1_800);
  await flagshipRow.hover();
  await pause(page, 700);
  await flagshipRow.click();

  // 2. Film Room: AI finding + cited play highlight (~6 s).
  await byTestId(page, "film-room").waitFor();
  await pause(page, 1_500);
  const claims = page.locator('[data-testid^="claim-card-"]');
  await claims.first().waitFor();
  await claims.first().click();
  await pause(page, 1_200);
  const chips = claims.first().locator('[data-testid^="citation-chip-"]');
  if (await chips.count()) {
    await chips.first().click();
    await pause(page, 1_300);
  }
  if ((await claims.count()) > 1) {
    await claims.nth(1).click();
    await pause(page, 1_000);
  }
  await pause(page, 1_000);

  // 3. Season Shot Explorer: Team DEN + Clutch + pin a hex (~6 s).
  await byTestId(page, "nav-shot-explorer").click();
  await page.locator('[data-testid^="hex-bin-"]').first().waitFor();
  await pause(page, 1_200);
  await byTestId(page, "scope-team").click();
  await byTestId(page, "team-select").selectOption("DEN");
  await pause(page, 1_300);
  await byTestId(page, "split-clutch").click();
  await pause(page, 1_200);
  await pinBusiestHex(page);
  await pause(page, 2_300);

  // 4. Live Tonight: Provisional Inspector for 0022600110 + Q4 split (~5.5 s).
  await byTestId(page, "nav-live-tonight").click();
  await byTestId(page, "live-tonight").waitFor();
  const card = byTestId(page, `live-game-card-${FLAGSHIP}`);
  if (!useLiveApi && (await card.waitFor({ timeout: 5_000 }).then(() => true, () => false))) {
    await pause(page, 1_000);
    await card.click();
  } else {
    await pause(page, 800);
    await page.goto(`${baseUrl}/live?game=${FLAGSHIP}`, { waitUntil: "networkidle" });
  }
  await byTestId(page, "live-collapse-banner").waitFor();
  await pause(page, 1_500);
  await byTestId(page, "live-split-q4").click();
  await pause(page, 1_200);
  await page.mouse.wheel(0, 360);
  await pause(page, 1_800);

  const video = page.video();
  await context.close();
  const webm = video ? await video.path() : readdirSync(videoDir).map((f) => join(videoDir, f)).find((f) => f.endsWith(".webm"));
  if (!webm || !existsSync(webm)) throw new Error("Playwright produced no walkthrough video");

  const ffmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 ? "ffmpeg" : null;
  if (!ffmpeg) {
    const fallback = join(TMP_DIR, "clutchcourt-demo.webm");
    renameSync(webm, fallback);
    rmSync(videoDir, { recursive: true, force: true });
    console.warn(`  ! ffmpeg not on PATH; kept WebM at tmp/clutchcourt-demo.webm`);
    return;
  }
  const result = spawnSync(
    ffmpeg,
    ["-y", "-loglevel", "error", "-i", webm, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-crf", "23", "-an", DEMO_MP4],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed with status ${result.status}`);
  rmSync(videoDir, { recursive: true, force: true });
  const bytes = statSync(DEMO_MP4).size;
  if (bytes >= MAX_MP4_BYTES) throw new Error(`tmp/clutchcourt-demo.mp4 is ${(bytes / 1048576).toFixed(2)} MB (limit 5 MB)`);
  console.log(`  ✓ tmp/clutchcourt-demo.mp4 (${(bytes / 1048576).toFixed(2)} MB)`);
}

// ---------- main ----------

async function main(): Promise<void> {
  const server = externalUrl ? null : startPreview();
  const baseUrl = (externalUrl ?? `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
  let browser: Browser | null = null;
  try {
    await waitForServer(baseUrl, server);
    console.log(`Capturing showcase from ${baseUrl} (${useLiveApi ? "live /api/live" : "offline /api/live fixtures"})`);
    browser = await chromium.launch();
    await captureStills(browser, baseUrl);
    await captureOgCard(browser);
    if (!skipVideo) await recordDemo(browser, baseUrl);
  } finally {
    await browser?.close();
    if (server) await stopPreview(server);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
