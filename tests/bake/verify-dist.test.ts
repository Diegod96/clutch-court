import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { GameIndexSchema, SeasonBaselinesSchema, TeamShotProfileSchema } from "../../src/shared/schemas.js";
import { BASE, BOUNDARY, CONTROL, cleanupPublished, publish, readJson, validatePublished, verifyDist } from "./publish-helpers.js";

afterAll(cleanupPublished);

async function tree(role: "active" | "retained") {
  const { dir, runs: [prior, current] } = await publish([BASE, CONTROL], [BASE, CONTROL, BOUNDARY]);
  const revision = role === "active" ? current.revision : prior.revision;
  const root = join(dir, "revisions", revision);
  const index = GameIndexSchema.parse(await readJson(join(root, "index.json")));
  const games = index.games.map(({ gameId }) => join(root, "games", `${gameId}.json`));
  return { dir, root, first: games[0]!, second: games[1]!, manifest: current.manifest };
}

function rejected(dir: string, reason: RegExp) {
  const result = verifyDist(dir);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toMatch(reason);
}

for (const role of ["active", "retained"] as const) {
  it.each(["truncated", "null", "swapped", "empty", "missing", "extra", "directory", "symlink"] as const)(
    `rejects %s games in the ${role} revision`, async (kind) => {
      const { dir, first, second, root } = await tree(role);
      if (kind === "swapped") {
        const other = await readJson(second);
        await writeFile(second, JSON.stringify(await readJson(first)));
        await writeFile(first, JSON.stringify(other));
        await expect(validatePublished(dir)).rejects.toThrow();
      } else if (kind === "extra") {
        await writeFile(join(root, "games", "0000000000.json"), "{}");
      } else if (kind === "directory" || kind === "symlink" || kind === "missing") {
        await rm(first);
        if (kind === "directory") await mkdir(first);
        if (kind === "symlink") await symlink(second, first);
      } else {
        await writeFile(first, { truncated: '{"gameId":', null: "null", empty: "" }[kind]);
      }
      rejected(dir, /games inventory|games\/\d+\.json (is missing|is empty|does not parse|has gameId)/);
    },
  );

  it(`checks numeric team identity in the ${role} revision`, async () => {
    const { dir, root } = await tree(role);
    const baseline = SeasonBaselinesSchema.parse(await readJson(join(root, "baselines.json")));
    const path = join(root, "teams", `${baseline.teams[0]!.tricode}.json`);
    const profile = TeamShotProfileSchema.parse(await readJson(path));
    await writeFile(path, JSON.stringify({ ...profile, teamId: profile.teamId + 1 }));
    rejected(dir, /teamId/);
    await expect(validatePublished(dir)).rejects.toThrow();
  });

  it.each(["game", "baseline", "team"])(`rejects a mismatched %s revision in the ${role} tree`, async (kind) => {
    const { dir, root, first } = await tree(role);
    const baselinePath = join(root, "baselines.json");
    const baseline = SeasonBaselinesSchema.parse(await readJson(baselinePath));
    const teamPath = join(root, "teams", `${baseline.teams[0]!.tricode}.json`);
    const path = kind === "game" ? first : kind === "baseline" ? baselinePath : teamPath;
    await writeFile(path, JSON.stringify({ ...(await readJson(path) as object), revision: "wrong" }));
    rejected(dir, /has revision=wrong/);
  });

  it(`rejects an unsafe ${role} revision even if it resolves to the right folder`, async () => {
    const { dir, manifest } = await tree(role);
    const key = role === "active" ? "revision" : "previousRevision";
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, [key]: `../revisions/${manifest[key]}` }));
    rejected(dir, /invalid revision name/);
  });

  it(`rejects a mismatched ${role} index revision`, async () => {
    const { dir, root } = await tree(role);
    await writeFile(join(root, "index.json"), JSON.stringify({ revision: "wrong", games: [] }));
    rejected(dir, /index.json has revision=wrong/);
  });
}

it("accepts complete and legacy distributions but still checks legacy game bundles", async () => {
  const { dir, root, first } = await tree("retained");
  await validatePublished(dir);
  expect(verifyDist(dir)).toMatchObject({ code: 0, output: expect.stringContaining("verify-dist ok: revision=") });
  await rm(join(root, "baselines.json"));
  await rm(join(root, "teams"), { recursive: true });
  await validatePublished(dir);
  expect(verifyDist(dir).code).toBe(0);
  await writeFile(first, "{");
  rejected(dir, /does not parse/);
});

it.each(["index.json", "baselines.json", "games", "teams", ""])("rejects a symlink replacing revision artifact %s", async (name) => {
  const { dir, root } = await tree("active");
  const path = join(root, name);
  const target = join(dir, "moved");
  await rename(path, target);
  await symlink(target, path);
  rejected(dir, /must be a (regular file|directory)/);
});

it.each(["manifest.json", "index.json", "baselines.json"])("requires active %s", async (name) => {
  const { dir, root } = await tree("active");
  await rm(join(name === "manifest.json" ? dir : root, name));
  rejected(dir, /is missing/);
});
