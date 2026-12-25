import { expect, test } from "@playwright/test";

/**
 * The game and season schemas are separate chunks, so they can fail to load on their own (a deploy that removed
 * the old build, or a dropped connection). The app reloads once to pick up a new build, then shows an error with Retry.
 */
for (const { name, path, chunk, error, ready } of [
  { name: "game", path: "/game/0022600110", chunk: /\/assets\/game-[^/]+\.js$/, error: "game-load-error", ready: "film-room" },
  { name: "season", path: "/shots", chunk: /\/assets\/season-[^/]+\.js$/, error: "shot-explorer-error", ready: "shot-explorer" },
]) {
  test(`a missing ${name} schema chunk reloads once, then shows an error that Retry clears`, async ({ page }) => {
    let documents = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) documents++;
    });
    await page.route(chunk, (route) => route.fulfill({ status: 404, body: "" }));

    await page.goto(path);
    // The first page can flash the same error, so wait until the reloaded page has replaced it.
    await page.waitForFunction('performance.getEntriesByType("navigation")[0]?.type === "reload"');
    await expect(page.getByTestId(error)).toBeVisible();

    await page.unroute(chunk);
    await page.getByTestId(error).getByRole("button", { name: "Retry" }).click();
    await expect(page.getByTestId(ready)).toBeVisible();
    expect(documents).toBe(2);
  });
}
