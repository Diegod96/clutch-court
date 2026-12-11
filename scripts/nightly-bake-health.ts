import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { GameIndexSchema, ManifestSchema } from "../src/shared/schemas.js";
import { SCHEDULE_URL, UPSTREAM_HEADERS } from "../src/worker/index.js";

const DEFAULT_GRACE_DAYS = 1;
const GRACE_DAYS_VAR = "CLUTCHCOURT_FRESHNESS_GRACE_DAYS";
const NBA_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
// Regular season, playoffs, play-in, and NBA Cup final, as in the Live schedule.
const COMPETITIVE_GAME_ID = /^00[2456]\d{7}$/;
const ScheduleSchema = z.object({
  leagueSchedule: z.object({
    gameDates: z.array(z.object({
      gameDate: z.string(),
      games: z.array(z.object({ gameId: z.string(), gameStatus: z.number().int() })),
    })).min(1),
  }),
});

type ReadJson = (path: string) => Promise<unknown>;

async function readSnapshot(read: ReadJson) {
  const manifest = ManifestSchema.parse(await read("manifest.json"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(manifest.revision)) throw new Error("Invalid revision path");
  const index = GameIndexSchema.parse(await read(`revisions/${manifest.revision}/index.json`));
  if (index.revision !== manifest.revision) throw new Error("Index revision differs from manifest");
  // An empty bake can use today's date in the manifest. Only indexed games count as published.
  const latestDate = index.games.reduce<string | null>(
    (latest, { gameDate }) => latest === null || gameDate > latest ? gameDate : latest,
    null,
  );
  return { manifest, latestDate, gameCount: index.games.length };
}

function expectedGameDate(scheduleJson: unknown, cutoff: string): string | null {
  const { leagueSchedule } = ScheduleSchema.parse(scheduleJson);
  let latest: string | null = null;
  for (const { gameDate, games } of leagueSchedule.gameDates) {
    if (!games.some((game) => game.gameStatus === 3 && COMPETITIVE_GAME_ID.test(game.gameId))) continue;
    const date = z.iso.date().parse(gameDate.replace(/^(\d{2})\/(\d{2})\/(\d{4})(?: .*)?$/, "$3-$1-$2"));
    if (date <= cutoff && (latest === null || date > latest)) latest = date;
  }
  return latest;
}

export async function checkNightlyHealth({
  distDir = "dist",
  siteUrl,
  graceDaysInput,
  now = new Date(),
  fetcher = fetch,
}: {
  distDir?: string;
  siteUrl?: string;
  graceDaysInput?: string;
  now?: Date;
  fetcher?: typeof fetch;
} = {}) {
  const warnings: string[] = [];
  const configuredGrace = graceDaysInput?.trim();
  let graceDays = DEFAULT_GRACE_DAYS;
  if (configuredGrace) {
    const value = Number(configuredGrace);
    if (/^\d+$/.test(configuredGrace) && value <= 365) graceDays = value;
    else warnings.push(`Set ${GRACE_DAYS_VAR} to a whole number from 0 to 365. Using ${graceDays}.`);
  }

  const cutoffDate = new Date(`${NBA_DATE.format(now)}T00:00:00Z`);
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - graceDays - 1);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  const fetchJson = async (url: string | URL, headers?: Readonly<Record<string, string>>): Promise<unknown> => {
    const response = await fetcher(url, { headers, cache: "no-store", signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  const dist = await readSnapshot(async (path) => JSON.parse(await readFile(join(distDir, path), "utf8")));
  const [schedule, served] = await Promise.allSettled([
    fetchJson(SCHEDULE_URL, UPSTREAM_HEADERS).then((raw) => expectedGameDate(raw, cutoff)),
    siteUrl ? readSnapshot((path) => fetchJson(new URL(`/${path}`, siteUrl))) : Promise.resolve(null),
  ]);

  const published = (served.status === "fulfilled" && served.value) || dist;
  const source = published === dist ? "Deployed build output (dist)" : "Public site";
  if (served.status === "rejected") {
    warnings.push("Could not read the public manifest and index. Check CLUTCHCOURT_SITE_URL and the Cloudflare deployment. Freshness below uses dist.");
  } else if (served.value && served.value.manifest.revision !== dist.manifest.revision) {
    warnings.push(`Public revision ${served.value.manifest.revision} differs from deployed revision ${dist.manifest.revision}. Check the Cloudflare route and cached manifest.`);
  }

  let freshness: string;
  if (schedule.status === "rejected") {
    freshness = "Unknown: NBA schedule unavailable or invalid.";
    warnings.push("Could not verify freshness against the NBA schedule. Check the cdn.nba.com schedule feed and rerun the workflow.");
  } else if (schedule.value === null) {
    freshness = "No completed games due by the cutoff.";
  } else if (published.latestDate === null || published.latestDate < schedule.value) {
    freshness = "Stale: a newer final game is due.";
    warnings.push(`Latest indexed game is ${published.latestDate ?? "absent"}, but the NBA schedule has a final game dated ${schedule.value} past the grace period. Check the SportsDataverse release assets and the bake's pending and quarantined games before rerunning.`);
  } else {
    freshness = "Current for the completed NBA schedule.";
  }

  const { manifest, latestDate, gameCount } = published;
  const summary = [
    "### Game freshness",
    "",
    `- Status: ${freshness}`,
    `- Source: ${source}`,
    `- Revision: \`${manifest.revision}\``,
    `- Latest indexed game: ${latestDate ?? "none"} (${gameCount} games)`,
    `- Latest final game due: ${schedule.status === "fulfilled" ? schedule.value ?? "none" : "unknown"}`,
    `- Cutoff: ${cutoff} ET (grace days: ${graceDays}, current date excluded)`,
    `- Manifest checked at: ${manifest.checkedAt}`,
    `- Bake backlog: ${manifest.pendingGames.length} pending, ${manifest.quarantinedGames.length} quarantined`,
    ...(warnings.length ? ["", ...warnings.map((warning) => `- **Warning:** ${warning}`)] : []),
    "",
  ].join("\n");
  return { summary, warnings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { summary, warnings } = await checkNightlyHealth({
    siteUrl: process.env.CLUTCHCOURT_SITE_URL,
    graceDaysInput: process.env[GRACE_DAYS_VAR],
  });
  for (const warning of warnings) console.warn(`::warning title=Nightly game freshness::${warning}`);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
