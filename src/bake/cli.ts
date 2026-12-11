// Bake CLI: `pnpm bake --fixtures|--live [--season=YYYY] [--no-ai] [--max-ai-calls=N] [--allow-regressions=a,b] [--out=dir]
//   [--prev-manifest=path|url] [--prev-origin=url] [--prev-dir=dir] [--fixture-dirs=a,b] [--ai-cache=path] [--live-cache-dir=dir]`
import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type GameBundle,
  GameBundleSchema,
  type GameIndex,
  GameIndexSchema,
  type Manifest,
  ManifestSchema,
  type PublishedDiagnosis,
  type SeasonBaselines,
  SeasonBaselinesSchema,
  type TeamShotProfile,
  TeamShotProfileSchema,
} from "../shared/schemas.js";
import { BASELINE_VERSION } from "../shared/hexbin.js";
import { type AiBudget, diagnoseGameBundle, loadDiagnosisCache, saveDiagnosisCache, seedCacheFromBundles } from "./ai/cache.js";
import { PROMPT_VERSION } from "./ai/graph.js";
import { configureTracing, createConfiguredProviderRunners, type StructuredDiagnosisRunner } from "./ai/providers.js";
import { type DuckDbBakeResult, gameIndexEntry, runDuckDbBake, SCHEMA_VERSION } from "./duckdb.js";
import { buildSeasonShotArtifacts } from "./seasonShots.js";
import {
  type BakeSources,
  DEFAULT_FIXTURE_GAME_DATES,
  DEFAULT_SEASON,
  LIVE_UPSTREAM_PREFIX,
  fetchLiveSources,
  isSeasonEndYear,
  liveUpstreamTag,
  loadFixtureSources,
  REPO_ROOT,
} from "./sources.js";

export const MAX_OUTPUT_FILES = 15_000;
export const MAX_QUARANTINE_RATE = 0.02;
export const DEFAULT_MAX_AI_CALLS = 50;
export const DEFAULT_AI_CACHE_PATH = ".cache/clutchcourt/diagnoses.json";

/** Optional override for the built-in provider diagnostician. */
export type DiagnoseGameHook = (
  bundle: GameBundle,
  context: { maxAiCallsRemaining: number; noAi: boolean },
) => Promise<{ diagnoses: PublishedDiagnosis[]; aiCallsUsed: number }>;

export interface BakeCliOptions {
  mode: "fixtures" | "live";
  /** Live NBA season ending year (default 2027 for 2026–27). */
  season?: number;
  /** Custom single-game fixture dirs (fixtures mode). Default: the 4 positive fixtures (and the positive-fixture gate). */
  fixtureDirs?: string[];
  /** Pre-loaded sources (skips loading/downloading). */
  sources?: BakeSources;
  noAi?: boolean;
  maxAiCalls?: number;
  allowRegressions?: string[];
  /** Output root (default `public`; resolved against the repo root when relative). */
  outDir?: string;
  /** Previous manifest.json path or URL. */
  prevManifest?: string;
  /** Static-site origin hosting the previous revision (`/manifest.json`, `/revisions/<rev>/...`). */
  prevOrigin?: string;
  /** Local static-site root holding the previous revision. */
  prevDir?: string;
  diagnoseGame?: DiagnoseGameHook;
  /** AI runners for the built-in LangGraph diagnostician (default: one per configured API key). */
  aiRunners?: readonly StructuredDiagnosisRunner[];
  /** Diagnosis cache file (default `.cache/clutchcourt/diagnoses.json`; resolved against the repo root when relative). */
  aiCachePath?: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  liveCacheDir?: string;
  log?: (msg: string) => void;
}

export interface BakeRunResult {
  revision: string;
  previousRevision: string | null;
  /** True when the content hash equals the previous manifest's revision. */
  noOp: boolean;
  outDir: string;
  manifest: Manifest;
  index: GameIndex;
  pendingGames: string[];
  quarantinedGames: Manifest["quarantinedGames"];
  aiCallsUsed: number;
  fileCount: number;
}

export class BakeAbortError extends Error {
  override name = "BakeAbortError";
  constructor(readonly reasons: string[]) {
    super(`bake aborted (zero writes): ${reasons.join("; ")}`);
  }
}

// ---------- Canonical hashing ----------

const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
};
export const stableStringify = (v: unknown) => JSON.stringify(canonical(v));

/**
 * `sha256_8` over canonical game JSONs + index entries (no timestamps, no revision). The season baseline
 * version is part of the input, so a Slice 2 bake never reuses a Slice 1 revision id for the same games.
 */
export function contentHash(games: readonly GameBundle[]): string {
  const sorted = [...games].sort((a, b) => a.gameId.localeCompare(b.gameId));
  const payload = stableStringify({
    schemaVersion: SCHEMA_VERSION,
    baselineVersion: BASELINE_VERSION,
    index: sorted.map(gameIndexEntry),
    games: sorted,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 8);
}

// ---------- Previous-revision sources ----------

/** Slice 2 season artifacts; null for a legacy Slice 1 revision (no `baselines.json`). */
interface SeasonData {
  baselines: SeasonBaselines;
  teams: TeamShotProfile[];
}

interface RevisionData {
  revision: string;
  index: GameIndex;
  games: GameBundle[];
  season: SeasonData | null;
}

const isUrl = (s: string) => /^https?:\/\//i.test(s);
const trimSlash = (s: string) => s.replace(/\/+$/, "");

async function fetchJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (type.toLowerCase().includes("text/html")) throw new Error(`GET ${url} returned text/html (SPA fallback?)`);
  return res.json();
}

/** undefined on 404 or a text/html SPA fallback (Cloudflare serves index.html for missing assets). */
async function fetchOptionalJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  if ((res.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) return undefined;
  return res.json();
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function readOptionalJson(path: string): Promise<unknown> {
  return existsSync(path) ? readJson(path) : undefined;
}

async function readPreviousManifest(
  outDir: string,
  options: BakeCliOptions,
  fetchImpl: typeof fetch,
  expectedLiveTag: string | null,
): Promise<{ local: Manifest | null; previous: Manifest | null }> {
  let local: Manifest | null = null;
  let selected: Manifest | null = null;
  try {
    const localPath = join(outDir, "manifest.json");
    if (existsSync(localPath)) local = ManifestSchema.parse(await readJson(localPath));

    if (options.prevManifest) {
      const raw = isUrl(options.prevManifest)
        ? await fetchJson(options.prevManifest, fetchImpl)
        : await readJson(resolve(REPO_ROOT, options.prevManifest));
      selected = ManifestSchema.parse(raw);
    } else if (options.prevOrigin) {
      selected = ManifestSchema.parse(await fetchJson(`${trimSlash(options.prevOrigin)}/manifest.json`, fetchImpl));
    } else if (options.prevDir) {
      const path = join(resolve(REPO_ROOT, options.prevDir), "manifest.json");
      if (!local || existsSync(path)) selected = ManifestSchema.parse(await readJson(path));
    }
  } catch (err) {
    throw new BakeAbortError([`previous manifest unreadable: ${String(err)}`]);
  }

  for (const [label, manifest] of [["output directory", local], ["previous manifest", selected]] as const) {
    if (!manifest) continue;
    for (const revision of [manifest.revision, manifest.previousRevision]) {
      if (revision !== null && !/^[A-Za-z0-9_-]+$/.test(revision)) {
        throw new BakeAbortError([`${label} contains an invalid revision name: ${revision}`]);
      }
    }
    const found = manifest.upstreamTag;
    const compatible = expectedLiveTag ? found === expectedLiveTag : !found.startsWith(LIVE_UPSTREAM_PREFIX);
    if (!compatible) {
      throw new BakeAbortError([
        `${label} has incompatible bake sources (${found}); expected ${expectedLiveTag ?? "fixtures"}. Use a separate --out and previous revision inputs for the same season and mode.`,
      ]);
    }
  }
  const revisionsDir = join(outDir, "revisions");
  if (expectedLiveTag && !local && existsSync(revisionsDir) && (await readdir(revisionsDir)).length > 0) {
    throw new BakeAbortError([`cannot verify the season of existing revisions in ${revisionsDir} without manifest.json. Restore it or use a separate --out.`]);
  }
  if (!local || !selected) return { local, previous: selected ?? local };
  if (local.revision === selected.revision) {
    return { local, previous: local.previousRevision === null ? selected : local };
  }
  // Preserve the newer known history regardless of which source supplied it. An intentional
  // rollback to the older dataset still goes through Gate 3 and keeps the displaced revision.
  const localIsSuccessor = local.previousRevision === selected.revision;
  const selectedIsSuccessor = selected.previousRevision === local.revision;
  if (localIsSuccessor !== selectedIsSuccessor) return { local, previous: localIsSuccessor ? local : selected };
  throw new BakeAbortError([
    `output revision ${local.revision} and supplied previous revision ${selected.revision} have conflicting histories. Use the authoritative history with a separate --out.`,
  ]);
}

/**
 * Parses an optional `baselines.json` and loads every team file it lists. Absent -> null (legacy Slice 1).
 * Present -> fail closed on a revision mismatch, corrupt JSON (including literal `null`), or any missing/invalid team file.
 */
async function loadSeason(rev: string, rawBaselines: unknown, readTeam: (tricode: string) => Promise<unknown>): Promise<SeasonData | null> {
  if (rawBaselines === undefined) return null;
  const baselines = SeasonBaselinesSchema.parse(rawBaselines);
  if (baselines.revision !== rev) throw new Error(`baselines.json revision ${baselines.revision} != ${rev}`);
  const teams: TeamShotProfile[] = [];
  for (const t of baselines.teams) {
    const profile = TeamShotProfileSchema.parse(await readTeam(t.tricode));
    if (profile.revision !== rev || profile.tricode !== t.tricode || profile.teamId !== t.teamId) {
      throw new Error(`teams/${t.tricode}.json has revision ${profile.revision} tricode ${profile.tricode} teamId ${profile.teamId}`);
    }
    teams.push(profile);
  }
  return { baselines, teams };
}

interface RevisionSource {
  label: string;
  load(rev: string): Promise<RevisionData | null>;
}

async function readRevisionDir(dir: string, rev: string): Promise<RevisionData | null> {
  if (!existsSync(join(dir, "index.json"))) return null;
  const index = GameIndexSchema.parse(await readJson(join(dir, "index.json")));
  if (index.revision !== rev) throw new Error(`index.json revision ${index.revision} != ${rev}`);
  const games: GameBundle[] = [];
  for (const g of index.games) {
    const b = GameBundleSchema.parse(await readJson(join(dir, "games", `${g.gameId}.json`)));
    if (b.gameId !== g.gameId) throw new Error(`game bundle ${g.gameId}.json has gameId ${b.gameId}`);
    games.push(b);
  }
  const season = await loadSeason(rev, await readOptionalJson(join(dir, "baselines.json")), (tri) =>
    readJson(join(dir, "teams", `${tri}.json`)),
  );
  return { revision: rev, index, games, season };
}

const dirSource = (root: string): RevisionSource => ({
  label: root,
  load: (rev) => readRevisionDir(join(root, "revisions", rev), rev),
});

const httpSource = (origin: string, fetchImpl: typeof fetch): RevisionSource => ({
  label: origin,
  async load(rev) {
    const base = `${trimSlash(origin)}/revisions/${encodeURIComponent(rev)}`;
    const index = GameIndexSchema.parse(await fetchJson(`${base}/index.json`, fetchImpl));
    const games: GameBundle[] = [];
    for (const g of index.games) {
      const b = GameBundleSchema.parse(await fetchJson(`${base}/games/${g.gameId}.json`, fetchImpl));
      if (b.gameId !== g.gameId) throw new Error(`game bundle ${g.gameId}.json has gameId ${b.gameId}`);
      games.push(b);
    }
    const season = await loadSeason(rev, await fetchOptionalJson(`${base}/baselines.json`, fetchImpl), (tri) =>
      fetchJson(`${base}/teams/${encodeURIComponent(tri)}.json`, fetchImpl),
    );
    return { revision: rev, index, games, season };
  },
});

async function loadRevision(
  rev: string,
  sources: readonly RevisionSource[],
  log: (m: string) => void,
): Promise<RevisionData | null> {
  for (const s of sources) {
    try {
      const data = await s.load(rev);
      if (data) {
        if (data.index.revision !== rev) throw new Error(`index.json revision ${data.index.revision} != ${rev}`);
        return data;
      }
    } catch (err) {
      log(`revision ${rev} not restorable from ${s.label}: ${String(err)}`);
    }
  }
  return null;
}

// ---------- File helpers ----------

async function pathStat(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

async function assertCanonicalDirectory(dir: string): Promise<void> {
  const entry = await pathStat(dir);
  if ((entry && !entry.isDirectory()) || resolveOutputPath(dir) !== dir) {
    throw new BakeAbortError([`publication directory is redirected or is not a directory: ${dir}`]);
  }
}

async function assertPublicationPaths(root: string): Promise<void> {
  await assertCanonicalDirectory(root);
  await assertCanonicalDirectory(join(root, "revisions"));
  const manifestPath = join(root, "manifest.json");
  const manifest = await pathStat(manifestPath);
  if (manifest && !manifest.isFile()) {
    throw new BakeAbortError([`publication manifest must be a regular file: ${manifestPath}`]);
  }
}

async function assertOrdinaryRevisionTree(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await assertOrdinaryRevisionTree(path);
    else if (!entry.isFile()) throw new BakeAbortError([`publication revision path is redirected or is not a regular file: ${path}`]);
  }
}

async function countFiles(dir: string, skip?: (rel: string) => boolean, rel = ""): Promise<number> {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (skip?.(r)) continue;
    if (e.isDirectory()) n += await countFiles(join(dir, e.name), skip, r);
    else n++;
  }
  return n;
}

const toJson = (v: unknown) => `${JSON.stringify(v)}\n`;

async function writeRevisionDir(dir: string, data: RevisionData): Promise<void> {
  await mkdir(join(dir, "games"), { recursive: true });
  await writeFile(join(dir, "index.json"), toJson(data.index));
  for (const g of data.games) await writeFile(join(dir, "games", `${g.gameId}.json`), toJson(g));
  if (data.season) {
    await mkdir(join(dir, "teams"), { recursive: true });
    await writeFile(join(dir, "baselines.json"), toJson(data.season.baselines));
    for (const t of data.season.teams) await writeFile(join(dir, "teams", `${t.tricode}.json`), toJson(t));
  }
}

interface RevisionInstall {
  target: string;
  displaced: string | null;
  installed: boolean;
}

async function installRevision(staged: string, target: string, changes: RevisionInstall[]): Promise<void> {
  const entry = await pathStat(target);
  if (entry && !entry.isDirectory()) throw new Error(`revision target is not a directory: ${target}`);
  const displaced = entry ? `${target}.old-${randomBytes(8).toString("hex")}` : null;
  if (displaced) await rename(target, displaced);
  const change = { target, displaced, installed: false };
  changes.push(change);
  await rename(staged, target);
  change.installed = true;
}

async function undoInstalls(changes: RevisionInstall[], cause: unknown): Promise<never> {
  const restoreErrors: unknown[] = [];
  for (const change of changes.reverse()) {
    try {
      if (change.installed) await rm(change.target, { recursive: true });
      if (change.displaced) await rename(change.displaced, change.target);
    } catch (err) {
      restoreErrors.push(new Error(`could not restore revision ${change.target} from ${change.displaced ?? "staging"}`, { cause: err }));
    }
  }
  if (restoreErrors.length > 0) throw new AggregateError([cause, ...restoreErrors], `publication failed and revision recovery is required: ${String(restoreErrors[0])}`);
  throw cause;
}

function sameRevision(saved: RevisionData, expected: RevisionData): boolean {
  return stableStringify(saved.index) === stableStringify(expected.index)
    && saved.games.length === expected.games.length
    && saved.games.every((game, i) => stableStringify(game) === stableStringify(expected.games[i]))
    && stableStringify(saved.season) === stableStringify(expected.season);
}

const revisionFileCount = (data: RevisionData) => 1 + data.games.length + (data.season ? 1 + data.season.teams.length : 0);

async function prepareRevision(data: RevisionData, staging: string, revisions: string, log: (m: string) => void): Promise<string | null> {
  const target = join(revisions, data.revision);
  let existing: RevisionData | null = null;
  try {
    existing = await readRevisionDir(target, data.revision);
  } catch (err) {
    log(`repairing revision ${data.revision}: ${String(err)}`);
  }
  if (existing && sameRevision(existing, data) && (await countFiles(target)) === revisionFileCount(data)) return null;

  const staged = join(staging, data.revision);
  await writeRevisionDir(staged, data);
  const verified = await readRevisionDir(staged, data.revision);
  if (!verified || (data.season && !verified.season)) throw new Error(`build gate: incomplete staged revision ${data.revision}`);
  return staged;
}

// ---------- AI runners ----------

/** One runner per configured provider key, in canonical order (anthropic, openai). */
export function defaultAiRunnersFromEnv(log: (m: string) => void = (m) => console.error(`[bake] ${m}`)): StructuredDiagnosisRunner[] {
  const runners = createConfiguredProviderRunners();
  if (runners.length === 0) log("no AI provider keys configured; Film Room will use deterministic dossier findings");
  return runners;
}

// ---------- Main ----------

/** Follow symlinks even when the final output directory has yet to be created. */
function resolveOutputPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  return join(resolveOutputPath(dirname(path)), basename(path));
}

export async function runBake(options: BakeCliOptions): Promise<BakeRunResult> {
  const log = options.log ?? ((m: string) => console.error(`[bake] ${m}`));
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const publicDir = resolve(REPO_ROOT, "public");
  const requestedOut = resolve(REPO_ROOT, options.outDir ?? "public");
  const outDir = resolveOutputPath(requestedOut);
  const { season = DEFAULT_SEASON } = options;
  if (options.season !== undefined && options.mode !== "live") throw new BakeUsageError("--season requires --live");
  if (!isSeasonEndYear(season)) throw new BakeUsageError("--season must be a four-digit NBA season ending year");
  if (season !== DEFAULT_SEASON) {
    const resolvedPublic = resolveOutputPath(publicDir);
    if (outDir === resolvedPublic || outDir.startsWith(`${resolvedPublic}${sep}`)) {
      throw new BakeUsageError(`--season=${season} requires --out outside public/`);
    }
  }
  if ((await pathStat(requestedOut))?.isSymbolicLink()) {
    throw new BakeAbortError([`publication directory is a symlink: ${requestedOut}`]);
  }
  const revisionsDir = join(outDir, "revisions");
  await assertPublicationPaths(outDir);
  await assertOrdinaryRevisionTree(revisionsDir);
  const expectedLiveTag = options.mode === "live" ? liveUpstreamTag(season) : null;
  const { local: localManifest, previous: prevManifest } = await readPreviousManifest(outDir, options, fetchImpl, expectedLiveTag);
  const maxAiCalls = options.maxAiCalls ?? DEFAULT_MAX_AI_CALLS;
  const allow = new Set(options.allowRegressions ?? []);
  const usingDefaultFixtures = options.mode === "fixtures" && !options.sources && !options.fixtureDirs;

  const sources =
    options.sources ??
    (options.mode === "live"
      ? await fetchLiveSources({ season, fetchImpl, log, ...(options.liveCacheDir ? { cacheDir: options.liveCacheDir } : {}) })
      : await loadFixtureSources(options.fixtureDirs));
  if (sources.mode !== options.mode || (expectedLiveTag && sources.upstreamTag !== expectedLiveTag)) {
    throw new BakeAbortError([`loaded sources (${sources.upstreamTag}) do not match the requested ${expectedLiveTag ?? "fixtures"} bake`]);
  }

  const result: DuckDbBakeResult = await runDuckDbBake(sources, { season });
  const reasons: string[] = [];

  // Gate 1: every default positive fixture must bake ok.
  if (usingDefaultFixtures) {
    const ok = new Set(result.games.map((g) => g.gameId));
    for (const gameId of Object.keys(DEFAULT_FIXTURE_GAME_DATES)) {
      const st = result.statuses.find((s) => s.gameId === gameId);
      if (!ok.has(gameId)) reasons.push(`positive fixture ${gameId} is ${st ? `${st.status}${st.code ? ` (${st.code})` : ""}` : "missing"}`);
    }
  }
  // Gate 2: slate quarantine rate.
  if (result.totalFinalGames > 0 && result.quarantinedGames.length / result.totalFinalGames > MAX_QUARANTINE_RATE) {
    reasons.push(
      `quarantine rate ${result.quarantinedGames.length}/${result.totalFinalGames} exceeds ${MAX_QUARANTINE_RATE * 100}% (${result.quarantinedGames
        .map((q) => `${q.gameId}:${q.code}`)
        .join(", ")})`,
    );
  }
  if (reasons.length > 0) throw new BakeAbortError(reasons);

  // Previous published revision: loaded BEFORE any AI spend (regression gate + cache seeding).
  const revisionSources: RevisionSource[] = [dirSource(outDir)];
  if (options.prevDir) revisionSources.push(dirSource(resolve(REPO_ROOT, options.prevDir)));
  let prevOrigin = options.prevOrigin;
  if (!prevOrigin && options.prevManifest && isUrl(options.prevManifest)) {
    prevOrigin = options.prevManifest.replace(/\/manifest\.json(\?.*)?$/, "");
  }
  if (prevOrigin) revisionSources.push(httpSource(prevOrigin, fetchImpl));

  // Not fatal yet: a no-op run only needs prevManifest.previousRevision to be restorable.
  const priorLive = prevManifest ? await loadRevision(prevManifest.revision, revisionSources, log) : null;
  if (priorLive) {
    // Gate 3: no previously published game may regress to pending/quarantined/missing.
    const okNow = new Set(result.games.map((g) => g.gameId));
    const status = new Map(result.statuses.map((s) => [s.gameId, s]));
    for (const g of priorLive.index.games) {
      if (okNow.has(g.gameId) || allow.has(g.gameId)) continue;
      const st = status.get(g.gameId);
      reasons.push(`regression: published game ${g.gameId} is now ${st ? `${st.status}${st.code ? ` (${st.code})` : ""}` : "missing"}`);
    }
    if (reasons.length > 0) throw new BakeAbortError(reasons);
  }

  // AI diagnosis. --no-ai (or no runners): diagnoses stay [] with zero AI calls.
  let aiCallsUsed = 0;
  const bundles: GameBundle[] = [...result.games].sort((a, b) => a.gameId.localeCompare(b.gameId)).map((g) => GameBundleSchema.parse(g));
  if (options.noAi) {
    // Skip AI entirely: no runner calls, no cache read/write.
  } else if (options.diagnoseGame) {
    for (let i = 0; i < bundles.length; i++) {
      const bundle = bundles[i] as GameBundle;
      const out = await options.diagnoseGame(bundle, { maxAiCallsRemaining: Math.max(0, maxAiCalls - aiCallsUsed), noAi: false });
      aiCallsUsed += out.aiCallsUsed;
      bundles[i] = GameBundleSchema.parse({ ...bundle, diagnoses: out.diagnoses });
    }
  } else {
    const runners = options.aiRunners ?? defaultAiRunnersFromEnv(log);
    if (runners.length > 0) {
      configureTracing();
      const aiCachePath = resolve(REPO_ROOT, options.aiCachePath ?? DEFAULT_AI_CACHE_PATH);
      // Clean CI runners have no cache file: seed from the published bundles; the on-disk cache wins.
      const cache = {
        ...seedCacheFromBundles(priorLive?.games ?? [], { promptVersion: PROMPT_VERSION, schemaVersion: SCHEMA_VERSION }),
        ...(await loadDiagnosisCache(aiCachePath)),
      };
      const budget: AiBudget = { maxAiCalls, callsUsed: 0 };
      for (let i = 0; i < bundles.length; i++) {
        const bundle = bundles[i] as GameBundle;
        const diagnoses: PublishedDiagnosis[] = [];
        for (const runner of runners) {
          diagnoses.push((await diagnoseGameBundle(bundle, { runner, cache, budget, noAi: false })).diagnosis);
        }
        bundles[i] = GameBundleSchema.parse({ ...bundle, diagnoses });
      }
      await saveDiagnosisCache(aiCachePath, cache);
      aiCallsUsed = budget.callsUsed;
    }
  }

  const latestGameDate = bundles.reduce((max, b) => (b.gameDate > max ? b.gameDate : max), "") || checkedAt.slice(0, 10);
  const revision = `${latestGameDate}-${contentHash(bundles)}`;
  const index: GameIndex = GameIndexSchema.parse({ revision, schemaVersion: SCHEMA_VERSION, games: bundles.map(gameIndexEntry) });
  const { baselines, teamProfiles } = buildSeasonShotArtifacts(bundles, { revision, schemaVersion: SCHEMA_VERSION });
  const current: RevisionData = { revision, index, games: bundles, season: { baselines, teams: [...teamProfiles.values()] } };

  // Previous revision to keep alongside current (carry-forward on a no-op run).
  let previousRevision: string | null = null;
  let previous: RevisionData | null = null;
  if (prevManifest) {
    let loaded = priorLive;
    if (prevManifest.revision !== revision) {
      previousRevision = prevManifest.revision;
    } else {
      previousRevision = prevManifest.previousRevision;
      loaded = previousRevision === null ? null : await loadRevision(previousRevision, revisionSources, log);
    }
    if (previousRevision !== null) {
      if (!loaded) reasons.push(`previous revision ${previousRevision} could not be restored`);
      else previous = loaded;
    }
  }
  if (previousRevision === revision) {
    previousRevision = null;
    previous = null;
  }

  const manifest: Manifest = ManifestSchema.parse({
    revision,
    previousRevision,
    schemaVersion: SCHEMA_VERSION,
    checkedAt,
    latestGameDate,
    builtAt: now().toISOString(),
    upstreamTag: sources.upstreamTag,
    fileSha256: sources.fileSha256,
    pendingGames: result.pendingGames,
    quarantinedGames: result.quarantinedGames,
  });

  // Gate 4: projected file count.
  const keep = new Set([revision, ...(previousRevision ? [previousRevision] : [])]);
  const untouched = await countFiles(outDir, (rel) => rel === "manifest.json" || rel === "revisions" || rel.startsWith(".staging-"));
  const projected = untouched + 1 + revisionFileCount(current) + (previous ? revisionFileCount(previous) : 0);
  if (projected >= MAX_OUTPUT_FILES) reasons.push(`projected output file count ${projected} >= ${MAX_OUTPUT_FILES}`);
  if (reasons.length > 0) throw new BakeAbortError(reasons);

  // ---------- Write (validate staging -> install revisions -> commit manifest -> prune) ----------
  await assertPublicationPaths(outDir);
  await mkdir(outDir, { recursive: true });
  const lock = join(outDir, ".bake-lock");
  try {
    await mkdir(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new BakeAbortError([`another bake has locked ${outDir}`]);
  }
  let staging: string | undefined;
  let committed = false;
  const installs: RevisionInstall[] = [];
  let fileCount: number;
  try {
    await assertPublicationPaths(outDir);
    await assertOrdinaryRevisionTree(revisionsDir);
    const existing = await readOptionalJson(join(outDir, "manifest.json"));
    const published = existing === undefined ? null : ManifestSchema.parse(existing);
    if (stableStringify(published) !== stableStringify(localManifest)) {
      throw new BakeAbortError([`manifest.json in ${outDir} changed during this bake. Retry against the current revision.`]);
    }
    staging = await mkdtemp(join(outDir, `.staging-${process.pid}-`));
    const changes = new Map<string, string>();
    for (const data of previous ? [current, previous] : [current]) {
      const prepared = await prepareRevision(data, staging, revisionsDir, log);
      if (prepared) changes.set(data.revision, prepared);
    }
    const tmpManifest = join(staging, "manifest.json");
    await writeFile(tmpManifest, toJson(manifest));
    await assertPublicationPaths(outDir);
    await assertOrdinaryRevisionTree(revisionsDir);
    await mkdir(revisionsDir, { recursive: true });
    for (const [rev, prepared] of changes) {
      await assertPublicationPaths(outDir);
      await installRevision(prepared, join(revisionsDir, rev), installs);
    }
    await assertPublicationPaths(outDir);
    await rename(tmpManifest, join(outDir, "manifest.json"));
    committed = true;

    // Prune stale revisions (retain current + at most one previous).
    await assertPublicationPaths(outDir);
    for (const e of await readdir(revisionsDir, { withFileTypes: true })) {
      if (!keep.has(e.name)) await rm(join(revisionsDir, e.name), { recursive: true, force: true });
    }

    const onDisk = ManifestSchema.parse(await readJson(join(outDir, "manifest.json")));
    if (onDisk.revision !== revision) throw new Error("build gate: manifest.json revision mismatch");
    fileCount = await countFiles(outDir);
    if (fileCount >= MAX_OUTPUT_FILES) throw new Error(`build gate: ${fileCount} files under ${outDir} (>= ${MAX_OUTPUT_FILES})`);
  } catch (err) {
    if (committed || installs.length === 0) throw err;
    await assertCanonicalDirectory(outDir);
    await assertCanonicalDirectory(revisionsDir);
    return await undoInstalls(installs, err);
  } finally {
    if (resolveOutputPath(outDir) === outDir) {
      try {
        if (staging) await rm(staging, { recursive: true, force: true });
      } finally {
        await rmdir(lock);
      }
    }
  }

  log(
    `published ${revision} (${bundles.length} games, ${result.pendingGames.length} pending, ${result.quarantinedGames.length} quarantined, previous ${previousRevision ?? "none"}, ${fileCount} files)`,
  );
  return {
    revision,
    previousRevision,
    noOp: prevManifest?.revision === revision,
    outDir: requestedOut,
    manifest,
    index,
    pendingGames: result.pendingGames,
    quarantinedGames: result.quarantinedGames,
    aiCallsUsed,
    fileCount,
  };
}

// ---------- Argument parsing ----------

export class BakeUsageError extends Error {
  override name = "BakeUsageError";
}

const VALUE_FLAGS = new Set([
  "season",
  "max-ai-calls",
  "allow-regressions",
  "out",
  "prev-manifest",
  "prev-origin",
  "prev-dir",
  "fixture-dirs",
  "ai-cache",
  "live-cache-dir",
]);
const BOOL_FLAGS = new Set(["fixtures", "live", "no-ai"]);

export function parseBakeArgs(argv: readonly string[]): BakeCliOptions {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!m || m[1] === undefined) throw new BakeUsageError(`unexpected argument: ${arg}`);
    const name = m[1];
    if (BOOL_FLAGS.has(name)) {
      if (m[2] !== undefined) throw new BakeUsageError(`--${name} takes no value`);
      bools.add(name);
    } else if (VALUE_FLAGS.has(name)) {
      const v = m[2] ?? argv[++i];
      if (v === undefined || v === "") throw new BakeUsageError(`--${name} requires a value`);
      values.set(name, v);
    } else {
      throw new BakeUsageError(`unknown flag: --${name}`);
    }
  }
  if (bools.has("fixtures") === bools.has("live")) throw new BakeUsageError("pass exactly one of --fixtures or --live");
  const list = (v: string | undefined) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  const maxAi = values.get("max-ai-calls");
  if (maxAi !== undefined && !/^\d+$/.test(maxAi)) throw new BakeUsageError("--max-ai-calls must be a non-negative integer");
  const fixtureDirs = list(values.get("fixture-dirs"));
  if (fixtureDirs && bools.has("live")) throw new BakeUsageError("--fixture-dirs requires --fixtures");
  const rawSeason = values.get("season");
  const season = rawSeason === undefined ? undefined : Number(rawSeason);
  if (season !== undefined) {
    if (!bools.has("live")) throw new BakeUsageError("--season requires --live");
    if (!isSeasonEndYear(season) || String(season) !== rawSeason) {
      throw new BakeUsageError("--season must be a four-digit NBA season ending year");
    }
  }
  const opt = <K extends string, V>(k: K, v: V | undefined) => (v === undefined ? {} : ({ [k]: v } as Record<K, V>));
  return {
    mode: bools.has("live") ? "live" : "fixtures",
    noAi: bools.has("no-ai"),
    ...opt("season", season),
    ...opt("maxAiCalls", maxAi === undefined ? undefined : Number(maxAi)),
    ...opt("allowRegressions", list(values.get("allow-regressions"))),
    ...opt("outDir", values.get("out")),
    ...opt("prevManifest", values.get("prev-manifest")),
    ...opt("prevOrigin", values.get("prev-origin")),
    ...opt("prevDir", values.get("prev-dir")),
    ...opt("fixtureDirs", fixtureDirs),
    ...opt("aiCachePath", values.get("ai-cache")),
    ...opt("liveCacheDir", values.get("live-cache-dir")),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  let options: BakeCliOptions;
  try {
    options = parseBakeArgs(argv);
  } catch (err) {
    console.error(`[bake] ${(err as Error).message}`);
    return 2;
  }
  try {
    const r = await runBake(options);
    console.log(
      JSON.stringify(
        {
          revision: r.revision,
          previousRevision: r.previousRevision,
          noOp: r.noOp,
          outDir: r.outDir,
          games: r.index.games.length,
          pendingGames: r.pendingGames,
          quarantinedGames: r.quarantinedGames,
          aiCallsUsed: r.aiCallsUsed,
          fileCount: r.fileCount,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (err) {
    console.error(`[bake] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isEntry = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(invoked)).href;
  } catch {
    return false;
  }
})();
if (isEntry) {
  process.exitCode = await main(process.argv.slice(2));
}
