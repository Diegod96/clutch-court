import { readFileSync } from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";
import { normalizeScoreboard } from "../../src/shared/live.js";

/**
 * 390×844 mobile layout gate: every top-level view renders without page/console errors and without
 * document-level horizontal overflow; header nav, the GitHub link and footer attribution stay reachable.
 */
const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error" && !msg.text().includes("favicon")) errors.push(`console.error: ${msg.text()}`);
      });
      await use(errors);
      expect(errors, "no uncaught page errors or console errors").toEqual([]);
    },
    { auto: true },
  ],
});

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const DEN_NOP = "0022600110";

const VIEWS = [
  { path: "/", ready: (p: Page) => p.getByTestId(`game-row-${DEN_NOP}`) },
  { path: `/game/${DEN_NOP}`, ready: (p: Page) => p.getByTestId("film-room") },
  { path: "/shots", ready: (p: Page) => p.getByTestId("shot-explorer") },
  { path: `/live?game=${DEN_NOP}`, ready: (p: Page) => p.getByTestId("live-inspector") },
] as const;

const readFixture = (rel: string): unknown => JSON.parse(readFileSync(new URL(`../../fixtures/live/${rel}`, import.meta.url), "utf8"));

/** `/live` reads only route-mocked `/api/live/*` built from committed fixtures (no cdn.nba.com calls). */
async function mockLiveApi(page: Page): Promise<void> {
  const scoreboard = normalizeScoreboard(readFixture("scoreboard.json"), "2026-12-09T00:00:00.000Z");
  const game = {
    playbyplay: readFixture(`pbp-${DEN_NOP}.json`),
    boxscore: readFixture(`boxscore-${DEN_NOP}.json`),
    fetchedAt: "2026-12-09T00:00:00.000Z",
  };
  await page.route("**/api/live/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const body = pathname === "/api/live/scoreboard" ? scoreboard : pathname === `/api/live/game/${DEN_NOP}` ? game : null;
    return body
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) })
      : route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "game_not_started" }) });
  });
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => {
    const g = globalThis as unknown as { document: { documentElement: { scrollWidth: number } }; innerWidth: number };
    return { scrollWidth: g.document.documentElement.scrollWidth, innerWidth: g.innerWidth };
  });
  expect(scrollWidth, `document scrollWidth ${scrollWidth} vs viewport ${innerWidth}`).toBeLessThanOrEqual(innerWidth + 1);
}

test.describe("Mobile layout · 390×844", () => {
  test.beforeEach(async ({ page }) => {
    await mockLiveApi(page);
  });

  for (const view of VIEWS) {
    test(`${view.path} renders cleanly with no horizontal overflow`, async ({ page }) => {
      await page.goto(view.path);
      await expect(view.ready(page)).toBeVisible();
      await expectNoHorizontalOverflow(page);

      const nav = page.getByRole("navigation", { name: "Primary" });
      await expect(nav.getByTestId("nav-film-room")).toBeVisible();
      await expect(nav.getByTestId("nav-film-room")).toHaveText("Collapse Explorer");
      await expect(nav.getByTestId("nav-shot-explorer")).toBeVisible();
      await expect(nav.getByTestId("nav-shot-explorer").getByText("Season Shots", { exact: true })).toBeVisible();
      await expect(nav.getByTestId("nav-shot-explorer").getByText("Season Shot Explorer", { exact: true })).toBeHidden();
      await expect(nav.getByTestId("nav-live-tonight")).toBeVisible();
      await expect(nav.getByTestId("nav-live-tonight").getByText("Live", { exact: true })).toBeVisible();
      await expect(nav.getByTestId("nav-live-tonight").getByText("Live Tonight", { exact: true })).toBeHidden();
      await expect(page.getByTestId("active-revision-badge")).toBeHidden();

      const github = page.getByTestId("header-github-link");
      await expect(github).toBeVisible();
      await expect(github).toBeInViewport();
      await expect(github).toHaveAttribute("href", "https://github.com/Diegod96/clutch-court");
      await expect(github).toHaveAttribute("target", "_blank");

      const footer = page.getByRole("contentinfo");
      await footer.scrollIntoViewIfNeeded();
      await expect(footer).toContainText("SportsDataverse hoopR-nba-stats-data, CC BY 4.0");
      await expect(footer.getByTestId("footer-data-link")).toBeVisible();
      await expect(footer.getByTestId("footer-data-link")).toHaveAttribute("href", "https://github.com/sportsdataverse/sportsdataverse-data");
      await expect(footer.getByTestId("footer-license-link")).toBeVisible();
      await expect(footer.getByTestId("footer-license-link")).toHaveAttribute("href", "https://creativecommons.org/licenses/by/4.0/");
      await expect(footer.getByTestId("footer-github-link")).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });
  }

  test("Film Room timeline scrolls inside its own container and drags accurately at 390px", async ({ page }) => {
    await page.goto(`/game/${DEN_NOP}`);
    await expect(page.getByTestId("film-room")).toBeVisible();
    const scroller = page.getByTestId("timeline-scroll");
    await expect(scroller).toBeVisible();
    const { scrollWidth, clientWidth } = await scroller.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(scrollWidth).toBeGreaterThan(clientWidth);
    await expect(page.getByText("Swipe timeline →")).toBeVisible();

    const startHandle = page.getByTestId("range-handle-start");
    const beforeIdx = Number(await startHandle.getAttribute("data-play-index"));
    // Scroll container partway before dragging so stale pre-scroll rect bugs are exposed
    await scroller.evaluate((el) => {
      el.scrollLeft = 40;
    });
    const scrollBefore = await scroller.evaluate((el) => el.scrollLeft);
    const box = await startHandle.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 80, cy, { steps: 5 });
      await page.mouse.up();
    }
    const scrollAfter = await scroller.evaluate((el) => el.scrollLeft);
    expect(scrollAfter).toBe(scrollBefore);
    const afterIdx = Number(await startHandle.getAttribute("data-play-index"));
    expect(afterIdx).toBeGreaterThan(beforeIdx);
    await expectNoHorizontalOverflow(page);
  });

  test("Shot Explorer zone breakdown scrolls inside its own container at 390px", async ({ page }) => {
    await page.goto("/shots");
    await expect(page.getByTestId("shot-explorer")).toBeVisible();
    const scroller = page.getByTestId("zone-breakdown-scroll");
    await expect(scroller).toBeVisible();
    const { scrollWidth, clientWidth } = await scroller.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(scrollWidth).toBeGreaterThan(clientWidth);
    await expectNoHorizontalOverflow(page);
  });
});

test("320px touch layout keeps games in reach and jumps to cited plays without losing the selection", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await mockLiveApi(page);
  await page.goto("/");
  const first = page.getByTestId(`game-row-${DEN_NOP}`);
  await expect(first).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalOverflow(page);
  await first.tap();
  await page.getByRole("button", { name: "Findings ↓" }).tap();
  await expect(page.locator("#Findings")).toBeFocused();
  const citation = page.getByTestId("claim-card-rim_share_drop").getByTestId("citation-chip-540");
  await citation.tap();
  await expect(citation).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("active-citation")).toContainText("#540 · Q4 10:20");
  await page.getByRole("button", { name: "Plays ↓" }).tap();
  await expect(page.getByTestId("play-row-540")).toBeInViewport();
  await expectNoHorizontalOverflow(page);
  await page.getByTestId("nav-shot-explorer").tap();
  await expect(page.getByTestId("hexbin-court")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.goto(`/live?game=${DEN_NOP}`);
  await expect(page.getByTestId("live-inspector")).toBeVisible();
  const margin = page.getByTestId("live-margin-scroll");
  await expect(margin.getByText("OT", { exact: true })).toBeVisible();
  expect(await margin.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expectNoHorizontalOverflow(page);
});
