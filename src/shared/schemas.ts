import { z } from "zod";
import * as game from "./schemas/game.js";

// Every shared schema, for the bake, scripts and tests. Code that ships to the browser takes only types from here
// and imports values from `./schemas/*`, which use `zod/mini`; only `core` belongs in the entry chunk.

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

// `src/bake/ai` composes these three with classic Zod methods and hands them to LangGraph and LangChain, so they are
// classic here. The first two replace the `zod/mini` versions from `./schemas/game.ts` and reuse their parts, so
// `z.toJSONSchema()` works on them but `~standard.jsonSchema` (LangGraph Studio introspection) does not.
export const CollapseDossierSchema = z.object(game.CollapseDossierSchema.shape);
export const PublishedDiagnosisSchema = z.discriminatedUnion("status", game.PublishedDiagnosisSchema.def.options);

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
