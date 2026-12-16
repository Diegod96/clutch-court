import { expect, test, type Page } from "@playwright/test";

// Game IDs and dates from the committed revision served by Vite in the E2E suite.
const DEN_NOP = "0022600110";
const HOU_MIN = "0022600181";
const ATL_LAL = "0022600203";
const LAC_MIN = "0022600335";
const ALL_GAMES = [DEN_NOP, LAC_MIN, HOU_MIN, ATL_LAL];

async function expectGames(page: Page, ids: string[]) {
  const rows = page.getByTestId(/^game-row-/);
  await expect(rows).toHaveCount(ids.length);
  await expect.poll(() => rows.evaluateAll((links) => links.map((link) => link.getAttribute("href"))))
    .toEqual(ids.map((id) => `/game/${id}`));
}

test("combines game type, team and inclusive dates in the existing ranked order", async ({ page }) => {
  await page.goto("/");
  await expectGames(page, ALL_GAMES);

  const team = page.getByRole("combobox", { name: "Team" });
  await expect(team.getByRole("option")).toHaveText(["All teams", "ATL", "DEN", "HOU", "LAC", "LAL", "MIN", "NOP"]);
  await team.selectOption("DEN");
  await expectGames(page, [DEN_NOP]);
  await team.selectOption("NOP");
  await expectGames(page, [DEN_NOP]);
  await team.selectOption("MIN");
  await expectGames(page, [LAC_MIN, HOU_MIN]);

  await page.getByRole("button", { name: "Non-Collapse / Control" }).click();
  const start = page.getByLabel("Start date");
  const end = page.getByLabel("End date");
  await start.fill("2026-11-04");
  await end.fill("2026-12-02");
  await expectGames(page, [LAC_MIN, HOU_MIN]);
  await end.fill("2026-12-01");
  await expectGames(page, [HOU_MIN]);
  await end.fill("");
  await expectGames(page, [LAC_MIN, HOU_MIN]);
  await start.fill("2026-11-05");
  await expectGames(page, [LAC_MIN]);

  await page.getByRole("button", { name: "Q4 Collapses" }).click();
  await expectGames(page, []);
  await expect(page.getByRole("status")).toHaveText("Showing 0 of 4 games");
  await expect(page.getByRole("heading", { name: "No games match your filters" })).toBeVisible();
  await page.getByRole("button", { name: "Reset filters" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(team).toHaveValue("");
  await expect(start).toHaveValue("");
  await expect(end).toHaveValue("");
  await expectGames(page, ALL_GAMES);
});

test("restores shared filters on reload and browser Back from a game", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Q4 Collapses" }).click();
  await page.getByRole("combobox", { name: "Team" }).selectOption("DEN");
  await page.getByLabel("End date").fill("2026-10-24");
  await expectGames(page, [DEN_NOP]);
  const sharedUrl = page.url();
  expect(Object.fromEntries(new URL(sharedUrl).searchParams)).toEqual({ filter: "collapse", team: "DEN", to: "2026-10-24" });

  await page.reload();
  await expectGames(page, [DEN_NOP]);
  await page.getByTestId(`game-row-${DEN_NOP}`).click();
  await expect(page.getByTestId("film-room")).toBeVisible();
  await expect(page).toHaveURL((url) =>
    url.pathname === `/game/${DEN_NOP}` && ["filter", "team", "from", "to"].every((key) => !url.searchParams.has(key)),
  );
  await page.goBack();
  await expect(page).toHaveURL(sharedUrl);
  await expectGames(page, [DEN_NOP]);
  await expect(page.getByRole("button", { name: "Q4 Collapses" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("combobox", { name: "Team" })).toHaveValue("DEN");
  await expect(page.getByLabel("End date")).toHaveValue("2026-10-24");
});

test("degrades malformed search values and keeps an unavailable team visible", async ({ page }) => {
  await page.goto("/?filter=surprise&team=DEN&team=MIN&from=2026-02-30&to=not-a-date");
  await expectGames(page, ALL_GAMES);
  await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Start date")).toHaveValue("");
  await expect(page.getByLabel("End date")).toHaveValue("");

  await page.goto("/?team=bos");
  await expectGames(page, []);
  const team = page.getByRole("combobox", { name: "Team" });
  await expect(team).toHaveValue("BOS");
  await expect(team.getByRole("option", { name: "BOS (unavailable)" })).toBeAttached();
  await expect(page.getByRole("heading", { name: "No games match your filters" })).toBeVisible();
});

for (const width of [320, 375]) {
  test(`fits mobile filters, full dates and both sort labels at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await page.route("**/revisions/*/index.json", async (route) => {
      const index = await (await route.fetch()).json();
      const games = Array.from({ length: 369 }, (_, i) => ({
        ...index.games[0], gameId: String(22600001 + i).padStart(10, "0"),
      }));
      await route.fulfill({ json: { ...index, games } });
    });
    await page.goto("/");
    const status = page.getByRole("status");
    await expect(status).toHaveText("Showing 369 of 369 games");
    const start = page.getByLabel("Start date");
    const end = page.getByLabel("End date");
    const sort = page.getByLabel("Sort games");
    for (const field of [page.getByRole("combobox", { name: "Team" }), start, end, sort]) {
      await expect(field).toHaveCSS("font-size", "16px");
      expect((await field.boundingBox())?.height, field.toString()).toBeGreaterThanOrEqual(44);
    }
    for (const order of ["lead", "recent"]) {
      if (order === "recent") {
        await start.fill("2026-10-01");
        await end.fill("2026-12-31");
        await sort.selectOption(order);
      }
      await expect(sort).toHaveValue(order);
      await expect(status).toHaveText("Showing 369 of 369 games");
      for (const field of [start, end, sort]) {
        // Native controls can clip text internally without increasing scrollWidth.
        const { actual, intrinsic } = await field.evaluate((el) => {
          const actual = el.getBoundingClientRect().width;
          el.style.width = "max-content";
          const intrinsic = el.getBoundingClientRect().width;
          el.style.removeProperty("width");
          return { actual, intrinsic };
        });
        expect(actual, field.toString()).toBeGreaterThanOrEqual(intrinsic);
      }
      expect((await status.boundingBox())!.y).toBeGreaterThanOrEqual((await sort.boundingBox())!.y);
      expect(await page.locator("html").evaluate((el) => el.scrollWidth)).toBe(width);
    }
  });
}

test.describe("390px touch layout", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("keeps controls reachable and explains a reversed date range", async ({ page }) => {
    await page.goto("/");
    const team = page.getByRole("combobox", { name: "Team" });
    const start = page.getByLabel("Start date");
    const end = page.getByLabel("End date");
    const reset = page.getByRole("button", { name: "Reset filters" });
    for (const control of [team, start, end, reset, page.getByLabel("Sort games")]) {
      await expect(control).toBeInViewport();
      const bounds = await control.boundingBox();
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.locator("html").evaluate((root) => root.scrollWidth)).toBe(390);

    await team.focus();
    await page.keyboard.press("Tab");
    await expect(start).toBeFocused();
    await team.selectOption("MIN");
    await start.fill("2026-12-02");
    await end.fill("2026-11-04");
    await expect(start).toHaveAccessibleDescription("Start date must be on or before the end date.");
    await expect(end).toHaveAttribute("aria-invalid", "true");
    await expectGames(page, []);
    await expect(page.getByRole("heading", { name: "No games match your filters" })).toBeInViewport();
    expect(await page.locator("html").evaluate((root) => root.scrollWidth)).toBe(390);

    await end.fill("2026-12-02");
    await expect(end).not.toHaveAttribute("aria-invalid");
    await expectGames(page, [LAC_MIN]);
    await reset.tap();
    await expectGames(page, ALL_GAMES);
  });
});

test("newest-first sorting survives reload and the Film Room return link after an edit", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Sort games").selectOption("recent");
  await expectGames(page, [LAC_MIN, ATL_LAL, HOU_MIN, DEN_NOP]);
  await page.getByLabel("Start date").fill("2026-10-24");
  await page.reload();
  await expectGames(page, [LAC_MIN, ATL_LAL, HOU_MIN, DEN_NOP]);
  await expect(page.getByTestId(`game-row-${ATL_LAL}`)).toContainText("ATL never led");
  await page.getByTestId(`game-row-${DEN_NOP}`).click();
  await page.getByTestId("preset-clutch").click();
  await expect(page.getByTestId("preset-clutch")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("link", { name: "← Explorer" }).click();
  await expect(page.getByLabel("Sort games")).toHaveValue("recent");
  await expect(page.getByLabel("Start date")).toHaveValue("2026-10-24");
  await expectGames(page, [LAC_MIN, ATL_LAL, HOU_MIN, DEN_NOP]);
});
