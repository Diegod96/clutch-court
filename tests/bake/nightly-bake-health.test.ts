import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkNightlyHealth } from "../../scripts/nightly-bake-health.js";
import { GameIndexSchema, ManifestSchema, type GameIndexEntry } from "../../src/shared/schemas.js";
import { SCHEDULE_URL } from "../../src/worker/index.js";
import { cleanupTempDirs, makeTempDir } from "./helpers.js";

const fixtureManifest = ManifestSchema.parse(JSON.parse(await readFile("public/manifest.json", "utf8")));
const fixtureIndex = GameIndexSchema.parse(JSON.parse(await readFile(
  `public/revisions/${fixtureManifest.revision}/index.json`, "utf8",
)));
const nbaSchedule: unknown = JSON.parse(await readFile("fixtures/live/recent-schedule.json", "utf8"));
const now = new Date("2026-12-10T11:00:00Z");
const siteUrl = "https://published.example";
const dec8 = "2026-12-08";
const firstFinal = "0022601229";
const secondFinal = "0022601230";
const game = (gameId: string, gameDate = dec8) => ({ gameId, gameDate });
const final = (gameId: string) => ({ gameId, gameStatus: 3 });
const schedule = (...gameDates: { gameDate: string; games: unknown[] }[]) => ({ leagueSchedule: { gameDates } });
const latestFinals = [game(firstFinal), game(secondFinal)];

afterEach(cleanupTempDirs);

function snapshot(revision: string, games: Pick<GameIndexEntry, "gameId" | "gameDate">[]) {
  return {
    manifest: {
      ...fixtureManifest,
      revision,
      checkedAt: now.toISOString(),
      latestGameDate: games.map(({ gameDate }) => gameDate).sort().at(-1) ?? "2026-12-10",
    },
    index: {
      ...fixtureIndex,
      revision,
      games: games.map((entry) => ({ ...fixtureIndex.games[0]!, ...entry })),
    },
  };
}

async function writeSnapshot({ manifest, index }: ReturnType<typeof snapshot>) {
  const distDir = await makeTempDir();
  const revDir = join(distDir, "revisions", manifest.revision);
  await mkdir(revDir, { recursive: true });
  await Promise.all([
    writeFile(join(distDir, "manifest.json"), JSON.stringify(manifest)),
    writeFile(join(revDir, "index.json"), JSON.stringify(index)),
  ]);
  return distDir;
}

const scheduleFetch = (payload = nbaSchedule) => vi.fn<typeof fetch>().mockImplementation(async (url) => {
  expect(String(url)).toBe(SCHEDULE_URL);
  return Response.json(payload);
});

const manifestUrl = `${siteUrl}/manifest.json`;
const indexUrl = (revision: string) => `${siteUrl}/revisions/${revision}/index.json`;

async function checkPublic(...responses: Response[]) {
  const distDir = await writeSnapshot(snapshot("deployed", latestFinals));
  const events: (string | number)[] = [];
  const health = await checkNightlyHealth({
    distDir, now, siteUrl,
    delay: async (ms) => { events.push(ms); },
    fetcher: async (url) => {
      events.push(String(url));
      if (String(url) === SCHEDULE_URL) return Response.json(nbaSchedule);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected fetch");
      return response;
    },
  });
  return { ...health, events };
}

function publicSnapshot(...args: Parameters<typeof snapshot>) {
  const { manifest, index } = snapshot(...args);
  return [Response.json(manifest), Response.json(index)];
}

describe("nightly game freshness", () => {
  it("warns when a successful bake renews checkedAt but still publishes older games", async () => {
    const distDir = await writeSnapshot(snapshot(fixtureManifest.revision, [game("0022600335", "2026-12-02")]));
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([expect.stringContaining("missing 2 of 2 NBA finals on 2026-12-08")]);
    expect(health.summary).toContain("Latest indexed game: 2026-12-02");
    expect(health.summary).toContain(`Manifest checked at: ${now.toISOString()}`);
    expect(health.summary).toContain("Check the SportsDataverse release assets");
  });

  it("reports incomplete coverage when both due finals are pending and an unrelated newer game is indexed", async () => {
    const candidate = snapshot("newer-game", [game("0022601231", "2026-12-09")]);
    candidate.manifest.pendingGames = [firstFinal, secondFinal];
    const distDir = await writeSnapshot(candidate);
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.summary).toContain("Latest indexed game: 2026-12-09");
    expect(health.summary).toContain("Incomplete coverage for the latest due NBA slate");
    expect(health.summary).toContain("2026-12-08 (0/2 finals indexed on that date)");
    expect(health.warnings).toEqual([
      expect.stringContaining(`${firstFinal} (pending), ${secondFinal} (pending)`),
    ]);
  });

  it("requires the scheduled game date for each ID and identifies a quarantined final", async () => {
    const candidate = snapshot("partial", [game(firstFinal), game(secondFinal, "2026-12-12"), game("0012600009")]);
    candidate.manifest.quarantinedGames = [{ gameId: secondFinal, code: "INVALID_ROSTER", detail: "fixture" }];
    const distDir = await writeSnapshot(candidate);
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.summary).toContain("2026-12-08 (1/2 finals indexed on that date)");
    expect(health.warnings).toEqual([
      expect.stringContaining(`missing 1 of 2 NBA finals on 2026-12-08 (${secondFinal} (indexed on 2026-12-12, quarantined))`),
    ]);
  });

  it("accepts unchanged data on off-days when every final from the latest due slate is indexed", async () => {
    const distDir = await writeSnapshot(snapshot("current", latestFinals));
    const delay = vi.fn<() => Promise<void>>();
    const fetcher = scheduleFetch();
    const health = await checkNightlyHealth({ distDir, now: new Date("2026-12-15T11:00:00Z"), fetcher, delay });
    expect(delay).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("Complete finals coverage for the latest due NBA slate");
    expect(health.summary).toContain("Latest due NBA slate: 2026-12-08 (2/2 finals indexed on that date)");
  });

  it("combines final IDs from repeated date rows and ignores exhibitions, unfinished games, and finals still in grace", async () => {
    const distDir = await writeSnapshot(snapshot("current", latestFinals));
    const fetcher = scheduleFetch(schedule(
      { gameDate: "2026-12-09", games: [final("0022601231")] },
      { gameDate: "12/08/2026 00:00:00", games: [final(firstFinal), { gameId: "0022601206", gameStatus: 2 }] },
      { gameDate: dec8, games: [final(firstFinal), final(secondFinal), final("0012600009")] },
    ));
    const health = await checkNightlyHealth({ distDir, now, fetcher });
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("Latest due NBA slate: 2026-12-08 (2/2 finals indexed on that date)");
  });

  it("applies grace to Eastern calendar days across the UTC date boundary", async () => {
    const dec6Finals = ["0022601205", "0022601206", "0022601207"].map((id) => game(id, "2026-12-06"));
    const distDir = await writeSnapshot(snapshot("with-grace", dec6Finals));
    const options = { distDir, now: new Date("2026-12-10T02:00:00Z"), fetcher: scheduleFetch() };
    const lenient = await checkNightlyHealth({ ...options, graceDaysInput: "2" });
    const strict = await checkNightlyHealth({ ...options, graceDaysInput: "0" });
    expect(lenient.warnings).toEqual([]);
    expect(lenient.summary).toContain("Cutoff: 2026-12-06 ET");
    expect(strict.warnings).toEqual([expect.stringContaining("missing 2 of 2 NBA finals on 2026-12-08")]);
  });

  it("allows an empty index when the only final by the cutoff was preseason", async () => {
    const distDir = await writeSnapshot(snapshot("no-games", []));
    const health = await checkNightlyHealth({ distDir, now: new Date("2026-10-05T11:00:00Z"), fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("No competitive finals due in the NBA schedule by the cutoff");
    expect(health.summary).toContain("Latest indexed game: none (0 games)");
    expect(health.summary).not.toContain("Complete finals coverage");
  });

  it("warns on an empty index when finals are due despite the manifest's fallback date", async () => {
    const distDir = await writeSnapshot(snapshot("no-games", []));
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([expect.stringContaining("missing 2 of 2 NBA finals on 2026-12-08")]);
    expect(health.summary).toContain("Latest indexed game: none (0 games)");
  });

  it("reports the full missing count with at most five example IDs", async () => {
    const distDir = await writeSnapshot(snapshot("no-games", []));
    const ids = Array.from({ length: 8 }, (_, i) => `002260000${i + 1}`);
    const fetcher = scheduleFetch(schedule({ gameDate: dec8, games: ids.map(final) }));
    const { warnings } = await checkNightlyHealth({ distDir, now, fetcher });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("missing 8 of 8 NBA finals");
    expect(warnings[0]).toContain(`${ids[4]}, 3 more`);
    expect(warnings[0]).not.toContain(ids[5]);
  });

  it.each([
    [dec8, "2026-12-09"],
    ["2026-12-09", dec8],
  ])("rejects conflicting dates for one indexed game in either order (%s then %s)", async (first, second) => {
    const distDir = await writeSnapshot(snapshot("conflict", [game(firstFinal, first), game(firstFinal, second), game(secondFinal)]));
    await expect(checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() })).rejects.toThrow("Conflicting index dates");
  });

  it("stops retrying as soon as the public revision catches up", async () => {
    const health = await checkPublic(...publicSnapshot("old", []), ...publicSnapshot("deployed", latestFinals));
    expect(health.events).toEqual([SCHEDULE_URL, manifestUrl, indexUrl("old"), 5_000, manifestUrl, indexUrl("deployed")]);
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("Source: Public site");
    expect(health.summary).toContain("Revision: `deployed`");
  });

  it("reports the last public snapshot when the revision mismatch persists", async () => {
    const health = await checkPublic(
      ...publicSnapshot("old", []), ...publicSnapshot("old", []), ...publicSnapshot("still-served", [game(firstFinal)]),
    );
    expect(health.events).toEqual([
      SCHEDULE_URL, manifestUrl, indexUrl("old"),
      5_000, manifestUrl, indexUrl("old"),
      10_000, manifestUrl, indexUrl("still-served"),
    ]);
    expect(health.summary).toContain("Source: Public site");
    expect(health.summary).toContain("Revision: `still-served`");
    expect(health.warnings).toEqual([
      expect.stringContaining("Public revision still-served differs from deployed revision deployed"),
      expect.stringContaining("missing 1 of 2 NBA finals on 2026-12-08"),
    ]);
  });

  it("warns immediately about missing finals on a matching public revision", async () => {
    const health = await checkPublic(...publicSnapshot("deployed", [game(firstFinal)]));
    expect(health.events).toEqual([SCHEDULE_URL, manifestUrl, indexUrl("deployed")]);
    expect(health.warnings).toEqual([expect.stringContaining("missing 1 of 2 NBA finals")]);
  });

  it("falls back to dist immediately when a retry returns an inconsistent index", async () => {
    const health = await checkPublic(
      ...publicSnapshot("old", []),
      Response.json(snapshot("deployed", latestFinals).manifest), Response.json(snapshot("old", []).index),
    );
    expect(health.events).toEqual([SCHEDULE_URL, manifestUrl, indexUrl("old"), 5_000, manifestUrl, indexUrl("deployed")]);
    expect(health.summary).toContain("Source: Deployed build output (dist)");
    expect(health.warnings).toEqual([expect.stringContaining("Could not read the public manifest and index")]);
  });

  it("reports unavailable lookups and an invalid policy without confirming freshness", async () => {
    const distDir = await writeSnapshot(snapshot("deployed", latestFinals));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const delay = vi.fn<() => Promise<void>>();
    const health = await checkNightlyHealth({ distDir, now, siteUrl, graceDaysInput: "-1", fetcher, delay });
    expect(delay).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([SCHEDULE_URL, manifestUrl]);
    expect(health.summary).toContain("Unknown: NBA schedule unavailable or invalid");
    expect(health.summary).toContain("Cutoff: 2026-12-08 ET (grace days: 1");
    expect(health.summary).toContain("Source: Deployed build output (dist)");
    expect(health.summary).toContain("Latest due NBA slate: unknown");
    expect(health.summary).not.toContain("Complete finals coverage");
    expect(health.warnings).toEqual([
      expect.stringContaining("CLUTCHCOURT_FRESHNESS_GRACE_DAYS"),
      expect.stringContaining("Could not read the public manifest and index"),
      expect.stringContaining("Could not verify freshness against the NBA schedule"),
    ]);
  });

  it.each([
    ["a missing schedule", { unexpected: true }],
    ["an empty schedule", schedule()],
    ["date rows without games", schedule({ gameDate: dec8, games: [] })],
    ["an invalid game date", schedule({ gameDate: "12/32/2026", games: [final(firstFinal)] })],
    ["an invalid game time", schedule({ gameDate: "12/08/2026 99:99:99", games: [final(firstFinal)] })],
    ["an invalid game ID", schedule({ gameDate: dec8, games: [final("missing")] })],
    ["an invalid game status", schedule({ gameDate: dec8, games: [{ gameId: firstFinal, gameStatus: "Final" }] })],
    ["conflicting dates for a final", schedule(
      { gameDate: dec8, games: [final(firstFinal)] },
      { gameDate: "2026-12-07", games: [final(firstFinal)] },
    )],
  ])("marks coverage unknown with %s", async (_label, payload) => {
    const distDir = await writeSnapshot(snapshot("deployed", latestFinals));
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch(payload) });
    expect(health.warnings).toEqual([expect.stringContaining("Could not verify freshness against the NBA schedule")]);
    expect(health.summary).toContain("Latest due NBA slate: unknown");
    expect(health.summary).not.toContain("Complete finals coverage");
  });
});
