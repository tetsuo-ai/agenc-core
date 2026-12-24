/**
 * Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 (platform.claude.com, read
 * 2026-12-23: the model overviews, the Opus 5.6 migration guide, effort,
 * thinking configuration and pricing). Not probed live: `ClaudeMessagesApi`
 * answers and refuses as those pages say the API does.
 */
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../src/config/schema.js";
import { assertModelCatalogSelection } from "../../src/llm/model-catalog-selection.js";
import { StaticModelsManager } from "../../src/llm/models-manager.js";
import { AnthropicProvider } from "../../src/llm/providers/anthropic/adapter.js";
import { anthropicSupportsFastMode } from "../../src/llm/providers/anthropic/fast-mode.js";
import { listRegisteredModelCatalogEntries, resolveRegisteredModelCatalogEntry } from "../../src/llm/registry/model-catalog.js";
import { BUILT_IN_PROVIDER_DEFAULT_MODELS, BUILT_IN_PROVIDER_MODEL_CATALOG } from "../../src/llm/registry/provider-info.js";
import { getTokenizerConfigForProvider } from "../../src/llm/token-estimation.js";
import type { LLMChatOptions, LLMMessage, LLMTool } from "../../src/llm/types.js";
import { computeUsdCostWithResolution, DEFAULT_MODEL_COSTS } from "../../src/session/cost.js";
import { getModelCosts } from "../../src/utils/modelCost.js";
import { isAlwaysOnThinkingAnthropicModel } from "../../src/utils/model/alwaysOnThinking.js";
import { ALL_MODEL_CONFIGS } from "../../src/utils/model/configs.js";
import { firstPartyNameToCanonical } from "../../src/utils/model/model.js";
import { ClaudeMessagesApi } from "../helpers/claude-messages-api.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const MODELS = [
  { model: "claude-opus-5-6", name: "Claude Opus 5.6", effort: "medium", key: "opus56", usd: [4, 20, 0.2, 5] },
  { model: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", effort: "medium", key: "sonnet56", usd: [2, 10, 0.1, 2.5] },
  { model: "claude-fable-5-2", name: "Claude Fable 5.2", effort: "high", key: "fable52", usd: [8, 40, 0.2, 10] },
] as const;
const messages: LLMMessage[] = [{ role: "user", content: "Call echo with ok." }];
const tools: LLMTool[] = [{ type: "function", function: { name: "echo", description: "Echo", parameters: { type: "object", properties: {} } } }];
const ask = (api: ClaudeMessagesApi, model: string) => new AnthropicProvider({ model, apiKey: "test", tools, fetchImpl: api.fetch, maxTokens: 64_000 });

describe.each(MODELS)("$name", ({ model, name, effort, key, usd }) => {
  it("is offered with its limits, its efforts and its default effort", async () => {
    expect(resolveRegisteredModelCatalogEntry({ provider: "anthropic", model })).toMatchObject({
      displayName: name, contextWindow: 1_000_000, maxOutputTokens: 64_000, maxOutputTokensUpperLimit: 128_000,
      inputModalities: ["text", "image"], supportedReasoningLevels: EFFORTS, defaultReasoningLevel: effort, visibility: "list",
    });
    expect(BUILT_IN_PROVIDER_MODEL_CATALOG.anthropic.slice(0, 4)).toContain(model);
    expect(() => assertModelCatalogSelection(defaultConfig(), "anthropic", model, {})).not.toThrow();
    const manager = new StaticModelsManager({ config: defaultConfig(), fallbackProvider: "anthropic" });
    expect(await manager.getModelInfo(model)).toMatchObject({
      contextWindow: 1_000_000, supportedReasoningLevels: EFFORTS, usedFallbackModelMetadata: false,
    });
    expect(getTokenizerConfigForProvider({ model }).modelFamily).toBe("anthropic-new");
  });

  it("is read from every spelling as itself, and no neighbour is read as it", () => {
    expect(ALL_MODEL_CONFIGS[key]).toMatchObject({ firstParty: model, vertex: model, foundry: model, bedrock: `global.anthropic.${model}` });
    const dotted = `anthropic/${model.replace(/-(\d)$/, ".$1")}`;
    for (const id of [model, dotted, `${model}[1m]`, `global.anthropic.${model}`]) {
      expect(firstPartyNameToCanonical(id), id).toBe(model);
      expect(isAlwaysOnThinkingAnthropicModel(id), id).toBe(true);
    }
    expect(resolveRegisteredModelCatalogEntry({ provider: "anthropic", model: `${model}0` })).toBeUndefined();
    expect(resolveRegisteredModelCatalogEntry({ provider: "amazon-bedrock", model: `global.anthropic.${model}` }))
      .toMatchObject({ supportedReasoningLevels: EFFORTS, supportsStructuredOutput: false });
  });

  it("costs the same in both tables, cache reads and writes included", () => {
    const [input, output, read, written] = usd;
    const cost = computeUsdCostWithResolution({
      provider: "anthropic", model, inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000, reasoningOutputTokens: 0, webSearchRequests: 0, totalTokens: 4_000_000, turns: 1,
    }, DEFAULT_MODEL_COSTS);
    expect(cost.known).toBe(true);
    expect(cost.costUsd).toBeCloseTo(input + output + read + written, 8);
    expect(getModelCosts(model, { input_tokens: 0, output_tokens: 0 } as Parameters<typeof getModelCosts>[1])).toMatchObject({
      inputTokens: input, outputTokens: output, promptCacheReadTokens: read, promptCacheWriteTokens: written,
    });
  });

  it.each<LLMChatOptions>([
    {},
    ...EFFORTS.map(reasoningEffort => ({ reasoningEffort })),
    { reasoningEffort: "none" },
    { temperature: 0.2 },
    { toolChoice: "required" },
    { toolChoice: { type: "function", name: "echo" }, reasoningEffort: "max" },
    { serviceTier: "priority" },
    { tools: [], structuredOutput: { schema: { type: "json_schema", name: "answer", schema: { type: "object" } } } },
  ])("is asked for nothing it refuses with %o", async options => {
    for (const stream of [false, true]) {
      const api = new ClaudeMessagesApi([[{ thinking: "The user wants an echo." }, { text: "ok" }]]);
      const provider = ask(api, model);
      const answer = stream ? await provider.chatStream(messages, () => {}, options) : await provider.chat(messages, options);
      expect(api.refused).toEqual([]);
      expect(answer.content).toBe("ok");
      const { body } = api.requests[0]!;
      expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(body.output_config).toEqual(options.reasoningEffort === undefined || options.reasoningEffort === "none"
        ? undefined : { effort: options.reasoningEffort });
      // What it says between two tool calls is in here, so it has to be readable.
      expect(answer.thinking).toEqual([expect.objectContaining({ text: "The user wants an echo." })]);
    }
    expect(anthropicSupportsFastMode(model)).toBe(false);
  });

  it("is asked to go on instead of being sent an answer it should complete", async () => {
    const api = new ClaudeMessagesApi();
    await ask(api, model).chat([...messages, { role: "assistant", content: "The summary so far:" }]);
    expect(api.refused).toEqual([]);
    expect(api.requests[0]!.body.messages.at(-1)).toMatchObject({ role: "user" });
  });
});

it("asks no Claude model since 4.6 to complete an answer", async () => {
  for (const model of ["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    const api = new ClaudeMessagesApi();
    await ask(api, model).chat([...messages, { role: "assistant", content: "The summary so far:" }]);
    expect(api.refused, model).toEqual([]);
  }
});

it("starts with Opus 5.5 where nobody chose, which needs no data retention, in the list too", () => {
  expect(BUILT_IN_PROVIDER_DEFAULT_MODELS.anthropic).toBe("claude-opus-5-5");
  expect(BUILT_IN_PROVIDER_MODEL_CATALOG.anthropic[0]).toBe("claude-opus-5-5");
  const listed = listRegisteredModelCatalogEntries("anthropic").filter(entry => entry.visibility === "list");
  expect([...listed].sort((a, b) => a.priority - b.priority).map(entry => entry.model)).toEqual(BUILT_IN_PROVIDER_MODEL_CATALOG.anthropic);
});
