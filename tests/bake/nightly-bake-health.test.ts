import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkNightlyHealth } from "../../scripts/nightly-bake-health.js";
import { GameIndexSchema, ManifestSchema } from "../../src/shared/schemas.js";
import { SCHEDULE_URL } from "../../src/worker/index.js";
import { cleanupTempDirs, makeTempDir } from "./helpers.js";

const fixtureManifest = ManifestSchema.parse(JSON.parse(await readFile("public/manifest.json", "utf8")));
const fixtureIndex = GameIndexSchema.parse(JSON.parse(await readFile(
  `public/revisions/${fixtureManifest.revision}/index.json`, "utf8",
)));
const nbaSchedule: unknown = JSON.parse(await readFile("fixtures/live/recent-schedule.json", "utf8"));
const now = new Date("2026-12-10T11:00:00Z");
const siteUrl = "https://published.example";

afterEach(cleanupTempDirs);

function snapshot(revision: string, gameDates: string[]) {
  return {
    manifest: {
      ...fixtureManifest,
      revision,
      checkedAt: now.toISOString(),
      latestGameDate: [...gameDates].sort().at(-1) ?? "2026-12-10",
    },
    index: {
      ...fixtureIndex,
      revision,
      games: gameDates.map((gameDate, i) => ({ ...fixtureIndex.games[i]!, gameDate })),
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

const scheduleFetch = () => vi.fn<typeof fetch>().mockImplementation(async (url) => {
  expect(String(url)).toBe(SCHEDULE_URL);
  return Response.json(nbaSchedule);
});

describe("nightly game freshness", () => {
  it("warns when a successful bake renews checkedAt but still publishes older games", async () => {
    const distDir = await writeSnapshot(snapshot(fixtureManifest.revision, ["2026-12-02"]));
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([expect.stringContaining("final game dated 2026-12-08 past the grace period")]);
    expect(health.summary).toContain("Latest indexed game: 2026-12-02");
    expect(health.summary).toContain(`Manifest checked at: ${now.toISOString()}`);
    expect(health.summary).toContain("Check the SportsDataverse release assets");
  });

  it("accepts unchanged data on off-days when the latest due final is already indexed", async () => {
    const distDir = await writeSnapshot(snapshot("current", ["2026-12-08", "2026-12-07"]));
    const health = await checkNightlyHealth({ distDir, now: new Date("2026-12-15T11:00:00Z"), fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("Current for the completed NBA schedule");
    expect(health.summary).toContain("Latest final game due: 2026-12-08");
  });

  it("applies grace to Eastern calendar days across the UTC date boundary", async () => {
    const distDir = await writeSnapshot(snapshot("with-grace", ["2026-12-06"]));
    const options = { distDir, now: new Date("2026-12-10T02:00:00Z"), fetcher: scheduleFetch() };
    const lenient = await checkNightlyHealth({ ...options, graceDaysInput: "2" });
    const strict = await checkNightlyHealth({ ...options, graceDaysInput: "0" });
    expect(lenient.warnings).toEqual([]);
    expect(lenient.summary).toContain("Cutoff: 2026-12-06 ET");
    expect(strict.warnings).toEqual([expect.stringContaining("2026-12-08 past the grace period")]);
  });

  it("allows an empty index when the only final by the cutoff was preseason", async () => {
    const distDir = await writeSnapshot(snapshot("no-games", []));
    const health = await checkNightlyHealth({ distDir, now: new Date("2026-10-05T11:00:00Z"), fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([]);
    expect(health.summary).toContain("No completed games due by the cutoff");
    expect(health.summary).toContain("Latest indexed game: none (0 games)");
  });

  it("warns on an empty index when finals are due despite the manifest's fallback date", async () => {
    const distDir = await writeSnapshot(snapshot("no-games", []));
    const health = await checkNightlyHealth({ distDir, now, fetcher: scheduleFetch() });
    expect(health.warnings).toEqual([expect.stringContaining("Latest indexed game is absent")]);
  });

  it("checks the revision served by the public site after a green deploy", async () => {
    const distDir = await writeSnapshot(snapshot("deployed", ["2026-12-08"]));
    const old = snapshot("still-served", ["2026-12-02"]);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      switch (String(url)) {
        case SCHEDULE_URL: return Response.json(nbaSchedule);
        case `${siteUrl}/manifest.json`: return Response.json(old.manifest);
        case `${siteUrl}/revisions/still-served/index.json`: return Response.json(old.index);
        default: throw new Error("Unexpected fetch");
      }
    });
    const health = await checkNightlyHealth({ distDir, now, siteUrl, fetcher });
    expect(health.summary).toContain("Source: Public site");
    expect(health.summary).toContain("Revision: `still-served`");
    expect(health.warnings).toEqual([
      expect.stringContaining("Public revision still-served differs from deployed revision deployed"),
      expect.stringContaining("final game dated 2026-12-08 past the grace period"),
    ]);
  });

  it("reports lookup errors and invalid policy without classifying the bake as stale", async () => {
    const distDir = await writeSnapshot(snapshot("deployed", ["2026-12-02"]));
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url) === SCHEDULE_URL
      ? Response.json({ unexpected: true })
      : new Response(null, { status: 503 }));
    const health = await checkNightlyHealth({ distDir, now, siteUrl, graceDaysInput: "-1", fetcher });
    expect(health.summary).toContain("Unknown: NBA schedule unavailable or invalid");
    expect(health.summary).toContain("Cutoff: 2026-12-08 ET (grace days: 1");
    expect(health.summary).toContain("Source: Deployed build output (dist)");
    expect(health.warnings).toEqual([
      expect.stringContaining("CLUTCHCOURT_FRESHNESS_GRACE_DAYS"),
      expect.stringContaining("Could not read the public manifest and index"),
      expect.stringContaining("Could not verify freshness against the NBA schedule"),
    ]);
  });
});
