// Shared offline helpers for the runBake suites: real fixture bakes, published-output checks and copied starting states.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, readlink, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BaseMessage } from "@langchain/core/messages";
import { expect } from "vitest";
import type { StructuredDiagnosisRunner } from "../../src/bake/ai/providers.js";
import { type BakeCliOptions, type BakeRunResult, runBake } from "../../src/bake/cli.js";
import { REPO_ROOT } from "../../src/bake/sources.js";
import { GameBundleSchema, GameIndexSchema, ManifestSchema, type Provider, SeasonBaselinesSchema, TeamShotProfileSchema } from "../../src/shared/schemas.js";
import { cleanupTempDirs, makeTempDir } from "./helpers.js";

export const FLAGSHIP = "fixtures/flagship-collapse";
export const BOUNDARY = "fixtures/boundary-peak7";
export const CONTROL = "fixtures/control-game";
export const BASE = "fixtures/synthetic-base";
export const silent = () => {};

export const bake = (outDir: string, fixtureDirs: string[] | undefined, extra: Partial<BakeCliOptions> = {}) =>
  runBake({ mode: "fixtures", noAi: true, outDir, log: silent, ...(fixtureDirs ? { fixtureDirs } : {}), ...extra });

export const readJson = async (p: string): Promise<unknown> => JSON.parse(await readFile(p, "utf8"));

/** Relative path -> sha256 for every file under `dir` (null when `dir` does not exist). */
export async function snapshot(dir: string): Promise<Record<string, string> | null> {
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
export function dossierRunner(provider: Provider): StructuredDiagnosisRunner & { calls: number } {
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
export const dualRunners = () => [dossierRunner("anthropic"), dossierRunner("openai")] as const;
export const gameBundle = async (outDir: string, rev: string, gameId: string) =>
  GameBundleSchema.parse(await readJson(join(outDir, "revisions", rev, "games", `${gameId}.json`)));

export const revisionsOnDisk = async (outDir: string) => (await readdir(join(outDir, "revisions"))).sort();

/** Validates manifest + every kept revision on disk against the Zod contracts. */
export async function validatePublished(outDir: string) {
  const manifest = ManifestSchema.parse(await readJson(join(outDir, "manifest.json")));
  for (const rev of [manifest.revision, ...(manifest.previousRevision ? [manifest.previousRevision] : [])]) {
    const index = GameIndexSchema.parse(await readJson(join(outDir, "revisions", rev, "index.json")));
    expect(index.revision).toBe(rev);
    const files = (await readdir(join(outDir, "revisions", rev, "games"))).sort();
    expect(files).toEqual(index.games.map((g) => `${g.gameId}.json`).sort());
    for (const { gameId } of index.games) {
      expect((await gameBundle(outDir, rev, gameId)).gameId).toBe(gameId);
    }
    // Season artifacts: required on the active revision, optional on a legacy Slice 1 previous revision.
    const baselinesPath = join(outDir, "revisions", rev, "baselines.json");
    if (rev !== manifest.revision && !existsSync(baselinesPath)) continue;
    const baselines = SeasonBaselinesSchema.parse(await readJson(baselinesPath));
    expect(baselines.revision).toBe(rev);
    const teamFiles = (await readdir(join(outDir, "revisions", rev, "teams"))).sort();
    expect(teamFiles).toEqual(baselines.teams.map((t) => `${t.tricode}.json`).sort());
    for (const t of baselines.teams) {
      const profile = TeamShotProfileSchema.parse(await readJson(join(outDir, "revisions", rev, "teams", `${t.tricode}.json`)));
      expect([profile.revision, profile.tricode, profile.teamId]).toEqual([rev, t.tricode, t.teamId]);
    }
  }
  return manifest;
}

/** Runs the real dist gate (`scripts/verify-dist.mjs`) against `dir`; returns its exit code and output. */
export function verifyDist(dir: string): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "verify-dist.mjs"), dir], { encoding: "utf8", stdio: "pipe" });
    return { code: 0, output };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, output: `${e.stdout}${e.stderr}` };
  }
}

type Slate = readonly string[];
interface Pristine {
  dir: string;
  runs: BakeRunResult[];
  files: Awaited<ReturnType<typeof snapshot>>;
}
const pristine = new Map<string, Promise<Pristine>>();
let copies = 0;

/** Bakes `slates` in order into one directory, once per test file. Never hand this directory to a test. */
function bakePristine(slates: readonly Slate[]): Promise<Pristine> {
  const key = JSON.stringify(slates);
  let entry = pristine.get(key);
  if (!entry) {
    entry = (async () => {
      const dir = await makeTempDir();
      const parent = slates.length > 1 ? await bakePristine(slates.slice(0, -1)) : null;
      if (parent) await cp(parent.dir, dir, { recursive: true });
      const run = await bake(dir, [...slates.at(-1)!]);
      expect(await readJson(join(dir, "manifest.json"))).toEqual(run.manifest);
      return { dir, runs: [...(parent?.runs ?? []), run], files: await snapshot(dir) };
    })();
    pristine.set(key, entry);
  }
  return entry;
}

/**
 * Starting state for a test: a private output directory in which each slate was baked in order.
 * The bakes are real but shared; every caller gets its own copy. Revision files are byte-identical, but each
 * manifest gets its own timestamps, as separate bakes would, so a test can tell one copy's manifest from another's.
 * Call it before arming any mock: the first caller runs the bake that later callers copy.
 */
export async function publish<const S extends readonly Slate[]>(...slates: S): Promise<{ dir: string; runs: { [K in keyof S]: BakeRunResult } }> {
  const source = await bakePristine(slates);
  const dir = await makeTempDir();
  await cp(source.dir, dir, { recursive: true });
  const runs = structuredClone(source.runs).map((run) => ({ ...run, outDir: dir }));
  const { manifest } = runs.at(-1)!;
  manifest.checkedAt = manifest.builtAt = new Date(Date.UTC(2026, 11, 3) + copies++ * 1000).toISOString();
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  return { dir, runs: runs as { [K in keyof S]: BakeRunResult } };
}

/** afterAll: fails if any test changed a shared bake, then removes all temp dirs. */
export async function cleanupPublished(): Promise<void> {
  try {
    for (const { dir, files } of await Promise.all(pristine.values())) expect(await snapshot(dir)).toEqual(files);
  } finally {
    pristine.clear();
    await cleanupTempDirs();
  }
}
