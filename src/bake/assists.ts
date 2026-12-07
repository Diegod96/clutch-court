import type { BakedShot } from "../shared/schemas.js";

/** `... (Jokic 4 AST)` at the end of a made-shot description. */
export const ASSIST_REGEX = /\(([^()]+?)\s+(\d+)\s+AST\)\s*$/;

export function parseAssistFromDescription(description: string): { rawName: string; assistCount: number } | null {
  const m = ASSIST_REGEX.exec(description);
  if (!m || m[1] === undefined || m[2] === undefined) return null;
  return { rawName: m[1].trim(), assistCount: Number(m[2]) };
}

export interface RosterEntry {
  teamId: number | null;
  personId: number | null;
  playerName: string | null;
  playerNameI?: string | null;
}

export type AssistInputShot = Omit<BakedShot, "isAssisted" | "assistPersonId" | "assistStatus"> & {
  description: string;
};

const lower = (s: string) => s.trim().toLowerCase();
const stripDiacritics = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

/** Diacritic-stripped, lower-cased, punctuation- and trailing-suffix-free name tokens. */
export function normalizeNameTokens(name: string): string[] {
  const tokens = stripDiacritics(name)
    .toLowerCase()
    .replace(/[.'’`]/g, "")
    .replace(/[-‐–]/g, " ")
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
  while (tokens.length > 1 && SUFFIXES.has(tokens[tokens.length - 1] ?? "")) tokens.pop();
  return tokens;
}

interface Candidate {
  personId: number;
  name: string;
  nameI: string;
}

const uniqueIds = (cs: readonly Candidate[]) => [...new Set(cs.map((c) => c.personId))];

const endsWithTokens = (haystack: readonly string[], suffix: readonly string[]): boolean => {
  if (suffix.length === 0 || suffix.length > haystack.length) return false;
  const off = haystack.length - suffix.length;
  return suffix.every((t, i) => haystack[off + i] === t);
};

/** 3-stage deterministic matcher on one team's roster; returns a personId only for a unique match. */
function matchAssister(rawName: string, roster: readonly Candidate[]): number | null {
  // Stage 1: exact (trimmed, case-insensitive) on playerName or playerNameI.
  const raw = lower(rawName);
  const s1 = uniqueIds(roster.filter((c) => lower(c.name) === raw || (c.nameI !== "" && lower(c.nameI) === raw)));
  if (s1.length === 1) return s1[0] ?? null;
  if (s1.length > 1) return null;

  // Stage 2: normalized (diacritics, punctuation, suffixes) on playerName, playerNameI, or trailing surname tokens.
  const rawTokens = normalizeNameTokens(rawName);
  const norm = rawTokens.join(" ");
  if (norm === "") return null;
  const s2 = uniqueIds(
    roster.filter((c) => {
      const tokens = normalizeNameTokens(c.name);
      const tokensI = c.nameI !== "" ? normalizeNameTokens(c.nameI) : [];
      return (
        tokens.join(" ") === norm ||
        (tokensI.length > 0 && tokensI.join(" ") === norm) ||
        endsWithTokens(tokens, rawTokens) ||
        endsWithTokens(tokensI, rawTokens)
      );
    }),
  );
  if (s2.length === 1) return s2[0] ?? null;
  if (s2.length > 1) return null;

  // Stage 3: initial + last name ("T. Jones"), else a unique last-name token on the team.
  const last = rawTokens.at(-1);
  if (last === undefined) return null;
  const initial = rawTokens.length > 1 ? rawTokens[0]?.[0] : undefined;
  const byLast = roster.filter((c) => {
    const lastI = normalizeNameTokens(c.nameI).at(-1);
    const lastN = normalizeNameTokens(c.name).at(-1);
    return lastI === last || lastN === last;
  });
  if (initial !== undefined) {
    const s3 = uniqueIds(
      byLast.filter((c) => {
        const ti = normalizeNameTokens(c.nameI);
        const tn = normalizeNameTokens(c.name);
        const candInit = ti.length > 1 ? ti[0]?.[0] : tn.length > 1 ? tn[0]?.[0] : undefined;
        return candInit === initial;
      }),
    );
    return s3.length === 1 ? (s3[0] ?? null) : null;
  }
  const s3b = uniqueIds(byLast);
  return s3b.length === 1 ? (s3b[0] ?? null) : null;
}

/**
 * Resolves `(Name N AST)` assist credits to person IDs on the shooting team's roster (built from every
 * roster row of that team with personId > 0). The shooter is never a candidate for their own assist.
 */
export function resolveAssistsForGame(
  shots: readonly AssistInputShot[],
  plays: readonly RosterEntry[],
): { shots: BakedShot[]; unresolvedAssistPlayerCount: number } {
  const rosters = new Map<number, Map<number, Candidate>>();
  for (const p of plays) {
    if (p.teamId === null || p.personId === null || p.personId <= 0 || !p.playerName) continue;
    let team = rosters.get(p.teamId);
    if (!team) rosters.set(p.teamId, (team = new Map()));
    if (!team.has(p.personId)) team.set(p.personId, { personId: p.personId, name: p.playerName, nameI: p.playerNameI ?? "" });
  }

  let unresolvedAssistPlayerCount = 0;
  const out = shots.map(({ description, ...shot }): BakedShot => {
    const parsed = shot.isMade ? parseAssistFromDescription(description) : null;
    if (!parsed) return { ...shot, isAssisted: false, assistPersonId: null, assistStatus: "none" };
    const roster = [...(rosters.get(shot.teamId)?.values() ?? [])]
      .filter((c) => c.personId !== shot.personId)
      .sort((a, b) => a.personId - b.personId);
    const assistPersonId = matchAssister(parsed.rawName, roster);
    if (assistPersonId === null) unresolvedAssistPlayerCount++;
    return {
      ...shot,
      isAssisted: true,
      assistPersonId,
      assistStatus: assistPersonId === null ? "unresolved" : "resolved",
    };
  });
  return { shots: out, unresolvedAssistPlayerCount };
}
