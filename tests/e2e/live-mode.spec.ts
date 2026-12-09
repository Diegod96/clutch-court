import { readFileSync } from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";
import { buildProvisionalGameAnalysis, extractRecentScheduleGames, normalizeScoreboard } from "../../src/shared/live.js";

/**
 * Slice 3 browser acceptance for `/live` (Live Tonight). Every `/api/live/*` call is route-mocked from the committed
 * `fixtures/live/` files, so the run makes zero live network calls to cdn.nba.com.
 */
const readJson = (rel: string): unknown => JSON.parse(readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8"));

const FETCHED_AT = "2026-12-09T00:00:00.000Z";
const DEN_NOP = "0022600110";
const PBP = readJson(`fixtures/live/pbp-${DEN_NOP}.json`);
const BOX = readJson(`fixtures/live/boxscore-${DEN_NOP}.json`);
const SCOREBOARD = normalizeScoreboard(readJson("fixtures/live/scoreboard.json"), FETCHED_AT);
const RECENT = extractRecentScheduleGames(readJson("fixtures/live/recent-schedule.json"), 2, FETCHED_AT);
const EXPECTED = buildProvisionalGameAnalysis(PBP, BOX);

const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);

const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg) => {
        // Chromium logs mocked 404/502 API responses as "Failed to load resource"; those are expected network states.
        if (msg.type() === "error" && !msg.text().includes("favicon") && !msg.text().includes("Failed to load resource")) {
          errors.push(`console.error: ${msg.text()}`);
        }
      });
      await use(errors);
      expect(errors, "no uncaught page errors or console errors").toEqual([]);
    },
    { auto: true },
  ],
});

interface LiveMocks {
  scoreboard?: { status: number; body: unknown };
}

async function mockLiveApi(page: Page, mocks: LiveMocks = {}): Promise<string[]> {
  const calls: string[] = [];
  await page.route("**/api/live/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    calls.push(pathname);
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/api/live/scoreboard") {
      const sb = mocks.scoreboard ?? { status: 200, body: SCOREBOARD };
      return reply(sb.status, sb.body);
    }
    if (pathname === "/api/live/recent") return reply(200, RECENT);
    if (pathname === `/api/live/game/${DEN_NOP}`) return reply(200, { playbyplay: PBP, boxscore: BOX, fetchedAt: FETCHED_AT });
    if (pathname.startsWith("/api/live/game/")) return reply(404, { error: "game_not_started" });
    return reply(404, { error: "not_found" });
  });
  // Belt and braces: anything else leaving for the NBA CDN or stats.nba.com fails the test.
  await page.route(/(cdn\.nba\.com|stats\.nba\.com)/, (route) => {
    calls.push(`BLOCKED ${route.request().url()}`);
    return route.abort();
  });
  return calls;
}

test.describe("Live Tonight (/live)", () => {
  test("header nav → select 0022600110 → collapse banner, timeline, shot chart, split/team switches, deep link", async ({ page }) => {
    const calls = await mockLiveApi(page);
    await page.goto("/");
    await page.getByTestId("nav-live-tonight").click();
    await expect(page).toHaveURL(/\/live$/);
    await expect(page.getByTestId("live-scoreboard")).toBeVisible();
    await expect(page.getByTestId("live-provisional-badge")).toHaveText("Provisional · NBA Live CDN");

    await page.getByTestId(`live-game-card-${DEN_NOP}`).click();
    await expect(page).toHaveURL(new RegExp(`game=${DEN_NOP}`));
    const banner = page.getByTestId("live-collapse-banner");
    await expect(banner).toHaveAttribute("data-status", "provisional_collapse");
    await expect(banner).toContainText(`NOP led by ${EXPECTED.collapse.peakLead} in Q4`);
    await expect(page.getByTestId("live-margin-chart")).toBeVisible();
    await expect(page.getByTestId("live-shot-chart")).toBeVisible();
    await expect(page.getByTestId("live-team-away")).toHaveAttribute("aria-pressed", "true");

    const kpiFg = page.getByTestId("live-kpi-fg");
    await expect(kpiFg).toHaveText(pct(EXPECTED.awayTeam.splits.all.fgPct));
    await page.getByTestId("live-split-q4").click();
    await expect(kpiFg).toHaveText(pct(EXPECTED.awayTeam.splits.q4.fgPct));
    await page.getByTestId("live-split-clutch").click();
    await expect(kpiFg).toHaveText(pct(EXPECTED.awayTeam.splits.clutch.fgPct));

    await page.getByTestId("live-team-home").click();
    await expect(page.getByTestId("live-team-home")).toContainText("DEN");
    await expect(kpiFg).toHaveText(pct(EXPECTED.homeTeam.splits.clutch.fgPct));
    await page.getByTestId("live-team-away").click();
    await expect(kpiFg).toHaveText(pct(EXPECTED.awayTeam.splits.clutch.fgPct));
    await expect(page).toHaveURL(new RegExp(`game=${DEN_NOP}.*split=clutch|split=clutch.*game=${DEN_NOP}`));

    await page.reload();
    await expect(page.getByTestId("live-collapse-banner")).toHaveAttribute("data-status", "provisional_collapse");
    await expect(page.getByTestId("live-split-clutch")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("live-kpi-fg")).toHaveText(pct(EXPECTED.awayTeam.splits.clutch.fgPct));
    expect(calls.filter((c) => c.startsWith("BLOCKED"))).toEqual([]);
  });

  test("off-day empty scoreboard falls back to recent games automatically", async ({ page }) => {
    const calls = await mockLiveApi(page, {
      scoreboard: { status: 200, body: { ...SCOREBOARD, games: [], gameDate: "2026-12-09" } },
    });
    await page.goto("/live");
    await expect(page.getByTestId("live-offday-banner")).toContainText("No NBA games scheduled today");
    for (const g of RECENT.games) await expect(page.getByTestId(`live-game-card-${g.gameId}`)).toBeVisible();
    expect(calls).toContain("/api/live/recent");
    expect(calls.filter((c) => c.startsWith("BLOCKED"))).toEqual([]);
  });

  test("upstream 502 renders a graceful error alert", async ({ page }) => {
    await mockLiveApi(page, { scoreboard: { status: 502, body: { error: "upstream_unavailable", status: 503 } } });
    await page.goto("/live");
    const alert = page.getByTestId("live-error");
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute("role", "alert");
    await expect(page.getByTestId("live-retry")).toBeVisible();
    await expect(page.getByTestId("live-error-home")).toHaveAttribute("href", "/");
  });
});
