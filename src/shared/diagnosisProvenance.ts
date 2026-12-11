import type { Provider } from "./schemas.js";

export const SCRIPTED_DIAGNOSIS_MODELS = {
  anthropic: "scripted-fixture-anthropic",
  openai: "scripted-fixture-openai",
} as const satisfies Record<Provider, string>;
