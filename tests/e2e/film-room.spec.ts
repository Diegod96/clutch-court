import { readFileSync } from "node:fs";
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { type GameBundle, GameBundleSchema, type Provider } from "../../src/shared/schemas.js";

/**
 * Gate 3: Dense-Q4 browser acceptance against the committed DuckDB revision named in `public/manifest.json`
 * (regenerate with `pnpm fixtures:web`). Every golden below was read from `public/revisions/<revision>/games/*.json`
 * and is pinned literally.
 */
const REVISION = (JSON.parse(readFileSync(new URL("../../public/manifest.json", import.meta.url), "utf8")) as { revision: string }).revision;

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

const DEN_NOP = "0022600110";
const INDEX_GAME_IDS = ["0022600110", "0022600335", "0022600181", "0022600203"] as const;

async function useFilmRoomBundle(page: Page, transform: (bundle: GameBundle) => GameBundle, gameId = DEN_NOP): Promise<void> {
  const path = `/revisions/${REVISION}/games/${gameId}.json`;
  const bundle = GameBundleSchema.parse(JSON.parse(readFileSync(new URL(`../../public${path}`, import.meta.url), "utf8")));
  const response = GameBundleSchema.parse(transform(bundle));
  await page.route(`**${path}`, (route) => route.fulfill({ json: response }));
}

const usePublishedProviders = (page: Page, providers: readonly Provider[]) =>
  useFilmRoomBundle(page, (bundle) => ({
    ...bundle,
    diagnoses: bundle.diagnoses.filter(({ provider }) => providers.includes(provider)),
  }));

type Zone = "rim" | "non_rim_paint" | "midrange" | "corner_3" | "above_break_3";
type ZoneGolden = Record<Zone, string>;
const CHIP_LABEL: Record<Zone, string> = {
  rim: "Rim",
  non_rim_paint: "Paint",
  midrange: "Mid",
  corner_3: "C3",
  above_break_3: "AB3",
};

// NOP (collapse loser) shots in the Collapse Window #530–#807 (Q4 11:09 → OT 0:00); peak-creating basket is #528.
const COLLAPSE_ZONES: ZoneGolden = { rim: "0/4", non_rim_paint: "2/10", midrange: "1/3", corner_3: "0/2", above_break_3: "1/7" };
const COLLAPSE_SHOTS = [
  534, 540, 551, 556, 567, 590, 597, 604, 611, 614, 629, 644, 647, 651, 688, 713, 722, 727, 731, 733, 752, 760, 771, 789,
  803, 805,
];

// Q4 10:10 tied-clock group (folded order): #543, #546, #547, #545, #548. Start handle at #543 → #543–#807.
const AFTER_START_ZONES: ZoneGolden = { rim: "0/4", non_rim_paint: "2/10", midrange: "1/3", corner_3: "0/2", above_break_3: "1/5" };
const AFTER_START_SHOTS = [
  551, 556, 567, 590, 597, 604, 611, 614, 629, 644, 647, 651, 688, 713, 722, 727, 731, 733, 752, 760, 771, 789, 803, 805,
];

// Q4 0:16.8 tied-clock group (folded order): #695, #697, #698, #699, #702, #700, #703, #705. End handle snaps to #705.
const DENSE_RANGE = "543-705";
const DENSE_ZONES: ZoneGolden = { rim: "0/0", non_rim_paint: "1/7", midrange: "1/2", corner_3: "0/0", above_break_3: "1/4" };
const DENSE_SHOTS = [551, 556, 567, 590, 597, 604, 611, 614, 629, 644, 647, 651, 688];
const DENSE_PLAY_COUNT = 119;
const DENSE_PLAYS_HEAD = [543, 546, 547, 545, 548, 549, 550, 551, 552, 553];
const DENSE_PLAYS_TAIL = [702, 700, 703, 705];
const COLLAPSE_PLAY_COUNT = 208;
/** Shift+ArrowLeft presses that walk the end handle from #807 (OT 0:00) back to the Q4 0:16.8 group. */
const END_SHIFT_LEFT_STEPS = 33;

// ---------- helpers ----------

async function expectSearch(page: Page, expected: Record<string, string | null>): Promise<void> {
  await expect
    .poll(() => {
      const params = new URL(page.url()).searchParams;
      return Object.fromEntries(Object.keys(expected).map((k) => [k, params.get(k)]));
    })
    .toEqual(expected);
}

async function expectZoneChips(page: Page, golden: ZoneGolden): Promise<void> {
  for (const zone of Object.keys(CHIP_LABEL) as Zone[]) {
    await expect(page.getByTestId(`zone-chip-${zone}`)).toHaveText(`${CHIP_LABEL[zone]} ${golden[zone]}`);
  }
}

async function testIdNumbers(locator: Locator, prefix: string): Promise<number[]> {
  const out: number[] = [];
  for (const el of await locator.all()) {
    const id = await el.getAttribute("data-testid");
    out.push(Number((id ?? "").slice(prefix.length)));
  }
  return out;
}

async function expectShotMarkers(page: Page, golden: readonly number[]): Promise<void> {
  const markers = page.locator('[data-testid^="shot-marker-"]');
  await expect(markers).toHaveCount(golden.length);
  const ids = await testIdNumbers(markers, "shot-marker-");
  expect([...ids].sort((a, b) => a - b)).toEqual(golden);
}

async function expectRange(page: Page, start: number, end: number): Promise<void> {
  await expect(page.getByTestId("range-handle-start")).toHaveAttribute("aria-valuenow", String(start));
  await expect(page.getByTestId("range-handle-end")).toHaveAttribute("aria-valuenow", String(end));
  await expectSearch(page, { range: `${start}-${end}` });
}

/** Presses a key on a slider handle and waits for the step to land (each step re-renders through the router). */
async function pressAndExpect(handle: Locator, key: string, expected: number): Promise<void> {
  await handle.press(key);
  await expect(handle).toHaveAttribute("aria-valuenow", String(expected));
}

async function handleCenterX(handle: Locator): Promise<number> {
  const box = await handle.boundingBox();
  if (!box) throw new Error("range handle has no bounding box");
  return box.x + box.width / 2;
}

async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0));
}

interface ProbeGlobal {
  addEventListener(type: string, cb: () => void, options?: { capture?: boolean }): void;
  __ccPointerMoveMs?: number[];
  __ccPointerMoveT0?: number | null;
}

/** Times every `pointermove` from window capture (before React's root listener) to window bubble (after it). */
async function installPointerMoveProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const g = globalThis as unknown as ProbeGlobal;
    g.__ccPointerMoveMs = [];
    g.__ccPointerMoveT0 = null;
    if ((g as { __ccProbeInstalled?: boolean }).__ccProbeInstalled) return;
    (g as { __ccProbeInstalled?: boolean }).__ccProbeInstalled = true;
    g.addEventListener(
      "pointermove",
      () => {
        g.__ccPointerMoveT0 = performance.now();
      },
      { capture: true },
    );
    g.addEventListener("pointermove", () => {
      if (g.__ccPointerMoveT0 != null) g.__ccPointerMoveMs?.push(performance.now() - g.__ccPointerMoveT0);
      g.__ccPointerMoveT0 = null;
    });
  });
}

async function readPointerMoveDurations(page: Page): Promise<number[]> {
  return page.evaluate(() => [...((globalThis as unknown as ProbeGlobal).__ccPointerMoveMs ?? [])]);
}

function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

async function dragHandleTo(page: Page, handle: Locator, targetX: number, steps: number): Promise<void> {
  await handle.scrollIntoViewIfNeeded();
  const box = await handle.boundingBox();
  if (!box) throw new Error("range handle has no bounding box");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(targetX, y, { steps });
  await page.mouse.up();
}

async function claimCardIds(page: Page): Promise<string[]> {
  const ids = await testIdNumbersRaw(page.locator('[data-testid^="claim-card-"]'));
  return ids.map((id) => id.slice("claim-card-".length));
}

async function testIdNumbersRaw(locator: Locator): Promise<string[]> {
  const out: string[] = [];
  for (const el of await locator.all()) out.push((await el.getAttribute("data-testid")) ?? "");
  return out;
}

/** Calculated metric for each finding. */
async function metricBadges(page: Page): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of await claimCardIds(page)) {
    const badge = page.getByTestId(`claim-card-${id}`).getByTestId("finding-metric");
    out[id] = (await badge.textContent()) ?? "";
  }
  return out;
}

async function openFilmRoom(page: Page, query = ""): Promise<void> {
  await page.goto(`/game/${DEN_NOP}${query}`);
  await expect(page.getByTestId("film-room")).toBeVisible();
}

// ---------- specs ----------

test.describe("Gate 3 · Film Room dense-Q4 acceptance", () => {
  test("Collapse Explorer → Film Room with CC BY 4.0 footer and pinned Collapse Window goldens", async ({ page }) => {
    await page.goto("/");
    for (const id of INDEX_GAME_IDS) await expect(page.getByTestId(`game-row-${id}`)).toBeVisible();
    await expect(page.locator('[data-testid^="game-row-"]')).toHaveCount(4);
    await expect(page.locator("footer")).toContainText("SportsDataverse hoopR-nba-stats-data, CC BY 4.0");
    await expect(page.getByTestId("active-revision-badge")).toHaveText(`rev ${REVISION}`);

    await page.getByTestId(`game-row-${DEN_NOP}`).click();
    await expect(page).toHaveURL(new RegExp(`/game/${DEN_NOP}(\\?|$)`));
    await expect(page.getByTestId("film-room")).toBeVisible();
    await expect(page.getByTestId("matchup-pill")).toHaveText("NOP 135 @ DEN 141 (FINAL)");

    await expect(page.getByTestId("range-handle-start")).toHaveAttribute("aria-valuenow", "530");
    await expect(page.getByTestId("range-handle-end")).toHaveAttribute("aria-valuenow", "807");
    await expect(page.getByTestId("preset-collapse")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("diagnosis-scope-pill")).toBeVisible();
    await expect(page.locator('[data-testid^="claim-card-"]')).toHaveCount(4);
    await expectZoneChips(page, COLLAPSE_ZONES);
    await expectShotMarkers(page, COLLAPSE_SHOTS);
    await expect(page.getByTestId("play-list").getByRole("option")).toHaveCount(COLLAPSE_PLAY_COUNT);
  });

  test("dense-Q4 tied clocks: keyboard steps ≡ pointer drag snaps, deep-link reload, pointermove p95", async ({ page }) => {
    await openFilmRoom(page);
    const start = page.getByTestId("range-handle-start");
    const end = page.getByTestId("range-handle-end");
    await expect(start).toHaveAttribute("role", "slider");
    await expect(end).toHaveAttribute("role", "slider");
    await expect(start).toHaveAttribute("aria-valuenow", "530");

    // --- Keyboard: start handle walks clock groups (Shift) and single events (plain arrows). ---
    await start.focus();
    for (const modifier of ["altKey", "ctrlKey", "metaKey"]) {
      await start.dispatchEvent("keydown", { key: "ArrowRight", [modifier]: true });
      await expect(start).toHaveAttribute("aria-valuenow", "530");
    }
    await pressAndExpect(start, "Shift+ArrowRight", 532); // Q4 11:04 group [532] (from the 11:09 group [530, 531])
    await pressAndExpect(start, "Shift+ArrowRight", 534); // Q4 10:43 group [534, 535]
    await pressAndExpect(start, "Shift+ArrowRight", 536); // Q4 10:34 group [536, 538, 539]
    await pressAndExpect(start, "Shift+ArrowRight", 540); // Q4 10:20 group [540, 541]
    await pressAndExpect(start, "Shift+ArrowRight", 543); // Q4 10:10 dense group, first event
    await expectSearch(page, { range: "543-807" });
    await pressAndExpect(start, "ArrowRight", 546);
    await expectSearch(page, { range: "546-807" });
    await pressAndExpect(start, "ArrowRight", 547);
    await pressAndExpect(start, "ArrowLeft", 546);
    await pressAndExpect(start, "ArrowLeft", 543);
    await expectRange(page, 543, 807);
    await expectZoneChips(page, AFTER_START_ZONES);
    await expectShotMarkers(page, AFTER_START_SHOTS);

    // --- Keyboard: end handle walks back 33 clock groups to the Q4 0:16.8 group and lands on its last event. ---
    await end.focus();
    for (let i = 0; i < END_SHIFT_LEFT_STEPS; i++) {
      const before = await end.getAttribute("aria-valuenow");
      await end.press("Shift+ArrowLeft");
      await expect(end).not.toHaveAttribute("aria-valuenow", before ?? "");
    }
    await expect(end).toHaveAttribute("aria-valuenow", "705");
    await expectRange(page, 543, 705);
    const keyboardRange = new URL(page.url()).searchParams.get("range");
    expect(keyboardRange).toBe(DENSE_RANGE);

    await scrollToTop(page);
    const startTargetX = await handleCenterX(start);
    const endTargetX = await handleCenterX(end);

    // --- Pointer: reset to Full Q4 and drag both handles smoothly across Q4. ---
    await page.getByTestId("preset-full-q4").click();
    await expectRange(page, 523, 807);
    await scrollToTop(page);
    await installPointerMoveProbe(page);

    await dragHandleTo(page, start, startTargetX, 30);
    await expect(start).toHaveAttribute("aria-valuenow", "543"); // first event of the 10:10 group, not #546/#547/#545/#548
    await dragHandleTo(page, end, endTargetX, 40);
    await expect(end).toHaveAttribute("aria-valuenow", "705"); // last event of the 0:16.8 group, not #695
    await expectSearch(page, { range: keyboardRange });

    const durations = await readPointerMoveDurations(page);
    expect(durations.length).toBeGreaterThan(20);
    const pointerP95 = p95(durations);
    console.log(`[gate3] pointermove handler p95 = ${pointerP95.toFixed(3)} ms over ${durations.length} events`);
    test.info().annotations.push({ type: "pointermove-p95-ms", description: pointerP95.toFixed(3) });
    if (!process.env.CI) expect(pointerP95).toBeLessThan(8);

    // --- Golden state at the shared range, then deep-link reload. ---
    await page.getByTestId("play-row-546").click();
    await expectSearch(page, { range: DENSE_RANGE, play: "546", provider: "anthropic" });

    const assertDenseGoldens = async () => {
      await expectRange(page, 543, 705);
      await expect(page.getByTestId("play-row-546")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("timeline-needle")).toContainText("#546");
      await expectZoneChips(page, DENSE_ZONES);
      await expectShotMarkers(page, DENSE_SHOTS);
      const rows = page.getByTestId("play-list").getByRole("option");
      await expect(rows).toHaveCount(DENSE_PLAY_COUNT);
      const playIds = await testIdNumbers(rows, "play-row-");
      expect(playIds.slice(0, DENSE_PLAYS_HEAD.length)).toEqual(DENSE_PLAYS_HEAD);
      expect(playIds.slice(-DENSE_PLAYS_TAIL.length)).toEqual(DENSE_PLAYS_TAIL);
    };
    await assertDenseGoldens();

    const deepLink = page.url();
    await page.reload();
    await expect(page.getByTestId("film-room")).toBeVisible();
    expect(page.url()).toBe(deepLink);
    await assertDenseGoldens();
    await expectSearch(page, { range: DENSE_RANGE, play: "546", provider: "anthropic" });
  });

  test("j/k vim-order stepping moves the active play row", async ({ page }) => {
    await openFilmRoom(page);
    // Default active play is the first rim_share_drop citation, #534 (row 4 of the Collapse Window #530–#807).
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("play-row-534").focus();

    await page.keyboard.press("j");
    await expect(page.getByTestId("play-row-535")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("j");
    await expect(page.getByTestId("play-row-536")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "false");
    await expectSearch(page, { play: "536" });

    await page.keyboard.press("k");
    await expect(page.getByTestId("play-row-535")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("play-row-536")).toHaveAttribute("aria-selected", "false");
    await expectSearch(page, { play: "535" });
    await expect(page.getByTestId("play-list").locator('[aria-selected="true"]')).toHaveCount(1);
  });

  for (const width of [320, 390]) {
    test(`reveals the selected clutch play and the return citation at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openFilmRoom(page, "?play=540");
      const port = page.getByTestId("timeline-scroll");
      const pillVisible = () => port.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const pill = el.querySelector('[data-testid="timeline-needle"] rect')!.getBoundingClientRect();
        return pill.left >= box.left && pill.right <= box.right;
      });
      const preset = page.getByTestId("preset-clutch");
      await preset.press("Enter");
      await expectRange(page, 661, 801);
      await expect(preset).toBeFocused();
      await expect(page.getByTestId("timeline-needle")).toContainText("#688");
      await expect.poll(pillVisible).toBe(true);
      await expect(page.getByRole("heading", { name: "NOP shot chart · 10 FGA" })).toBeVisible();
      await page.getByTestId("claim-card-rim_share_drop").getByTestId("citation-chip-540").click();
      await expect(page.getByTestId("timeline-needle")).toContainText("#540");
      await expect.poll(pillVisible).toBe(true);
    });
  }

  test("citation chip outside the brush expands the range (expandRangeForCitation)", async ({ page }) => {
    await openFilmRoom(page);
    await page.getByTestId("preset-clutch").click();
    await expectRange(page, 661, 801);
    await expect(page.getByTestId("play-row-534")).toHaveCount(0);

    await page.getByTestId("claim-card-rim_share_drop").getByTestId("citation-chip-534").click();
    const notice = page.getByTestId("expanded-window-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("#534");
    await expectSearch(page, { play: "534", range: "530-807", claim: "rim_share_drop" });
    await expectRange(page, 530, 807);
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");
  });

  test("Claude ↔ GPT tab switch reorders claims, keeps server metric badges, survives reload", async ({ page }) => {
    await openFilmRoom(page);
    const claudeTab = page.getByRole("tab", { name: /Claude/i });
    const gptTab = page.getByRole("tab", { name: /GPT/i });
    await expect(claudeTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Scripted example · Claude")).toBeVisible();
    await expect(page.getByText("AI selection", { exact: false })).toHaveCount(0);
    expect(await claimCardIds(page)).toEqual(["rim_share_drop", "three_point_cold_spell", "assist_rate_drop", "lineup_stint_swing"]);
    const claudeBadges = await metricBadges(page);

    await gptTab.click();
    await expectSearch(page, { provider: "openai" });
    await expect(gptTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Scripted example · GPT")).toBeVisible();
    await expect(page.locator('[data-testid^="claim-card-"]').first()).toHaveAttribute("data-testid", "claim-card-three_point_cold_spell");
    expect(await claimCardIds(page)).toEqual(["three_point_cold_spell", "rim_share_drop", "lineup_stint_swing", "assist_rate_drop"]);
    const gptBadges = await metricBadges(page);
    expect(Object.keys(gptBadges).sort()).toEqual(Object.keys(claudeBadges).sort());
    for (const [findingId, badge] of Object.entries(claudeBadges)) {
      expect(badge.length, `${findingId} metric badge`).toBeGreaterThan(0);
      expect(gptBadges[findingId], `${findingId} metric badge`).toBe(badge);
    }

    await page.reload();
    await expect(page.getByTestId("film-room")).toBeVisible();
    await expectSearch(page, { provider: "openai" });
    await expect(page.getByRole("tab", { name: /GPT/i })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[data-testid^="claim-card-"]').first()).toHaveAttribute("data-testid", "claim-card-three_point_cold_spell");
  });

  test("without AI diagnoses, deterministic citations expand the brush and restore on reload", async ({ page }) => {
    await usePublishedProviders(page, []);
    await openFilmRoom(page, "?provider=openai");
    await expect(page.getByRole("heading", { name: "Deterministic Collapse Findings" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Diagnosis provider" })).toHaveCount(0);
    await expect(page.locator('[data-testid^="claim-card-"]')).toHaveCount(4);

    await page.getByTestId("preset-clutch").click();
    await page.getByTestId("claim-card-rim_share_drop").getByTestId("citation-chip-534").click();
    await expect(page.getByTestId("expanded-window-notice")).toContainText("#534");
    await expectSearch(page, { play: "534", range: "530-807", claim: "rim_share_drop" });
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");

    await page.reload();
    await expect(page.getByTestId("claim-card-rim_share_drop")).toHaveAttribute("data-active", "true");
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");
  });

  test("resolves missing and stale plays to visible evidence, then to the first visible play", async ({ page }) => {
    await usePublishedProviders(page, []);
    const cases = [
      { query: "?range=661-707", range: "661-707", play: 688, claim: "assist_rate_drop" },
      { query: "?range=661-707&play=999999", range: "661-707", play: 688, claim: "assist_rate_drop" },
      { query: "?range=661-707&play=534", range: "661-707", play: 688, claim: "assist_rate_drop" },
      { query: "?range=661-670", range: "661-670", play: 661, claim: "rim_share_drop" },
    ];
    for (const { query, range, play, claim } of cases) {
      await openFilmRoom(page, query);
      await expect(page.getByTestId(`play-row-${play}`)).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("timeline-needle")).toContainText(`#${play}`);
      await expect(page.getByTestId("deep-link-url")).toHaveText(`?claim=${claim}&play=${play}&range=${range}`);
      await expect(page.getByTestId("expanded-window-notice")).toHaveCount(0);
    }
  });

  test("preserves the inferred finding when selecting or stepping through plays", async ({ page }) => {
    await usePublishedProviders(page, []);
    const row = page.getByTestId("play-row-688");
    const link = page.getByTestId("deep-link-url");
    const expected = "?claim=assist_rate_drop&play=688&range=661-707";
    await openFilmRoom(page, "?range=661-707");
    await expect(link).toHaveText(expected);
    await row.click();
    await expectSearch(page, { play: "688", claim: "assist_rate_drop" });
    await expect(link).toHaveText(expected);
    await expect(row.getByTitle("Cited by a claim")).toBeVisible();

    await openFilmRoom(page, "?range=661-707");
    await page.getByRole("button", { name: "Next play (j)" }).click();
    await expect(row).toHaveAttribute("aria-selected", "false");
    await expect(page.getByTestId("claim-card-assist_rate_drop")).toHaveAttribute("data-active", "true");
    await page.getByRole("button", { name: "Previous play (k)" }).click();
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect(row.getByTitle("Cited by a claim")).toBeVisible();
    await expect(link).toHaveText(expected);
  });

  test("renders a fifth deterministic finding and restores its citation from the shared link", async ({ page }) => {
    await useFilmRoomBundle(page, (bundle) => ({
      ...bundle,
      diagnoses: [],
      dossier: {
        ...bundle.dossier,
        findings: [...bundle.dossier.findings, {
          findingId: "turnover_spike",
          teamId: bundle.dossier.teamId,
          window: bundle.dossier.findings[0]!.window,
          metric: {
            kind: "rate",
            window: { numerator: 3, denominator: 10, value: 0.3 },
            baseline: { numerator: 3, denominator: 30, value: 0.1 },
            delta: 0.2,
          },
          allowedTemplateIds: ["primary_driver"],
          eligibleActionNumbers: [572],
        }],
      },
    }));
    await openFilmRoom(page, "?range=661-707");
    await expect(page.locator('[data-testid^="claim-card-"]')).toHaveCount(5);
    await page.getByTestId("claim-card-turnover_spike").getByTestId("citation-chip-572").click();
    await expect(page.getByTestId("expanded-window-notice")).toContainText("#572");
    const shared = page.getByTestId("deep-link-url");
    await expect(shared).toHaveText("?claim=turnover_spike&play=572&range=530-807");

    await openFilmRoom(page, await shared.innerText());
    await expect(page.getByTestId("claim-card-turnover_spike")).toHaveAttribute("data-active", "true");
    await expect(page.getByTestId("play-row-572")).toHaveAttribute("aria-selected", "true");
  });

  test("uses the sole published diagnosis when a link requests a missing provider", async ({ page }) => {
    await usePublishedProviders(page, ["openai"]);
    await openFilmRoom(page, "?provider=anthropic");
    await expect(page.getByText("Scripted example · GPT")).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Diagnosis provider" })).toHaveCount(0);
    await expect(page.getByTestId("claim-card-three_point_cold_spell")).toHaveAttribute("data-active", "true");
  });

  test("malformed query params degrade to defaults; control game shows Insufficient Evidence", async ({ page }) => {
    await openFilmRoom(page, "?play=1e2&range=abc&claim=invalid&provider=bogus");
    await expect(page.getByTestId("range-handle-start")).toHaveAttribute("aria-valuenow", "530");
    await expect(page.getByTestId("range-handle-end")).toHaveAttribute("aria-valuenow", "807");
    await expect(page.getByRole("tab", { name: /Claude/i })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[data-testid^="claim-card-"]').first()).toHaveAttribute("data-testid", "claim-card-rim_share_drop");
    await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");
    await expectZoneChips(page, COLLAPSE_ZONES);

    await page.goto("/game/0022600181");
    await expect(page.getByTestId("film-room")).toBeVisible();
    await expect(page.getByTestId("matchup-pill")).toHaveText("MIN 117 @ HOU 107 (FINAL)");
    await expect(page.getByTestId("insufficient-evidence-card")).toBeVisible();
    await expect(page.getByTestId("insufficient-evidence-card")).toContainText("Insufficient Evidence");
    await expect(page.getByRole("tablist", { name: "Diagnosis provider" })).toHaveCount(0);
    await expect(page.locator('[data-testid^="claim-card-"]')).toHaveCount(0);
  });

  test("quarantined stint renders as a hatched gap with an on/off exclusion disclosure", async ({ page }) => {
    await page.goto("/game/0022600203");
    await expect(page.getByTestId("film-room")).toBeVisible();
    const stint = page.getByTestId("quarantined-stint");
    await expect(stint).toHaveCount(1);
    await expect(stint).toBeVisible();
    await expect(stint).toHaveAttribute("data-quarantined", "true");
    await expect(stint).toHaveAttribute("data-stint-key", "1610612737:4:526-549");
    const bar = stint.locator("rect");
    await expect(bar).toHaveAttribute("fill", "url(#cc-stint-hatch)");

    await bar.click();
    const detail = page.getByTestId("stint-detail");
    await expect(detail).toContainText("Unverified lineup gap");
    await expect(detail).toContainText("excluded from on/off");
    await expect(detail).toContainText("DUPLICATE_OR_MISSING_PLAYER");
  });
});

test("a non-collapse follows the away loser across the timeline, shots and season link", async ({ page }) => {
  const gameId = "0022600181";
  await page.setViewportSize({ width: 320, height: 720 });
  // Mirror the venue while keeping HOU's players, shots, stints and signed margins together.
  await useFilmRoomBundle(page, (bundle) => ({
    ...bundle,
    home: bundle.away,
    away: bundle.home,
    finalScoreHome: bundle.finalScoreAway,
    finalScoreAway: bundle.finalScoreHome,
    plays: bundle.plays.map((play) => ({
      ...play,
      location: play.location === "h" ? "v" : play.location === "v" ? "h" : null,
      preScoreHome: play.preScoreAway,
      preScoreAway: play.preScoreHome,
      postScoreHome: play.postScoreAway,
      postScoreAway: play.postScoreHome,
    })),
  }), gameId);
  await page.goto(`/game/${gameId}`);
  await expect(page.getByTestId("matchup-pill")).toHaveText("HOU 107 @ MIN 117 (FINAL)");
  await expect(page.getByText("No collapse · HOU led by 3 in Q4")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Q4 Margin · HOU Stints" })).toBeVisible();
  await expect(page.getByTestId("peak-marker")).toContainText("Peak +3");
  await expect(page.getByRole("heading", { name: "HOU shot chart · 16 FGA" })).toBeVisible();
  const diet = page.getByRole("img", { name: /Shot diet slope chart/ });
  await expect(diet).toContainText("Q1–Q3 · 66 FGA");
  await expect(diet).toContainText("Window · 16 FGA");
  const link = page.getByRole("link", { name: /Explore HOU fourth-quarter shots/ });
  await expect(link).toHaveCSS("text-align", "center");
  await expect(link).not.toHaveCSS("padding-left", "0px");
  await expect(link).not.toHaveCSS("padding-top", "0px");
  await link.click();
  await expect(page.getByTestId("team-select")).toHaveValue("HOU");
  await expect(page.getByTestId("split-q4")).toHaveAttribute("aria-pressed", "true");
});

test("a keyboard-selected shot updates the shared play and links to that team's Q4 profile", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (url: string) => sessionStorage.setItem("copied-play", url) },
    });
  });
  await openFilmRoom(page);
  const shot = page.getByTestId("shot-marker-540");
  await shot.press("Enter");
  await expect(shot).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("selected-shot")).toContainText("#540 · Q4 10:20");
  await expect(page.getByTestId("play-row-540")).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Copy play link" }).click();
  await expect(page.getByText("Link copied")).toBeVisible();
  const copied = await page.evaluate(() => sessionStorage.getItem("copied-play"));
  expect(copied).toBe(`${new URL(page.url()).origin}/game/${DEN_NOP}?claim=rim_share_drop&play=540&range=530-807&provider=anthropic`);
  await page.getByRole("link", { name: /Explore NOP fourth-quarter shots/ }).click();
  await expect(page.getByTestId("team-select")).toHaveValue("NOP");
  await expect(page.getByTestId("split-q4")).toHaveAttribute("aria-pressed", "true");
});

test("a denied clipboard leaves the complete play link available for manual copy", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await openFilmRoom(page);
  await page.getByRole("button", { name: "Copy play link" }).click();
  const link = page.getByLabel("Copy this link manually");
  await expect(link).toHaveValue(/\/game\/0022600110\?claim=rim_share_drop&play=534&range=530-807&provider=anthropic$/);
});

test("keeps keyboard focus on the current play when browsing the play list", async ({ page }) => {
  await openFilmRoom(page);
  const list = page.getByTestId("play-list");
  await expect(list.locator('[tabindex="0"]')).toHaveCount(1);
  const current = page.getByTestId("play-row-534");
  await current.focus();
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
    await current.dispatchEvent("keydown", { key: "ArrowDown", [modifier]: true });
    await expect(current).toBeFocused();
    await expect(current).toHaveAttribute("aria-selected", "true");
  }
  await current.evaluate((row) => row.addEventListener("keydown", (event: { preventDefault(): void }) => event.preventDefault(), { once: true }));
  await page.keyboard.press("ArrowUp");
  await expect(current).toBeFocused();
  await expect(current).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("play-row-535")).toBeFocused();
  await page.keyboard.press("k");
  await expect(page.getByTestId("play-row-534")).toBeFocused();
  await expect(page.getByTestId("play-row-534")).toHaveAttribute("aria-selected", "true");
});
