import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readlink, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { BaseMessage } from "@langchain/core/messages";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StructuredDiagnosisRunner } from "../../src/bake/ai/providers.js";
import { BakeAbortError, BakeUsageError, type BakeCliOptions, type DiagnoseGameHook, parseBakeArgs, runBake } from "../../src/bake/cli.js";
import { type BakeSources, BakeSourceError, fetchLiveSources, liveUpstreamTag, loadFixtureSources, REPO_ROOT, RELEASE_API_BASE_URL, RELEASE_BASE_URL } from "../../src/bake/sources.js";
import {
  type FindingId,
  GameBundleSchema,
  GameIndexSchema,
  ManifestSchema,
  type Provider,
  type PublishedDiagnosis,
  SeasonBaselinesSchema,
  TeamShotProfileSchema,
} from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT, cleanupTempDirs, makeTempDir } from "./helpers.js";

// Positive-fixture gate: optionally swap one default fixture dir for another while keeping "default fixtures" mode.
const swap = vi.hoisted(() => ({ from: null as string | null, to: null as string | null, repo: null as string | null }));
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
    get REPO_ROOT() { return swap.repo ?? actual.REPO_ROOT; },
    loadFixtureSources: (dirs?: readonly string[]) => {
      const { from, to } = swap;
      if (!from || !to) return actual.loadFixtureSources(dirs);
      return actual.loadFixtureSources((dirs ?? actual.DEFAULT_FIXTURE_DIRS).map((d) => (d === from ? to : d)));
    },
  };
});

const FLAGSHIP = "fixtures/flagship-collapse";
const BOUNDARY = "fixtures/boundary-peak7";
const CONTROL = "fixtures/control-game";
const BASE = "fixtures/synthetic-base";
const silent = () => {};

const bake = (outDir: string, fixtureDirs: string[] | undefined, extra: Partial<BakeCliOptions> = {}) =>
  runBake({ mode: "fixtures", noAi: true, outDir, log: silent, ...(fixtureDirs ? { fixtureDirs } : {}), ...extra });

const readJson = async (p: string): Promise<unknown> => JSON.parse(await readFile(p, "utf8"));

/** Relative path -> sha256 for every file under `dir` (null when `dir` does not exist). */
async function snapshot(dir: string): Promise<Record<string, string> | null> {
  if (!existsSync(dir)) return null;
  const out: Record<string, string> = {};
  const walk = async (d: string, rel: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), r);
      else if (e.isSymbolicLink()) out[r] = `link:${await readlink(join(d, e.name))}`;
      else out[r] = createHash("sha256").update(await readFile(join(d, e.name))).digest("hex");
    }
  };
  await walk(dir, "");
  return out;
}

/** Offline runner: claims the first finding in the prompt's dossier JSON, citing its first eligible play. */
function dossierRunner(provider: Provider): StructuredDiagnosisRunner & { calls: number } {
  const runner = {
    provider,
    modelId: "offline-fake",
    calls: 0,
    async invoke(messages: BaseMessage[]) {
      runner.calls++;
      const { findings } = JSON.parse(String(messages[1]?.content)) as {
        findings: { findingId: string; allowedTemplateIds: string[]; eligibleActionNumbers: number[] }[];
      };
      const f = findings[0];
      if (!f) throw new Error("runner invoked without findings");
      return { claims: [{ findingId: f.findingId, templateId: f.allowedTemplateIds[0], exampleActionNumbers: [f.eligibleActionNumbers[0]] }] };
    },
  };
  return runner;
}
const dualRunners = () => [dossierRunner("anthropic"), dossierRunner("openai")] as const;
const gameBundle = async (outDir: string, rev: string, gameId: string) =>
  GameBundleSchema.parse(await readJson(join(outDir, "revisions", rev, "games", `${gameId}.json`)));

const revisionsOnDisk = async (outDir: string) => (await readdir(join(outDir, "revisions"))).sort();

/** Validates manifest + every kept revision on disk against the Zod contracts. */
async function validatePublished(outDir: string) {
  const manifest = ManifestSchema.parse(await readJson(join(outDir, "manifest.json")));
  for (const rev of [manifest.revision, ...(manifest.previousRevision ? [manifest.previousRevision] : [])]) {
    const index = GameIndexSchema.parse(await readJson(join(outDir, "revisions", rev, "index.json")));
    expect(index.revision).toBe(rev);
    const files = (await readdir(join(outDir, "revisions", rev, "games"))).sort();
    expect(files).toEqual(index.games.map((g) => `${g.gameId}.json`).sort());
    for (const g of index.games) GameBundleSchema.parse(await readJson(join(outDir, "revisions", rev, "games", `${g.gameId}.json`)));
    // Season artifacts: required on the active revision, optional on a legacy Slice 1 previous revision.
    const baselinesPath = join(outDir, "revisions", rev, "baselines.json");
    if (rev !== manifest.revision && !existsSync(baselinesPath)) continue;
    const baselines = SeasonBaselinesSchema.parse(await readJson(baselinesPath));
    expect(baselines.revision).toBe(rev);
    const teamFiles = (await readdir(join(outDir, "revisions", rev, "teams"))).sort();
    expect(teamFiles).toEqual(baselines.teams.map((t) => `${t.tricode}.json`).sort());
    for (const t of baselines.teams) {
      const profile = TeamShotProfileSchema.parse(await readJson(join(outDir, "revisions", rev, "teams", `${t.tricode}.json`)));
      expect([profile.revision, profile.tricode]).toEqual([rev, t.tricode]);
    }
  }
  return manifest;
}

/** Runs the real dist gate (`scripts/verify-dist.mjs`) against `dir`; returns its exit code and output. */
function verifyDist(dir: string): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "verify-dist.mjs"), dir], { encoding: "utf8", stdio: "pipe" });
    return { code: 0, output };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, output: `${e.stdout}${e.stderr}` };
  }
}

/** Strips the Slice 2 season artifacts from a published revision, leaving a legacy Slice 1 revision. */
async function makeLegacy(outDir: string, rev: string) {
  await rm(join(outDir, "revisions", rev, "baselines.json"));
  await rm(join(outDir, "revisions", rev, "teams"), { recursive: true });
}

afterAll(cleanupTempDirs);
afterEach(() => {
  swap.from = null;
  swap.to = null;
  swap.repo = null;
  renameFailure.when = null;
});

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
    const out = await makeTempDir();
    const { revision } = await bake(out, [FLAGSHIP]);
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
    const out = await makeTempDir();
    const prior = await bake(out, [FLAGSHIP, CONTROL]);
    await bake(out, [FLAGSHIP, CONTROL, BOUNDARY]);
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
    const out = await makeTempDir();
    const first = await bake(out, [FLAGSHIP]);
    const current = await bake(out, [FLAGSHIP, CONTROL]);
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
    const out = await makeTempDir();
    const { revision } = await bake(out, [FLAGSHIP]);
    const dir = join(out, "revisions", revision);
    const before = await snapshot(dir);
    const baselines = join(dir, "baselines.json");
    const corrupt = { ...SeasonBaselinesSchema.parse(await readJson(baselines)), gameCount: 99 };
    await writeFile(baselines, JSON.stringify(corrupt));

    expect((await bake(out, [FLAGSHIP])).noOp).toBe(true);
    expect(await snapshot(dir)).toEqual(before);
  });

  it.each(["revision install", "manifest commit"])("restores the displaced active directory if %s fails", async (failure) => {
    const out = await makeTempDir();
    const { revision } = await bake(out, [FLAGSHIP]);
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
    const out = await makeTempDir();
    const prior = await bake(out, [FLAGSHIP]);
    const active = await bake(out, [FLAGSHIP, CONTROL]);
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

describe("--prev-origin restore over loopback HTTP", { timeout: BAKE_TIMEOUT }, () => {
  let server: Server | undefined;
  let requests: string[] = [];

  /** Static server for `root` on 127.0.0.1:0. `htmlFor(path)` forces a text/html SPA-fallback response. */
  async function serve(root: string, htmlFor: (path: string) => boolean): Promise<string> {
    requests = [];
    server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      requests.push(path);
      if (htmlFor(path)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><div id=root></div>");
        return;
      }
      const file = normalize(join(root, path));
      if (!file.startsWith(root) || extname(file) !== ".json" || !existsSync(file)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      readFile(file).then((buf) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(buf);
      });
    });
    await new Promise<void>((ok) => server?.listen(0, "127.0.0.1", ok));
    const { address, port } = server.address() as AddressInfo;
    expect(address).toBe("127.0.0.1");
    return `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
    server = undefined;
  });

  async function withoutIndexedGame(dir: string, rev: string, gameId: string): Promise<void> {
    const path = join(dir, "revisions", rev, "index.json");
    const index = GameIndexSchema.parse(await readJson(path));
    await writeFile(path, JSON.stringify({ ...index, games: index.games.filter((game) => game.gameId !== gameId) }));
  }

  it("restores the previous revision from a JSON origin into a fresh output dir", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP, CONTROL]);
    const origin = await serve(published, () => false);

    const out = await makeTempDir();
    const b = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin });
    expect(b.previousRevision).toBe(a.revision);
    expect(await revisionsOnDisk(out)).toEqual([a.revision, b.revision].sort());
    expect(await snapshot(join(out, "revisions", a.revision))).toEqual(await snapshot(join(published, "revisions", a.revision)));
    await validatePublished(out);
    expect(requests).toContain("/manifest.json");
    expect(requests).toContain(`/revisions/${a.revision}/index.json`);
    // Slice 2 prior revision: season artifacts carried forward too.
    expect(requests).toContain(`/revisions/${a.revision}/baselines.json`);
    expect(existsSync(join(out, "revisions", a.revision, "baselines.json"))).toBe(true);
    expect(requests).toContain(`/revisions/${a.revision}/teams/DEN.json`);
    expect(verifyDist(out).code).toBe(0);
  });

  it("uses newer local history when an explicit origin falls back to its parent", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP]);
    const b = await bake(out, [FLAGSHIP, CONTROL]);
    const prevOrigin = await serve(published, () => false);

    const before = await snapshot(out);
    await expect(bake(out, [FLAGSHIP], { prevOrigin })).rejects.toThrow("regression: published game 0022600181 is now missing");
    expect(await snapshot(out)).toEqual(before);
    const noOp = await bake(out, [FLAGSHIP, CONTROL], { prevOrigin });
    expect(noOp.noOp).toBe(true);
    expect(noOp.previousRevision).toBe(a.revision);

    const rollback = await bake(out, [FLAGSHIP], { prevOrigin, allowRegressions: ["0022600181"] });
    expect(rollback.revision).toBe(a.revision);
    expect(rollback.previousRevision).toBe(b.revision);
    const unchanged = await bake(out, [FLAGSHIP], { prevOrigin });
    expect(unchanged.noOp).toBe(true);
    expect(unchanged.previousRevision).toBe(b.revision);
    await validatePublished(out);
  });

  it("guards deployed games during a later bake after an authorized local rollback", async () => {
    const published = await makeTempDir();
    const deployed = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const prevOrigin = await serve(published, () => false);
    const rollback = await bake(out, [FLAGSHIP], { prevOrigin, allowRegressions: ["0022600181"] });
    expect(rollback.previousRevision).toBe(deployed.revision);

    // Even a cache with a matching ID and internally consistent inventory can undercount the deployed games.
    const cached = join(out, "revisions", deployed.revision);
    const indexPath = join(cached, "index.json");
    const index = GameIndexSchema.parse(await readJson(indexPath));
    await writeFile(indexPath, JSON.stringify({ ...index, games: index.games.filter((game) => game.gameId !== "0022600181") }));
    await rm(join(cached, "games", "0022600181.json"));
    const before = await snapshot(out);
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(bake(out, [FLAGSHIP, BOUNDARY], { prevOrigin, noAi: false, diagnoseGame }))
      .rejects.toThrow("regression: published game 0022600181 is now missing");
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual(before);
    expect(requests).toContain(`/revisions/${deployed.revision}/index.json`);

    const allowed = await bake(out, [FLAGSHIP, BOUNDARY], { prevOrigin, allowRegressions: ["0022600181"] });
    expect(allowed.index.games.map((game) => game.gameId)).toEqual(["0022600110", "0022600335"]);
  });

  it("rejects a retained score that disagrees with its bundle and restores a consistent copy when available", async () => {
    const out = await makeTempDir();
    const published = await makeTempDir();
    const first = await bake(out, [FLAGSHIP]);
    await cp(out, published, { recursive: true });
    const indexPath = join(out, "revisions", first.revision, "index.json");
    const index = GameIndexSchema.parse(await readJson(indexPath));
    index.games[0]!.finalScoreHome += 5;
    await writeFile(indexPath, JSON.stringify(index));
    const before = await snapshot(out);

    await expect(bake(out, [FLAGSHIP, CONTROL])).rejects.toThrow(/index entry.*0022600110.*bundle/);
    expect(await snapshot(out)).toEqual(before);

    const prevOrigin = await serve(published, () => false);
    const next = await bake(out, [FLAGSHIP, CONTROL], { prevOrigin });
    expect(next.previousRevision).toBe(first.revision);
    expect(await readJson(indexPath)).toEqual(first.index);
    expect(verifyDist(out).code).toBe(0);
  });

  it.each(["origin", "manifest URL"])("preserves intact local history when the same revision's %s index is truncated", async (source) => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const dir = join(out, "revisions", ab.revision);
    const complete = await snapshot(dir);
    await withoutIndexedGame(published, ab.revision, "0022600181");
    const origin = await serve(published, () => false);
    const supplied = source === "origin" ? { prevOrigin: origin } : { prevManifest: `${origin}/manifest.json?fresh=1` };
    const before = await snapshot(out);
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(bake(out, [FLAGSHIP, BOUNDARY], { ...supplied, noAi: false, diagnoseGame }))
      .rejects.toThrow("regression: published game 0022600181 is now missing");
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual(before);

    const rollback = await bake(out, [FLAGSHIP], { ...supplied, allowRegressions: ["0022600181"] });
    expect(rollback.previousRevision).toBe(ab.revision);
    expect(await snapshot(dir)).toEqual(complete);
    const unchanged = await bake(out, [FLAGSHIP], { ...supplied, allowRegressions: ["0022600181"] });
    expect(unchanged.noOp).toBe(true);
    expect(unchanged.previousRevision).toBe(ab.revision);
    expect(await snapshot(dir)).toEqual(complete);
    expect(requests.some((path) => path.includes("/games/"))).toBe(false);
    expect(verifyDist(out).code).toBe(0);

    await withoutIndexedGame(out, ab.revision, "0022600181");
    const incomplete = await snapshot(out);
    await expect(bake(out, [FLAGSHIP], { ...supplied, allowRegressions: ["0022600181"] }))
      .rejects.toThrow(/could not be restored.*0022600181/);
    expect(await snapshot(out)).toEqual(incomplete);
    expect(existsSync(join(dir, "games", "0022600181.json"))).toBe(true);
  });

  it("rejects a truncated origin without a complete local copy despite a slate allowance", async () => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    await withoutIndexedGame(published, ab.revision, "0022600181");
    const prevOrigin = await serve(published, () => false);
    const out = await makeTempDir();

    await expect(bake(out, [FLAGSHIP, BOUNDARY], { prevOrigin, allowRegressions: ["0022600181"] }))
      .rejects.toThrow(/could not be restored.*gameCount 2 != indexed game count 1/);
    expect(requests.some((path) => path.includes("/games/"))).toBe(false);
    expect(await snapshot(out)).toEqual({});
  });

  it("does not treat a lower self-consistent cache count as proof that a declared game vanished", async () => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    await withoutIndexedGame(published, ab.revision, "0022600181");
    await withoutIndexedGame(out, ab.revision, "0022600181");
    const dir = join(out, "revisions", ab.revision);
    await rm(join(dir, "games", "0022600181.json"));
    const baselinesPath = join(dir, "baselines.json");
    const baselines = SeasonBaselinesSchema.parse(await readJson(baselinesPath));
    await writeFile(baselinesPath, JSON.stringify({ ...baselines, gameCount: 1 }));
    const prevOrigin = await serve(published, () => false);
    const before = await snapshot(out);

    await expect(bake(out, [FLAGSHIP, BOUNDARY], { prevOrigin })).rejects.toThrow("would retain 1 of at least 2 declared games");
    expect(await snapshot(out)).toEqual(before);
  });

  it.each(["prevDir", "prevManifest"] as const)("protects complete and incomplete copies independently through %s", async (source) => {
    const backup = await makeTempDir();
    const ab = await bake(backup, [FLAGSHIP, CONTROL]);
    const backupDir = join(backup, "revisions", ab.revision);
    const backupIndex = await readFile(join(backupDir, "index.json"));
    const options = { [source]: source === "prevDir" ? backup : join(backup, "manifest.json") };
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const localDir = join(out, "revisions", ab.revision);
    const complete = await snapshot(localDir);
    await withoutIndexedGame(backup, ab.revision, "0022600181");

    const before = await snapshot(out);
    await expect(bake(out, [FLAGSHIP, BOUNDARY], options)).rejects.toThrow("regression: published game 0022600181 is now missing");
    expect(await snapshot(out)).toEqual(before);

    await writeFile(join(backupDir, "index.json"), backupIndex);
    await withoutIndexedGame(out, ab.revision, "0022600181");
    await rm(join(localDir, "games", "0022600181.json"));
    const truncated = await snapshot(out);
    await expect(bake(out, [FLAGSHIP, BOUNDARY], options)).rejects.toThrow("regression: published game 0022600181 is now missing");
    expect(await snapshot(out)).toEqual(truncated);

    const repaired = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], options);
    expect(repaired.previousRevision).toBe(ab.revision);
    expect(await snapshot(localDir)).toEqual(complete);
  });

  it("rejects conflicting prior options in programmatic bakes before fetching", async () => {
    const out = await makeTempDir();
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(bake(out, [FLAGSHIP], { prevOrigin: "https://example.test", prevManifest: "local.json", fetchImpl }))
      .rejects.toThrow("choose one of --prev-origin, --prev-dir, or --prev-manifest");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual({});
  });

  it.each(["missing", "truncated"])("preserves surviving team profiles when local baselines are missing and origin baselines are %s", async (corruption) => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const prior = join(out, "revisions", ab.revision);
    const complete = await snapshot(prior);
    const originBaselines = join(published, "revisions", ab.revision, "baselines.json");
    const baselines = await readFile(originBaselines);
    await rm(join(prior, "baselines.json"));
    if (corruption === "missing") {
      await rm(originBaselines);
    } else {
      const parsed = SeasonBaselinesSchema.parse(JSON.parse(baselines.toString("utf8")));
      await writeFile(originBaselines, JSON.stringify({
        ...parsed,
        teams: parsed.teams.filter((team) => team.tricode !== "HOU"),
        players: parsed.players.filter((player) => !player.teamTricodes.includes("HOU")),
      }));
    }
    const prevOrigin = await serve(published, () => false);
    const before = await snapshot(out);
    await expect(bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin })).rejects.toThrow(/could not be restored.*discard known team profiles/);
    expect(await snapshot(out)).toEqual(before);

    await writeFile(originBaselines, baselines);
    const repaired = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin });
    expect(repaired.previousRevision).toBe(ab.revision);
    expect(await snapshot(prior)).toEqual(complete);
    expect(verifyDist(out).code).toBe(0);
  });

  it("does not restore an origin-only revision as legacy when indexed teams still have profiles", async () => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    await rm(join(published, "revisions", ab.revision, "baselines.json"));
    const prevOrigin = await serve(published, () => false);
    const out = await makeTempDir();

    await expect(bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin })).rejects.toThrow(/could not be restored.*discard known team profiles/);
    expect(requests).toContain(`/revisions/${ab.revision}/teams/HOU.json`);
    expect(requests.some((path) => path.includes("/games/"))).toBe(false);
    expect(await snapshot(out)).toEqual({});
  });

  it("prefers the deployed rollback pointer when the active revisions agree", async () => {
    const published = await makeTempDir();
    const ab = await bake(published, [FLAGSHIP, CONTROL]);
    const abc = await bake(published, [FLAGSHIP, CONTROL, BOUNDARY]);
    const restored = await bake(published, [FLAGSHIP, CONTROL], { allowRegressions: ["0022600335"] });
    expect(restored.revision).toBe(ab.revision);
    expect(restored.previousRevision).toBe(abc.revision);

    const out = await makeTempDir();
    const a = await bake(out, [FLAGSHIP]);
    expect((await bake(out, [FLAGSHIP, CONTROL])).previousRevision).toBe(a.revision);
    const prevOrigin = await serve(published, () => false);
    const next = await bake(out, [FLAGSHIP, CONTROL], { prevOrigin });

    expect(next.noOp).toBe(true);
    expect(next.previousRevision).toBe(abc.revision);
    expect(await revisionsOnDisk(out)).toEqual([ab.revision, abc.revision].sort());
    expect(await snapshot(join(out, "revisions", abc.revision))).toEqual(await snapshot(join(published, "revisions", abc.revision)));
    await validatePublished(out);
  });

  it.each(["team profiles without baselines", "game not declared in index"])("rejects %s locally and restores from a complete origin", async (corruption) => {
    const published = await makeTempDir();
    const prior = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const dir = join(out, "revisions", prior.revision);
    if (corruption === "team profiles without baselines") {
      await rm(join(dir, "baselines.json"));
    } else {
      const path = join(dir, "index.json");
      const index = GameIndexSchema.parse(await readJson(path));
      await writeFile(path, JSON.stringify({ ...index, games: index.games.slice(0, 1) }));
    }
    const before = await snapshot(out);
    await expect(bake(out, [FLAGSHIP, CONTROL, BOUNDARY])).rejects.toThrow(`previous revision ${prior.revision} could not be restored`);
    expect(await snapshot(out)).toEqual(before);

    const prevOrigin = await serve(published, () => false);
    const next = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin });
    expect(next.previousRevision).toBe(prior.revision);
    expect(requests).toContain(`/revisions/${prior.revision}/games/0022600181.json`);
    expect(await snapshot(dir)).toEqual(await snapshot(join(published, "revisions", prior.revision)));
    expect(verifyDist(out).code).toBe(0);
  });

  it("keeps a genuine legacy revision without local season artifacts", async () => {
    const out = await makeTempDir();
    const first = await bake(out, [FLAGSHIP]);
    await makeLegacy(out, first.revision);
    const prior = join(out, "revisions", first.revision);
    const before = await snapshot(prior);

    const next = await bake(out, [FLAGSHIP, CONTROL]);
    expect(next.previousRevision).toBe(first.revision);
    expect(await snapshot(prior)).toEqual(before);
    expect(verifyDist(out).code).toBe(0);
  });

  it("restores a deployed successor of the cached local revision", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP]);
    const b = await bake(published, [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    expect((await bake(out, [FLAGSHIP])).revision).toBe(a.revision);
    const prevOrigin = await serve(published, () => false);

    const c = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin });
    expect(c.previousRevision).toBe(b.revision);
    expect(await revisionsOnDisk(out)).toEqual([b.revision, c.revision].sort());
    await validatePublished(out);
  });

  it("rejects unrelated local and explicit histories before AI or publication", async () => {
    const published = await makeTempDir();
    await bake(published, [FLAGSHIP]);
    const out = await makeTempDir();
    await bake(out, [CONTROL]);
    const before = await snapshot(out);
    const prevOrigin = await serve(published, () => false);
    const diagnoseGame = vi.fn<DiagnoseGameHook>();

    await expect(bake(out, [FLAGSHIP, CONTROL], { prevOrigin, noAi: false, diagnoseGame })).rejects.toThrow("conflicting histories");
    expect(diagnoseGame).not.toHaveBeenCalled();
    expect(await snapshot(out)).toEqual(before);
  });

  it.each([
    ["404", false],
    ["text/html SPA fallback", true],
  ])("carries forward a legacy Slice 1 previous revision (baselines.json answers %s)", async (_label, spa) => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP, CONTROL]);
    await makeLegacy(published, a.revision);
    const origin = await serve(published, (p) => spa && p.endsWith("/baselines.json"));

    const out = await makeTempDir();
    const b = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin });
    expect(b.previousRevision).toBe(a.revision);
    expect(requests).toContain(`/revisions/${a.revision}/baselines.json`);
    expect(await snapshot(join(out, "revisions", a.revision))).toEqual(await snapshot(join(published, "revisions", a.revision)));
    expect(existsSync(join(out, "revisions", a.revision, "baselines.json"))).toBe(false);
    expect(existsSync(join(out, "revisions", b.revision, "baselines.json"))).toBe(true);
    await validatePublished(out);
    const v = verifyDist(out);
    expect(v.code, v.output).toBe(0);
  });

  it("fails closed when a Slice 2 previous revision lists a team file that is missing (zero writes)", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP, CONTROL]);
    await rm(join(published, "revisions", a.revision, "teams", "HOU.json"));
    const origin = await serve(published, () => false);

    const out = await makeTempDir();
    const err = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(new RegExp(`previous revision ${a.revision} could not be restored`));
    expect(requests).toContain(`/revisions/${a.revision}/teams/HOU.json`);
    expect(await snapshot(out)).toEqual({});
  });

  it("fails closed when a previous revision has corrupt literal-null baselines.json (zero writes)", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [FLAGSHIP, CONTROL]);
    await writeFile(join(published, "revisions", a.revision, "baselines.json"), "null\n");
    const origin = await serve(published, () => false);

    const out = await makeTempDir();
    const err = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(new RegExp(`previous revision ${a.revision} could not be restored`));
    expect(await snapshot(out)).toEqual({});
  });

  it("rejects a text/html manifest (SPA fallback) with zero writes", async () => {
    const origin = await serve(await makeTempDir(), () => true);
    const out = await makeTempDir();
    const err = await bake(out, [FLAGSHIP], { prevOrigin: origin }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(/previous manifest unreadable.*text\/html/);
    expect(await snapshot(out)).toEqual({});
  });

  it("rejects text/html revision files and aborts with zero writes", async () => {
    const published = await makeTempDir();
    await bake(published, [FLAGSHIP, CONTROL]);
    const origin = await serve(published, (p) => p.startsWith("/revisions/"));
    const out = await makeTempDir();
    const err = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(/could not be restored/);
    expect(await snapshot(out)).toEqual({});
  });

  it("restages prior revision from --prev-dir when local copy has index.json but is missing a game bundle", async () => {
    const backup = await makeTempDir();
    const a = await bake(backup, [FLAGSHIP, CONTROL]);

    // Publish identical revision A into `out`, then corrupt it by deleting one game bundle while keeping index.json.
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
    const deletedGame = join(out, "revisions", a.revision, "games", "0022600181.json");
    await rm(deletedGame);
    expect(existsSync(deletedGame)).toBe(false);

    // Next bake adds BOUNDARY and recovers the complete prior revision from `backup`.
    const b = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevDir: backup });
    expect(b.previousRevision).toBe(a.revision);
    expect(existsSync(deletedGame)).toBe(true);
    expect(GameBundleSchema.parse(await readJson(deletedGame)).gameId).toBe("0022600181");
  });

  it("a clean runner seeds the AI cache from the published revision: zero AI calls and the same revision", async () => {
    const published = await makeTempDir();
    const a = await bake(published, [CONTROL]);
    const first = dualRunners();
    const b = await bake(published, [FLAGSHIP, CONTROL], {
      noAi: false,
      aiRunners: first,
      aiCachePath: join(await makeTempDir(), "diagnoses.json"),
    });
    expect(first.map((x) => x.calls)).toEqual([1, 1]);
    expect(b.previousRevision).toBe(a.revision);
    const origin = await serve(published, () => false);

    const out = await makeTempDir();
    const freshCache = join(await makeTempDir(), "diagnoses.json");
    const second = dualRunners();
    const again = await bake(out, [FLAGSHIP, CONTROL], { noAi: false, aiRunners: second, aiCachePath: freshCache, prevOrigin: origin });
    expect(second.map((x) => x.calls)).toEqual([0, 0]);
    expect(again.aiCallsUsed).toBe(0);
    expect(again.revision).toBe(b.revision);
    expect(again.noOp).toBe(true);
    expect(again.previousRevision).toBe(a.revision);
    expect(await snapshot(join(out, "revisions"))).toEqual(await snapshot(join(published, "revisions")));
    expect(existsSync(freshCache)).toBe(true);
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

describe("abort gates (zero writes)", { timeout: BAKE_TIMEOUT }, () => {
  it("regression without --allow-regressions aborts and leaves the published site untouched", async () => {
    const out = await makeTempDir();
    const a = await bake(out, [FLAGSHIP, CONTROL]);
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
    const out = await makeTempDir();
    await bake(out, [FLAGSHIP, CONTROL]);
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
