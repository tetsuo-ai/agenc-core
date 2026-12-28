/**
 * The models Z.AI, MiniMax, Mistral, QwenCloud, Ollama Cloud, Cerebras, NVIDIA
 * and Meta added by 2026-12-25: what the catalog says of each, and a whole
 * session turn on each against a server that refuses what its provider refuses.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

import { modelCapabilityTags } from "../../src/commands/model-capability-tags.js";
import { assertModelCatalogSelection, retiredModelNotice } from "../../src/llm/model-catalog-selection.js";
import { createProvider, type ProviderName } from "../../src/llm/provider.js";
import { resolveReasoningEffort } from "../../src/llm/reasoning-effort.js";
import { resolveRegisteredModelCatalogEntry } from "../../src/llm/registry/model-catalog.js";
import { BUILT_IN_PROVIDER_DEFAULT_MODELS, BUILT_IN_PROVIDER_MODEL_CATALOG } from "../../src/llm/registry/provider-info.js";
import type { LLMTool } from "../../src/llm/types.js";
import {
  chatTurn, missingReasoning, PNG, runModelTurn, THOUGHTS, type ChatWire, type Json,
} from "../helpers/provider-model-session.js";

afterEach(() => { vi.useRealTimers(); });

const ALL = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const autoOnly = (body: Json) => body.tool_choice === undefined || body.tool_choice === "auto"
  ? undefined : "tool_choice supports only auto";
const effortOf = (allowed: readonly string[]) => (body: Json) => body.reasoning_effort === undefined || allowed.includes(body.reasoning_effort)
  ? undefined : `reasoning_effort ${body.reasoning_effort} is not supported`;
const firstOf = (...rules: ((body: Json) => string | undefined)[]) => (body: Json) => {
  for (const rule of rules) {
    const refusal = rule(body);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
};

interface Row {
  readonly provider: ProviderName;
  readonly model: string;
  readonly url: string;
  readonly context: number;
  readonly output: number;
  readonly vision: boolean;
  readonly efforts: readonly string[];
  /** USD per million: input, cached input, output. Undefined: a flat plan or a free tier. */
  readonly rates?: readonly [number, number, number];
  readonly wire: ChatWire;
  readonly factory?: { readonly apiKey: string };
}

const zai = (provider: "zai" | "zai-coding-plan", url: string, rates?: Row["rates"]): Row => ({
  provider, model: "glm-5.4", url, context: 1_000_000, output: 131_072, vision: true, efforts: ["low", "high", "max"],
  ...(rates === undefined ? {} : { rates }),
  wire: { reasoningField: "reasoning_content", refuses: firstOf(autoOnly, effortOf(["low", "high", "max"]),
    body => body.thinking?.type === "disabled" ? "thinking cannot be disabled" : undefined,
    body => body.thinking?.clear_thinking === true ? "the reasoning was cleared" : missingReasoning(body, "reasoning_content")) },
});
const minimax = (model: string, output: number, rates: Row["rates"]): Row => ({
  provider: "minimax", model, url: "https://api.minimax.io/v1/chat/completions", context: 1_000_000, output, vision: true,
  efforts: ["low", "medium", "high", "xhigh", "max"], rates,
  wire: { reasoningField: "reasoning_content", refuses: firstOf(autoOnly, effortOf(["low", "medium", "high", "xhigh", "max"]),
    body => body.thinking?.type === "disabled" ? "thinking cannot be disabled" : undefined,
    body => missingReasoning(body, "reasoning_content")) },
});
const mistral = (model: string, output: number, efforts: readonly string[], rates: Row["rates"]): Row => ({
  provider: "mistral", model, url: "https://api.mistral.ai/v1/chat/completions", context: 1_048_576, output, vision: true, efforts, rates,
  wire: { reasoningField: "content_blocks", refuses: firstOf(effortOf(efforts), body => missingReasoning(body, "content_blocks")) },
});
const QWEN = {
  qwen: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
  "qwen-token-plan": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
} as const;
const qwen = (provider: keyof typeof QWEN, model: string, context: number, output: number, efforts: readonly string[], rates?: Row["rates"]): Row => ({
  provider, model, url: QWEN[provider], context, output, vision: true, efforts,
  ...(rates === undefined || provider === "qwen-token-plan" ? {} : { rates }),
  ...(provider === "qwen-token-plan" ? { factory: { apiKey: "sk-sp-test" } } : {}),
  wire: { reasoningField: "reasoning_content", refuses: firstOf(effortOf(efforts),
    body => body.enable_thinking !== false && body.tool_choice !== undefined && body.tool_choice !== "auto"
      ? "tool_choice is not supported while thinking" : undefined,
    body => model.startsWith("glm") && body.tools !== undefined && body.tool_stream !== true ? "tool_stream is required" : undefined,
    body => missingReasoning(body, "reasoning_content")) },
});
const ollama = (model: string, context: number, vision: boolean, efforts: readonly string[], rates: Row["rates"]): Row => ({
  provider: "ollama-cloud", model, url: "https://ollama.com/v1/chat/completions", context, output: 32_768, vision, efforts, rates,
  wire: { reasoningField: "reasoning", refuses: firstOf(effortOf(efforts),
    body => body.response_format === undefined ? undefined : "structured outputs are not supported",
    body => missingReasoning(body, "reasoning")) },
});
const nvidia = (model: string, output: number, vision: boolean, efforts: readonly string[]): Row => ({
  provider: "nvidia-nim", model, url: "https://integrate.api.nvidia.com/v1/chat/completions", context: 1_048_576, output, vision, efforts,
  wire: { reasoningField: "reasoning_content", refuses: effortOf(efforts) },
});

const ROWS: readonly Row[] = [
  zai("zai", "https://api.z.ai/api/paas/v4/chat/completions", [1.4, 0.26, 4.4]),
  zai("zai-coding-plan", "https://api.z.ai/api/coding/paas/v4/chat/completions"),
  minimax("MiniMax-M4", 262_144, [0.8, 0.05, 3.1]),
  minimax("MiniMax-M4-Highspeed", 262_144, [1.6, 0.1, 6.2]),
  minimax("MiniMax-M3.1-Flash", 524_288, [0.15, 0.015, 0.6]),
  mistral("mistral-5-nano", 256_000, ["low", "high", "max"], [0.105, 0.0125, 0.3]),
  mistral("mistral-5-flash", 256_000, ["low", "high", "max"], [0.21, 0.025, 0.6]),
  mistral("mistral-large-4-0", 262_144, ["low", "medium", "high"], [0.7, 0.07, 2.1]),
  mistral("mistral-large-latest", 262_144, ["low", "medium", "high"], [0.7, 0.07, 2.1]),
  mistral("zai-glm-5-4", 128_000, ["low", "high", "max"], [1.4, 0.18, 4.4]),
  mistral("zai-glm-5-3-flash", 131_072, ["low", "high", "max"], [0.15, 0.03, 0.5]),
  ...(["qwen", "qwen-token-plan"] as const).flatMap(provider => [
    qwen(provider, "qwen4-35b-a3b", 1_000_000, 262_144, ["none", "low", "high", "xhigh"], [0.06, 0.003, 0.36]),
    qwen(provider, "kimi-k3.1-pro", 1_048_576, 1_048_576, ["low", "medium", "high", "max"], [1.837, 0.184, 9.611]),
    qwen(provider, "deepseek-v4.1-flash-1214", 1_000_000, provider === "qwen" ? 393_216 : 384_000, ["low", "high", "max"], [0.3, 0.006, 1.2]),
    qwen(provider, "glm-5.4", 1_048_576, 131_072, ["low", "high", "max"], [1.4, 0.28, 4.4]),
  ]),
  // At the peak rate of the family, as the other DeepSeek rows of this provider.
  ollama("deepseek-v4.1-flash:1214", 1_048_576, true, ["none", "low", "high", "max"], [0.3, 0.006, 1.2]),
  ollama("ergo", 1_048_576, false, ["low", "medium", "high", "max"], [1.1, 0.033, 3.3]),
  ollama("glm-5.4", 1_048_576, true, ["low", "high", "max"], [1.4, 0.26, 4.4]),
  ollama("hy4", 1_048_576, true, ["none", "high"], [0.834, 0.042, 2.501]),
  ollama("nemotron-3.5-super", 262_144, true, ["none", "medium"], [0.19, 0.025, 0.63]),
  {
    provider: "cerebras", model: "inkling-2-small", url: "https://api.cerebras.ai/v1/chat/completions",
    context: 262_144, output: 40_960, vision: true, efforts: ALL, rates: [0.19, 0.19, 1.5],
    wire: { reasoningField: "reasoning", refuses: firstOf(effortOf(ALL), body => missingReasoning(body, "reasoning"),
      body => body.max_tokens === undefined && body.max_completion_tokens <= 40_960 ? undefined : "max_completion_tokens is at most 40960") },
  },
  nvidia("qwen/qwen4-35b-a3b", 1_048_576, true, []),
  nvidia("thinkingmachines/inkling-2-small", 131_072, true, ALL),
  nvidia("thinkingmachines/inkling-2-mini", 65_536, false, ["minimal", "low", "medium", "high", "xhigh", "max"]),
  {
    provider: "meta", model: "muse-ember-1.1", url: "https://api.meta.ai/v1/chat/completions",
    context: 1_048_576, output: 524_288, vision: true, efforts: ["minimal", "low", "medium", "high", "xhigh", "max"], rates: [0.07, 0.002, 0.35],
    wire: { refuses: firstOf(autoOnly, effortOf(["minimal", "low", "medium", "high", "xhigh", "max"]),
      body => body.stop === undefined ? undefined : "stop is not supported") },
  },
];

/** The ones a new session of their provider starts with. */
const STARTS_WITH = ["MiniMax-M4", "mistral-large-4-0"];

describe.each(ROWS.map(row => [`${row.provider} ${row.model}`, row] as const))("%s", (_name, row) => {
  const { provider, model } = row;

  test("has its provider's limits, modalities and efforts, and is offered", () => {
    const entry = resolveRegisteredModelCatalogEntry({ provider, model })!;
    expect(entry).toMatchObject({
      model, contextWindow: row.context, supportsToolUse: true, visibility: "list",
      inputModalities: row.vision ? ["text", "image"] : ["text"], supportedReasoningLevels: row.efforts,
    });
    expect(entry.maxOutputTokensUpperLimit ?? entry.maxOutputTokens).toBe(row.output);
    expect(resolveReasoningEffort({ provider, model }).levels).toEqual(row.efforts);
    expect(BUILT_IN_PROVIDER_MODEL_CATALOG[provider as "zai"]).toContain(model);
    expect(BUILT_IN_PROVIDER_DEFAULT_MODELS[provider as "zai"] === model).toBe(STARTS_WITH.includes(model));
  });

  test("runs a whole session turn", async () => {
    const turn = await runModelTurn({
      provider, model, picture: row.vision, answer: chatTurn(model, row.wire),
      ...(row.factory === undefined ? {} : { factory: row.factory }),
    });
    expect(turn.errors).toEqual([]);
    expect(turn.requests.map(request => request.url)).toEqual(Array(3).fill(row.url));
    const first = turn.requests[0]!.body;
    expect(first.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("You are AgenC") });
    if (row.vision) expect(JSON.stringify(first.messages)).toContain(PNG);
    // Two calls in one reply with their arguments in mixed pieces, then one alone.
    expect(turn.calls.map(call => `${call.name} ${call.city}`)).toEqual(["city_time Oslo", "city_weather Bergen", "city_weather Bergen"]);
    // DeepSeek gets the session's own part of the prompt as a user message of its own.
    expect(turn.requests[2]!.body.messages.map((message: Json) => message.role).slice(-6))
      .toEqual(["user", "assistant", "tool", "tool", "assistant", "tool"]);
    expect(turn.thinking).toBe(row.wire.reasoningField === undefined ? "" : THOUGHTS.join(""));
    expect(turn.answer).toBe("Oslo 12:00, Bergen rain.");
    const [input, cached, output] = row.rates ?? [0, 0, 0];
    const call = (600 * input + 400 * cached + 100 * output) / 1e6;
    expect(turn.cost.hasUnknownCost).toBe(false);
    // Ollama rounds each request up to $0.00001.
    expect(turn.cost.totalCostUsd).toBeCloseTo(3 * (provider === "ollama-cloud" ? Math.ceil(call * 1e5 - 1e-9) / 1e5 : call), 10);
  });
});

/** The one request body of a call with a chosen effort and a forced tool. */
async function sent(provider: ProviderName, model: string, options: Json = {}): Promise<Json> {
  const bodies: Json[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Json);
    return Response.json({ id: "x", model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const tool: LLMTool = { type: "function", function: { name: "echo", description: "Echo", parameters: { type: "object" } } };
  const client = createProvider(provider, { apiKey: provider === "qwen-token-plan" ? "sk-sp-test" : "test-key", model, extra: { fetchImpl, maxRetries: 0 } });
  await client.chat([{ role: "user", content: "hi" }], { tools: [tool], ...options });
  return bodies.at(-1)!;
}

describe("thinking and tool rules of the new models", () => {
  test("GLM-5.4 keeps its thinking: never cleared and never switched off", async () => {
    for (const provider of ["zai", "zai-coding-plan"] as const) {
      const body = await sent(provider, "glm-5.4", { toolChoice: "required", reasoningEffort: "low" });
      expect(body).toMatchObject({ thinking: { type: "enabled", clear_thinking: false }, tool_choice: "auto", reasoning_effort: "low" });
      expect(body).not.toHaveProperty("parallel_tool_calls");
    }
    // GLM-5.3 keeps its rule.
    expect((await sent("zai", "glm-5.3")).thinking).toEqual({ type: "enabled", clear_thinking: true });
  });

  test.each(["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"])("%s is never asked to stop thinking", async model => {
    for (const effort of ["low", "medium", "high", "xhigh"]) {
      const body = await sent("minimax", model, { reasoningEffort: effort, toolChoice: "required" });
      expect(body).toMatchObject({ reasoning_effort: effort, tool_choice: "auto", reasoning_split: true });
      expect(body).not.toHaveProperty("thinking");
    }
    // max is what the model runs when no effort is sent.
    expect(await sent("minimax", model, { reasoningEffort: "max" })).not.toHaveProperty("reasoning_effort");
    // M3 keeps its switch, and no effort field.
    const m3 = await sent("minimax", "MiniMax-M3", { reasoningEffort: "low" });
    expect(m3.thinking).toEqual({ type: "disabled" });
    expect(m3).not.toHaveProperty("reasoning_effort");
  });

  test("QwenCloud's models think unless a tool is forced, and the thinking-only one stays on auto", async () => {
    for (const provider of ["qwen", "qwen-token-plan"] as const) {
      expect(await sent(provider, "glm-5.4", { toolChoice: "required" })).toMatchObject({ tool_choice: "auto" });
      for (const model of ["kimi-k3.1-pro", "deepseek-v4.1-flash-1214"]) {
        expect(await sent(provider, model, { toolChoice: "required" })).toMatchObject({ tool_choice: "required", enable_thinking: false });
        expect(await sent(provider, model, { reasoningEffort: "low" })).toMatchObject({ reasoning_effort: "low" });
      }
    }
  });
});

describe("announced ends", () => {
  const at = (day: string) => new Date(`${day}T00:00:00Z`);

  test("Codestral is offered until its last day and refused after it", async () => {
    const sentence = (model: string) => `Mistral retired '${model}' on 2026-12-31. Pick another model.`;
    expect(modelCapabilityTags("mistral", "codestral-latest", at("2026-12-30"))).toContain("retires 2026-12-31");
    for (const model of ["codestral-latest", "codestral-2508"]) {
      expect(retiredModelNotice("mistral", model, at("2026-12-30"))).toBeUndefined();
      expect(retiredModelNotice("mistral", model, at("2026-12-31"))).toBe(sentence(model));
    }
    expect(() => assertModelCatalogSelection({}, "mistral", "codestral-latest", {}, at("2026-12-31"))).toThrow(new Error(sentence("codestral-latest")));
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-31") });
    await expect(sent("mistral", "codestral-latest")).rejects.toThrow(sentence("codestral-latest"));
    await expect(sent("mistral", "codestral-2508")).rejects.toThrow(sentence("codestral-2508"));
  });

  test("Medium 3.5 ends on 2027-04-30 and names Large 4", () => {
    for (const model of ["mistral-medium-latest", "mistral-medium-2604", "mistral-medium-3-5"]) {
      expect(retiredModelNotice("mistral", model, at("2027-04-29"))).toBeUndefined();
      expect(retiredModelNotice("mistral", model, at("2027-04-30")))
        .toBe(`Mistral retired '${model}' on 2027-04-30. Pick 'mistral-large-4-0' instead.`);
    }
    // The version ids still resolve to their model's contract.
    expect(resolveRegisteredModelCatalogEntry({ provider: "mistral", model: "mistral-medium-3-5" })?.model).toBe("mistral-medium-latest");
  });
});
