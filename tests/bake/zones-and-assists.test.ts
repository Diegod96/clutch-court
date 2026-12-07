import { describe, expect, it } from "vitest";
import { type AssistInputShot, parseAssistFromDescription, type RosterEntry, resolveAssistsForGame } from "../../src/bake/assists.js";
import { classifyShotZones, type ShotZoneInput } from "../../src/bake/duckdb.js";
import type { ShotZone } from "../../src/shared/schemas.js";

describe("shot zones (real sql/02_shots_and_zones.sql macros)", () => {
  // [rule, x, y, shotValue, zone, isHeave]
  const CASES: [string, number | null, number | null, 2 | 3, ShotZone, boolean][] = [
    ["1 heave: y = 418 (3PT)", 0, 418, 3, "heave", true],
    ["1 heave: y = 418 (2PT)", 30, 418, 2, "heave", true],
    ["1 heave boundary: y = 417.5 is not a heave", 0, 417.5, 3, "above_break_3", false],
    ["2 unknown: x null", null, 100, 2, "unknown", false],
    ["2 unknown: y null", 100, null, 3, "unknown", false],
    ["3 sentinel guard: 3PT at (0, 0)", 0, 0, 3, "unknown", false],
    ["3 sentinel guard: 3PT at 21.9 ft", 219, 0, 3, "unknown", false],
    ["4 corner 3: (220, 92.5)", 220, 92.5, 3, "corner_3", false],
    ["4 corner 3: (-220, 0)", -220, 0, 3, "corner_3", false],
    ["4 corner 3 boundary: (220, 93) is above the break", 220, 93, 3, "above_break_3", false],
    ["5 above the break: (0, 250)", 0, 250, 3, "above_break_3", false],
    ["6 rim: 2PT at (0, 0) is a valid tip", 0, 0, 2, "rim", false],
    ["6 rim boundary: 4.0 ft", 40, 0, 2, "rim", false],
    ["6 rim boundary: 4.1 ft is paint", 41, 0, 2, "non_rim_paint", false],
    ["7 paint corner: (80, 137.5)", 80, 137.5, 2, "non_rim_paint", false],
    ["7 paint corner: (-80, -52.5)", -80, -52.5, 2, "non_rim_paint", false],
    ["7 paint boundary: |x| = 81 is midrange", 81, 100, 2, "midrange", false],
    ["7 paint boundary: y = 138 is midrange", 0, 138, 2, "midrange", false],
    ["8 midrange: (150, 100)", 150, 100, 2, "midrange", false],
  ];

  it("classifies all 8 priority rules and their boundary edges in one DuckDB pass", async () => {
    const inputs: ShotZoneInput[] = CASES.map(([, x, y, sv]) => ({ xLegacy: x, yLegacy: y, shotValue: sv }));
    const out = await classifyShotZones(inputs);
    expect(out).toHaveLength(CASES.length);
    const actual = CASES.map(([label], i) => [label, out[i]?.zone, out[i]?.isHeave]);
    expect(actual).toEqual(CASES.map(([label, , , , zone, heave]) => [label, zone, heave]));
  });

  it("returns [] for no inputs and rejects non-finite coordinates", async () => {
    expect(await classifyShotZones([])).toEqual([]);
    await expect(classifyShotZones([{ xLegacy: Number.NaN, yLegacy: 0, shotValue: 2 }])).rejects.toThrow(/non-finite/);
  });
});

describe("assist parsing", () => {
  it("parses the trailing `(Name N AST)` credit", () => {
    expect(parseAssistFromDescription("Okongwu 25' 3PT Running Jump Shot (3 PTS) (Flemings 1 AST)")).toEqual({
      rawName: "Flemings",
      assistCount: 1,
    });
    expect(parseAssistFromDescription("Johnson 2' Running Dunk (4 PTS) (Jackson Jr. 12 AST)")).toEqual({
      rawName: "Jackson Jr.",
      assistCount: 12,
    });
    expect(parseAssistFromDescription("Johnson 10' Turnaround Jump Shot (2 PTS)")).toBeNull();
    expect(parseAssistFromDescription("MISS Johnson 10' Jump Shot")).toBeNull();
  });
});

describe("assist resolution (resolveAssistsForGame)", () => {
  const TEAM = 1610612747;
  const OTHER = 1610612737;
  const roster: RosterEntry[] = [
    { teamId: TEAM, personId: 1, playerName: "Flemings", playerNameI: "K. Flemings" },
    { teamId: TEAM, personId: 2, playerName: "Dončić", playerNameI: "L. Dončić" },
    { teamId: TEAM, personId: 3, playerName: "Jaren Jackson Jr.", playerNameI: "J. Jackson Jr." },
    { teamId: TEAM, personId: 4, playerName: "Robert Williams III", playerNameI: "R. Williams III" },
    { teamId: TEAM, personId: 5, playerName: "Tre Jones", playerNameI: "T. Jones" },
    { teamId: TEAM, personId: 6, playerName: "Herb Jones", playerNameI: "H. Jones" },
    { teamId: TEAM, personId: 9, playerName: "Shooter", playerNameI: "S. Shooter" },
    // Another team's Flemings must never be a candidate.
    { teamId: OTHER, personId: 7, playerName: "Flemings", playerNameI: "Z. Flemings" },
    { teamId: TEAM, personId: 0, playerName: "Ignored", playerNameI: null },
  ];

  let an = 0;
  const shot = (description: string, over: Partial<AssistInputShot> = {}): AssistInputShot => {
    an++;
    return {
      actionNumber: an,
      orderIndex: an,
      period: 1,
      secondsRemaining: 600,
      teamId: TEAM,
      personId: 9,
      playerName: "Shooter",
      xLegacy: 0,
      yLegacy: 10,
      shotDistance: 1,
      shotValue: 2,
      isMade: true,
      zone: "rim",
      isHeave: false,
      description,
      ...over,
    };
  };
  const resolveOne = (description: string, over: Partial<AssistInputShot> = {}) => {
    const r = resolveAssistsForGame([shot(description, over)], roster);
    const s = r.shots[0];
    return { status: s?.assistStatus, id: s?.assistPersonId, assisted: s?.isAssisted, unresolved: r.unresolvedAssistPlayerCount };
  };

  it.each([
    ["exact match", "Layup (2 PTS) (Flemings 1 AST)", 1],
    ["diacritic stripping (Doncic -> Dončić)", "Layup (2 PTS) (Doncic 3 AST)", 2],
    ["suffix normalization (Jackson Jr.)", "Layup (2 PTS) (Jackson Jr. 2 AST)", 3],
    ["suffix normalization (Williams III)", "Layup (2 PTS) (Williams III 1 AST)", 4],
    ["suffix dropped by the feed (Jackson)", "Layup (2 PTS) (Jackson 4 AST)", 3],
    ["initial + last name with a shared last name (T. Jones)", "Layup (2 PTS) (T. Jones 5 AST)", 5],
    ["initial + last name (H. Jones)", "Layup (2 PTS) (H. Jones 1 AST)", 6],
  ])("%s resolves", (_label, description, personId) => {
    expect(resolveOne(description)).toEqual({ status: "resolved", id: personId, assisted: true, unresolved: 0 });
  });

  it("ambiguous last name falls back cleanly to unresolved", () => {
    const r = resolveAssistsForGame(
      [shot("Layup (2 PTS) (Jones 1 AST)"), shot("Layup (2 PTS) (Flemings 2 AST)"), shot("Layup (2 PTS)")],
      roster,
    );
    expect(r.unresolvedAssistPlayerCount).toBe(1);
    expect(r.shots.map((s) => [s.assistStatus, s.assistPersonId, s.isAssisted])).toEqual([
      ["unresolved", null, true],
      ["resolved", 1, true],
      ["none", null, false],
    ]);
  });

  it("the shooter is never a candidate for their own assist", () => {
    // Tre Jones shoots, "Jones" assists: only Herb Jones remains.
    expect(resolveOne("Layup (2 PTS) (Jones 1 AST)", { personId: 5, playerName: "Tre Jones" })).toMatchObject({
      status: "resolved",
      id: 6,
    });
  });

  it("non-assisted and missed shots -> assistStatus none", () => {
    expect(resolveOne("Pullup Jump Shot (2 PTS)")).toEqual({ status: "none", id: null, assisted: false, unresolved: 0 });
    expect(resolveOne("MISS Pullup Jump Shot (Flemings 1 AST)", { isMade: false })).toEqual({
      status: "none",
      id: null,
      assisted: false,
      unresolved: 0,
    });
  });

  it("unknown name -> unresolved, and the description is not carried into the baked shot", () => {
    const r = resolveAssistsForGame([shot("Layup (2 PTS) (Nobody 1 AST)")], roster);
    expect(r.unresolvedAssistPlayerCount).toBe(1);
    expect(r.shots[0]).not.toHaveProperty("description");
  });

  it("explicit mismatched first initial does not fall back to a different teammate with the same surname", () => {
    const onlyHerb: RosterEntry[] = [{ teamId: TEAM, personId: 6, playerName: "Herb Jones", playerNameI: "H. Jones" }];
    const r = resolveAssistsForGame([shot("Layup (2 PTS) (T. Jones 1 AST)")], onlyHerb);
    expect(r.unresolvedAssistPlayerCount).toBe(1);
    expect(r.shots[0]).toMatchObject({ isAssisted: true, assistPersonId: null, assistStatus: "unresolved" });
  });

  it("first initial 'V.' is preserved rather than stripped as a Roman-numeral suffix", () => {
    const onlyHerb: RosterEntry[] = [{ teamId: TEAM, personId: 6, playerName: "Herb Jones", playerNameI: "H. Jones" }];
    const mismatch = resolveAssistsForGame([shot("Layup (2 PTS) (V. Jones 1 AST)")], onlyHerb);
    expect(mismatch.unresolvedAssistPlayerCount).toBe(1);
    expect(mismatch.shots[0]).toMatchObject({ isAssisted: true, assistPersonId: null, assistStatus: "unresolved" });

    const williamsRoster: RosterEntry[] = [
      { teamId: TEAM, personId: 7, playerName: "Vince Williams Jr.", playerNameI: "V. Williams Jr." },
      { teamId: TEAM, personId: 8, playerName: "Jalen Williams", playerNameI: "J. Williams" },
    ];
    const resolved = resolveAssistsForGame([shot("Layup (2 PTS) (V. Williams 2 AST)")], williamsRoster);
    expect(resolved.unresolvedAssistPlayerCount).toBe(0);
    expect(resolved.shots[0]).toMatchObject({ isAssisted: true, assistPersonId: 7, assistStatus: "resolved" });
  });
});
