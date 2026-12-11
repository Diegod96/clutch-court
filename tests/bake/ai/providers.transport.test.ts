import { HumanMessage } from "@langchain/core/messages";
import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  configureTracing,
  createConfiguredProviderRunners,
  createProviderRunner,
  DEFAULT_MODELS,
  resolveProvider,
} from "../../../src/bake/ai/providers.js";
import type { Provider } from "../../../src/shared/schemas.js";

const DIAGNOSIS = { claims: [{ findingId: "rim_share_drop", templateId: "primary_driver", exampleActionNumbers: [101, 102] }] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": "req_test" } });

const anthropicMessage = (fields: Record<string, unknown>) => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: DEFAULT_MODELS.anthropic,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 10 },
  ...fields,
});

const openaiCompletion = (message: Record<string, unknown>, finish_reason = "stop") => ({
  id: "chatcmpl_test",
  object: "chat.completion",
  created: 1_700_000_000,
  model: DEFAULT_MODELS.openai,
  choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason, logprobs: null }],
  usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
});

const RESPONSES: Record<Provider, Record<"success" | "refusal", () => Response>> = {
  anthropic: {
    success: () =>
      json(anthropicMessage({ content: [{ type: "text", text: JSON.stringify(DIAGNOSIS) }], stop_reason: "end_turn" })),
    refusal: () => json(anthropicMessage({ content: [], stop_reason: "refusal" })),
  },
  openai: {
    success: () => json(openaiCompletion({ content: JSON.stringify(DIAGNOSIS), refusal: null })),
    refusal: () => json(openaiCompletion({ content: null, refusal: "I can't help with that." })),
  },
};

/** Injected transport: records every request and never touches the network. */
function mockFetch(respond: () => Response | Promise<Response>) {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return respond();
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const run = (provider: Provider, respond: () => Response | Promise<Response>) => {
  const transport = mockFetch(respond);
  // Exercises default model IDs and default maxRetries (0) so every request matches the batch budget 1:1.
  const runner = createProviderRunner({ provider, apiKey: "test-key", fetch: transport.fetch });
  return { transport, result: runner.invoke([new HumanMessage("diagnose")]) };
};

describe.each(["anthropic", "openai"] as const)("%s transport (offline)", (provider) => {
  it("parses structured output from a real chat model instance using the default model ID", async () => {
    const { transport, result } = run(provider, RESPONSES[provider].success);
    await expect(result).resolves.toEqual(DIAGNOSIS);
    expect(transport.requests).toHaveLength(1);
    const [request] = transport.requests;
    expect(request?.url).toMatch(provider === "anthropic" ? /api\.anthropic\.com\/v1\/messages$/ : /api\.openai\.com\/v1\/chat\/completions$/);
    expect(request?.body.model).toBe(DEFAULT_MODELS[provider]);
    if (provider === "anthropic") {
      expect(request?.body.output_config).toMatchObject({ format: { type: "json_schema" } });
    } else {
      expect(request?.body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "diagnosis", strict: true } });
    }
  });

  it("classifies a model refusal as PROVIDER_REFUSAL", async () => {
    const { result } = run(provider, RESPONSES[provider].refusal);
    const error = await result.then(
      () => null,
      (e: unknown) => e,
    );
    expect(classifyProviderError(error)).toBe("PROVIDER_REFUSAL");
  });

  it("classifies HTTP 5xx as PROVIDER_ERROR and makes only 1 HTTP request even if extra invoke options carry maxRetries", async () => {
    const transport = mockFetch(() => json({ error: { type: "api_error", message: "overloaded" } }, 503));
    const runner = createProviderRunner({ provider, apiKey: "test-key", fetch: transport.fetch });
    const leakyOptions = { signal: new AbortController().signal, maxRetries: 1 } as { signal?: AbortSignal };
    const error = await runner.invoke([new HumanMessage("diagnose")], leakyOptions).then(
      () => null,
      (e: unknown) => e,
    );
    expect(classifyProviderError(error)).toBe("PROVIDER_ERROR");
    expect(transport.requests).toHaveLength(1);
  });

  it("classifies a network failure as PROVIDER_ERROR", async () => {
    const { result } = run(provider, () => Promise.reject(new TypeError("fetch failed")));
    const error = await result.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(classifyProviderError(error)).toBe("PROVIDER_ERROR");
  });

  it("classifies schema-invalid output as SCHEMA_PARSE_FAILED", async () => {
    const bad = { claims: "nope" };
    const respond =
      provider === "anthropic"
        ? () => json(anthropicMessage({ content: [{ type: "text", text: JSON.stringify(bad) }], stop_reason: "end_turn" }))
        : () => json(openaiCompletion({ content: JSON.stringify(bad), refusal: null }));
    const error = await run(provider, respond).result.then(
      () => null,
      (e: unknown) => e,
    );
    expect(classifyProviderError(error)).toBe("SCHEMA_PARSE_FAILED");
  });
});

describe("resolveProvider", () => {
  it("resolves aliases and rejects inherited prototype keys", () => {
    expect(resolveProvider("claude")).toBe("anthropic");
    expect(resolveProvider("GPT")).toBe("openai");
    expect(() => resolveProvider("constructor")).toThrow();
    expect(() => resolveProvider("toString")).toThrow();
  });
});

describe("configured providers", () => {
  it.each([
    { env: {}, expected: [] },
    { env: { ANTHROPIC_API_KEY: " ", OPENAI_API_KEY: "" }, expected: [] },
    {
      env: { ANTHROPIC_API_KEY: "mock-anthropic", CLUTCHCOURT_ANTHROPIC_MODEL: " " },
      expected: [["anthropic", DEFAULT_MODELS.anthropic]],
    },
    {
      env: { OPENAI_API_KEY: "mock-openai", CLUTCHCOURT_OPENAI_MODEL: " custom-openai " },
      expected: [["openai", "custom-openai"]],
    },
    {
      env: { ANTHROPIC_API_KEY: "mock-anthropic", OPENAI_API_KEY: "mock-openai", CLUTCHCOURT_ANTHROPIC_MODEL: "custom-anthropic" },
      expected: [["anthropic", "custom-anthropic"], ["openai", DEFAULT_MODELS.openai]],
    },
  ])("constructs only the configured runners (%#)", ({ env, expected }) => {
    const runners = createConfiguredProviderRunners({ ...env });
    expect(runners.map(({ provider, modelId }) => [provider, modelId])).toEqual(expected);
  });
});

describe("LangSmith tracing gate", () => {
  it("is off in tests and clears every LangChain/LangSmith tracing flag when disabled", () => {
    expect(process.env.LANGSMITH_TRACING).toBe("false");
    expect(process.env.LANGSMITH_TRACING_V2).toBe("false");
    expect(process.env.LANGCHAIN_TRACING).toBe("false");
    expect(process.env.LANGCHAIN_TRACING_V2).toBe("false");
    const env: NodeJS.ProcessEnv = {
      LANGSMITH_TRACING: "false",
      LANGSMITH_TRACING_V2: "true",
      LANGCHAIN_TRACING: "true",
      LANGCHAIN_TRACING_V2: "true",
      LANGSMITH_API_KEY: "k",
    };
    expect(configureTracing(env)).toBe(false);
    expect(env.LANGSMITH_TRACING).toBe("false");
    expect(env.LANGSMITH_TRACING_V2).toBe("false");
    expect(env.LANGCHAIN_TRACING).toBe("false");
    expect(env.LANGCHAIN_TRACING_V2).toBe("false");
  });

  it("needs both the flag and a key, and forces foreground callbacks when on", () => {
    expect(configureTracing({ LANGSMITH_TRACING: "true", LANGSMITH_API_KEY: "" })).toBe(false);
    const env: NodeJS.ProcessEnv = { LANGSMITH_TRACING: "true", LANGSMITH_API_KEY: "k" };
    expect(configureTracing(env)).toBe(true);
    expect(env.LANGCHAIN_CALLBACKS_BACKGROUND).toBe("false");
  });
});
