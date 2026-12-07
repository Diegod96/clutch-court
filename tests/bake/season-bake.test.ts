import { describe, expect, it } from "vitest";
import { runDuckDbBake } from "../../src/bake/duckdb.js";
import { buildSeasonShotArtifacts } from "../../src/bake/seasonShots.js";
import { DEFAULT_FIXTURE_DIRS, loadFixtureSources } from "../../src/bake/sources.js";
import { BASELINE_VERSION, binShots, FALLBACK_LEAGUE_ZONE_FG, HALF_COURT_ZONES, mergeZoneSplits } from "../../src/shared/hexbin.js";
import { type GameBundle, GameBundleSchema, SeasonBaselinesSchema, TeamShotProfileSchema } from "../../src/shared/schemas.js";
import { BAKE_TIMEOUT } from "./helpers.js";

const META = { revision: "2026-12-02-test0001", schemaVersion: 1 };

const bakeBundles = async (dirs: readonly string[]) => {
  const r = await runDuckDbBake(await loadFixtureSources(dirs));
  return { result: r, bundles: r.games.map((g) => GameBundleSchema.parse(g)) };
};

let positive: Promise<GameBundle[]> | undefined;
const positiveBundles = () => (positive ??= bakeBundles(DEFAULT_FIXTURE_DIRS).then((x) => x.bundles));

const clone = <T>(v: T): T => structuredClone(v);

describe("buildSeasonShotArtifacts over the positive fixtures", { timeout: BAKE_TIMEOUT }, () => {
  it("emits strict-valid baselines and team profiles", async () => {
    const bundles = await positiveBundles();
    const { baselines, teamProfiles } = buildSeasonShotArtifacts(bundles, META);
    expect(SeasonBaselinesSchema.parse(baselines)).toEqual(baselines);
    expect(baselines).toMatchObject({ ...META, baselineVersion: BASELINE_VERSION, hexRadius: 15, ebPriorStrength: 15, gameCount: 4 });
    const tricodes = baselines.teams.map((t) => t.tricode);
    expect(tricodes).toEqual([...tricodes].sort());
    expect([...teamProfiles.keys()]).toEqual(tricodes);
    for (const [tri, profile] of teamProfiles) {
      expect(TeamShotProfileSchema.parse(profile)).toEqual(profile);
      expect(profile).toMatchObject({ revision: META.revision, tricode: tri });
      const fga = profile.players.map((p) => p.splits.all.totalFga);
      expect(fga).toEqual([...fga].sort((a, b) => b - a));
    }
    // MIN plays twice in the positive slate.
    expect(baselines.teams.find((t) => t.tricode === "MIN")?.games).toBe(2);
  });

  it("all-split totals reconcile: league = sum(teams) = sum(bundle.shots)", async () => {
    const bundles = await positiveBundles();
    const { baselines, teamProfiles } = buildSeasonShotArtifacts(bundles, META);
    const shotCount = bundles.reduce((n, b) => n + b.shots.length, 0);
    expect(shotCount).toBeGreaterThan(0);
    expect(baselines.league.all.totalFga).toBe(shotCount);
    expect(baselines.teams.reduce((n, t) => n + t.splits.all.fga, 0)).toBe(shotCount);
    expect([...teamProfiles.values()].reduce((n, t) => n + t.splits.all.totalFga, 0)).toBe(shotCount);
    expect(baselines.players.reduce((n, p) => n + p.splits.all.fga, 0)).toBe(shotCount);
    expect(baselines.league.q4.totalFga).toBe(bundles.reduce((n, b) => n + b.shots.filter((s) => s.period === 4).length, 0));
  });

  it("clutch split matches sql/04_metrics.sql clutchSplits (Q4 + OT) exactly", async () => {
    const bundles = await positiveBundles();
    const { baselines } = buildSeasonShotArtifacts(bundles, META);
    const splits = bundles.flatMap((b) => b.clutchSplits);
    const fga = splits.reduce((n, s) => n + s.fga, 0);
    const fgm = splits.reduce((n, s) => n + s.fgm, 0);
    expect(fga).toBeGreaterThan(0);
    expect(baselines.league.clutch.totalFga).toBe(fga);
    expect(baselines.league.clutch.totalFgm).toBe(fgm);
    // Per team, too.
    for (const t of baselines.teams) {
      const own = splits.filter((s) => s.teamId === t.teamId);
      expect(t.splits.clutch.fga).toBe(own.reduce((n, s) => n + s.fga, 0));
      expect(t.splits.clutch.fgm).toBe(own.reduce((n, s) => n + s.fgm, 0));
    }
  });

  it("leagueZonePriors are the all-split zone FG% rounded to 4 dp", async () => {
    const bundles = await positiveBundles();
    const { baselines } = buildSeasonShotArtifacts(bundles, META);
    for (const zone of HALF_COURT_ZONES) {
      const z = baselines.league.all.zones.find((r) => r.zone === zone);
      expect(z?.fga).toBeGreaterThan(0);
      const prior = baselines.leagueZonePriors[zone];
      expect(Math.round(prior * 1e4) / 1e4).toBe(prior);
      expect(prior).toBe(Math.round(((z?.fgm ?? 0) / (z?.fga ?? 1)) * 1e4) / 1e4);
    }
  });

  it("is deterministic and independent of bundle order", async () => {
    const bundles = await positiveBundles();
    const a = buildSeasonShotArtifacts(bundles, META);
    const b = buildSeasonShotArtifacts([...bundles].reverse(), META);
    expect(JSON.stringify(b.baselines)).toBe(JSON.stringify(a.baselines));
    expect(JSON.stringify([...b.teamProfiles])).toBe(JSON.stringify([...a.teamProfiles]));
  });

  it("throws when a shot's actionNumber is missing from bundle.plays", async () => {
    const [first, ...rest] = await positiveBundles();
    if (!first) throw new Error("no bundles");
    const broken = clone(first);
    const an = broken.shots[0]?.actionNumber;
    broken.plays = broken.plays.filter((p) => p.actionNumber !== an);
    expect(() => buildSeasonShotArtifacts([broken, ...rest], META)).toThrow(/has no play/);
  });

  it("rejects duplicate gameId, duplicate play actionNumber, and duplicate shot actionNumber", async () => {
    const [first] = await positiveBundles();
    if (!first) throw new Error("no bundles");
    expect(() => buildSeasonShotArtifacts([first, clone(first)], META)).toThrow(/duplicate gameId/);

    const dupPlay = clone(first);
    dupPlay.plays.push(clone(dupPlay.plays[0]!));
    expect(() => buildSeasonShotArtifacts([dupPlay], META)).toThrow(/duplicate play actionNumber/);

    const dupShot = clone(first);
    dupShot.shots.push(clone(dupShot.shots[0]!));
    expect(() => buildSeasonShotArtifacts([dupShot], META)).toThrow(/duplicate shot actionNumber/);
  });

  it("handles empty bundle list and zero-shot teams using fallback league zone priors", async () => {
    const empty = buildSeasonShotArtifacts([], META);
    expect(empty.baselines.gameCount).toBe(0);
    expect(empty.baselines.teams).toEqual([]);
    expect(empty.baselines.leagueZonePriors).toEqual(FALLBACK_LEAGUE_ZONE_FG);

    const [first] = await positiveBundles();
    if (!first) throw new Error("no bundles");
    const noShots = clone(first);
    noShots.shots = [];
    const res = buildSeasonShotArtifacts([noShots], META);
    expect(res.baselines.teams).toHaveLength(2);
    expect(res.baselines.leagueZonePriors).toEqual(FALLBACK_LEAGUE_ZONE_FG);
    expect(res.teamProfiles.get(noShots.home.tricode)?.players).toEqual([]);
  });
});

describe("traded player", { timeout: BAKE_TIMEOUT }, () => {
  it("appears once in baselines.players, in both team files, and merges bit-for-bit", async () => {
    const bundles = clone(await positiveBundles());
    const flagship = bundles.find((b) => b.gameId === "0022600110");
    const control = bundles.find((b) => b.gameId === "0022600181");
    if (!flagship || !control) throw new Error("missing fixture bundles");

    // Busiest DEN shooter in the flagship "is traded" to HOU: the busiest HOU shooter's shots in the control game become his.
    const topShooter = (b: GameBundle, teamId: number) => {
      const n = new Map<number, number>();
      for (const s of b.shots) if (s.teamId === teamId) n.set(s.personId, (n.get(s.personId) ?? 0) + 1);
      return [...n.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0]?.[0] ?? 0;
    };
    const traded = topShooter(flagship, flagship.home.teamId);
    const replaced = topShooter(control, control.home.teamId);
    const name = flagship.shots.find((s) => s.personId === traded)?.playerName ?? "";
    for (const s of control.shots) {
      if (s.personId === replaced) Object.assign(s, { personId: traded, playerName: name });
    }

    const { baselines, teamProfiles } = buildSeasonShotArtifacts(bundles, META);
    const entries = baselines.players.filter((p) => p.personId === traded);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (!entry) throw new Error("traded player missing");

    const den = teamProfiles.get(flagship.home.tricode)?.players.find((p) => p.personId === traded);
    const hou = teamProfiles.get(control.home.tricode)?.players.find((p) => p.personId === traded);
    if (!den || !hou) throw new Error("traded player missing from a team file");
    const ordered = [
      [flagship.home.tricode, den.splits.all.totalFga],
      [control.home.tricode, hou.splits.all.totalFga],
    ].sort((a, b) => Number(b[1]) - Number(a[1]) || String(a[0]).localeCompare(String(b[0])));
    expect(entry.teamTricodes).toEqual(ordered.map((x) => x[0]));
    expect(entry.primaryTricode).toBe(ordered[0]?.[0]);
    expect(entry.playerName).toBe(name);
    expect(entry.splits.all.fga).toBe(den.splits.all.totalFga + hou.splits.all.totalFga);

    // Single-pass binShots over every one of his shots == additive merge of the two team-file splits.
    const playsOf = (b: GameBundle) => new Map(b.plays.map((p) => [p.actionNumber, p]));
    const mine = bundles.flatMap((b) => {
      const plays = playsOf(b);
      return b.shots
        .filter((s) => s.personId === traded)
        .map((s) => {
          const p = plays.get(s.actionNumber);
          const isClutch = !!p && p.period >= 4 && Math.abs(p.preScoreHome - p.preScoreAway) <= 5 && p.secondsRemaining <= 300;
          return { xLegacy: s.xLegacy, yLegacy: s.yLegacy, zone: s.zone, shotValue: s.shotValue, isMade: s.isMade, isQ4: s.period === 4, isClutch };
        });
    });
    const priors = baselines.leagueZonePriors;
    const single = {
      all: binShots(mine, priors),
      q4: binShots(mine.filter((s) => s.isQ4), priors),
      clutch: binShots(mine.filter((s) => s.isClutch), priors),
    };
    for (const split of ["all", "q4", "clutch"] as const) {
      const merged = mergeZoneSplits([den.splits[split], hou.splits[split]]);
      expect(merged).toEqual(single[split]);
      expect(JSON.stringify(merged)).toBe(JSON.stringify(single[split]));
    }
  });
});

describe("unpublished games never leak", { timeout: BAKE_TIMEOUT }, () => {
  it.each([
    ["quarantined", "fixtures/negative/shifted-row"],
    ["pending", "fixtures/negative/missing-game"],
  ])("a %s game is absent from baselines.json and teams/*.json", async (status, negativeDir) => {
    const dirs = ["fixtures/flagship-collapse", "fixtures/control-game", "fixtures/boundary-peak7", negativeDir];
    const { result, bundles } = await bakeBundles(dirs);
    const bad = result.statuses.find((s) => s.gameId === "0022600203");
    expect(bad?.status).toBe(status);
    expect(bundles.map((b) => b.gameId)).not.toContain("0022600203");

    const { baselines, teamProfiles } = buildSeasonShotArtifacts(bundles, META);
    expect(baselines.gameCount).toBe(3);
    // ATL / LAL only play in 0022600203.
    expect(baselines.teams.map((t) => t.tricode)).toEqual(["DEN", "HOU", "LAC", "MIN", "NOP"]);
    expect([...teamProfiles.keys()]).toEqual(["DEN", "HOU", "LAC", "MIN", "NOP"]);
    expect(baselines.league.all.totalFga).toBe(bundles.reduce((n, b) => n + b.shots.length, 0));
  });
});
