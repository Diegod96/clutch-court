#!/usr/bin/env node
// Post-build gate for the static bundle: `node scripts/verify-dist.mjs [dir]` (default "dist").
// Checks manifest + revision integrity and keeps the file count under the Cloudflare
// Workers Static Assets cap (20,000) with a safety margin (< 15,000).
import { appendFileSync, readFileSync, readdirSync, statSync } from "node:fs";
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
  for (const g of index.games) {
    const gamePath = join(revDir, "games", `${g?.gameId}.json`);
    let size = 0;
    try {
      size = statSync(gamePath).size;
    } catch {
      fail(`${gamePath} is missing (listed in ${revDir}/index.json)`);
    }
    if (size === 0) fail(`${gamePath} is empty`);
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
