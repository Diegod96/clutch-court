// Pinned SportsDataverse hoopR-nba-stats-data sources (CC BY 4.0). Never calls stats.nba.com.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** SportsDataverse identifies NBA seasons by their ending year. */
export const DEFAULT_SEASON = 2027;
export const RELEASE_BASE_URL = "https://github.com/sportsdataverse/sportsdataverse-data/releases/download";
export const RELEASE_API_BASE_URL = "https://api.github.com/repos/sportsdataverse/sportsdataverse-data/releases/tags";

export const DATASETS = {
  pbp: { tag: "nba_stats_pbp", assetPrefix: "nba_play_by_play" },
  lineups: { tag: "nba_stats_game_lineups", assetPrefix: "nba_lineups" },
  possessions: { tag: "nba_stats_possessions", assetPrefix: "nba_possessions" },
  teamGameLogs: { tag: "nba_stats_team_game_logs", assetPrefix: "team_game_logs" },
} as const;
export type DatasetKey = keyof typeof DATASETS;

export const isSeasonEndYear = (year: number) => Number.isInteger(year) && year >= 1000 && year <= 9999;

const CORE_RELEASE_TAGS = `${DATASETS.pbp.tag},${DATASETS.lineups.tag},${DATASETS.possessions.tag}`;
export const LIVE_UPSTREAM_PREFIX = `${CORE_RELEASE_TAGS}@`;
export const liveUpstreamTag = (season: number) => `${LIVE_UPSTREAM_PREFIX}${season}`;

function datasetLocation(key: DatasetKey, season: number) {
  if (!isSeasonEndYear(season)) throw new BakeSourceError("season must be a four-digit NBA season ending year");
  const { tag, assetPrefix } = DATASETS[key];
  const asset = `${assetPrefix}_${season}.parquet`;
  return { tag, asset, url: `${RELEASE_BASE_URL}/${tag}/${asset}` };
}

export const datasetUrl = (key: DatasetKey, season = DEFAULT_SEASON) => datasetLocation(key, season).url;

export const DEFAULT_FIXTURE_DIRS = [
  "fixtures/flagship-collapse",
  "fixtures/boundary-peak7",
  "fixtures/control-game",
  "fixtures/synthetic-base",
] as const;

export const DEFAULT_FIXTURE_GAME_DATES: Readonly<Record<string, string>> = {
  "0022600110": "2026-10-24",
  "0022600181": "2026-11-04",
  "0022600203": "2026-11-09",
  "0022600335": "2026-12-02",
};

/** Game dates for committed fixture games (pbp carries no calendar date). */
export const FIXTURE_GAME_DATES: Readonly<Record<string, string>> = {
  ...DEFAULT_FIXTURE_GAME_DATES,
  "0022600265": "2026-11-18",
};

export interface BakeSources {
  mode: "fixtures" | "live";
  upstreamTag: string;
  pbpFiles: string[];
  lineupFiles: string[];
  possessionFiles: string[];
  teamGameLogsFile?: string;
  /** Repo-relative (or absolute, outside the repo) path -> SHA-256 hex. */
  fileSha256: Record<string, string>;
  /** gameId -> YYYY-MM-DD. */
  gameDates: Record<string, string>;
}

export class BakeSourceError extends Error {
  override name = "BakeSourceError";
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const displayPath = (abs: string) => {
  const rel = relative(REPO_ROOT, abs);
  return rel.startsWith("..") || isAbsolute(rel) ? abs : rel;
};

/**
 * Loads single-game fixture directories (default: the 4 positive fixtures). Each dir must hold exactly one
 * pbp/lineups/possessions Parquet file; the same dir may not be listed twice.
 */
export async function loadFixtureSources(fixtureDirs: readonly string[] = DEFAULT_FIXTURE_DIRS): Promise<BakeSources> {
  if (fixtureDirs.length === 0) throw new BakeSourceError("no fixture directories given");
  const absDirs = fixtureDirs.map((d) => resolve(REPO_ROOT, d));
  if (new Set(absDirs).size !== absDirs.length) throw new BakeSourceError("fixture directory listed twice");

  const pick = (kind: "pbp" | "lineups" | "possessions") =>
    absDirs.map((dir) => {
      const file = join(dir, `${kind}.parquet`);
      if (!existsSync(file)) throw new BakeSourceError(`missing ${kind}.parquet in ${displayPath(dir)}`);
      return file;
    });
  const pbpFiles = pick("pbp");
  const lineupFiles = pick("lineups");
  const possessionFiles = pick("possessions");

  const fileSha256: Record<string, string> = {};
  for (const f of [...pbpFiles, ...lineupFiles, ...possessionFiles]) fileSha256[displayPath(f)] = await computeFileSha256(f);

  return {
    mode: "fixtures",
    upstreamTag: `fixtures:${CORE_RELEASE_TAGS}`,
    pbpFiles,
    lineupFiles,
    possessionFiles,
    fileSha256,
    gameDates: { ...FIXTURE_GAME_DATES },
  };
}

export interface FetchLiveOptions {
  /** NBA season ending year (default 2027 for 2026–27). */
  season?: number;
  cacheDir?: string;
  /** Asset file name (e.g. `nba_play_by_play_2027.parquet`) -> expected SHA-256; mismatch fails closed. */
  expectedSha256?: Partial<Record<string, string>>;
  fetchImpl?: typeof fetch;
  /** Download team game logs for `game_date` mapping (default true; a failed download is non-fatal). */
  includeTeamGameLogs?: boolean;
  log?: (msg: string) => void;
}

async function fetchReleaseDigest(tag: string, asset: string, fetchImpl: typeof fetch): Promise<string> {
  const url = `${RELEASE_API_BASE_URL}/${encodeURIComponent(tag)}`;
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(url, { headers });
  if (!res.ok) throw new BakeSourceError(`release metadata failed ${res.status} ${res.statusText}: ${url}`);
  const body = (await res.json()) as { assets?: Array<{ name?: unknown; digest?: unknown }> };
  const match = body.assets?.find((a) => a.name === asset);
  const m = typeof match?.digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(match.digest) : null;
  if (!m || !m[1]) throw new BakeSourceError(`release ${tag} asset ${asset} missing sha256 digest`);
  return m[1].toLowerCase();
}

async function downloadVerified(url: string, dest: string, expectedSha256: string, fetchImpl: typeof fetch): Promise<string> {
  if (new URL(url).hostname.endsWith("stats.nba.com")) throw new BakeSourceError("stats.nba.com is never an approved source");
  const res = await fetchImpl(url, { redirect: "follow" });
  if (!res.ok) throw new BakeSourceError(`download failed ${res.status} ${res.statusText}: ${url}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const tmp = `${dest}.part-${process.pid}`;
  try {
    await writeFile(tmp, buf);
    const sha = await computeFileSha256(tmp);
    if (sha !== expectedSha256.toLowerCase()) {
      throw new BakeSourceError(`SHA-256 mismatch for ${dest}: expected ${expectedSha256.toLowerCase()}, got ${sha}`);
    }
    await rename(tmp, dest);
    return sha;
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Downloads one Parquet file per selected dataset and verifies SHA-256 before caching. */
export async function fetchLiveSources(options: FetchLiveOptions = {}): Promise<BakeSources> {
  const { season = DEFAULT_SEASON } = options;
  if (!isSeasonEndYear(season)) throw new BakeSourceError("season must be a four-digit NBA season ending year");
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const cacheDir = resolve(REPO_ROOT, options.cacheDir ?? "data/raw");
  await mkdir(cacheDir, { recursive: true });

  const fileSha256: Record<string, string> = {};
  const fetchOne = async (key: DatasetKey) => {
    const { tag, asset, url } = datasetLocation(key, season);
    const dest = join(cacheDir, asset);
    const expected = options.expectedSha256?.[asset] ?? (await fetchReleaseDigest(tag, asset, fetchImpl));
    const sha = await downloadVerified(url, dest, expected, fetchImpl);
    fileSha256[displayPath(dest)] = sha;
    return dest;
  };

  const pbp = await fetchOne("pbp");
  const lineups = await fetchOne("lineups");
  const possessions = await fetchOne("possessions");
  let teamGameLogsFile: string | undefined;
  if (options.includeTeamGameLogs !== false) {
    try {
      teamGameLogsFile = await fetchOne("teamGameLogs");
    } catch (err) {
      log(`team game logs unavailable (${String(err)}); games without a date will be pending`);
    }
  }

  return {
    mode: "live",
    upstreamTag: liveUpstreamTag(season),
    pbpFiles: [pbp],
    lineupFiles: [lineups],
    possessionFiles: [possessions],
    ...(teamGameLogsFile ? { teamGameLogsFile } : {}),
    fileSha256,
    gameDates: {},
  };
}
