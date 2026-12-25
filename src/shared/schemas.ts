import { z } from "zod";

export {
  ActionNumberSchema,
  type FilmRoomSearch,
  FilmRoomSearchSchema,
  type FindingId,
  FindingIdSchema,
  GameIdSchema,
  type GameIndex,
  type GameIndexEntry,
  GameIndexEntrySchema,
  GameIndexSchema,
  type Manifest,
  ManifestSchema,
  parseRawSearch,
  parseShotExplorerSearch,
  type Provider,
  ProviderSchema,
  type SeasonSplit,
  SeasonSplitSchema,
  type ShotExplorerMetric,
  ShotExplorerMetricSchema,
  type ShotExplorerScope,
  ShotExplorerScopeSchema,
  type ShotExplorerSearch,
  ShotExplorerSearchSchema,
  stringifyRawSearch,
} from "./schemas/core.js";
export * from "./schemas/game.js";
export * from "./schemas/season.js";

/**
 * Model-facing structured-output schema. Deliberately flat: every field required,
 * no unions / refine / transform, so OpenAI and Anthropic strict JSON Schema accept it.
 * Membership and template checks happen deterministically after parsing.
 */
export const ModelDiagnosisSchema = z.object({
  claims: z.array(
    z.object({
      findingId: z.string(),
      templateId: z.string(),
      exampleActionNumbers: z.array(z.number().int().positive()),
    }),
  ),
});
export type ModelDiagnosis = z.infer<typeof ModelDiagnosisSchema>;
