// Slice 2 season shot aggregation over published game bundles: `baselines.json` + `teams/<TRICODE>.json`.
// Pure and deterministic. Only published bundles are passed in, so pending / quarantined games never leak.
import {
  BASELINE_VERSION,
  binShots,
  EB_PRIOR_STRENGTH,
  FALLBACK_LEAGUE_ZONE_FG,
  HALF_COURT_ZONES,
  HEX_RADIUS,
  type HexbinShotInput,
} from "../shared/hexbin.js";
import {
  type BakedShot,
  type FoldedPlay,
  type GameBundle,
  type LeagueZonePriors,
  type PlayerBaselineIndexEntry,
  type SeasonBaselines,
  SeasonBaselinesSchema,
  type SeasonShotSplitData,
  type SeasonSplit,
  type SplitCountsSummary,
  type TeamBaselineSummary,
  type TeamShotProfile,
  TeamShotProfileSchema,
} from "../shared/schemas.js";

export interface SeasonShotArtifacts {
  baselines: SeasonBaselines;
  /** Keyed by tricode, in tricode order. */
  teamProfiles: Map<string, TeamShotProfile>;
}

interface ClassifiedShot extends HexbinShotInput {
  personId: number;
  playerName: string;
  isQ4: boolean;
  isClutch: boolean;
}

interface ShotBuckets {
  all: ClassifiedShot[];
  q4: ClassifiedShot[];
  clutch: ClassifiedShot[];
}

const emptyBuckets = (): ShotBuckets => ({ all: [], q4: [], clutch: [] });

function addShot(b: ShotBuckets, s: ClassifiedShot): void {
  b.all.push(s);
  if (s.isQ4) b.q4.push(s);
  if (s.isClutch) b.clutch.push(s);
}

const SPLITS: readonly SeasonSplit[] = ["all", "q4", "clutch"];

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function binBuckets(b: ShotBuckets, priors: LeagueZonePriors): Record<SeasonSplit, SeasonShotSplitData> {
  return { all: binShots(b.all, priors), q4: binShots(b.q4, priors), clutch: binShots(b.clutch, priors) };
}

const counts = (s: SeasonShotSplitData): SplitCountsSummary => ({ fga: s.totalFga, fgm: s.totalFgm, pts: s.totalPts });

const sumCounts = (xs: readonly SplitCountsSummary[]): SplitCountsSummary =>
  xs.reduce((acc, c) => ({ fga: acc.fga + c.fga, fgm: acc.fgm + c.fgm, pts: acc.pts + c.pts }), { fga: 0, fgm: 0, pts: 0 });

/** `sql/04_metrics.sql` clutch predicate: period >= 4, strictly pre-action |margin| <= 5, final 5:00. */
function classify(bundle: GameBundle, shot: BakedShot, playsByAction: Map<number, GameBundle["plays"][number]>): ClassifiedShot {
  const play = playsByAction.get(shot.actionNumber);
  if (!play) throw new Error(`season bake: game ${bundle.gameId} shot actionNumber ${shot.actionNumber} has no play`);
  return {
    xLegacy: shot.xLegacy,
    yLegacy: shot.yLegacy,
    zone: shot.zone,
    shotValue: shot.shotValue,
    isMade: shot.isMade,
    personId: shot.personId,
    playerName: shot.playerName,
    isQ4: shot.period === 4,
    isClutch: play.period >= 4 && Math.abs(play.preScoreHome - play.preScoreAway) <= 5 && play.secondsRemaining <= 300,
  };
}

/** Most frequent non-empty name; ties break to the lexicographically smallest; fallback `Player #<id>`. */
function canonicalName(personId: number, names: Map<string, number>): string {
  let best: string | null = null;
  let bestN = 0;
  for (const [name, n] of names) {
    if (name === "") continue;
    if (n > bestN || (n === bestN && best !== null && byString(name, best) < 0)) {
      best = name;
      bestN = n;
    }
  }
  return best ?? `Player #${personId}`;
}

export function buildSeasonShotArtifacts(
  bundles: readonly GameBundle[],
  meta: { revision: string; schemaVersion: number },
): SeasonShotArtifacts {
  const league = emptyBuckets();
  const teams = new Map<string, { teamId: number; tricode: string; games: Set<string>; shots: ShotBuckets; players: Map<number, ShotBuckets> }>();
  const names = new Map<number, Map<string, number>>();

  const sorted = [...bundles].sort((a, b) => byString(a.gameId, b.gameId));
  const seenGames = new Set<string>();
  for (const bundle of sorted) {
    if (seenGames.has(bundle.gameId)) throw new Error(`season bake: duplicate gameId ${bundle.gameId}`);
    seenGames.add(bundle.gameId);
    const playsByAction = new Map<number, FoldedPlay>();
    for (const p of bundle.plays) {
      if (playsByAction.has(p.actionNumber)) {
        throw new Error(`season bake: game ${bundle.gameId} has duplicate play actionNumber ${p.actionNumber}`);
      }
      playsByAction.set(p.actionNumber, p);
    }
    const sides = [bundle.home, bundle.away];
    for (const side of sides) {
      let team = teams.get(side.tricode);
      if (!team) teams.set(side.tricode, (team = { teamId: side.teamId, tricode: side.tricode, games: new Set(), shots: emptyBuckets(), players: new Map() }));
      if (team.teamId !== side.teamId) throw new Error(`season bake: tricode ${side.tricode} maps to teamIds ${team.teamId} and ${side.teamId}`);
      team.games.add(bundle.gameId);
    }
    const seenShots = new Set<number>();
    for (const shot of bundle.shots) {
      if (seenShots.has(shot.actionNumber)) {
        throw new Error(`season bake: game ${bundle.gameId} has duplicate shot actionNumber ${shot.actionNumber}`);
      }
      seenShots.add(shot.actionNumber);
      const side = sides.find((t) => t.teamId === shot.teamId);
      if (!side) throw new Error(`season bake: game ${bundle.gameId} shot ${shot.actionNumber} teamId ${shot.teamId} is neither home nor away`);
      const s = classify(bundle, shot, playsByAction);
      const team = teams.get(side.tricode);
      if (!team) throw new Error(`season bake: unknown team ${side.tricode}`);

      let player = team.players.get(s.personId);
      if (!player) team.players.set(s.personId, (player = emptyBuckets()));
      addShot(league, s);
      addShot(team.shots, s);
      addShot(player, s);

      let nm = names.get(s.personId);
      if (!nm) names.set(s.personId, (nm = new Map()));
      nm.set(s.playerName, (nm.get(s.playerName) ?? 0) + 1);
    }
  }
  // The same teamId under two tricodes would split one team across two files.
  const ids = [...teams.values()].map((t) => t.teamId);
  if (new Set(ids).size !== ids.length) throw new Error("season bake: a teamId maps to more than one tricode");

  // League zone priors: all-split zone FG% at 4 dp (keeps traded-player expectedPts merges bit-identical).
  const leagueAllCounts = binShots(league.all, FALLBACK_LEAGUE_ZONE_FG).zones;
  const leagueZonePriors = Object.fromEntries(
    HALF_COURT_ZONES.map((zone) => {
      const z = leagueAllCounts.find((r) => r.zone === zone);
      const prior = z && z.fga > 0 ? Math.round((z.fgm / z.fga) * 1e4) / 1e4 : FALLBACK_LEAGUE_ZONE_FG[zone];
      return [zone, prior];
    }),
  ) as LeagueZonePriors;

  const common = {
    revision: meta.revision,
    schemaVersion: meta.schemaVersion,
    baselineVersion: BASELINE_VERSION,
    hexRadius: HEX_RADIUS,
    ebPriorStrength: EB_PRIOR_STRENGTH,
  } as const;

  const teamProfiles = new Map<string, TeamShotProfile>();
  const teamSummaries: TeamBaselineSummary[] = [];
  /** personId -> per-team counts (for the cross-team player index). */
  const playerTeams = new Map<number, { tricode: string; splits: Record<SeasonSplit, SplitCountsSummary> }[]>();

  for (const tricode of [...teams.keys()].sort(byString)) {
    const t = teams.get(tricode);
    if (!t) continue;
    const splits = binBuckets(t.shots, leagueZonePriors);
    const players = [...t.players.entries()]
      .map(([personId, b]) => ({
        personId,
        playerName: canonicalName(personId, names.get(personId) ?? new Map()),
        splits: binBuckets(b, leagueZonePriors),
      }))
      .sort((a, b) => b.splits.all.totalFga - a.splits.all.totalFga || a.personId - b.personId);
    for (const p of players) {
      let list = playerTeams.get(p.personId);
      if (!list) playerTeams.set(p.personId, (list = []));
      list.push({ tricode, splits: { all: counts(p.splits.all), q4: counts(p.splits.q4), clutch: counts(p.splits.clutch) } });
    }
    const profile = TeamShotProfileSchema.parse({
      ...common,
      teamId: t.teamId,
      tricode,
      games: t.games.size,
      splits,
      players,
    });
    teamProfiles.set(tricode, profile);
    teamSummaries.push({
      teamId: t.teamId,
      tricode,
      games: t.games.size,
      splits: { all: counts(splits.all), q4: counts(splits.q4), clutch: counts(splits.clutch) },
    });
  }

  const players: PlayerBaselineIndexEntry[] = [...playerTeams.entries()]
    .map(([personId, list]) => {
      const ordered = [...list].sort((a, b) => b.splits.all.fga - a.splits.all.fga || byString(a.tricode, b.tricode));
      const teamTricodes = ordered.map((x) => x.tricode);
      const splits = Object.fromEntries(SPLITS.map((sp) => [sp, sumCounts(ordered.map((x) => x.splits[sp]))])) as Record<
        SeasonSplit,
        SplitCountsSummary
      >;
      return {
        personId,
        playerName: canonicalName(personId, names.get(personId) ?? new Map()),
        teamTricodes,
        primaryTricode: teamTricodes[0] as string,
        splits,
      };
    })
    .sort((a, b) => b.splits.all.fga - a.splits.all.fga || a.personId - b.personId);

  const baselines = SeasonBaselinesSchema.parse({
    ...common,
    gameCount: sorted.length,
    leagueZonePriors,
    league: binBuckets(league, leagueZonePriors),
    teams: teamSummaries,
    players,
  });
  return { baselines, teamProfiles };
}
