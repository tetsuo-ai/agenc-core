import { afterEach, expect, test, vi } from "vitest";
import { runAdmittedModelCall } from "../../src/budget/admitted-model-call.js";
import { defaultConfig } from "../../src/config/schema.js";
import { ModelRegistry, modelRegistryEntryToModelInfo } from "../../src/llm/model-registry.js";
import { DeepSeekProvider } from "../../src/llm/providers/deepseek/index.js";
import { tokenAccountingService } from "../../src/llm/token-accounting.js";
import { buildProviderOptions } from "../../src/phases/stream-model.js";
import { buildPrompt } from "../../src/session/run-turn-sampling-request.js";
import { mkCtx, mkSession } from "../fixtures.js";
import { createSuccessfulChatResponse } from "../llm/providers/openai-compatible-test-helpers.js";
import { createAllowAdmissionHarness } from "./admission-test-harness.js";

// A mock response must not calibrate the estimate for the next boundary case.
afterEach(() => tokenAccountingService.clear());

async function admitted(model: string, text: string, response: Response, withSummary = true) {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
  const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
  const registry = new ModelRegistry({ config: defaultConfig() });
  const modelInfo = modelRegistryEntryToModelInfo(registry.resolveSync({ provider: "deepseek", model }));
  const ctx = mkCtx({ modelProviderId: "deepseek", modelInfo, reasoningEffort: "high" });
  const lease = createAllowAdmissionHarness();
  const { session } = mkSession({ provider, model, modelInfo, services: { executionAdmission: lease.admission } });
  Object.assign(session, { conversationId: model + text.length });
  const request = buildPrompt([{ role: "user", content: text }], [], ctx, "");
  const options = buildProviderOptions(request, ctx, new AbortController().signal, session);
  const result = await runAdmittedModelCall({
    session, provider, providerName: "deepseek", model,
    options: withSummary ? options : { ...options, reasoningSummary: undefined },
    messages: request.input, stepId: "model:1",
    invoke: admittedOptions => provider.chat(request.input, admittedOptions),
  });
  return { body: String(fetchImpl.mock.calls[0]![1]?.body), lease, result };
}

// The rolling upgrade keeps the request contract. https://api-docs.deepseek.com/quick_start/pricing/
// f011653f and 0e2fbf2d: a one-byte accounting change here shifts the fitted output by one.
for (const withSummary of [false, true]) {
  test.each([
    ["deepseek-flash", 935590, 59533],
    ["deepseek-v4-pro", 935591, 59532],
    ["deepseek-v4-flash", 935593, 59530],
    ["deepseek-v4-flash-vision-exp", 935605, 59518],
  ] as const)(`preserves the admitted %s request at the rounding boundary (summary=${withSummary})`, async (model, input, output) => {
    const text = "x".repeat(1_700_000);
    const { body, lease } = await admitted(model, text, createSuccessfulChatResponse("ok")(model), withSummary);
    expect(lease.acquire.mock.calls[0]![0].maxInputTokens).toBe(input + Number(withSummary));
    const expected = `{"model":"${model}","stream":false,"messages":[{"role":"user","content":"${text}"}],"max_tokens":${output - Number(withSummary)},"thinking":{"type":"enabled"},"reasoning_effort":"high"}`;
    expect(body).toHaveLength(expected.length);
    expect(body === expected, "serialized request changed").toBe(true);
  });
}

// https://api-docs.deepseek.com/api/create-chat-completion/ defines hits + misses = prompt.
test.each([
  [101, 80, 20, 20],
  [90, 80, 20, 20],
  [90, 80, 5, undefined],
  [0, 100, 5, 0],
  [-1, 80, 0.5, undefined],
  [20, -1, 20, undefined],
  [20, 80.5, 20, undefined],
] as const)("reconciles hit %s, miss %s and nested %s conservatively", async (hits, misses, nested, expected) => {
  const model = "deepseek-flash";
  const { lease, result } = await admitted(model, "check", Response.json({
    model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130,
      prompt_cache_hit_tokens: hits, prompt_cache_miss_tokens: misses, prompt_tokens_details: { cached_tokens: nested } },
  }));
  expect(result.usage.cachedInputTokens).toBe(expected);
  expect(lease.reconcile).toHaveBeenCalledExactlyOnceWith("reservation-1", expect.objectContaining({
    inputTokens: 100, outputTokens: 30, costUsd: expect.closeTo(expected === 20 ? 0.00006012 : 0.000066, 12),
  }));
});
