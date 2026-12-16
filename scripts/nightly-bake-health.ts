import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { GameIdSchema, GameIndexSchema, ManifestSchema } from "../src/shared/schemas.js";
import { SCHEDULE_URL, UPSTREAM_HEADERS } from "../src/worker/index.js";

const DEFAULT_GRACE_DAYS = 1;
const GRACE_DAYS_VAR = "CLUTCHCOURT_FRESHNESS_GRACE_DAYS";
const NBA_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
const MAX_MISSING_EXAMPLES = 5;
// Regular season, playoffs, play-in, and NBA Cup final, as in the Live schedule.
const COMPETITIVE_GAME_ID = /^00[2456]\d{7}$/;
const ScheduleDateSchema = z.string()
  .transform((date) => date.replace(/^(\d{2})\/(\d{2})\/(\d{4})(?: (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/, "$3-$1-$2"))
  .pipe(z.iso.date());
const ScheduleSchema = z.object({
  leagueSchedule: z.object({
    gameDates: z.array(z.object({
      gameDate: ScheduleDateSchema,
      games: z.array(z.object({ gameId: GameIdSchema, gameStatus: z.int().min(1).max(3) })),
    })).refine((dates) => dates.some(({ games }) => games.length > 0)),
  }),
});

type ReadJson = (path: string) => Promise<unknown>;

async function readSnapshot(read: ReadJson) {
  const manifest = ManifestSchema.parse(await read("manifest.json"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(manifest.revision)) throw new Error("Invalid revision path");
  const index = GameIndexSchema.parse(await read(`revisions/${manifest.revision}/index.json`));
  if (index.revision !== manifest.revision) throw new Error("Index revision differs from manifest");
  // An empty bake can use today's date in the manifest. Only indexed games count as published.
  const indexedDates = new Map<string, string>();
  let latestDate: string | null = null;
  for (const { gameId, gameDate } of index.games) {
    const previous = indexedDates.get(gameId);
    if (previous && previous !== gameDate) throw new Error("Conflicting index dates for a game");
    indexedDates.set(gameId, gameDate);
    if (latestDate === null || gameDate > latestDate) latestDate = gameDate;
  }
  return { manifest, latestDate, indexedDates };
}

function latestDueSlate(scheduleJson: unknown, cutoff: string) {
  const { leagueSchedule } = ScheduleSchema.parse(scheduleJson);
  const finalDates = new Map<string, string>();
  let latestDate: string | null = null;
  for (const { gameDate, games } of leagueSchedule.gameDates) {
    for (const { gameId, gameStatus } of games) {
      if (gameStatus !== 3 || !COMPETITIVE_GAME_ID.test(gameId)) continue;
      const priorDate = finalDates.get(gameId);
      if (priorDate && priorDate !== gameDate) throw new Error("Conflicting schedule dates for a final game");
      finalDates.set(gameId, gameDate);
      if (gameDate <= cutoff && (latestDate === null || gameDate > latestDate)) latestDate = gameDate;
    }
  }
  if (latestDate === null) return null;
  const gameIds = [...finalDates].filter(([, date]) => date === latestDate).map(([id]) => id).sort();
  return { date: latestDate, gameIds };
}

function checkSlateCoverage(slate: NonNullable<ReturnType<typeof latestDueSlate>>, snapshot: Awaited<ReturnType<typeof readSnapshot>>) {
  const { manifest, indexedDates } = snapshot;
  const missing = slate.gameIds.filter((id) => indexedDates.get(id) !== slate.date);
  const coverage = `${slate.date} (${slate.gameIds.length - missing.length}/${slate.gameIds.length} finals indexed on that date)`;
  if (missing.length === 0) return { coverage, warning: null };

  const pending = new Set(manifest.pendingGames);
  const quarantined = new Set(manifest.quarantinedGames.map(({ gameId }) => gameId));
  const examples = missing.slice(0, MAX_MISSING_EXAMPLES).map((id) => {
    const indexedDate = indexedDates.get(id);
    const details = [indexedDate && `indexed on ${indexedDate}`, pending.has(id) && "pending", quarantined.has(id) && "quarantined"]
      .filter(Boolean);
    return details.length ? `${id} (${details.join(", ")})` : id;
  });
  if (missing.length > examples.length) examples.push(`${missing.length - examples.length} more`);
  const warning = `The active index is missing ${missing.length} of ${slate.gameIds.length} NBA finals on ${slate.date} (${examples.join(", ")}). ` +
    "Check the SportsDataverse release assets, bake backlog, and indexed game dates before rerunning.";
  return { coverage, warning };
}

export async function checkNightlyHealth({
  distDir = "dist",
  siteUrl,
  graceDaysInput,
  now = new Date(),
  fetcher = fetch,
  delay = setTimeout,
}: {
  distDir?: string;
  siteUrl?: string;
  graceDaysInput?: string;
  now?: Date;
  fetcher?: typeof fetch;
  delay?: (ms: number) => Promise<void>;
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
  const readPublic = async () => {
    if (!siteUrl) return null;
    const read: ReadJson = (path) => fetchJson(new URL(`/${path}`, siteUrl));
    let snapshot = await readSnapshot(read);
    for (const ms of [5_000, 10_000]) {
      if (snapshot.manifest.revision === dist.manifest.revision) break;
      await delay(ms);
      snapshot = await readSnapshot(read);
    }
    return snapshot;
  };
  const [schedule, served] = await Promise.allSettled([
    fetchJson(SCHEDULE_URL, UPSTREAM_HEADERS).then((raw) => latestDueSlate(raw, cutoff)),
    readPublic(),
  ]);

  const published = (served.status === "fulfilled" && served.value) || dist;
  const source = published === dist ? "Deployed build output (dist)" : "Public site";
  if (served.status === "rejected") {
    warnings.push("Could not read the public manifest and index. Check CLUTCHCOURT_SITE_URL and the Cloudflare deployment. Freshness below uses dist.");
  } else if (served.value && served.value.manifest.revision !== dist.manifest.revision) {
    warnings.push(`Public revision ${served.value.manifest.revision} differs from deployed revision ${dist.manifest.revision}. Check the Cloudflare route and cached manifest.`);
  }

  let freshness: string;
  let dueSlate = "unknown";
  if (schedule.status === "rejected") {
    freshness = "Unknown: NBA schedule unavailable or invalid.";
    warnings.push("Could not verify freshness against the NBA schedule. Check the cdn.nba.com schedule feed and rerun the workflow.");
  } else if (schedule.value === null) {
    freshness = "No competitive finals due in the NBA schedule by the cutoff.";
    dueSlate = "none";
  } else {
    const { coverage, warning } = checkSlateCoverage(schedule.value, published);
    dueSlate = coverage;
    freshness = warning ? "Incomplete coverage for the latest due NBA slate." : "Complete finals coverage for the latest due NBA slate.";
    if (warning) warnings.push(warning);
  }

  const { manifest, latestDate, indexedDates } = published;
  const summary = [
    "### Game freshness",
    "",
    `- Status: ${freshness}`,
    `- Source: ${source}`,
    `- Revision: \`${manifest.revision}\``,
    `- Latest indexed game: ${latestDate ?? "none"} (${indexedDates.size} games)`,
    `- Latest due NBA slate: ${dueSlate}`,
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
