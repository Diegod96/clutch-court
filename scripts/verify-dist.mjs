#!/usr/bin/env node
// Post-build gate for the static bundle: `node scripts/verify-dist.mjs [dir]` (default "dist").
// Checks manifest + revision integrity (game bundles, Slice 2 baselines + team profiles) and keeps the
// file count under the Cloudflare Workers Static Assets cap (20,000) with a safety margin (< 15,000).
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_FILES = 15000;
const dir = process.argv[2] ?? "dist";

const fail = (msg) => {
  console.error(`::error::verify-dist: ${msg}`);
  process.exit(1);
};

const readJson = (path) => {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    fail(`${path} is missing`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    fail(`${path} does not parse as JSON: ${err.message}`);
  }
};

const verifyInventory = (path, expected) => {
  let directory;
  try {
    directory = lstatSync(path);
  } catch (err) {
    if (err.code === "ENOENT" && expected.size === 0) return;
    fail(`cannot inspect ${path}: ${err.message}`);
  }
  if (!directory.isDirectory()) fail(`${path} must be a directory`);
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.length !== expected.size || entries.some((entry) => !entry.isFile() || !expected.has(entry.name))) {
    fail(`${path} inventory does not match revision metadata`);
  }
};

const manifest = readJson(join(dir, "manifest.json"));
const { revision, previousRevision } = manifest ?? {};
if (typeof revision !== "string" || revision === "") fail("manifest.revision must be a non-empty string");
if (previousRevision !== null && typeof previousRevision !== "string")
  fail("manifest.previousRevision must be a string or null");

for (const rev of previousRevision == null ? [revision] : [revision, previousRevision]) {
  const revDir = join(dir, "revisions", rev);
  const index = readJson(join(revDir, "index.json"));
  if (index?.revision !== rev) fail(`${revDir}/index.json has revision=${index?.revision}, expected ${rev}`);
  if (!Array.isArray(index.games)) fail(`${revDir}/index.json has no games array`);
  const gameFiles = new Set();
  for (const g of index.games) {
    if (typeof g?.gameId !== "string" || !/^\d{10}$/.test(g.gameId)) fail(`${revDir}/index.json has invalid gameId=${JSON.stringify(g?.gameId)}`);
    const file = `${g.gameId}.json`;
    if (gameFiles.has(file)) fail(`${revDir}/index.json has duplicate gameId=${g.gameId}`);
    gameFiles.add(file);
    const gamePath = join(revDir, "games", file);
    let size = 0;
    try {
      size = statSync(gamePath).size;
    } catch {
      fail(`${gamePath} is missing (listed in ${revDir}/index.json)`);
    }
    if (size === 0) fail(`${gamePath} is empty`);
  }
  verifyInventory(join(revDir, "games"), gameFiles);
  // Slice 2 season artifacts: required on the active revision; a carried-forward legacy Slice 1
  // previous revision (no baselines.json) is allowed.
  const baselinesPath = join(revDir, "baselines.json");
  if (rev !== revision && !existsSync(baselinesPath)) {
    verifyInventory(join(revDir, "teams"), new Set());
    continue;
  }
  const baselines = readJson(baselinesPath);
  if (baselines?.revision !== rev) fail(`${baselinesPath} has revision=${baselines?.revision}, expected ${rev}`);
  if (baselines.gameCount !== index.games.length) {
    fail(`${baselinesPath} gameCount=${baselines.gameCount}, expected ${index.games.length} indexed games`);
  }
  if (!Array.isArray(baselines.teams)) fail(`${baselinesPath} has no teams array`);
  const seenTeams = new Set();
  for (const team of baselines.teams) {
    if (typeof team?.tricode !== "string" || !/^[A-Z]{2,4}$/.test(team.tricode)) {
      fail(`${baselinesPath} has invalid team tricode=${JSON.stringify(team?.tricode)}`);
    }
    if (seenTeams.has(team.tricode)) fail(`${baselinesPath} has duplicate team tricode=${team.tricode}`);
    seenTeams.add(team.tricode);
    const teamPath = join(revDir, "teams", `${team.tricode}.json`);
    let st;
    try {
      st = statSync(teamPath);
    } catch {
      fail(`${teamPath} is missing (listed in ${baselinesPath})`);
    }
    if (!st.isFile() || st.size === 0) fail(`${teamPath} is missing or empty`);
    const profile = readJson(teamPath);
    if (profile?.revision !== rev || profile?.tricode !== team.tricode)
      fail(`${teamPath} has revision=${profile?.revision} tricode=${profile?.tricode}, expected ${rev} ${team.tricode}`);
  }
  verifyInventory(join(revDir, "teams"), new Set([...seenTeams].map((tri) => `${tri}.json`)));
}

let files;
try {
  files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
} catch (err) {
  fail(`cannot list ${dir}: ${err.message}`);
}
if (files >= MAX_FILES) fail(`${dir} has ${files} files (limit < ${MAX_FILES})`);

console.log(`verify-dist ok: revision=${revision} previousRevision=${previousRevision ?? "none"} files=${files}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `revision=${revision}\n`);
