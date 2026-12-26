import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BakeAbortError, BakeUsageError, contentHash, type DiagnoseGameHook, parseBakeArgs, runBake, stableStringify } from "../../src/bake/cli.js";
import { gameIndexEntry, SCHEMA_VERSION } from "../../src/bake/duckdb.js";
import { BakeSourceError, fetchLiveSources, RELEASE_API_BASE_URL, RELEASE_BASE_URL } from "../../src/bake/sources.js";
import { BASELINE_VERSION } from "../../src/shared/hexbin.js";
import { type FindingId, type GameBundle, GameBundleSchema, GameIndexSchema, type PublishedDiagnosis, SeasonBaselinesSchema } from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT, makeTempDir } from "./helpers.js";
import {
  bake,
  BASE,
  BOUNDARY,
  cleanupPublished,
  CONTROL,
  dossierRunner,
  dualRunners,
  FLAGSHIP,
  gameBundle,
  publish,
  readJson,
  revisionsOnDisk,
  silent,
  snapshot,
  validatePublished,
  verifyDist,
} from "./publish-helpers.js";

// Positive-fixture gate: optionally swap one default fixture dir for another while keeping "default fixtures" mode.
const swap = vi.hoisted(() => ({ from: null as string | null, to: null as string | null }));
const renameFailure = vi.hoisted(() => ({ when: null as ((from: string, to: string) => boolean) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (renameFailure.when?.(String(args[0]), String(args[1]))) {
        renameFailure.when = null;
        throw new Error("injected publication rename failure");
      }
      return actual.rename(...args);
    },
  };
});
vi.mock("../../src/bake/sources.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/bake/sources.js")>();
  return {
    ...actual,
    loadFixtureSources: (dirs?: readonly string[]) => {
      const { from, to } = swap;
      if (!from || !to) return actual.loadFixtureSources(dirs);
      return actual.loadFixtureSources((dirs ?? actual.DEFAULT_FIXTURE_DIRS).map((d) => (d === from ? to : d)));
    },
  };
});

afterAll(cleanupPublished);
afterEach(() => {
  swap.from = null;
  swap.to = null;
  renameFailure.when = null;
});

it("matches the original whole-season content hash for empty, single and shuffled diagnosed games", async () => {
  const { dir, runs: [{ revision }] } = await publish([FLAGSHIP, CONTROL]);
  const flagship = await gameBundle(dir, revision, "0022600110");
  const control = await gameBundle(dir, revision, "0022600181");
  const finding = flagship.dossier.findings[0]!;
  const diagnosed: PublishedDiagnosis = {
    status: "diagnosed",
    claims: [{ findingId: finding.findingId, templateId: "primary_driver", exampleActionNumbers: [finding.eligibleActionNumbers[0]!] }],
    provider: "anthropic",
    modelId: 'Jokić "🏀"\\court\n次',
    fallbackReason: null,
    refusalAttempts: 0,
  };
  const withVersion = { ...flagship, diagnoses: [{ ...diagnosed, promptVersion: "v2" }] };
  const reference = (games: GameBundle[]) => {
    const sorted = [...games].sort((a, b) => a.gameId.localeCompare(b.gameId));
    const payload = stableStringify({
      schemaVersion: SCHEMA_VERSION,
      baselineVersion: BASELINE_VERSION,
      index: sorted.map(gameIndexEntry),
      games: sorted,
    });
    return createHash("sha256").update(payload).digest("hex").slice(0, 8);
  };
  for (const games of [[], [flagship], [{ ...flagship, diagnoses: [diagnosed] }], [control, withVersion], [withVersion, control]]) {
    const expected = reference(games);
    expect(contentHash(games)).toBe(expected);
  }
}, BAKE_TIMEOUT);

describe("parseBakeArgs", () => {
  it("parses boolean and value flags (space and = forms)", () => {
    expect(parseBakeArgs(["--fixtures", "--no-ai", "--out", "tmp/x"])).toEqual({ mode: "fixtures", noAi: true, outDir: "tmp/x" });
    expect(
      parseBakeArgs(["--live", "--max-ai-calls=3", "--allow-regressions=0022600110, 0022600181", "--prev-origin", "http://127.0.0.1:9"]),
    ).toEqual({
      mode: "live",
      noAi: false,
      maxAiCalls: 3,
      allowRegressions: ["0022600110", "0022600181"],
      prevOrigin: "http://127.0.0.1:9",
    });
    expect(parseBakeArgs(["--fixtures", "--fixture-dirs=a,b", "--prev-manifest", "m.json"])).toEqual({
      mode: "fixtures",
      noAi: false,
      fixtureDirs: ["a", "b"],
      prevManifest: "m.json",
    });
  });

  it.each([
    ["--out", "--no-ai"],
    ["--ai-cache", "--no-ai"],
    ["--allow-regressions", "--no-ai"],
    ["--out", "--max-ai-calls=0"],
  ])("rejects a missing value for %s before %s", (flag, next) => {
    expect(() => parseBakeArgs(["--fixtures", flag, next])).toThrow(`${flag} requires a value`);
  });

  it("accepts option-shaped paths with equals and preserves a separate --no-ai", () => {
    expect(parseBakeArgs(["--fixtures", "--out=--results", "--ai-cache", "cache.json", "--no-ai"])).toEqual({
      mode: "fixtures",
      noAi: true,
      outDir: "--results",
      aiCachePath: "cache.json",
    });
  });

  it.each([
    ["--prev-manifest=local.json", "--prev-origin=https://example.test"],
    ["--prev-dir=backup", "--prev-origin=https://example.test"],
    ["--prev-manifest=local.json", "--prev-dir=backup"],
  ])("rejects ambiguous prior sources %s and %s", (...flags) => {
    expect(() => parseBakeArgs(["--live", ...flags])).toThrow("choose one of --prev-origin, --prev-dir, or --prev-manifest");
  });

  it("parses --ai-cache and --live-cache-dir", () => {
    expect(parseBakeArgs(["--live", "--ai-cache=tmp/d.json", "--live-cache-dir", "tmp/raw"])).toEqual({
      mode: "live",
      noAi: false,
      aiCachePath: "tmp/d.json",
      liveCacheDir: "tmp/raw",
    });
  });

  it("parses a live season by its ending year in either value form", () => {
    expect(parseBakeArgs(["--live", "--season=2026"]).season).toBe(2026);
    expect(parseBakeArgs(["--live", "--season", "2027"]).season).toBe(2027);
  });

  it.each([
    [[]],
    [["--fixtures", "--ai-cache"]],
    [["--fixtures", "--live"]],
    [["--fixtures", "--bogus"]],
    [["--fixtures", "--no-ai=1"]],
    [["--fixtures", "--out"]],
    [["--fixtures", "--max-ai-calls=-1"]],
    [["--live", "--fixture-dirs=a"]],
    [["--fixtures", "--season=2027"]],
    [["--live", "--season"]],
    [["--live", "--season="]],
    [["--live", "--season=2025-26"]],
    [["--live", "--season=2026.0"]],
    [["--live", "--season=02026"]],
    [["--live", "--season=999"]],
    [["--live", "--season=../../2026"]],
    [["--fixtures", "positional"]],
  ])("rejects %j", (argv) => {
    expect(() => parseBakeArgs(argv)).toThrow(BakeUsageError);
  });
});

describe("runBake --fixtures", { timeout: BAKE_TIMEOUT }, () => {
  it("--fixtures --no-ai writes a valid manifest, index and game bundles", async () => {
    const out = await makeTempDir();
    const r = await runBake({ ...parseBakeArgs(["--fixtures", "--no-ai", "--out", out]), log: silent });
    const manifest = await validatePublished(out);
    expect(manifest).toEqual(r.manifest);
    expect(manifest.previousRevision).toBeNull();
    expect(manifest.pendingGames).toEqual([]);
    expect(manifest.quarantinedGames).toEqual([]);
    expect(manifest.latestGameDate).toBe("2026-12-02");
    expect(manifest.revision).toMatch(/^2026-12-02-[0-9a-f]{8}$/);
    expect(Object.keys(manifest.fileSha256)).toHaveLength(12);
    expect(r.index.games.map((g) => g.gameId)).toEqual(["0022600110", "0022600181", "0022600203", "0022600335"]);
    expect(await revisionsOnDisk(out)).toEqual([r.revision]);
    expect(r.aiCallsUsed).toBe(0);
    expect(r.noOp).toBe(false);
    for (const g of r.index.games) {
      const bundle = GameBundleSchema.parse(await readJson(join(out, "revisions", r.revision, "games", `${g.gameId}.json`)));
      expect(bundle.diagnoses).toEqual([]);
    }
  });

  it("emits Slice 2 baselines.json + teams/<TRICODE>.json that pass verify-dist", async () => {
    const out = await makeTempDir();
    const r = await bake(out, undefined);
    await validatePublished(out);
    const baselines = SeasonBaselinesSchema.parse(await readJson(join(out, "revisions", r.revision, "baselines.json")));
    expect(baselines.gameCount).toBe(4);
    expect(baselines.teams.map((t) => t.tricode)).toEqual(["ATL", "DEN", "HOU", "LAC", "LAL", "MIN", "NOP"]);
    // manifest + index + 4 games + baselines + 7 team files.
    expect(r.fileCount).toBe(1 + 1 + 4 + 1 + 7);
    const v = verifyDist(out);
    expect(v.code, v.output).toBe(0);
    expect(v.output).toContain(`revision=${r.revision}`);

    await rm(join(out, "revisions", r.revision, "teams", "MIN.json"));
    const broken = verifyDist(out);
    expect(broken.code).toBe(1);
    expect(broken.output).toMatch(/teams\/MIN\.json is missing/);

    // Traversal / invalid tricode in baselines.json must be rejected by verify-dist.
    const baselinesPath = join(out, "revisions", r.revision, "baselines.json");
    const mutated = { ...baselines, teams: [{ ...baselines.teams[0], tricode: "../baselines" }] };
    await writeFile(baselinesPath, JSON.stringify(mutated));
    const traversal = verifyDist(out);
    expect(traversal.code).toBe(1);
    expect(traversal.output).toMatch(/invalid team tricode/);
  });

  it("is deterministic: identical inputs emit the exact same revision and bytes", async () => {
    const [o1, o2] = [await makeTempDir(), await makeTempDir()];
    const r1 = await bake(o1, [FLAGSHIP, CONTROL], { now: () => new Date("2026-12-01T00:00:00Z") });
    const r2 = await bake(o2, [FLAGSHIP, CONTROL], { now: () => new Date("2026-12-06T12:00:00Z") });
    expect(r2.revision).toBe(r1.revision);
    const s1 = await snapshot(join(o1, "revisions"));
    const s2 = await snapshot(join(o2, "revisions"));
    expect(s2).toEqual(s1);
  });

  it("previous-revision carry-forward: A -> B -> B (no-op) -> C, pruning to current + previous", async () => {
    const out = await makeTempDir();
    const a = await bake(out, [FLAGSHIP, CONTROL]);
    expect(a.previousRevision).toBeNull();
    expect(await revisionsOnDisk(out)).toEqual([a.revision]);

    const b = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY]);
    expect(b.revision).not.toBe(a.revision);
    expect(b.previousRevision).toBe(a.revision);
    expect(await revisionsOnDisk(out)).toEqual([a.revision, b.revision].sort());
    expect((await validatePublished(out)).previousRevision).toBe(a.revision);

    const bAgain = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY]);
    expect(bAgain.revision).toBe(b.revision);
    expect(bAgain.noOp).toBe(true);
    expect(bAgain.previousRevision).toBe(a.revision);
    expect(await revisionsOnDisk(out)).toEqual([a.revision, b.revision].sort());
    expect((await validatePublished(out)).previousRevision).toBe(a.revision);

    const c = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY, BASE]);
    expect(new Set([a.revision, b.revision, c.revision]).size).toBe(3);
    expect(c.previousRevision).toBe(b.revision);
    expect(await revisionsOnDisk(out)).toEqual([b.revision, c.revision].sort());
    expect(existsSync(join(out, "revisions", a.revision))).toBe(false);
    expect((await validatePublished(out)).revision).toBe(c.revision);
  });

  it("reuses an intact immutable revision directory on a no-op", async () => {
    const { dir: out, runs: [{ revision }] } = await publish([FLAGSHIP]);
    const dir = join(out, "revisions", revision);
    const before = await stat(dir);
    expect((await bake(out, [FLAGSHIP])).noOp).toBe(true);
    expect((await stat(dir)).ino).toBe(before.ino);
  });

  it.each([
    ["baseline gameCount mismatch", /gameCount=99, expected 2 indexed games/],
    ["unindexed game file", /games inventory/],
    ["team profiles without baselines", /teams inventory/],
    ["unlisted team profile", /teams inventory/],
  ])("verify-dist rejects %s in a retained revision", async (corruption, message) => {
    const { dir: out, runs: [prior] } = await publish([FLAGSHIP, CONTROL], [FLAGSHIP, CONTROL, BOUNDARY]);
    const dir = join(out, "revisions", prior.revision);
    const baselinePath = join(dir, "baselines.json");
    if (corruption === "baseline gameCount mismatch") {
      const baselines = SeasonBaselinesSchema.parse(await readJson(baselinePath));
      await writeFile(baselinePath, JSON.stringify({ ...baselines, gameCount: 99 }));
    } else if (corruption === "unindexed game file") {
      const indexPath = join(dir, "index.json");
      const index = GameIndexSchema.parse(await readJson(indexPath));
      await writeFile(indexPath, JSON.stringify({ ...index, games: index.games.slice(0, 1) }));
    } else if (corruption === "team profiles without baselines") {
      await rm(baselinePath);
    } else {
      await cp(join(dir, "teams", "HOU.json"), join(dir, "teams", "ORP.json"));
    }
    const result = verifyDist(out);
    expect(result.code).toBe(1);
    expect(result.output).toMatch(message);
  });

  it.each(["active", "rollback"])("keeps the manifest and files intact if the %s revision's directory is mis-cased", async (role) => {
    const { dir: out, runs: [first, current] } = await publish([FLAGSHIP], [FLAGSHIP, CONTROL]);
    const rev = role === "active" ? current.revision : first.revision;
    const revisions = join(out, "revisions");
    const split = rev.lastIndexOf("-") + 1;
    const alias = `${rev.slice(0, split)}${rev.slice(split).toUpperCase()}`;
    expect(alias).not.toBe(rev);
    const intermediate = join(revisions, "temporary-name");
    await rename(join(revisions, rev), intermediate);
    await rename(intermediate, join(revisions, alias));
    const before = await snapshot(out);

    await expect(bake(out, [FLAGSHIP, CONTROL])).rejects.toThrow(`expected ${rev}`);
    expect(await snapshot(out)).toEqual(before);
    expect(await readdir(revisions)).toContain(alias);
  });

  it("repairs a no-op revision whose valid JSON does not match its immutable content", async () => {
    const { dir: out, runs: [{ revision }] } = await publish([FLAGSHIP]);
    const dir = join(out, "revisions", revision);
    const before = await snapshot(dir);
    const baselines = join(dir, "baselines.json");
    const corrupt = { ...SeasonBaselinesSchema.parse(await readJson(baselines)), gameCount: 99 };
    await writeFile(baselines, JSON.stringify(corrupt));

    expect((await bake(out, [FLAGSHIP])).noOp).toBe(true);
    expect(await snapshot(dir)).toEqual(before);
  });

  it.each(["revision install", "manifest commit"])("restores the displaced active directory if %s fails", async (failure) => {
    const { dir: out, runs: [{ revision }] } = await publish([FLAGSHIP]);
    const dir = join(out, "revisions", revision);
    await writeFile(join(dir, "unexpected-file"), "force a replacement while public JSON remains readable");
    const previous = await snapshot(out);
    const inode = (await stat(dir)).ino;
    renameFailure.when = (from, to) => from.includes("/.staging-")
      && (failure === "revision install" ? to.endsWith(`/revisions/${revision}`) : to.endsWith("/manifest.json"));

    await expect(bake(out, [FLAGSHIP])).rejects.toThrow("injected publication rename failure");
    expect(await snapshot(out)).toEqual(previous);
    expect((await stat(dir)).ino).toBe(inode);
    expect(await revisionsOnDisk(out)).toEqual([revision]);
    await validatePublished(out);
  });

  it.each(["displaced backup", "staging directory"])("preserves recovery files when retrying with a leftover %s", async (leftover) => {
    const { dir: out, runs: [prior, active] } = await publish([FLAGSHIP], [FLAGSHIP, CONTROL]);
    const revisions = join(out, "revisions");
    if (leftover === "displaced backup") {
      await rename(join(revisions, active.revision), join(revisions, `${active.revision}.old-0123456789abcdef`));
    } else {
      const staging = join(out, ".staging-1-crashed");
      await mkdir(staging);
      await writeFile(join(staging, "manifest.json"), "uncommitted candidate");
      const installed = join(revisions, "newly-installed-revision");
      await mkdir(installed);
      await writeFile(join(installed, "index.json"), "uncommitted candidate index");
    }
    const before = await snapshot(out);
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { noAi: false, diagnoseGame })).rejects.toThrow("interrupted publication");
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual(before);
    expect(await readJson(join(out, "manifest.json"))).toMatchObject({ revision: active.revision, previousRevision: prior.revision });
  });
});

describe("built-in AI diagnostician (offline runners)", { timeout: BAKE_TIMEOUT }, () => {
  it.each([
    { providers: [], noAi: false, expected: [] },
    { providers: ["openai"], noAi: false, expected: ["openai"] },
    { providers: ["anthropic", "openai"], noAi: true, expected: [] },
  ] as const)("honors configured runners and --no-ai (%#)", async ({ providers, noAi, expected }) => {
    const out = await makeTempDir();
    const aiCachePath = join(await makeTempDir(), "diagnoses.json");
    const runners = providers.map(dossierRunner);
    const r = await bake(out, [FLAGSHIP, CONTROL], { noAi, aiRunners: runners, aiCachePath });
    const flagship = await gameBundle(out, r.revision, "0022600110");

    expect(flagship.dossier.findings.length).toBeGreaterThan(0);
    expect(flagship.diagnoses.map((diagnosis) => diagnosis.provider)).toEqual(expected);
    expect(r.aiCallsUsed).toBe(expected.length);
    expect(runners.map((runner) => runner.calls)).toEqual(providers.map(() => noAi ? 0 : 1));
    expect(existsSync(aiCachePath)).toBe(expected.length > 0);
  });

  it("diagnoses collapse games once per provider and spends nothing on games without findings", async () => {
    const out = await makeTempDir();
    const aiCachePath = join(await makeTempDir(), "diagnoses.json");
    const [claude, gpt] = dualRunners();
    const r = await runBake({ mode: "fixtures", aiRunners: [claude, gpt], aiCachePath, outDir: out, log: silent });
    expect(r.aiCallsUsed).toBe(2);
    expect([claude.calls, gpt.calls]).toEqual([1, 1]);
    const flagship = await gameBundle(out, r.revision, "0022600110");
    expect(flagship.collapseWindow.collapseDetected).toBe(true);
    expect(flagship.diagnoses.map((d) => [d.status, d.provider, d.fallbackReason])).toEqual([
      ["diagnosed", "anthropic", null],
      ["diagnosed", "openai", null],
    ]);
    for (const gameId of ["0022600181", "0022600335"]) {
      const b = await gameBundle(out, r.revision, gameId);
      expect(b.dossier.findings).toHaveLength(0);
      expect(b.diagnoses.map((d) => [d.status, d.provider])).toEqual([
        ["insufficient_evidence", "anthropic"],
        ["insufficient_evidence", "openai"],
      ]);
    }
    expect(existsSync(aiCachePath)).toBe(true);
  });

  it("--max-ai-calls is one budget shared across providers: the second provider defers", async () => {
    const out = await makeTempDir();
    const aiCachePath = join(await makeTempDir(), "diagnoses.json");
    const [claude, gpt] = dualRunners();
    const r = await runBake({
      ...parseBakeArgs(["--fixtures", "--max-ai-calls=1", `--fixture-dirs=${FLAGSHIP},${CONTROL}`, `--out=${out}`, `--ai-cache=${aiCachePath}`]),
      aiRunners: [claude, gpt],
      log: silent,
    });
    expect(r.aiCallsUsed).toBe(1);
    expect([claude.calls, gpt.calls]).toEqual([1, 0]);
    const flagship = await gameBundle(out, r.revision, "0022600110");
    expect(flagship.diagnoses.map((d) => [d.provider, d.fallbackReason])).toEqual([
      ["anthropic", null],
      ["openai", "BUDGET_DEFERRED"],
    ]);
  });
});

describe("fetchLiveSources SHA-256 verification", () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  function mockReleaseFetch(year: number, tamperPbp = false) {
    const releases = [
      ["nba_stats_pbp", `nba_play_by_play_${year}.parquet`],
      ["nba_stats_game_lineups", `nba_lineups_${year}.parquet`],
      ["nba_stats_possessions", `nba_possessions_${year}.parquet`],
      ["nba_stats_team_game_logs", `team_game_logs_${year}.parquet`],
    ] as const;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      for (const [index, [tag, name]] of releases.entries()) {
        const bytes = Uint8Array.of(index);
        if (input === `${RELEASE_API_BASE_URL}/${tag}`) {
          return Response.json({ assets: [{ name, digest: `sha256:${sha(bytes)}` }] });
        }
        if (input === `${RELEASE_BASE_URL}/${tag}/${name}`) {
          return new Response(tamperPbp && index === 0 ? Uint8Array.of(99) : bytes);
        }
      }
      return new Response("not found", { status: 404 });
    });
    return { releases, fetchImpl };
  }

  it.each([undefined, 2026])("uses the matching filenames and metadata for season %s (undefined uses 2027)", async (season) => {
    const year = season ?? 2027;
    const cacheDir = await makeTempDir();
    const { releases, fetchImpl } = mockReleaseFetch(year);
    const res = await fetchLiveSources({ season, cacheDir, fetchImpl });
    expect(res.upstreamTag).toBe(`nba_stats_pbp,nba_stats_game_lineups,nba_stats_possessions@${year}`);
    expect([res.pbpFiles[0], res.lineupFiles[0], res.possessionFiles[0], res.teamGameLogsFile]).toEqual(
      releases.map(([, asset]) => join(cacheDir, asset)),
    );
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(releases.flatMap(([tag, asset]) => [
      `${RELEASE_API_BASE_URL}/${tag}`,
      `${RELEASE_BASE_URL}/${tag}/${asset}`,
    ]));
    expect((await readdir(cacheDir)).sort()).toEqual(releases.map(([, asset]) => asset).sort());
    expect(Object.values(res.fileSha256)).toEqual(releases.map((_, index) => sha(Uint8Array.of(index))));
  });

  it("fails closed before caching a selected-season asset with the wrong digest", async () => {
    const badDir = await makeTempDir();
    const { fetchImpl } = mockReleaseFetch(2026, true);
    await expect(
      fetchLiveSources({ season: 2026, cacheDir: badDir, includeTeamGameLogs: false, fetchImpl }),
    ).rejects.toThrow(BakeSourceError);
    expect(await readdir(badDir)).toEqual([]);
  });

  it("rejects an invalid programmatic season before fetching or creating a cache", async () => {
    const cacheDir = join(await makeTempDir(), "raw");
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchLiveSources({ season: 2026.5, cacheDir, fetchImpl })).rejects.toThrow(BakeSourceError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(cacheDir)).toBe(false);
  });
});

describe("abort gates (zero writes)", { timeout: BAKE_TIMEOUT }, () => {
  it("regression without --allow-regressions aborts and leaves the published site untouched", async () => {
    const { dir: out, runs: [a] } = await publish([FLAGSHIP, CONTROL]);
    const before = await snapshot(out);

    const err = await bake(out, [FLAGSHIP]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as BakeAbortError).reasons).toEqual(["regression: published game 0022600181 is now missing"]);
    expect(await snapshot(out)).toEqual(before);

    const allowed = await bake(out, [FLAGSHIP], { allowRegressions: ["0022600181"] });
    expect(allowed.previousRevision).toBe(a.revision);
    expect(allowed.index.games.map((g) => g.gameId)).toEqual(["0022600110"]);
  });

  it("a regression aborts before any AI spend (zero runner calls, no cache write)", async () => {
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
    const before = await snapshot(out);
    const aiCachePath = join(await makeTempDir(), "diagnoses.json");
    const runners = dualRunners();
    const err = await bake(out, [FLAGSHIP], { noAi: false, aiRunners: runners, aiCachePath }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as BakeAbortError).reasons).toEqual(["regression: published game 0022600181 is now missing"]);
    expect(runners.map((x) => x.calls)).toEqual([0, 0]);
    expect(existsSync(aiCachePath)).toBe(false);
    expect(await snapshot(out)).toEqual(before);
  });

  it("quarantine rate > 2% aborts with zero files written (fresh and existing output dirs)", async () => {
    const fresh = join(await makeTempDir(), "public");
    const err = await bake(fresh, ["fixtures/negative/shifted-row"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(/quarantine rate 1\/1 exceeds 2%.*0022600203:PAIRING_MISMATCH/);
    expect(existsSync(fresh)).toBe(false);

    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL, BOUNDARY]);
    const before = await snapshot(out);
    const err2 = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY, "fixtures/negative/null-key"]).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(BakeAbortError);
    expect((err2 as Error).message).toMatch(/quarantine rate 1\/4/);
    expect(await snapshot(out)).toEqual(before);
  });

  it("a failing positive fixture in default --fixtures mode aborts with zero writes", async () => {
    swap.from = BASE;
    swap.to = "fixtures/negative/missing-game";
    const out = join(await makeTempDir(), "public");
    const err = await runBake({ ...parseBakeArgs(["--fixtures", "--no-ai", `--out=${out}`]), log: silent }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as BakeAbortError).reasons).toEqual(["positive fixture 0022600203 is pending"]);
    expect(existsSync(out)).toBe(false);
  });
});

describe("optional diagnoseGame hook", { timeout: BAKE_TIMEOUT }, () => {
  const calls: { gameId: string; collapse: boolean; maxAiCallsRemaining: number; noAi: boolean }[] = [];
  beforeEach(() => {
    calls.length = 0;
  });

  const diagnosis = (findingId: FindingId, an: number): PublishedDiagnosis => ({
    status: "diagnosed",
    claims: [{ findingId, templateId: "primary_driver", exampleActionNumbers: [an] }],
    provider: "anthropic",
    modelId: "offline-fake",
    fallbackReason: null,
    refusalAttempts: 0,
  });

  const hook =
    (bad = false): DiagnoseGameHook =>
    async (bundle, ctx) => {
      calls.push({ gameId: bundle.gameId, collapse: bundle.collapseWindow.collapseDetected, ...ctx });
      const f = bundle.dossier.findings[0];
      if (!bundle.collapseWindow.collapseDetected || !f) return { diagnoses: [], aiCallsUsed: 0 };
      // `bad` cites an action number that is not eligible for the finding.
      const an = bad ? 1 : (f.eligibleActionNumbers[0] ?? 1);
      return { diagnoses: [diagnosis(f.findingId, an)], aiCallsUsed: 1 };
    };

  it("is invoked on collapse games and its validated diagnoses are published", async () => {
    const out = await makeTempDir();
    const r = await bake(out, [FLAGSHIP, CONTROL], { noAi: false, diagnoseGame: hook(), maxAiCalls: 5 });
    expect(calls.filter((c) => c.collapse).map((c) => c.gameId)).toEqual(["0022600110"]);
    expect(calls[0]).toMatchObject({ gameId: "0022600110", maxAiCallsRemaining: 5, noAi: false });
    expect(calls.every((c) => c.noAi === false)).toBe(true);
    expect(r.aiCallsUsed).toBe(1);

    const flagship = GameBundleSchema.parse(await readJson(join(out, "revisions", r.revision, "games", "0022600110.json")));
    expect(flagship.diagnoses).toHaveLength(1);
    expect(flagship.diagnoses[0]?.status).toBe("diagnosed");
    const control = GameBundleSchema.parse(await readJson(join(out, "revisions", r.revision, "games", "0022600181.json")));
    expect(control.diagnoses).toEqual([]);
  });

  it("--no-ai makes zero hook calls and publishes empty diagnoses", async () => {
    const out = await makeTempDir();
    const r = await runBake({
      ...parseBakeArgs(["--fixtures", "--no-ai", "--fixture-dirs", `${FLAGSHIP},${CONTROL}`, "--out", out]),
      diagnoseGame: hook(),
      log: silent,
    });
    expect(calls).toHaveLength(0);
    expect(r.aiCallsUsed).toBe(0);
    const flagship = GameBundleSchema.parse(await readJson(join(out, "revisions", r.revision, "games", "0022600110.json")));
    expect(flagship.diagnoses).toEqual([]);
  });

  it("a diagnosis citing a non-eligible action fails GameBundleSchema and nothing is written", async () => {
    const out = join(await makeTempDir(), "public");
    await expect(bake(out, [FLAGSHIP, CONTROL], { noAi: false, diagnoseGame: hook(true) })).rejects.toThrow(/eligibleActionNumbers/);
    expect(existsSync(out)).toBe(false);
  });
});
