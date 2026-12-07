import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { describe, expect, it } from "vitest";
import { ModelDiagnosisSchema } from "../../../src/shared/schemas.js";

/** The exact JSON Schema LangChain sends to both providers for structured output. */
const jsonSchema = toJsonSchema(ModelDiagnosisSchema) as Record<string, unknown>;

describe("ModelDiagnosisSchema JSON Schema", () => {
  it("matches the flat snapshot", () => {
    expect(jsonSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        claims: {
          type: "array",
          items: {
            type: "object",
            properties: {
              findingId: { type: "string" },
              templateId: { type: "string" },
              exampleActionNumbers: {
                type: "array",
                items: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 },
              },
            },
            required: ["findingId", "templateId", "exampleActionNumbers"],
            additionalProperties: false,
          },
        },
      },
      required: ["claims"],
      additionalProperties: false,
    });
  });

  it("stays within the strict structured-output subset both providers accept", () => {
    const serialized = JSON.stringify(jsonSchema);
    for (const keyword of ["$ref", "$defs", "anyOf", "oneOf", "allOf", "not", "enum", "pattern", "default"]) {
      expect(serialized).not.toContain(`"${keyword}"`);
    }
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const n = node as { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown };
      if (n.type === "object") {
        expect(n.additionalProperties).toBe(false);
        expect([...(n.required ?? [])].sort()).toEqual(Object.keys(n.properties ?? {}).sort());
      }
      Object.values(node).forEach(visit);
    };
    visit(jsonSchema);
  });
});
