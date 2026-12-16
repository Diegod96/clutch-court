// From a clean checkout: `pnpm build && pnpm bake --fixtures --no-ai --out=dist && pnpm showcase:capture`.
// Capture options: `pnpm showcase:capture [--url <baseUrl>] [--live-api] [--no-video]`.
//
// - Serves the built `dist/` with `vite preview` on 127.0.0.1:4179 (unless --url is given) and stops it in `finally`.
// - Route-mocks every `/api/live/*` call from the committed `fixtures/live/` files (unless --live-api), so the run is
//   fully offline and deterministic even on NBA off-days. Requests to cdn.nba.com / stats.nba.com are always aborted.
// - Writes 1440px-wide @2x stills to docs/media/, a 1200×630 Open Graph card to public/og-card.png, and a ~20 s
//   1600×900 walkthrough to tmp/clutchcourt-demo.mp4 (transcoded with ffmpeg when it is on PATH; tmp/ is gitignored).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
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

/** Keep the section just below the sticky navigation. */
async function frame(page: Page, section: Locator, top = 80): Promise<void> {
  const box = await section.boundingBox();
  if (!box) throw new Error(`Missing section: ${section}`);
  await page.evaluate((top) => {
    const win = globalThis as unknown as { scrollBy(options: { top: number; behavior: string }): void };
    win.scrollBy({ top, behavior: "smooth" });
  }, box.y - top);
  await pause(page, 650);
}

async function openExplorer(page: Page): Promise<Locator> {
  await page.goto("/");
  const flagship = byTestId(page, `game-row-${FLAGSHIP}`);
  await expect(flagship).toContainText(/NOP 135.*DEN 141.*NOP led by 19/);
  await settle(page);
  return flagship;
}

async function showEvidence(page: Page, video: boolean): Promise<void> {
  await byTestId(page, "timeline-scroll").waitFor();
  await expect(
    page.getByRole("heading", { name: "Deterministic Collapse Findings" }),
    "Use a bake without scripted diagnoses in dist/",
  ).toBeVisible();
  if (video) await pause(page, 2_600);
  await frame(page, page.locator("#Shots"));
  const claim = byTestId(page, "claim-card-rim_share_drop");
  await claim.getByText("Rim pressure dried up", { exact: true }).click();
  if (video) await pause(page, 1_800);
  await claim.getByTestId("citation-chip-551").click();
  await expect(byTestId(page, "active-citation")).toContainText(/#551 · Q4 9:37.*MISS Queen/);
  await expect(byTestId(page, "selected-shot")).toContainText("#551 · Q4 9:37 · Queen · Missed");
  await expect(byTestId(page, "shot-marker-551")).toHaveAttribute("aria-pressed", "true");
  if (video) await pause(page, 2_600);
}

async function openClutchMap(page: Page): Promise<void> {
  await page.goto("/shots?scope=team&team=DEN&split=clutch");
  await byTestId(page, "hexbin-court").waitFor();
  await expect(byTestId(page, "view-title")).toContainText("DEN");
  await expect(byTestId(page, "split-clutch")).toHaveAttribute("aria-pressed", "true");
  await frame(page, byTestId(page, "view-title"));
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
  await page.mouse.move(0, 0);
  await expect(byTestId(page, "inspector-mode")).toContainText("Pinned");
  await expect(byTestId(page, "inspector-fg")).toContainText(`/${bestFga} (`);
}

async function openLive(page: Page): Promise<void> {
  await page.goto(`/live?game=${FLAGSHIP}`);
  await byTestId(page, "live-collapse-banner").waitFor();
  await byTestId(page, "live-shot-chart").waitFor();
  if (!useLiveApi) {
    await page.addStyleTag({ content: `
      [data-testid="active-revision-badge"]::before {
        content: "Archived game sample"; margin-right: 16px; padding: 4px 10px;
        border: 1px solid #b96b36; border-radius: 999px; color: #ffb475;
        background: #2d1e15; font: 600 13px/1.3 system-ui;
      }
      [data-testid="active-revision-badge"] { align-items: center; }
    ` });
  }
  await settle(page);
  await frame(page, byTestId(page, "live-inspector"));
}

async function showQ4(page: Page): Promise<void> {
  await byTestId(page, "live-split-q4").click();
  await expect(byTestId(page, "live-shot-chart")).toContainText("· Q4 ·");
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

  const flagship = await openExplorer(page);
  await shot("collapse-explorer.png");

  await flagship.click();
  await showEvidence(page, false);
  await settle(page);
  await shot("film-room.png");

  await openClutchMap(page);
  await pinBusiestHex(page);
  await settle(page);
  await shot("hexbin-explorer.png");

  await openLive(page);
  await showQ4(page);
  // Keep the inspector header and end the still in the gap before the player table.
  const zones = await byTestId(page, "live-zone-breakdown").boundingBox();
  if (!zones) throw new Error("Missing live zone breakdown");
  await page.setViewportSize({ width: 1440, height: Math.ceil(zones.y + zones.height) + 6 });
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
  const size = { width: 1600, height: 900 };
  const context = await browser.newContext({ baseURL: baseUrl, viewport: size, colorScheme: "dark" });
  await installRoutes(context);
  const page = await context.newPage();
  const ffmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
  // Cut between loaded views so navigation and data loading never flash over the charts.
  const film = join(videoDir, "film.webm");
  const shots = join(videoDir, "shots.webm");
  const live = join(videoDir, "live.webm");
  const start = (path: string) => page.screencast.start({ path, size, quality: 95, fps: 30 });

  const flagship = await openExplorer(page);
  await start(ffmpeg ? film : join(TMP_DIR, "clutchcourt-demo.webm"));
  await pause(page, 1_800);
  await flagship.hover();
  await pause(page, 800);
  await flagship.click();
  await showEvidence(page, true);
  if (ffmpeg) await page.screencast.stop();

  await openClutchMap(page);
  if (ffmpeg) await start(shots);
  await pause(page, 1_600);
  await pinBusiestHex(page);
  await pause(page, 2_800);
  if (ffmpeg) await page.screencast.stop();

  await openLive(page);
  if (ffmpeg) await start(live);
  await pause(page, 1_600);
  await showQ4(page);
  await frame(page, byTestId(page, "live-margin-chart"), 70);
  await pause(page, 2_800);
  await page.screencast.stop();
  await context.close();

  if (!ffmpeg) {
    console.warn("  ! ffmpeg not on PATH; kept WebM at tmp/clutchcourt-demo.webm");
    return;
  }
  const result = spawnSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-i", film, "-i", shots, "-i", live, "-filter_complex", "concat=n=3:v=1:a=0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-crf", "18", "-an", DEMO_MP4],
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
