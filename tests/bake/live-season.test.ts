import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { BakeUsageError, type BakeCliOptions, type DiagnoseGameHook, runBake } from "../../src/bake/cli.js";
import { type BakeSources, liveUpstreamTag, loadFixtureSources, RELEASE_API_BASE_URL, RELEASE_BASE_URL } from "../../src/bake/sources.js";
import { BAKE_TIMEOUT, cleanupTempDirs, makeTempDir } from "./helpers.js";
import { CONTROL, FLAGSHIP, revisionsOnDisk, silent, snapshot, validatePublished } from "./publish-helpers.js";

// Redirects REPO_ROOT so public/ guards run against a disposable tree.
const swap = vi.hoisted(() => ({ repo: null as string | null }));
vi.mock("../../src/bake/sources.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/bake/sources.js")>();
  return {
    ...actual,
    get REPO_ROOT() { return swap.repo ?? actual.REPO_ROOT; },
  };
});

afterAll(cleanupTempDirs);
afterEach(() => {
  swap.repo = null;
});

describe("live bake season boundaries", { timeout: BAKE_TIMEOUT }, () => {
  const inputKeys = ["pbpFiles", "lineupFiles", "possessionFiles"] as const;
  const fixtureSources = new Map<string, Promise<BakeSources>>();
  const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

  async function copyParquet(input: string, output: string, projection: string, filter = ""): Promise<void> {
    const db = await DuckDBInstance.create(":memory:");
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT ${projection} FROM read_parquet(${sqlString(input)}, file_row_number = true)
        ${filter} ORDER BY file_row_number) TO ${sqlString(output)} (FORMAT parquet)`);
    } finally {
      conn.closeSync();
      db.closeSync();
    }
  }

  async function makeLiveFixture(dir: string, season: number): Promise<BakeSources> {
    const fixture = await loadFixtureSources([dir]);
    const temp = await makeTempDir();
    const year = String(season - 1);
    const remapId = (id: string) => `${id.slice(0, 3)}${year.slice(-2)}${id.slice(5)}`;
    const live: BakeSources = {
      ...fixture,
      mode: "live",
      upstreamTag: liveUpstreamTag(season),
      fileSha256: {},
      gameDates: Object.fromEntries(Object.entries(fixture.gameDates).map(([id, date]) => [remapId(id), `${year}${date.slice(4)}`])),
    };
    for (const key of inputKeys) {
      const path = join(temp, `${key}.parquet`);
      // The committed fixture's possessions are a projection without season. Live assets carry it.
      const columns = key === "possessionFiles" ? "file_row_number, game_id" : "file_row_number, game_id, season";
      await copyParquet(fixture[key][0]!, path, `* EXCLUDE (${columns}),
        substr(game_id, 1, 3) || ${sqlString(year.slice(-2))} || substr(game_id, 6) AS game_id, ${season}::BIGINT AS season`);
      live[key] = [path];
    }
    return live;
  }

  async function liveFixtureSources(dirs: string[], season: number): Promise<BakeSources> {
    const inputs = await Promise.all(dirs.map((dir) => {
      const key = `${dir}@${season}`;
      let source = fixtureSources.get(key);
      if (!source) {
        source = makeLiveFixture(dir, season);
        fixtureSources.set(key, source);
      }
      return source;
    }));
    return {
      mode: "live",
      upstreamTag: liveUpstreamTag(season),
      pbpFiles: inputs.flatMap((i) => i.pbpFiles),
      lineupFiles: inputs.flatMap((i) => i.lineupFiles),
      possessionFiles: inputs.flatMap((i) => i.possessionFiles),
      gameDates: Object.assign({}, ...inputs.map((i) => i.gameDates)),
      fileSha256: {},
    };
  }

  const liveBake = async (outDir: string, dirs: string[], extra: Partial<BakeCliOptions> = {}) => {
    const season = extra.season ?? 2027;
    const sources = await liveFixtureSources(dirs, season);
    return runBake({ mode: "live", sources, outDir, noAi: true, log: silent, ...extra });
  };

  it("rejects an alternate season in public/, including an alias to a subdirectory", async () => {
    swap.repo = await makeTempDir();
    const publicDir = join(swap.repo, "public");
    await mkdir(publicDir);
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(runBake({ mode: "live", season: 2026, fetchImpl })).rejects.toThrow("requires --out outside public/");
    const alias = join(swap.repo, "public-alias");
    await symlink(publicDir, alias, "dir");
    await expect(runBake({ mode: "live", season: 2026, outDir: join(alias, "alternate"), fetchImpl })).rejects.toThrow(BakeUsageError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("checks native casing of the public ancestor of a missing output directory", async () => {
    swap.repo = await makeTempDir();
    const lower = join(swap.repo, "public");
    const upper = join(swap.repo, "PUBLIC");
    const cache = join(swap.repo, "raw");
    await mkdir(lower);
    await mkdir(cache);
    await writeFile(join(lower, "sentinel.txt"), "disposable public tree");
    const caseInsensitive = existsSync(upper);
    const before = await snapshot(swap.repo);
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("independent output path passed the guard"); });
    const outDir = join(upper, "test-preview");
    const result = runBake({ mode: "live", season: 2026, outDir, liveCacheDir: cache, fetchImpl });

    if (caseInsensitive) {
      await expect(result).rejects.toThrow("requires --out outside public/");
      expect(fetchImpl).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow("independent output path passed the guard");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    expect(existsSync(outDir)).toBe(false);
    expect(await snapshot(swap.repo)).toEqual(before);
  });

  it("checks both the local output season and an explicit previous origin before downloading", async () => {
    const out = await makeTempDir();
    const current = await liveBake(out, [FLAGSHIP]);
    const before = await snapshot(out);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...current.manifest, upstreamTag: liveUpstreamTag(2026) }));
    const prior = { prevOrigin: "https://previous.example", fetchImpl };
    await expect(runBake({ mode: "live", season: 2026, outDir: out, ...prior, allowRegressions: ["0022600110"] })).rejects.toThrow(
      /output directory has incompatible bake sources.*@2027.*@2026/,
    );
    expect(await snapshot(out)).toEqual(before);

    const empty = await makeTempDir();
    await expect(runBake({ mode: "live", outDir: empty, ...prior })).rejects.toThrow(/previous manifest has incompatible bake sources.*@2026.*@2027/);
    expect(await snapshot(empty)).toEqual({});
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("https://previous.example/manifest.json"));
  });

  it("refuses to prune a live output with existing revisions of unknown season", async () => {
    const out = await makeTempDir();
    await liveBake(out, [FLAGSHIP]);
    await rm(join(out, "manifest.json"));
    const before = await snapshot(out);
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(runBake({ mode: "live", season: 2026, outDir: out, fetchImpl })).rejects.toThrow("cannot verify the season of existing revisions");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual(before);
  });

  it("rejects a revisions symlink before a no-op can prune the disposable public output", async () => {
    const root = await makeTempDir();
    const publicOutput = join(root, "public");
    const alternate = join(root, "alternate");
    await liveBake(publicOutput, [CONTROL]);
    const history = await liveBake(alternate, [FLAGSHIP], { season: 2026 });
    const publicRevisions = join(publicOutput, "revisions");
    const alternateRevisions = join(alternate, "revisions");
    await cp(join(alternateRevisions, history.revision), join(publicRevisions, history.revision), { recursive: true });
    await rm(alternateRevisions, { recursive: true });
    await symlink(publicRevisions, alternateRevisions, "dir");
    const before = await snapshot(root);

    await expect(liveBake(alternate, [FLAGSHIP], { season: 2026 })).rejects.toThrow(/publication directory is redirected.*revisions/);
    expect(await snapshot(root)).toEqual(before);
    await validatePublished(publicOutput);
  });

  it("checks the destination again if revisions is redirected during the bake", async () => {
    const root = await makeTempDir();
    const out = join(root, "alternate");
    const publicOutput = join(root, "public");
    await liveBake(publicOutput, [CONTROL]);
    const before = await snapshot(publicOutput);
    await mkdir(out);
    const revisions = join(out, "revisions");

    await expect(liveBake(out, [FLAGSHIP], {
      season: 2026,
      noAi: false,
      diagnoseGame: async () => {
        await symlink(join(publicOutput, "revisions"), revisions, "dir");
        return { diagnoses: [], aiCallsUsed: 0 };
      },
    })).rejects.toThrow(/publication directory is redirected/);
    expect(await snapshot(publicOutput)).toEqual(before);
    expect(existsSync(revisions)).toBe(true);
  });

  it("rejects a supplied revision name outside the revisions directory", async () => {
    const out = await makeTempDir();
    const current = await liveBake(out, [FLAGSHIP]);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...current.manifest, previousRevision: "../redirected" }));
    const before = await snapshot(out);

    await expect(runBake({ mode: "live", outDir: out, prevOrigin: "https://previous.example", fetchImpl })).rejects.toThrow("invalid revision name");
    expect(await snapshot(out)).toEqual(before);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a matching release digest when the fetched rows belong to another season", async () => {
    const sources = await liveFixtureSources([FLAGSHIP], 2027);
    const assets = [
      ["nba_stats_pbp", "nba_play_by_play_2026.parquet", new Uint8Array(await readFile(sources.pbpFiles[0]!))],
      ["nba_stats_game_lineups", "nba_lineups_2026.parquet", new Uint8Array(await readFile(sources.lineupFiles[0]!))],
      ["nba_stats_possessions", "nba_possessions_2026.parquet", new Uint8Array(await readFile(sources.possessionFiles[0]!))],
    ] as const;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      for (const [tag, name, bytes] of assets) {
        if (url === `${RELEASE_BASE_URL}/${tag}/${name}`) return new Response(bytes);
        if (url === `${RELEASE_API_BASE_URL}/${tag}`) {
          return Response.json({ assets: [{ name, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }] });
        }
      }
      return new Response("missing", { status: 404 });
    });
    const tmp = await makeTempDir();
    const outDir = join(tmp, "out");
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(runBake({ mode: "live", season: 2026, outDir, liveCacheDir: join(tmp, "raw"), fetchImpl, diagnoseGame, log: silent }))
      .rejects.toThrow(/raw_pbp:.*mismatched season.*2026/);
    expect(await readdir(join(tmp, "raw"))).toHaveLength(3);
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(outDir)).toBeNull();
  });

  it.each([
    ["lineupFiles", "* EXCLUDE (file_row_number, season), 2027::BIGINT AS season", "", /raw_lineups:.*mismatched/],
    ["possessionFiles", "* EXCLUDE (file_row_number, season), CASE WHEN file_row_number = 0 THEN 2027 ELSE season END AS season", "", /raw_possessions: 1 rows.*mismatched/],
    ["lineupFiles", "* EXCLUDE (file_row_number, season), CASE WHEN file_row_number = 0 THEN NULL ELSE season END AS season", "", /raw_lineups: 1 rows.*missing/],
    ["possessionFiles", "* EXCLUDE (file_row_number, season)", "", /raw_possessions: missing season column/],
    ["pbpFiles", "* EXCLUDE (file_row_number)", "WHERE false", /raw_pbp: no rows to verify/],
  ] as const)("fails admission for invalid %s with %s", async (key, projection, filter, error) => {
    const inputs = await liveFixtureSources([FLAGSHIP], 2026);
    const tmp = await makeTempDir();
    const source = join(tmp, "invalid.parquet");
    await copyParquet(inputs[key][0]!, source, projection, filter);
    const out = join(tmp, "out");
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(runBake({ mode: "live", season: 2026, sources: { ...inputs, [key]: [source] }, outDir: out, diagnoseGame, log: silent }))
      .rejects.toThrow(error);
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(out)).toBeNull();
  });

  it("publishes an isolated alternate season, enforces regressions, and carries forward same-season revisions", async () => {
    const out = await makeTempDir();
    const options = { season: 2026 };
    const first = await liveBake(out, [FLAGSHIP], options);
    expect(first.previousRevision).toBeNull();
    expect(first.manifest.upstreamTag).toBe(liveUpstreamTag(2026));
    expect(first.index.games[0]).toMatchObject({ gameId: "0022500110", gameDate: "2025-10-24" });
    const before = await snapshot(out);
    await expect(liveBake(out, [CONTROL], options)).rejects.toThrow("regression: published game 0022500110 is now missing");
    expect(await snapshot(out)).toEqual(before);

    const next = await liveBake(out, [FLAGSHIP, CONTROL], options);
    expect(next.previousRevision).toBe(first.revision);
    const unchanged = await liveBake(out, [FLAGSHIP, CONTROL], options);
    expect(unchanged.noOp).toBe(true);
    expect(unchanged.previousRevision).toBe(first.revision);
    expect(await revisionsOnDisk(out)).toEqual([first.revision, next.revision].sort());
  });

  it("does not replace a season published after another bake checked an empty output", async () => {
    const out = await makeTempDir();
    const reachedDiagnosis = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const slow = liveBake(out, [FLAGSHIP], {
      season: 2026,
      noAi: false,
      diagnoseGame: async () => {
        reachedDiagnosis.resolve();
        await resume.promise;
        return { diagnoses: [], aiCallsUsed: 0 };
      },
    });
    let before: Record<string, string> | null;
    try {
      await Promise.race([reachedDiagnosis.promise, slow]);
      await liveBake(out, [CONTROL]);
      before = await snapshot(out);
    } finally {
      resume.resolve();
    }
    await expect(slow).rejects.toThrow(/manifest.json.*changed during this bake/);
    expect(await snapshot(out)).toEqual(before);
    expect(existsSync(join(out, ".bake-lock"))).toBe(false);
  });
});
