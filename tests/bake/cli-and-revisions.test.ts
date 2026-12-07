import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BakeAbortError, BakeUsageError, type BakeCliOptions, type DiagnoseGameHook, parseBakeArgs, runBake } from "../../src/bake/cli.js";
import { BakeSourceError, DATASETS, fetchLiveSources } from "../../src/bake/sources.js";
import { type FindingId, GameBundleSchema, GameIndexSchema, ManifestSchema, type PublishedDiagnosis } from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT, cleanupTempDirs, makeTempDir } from "./helpers.js";

// Positive-fixture gate: optionally swap one default fixture dir for another while keeping "default fixtures" mode.
const swap = vi.hoisted(() => ({ from: null as string | null, to: null as string | null }));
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
      else out[r] = createHash("sha256").update(await readFile(join(d, e.name))).digest("hex");
    }
  };
  await walk(dir, "");
  return out;
}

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
  }
  return manifest;
}

afterAll(cleanupTempDirs);
afterEach(() => {
  swap.from = null;
  swap.to = null;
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
    expect(parseBakeArgs(["--fixtures", "--fixture-dirs=a,b", "--prev-dir=prev", "--prev-manifest", "m.json"])).toEqual({
      mode: "fixtures",
      noAi: false,
      fixtureDirs: ["a", "b"],
      prevDir: "prev",
      prevManifest: "m.json",
    });
  });

  it.each([
    [[]],
    [["--fixtures", "--live"]],
    [["--fixtures", "--bogus"]],
    [["--fixtures", "--no-ai=1"]],
    [["--fixtures", "--out"]],
    [["--fixtures", "--max-ai-calls=-1"]],
    [["--live", "--fixture-dirs=a"]],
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
});

describe("fetchLiveSources SHA-256 verification", () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  it("verifies downloads against GitHub release asset digests and fails closed before caching on mismatch", async () => {
    const payloads = new Map<string, Uint8Array>([
      [DATASETS.pbp.asset, new Uint8Array([1, 2, 3, 4])],
      [DATASETS.lineups.asset, new Uint8Array([5, 6, 7, 8])],
      [DATASETS.possessions.asset, new Uint8Array([9, 10, 11, 12])],
    ]);
    const makeFetch = (tamperPbp: boolean): typeof fetch =>
      (async (input) => {
        const url = String(input);
        const tagMatch = /\/releases\/tags\/([^/]+)$/.exec(url);
        if (tagMatch) {
          const entry = Object.values(DATASETS).find((d) => d.tag === tagMatch[1]);
          const bytes = entry ? payloads.get(entry.asset) : undefined;
          if (!entry || !bytes) return new Response("not found", { status: 404 });
          return new Response(JSON.stringify({ assets: [{ name: entry.asset, digest: `sha256:${sha(bytes)}` }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const asset = url.split("/").pop() ?? "";
        const bytes = payloads.get(asset);
        if (!bytes) return new Response("not found", { status: 404 });
        const body = tamperPbp && asset === DATASETS.pbp.asset ? new Uint8Array([99, 99]) : bytes;
        return new Response(body, { status: 200 });
      }) as typeof fetch;

    const okDir = await makeTempDir();
    const res = await fetchLiveSources({ cacheDir: okDir, includeTeamGameLogs: false, fetchImpl: makeFetch(false) });
    expect(res.pbpFiles).toHaveLength(1);
    expect(existsSync(join(okDir, DATASETS.pbp.asset))).toBe(true);

    const badDir = await makeTempDir();
    await expect(
      fetchLiveSources({ cacheDir: badDir, includeTeamGameLogs: false, fetchImpl: makeFetch(true) }),
    ).rejects.toThrow(BakeSourceError);
    expect(existsSync(join(badDir, DATASETS.pbp.asset))).toBe(false);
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
