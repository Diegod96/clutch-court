import { ChatAnthropic } from "@langchain/anthropic";
import { ModelRefusalError } from "@langchain/core/errors";
import type { BaseMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { ModelDiagnosisSchema, type Provider, ProviderSchema } from "../../shared/schemas.js";

export interface StructuredDiagnosisRunner {
  readonly provider: Provider;
  readonly modelId: string;
  invoke(messages: BaseMessage[], options?: { signal?: AbortSignal }): Promise<unknown>;
}

export const DEFAULT_MODELS: Record<Provider, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5.4",
};

const PROVIDER_ENV = {
  anthropic: { key: "ANTHROPIC_API_KEY", model: "CLUTCHCOURT_ANTHROPIC_MODEL" },
  openai: { key: "OPENAI_API_KEY", model: "CLUTCHCOURT_OPENAI_MODEL" },
} as const;

const ALIASES = new Map<string, Provider>([
  ["anthropic", "anthropic"],
  ["claude", "anthropic"],
  ["openai", "openai"],
  ["gpt", "openai"],
]);

/** Accepts `anthropic` / `openai` plus the `claude` / `gpt` aliases (case-insensitive). */
export function resolveProvider(name: string): Provider {
  const provider = ALIASES.get(name.trim().toLowerCase());
  if (!provider) throw new Error(`Unknown AI provider "${name}" (expected anthropic | openai | claude | gpt)`);
  return provider;
}

export interface ProviderRunnerConfig {
  provider: Provider | "claude" | "gpt";
  /** Defaults to CLUTCHCOURT_<PROVIDER>_MODEL, then DEFAULT_MODELS. */
  model?: string;
  /** Defaults to ANTHROPIC_API_KEY / OPENAI_API_KEY. */
  apiKey?: string;
  /** Transport override (offline tests inject a mock here). */
  fetch?: typeof fetch;
}

/** One runner per nonblank provider key, in Anthropic then OpenAI order. */
export function createConfiguredProviderRunners(env: NodeJS.ProcessEnv = process.env): StructuredDiagnosisRunner[] {
  return ProviderSchema.options.flatMap((provider) => {
    const apiKey = env[PROVIDER_ENV[provider].key]?.trim();
    return apiKey ? [createProviderRunner({ provider, apiKey }, env)] : [];
  });
}

export function createProviderRunner(config: ProviderRunnerConfig, env: NodeJS.ProcessEnv = process.env): StructuredDiagnosisRunner {
  configureTracing(env);
  const provider = resolveProvider(config.provider);
  const variables = PROVIDER_ENV[provider];
  const modelId = config.model ?? (env[variables.model]?.trim() || DEFAULT_MODELS[provider]);
  const apiKey = config.apiKey ?? env[variables.key]?.trim();

  if (provider === "anthropic") {
    const model = new ChatAnthropic({
      model: modelId,
      apiKey,
      // Disable SDK retries so every HTTP request counts 1:1 against the batch budget.
      maxRetries: 0,
      ...(config.fetch ? { clientOptions: { fetch: config.fetch } } : {}),
    });
    // Native jsonSchema output works with always-on thinking models; refusals surface as ModelRefusalError.
    const structured = model.withStructuredOutput(ModelDiagnosisSchema, { method: "jsonSchema" });
    return {
      provider,
      modelId,
      invoke: (messages, options) => {
        configureTracing();
        return structured.invoke(messages, options?.signal ? { signal: options.signal } : undefined);
      },
    };
  }

  const model = new ChatOpenAI({
    model: modelId,
    apiKey,
    // Disable SDK retries so every HTTP request counts 1:1 against the batch budget.
    maxRetries: 0,
    ...(config.fetch ? { configuration: { fetch: config.fetch } } : {}),
  });
  // Strict json_schema response_format; a `refusal` message surfaces as ModelRefusalError from the parser.
  const structured = model.withStructuredOutput(ModelDiagnosisSchema, { name: "diagnosis", method: "jsonSchema", strict: true });
  return {
    provider,
    modelId,
    invoke: (messages, options) => {
      configureTracing();
      return structured.invoke(messages, options?.signal ? { signal: options.signal } : undefined);
    },
  };
}

export type ProviderFailure = "PROVIDER_ERROR" | "PROVIDER_REFUSAL" | "SCHEMA_PARSE_FAILED";

const REFUSAL_ERRORS = new Set(["ModelRefusalError", "ContentFilterFinishReasonError"]);
const PARSE_ERRORS = new Set(["OutputParserException", "LengthFinishReasonError", "SyntaxError"]);

/**
 * Maps anything thrown by a runner to a graph outcome:
 * - refusals (Anthropic stop_reason "refusal", OpenAI `refusal` / content filter) -> PROVIDER_REFUSAL
 * - unparseable or schema-invalid output (OutputParserException, ZodError, truncation) -> SCHEMA_PARSE_FAILED
 * - everything else (HTTP 4xx/5xx, network, timeout, abort) -> PROVIDER_ERROR
 */
export function classifyProviderError(error: unknown): ProviderFailure {
  if (ModelRefusalError.isInstance(error)) return "PROVIDER_REFUSAL";
  // OpenAI's `parse()` throws the core $ZodError, which classic ZodError also extends.
  if (error instanceof z.core.$ZodError) return "SCHEMA_PARSE_FAILED";
  if (error instanceof Error) {
    if (REFUSAL_ERRORS.has(error.name) || REFUSAL_ERRORS.has(error.constructor.name)) return "PROVIDER_REFUSAL";
    if (PARSE_ERRORS.has(error.name) || PARSE_ERRORS.has(error.constructor.name)) return "SCHEMA_PARSE_FAILED";
    if ((error as { lc_error_code?: unknown }).lc_error_code === "OUTPUT_PARSING_FAILURE") return "SCHEMA_PARSE_FAILED";
    if (error.message.startsWith("No parseable tool calls")) return "SCHEMA_PARSE_FAILED";
  }
  return "PROVIDER_ERROR";
}

const TRACING_ENV_FLAGS = [
  "LANGSMITH_TRACING",
  "LANGSMITH_TRACING_V2",
  "LANGCHAIN_TRACING",
  "LANGCHAIN_TRACING_V2",
] as const;

/**
 * LangSmith tracing is opt-in: on only when LANGSMITH_TRACING === "true" and LANGSMITH_API_KEY is set.
 * When on, callbacks run in the foreground so a batch process cannot exit before traces flush.
 * Otherwise every LangChain/LangSmith tracing flag is forced off. Returns whether tracing is enabled.
 */
export function configureTracing(env: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = env.LANGSMITH_TRACING === "true" && !!env.LANGSMITH_API_KEY?.trim();
  if (enabled) {
    env.LANGCHAIN_CALLBACKS_BACKGROUND = "false";
  } else {
    for (const flag of TRACING_ENV_FLAGS) env[flag] = "false";
  }
  return enabled;
}
