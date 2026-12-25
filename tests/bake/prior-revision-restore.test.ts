import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadDiagnosisCache, saveDiagnosisCache } from "../../src/bake/ai/cache.js";
import { BakeAbortError, type DiagnoseGameHook } from "../../src/bake/cli.js";
import { GameBundleSchema, GameIndexSchema, SeasonBaselinesSchema } from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT, makeTempDir } from "./helpers.js";
import {
  bake,
  BOUNDARY,
  cleanupPublished,
  CONTROL,
  dualRunners,
  FLAGSHIP,
  gameBundle,
  publish,
  readJson,
  revisionsOnDisk,
  snapshot,
  validatePublished,
  verifyDist,
} from "./publish-helpers.js";

afterAll(cleanupPublished);

/** Strips the Slice 2 season artifacts from a published revision, leaving a legacy Slice 1 revision. */
async function makeLegacy(outDir: string, rev: string) {
  await rm(join(outDir, "revisions", rev, "baselines.json"));
  await rm(join(outDir, "revisions", rev, "teams"), { recursive: true });
}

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
    const { dir: published, runs: [a] } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [a] } = await publish([FLAGSHIP]);
    const { dir: out, runs: [, b] } = await publish([FLAGSHIP], [FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [deployed] } = await publish([FLAGSHIP, CONTROL]);
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: out, runs: [first] } = await publish([FLAGSHIP]);
    const { dir: published } = await publish([FLAGSHIP]);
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
    const { dir: published, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    await withoutIndexedGame(published, ab.revision, "0022600181");
    const prevOrigin = await serve(published, () => false);
    const out = await makeTempDir();

    await expect(bake(out, [FLAGSHIP, BOUNDARY], { prevOrigin, allowRegressions: ["0022600181"] }))
      .rejects.toThrow(/could not be restored.*gameCount 2 != indexed game count 1/);
    expect(requests.some((path) => path.includes("/games/"))).toBe(false);
    expect(await snapshot(out)).toEqual({});
  });

  it("does not treat a lower self-consistent cache count as proof that a declared game vanished", async () => {
    const { dir: published, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: backup, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    const backupDir = join(backup, "revisions", ab.revision);
    const backupIndex = await readFile(join(backupDir, "index.json"));
    const options = { [source]: source === "prevDir" ? backup : join(backup, "manifest.json") };
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [ab] } = await publish([FLAGSHIP, CONTROL]);
    await rm(join(published, "revisions", ab.revision, "baselines.json"));
    const prevOrigin = await serve(published, () => false);
    const out = await makeTempDir();

    await expect(bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin })).rejects.toThrow(/could not be restored.*discard known team profiles/);
    expect(requests).toContain(`/revisions/${ab.revision}/teams/HOU.json`);
    expect(requests.some((path) => path.includes("/games/"))).toBe(false);
    expect(await snapshot(out)).toEqual({});
  });

  it("prefers the deployed rollback pointer when the active revisions agree", async () => {
    const { dir: published, runs: [ab, abc] } = await publish([FLAGSHIP, CONTROL], [FLAGSHIP, CONTROL, BOUNDARY]);
    const restored = await bake(published, [FLAGSHIP, CONTROL], { allowRegressions: ["0022600335"] });
    expect(restored.revision).toBe(ab.revision);
    expect(restored.previousRevision).toBe(abc.revision);

    const { dir: out, runs: [a, local] } = await publish([FLAGSHIP], [FLAGSHIP, CONTROL]);
    expect(local.previousRevision).toBe(a.revision);
    const prevOrigin = await serve(published, () => false);
    const next = await bake(out, [FLAGSHIP, CONTROL], { prevOrigin });

    expect(next.noOp).toBe(true);
    expect(next.previousRevision).toBe(abc.revision);
    expect(await revisionsOnDisk(out)).toEqual([ab.revision, abc.revision].sort());
    expect(await snapshot(join(out, "revisions", abc.revision))).toEqual(await snapshot(join(published, "revisions", abc.revision)));
    await validatePublished(out);
  });

  it.each(["team profiles without baselines", "game not declared in index"])("rejects %s locally and restores from a complete origin", async (corruption) => {
    const { dir: published, runs: [prior] } = await publish([FLAGSHIP, CONTROL]);
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: out, runs: [first] } = await publish([FLAGSHIP]);
    await makeLegacy(out, first.revision);
    const prior = join(out, "revisions", first.revision);
    const before = await snapshot(prior);

    const next = await bake(out, [FLAGSHIP, CONTROL]);
    expect(next.previousRevision).toBe(first.revision);
    expect(await snapshot(prior)).toEqual(before);
    expect(verifyDist(out).code).toBe(0);
  });

  it("restores a deployed successor of the cached local revision", async () => {
    const { dir: published, runs: [a, b] } = await publish([FLAGSHIP], [FLAGSHIP, CONTROL]);
    const out = await makeTempDir();
    expect((await bake(out, [FLAGSHIP])).revision).toBe(a.revision);
    const prevOrigin = await serve(published, () => false);

    const c = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin });
    expect(c.previousRevision).toBe(b.revision);
    expect(await revisionsOnDisk(out)).toEqual([b.revision, c.revision].sort());
    await validatePublished(out);
  });

  it("rejects unrelated local and explicit histories before AI or publication", async () => {
    const { dir: published } = await publish([FLAGSHIP]);
    const { dir: out } = await publish([CONTROL]);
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
    const { dir: published, runs: [a] } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [a] } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [a] } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published } = await publish([FLAGSHIP, CONTROL]);
    const origin = await serve(published, (p) => p.startsWith("/revisions/"));
    const out = await makeTempDir();
    const err = await bake(out, [FLAGSHIP, CONTROL, BOUNDARY], { prevOrigin: origin }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BakeAbortError);
    expect((err as Error).message).toMatch(/could not be restored/);
    expect(await snapshot(out)).toEqual({});
  });

  it("restages prior revision from --prev-dir when local copy has index.json but is missing a game bundle", async () => {
    const { dir: backup, runs: [a] } = await publish([FLAGSHIP, CONTROL]);

    // Publish identical revision A into `out`, then corrupt it by deleting one game bundle while keeping index.json.
    const { dir: out } = await publish([FLAGSHIP, CONTROL]);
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
    const { dir: published, runs: [a] } = await publish([CONTROL]);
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

  it("an on-disk AI cache entry wins over the published diagnosis for the same game", async () => {
    const out = await makeTempDir();
    const aiCachePath = join(await makeTempDir(), "diagnoses.json");
    const { revision } = await bake(out, [FLAGSHIP], { noAi: false, aiRunners: dualRunners(), aiCachePath });
    const published = await gameBundle(out, revision, "0022600110");

    // Same cache keys, but each claim now cites a different eligible play than the published bundle does.
    const cache = await loadDiagnosisCache(aiCachePath);
    const cited = published.dossier.findings[0]!.eligibleActionNumbers[1]!;
    for (const entry of Object.values(cache)) entry.claims[0]!.exampleActionNumbers = [cited];
    await saveDiagnosisCache(aiCachePath, cache);

    const runners = dualRunners();
    const again = await bake(out, [FLAGSHIP], { noAi: false, aiRunners: runners, aiCachePath });
    expect(runners.map((x) => x.calls)).toEqual([0, 0]);
    expect(again.previousRevision).toBe(revision);
    const { diagnoses } = await gameBundle(out, again.revision, "0022600110");
    expect(diagnoses.map((d) => d.claims[0]?.exampleActionNumbers)).toEqual([[cited], [cited]]);
    expect(published.diagnoses.map((d) => d.claims[0]?.exampleActionNumbers)).not.toContainEqual([cited]);
  });
});
