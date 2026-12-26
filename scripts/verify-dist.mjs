#!/usr/bin/env node
// Post-build gate for the static bundle: `node scripts/verify-dist.mjs [dir]` (default "dist").
// Checks manifest + revision integrity (game bundles, Slice 2 baselines + team profiles) and keeps the
// file count under the Cloudflare Workers Static Assets cap (20,000) with a safety margin (< 15,000).
import { appendFileSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MAX_FILES = 15000;
const dir = process.argv[2] ?? "dist";

const fail = (msg) => {
  console.error(`::error::verify-dist: ${msg}`);
  process.exit(1);
};

const inspect = (path) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (err) {
    fail(`cannot inspect ${path}: ${err.message}`);
  }
};

const requireDirectory = (path) => {
  if (!inspect(path)?.isDirectory()) fail(`${path} must be a directory`);
};

const readJson = (path) => {
  const file = inspect(path);
  if (!file) fail(`${path} is missing`);
  if (!file.isFile()) fail(`${path} must be a regular file`);
  if (file.size === 0) fail(`${path} is empty`);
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
  if (expected.size === 0 && !inspect(path)) return;
  requireDirectory(path);
  const entries = readdirSync(path, { withFileTypes: true });
  const names = new Set(entries.map((entry) => entry.name));
  for (const name of expected) {
    if (!names.has(name)) fail(`${join(path, name)} is missing`);
  }
  if (entries.length !== expected.size || entries.some((entry) => !entry.isFile() || !expected.has(entry.name))) {
    fail(`${path} inventory does not match revision metadata`);
  }
};

const manifest = readJson(join(dir, "manifest.json"));
const { revision, previousRevision } = manifest ?? {};
const revisions = previousRevision === null ? [revision] : [revision, previousRevision];
for (const rev of revisions) {
  if (typeof rev !== "string" || !/^[A-Za-z0-9_-]+$/.test(rev)) fail("manifest has an invalid revision name");
}

requireDirectory(join(dir, "revisions"));
for (const rev of revisions) {
  const revDir = join(dir, "revisions", rev);
  requireDirectory(revDir);
  const index = readJson(join(revDir, "index.json"));
  if (index?.revision !== rev) fail(`${revDir}/index.json has revision=${index?.revision}, expected ${rev}`);
  if (!Array.isArray(index.games)) fail(`${revDir}/index.json has no games array`);
  const gameFiles = new Set();
  for (const g of index.games) {
    if (typeof g?.gameId !== "string" || !/^\d{10}$/.test(g.gameId)) fail(`${revDir}/index.json has invalid gameId=${JSON.stringify(g?.gameId)}`);
    const file = `${g.gameId}.json`;
    if (gameFiles.has(file)) fail(`${revDir}/index.json has duplicate gameId=${g.gameId}`);
    gameFiles.add(file);
  }
  verifyInventory(join(revDir, "games"), gameFiles);
  for (const { gameId } of index.games) {
    const gamePath = join(revDir, "games", `${gameId}.json`);
    const game = readJson(gamePath);
    // Game bundles normally omit revision. Reject a conflicting value if one is supplied.
    if (game?.revision !== undefined && game.revision !== rev) fail(`${gamePath} has revision=${game.revision}, expected ${rev}`);
    if (game?.gameId !== gameId) fail(`${gamePath} has gameId=${game?.gameId}, expected ${gameId}`);
  }
  // Slice 2 season artifacts: required on the active revision; a carried-forward legacy Slice 1
  // previous revision (no baselines.json) is allowed.
  const baselinesPath = join(revDir, "baselines.json");
  if (rev !== revision && !inspect(baselinesPath)) {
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
    if (!Number.isSafeInteger(team.teamId) || team.teamId <= 0) fail(`${baselinesPath} has invalid teamId for ${team.tricode}`);
  }
  verifyInventory(join(revDir, "teams"), new Set([...seenTeams].map((tri) => `${tri}.json`)));
  for (const team of baselines.teams) {
    const teamPath = join(revDir, "teams", `${team.tricode}.json`);
    const profile = readJson(teamPath);
    if (profile?.revision !== rev || profile?.tricode !== team.tricode)
      fail(`${teamPath} has revision=${profile?.revision} tricode=${profile?.tricode}, expected ${rev} ${team.tricode}`);
    if (profile.teamId !== team.teamId) fail(`${teamPath} has teamId=${profile.teamId}, expected ${team.teamId}`);
  }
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
