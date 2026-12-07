// 100% offline, deterministic: bake the committed Parquet fixtures into the static web bundle
// (public/manifest.json + public/revisions/<rev>/{index.json, games/<gameId>.json}).
// Run: node --experimental-strip-types scripts/build-web-fixtures.ts
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import type {
  BakedShot,
  ClutchSplit,
  CollapseDossier,
  CollapseWindow,
  DossierFinding,
  FindingId,
  FoldedPlay,
  GameBundle,
  GameIndex,
  GameIndexEntry,
  Manifest,
  PublishedClaim,
  PublishedDiagnosis,
  ShotZone,
  Stint,
  TemplateId,
} from "../src/shared/schemas.js";

// Runtime import by URL so Node's type stripping loads the .ts source while tsc keeps the types above.
const schemas: typeof import("../src/shared/schemas.js") = await import(
  new URL("../src/shared/schemas.ts", import.meta.url).href
);

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REVISION = "2026-12-06-fixture01";
const SCHEMA_VERSION = 1;
const METRIC_VERSION = "v1-T8";
const COLLAPSE_THRESHOLD = 8;

/** Game dates from cdn.nba.com liveData boxscore `gameCode` (YYYYMMDD/AWYHOM); the Parquet has no date column. */
const GAMES = [
  { dir: "fixtures/flagship-collapse", gameId: "0022600110", gameDate: "2026-10-24" },
  { dir: "fixtures/boundary-peak7", gameId: "0022600335", gameDate: "2026-12-02" },
  { dir: "fixtures/control-game", gameId: "0022600181", gameDate: "2026-11-04" },
  { dir: "fixtures/synthetic-anomalies/duplicate-player-stint", gameId: "0022600203", gameDate: "2026-11-09" },
] as const;

const HALF_COURT: readonly ShotZone[] = ["rim", "non_rim_paint", "midrange", "corner_3", "above_break_3"];
const ASSIST_RE = /\(([^()]+?)\s+(\d+)\s+AST\)\s*$/;

// ---------- Raw rows ----------

type Json = Record<string, unknown>;
const int = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const bool = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";
const reqInt = (v: unknown, what: string): number => {
  const n = int(v);
  if (n === null || !Number.isFinite(n)) throw new Error(`missing ${what}`);
  return n;
};

interface PbpRow {
  frn: number;
  gameId: string;
  orderIndex: number;
  actionNumber: number;
  period: number;
  clock: string;
  secondsRemaining: number;
  scoreHome: number | null;
  scoreAway: number | null;
  teamId: number | null;
  tricode: string;
  location: "h" | "v" | null;
  personId: number | null;
  playerName: string;
  x: number | null;
  y: number | null;
  isFieldGoal: boolean;
  shotValue: number;
  description: string;
  actionType: string;
  subType: string;
  isMadeShot: boolean;
  isFreeThrow: boolean;
  isTurnover: boolean;
  isSubstitution: boolean;
  home: number[];
  away: number[];
}

interface Possession {
  period: number;
  offenseTeamId: number;
  defenseTeamId: number;
  endOrderIndex: number;
  points: number;
  tov: number;
}

async function readGame(dir: string, gameId: string): Promise<{ rows: PbpRow[]; possessions: Possession[] }> {
  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  try {
    const read = async (kind: string) =>
      (
        await conn.runAndReadAll(
          `SELECT *, file_row_number AS frn FROM read_parquet('${join(ROOT, dir, `${kind}.parquet`).replaceAll("'", "''")}', file_row_number = true) ORDER BY frn`,
        )
      ).getRowObjectsJson() as Json[];
    const [pbp, lineups, poss] = [await read("pbp"), await read("lineups"), await read("possessions")];
    if (pbp.length === 0 || pbp.length !== lineups.length) {
      throw new Error(`${gameId}: PAIRING_ROW_COUNT_MISMATCH pbp=${pbp.length} lineups=${lineups.length}`);
    }
    const rows = pbp.map((p, i): PbpRow => {
      const l = lineups[i]!;
      for (const k of ["game_id", "action_number", "period"]) {
        if (p[k] === null || l[k] === null) throw new Error(`${gameId}: PAIRING_NULL_KEY at file row ${i}`);
        if (str(p[k]) !== str(l[k])) throw new Error(`${gameId}: PAIRING_MISMATCH at file row ${i} (${k})`);
      }
      if (str(p.game_id) !== gameId) throw new Error(`${gameId}: unexpected game_id ${str(p.game_id)}`);
      const teamId = int(p.team_id) || null;
      const personId = int(p.person_id);
      const loc = str(p.location);
      return {
        frn: reqInt(p.frn, "frn"),
        gameId,
        orderIndex: reqInt(p.order_index, "order_index"),
        actionNumber: reqInt(p.action_number, "action_number"),
        period: reqInt(p.period, "period"),
        clock: str(p.clock),
        secondsRemaining: Number(p.seconds_remaining ?? 0),
        scoreHome: int(str(p.score_home).trim()),
        scoreAway: int(str(p.score_away).trim()),
        teamId,
        tricode: str(p.team_tricode),
        location: loc === "h" || loc === "v" ? loc : null,
        personId: personId !== null && personId > 0 && personId !== teamId ? personId : null,
        playerName: str(p.player_name),
        x: int(p.x_legacy),
        y: int(p.y_legacy),
        isFieldGoal: int(p.is_field_goal) === 1,
        shotValue: int(p.shot_value) ?? 0,
        description: str(p.description),
        actionType: str(p.action_type).trim(),
        subType: str(p.sub_type),
        isMadeShot: bool(p.is_made_shot),
        isFreeThrow: bool(p.is_free_throw),
        isTurnover: bool(p.is_turnover),
        isSubstitution: bool(p.is_substitution),
        home: [1, 2, 3, 4, 5].map((n) => reqInt(l[`home_player_${n}`], "home lineup")),
        away: [1, 2, 3, 4, 5].map((n) => reqInt(l[`away_player_${n}`], "away lineup")),
      };
    });
    const possessions = poss
      .filter((s) => bool(s.count_as_possession))
      .map((s) => ({
        period: reqInt(s.period, "possession period"),
        offenseTeamId: reqInt(s.offense_team_id, "offense_team_id"),
        defenseTeamId: reqInt(s.defense_team_id, "defense_team_id"),
        endOrderIndex: reqInt(s.end_order_index, "end_order_index"),
        points: reqInt(s.points, "points"),
        tov: reqInt(s.tov, "tov"),
      }));
    return { rows, possessions };
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}

// ---------- Fold + running score ----------

interface Folded {
  play: FoldedPlay;
  row: PbpRow;
  points: number;
}

const sameLineup = (a: PbpRow, b: PbpRow) => [...a.home, ...a.away].every((id, i) => id === [...b.home, ...b.away][i]);

function foldPlays(rows: PbpRow[], homeTeamId: number): { folded: Folded[]; drift: number } {
  const primaries = rows.filter((r) => r.actionType !== "");
  const byKey = new Map<string, PbpRow[]>();
  for (const r of primaries) {
    const k = `${r.period}:${r.actionNumber}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const annotations = new Map<PbpRow, { steal: number | null; block: number | null; desc: string[]; conflict: boolean }>();
  for (const r of rows) {
    if (r.actionType !== "") continue;
    const isSteal = r.description.includes("STEAL");
    const isBlock = r.description.includes("BLOCK");
    if (!isSteal && !isBlock) throw new Error(`${r.gameId}: FOLD_ORPHAN_BLANK at action ${r.actionNumber}`);
    const compatible = isSteal ? ["Turnover"] : ["Missed Shot", "Heave"];
    const parents = (byKey.get(`${r.period}:${r.actionNumber}`) ?? []).filter((p) => compatible.includes(p.actionType));
    if (parents.length !== 1) throw new Error(`${r.gameId}: FOLD_ORPHAN_BLANK at action ${r.actionNumber}`);
    const parent = parents[0]!;
    const a = annotations.get(parent) ?? { steal: null, block: null, desc: [], conflict: false };
    if (isSteal) a.steal = r.personId;
    if (isBlock) a.block = r.personId;
    a.desc.push(r.description);
    a.conflict ||= !sameLineup(parent, r);
    annotations.set(parent, a);
  }

  let home = 0;
  let away = 0;
  let drift = 0;
  const seen = new Set<number>();
  const folded = primaries.map((r): Folded => {
    if (seen.has(r.actionNumber)) throw new Error(`${r.gameId}: LINEUP_SWAP_AMBIGUITY duplicate action ${r.actionNumber}`);
    seen.add(r.actionNumber);
    const ftMade = r.isFreeThrow && !r.description.trimStart().startsWith("MISS");
    const points = r.isFieldGoal && r.isMadeShot ? r.shotValue : ftMade ? 1 : 0;
    const isHome = r.teamId === homeTeamId;
    const pre = { home, away };
    if (points > 0) {
      if (r.teamId === null) throw new Error(`${r.gameId}: scoring play ${r.actionNumber} without team`);
      if (isHome) home += points;
      else away += points;
    }
    if ((r.scoreHome !== null && r.scoreHome !== home) || (r.scoreAway !== null && r.scoreAway !== away)) drift++;
    const a = annotations.get(r);
    return {
      row: r,
      points,
      play: {
        actionNumber: r.actionNumber,
        orderIndex: r.orderIndex,
        period: r.period,
        clock: r.clock,
        secondsRemaining: r.secondsRemaining,
        teamId: r.teamId,
        location: r.location,
        personId: r.personId,
        playerName: r.playerName === "" ? null : r.playerName,
        description: r.description,
        actionType: r.actionType,
        subType: r.subType,
        isFieldGoal: r.isFieldGoal,
        isMadeShot: r.isFieldGoal && r.isMadeShot,
        isFreeThrow: r.isFreeThrow,
        ftMade,
        isTurnover: r.isTurnover,
        isSubstitution: r.isSubstitution,
        preScoreHome: pre.home,
        preScoreAway: pre.away,
        postScoreHome: home,
        postScoreAway: away,
        stealPersonId: a?.steal ?? null,
        blockPersonId: a?.block ?? null,
        secondaryDescription: a ? a.desc.join(" | ") : null,
        lineupConflict: a?.conflict ?? false,
      },
    };
  });
  return { folded, drift };
}

// ---------- Shots ----------

const normalizeName = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();

function classifyZone(x: number | null, y: number | null, shotValue: number): { zone: ShotZone; isHeave: boolean } {
  if (y !== null && y > 417.5) return { zone: "heave", isHeave: true };
  if (x === null || y === null) return { zone: "unknown", isHeave: false };
  const distFt = Math.hypot(x, y) / 10;
  if (shotValue === 3 && distFt < 22.0) return { zone: "unknown", isHeave: false };
  if (shotValue === 3 && Math.abs(x) >= 220 && y <= 92.5) return { zone: "corner_3", isHeave: false };
  if (shotValue === 3) return { zone: "above_break_3", isHeave: false };
  if (shotValue === 2 && distFt <= 4.0) return { zone: "rim", isHeave: false };
  if (shotValue === 2 && Math.abs(x) <= 80 && y >= -52.5 && y <= 137.5) return { zone: "non_rim_paint", isHeave: false };
  return { zone: "midrange", isHeave: false };
}

function buildShots(folded: Folded[], rows: PbpRow[], homeTeamId: number): { shots: BakedShot[]; unresolved: number } {
  const roster = new Map<number, Map<string, Set<number>>>();
  for (const r of rows) {
    if (r.teamId === null || r.personId === null || r.playerName === "") continue;
    const team = roster.get(r.teamId) ?? new Map<string, Set<number>>();
    const key = normalizeName(r.playerName);
    team.set(key, (team.get(key) ?? new Set()).add(r.personId));
    roster.set(r.teamId, team);
  }
  const unresolvedNames = new Set<string>();
  const shots = folded
    .filter((f) => f.row.isFieldGoal)
    .map(({ row: r, play }): BakedShot => {
      if (r.shotValue !== 2 && r.shotValue !== 3) throw new Error(`${r.gameId}: FG ${r.actionNumber} shot_value ${r.shotValue}`);
      if (r.teamId === null || r.personId === null) throw new Error(`${r.gameId}: FG ${r.actionNumber} missing shooter`);
      const { zone, isHeave } = classifyZone(r.x, r.y, r.shotValue);
      const m = play.isMadeShot ? r.description.match(ASSIST_RE) : null;
      let assistPersonId: number | null = null;
      if (m) {
        const name = normalizeName(m[1]!);
        const candidates = [...(roster.get(r.teamId)?.get(name) ?? [])];
        const onCourt = r.teamId === homeTeamId ? r.home : r.away;
        const resolved = candidates.length === 1 ? candidates : candidates.filter((c) => onCourt.includes(c));
        if (resolved.length === 1) assistPersonId = resolved[0]!;
        else unresolvedNames.add(`${r.teamId}:${name}`);
      }
      return {
        actionNumber: r.actionNumber,
        orderIndex: r.orderIndex,
        period: r.period,
        secondsRemaining: r.secondsRemaining,
        teamId: r.teamId,
        personId: r.personId,
        playerName: r.playerName,
        xLegacy: r.x,
        yLegacy: r.y,
        shotDistance: r.x === null || r.y === null ? null : Math.round(Math.hypot(r.x, r.y)) / 10,
        shotValue: r.shotValue,
        isMade: play.isMadeShot,
        zone,
        isHeave,
        isAssisted: m !== null,
        assistPersonId,
        assistStatus: m === null ? "none" : assistPersonId === null ? "unresolved" : "resolved",
      };
    });
  return { shots, unresolved: unresolvedNames.size };
}

// ---------- Stints + on/off ----------

interface StintAcc {
  stint: Stint;
  ptsFor: number;
  ptsAgainst: number;
}

function buildStints(folded: Folded[], possessions: Possession[], teams: { teamId: number; side: "home" | "away" }[]) {
  const accs: StintAcc[] = [];
  for (const { teamId, side } of teams) {
    let cur: StintAcc | null = null;
    for (const { row, play } of folded) {
      if (play.isSubstitution) continue;
      const playerIds = [...row[side]].sort((a, b) => a - b);
      const lineupKey = playerIds.join("-");
      if (!cur || cur.stint.period !== play.period || cur.stint.lineupKey !== lineupKey) {
        const verified = new Set(playerIds).size === 5 && playerIds.every((id) => id > 0);
        cur = {
          ptsFor: 0,
          ptsAgainst: 0,
          stint: {
            teamId,
            period: play.period,
            lineupKey,
            playerIds,
            startOrderIndex: play.orderIndex,
            endOrderIndex: play.orderIndex,
            startActionNumber: play.actionNumber,
            endActionNumber: play.actionNumber,
            verified,
            quarantineReason: verified ? null : "LESS_THAN_5_DISTINCT_PLAYERS",
            stintOffPoss: 0,
            stintDefPoss: 0,
            stintPlusMinus: 0,
            onOffNet: null,
            onOffPoss: 0,
            onDefPoss: 0,
            offOffPoss: 0,
            offDefPoss: 0,
            quarantinedPossCount: 0,
          },
        };
        accs.push(cur);
      }
      cur.stint.endOrderIndex = play.orderIndex;
      cur.stint.endActionNumber = play.actionNumber;
    }
  }

  const activeStint = (teamId: number, period: number, orderIndex: number): StintAcc => {
    const inPeriod = accs.filter((a) => a.stint.teamId === teamId && a.stint.period === period);
    const hit = inPeriod.filter((a) => a.stint.startOrderIndex <= orderIndex).at(-1) ?? inPeriod[0];
    if (!hit) throw new Error(`no stint for team ${teamId} in period ${period}`);
    return hit;
  };

  const quarantinedPoss = new Set<Possession>();
  const attributions = possessions.map((p) => {
    const off = activeStint(p.offenseTeamId, p.period, p.endOrderIndex);
    const def = activeStint(p.defenseTeamId, p.period, p.endOrderIndex);
    off.stint.stintOffPoss++;
    off.ptsFor += p.points;
    def.stint.stintDefPoss++;
    def.ptsAgainst += p.points;
    if (!off.stint.verified || !def.stint.verified) quarantinedPoss.add(p);
    return { p, off, def };
  });

  for (const { teamId } of teams) {
    const mine = accs.filter((a) => a.stint.teamId === teamId);
    const teamPoss = attributions.filter((x) => x.p.offenseTeamId === teamId || x.p.defenseTeamId === teamId);
    const teamQuarantined = teamPoss.filter(
      (x) => !(x.p.offenseTeamId === teamId ? x.off : x.def).stint.verified,
    ).length;
    const quarantineShare = teamPoss.length === 0 ? 0 : teamQuarantined / teamPoss.length;
    for (const acc of mine) {
      const s = acc.stint;
      s.stintPlusMinus = acc.ptsFor - acc.ptsAgainst;
      s.quarantinedPossCount = s.verified ? 0 : s.stintOffPoss + s.stintDefPoss;
      const sample = (on: boolean) => {
        let offPoss = 0;
        let defPoss = 0;
        let ptsFor = 0;
        let ptsAgainst = 0;
        for (const x of teamPoss) {
          const isOff = x.p.offenseTeamId === teamId;
          const st = (isOff ? x.off : x.def).stint;
          const inOn = s.verified ? st.verified && st.lineupKey === s.lineupKey : st === s;
          if (!st.verified && !(on && st === s)) continue;
          if (inOn !== on) continue;
          if (isOff) {
            offPoss++;
            ptsFor += x.p.points;
          } else {
            defPoss++;
            ptsAgainst += x.p.points;
          }
        }
        return { offPoss, defPoss, ptsFor, ptsAgainst };
      };
      const on = sample(true);
      const off = sample(false);
      s.onOffPoss = on.offPoss;
      s.onDefPoss = on.defPoss;
      s.offOffPoss = off.offPoss;
      s.offDefPoss = off.defPoss;
      const denomsOk = [on.offPoss, on.defPoss, off.offPoss, off.defPoss].every((d) => d >= 8);
      if (s.verified && denomsOk && quarantineShare <= 0.15) {
        const net = (x: typeof on) => (100 * x.ptsFor) / x.offPoss - (100 * x.ptsAgainst) / x.defPoss;
        s.onOffNet = Math.round((net(on) - net(off)) * 10) / 10;
      }
    }
  }
  return { stints: accs.map((a) => a.stint), quarantinedPossCount: quarantinedPoss.size };
}

// ---------- Collapse window ----------

function buildCollapseWindow(plays: FoldedPlay[], homeTeamId: number, awayTeamId: number): CollapseWindow {
  const last = plays.at(-1)!;
  const loserIsHome = last.postScoreHome < last.postScoreAway;
  const loserTeamId = loserIsHome ? homeTeamId : awayTeamId;
  const margin = (p: FoldedPlay) =>
    loserIsHome ? p.postScoreHome - p.postScoreAway : p.postScoreAway - p.postScoreHome;
  const q3End = plays.filter((p) => p.period <= 3).at(-1);
  const q4OpenMargin = q3End ? margin(q3End) : 0;
  const q4 = plays.map((p, idx) => ({ p, idx })).filter(({ p }) => p.period === 4);
  const peakQ4Lead = Math.max(q4OpenMargin, ...q4.map(({ p }) => margin(p)));
  const peakGameLead = Math.max(...plays.map(margin));
  const collapseDetected = peakQ4Lead >= COLLAPSE_THRESHOLD;
  const base = { metricVersion: METRIC_VERSION, loserTeamId, q4OpenMargin, peakQ4Lead, peakGameLead, collapseDetected } as const;
  if (!collapseDetected || q4.length === 0) return { ...base, peakActionNumber: null, window: null, periods: [] };

  const lastPeak = q4.filter(({ p }) => margin(p) === peakQ4Lead).at(-1);
  const startIdx = lastPeak ? lastPeak.idx + 1 : q4[0]!.idx;
  const windowPlays = plays.slice(startIdx);
  const periods = [...new Set(windowPlays.map((p) => p.period))].map((period) => {
    const inP = windowPlays.filter((p) => p.period === period);
    return { period, startActionNumber: inP[0]!.actionNumber, endActionNumber: inP.at(-1)!.actionNumber };
  });
  return {
    ...base,
    peakActionNumber: lastPeak ? lastPeak.p.actionNumber : null,
    window: { startActionNumber: windowPlays[0]!.actionNumber, endActionNumber: last.actionNumber },
    periods,
  };
}

// ---------- Clutch splits ----------

function buildClutchSplits(folded: Folded[], teamIds: number[]): ClutchSplit[] {
  const hasOt = folded.some((f) => f.play.period >= 5);
  const segments = hasOt ? (["Q4", "OT"] as const) : (["Q4"] as const);
  return segments.flatMap((segment) =>
    teamIds.map((teamId): ClutchSplit => {
      const split: ClutchSplit = { teamId, segment, fga: 0, fgm: 0, fg3a: 0, fg3m: 0, tov: 0, pts: 0 };
      for (const { play, row, points } of folded) {
        const inSegment = segment === "Q4" ? play.period === 4 : play.period >= 5;
        if (!inSegment || play.teamId !== teamId || play.secondsRemaining > 300) continue;
        if (Math.abs(play.preScoreHome - play.preScoreAway) > 5) continue;
        if (play.isFieldGoal) {
          split.fga++;
          if (play.isMadeShot) split.fgm++;
          if (row.shotValue === 3) {
            split.fg3a++;
            if (play.isMadeShot) split.fg3m++;
          }
        }
        if (play.isTurnover) split.tov++;
        split.pts += points;
      }
      return split;
    }),
  );
}

// ---------- Dossier ----------

const periodLabel = (p: number) => (p <= 4 ? `Q${p}` : p === 5 ? "OT" : `${p - 4}OT`);
/** Same output as `formatClock` in src/web/data/templates.ts. */
const clockLabel = (secondsRemaining: number) => {
  const tenths = Math.round(Math.max(0, secondsRemaining) * 10) / 10;
  if (tenths < 60 && !Number.isInteger(tenths)) return `0:${tenths.toFixed(1).padStart(4, "0")}`;
  const whole = Math.floor(tenths);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
const spanLabel = (a: FoldedPlay, b: FoldedPlay) =>
  `${periodLabel(a.period)} ${clockLabel(a.secondsRemaining)} – ${periodLabel(b.period)} ${clockLabel(b.secondsRemaining)}`;

const ratio = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
  value: denominator === 0 ? null : Math.round((numerator / denominator) * 10000) / 10000,
});
const rateMetric = (w: [number, number], b: [number, number]) => {
  const window = ratio(...w);
  const baseline = ratio(...b);
  const delta =
    window.value === null || baseline.value === null ? null : Math.round((window.value - baseline.value) * 10000) / 10000;
  return { kind: "rate" as const, window, baseline, delta };
};

/**
 * v1-T8 finding catalog (§4.2D). Window = collapse window; baseline = Q1–Q3 (period <= 3).
 * Thresholds require minimum denominators on both sides so small samples never manufacture findings.
 */
function buildDossier(
  gameId: string,
  plays: FoldedPlay[],
  shots: BakedShot[],
  stints: Stint[],
  possessions: Possession[],
  cw: CollapseWindow,
): CollapseDossier {
  const dossier: CollapseDossier = { gameId, teamId: cw.loserTeamId, metricVersion: METRIC_VERSION, findings: [] };
  if (!cw.collapseDetected || !cw.window) return dossier;
  const startIdx = plays.findIndex((p) => p.actionNumber === cw.window!.startActionNumber);
  const startOrder = plays[startIdx]!.orderIndex;
  const label = `Collapse window · ${spanLabel(plays[startIdx]!, plays.at(-1)!)}`;
  const team = cw.loserTeamId;
  const inWindow = (orderIndex: number) => orderIndex >= startOrder;
  const add = (findingId: FindingId, metric: DossierFinding["metric"], eligible: number[], win = cw.window!, winLabel = label) => {
    if (eligible.length === 0) return;
    dossier.findings.push({
      findingId,
      teamId: team,
      metric,
      window: { ...win, label: winLabel },
      allowedTemplateIds: ["primary_driver", "compounding_factor", "turning_point"],
      eligibleActionNumbers: eligible,
    });
  };

  const teamShots = shots.filter((s) => s.teamId === team && HALF_COURT.includes(s.zone));
  const ws = teamShots.filter((s) => inWindow(s.orderIndex));
  const bs = teamShots.filter((s) => s.period <= 3);
  const count = (xs: BakedShot[], f: (s: BakedShot) => boolean) => xs.filter(f).length;

  // rim_share_drop: rim FGA / half-court FGA falls by >= 10 pp (>= 8 Collapse & >= 15 Q1-Q3 FGA).
  {
    const m = rateMetric([count(ws, (s) => s.zone === "rim"), ws.length], [count(bs, (s) => s.zone === "rim"), bs.length]);
    if (ws.length >= 8 && bs.length >= 15 && m.delta !== null && m.delta <= -0.1) {
      add("rim_share_drop", m, ws.filter((s) => s.zone !== "rim").map((s) => s.actionNumber));
    }
  }
  // midrange_surge: midrange FGA / half-court FGA rises by >= 10 pp (>= 8 Collapse & >= 15 Q1-Q3 FGA).
  {
    const m = rateMetric(
      [count(ws, (s) => s.zone === "midrange"), ws.length],
      [count(bs, (s) => s.zone === "midrange"), bs.length],
    );
    if (ws.length >= 8 && bs.length >= 15 && m.delta !== null && m.delta >= 0.1) {
      add("midrange_surge", m, ws.filter((s) => s.zone === "midrange").map((s) => s.actionNumber));
    }
  }
  // three_point_cold_spell: collapse 3P% <= 20% AND falls by >= 15 pp (>= 5 Collapse & >= 8 Q1-Q3 3PA).
  {
    const is3 = (s: BakedShot) => s.shotValue === 3;
    const w3 = ws.filter(is3);
    const b3 = bs.filter(is3);
    const m = rateMetric([count(w3, (s) => s.isMade), w3.length], [count(b3, (s) => s.isMade), b3.length]);
    if (w3.length >= 5 && b3.length >= 8 && m.window.value !== null && m.window.value <= 0.2 && m.delta !== null && m.delta <= -0.15) {
      add("three_point_cold_spell", m, w3.filter((s) => !s.isMade).map((s) => s.actionNumber));
    }
  }
  // turnover_spike: collapse TOV% >= 20% AND rises by >= 8 pp (>= 8 Collapse & >= 20 Q1-Q3 OffPoss).
  {
    const own = possessions.filter((p) => p.offenseTeamId === team);
    const wp = own.filter((p) => inWindow(p.endOrderIndex));
    const bp = own.filter((p) => p.period <= 3);
    const tovW = plays.filter((p) => p.teamId === team && p.isTurnover && inWindow(p.orderIndex)).length;
    const tovB = plays.filter((p) => p.teamId === team && p.isTurnover && p.period <= 3).length;
    const m = rateMetric([tovW, wp.length], [tovB, bp.length]);
    if (wp.length >= 8 && bp.length >= 20 && m.window.value !== null && m.window.value >= 0.2 && m.delta !== null && m.delta >= 0.08) {
      add(
        "turnover_spike",
        m,
        plays.filter((p) => p.teamId === team && p.isTurnover && inWindow(p.orderIndex)).map((p) => p.actionNumber),
      );
    }
  }
  // assist_rate_drop: assisted FGM / FGM falls by >= 15 pp (>= 4 Collapse & >= 10 Q1-Q3 FGM).
  {
    const wm = ws.filter((s) => s.isMade);
    const bm = bs.filter((s) => s.isMade);
    const m = rateMetric([count(wm, (s) => s.isAssisted), wm.length], [count(bm, (s) => s.isAssisted), bm.length]);
    if (wm.length >= 4 && bm.length >= 10 && m.delta !== null && m.delta <= -0.15) {
      add("assist_rate_drop", m, wm.filter((s) => !s.isAssisted).map((s) => s.actionNumber));
    }
  }
  // lineup_stint_swing (§4.2D): worst verified loser stint with >= 5 Collapse OffPoss at stintPlusMinus <= -6.
  // Tie-break: lowest stintPlusMinus -> highest stintOffPoss -> earliest startOrderIndex.
  {
    const collapseOffPoss = (s: Stint) =>
      possessions.filter(
        (p) =>
          p.offenseTeamId === team &&
          inWindow(p.endOrderIndex) &&
          p.endOrderIndex >= s.startOrderIndex &&
          p.endOrderIndex <= s.endOrderIndex,
      ).length;
    const candidates = stints
      .filter((s) => s.teamId === team && s.verified && s.stintPlusMinus <= -6 && collapseOffPoss(s) >= 5)
      .sort(
        (a, b) =>
          a.stintPlusMinus - b.stintPlusMinus ||
          b.stintOffPoss - a.stintOffPoss ||
          a.startOrderIndex - b.startOrderIndex,
      );
    const worst = candidates[0];
    if (worst) {
      const spanStart = Math.max(worst.startOrderIndex, startOrder);
      const span = plays.filter((p) => p.orderIndex >= spanStart && p.orderIndex <= worst.endOrderIndex);
      const eligible = span
        .filter((p) => p.teamId === team && ((p.isFieldGoal && !p.isMadeShot) || p.isTurnover))
        .map((p) => p.actionNumber);
      const fullSpan = plays.filter((p) => p.orderIndex >= worst.startOrderIndex && p.orderIndex <= worst.endOrderIndex);
      add(
        "lineup_stint_swing",
        { kind: "stint_swing", plusMinus: worst.stintPlusMinus, offPoss: worst.stintOffPoss, defPoss: worst.stintDefPoss },
        eligible,
        { startActionNumber: worst.startActionNumber, endActionNumber: worst.endActionNumber },
        `Lineup stint · ${spanLabel(fullSpan[0]!, fullSpan.at(-1)!)}`,
      );
    }
  }
  return dossier;
}

// ---------- Deterministic dual-provider diagnoses ----------

const MODELS = { anthropic: "claude-sonnet-5-5", openai: "gpt-5.2" } as const;

function buildDiagnoses(dossier: CollapseDossier): PublishedDiagnosis[] {
  const meta = (provider: keyof typeof MODELS) => ({
    provider,
    modelId: MODELS[provider],
    fallbackReason: null,
    refusalAttempts: 0,
  });
  if (dossier.findings.length === 0) {
    return (["anthropic", "openai"] as const).map((p) => ({ status: "insufficient_evidence", claims: [], ...meta(p) }));
  }
  const claims = (order: DossierFinding[], templates: TemplateId[], pick: (e: number[]) => number[]): PublishedClaim[] =>
    order.slice(0, 4).map((f, i) => ({
      findingId: f.findingId,
      templateId: templates[i] ?? "compounding_factor",
      exampleActionNumbers: pick(f.eligibleActionNumbers),
    }));
  const fs = dossier.findings;
  // OpenAI leads with the second finding and cites the latest plays; Anthropic keeps catalog order and the earliest plays.
  const rotated = fs.length > 1 ? [fs[1]!, fs[0]!, ...fs.slice(2)] : fs;
  return [
    {
      status: "diagnosed",
      claims: claims(fs, ["primary_driver", "compounding_factor", "turning_point", "compounding_factor"], (e) => e.slice(0, 3)),
      ...meta("anthropic"),
    },
    {
      status: "diagnosed",
      claims: claims(rotated, ["primary_driver", "turning_point", "compounding_factor", "compounding_factor"], (e) =>
        e.slice(-3),
      ),
      ...meta("openai"),
    },
  ];
}

// ---------- Bundle ----------

async function buildGame(dir: string, gameId: string, gameDate: string): Promise<GameBundle> {
  const { rows, possessions } = await readGame(dir, gameId);
  const teamOf = (loc: "h" | "v") => {
    const r = rows.find((x) => x.location === loc && x.teamId !== null && x.tricode !== "");
    if (!r) throw new Error(`${gameId}: no ${loc} team`);
    return { teamId: r.teamId!, tricode: r.tricode };
  };
  const home = teamOf("h");
  const away = teamOf("v");
  const { folded, drift } = foldPlays(rows, home.teamId);
  const plays = folded.map((f) => f.play);
  const last = plays.at(-1)!;

  for (const t of [home, away]) {
    const possPts = possessions.filter((p) => p.offenseTeamId === t.teamId).reduce((n, p) => n + p.points, 0);
    const eventPts = t.teamId === home.teamId ? last.postScoreHome : last.postScoreAway;
    if (possPts !== eventPts) throw new Error(`${gameId}: POSSESSION_SCORE_MISMATCH ${t.tricode} ${possPts} vs ${eventPts}`);
  }

  const { shots, unresolved } = buildShots(folded, rows, home.teamId);
  const { stints, quarantinedPossCount } = buildStints(folded, possessions, [
    { teamId: home.teamId, side: "home" },
    { teamId: away.teamId, side: "away" },
  ]);
  const collapseWindow = buildCollapseWindow(plays, home.teamId, away.teamId);
  const dossier = buildDossier(gameId, plays, shots, stints, possessions, collapseWindow);
  return schemas.GameBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    gameId,
    gameDate,
    home,
    away,
    finalScoreHome: last.postScoreHome,
    finalScoreAway: last.postScoreAway,
    upstreamScoreDriftCount: drift,
    unresolvedAssistPlayerCount: unresolved,
    quarantinedPossCount,
    plays,
    shots,
    stints,
    collapseWindow,
    clutchSplits: buildClutchSplits(folded, [home.teamId, away.teamId]),
    dossier,
    diagnoses: buildDiagnoses(dossier),
  } satisfies GameBundle);
}

// ---------- Main ----------

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function main() {
  const source = JSON.parse(await readFile(join(ROOT, "fixtures", "SOURCE.json"), "utf8")) as {
    checkedAtUtc: string;
  };
  const outDir = join(ROOT, "public", "revisions", REVISION);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, "games"), { recursive: true });

  const files: Record<string, string> = {};
  const entries: GameIndexEntry[] = [];
  for (const g of GAMES) {
    const bundle = await buildGame(g.dir, g.gameId, g.gameDate);
    files[`games/${g.gameId}.json`] = `${JSON.stringify(bundle)}\n`;
    entries.push({
      gameId: bundle.gameId,
      gameDate: bundle.gameDate,
      home: bundle.home,
      away: bundle.away,
      finalScoreHome: bundle.finalScoreHome,
      finalScoreAway: bundle.finalScoreAway,
      collapseDetected: bundle.collapseWindow.collapseDetected,
      peakQ4Lead: bundle.collapseWindow.peakQ4Lead,
      findingCount: bundle.dossier.findings.length,
    });
  }
  entries.sort((a, b) => b.gameDate.localeCompare(a.gameDate) || a.gameId.localeCompare(b.gameId));
  const index: GameIndex = schemas.GameIndexSchema.parse({ revision: REVISION, schemaVersion: SCHEMA_VERSION, games: entries });
  files["index.json"] = `${JSON.stringify(index)}\n`;

  const manifest: Manifest = schemas.ManifestSchema.parse({
    revision: REVISION,
    previousRevision: null,
    schemaVersion: SCHEMA_VERSION,
    checkedAt: source.checkedAtUtc,
    latestGameDate: entries[0]!.gameDate,
    builtAt: source.checkedAtUtc,
    upstreamTag: "nba_stats_pbp",
    fileSha256: Object.fromEntries(
      Object.keys(files)
        .sort()
        .map((k) => [k, sha256(files[k]!)]),
    ),
    pendingGames: [],
    quarantinedGames: [],
  } satisfies Manifest);

  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(outDir, rel)), { recursive: true });
    await writeFile(join(outDir, rel), body);
  }
  await writeFile(join(ROOT, "public", "manifest.json"), `${JSON.stringify(manifest)}\n`);
  for (const e of entries) {
    console.log(
      `${e.gameId} ${e.away.tricode}@${e.home.tricode} ${e.finalScoreAway}-${e.finalScoreHome} peakQ4=${e.peakQ4Lead} collapse=${e.collapseDetected} findings=${e.findingCount}`,
    );
  }
  console.log(`wrote public/manifest.json + public/revisions/${REVISION}/ (${Object.keys(files).length} files)`);
}

await main();
