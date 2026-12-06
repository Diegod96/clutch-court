import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DossierFindingSchema,
  FilmRoomSearchSchema,
  GameBundleSchema,
  ModelDiagnosisSchema,
  parseRawSearch,
  PublishedDiagnosisSchema,
  stringifyRawSearch,
} from "../../src/shared/schemas.js";

describe("ModelDiagnosisSchema (structured-output contract)", () => {
  const json = z.toJSONSchema(ModelDiagnosisSchema) as Record<string, any>;

  it("emits a flat JSON Schema with no $ref / union traps", () => {
    const text = JSON.stringify(json);
    for (const trap of ['"$ref"', '"anyOf"', '"oneOf"', '"allOf"', '"$defs"']) {
      expect(text).not.toContain(trap);
    }
  });

  it("requires every property and forbids extras at every object level", () => {
    const claim = json.properties.claims.items;
    expect(json.required).toEqual(["claims"]);
    expect(json.additionalProperties).toBe(false);
    expect(claim.type).toBe("object");
    expect(claim.required).toEqual(["findingId", "templateId", "exampleActionNumbers"]);
    expect(claim.additionalProperties).toBe(false);
    expect(claim.properties.exampleActionNumbers.items.type).toBe("integer");
  });
});

describe("PublishedDiagnosisSchema invariants", () => {
  const meta = { provider: "anthropic", modelId: "m", fallbackReason: null, refusalAttempts: 0 };
  const claim = { findingId: "turnover_spike", templateId: "primary_driver", exampleActionNumbers: [512, 530] };

  it("accepts a valid diagnosed and insufficient_evidence payload", () => {
    expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: [claim], ...meta }).success).toBe(true);
    expect(PublishedDiagnosisSchema.safeParse({ status: "insufficient_evidence", claims: [], ...meta }).success).toBe(
      true,
    );
  });

  it("rejects empty claims on diagnosed", () => {
    expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: [], ...meta }).success).toBe(false);
  });

  it("rejects non-empty claims on insufficient_evidence", () => {
    expect(
      PublishedDiagnosisSchema.safeParse({ status: "insufficient_evidence", claims: [claim], ...meta }).success,
    ).toBe(false);
  });

  it("rejects empty, oversized, or duplicate exampleActionNumbers", () => {
    for (const exampleActionNumbers of [[], [1, 2, 3, 4], [7, 7]]) {
      const bad = { ...claim, exampleActionNumbers };
      expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: [bad], ...meta }).success).toBe(false);
    }
  });

  it("rejects duplicate findingIds and more than 4 claims", () => {
    expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: [claim, claim], ...meta }).success).toBe(
      false,
    );
    const five = ["rim_share_drop", "midrange_surge", "three_point_cold_spell", "turnover_spike", "assist_rate_drop"].map(
      (findingId) => ({ ...claim, findingId }),
    );
    expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: five, ...meta }).success).toBe(false);
    expect(PublishedDiagnosisSchema.safeParse({ status: "diagnosed", claims: five.slice(0, 4), ...meta }).success).toBe(
      true,
    );
  });
});

describe("FilmRoomSearchSchema", () => {
  it("parses well-formed params", () => {
    expect(
      FilmRoomSearchSchema.parse({ claim: "midrange_surge", play: "512", range: "500-640", provider: "openai" }),
    ).toEqual({ claim: "midrange_surge", play: 512, range: "500-640", provider: "openai" });
  });

  it("falls back on malformed params instead of throwing", () => {
    expect(FilmRoomSearchSchema.parse({ claim: "nope", play: "-3", range: "abc", provider: "gemini" })).toEqual({
      claim: undefined,
      play: undefined,
      range: undefined,
      provider: "anthropic",
    });
    expect(FilmRoomSearchSchema.parse({})).toEqual({ provider: "anthropic" });
  });

  it("rejects booleans, arrays, floats, scientific notation, and leading zeros through raw URL parsing (S4)", () => {
    for (const bad of [true, false, [512], "0512", "12.5", "0", "", "1e2", null]) {
      expect(FilmRoomSearchSchema.parse({ play: bad }).play).toBeUndefined();
    }
    for (const qs of [
      "?play=1e2",
      "?play=512.0",
      "?play=true",
      "?play=[512]",
      "?play=0512",
      "?play=-3",
      "?play=1e2&play=512",
      "?play=512&play=513",
    ]) {
      expect(FilmRoomSearchSchema.parse(parseRawSearch(qs)).play).toBeUndefined();
    }
    const valid = FilmRoomSearchSchema.parse(parseRawSearch("?play=512&range=500-640&provider=openai"));
    expect(valid).toEqual({ claim: undefined, play: 512, range: "500-640", provider: "openai" });
    expect(stringifyRawSearch(valid)).toBe("?play=512&range=500-640&provider=openai");
  });
});

describe("DossierFindingSchema & GameBundleSchema cross-field invariants (S1, S3)", () => {
  const rateFinding = {
    findingId: "turnover_spike" as const,
    teamId: 1610612740,
    metric: {
      kind: "rate" as const,
      window: { numerator: 4, denominator: 14, value: 4 / 14 },
      baseline: { numerator: 9, denominator: 74, value: 9 / 74 },
      delta: 4 / 14 - 9 / 74,
    },
    window: { startActionNumber: 500, endActionNumber: 620, label: "Q4 Collapse" },
    allowedTemplateIds: ["primary_driver" as const, "compounding_factor" as const],
    eligibleActionNumbers: [512, 530],
  };

  const swingFinding = {
    findingId: "lineup_stint_swing" as const,
    teamId: 1610612740,
    metric: { kind: "stint_swing" as const, plusMinus: -8, offPoss: 7, defPoss: 8 },
    window: { startActionNumber: 500, endActionNumber: 620, label: "Q4 Collapse" },
    allowedTemplateIds: ["primary_driver" as const],
    eligibleActionNumbers: [540],
  };

  const baseBundle = {
    schemaVersion: 1,
    gameId: "0022600110",
    gameDate: "2026-11-01",
    home: { teamId: 1610612743, tricode: "DEN" },
    away: { teamId: 1610612740, tricode: "NOP" },
    finalScoreHome: 141,
    finalScoreAway: 135,
    upstreamScoreDriftCount: 0,
    unresolvedAssistPlayerCount: 0,
    quarantinedPossCount: 0,
    plays: [512, 530, 540].map((actionNumber, orderIndex) => ({
      orderIndex,
      actionNumber,
      period: 4,
      clock: "PT04M10.00S",
      secondsRemaining: 250 - orderIndex * 10,
      teamId: 1610612740,
      location: "v" as const,
      personId: 1,
      playerName: "Player A",
      actionType: "Turnover",
      subType: "Bad Pass",
      description: "Bad pass",
      preScoreHome: 120,
      preScoreAway: 125,
      postScoreHome: 120,
      postScoreAway: 125,
      isFieldGoal: false,
      isMadeShot: false,
      isFreeThrow: false,
      ftMade: false,
      isTurnover: true,
      isSubstitution: false,
      stealPersonId: null,
      blockPersonId: null,
      secondaryDescription: null,
      lineupConflict: false,
    })),
    shots: [],
    stints: [],
    collapseWindow: {
      metricVersion: "v1-T8" as const,
      collapseDetected: true,
      loserTeamId: 1610612740,
      q4OpenMargin: 19,
      peakQ4Lead: 19,
      peakGameLead: 19,
      peakActionNumber: null,
      window: { startActionNumber: 500, endActionNumber: 620 },
      periods: [],
    },
    clutchSplits: [],
    dossier: {
      gameId: "0022600110",
      teamId: 1610612740,
      metricVersion: "v1-T8" as const,
      findings: [rateFinding, swingFinding],
    },
    diagnoses: [
      {
        status: "diagnosed" as const,
        claims: [
          { findingId: "turnover_spike" as const, templateId: "primary_driver" as const, exampleActionNumbers: [512] },
          { findingId: "lineup_stint_swing" as const, templateId: "primary_driver" as const, exampleActionNumbers: [540] },
        ],
        provider: "anthropic" as const,
        modelId: "claude",
        fallbackReason: null,
        refusalAttempts: 0,
      },
    ],
  };

  it("accepts negative plusMinus on lineup_stint_swing and rejects metric kind mismatch (S1)", () => {
    expect(DossierFindingSchema.safeParse(swingFinding).success).toBe(true);
    expect(DossierFindingSchema.safeParse({ ...swingFinding, metric: rateFinding.metric }).success).toBe(false);
    expect(DossierFindingSchema.safeParse({ ...rateFinding, metric: swingFinding.metric }).success).toBe(false);
  });

  it("accepts a coherent GameBundle and rejects bad citations, disallowed templates, and insufficient_evidence with findings (S3)", () => {
    expect(GameBundleSchema.safeParse(baseBundle).success).toBe(true);

    // Citation absent from eligibleActionNumbers
    const badCitation = {
      ...baseBundle,
      diagnoses: [
        {
          ...baseBundle.diagnoses[0]!,
          claims: [{ findingId: "turnover_spike", templateId: "primary_driver", exampleActionNumbers: [999] }],
        },
      ],
    };
    expect(GameBundleSchema.safeParse(badCitation).success).toBe(false);

    // Template outside allowedTemplateIds
    const badTemplate = {
      ...baseBundle,
      diagnoses: [
        {
          ...baseBundle.diagnoses[0]!,
          claims: [{ findingId: "lineup_stint_swing", templateId: "turning_point", exampleActionNumbers: [540] }],
        },
      ],
    };
    expect(GameBundleSchema.safeParse(badTemplate).success).toBe(false);

    // insufficient_evidence when dossier.findings is non-empty
    const badInsufficient = {
      ...baseBundle,
      diagnoses: [
        {
          status: "insufficient_evidence",
          claims: [],
          provider: "anthropic",
          modelId: "claude",
          fallbackReason: null,
          refusalAttempts: 0,
        },
      ],
    };
    expect(GameBundleSchema.safeParse(badInsufficient).success).toBe(false);

    // Citation missing from bundle.plays (S6)
    const missingPlay = { ...baseBundle, plays: baseBundle.plays.filter((p) => p.actionNumber !== 540) };
    expect(GameBundleSchema.safeParse(missingPlay).success).toBe(false);

    // insufficient_evidence is valid when dossier.findings is empty
    const okControl = {
      ...baseBundle,
      dossier: { ...baseBundle.dossier, findings: [] },
      diagnoses: badInsufficient.diagnoses,
    };
    expect(GameBundleSchema.safeParse(okControl).success).toBe(true);
  });
});
