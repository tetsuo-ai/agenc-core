import { afterEach, expect, test, vi } from "vitest";
import { LLMAuthenticationError, LLMProviderError, LLMRateLimitError, LLMServerError } from "../../src/llm/errors.js";
import { DeepSeekProvider } from "../../src/llm/providers/deepseek/index.js";
import type { LLMProvider } from "../../src/llm/types.js";
import { FallbackTriggeredError } from "../../src/recovery/api-errors.js";
import { bindingFromProvider } from "../../src/session/provider-service.js";
import { createTestConfigStore, drain, mkCtx, mkSession } from "../fixtures.js";
import { recordingAdmission } from "../helpers/stream-progress-fixture.js";
import { sseResponse } from "../llm/providers/openai-compatible-test-helpers.js";

const model = "deepseek-v4-pro";
const usage = { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 };
const overload = { type: "overloaded_error", message: "busy" };
const providerFallback = { provider: "deepseek", model, maxFailures: 1, targets: [{ provider: "grok", model: "grok-4" }] };
const messages = [{ role: "user" as const, content: "Finish." }];
const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
const success = { model, choices: [{ index: 0, delta: { content: "Recovered." }, finish_reason: "stop" }], usage };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// An error can be the last event without [DONE], or the complete JSON response.
// https://api-docs.deepseek.com/guides/web_tools/
test.each([true, false])("preserves pre-output fallback with singleWireAttempt=%s", async singleWireAttempt => {
  for (const counters of [undefined, {}, { ...usage, prompt_tokens: -1 }, { ...usage, total_tokens: 90 }, usage]) {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      sseResponse([event({ choices: [], error: overload, usage: counters })]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, providerFallback });
    const result = provider.chatStream(messages, () => {}, { singleWireAttempt });
    if (counters === usage) {
      const failed = await result;
      expect(failed.error).toBeInstanceOf(FallbackTriggeredError);
      expect(failed.usage.totalTokens).toBe(130);
    } else await expect(result).rejects.toBeInstanceOf(FallbackTriggeredError);
    expect(fetchImpl).toHaveBeenCalledOnce();
  }
});

test.each([true, false])("maps JSON errors without choices (usage=%s)", async billed => {
  for (const [status, kind] of [[429, LLMRateLimitError], [503, LLMServerError],
    [401, LLMAuthenticationError], [undefined, LLMProviderError]] as const) {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      error: { status, message: "test failure test-only", retry_after: 30 }, ...(billed ? { usage } : {}),
    }));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
    const result = await provider.chat(messages);
    expect(result.error).toBeInstanceOf(kind);
    expect(result.error?.message).toContain("test failure");
    expect(result.error?.message).not.toContain("test-only");
    if (status === 429) expect(result.error).toMatchObject({ retryAfterMs: 30_000 });
    if (status === 503 || status === 401) expect(result.error).toMatchObject({ statusCode: status });
    expect(result.usage.availability).toBe(billed ? "reported" : "unknown");
    expect(result.toolCalls).toEqual([]);
  }
});

async function failedTurn(error: object, counters: object | undefined, json = false) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const sends: number[] = [];
  const terminal = { error, usage: counters };
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    sends.push(Date.now());
    if (sends.length > 1) return sseResponse([event(success), "data: [DONE]\n\n"]);
    if (json) return Response.json(terminal);
    return sseResponse([
      ...(error === overload ? [] : [event({ choices: [{ index: 0, delta: { content: "fragment" }, finish_reason: null }] })]),
      event({ choices: [], ...terminal }),
    ]);
  });
  const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, providerFallback });
  // The turn samples via chatStream. Feed its first sample through the plain JSON adapter as well.
  if (json) vi.spyOn(provider, "chatStream").mockImplementationOnce((input, _chunk, options) => provider.chat(input, options));
  const { client, spies, order } = recordingAdmission();
  const { session, events, state } = mkSession({ provider, model, modelInfo: { contextWindow: 1_048_576, maxOutputTokens: 64_000 },
    services: { executionAdmission: client, admissionRequired: true, configStore: createTestConfigStore({ base: {
      provider_outage_wait_ms: 0, providers: { deepseek: { app_tools: false } },
    } }) } });
  await session.services.configStore.reload();
  const switchModel = vi.spyOn(session, "consumePendingProviderSwitch").mockImplementation(async () => {
    expect(session.pendingProviderSwitch).toMatchObject({ model: "grok-4" });
    session.setPendingProviderSwitch(null);
    const current = session.services.providerService.current();
    const fallback: LLMProvider = {
      name: "grok",
      chat: async () => { throw new Error("expected streaming fallback"); },
      healthCheck: async () => true,
      chatStream: async () => {
        sends.push(Date.now());
        return { model: "grok-4", content: "Recovered.", finishReason: "stop", toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130, availability: "reported", provenance: "provider" } };
      },
    };
    session.services.providerService.commit({ expectedRevision: current.revision, binding: bindingFromProvider({
      provider: fallback, providerName: "grok", model: "grok-4", revision: current.revision + 1,
    }) });
    return { applied: true, provider: "grok", model: "grok-4" };
  });
  const ctx = mkCtx({ modelProviderId: "deepseek", modelInfo: session.modelInfo });
  const pending = drain(session.runTurn("Finish.", { ctx }));
  await vi.waitFor(() => expect(sends.length).toBeGreaterThan(0), { timeout: 10_000 });
  await vi.advanceTimersByTimeAsync(60_000);
  await pending;
  const counts = events.flatMap(e => e.msg.type === "token_count" ? [e.msg.payload.totalTokens] : []);
  const end = events.filter(e => ["turn_failed", "turn_complete"].includes(e.msg.type)).map(e => e.msg.type);
  const steps = spies.acquire.mock.calls.map(([input]) => input.stepId);
  expect(new Set(steps).size).toBe(sends.length);
  expect(steps).toHaveLength(sends.length);
  if (steps.length === 2) {
    expect(order).toContain("complete:" + steps[0]);
    expect(order.indexOf("complete:" + steps[0])).toBeLessThan(order.indexOf("acquire:" + steps[1]));
  }
  expect(JSON.stringify(state.history)).not.toContain("fragment");
  expect(events.some(e => e.msg.type === "tool_call_started")).toBe(false);
  return { sends, end, counts, switchModel, spies, bodies: fetchImpl.mock.calls.map(([, init]) => init?.body) };
}

test.each([usage, {}, undefined])("the turn switches on overload with counters %j", async counters => {
  const { sends, switchModel, end, spies, counts } = await failedTurn(overload, counters);
  expect(switchModel).toHaveBeenCalledOnce();
  expect(sends).toHaveLength(2);
  expect(end).toEqual(["turn_complete"]);
  expect(counts).toEqual(counters === usage ? [130, 130] : [130]);
  expect(spies.reconcile).toHaveBeenCalledTimes(counts.length);
  expect(spies.holdUnknown).toHaveBeenCalledTimes(2 - counts.length);
});

for (const json of [false, true]) {
  test.each([429, 503, 401, undefined])(`${json ? "JSON" : "stream"} %s keeps pacing and settles each admission once`, async status => {
    const { sends, counts, end, bodies, spies } = await failedTurn({
      status, type: "server_error", message: "test failure", ...(status === 429 ? { retry_after: 30 } : {}),
    }, usage, json);
    const retries = status === 429 || status === 503;
    expect(sends).toHaveLength(retries ? 2 : 1);
    expect(end).toEqual([retries ? "turn_complete" : "turn_failed"]);
    if (retries) {
      expect(sends[1]! - sends[0]!).toBeGreaterThanOrEqual(status === 429 ? 30_000 : 500);
      if (!json) expect(bodies[1]).toEqual(bodies[0]);
    }
    expect(counts).toEqual(sends.map(() => 130));
    expect(spies.reconcile).toHaveBeenCalledTimes(sends.length);
    expect(spies.holdUnknown).not.toHaveBeenCalled();
    for (const [index, [input]] of spies.acquire.mock.calls.entries()) {
      expect(spies.reconcile).toHaveBeenNthCalledWith(index + 1, input.stepId, expect.objectContaining({
        inputTokens: 100, outputTokens: 30, costUsd: expect.closeTo(0.0002508, 12),
      }));
    }
  });
}
