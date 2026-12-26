import { readFileSync } from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";

/**
 * Slice 2 browser acceptance for the Season Shot Explorer (`/shots`) against the committed revision named in
 * `public/manifest.json`. Expected counts are read from that revision's `baselines.json` and `teams/*.json`.
 */
const readJson = <T>(rel: string): T => JSON.parse(readFileSync(new URL(`../../public/${rel}`, import.meta.url), "utf8")) as T;

interface Bin {
  q: number;
  r: number;
  fga: number;
}
interface Split {
  totalFga: number;
  zones: { zone: string; fga: number }[];
  bins: Bin[];
}
type Splits = Record<"all" | "q4" | "clutch", Split>;

const REVISION = readJson<{ revision: string }>("manifest.json").revision;
const BASELINES = readJson<{
  league: Splits;
  players: { personId: number; playerName: string; teamTricodes: string[] }[];
}>(`revisions/${REVISION}/baselines.json`);
const DEN = readJson<{ splits: Splits; players: { personId: number; splits: Splits }[] }>(`revisions/${REVISION}/teams/DEN.json`);
const DEN_COLLAPSE_GAME = "0022600110";
const MURRAY = 1627750;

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

async function expectSplitView(page: Page, split: Split, minFga = 1): Promise<void> {
  const visible = split.bins.filter((b) => b.fga >= minFga);
  await expect(page.locator('[data-testid^="hex-bin-"]')).toHaveCount(visible.length);
  await expect(page.getByTestId("kpi-total-fga")).toHaveText(String(split.totalFga));
  await expect(page.getByTestId("kpi-visible-hexes")).toHaveText(String(visible.length));
  for (const z of split.zones) await expect(page.getByTestId(`zone-fga-${z.zone}`)).toHaveText(String(z.fga));
}

async function expectPressed(page: Page, ids: readonly string[]): Promise<void> {
  for (const id of ids) await expect(page.getByTestId(id)).toHaveAttribute("aria-pressed", "true");
}

const busiest = (bins: readonly Bin[]) => [...bins].sort((a, b) => b.fga - a.fga || a.r - b.r || a.q - b.q)[0]!;

test.describe("Season Shot Explorer", () => {
  test("nav → League view → Team DEN splits → Player search → hex inspector", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("nav-film-room")).toHaveAttribute("aria-current", "page");
    await page.getByTestId("nav-shot-explorer").click();
    // validateSearch fills in the defaults, so the URL carries the full League state.
    await expect(page).toHaveURL(/\/shots\?scope=league&split=all&metric=pps$/);
    await expect(page.getByTestId("nav-shot-explorer")).toHaveAttribute("aria-current", "page");
    await expect(page.locator("footer")).toContainText("CC BY 4.0");
    await expect(page.getByTestId("active-revision-badge")).toHaveText(`rev ${REVISION}`);

    await expectPressed(page, ["scope-league", "split-all", "metric-pps", "min-fga-1"]);
    await expectSplitView(page, BASELINES.league.all);

    await page.getByTestId("scope-team").click();
    await page.getByTestId("team-select").selectOption("DEN");
    await expect(page).toHaveURL(/scope=team/);
    await expect(page).toHaveURL(/team=DEN/);
    await expectSplitView(page, DEN.splits.all);
    await page.getByTestId("split-q4").click();
    await expectSplitView(page, DEN.splits.q4);
    await page.getByTestId("split-clutch").click();
    await expectSplitView(page, DEN.splits.clutch);
    await page.getByTestId("split-all").click();

    await page.getByTestId("scope-player").click();
    await page.getByTestId("player-search").fill("murray");
    await page.getByTestId(`player-option-${MURRAY}`).click();
    await expect(page.getByTestId("view-title")).toHaveText("Murray · DEN");
    await expect(page).toHaveURL(new RegExp(`player=${MURRAY}`));
    const murray = DEN.players.find((p) => p.personId === MURRAY)!.splits.all;
    await expectSplitView(page, murray);

    const bin = busiest(murray.bins);
    await expect(page.getByTestId("inspector-empty")).toBeVisible();
    await page.getByTestId(`hex-bin-${bin.q}-${bin.r}`).click();
    const inspector = page.getByTestId("hex-inspector");
    await expect(inspector.getByTestId("inspector-fg")).toContainText(`/${bin.fga} (`);
    await expect(inspector.getByTestId("inspector-weight")).toContainText("sample");
    await expect(page.getByTestId(`hex-bin-${bin.q}-${bin.r}`)).toHaveAttribute("aria-pressed", "true");
    await page.mouse.move(0, 0);
    await expect(page.getByTestId("inspector-mode")).toHaveText(`Pinned · hex ${bin.q},${bin.r}`);
    await page.getByTestId(`hex-bin-${bin.q}-${bin.r}`).press("Escape");
    await expect(page.getByTestId("inspector-empty")).toBeVisible();
  });

  test("deep link persists across reload", async ({ page }) => {
    const url = "/shots?scope=team&team=DEN&split=q4&metric=efg&minFga=2";
    await page.goto(url);
    await expectPressed(page, ["scope-team", "split-q4", "metric-efg", "min-fga-2"]);
    await expect(page.getByTestId("team-select")).toHaveValue("DEN");
    await expectSplitView(page, DEN.splits.q4, 2);
    await expect(page.getByTestId("hex-color-legend")).toContainText("+12.5 pp ΔeFG%");

    await page.reload();
    await expectPressed(page, ["scope-team", "split-q4", "metric-efg", "min-fga-2"]);
    await expect(page.getByTestId("team-select")).toHaveValue("DEN");
    await expectSplitView(page, DEN.splits.q4, 2);
    const params = new URL(page.url()).searchParams;
    expect(Object.fromEntries(params)).toEqual({ scope: "team", team: "DEN", split: "q4", metric: "efg", minFga: "2" });
  });

  test("malformed search degrades to the League default with no errors", async ({ page }) => {
    await page.goto("/shots?scope=bogus&team=den&player=1e2&minFga=-5");
    await expectPressed(page, ["scope-league", "split-all", "metric-pps", "min-fga-1"]);
    await expectSplitView(page, BASELINES.league.all);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("unknown team shows an inline alert that resets to League", async ({ page }) => {
    await page.goto("/shots?scope=team&team=BOS");
    await expect(page.getByTestId("unknown-team-alert")).toContainText("BOS");
    await page.getByTestId("reset-to-league").click();
    await expectPressed(page, ["scope-league"]);
    await expectSplitView(page, BASELINES.league.all);
  });

  test("team cross-link opens the Collapse Film Room game", async ({ page }) => {
    await page.goto("/shots?scope=team&team=DEN");
    const link = page.getByTestId(`team-game-link-${DEN_COLLAPSE_GAME}`);
    await expect(link).toContainText("Collapse");
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/game/${DEN_COLLAPSE_GAME}(\\?|$)`));
    await expect(page.getByTestId("film-room")).toBeVisible();
    await expect(page.getByTestId("nav-film-room")).toHaveAttribute("aria-current", "page");
  });
});

test("browses a dense chart with one tab stop and clears a pin without Escape", async ({ page }) => {
  await page.goto("/shots");
  const marks = page.getByTestId("hex-layer").getByRole("button");
  await expect(page.getByTestId("hex-layer").locator('[tabindex="0"]')).toHaveCount(1);
  await marks.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(marks.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(marks.nth(1)).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Clear pin" }).press("Enter");
  await expect(page.getByTestId("inspector-empty")).toBeVisible();
  await expect(page.getByTestId("view-title")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(marks.first()).toBeFocused();
});

test("recovers from an empty hex filter without changing the selected team or split", async ({ page }) => {
  await page.goto("/shots?scope=team&team=DEN&split=q4&metric=pps&minFga=100");
  await expect(page.getByTestId("kpi-visible-hexes")).toHaveText("0");
  await page.getByRole("button", { name: "Show all hexes" }).press("Space");
  await expectPressed(page, ["scope-team", "split-q4", "min-fga-1"]);
  await expect(page.getByTestId("team-select")).toHaveValue("DEN");
  await expectSplitView(page, DEN.splits.q4);
  await expect(page.getByTestId("view-title")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("hex-layer").getByRole("button").first()).toBeFocused();
});

test("player search offers keyboard selection and a direct Tab into the shot map", async ({ page }) => {
  await page.goto("/shots?scope=player");
  const search = page.getByTestId("player-search");
  await search.fill("murray");
  const players = page.getByRole("listbox", { name: "Players" });
  await expect(players.getByRole("option")).toHaveCount(2);
  await expect(players.locator('[tabindex="0"]')).toHaveCount(1);
  await search.press("Tab");
  const first = players.getByRole("option").first();
  await expect(first).toBeFocused();
  for (const modifier of ["Alt", "Control", "Meta", "Shift"]) {
    await page.keyboard.press(`${modifier}+ArrowDown`);
    await expect(first).toBeFocused();
  }
  await first.evaluate((option) => option.addEventListener("keydown", (event: { preventDefault(): void }) => event.preventDefault(), { once: true }));
  await page.keyboard.press("ArrowDown");
  await expect(first).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const second = players.getByRole("option").nth(1);
  await expect(second).toBeFocused();
  await page.keyboard.press("Shift+ArrowUp");
  await expect(second).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(first).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(page.getByRole("button", { name: /Change player/ })).toBeVisible();
  await expect(page.getByTestId("view-title")).toBeFocused();
  await expect(page.getByTestId("hex-layer")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("hex-layer").getByRole("button").first()).toBeFocused();
});
