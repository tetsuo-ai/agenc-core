import { describe, expect, test, vi } from "vitest";
import { resolveRegisteredModelCatalogEntry } from "../../../../src/llm/registry/model-catalog.js";
import type { LLMMessage } from "../../types.js";
import { createSuccessfulChatResponse, ECHO_TOOL, sseResponse } from "../openai-compatible-test-helpers.js";
import { DeepSeekProvider } from "./index.js";

// Capture the serialized request at fetch, before any JSON parsing or sorting.
// These fixtures come from f011653f and 0e2fbf2d, including legacy session IDs.
describe.each(["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"])(
  "%s Chat Completions wire",
  model => {
    test.each(["low", "high", "max"] as const)("keeps %s requests byte-for-byte", async reasoningEffort => {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(createSuccessfulChatResponse("plain")(model))
        .mockResolvedValueOnce(sseResponse([
          ': keep-alive\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2,"total_tokens":14}}\n\n',
          'data: [DONE]\n\n',
        ]));
      const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
      const messages: LLMMessage[] = [{ role: "user", content: "Check both" }];
      const options = { reasoningEffort, maxOutputTokens: 64_000 };
      await provider.chat(messages, options);
      await provider.chatStream([...messages, {
        role: "assistant", content: "", providerReasoningContent: "check",
        providerReasoningProvenance: { provider: "deepseek", model },
        toolCalls: [
          { id: "a", name: "system.echo", arguments: '{"text":"one"}' },
          { id: "b", name: "system.echo", arguments: '{"text":"two"}' },
        ],
      }, { role: "tool", toolCallId: "a", content: "one" },
      { role: "tool", toolCallId: "b", content: "two" }], () => {}, {
        ...options, tools: [ECHO_TOOL], toolChoice: "required", parallelToolCalls: true,
      });
      const bodies = fetchImpl.mock.calls.map(([, init]) => init?.body);
      const plain = `{"model":"${model}","stream":false,"messages":[{"role":"user","content":"Check both"}],"max_tokens":64000,"thinking":{"type":"enabled"},"reasoning_effort":"${reasoningEffort}"}`;
      const stream = String.raw`{"model":"${model}","stream":true,"messages":[{"role":"user","content":"Check both"},{"role":"assistant","content":"","reasoning_content":"check","tool_calls":[{"id":"a","type":"function","function":{"name":"tool2__system_x2eecho","arguments":"{\"text\":\"one\"}"}},{"id":"b","type":"function","function":{"name":"tool2__system_x2eecho","arguments":"{\"text\":\"two\"}"}}]},{"role":"tool","content":"one","tool_call_id":"a"},{"role":"tool","content":"two","tool_call_id":"b"}],"max_tokens":64000,"tools":[{"type":"function","function":{"name":"tool2__system_x2eecho","description":"Echo text.","parameters":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}}],"thinking":{"type":"enabled"},"reasoning_effort":"${reasoningEffort}","stream_options":{"include_usage":true}}`;
      expect(bodies).toEqual([plain, stream]);
    });
  },
);

describe("DeepSeek 1214", () => {
  const model = "deepseek-flash";
  const messages = [{ role: "user" as const, content: "Check both" }];
  const usage = {
    prompt_tokens: 100, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20,
    completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 12 }, total_tokens: 130,
  };
  const expectedUsage = {
    promptTokens: 100, cachedInputTokens: 80, completionTokens: 30, reasoningOutputTokens: 12, totalTokens: 130,
  };
  const frame = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason }], usage: finish_reason ? usage : null })}\n\n`;
  const start = (index: number) => ({
    index, id: `task_${index}`, type: "function", function: { name: "system.echo", arguments: '{"text":' },
  });

  test("lists one native Flash and keeps the two saved IDs hidden", () => {
    for (const id of [model, "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
      expect(resolveRegisteredModelCatalogEntry({ provider: "deepseek", model: id })).toMatchObject({
        displayName: "DeepSeek V4.1 Flash-1214", visibility: id === model ? "list" : "none",
        contextWindow: 1_048_576, maxOutputTokens: 64_000, maxOutputTokensUpperLimit: 393_216,
        supportedReasoningLevels: ["low", "high", "max"], defaultReasoningLevel: "high",
        supportsParallelToolCalls: true, inputModalities: ["text", "image"],
      });
    }
  });

  test("assembles interleaved calls and reads cache hits on the terminal choice", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      frame({ reasoning_content: "check" }),
      frame({ tool_calls: [start(0), start(1)] }),
      frame({ tool_calls: [{ index: 1, function: { arguments: '"two"}' } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: '"one"}' } }] }),
      frame({}, "tool_calls"), "data: [DONE]\n\n",
    ]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, tools: [ECHO_TOOL] });
    const result = await provider.chatStream(messages, () => {});
    expect(result.usage).toMatchObject(expectedUsage);
    expect(result.toolCalls).toEqual([
      { id: "task_0", name: "system.echo", arguments: '{"text":"one"}' },
      { id: "task_1", name: "system.echo", arguments: '{"text":"two"}' },
    ]);
  });

  test("does not promote reasoning into an answer when a JSON generation is interrupted", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model, choices: [{ message: { role: "assistant", content: null, reasoning_content: "unfinished" },
        finish_reason: "aborted" }], usage,
    }), { headers: { "content-type": "application/json" } }));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
    expect(await provider.chat(messages)).toMatchObject({ content: "", finishReason: "error", usage: expectedUsage });
  });

  test.each([true, false])("keeps terminal usage on a later error (repeated counters %s)", async repeat => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      frame({ tool_calls: [start(0)] }), frame({}, "tool_calls"),
      `data: ${JSON.stringify({ model, error: { message: "generation failed" }, ...(repeat ? { usage } : {}) })}\n\n`,
      "data: [DONE]\n\n",
    ]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, tools: [ECHO_TOOL] });
    const onChunk = vi.fn();
    const result = await provider.chatStream(messages, onChunk);
    expect(result).toMatchObject({ finishReason: "error", usage: expectedUsage, toolCalls: [] });
    expect(result.error).toBeInstanceOf(Error);
    expect(onChunk).not.toHaveBeenCalledWith(expect.objectContaining({ toolCalls: expect.anything() }));
  });

  test.each([0, -1, 101, 2.5, "invalid", undefined])("validates the native cache counter %s before using the nested count", async hits => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { ...usage, prompt_cache_hit_tokens: hits, prompt_cache_miss_tokens: hits === 0 ? 100 : 20,
        prompt_tokens_details: { cached_tokens: 80 } },
    }), { headers: { "content-type": "application/json" } }));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
    expect((await provider.chat(messages)).usage.cachedInputTokens).toBe(hits === 0 ? 0 : 80);
  });

  test("does not settle interim counters when an error arrives without terminal usage", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      `data: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: null }], usage })}\n\n`,
      `data: ${JSON.stringify({ model, error: { message: "generation failed" } })}\n\n`,
    ]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
    await expect(provider.chatStream(messages, () => {})).rejects.toThrow("generation failed");
  });

  test("leaves cache hits unknown when both counters exceed the input", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { ...usage, prompt_cache_hit_tokens: 110, prompt_tokens_details: { cached_tokens: 120 } },
    }), { headers: { "content-type": "application/json" } }));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
    expect((await provider.chat(messages)).usage.cachedInputTokens).toBeUndefined();
  });

  test("retains terminal error usage without enabling web tools", async () => {
    const error = { type: "server_error", message: "Server overloaded" };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(sseResponse([
      frame({ tool_calls: [start(0)] }),
      `data: ${JSON.stringify({ model, error, usage })}\n\n`, "data: [DONE]\n\n",
    ]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, tools: [ECHO_TOOL] });
    const result = await provider.chatStream(messages, () => {});
    expect(result).toMatchObject({ finishReason: "error", usage: expectedUsage, toolCalls: [] });
    expect(result.error).toBeInstanceOf(Error);
  });

  test.each(["aborted", "insufficient_system_resource"])("preserves usage and drops partial calls on %s", async reason => {
    const partial = { content: "partial", tool_calls: [start(0)] };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model, choices: [{ message: { role: "assistant", ...partial }, finish_reason: reason }], usage,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(sseResponse([frame(partial), frame({}, reason), "data: [DONE]\n\n"]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, tools: [ECHO_TOOL] });
    const onChunk = vi.fn();
    for (const result of [await provider.chat(messages), await provider.chatStream(messages, onChunk)]) {
      expect(result).toMatchObject({ finishReason: "error", usage: expectedUsage, toolCalls: [] });
      expect(result.error?.message).toContain(reason);
    }
    expect(onChunk).not.toHaveBeenCalledWith(expect.objectContaining({ toolCalls: expect.anything() }));
  });

  test.each(["error", "network_error", "pause_turn"])("rejects a partial call with undocumented finish %s", async reason => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      frame({ tool_calls: [start(0)] }), frame({}, reason), "data: [DONE]\n\n",
    ]));
    const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl, tools: [ECHO_TOOL] });
    await expect(provider.chatStream(messages, () => {})).rejects.toThrow("without finish_reason=tool_calls");
  });
});
