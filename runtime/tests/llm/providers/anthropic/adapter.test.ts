import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test, vi } from "vitest";
import { ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME } from "../../structured-output.js";
import { createTokenAccountingRequest } from "../../token-accounting.js";
import { loadProjectInstructions } from "../../../prompts/project-instructions.js";
import { assembleSystemPrompt } from "../../../prompts/system-prompt.js";
import { AnthropicProvider } from "./adapter.js";
import { mkCtx, mkProvider, mkSession } from "../../../fixtures.js";
import { stepLimitWrapup } from "../../../../src/session/step-limit-wrapup.js";

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function useDeterministicFallbackTimers(): () => void {
  vi.useFakeTimers();
  const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
  return () => {
    randomSpy.mockRestore();
    vi.useRealTimers();
  };
}

describe("AnthropicProvider", () => {
  test.each([
    { model: "claude-sonnet-4.5", reasoningEffort: undefined },
    { model: "claude-sonnet-4.5", reasoningEffort: "high" as const },
    { model: "claude-opus-5-5", reasoningEffort: undefined },
  ])("preserves tool history and disables tools in step-limit synthesis: %j", async ({ model, reasoningEffort }) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: {
        id: "msg_wrapup", type: "message", role: "assistant", model, content: [],
        usage: { input_tokens: 3, output_tokens: 0 },
      } })}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Found a defect."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]));
    const provider = new AnthropicProvider({ apiKey: "anthropic-test", model, fetchImpl });
    const { session } = mkSession({ provider: {
      ...mkProvider(), name: provider.name, chatStream: provider.chatStream.bind(provider),
    } });
    const result = await stepLimitWrapup({
      session, ctx: mkCtx({ reasoningEffort }), signal: new AbortController().signal,
      fallback: "fallback trail",
      request: {
        input: [
          { role: "user", content: "Review the file." },
          { role: "assistant", content: "", toolCalls: [{ id: "read-1", name: "Read", arguments: "{}" }] },
          { role: "tool", toolCallId: "read-1", toolName: "Read", content: "Missing validation." },
          { role: "user", content: "Write the final answer now." },
        ],
        tools: [{ type: "function", function: { name: "Read", description: "Read a file", parameters: { type: "object" } } }],
        baseInstructions: "", parallelToolCalls: true,
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(body.tools).toEqual([expect.objectContaining({ name: "Read", input_schema: { type: "object" } })]);
    expect(body.tool_choice).toEqual({ type: "none" });
    expect(body.messages[1].content).toContainEqual({ type: "tool_use", id: "read-1", name: "Read", input: {} });
    expect(body.messages[2].content).toContainEqual(expect.objectContaining({ type: "tool_result", tool_use_id: "read-1", content: "Missing validation." }));
    expect(result.text).toBe("Partial result: stopped at the step limit.\n\nFound a defect.");
  });

  test("fast mode rides the priority tier: beta header, speed field, and a warning when served standard", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fast","type":"message","role":"assistant","model":"claude-opus-5","content":[],"usage":{"input_tokens":3,"output_tokens":0,"speed":"standard"}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1,"speed":"standard"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const warnings: Array<{ cause: string; message: string }> = [];
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-opus-5",
      betaHeaders: ["interleaved-thinking-2025-05-14"],
      fetchImpl,
      emitWarning: (warning) => warnings.push(warning),
    });

    const response = await provider.chatStream(
      [{ role: "user", content: "hello" }],
      () => {},
      { serviceTier: "priority", maxOutputTokens: 64 },
    );

    expect(response.content).toBe("ok");
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    const headers = init?.headers as Headers;
    // The fast-mode beta joins the betas the client always sends.
    expect(headers.get("anthropic-beta")).toBe(
      "interleaved-thinking-2025-05-14,fast-mode-2026-02-01",
    );
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.speed).toBe("fast");
    // The API served standard speed (no preview access, rate limit, capacity):
    // the operator is told, because the turn ran at standard speed and price.
    expect(warnings).toEqual([
      expect.objectContaining({
        cause: "fast_mode_not_applied",
        message: expect.stringContaining("served at standard speed"),
      }),
    ]);
    // Cost accounting sees the served speed, so the turn bills standard.
    expect(response.usage.speed).toBe("standard");
  });

  test("reports a fast-served Opus 5.5 turn on the response usage", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fast55","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"usage":{"input_tokens":3,"output_tokens":0,"speed":"fast"}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1,"speed":"fast"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const warnings: Array<{ cause: string; message: string }> = [];
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-opus-5-5",
      fetchImpl,
      emitWarning: (warning) => warnings.push(warning),
    });

    const response = await provider.chatStream(
      [{ role: "user", content: "hello" }],
      () => {},
      { serviceTier: "priority", maxOutputTokens: 64 },
    );

    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toMatchObject({ speed: "fast" });
    expect(response.usage.speed).toBe("fast");
    expect(warnings).toEqual([]);
  });

  test("keeps fast mode off the wire for models and tiers that do not take it", async () => {
    const frames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_std","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":0}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => sseResponse(frames));
    const warnings: Array<{ cause: string; message: string }> = [];
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-5",
      fetchImpl,
      emitWarning: (warning) => warnings.push(warning),
    });
    // Priority tier on a model without fast mode: no field, no beta, no warning.
    await provider.chatStream([{ role: "user", content: "hi" }], () => {}, {
      serviceTier: "priority",
      maxOutputTokens: 64,
    });
    // Fast-mode model without the tier: nothing either.
    await provider.chatStream([{ role: "user", content: "hi" }], () => {}, {
      model: "claude-opus-5",
      maxOutputTokens: 64,
    });
    for (const [, init] of fetchImpl.mock.calls) {
      const headers = init?.headers as Headers;
      expect(headers.get("anthropic-beta")).toBeNull();
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("speed");
    }
    expect(warnings).toEqual([]);
  });

  test("the token counter never forwards the fast-mode field", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ input_tokens: 5 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-opus-5",
      fetchImpl,
    });
    const request = createTokenAccountingRequest({
      provider: provider.name,
      model: "claude-opus-5",
      messages: [{ role: "user", content: "hello" }],
      options: { serviceTier: "priority", maxOutputTokens: 64 },
    });
    await provider.tokenCountCapability?.countTokens(request, new AbortController().signal);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("speed");
  });

  test("counts the complete Messages request through the native endpoint", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ input_tokens: 37 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-4.5",
      fetchImpl,
    });
    const controller = new AbortController();
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "lookup",
          description: "Look up a value",
          parameters: { type: "object", properties: {} },
        },
      },
    ];
    const request = createTokenAccountingRequest({
      provider: provider.name,
      model: "claude-request-model",
      messages: [{ role: "user", content: "hello" }],
      options: {
        systemPrompt: "system instruction",
        tools,
        toolChoice: { type: "function", name: "lookup" },
        maxOutputTokens: 123,
      },
      reservedOutputTokens: 123,
    });

    await expect(
      provider.tokenCountCapability.countTokens(request, controller.signal),
    ).resolves.toMatchObject({
      inputTokens: 37,
      complete: true,
      confidence: "high",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/\/messages\/count_tokens$/u);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "claude-request-model",
      system: [expect.objectContaining({ text: "system instruction" })],
      tools: [expect.objectContaining({ name: "lookup" })],
      tool_choice: { type: "tool", name: "lookup" },
      messages: [
        {
          role: "user",
          content: [expect.objectContaining({ type: "text", text: "hello" })],
        },
      ],
    });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty("max_tokens");
  });

  test("uses the prepared bearer token without an x-api-key fallback", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ input_tokens: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      authToken: "prepared-anthropic-token",
      model: "claude-sonnet-4.5",
      fetchImpl,
    });
    const request = createTokenAccountingRequest({
      provider: provider.name,
      model: "claude-sonnet-4.5",
      messages: [{ role: "user", content: "hello" }],
      options: {},
      reservedOutputTokens: 1,
    });

    await provider.tokenCountCapability.countTokens(
      request,
      new AbortController().signal,
    );

    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe(
      "Bearer prepared-anthropic-token",
    );
    expect(headers.has("x-api-key")).toBe(false);
  });

  test("advertises an authoritative bounded budget contract", async () => {
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-4.5",
      maxTokens: 8_192,
    });

    await expect(provider.getExecutionProfile()).resolves.toMatchObject({
      usageReporting: "authoritative",
      supportsMaxOutputTokens: true,
      maxOutputTokens: 8_192,
    });
  });

  test("single-wire chat performs exactly one transport attempt", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "temporarily down" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-4.5",
      fetchImpl,
    });

    await expect(
      provider.chat(
        [{ role: "user", content: "hello" }],
        { singleWireAttempt: true },
      ),
    ).rejects.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("single-wire stream does not run the configured-fallback retry loop", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
      ]),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-4.5",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-sonnet-4.5",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
      },
    });

    await expect(
      provider.chatStream(
        [{ role: "user", content: "hello" }],
        () => {},
        { singleWireAttempt: true },
      ),
    ).rejects.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("does not retry or fall back when the stream reports exhausted credits", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API"}}\n\n',
      ]),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test", model: "claude-sonnet-4.5", fetchImpl,
      providerFallback: { provider: "anthropic", model: "claude-sonnet-4.5",
        targets: [{ provider: "grok", model: "grok-4-fast" }] },
    });
    await expect(provider.chatStream([{ role: "user", content: "hello" }], () => {}))
      .rejects.toMatchObject({ name: "LLMFundsError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("propagates fallback trigger from chat requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 529,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
        maxFailures: 1,
      },
    });

    await expect(
      provider.chat([{ role: "user", content: "hello" }]),
    ).rejects.toMatchObject({
      name: "FallbackTriggeredError",
      fromProvider: "anthropic",
      toProvider: "grok",
      fromModel: "claude-3-7-sonnet",
      toModel: "grok-4-fast",
    });
  });

  test("binds fallback trigger to request-scoped chat model overrides", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 529,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
        maxFailures: 1,
      },
    });

    await expect(
      provider.chat(
        [{ role: "user", content: "hello" }],
        { model: "claude-reviewer" },
      ),
    ).rejects.toMatchObject({
      name: "FallbackTriggeredError",
      fromProvider: "anthropic",
      toProvider: "grok",
      fromModel: "claude-reviewer",
      toModel: "grok-4-fast",
    });
  });

  test("propagates fallback trigger from stream requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 529,
        headers: { "content-type": "application/json" },
      }),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
        maxFailures: 1,
      },
    });

    await expect(
      provider.chatStream(
        [{ role: "user", content: "hello" }],
        () => {},
      ),
    ).rejects.toMatchObject({
      name: "FallbackTriggeredError",
      fromProvider: "anthropic",
      toProvider: "grok",
      fromModel: "claude-3-7-sonnet",
      toModel: "grok-4-fast",
    });
  });

  test("triggers fallback from repeated stream overload events", async () => {
    const restoreTimers = useDeterministicFallbackTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        sseResponse([
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
        ]),
      )
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
      },
    });

    try {
      const pending = provider.chatStream(
        [{ role: "user", content: "hello" }],
        () => {},
      );
      const assertion = expect(pending).rejects.toMatchObject({
        name: "FallbackTriggeredError",
        fromProvider: "anthropic",
        toProvider: "grok",
      });

      await vi.advanceTimersByTimeAsync(499);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      restoreTimers();
    }
  });

  test("triggers fallback from default-threshold stream HTTP overloads", async () => {
    const restoreTimers = useDeterministicFallbackTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "overloaded" } }), {
          status: 529,
          headers: { "content-type": "application/json" },
        }),
      )
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
      },
    });

    try {
      const pending = provider.chatStream(
        [{ role: "user", content: "hello" }],
        () => {},
      );
      const assertion = expect(pending).rejects.toMatchObject({
        name: "FallbackTriggeredError",
        fromProvider: "anthropic",
        toProvider: "grok",
      });

      await vi.advanceTimersByTimeAsync(499);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      restoreTimers();
    }
  });

  test("does not trigger stream fallback after partial message output", async () => {
    const restoreTimers = useDeterministicFallbackTimers();
    let attempt = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => {
      attempt += 1;
      if (attempt < 3) {
        return Promise.resolve(
          sseResponse([
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
          ]),
        );
      }
      return Promise.resolve(
        sseResponse([
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
        ]),
      );
    });
    const chunks: string[] = [];
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
      providerFallback: {
        provider: "anthropic",
        model: "claude-3-7-sonnet",
        targets: [{ provider: "grok", model: "grok-4-fast" }],
      },
    });

    try {
      const pending = provider.chatStream(
        [{ role: "user", content: "hello" }],
        (chunk) => {
          if (chunk.content) chunks.push(chunk.content);
        },
      );
      await vi.advanceTimersByTimeAsync(1500);
      // After partial content has been streamed, a mid-stream overloaded
      // error surfaces a PARTIAL response instead of retrying/falling back
      // (#10): replaying the attempt would duplicate the already-emitted
      // "partial" chunk. The earlier no-content attempts still retried.
      const result = await pending;
      expect(result.partial).toBe(true);
      expect(result.finishReason).toBe("error");
      expect(result.content).toBe("partial");
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(chunks).toEqual(["partial"]);
    } finally {
      restoreTimers();
    }
  });

  test("honors request-scoped model overrides on chat calls", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-reviewer",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });

    const response = await provider.chat(
      [{ role: "user", content: "review" }],
      { model: "claude-reviewer" },
    );

    const request = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(request.model).toBe("claude-reviewer");
    expect(response.model).toBe("claude-reviewer");
  });

  test("passes structured output through synthetic tool_use and parses the result", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-3-7-sonnet",
          content: [
            {
              type: "tool_use",
              id: "toolu_structured",
              name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
              input: { answer: "ok" },
            },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });

    const response = await provider.chat(
      [{ role: "user", content: "answer" }],
      {
        structuredOutput: {
          schema: {
            type: "json_schema",
            name: "answer",
            schema: {
              type: "object",
              properties: {
                answer: { type: "string" },
              },
              required: ["answer"],
            },
          },
        },
      },
    );

    const request = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(request.tool_choice).toEqual({
      type: "tool",
      name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
    });
    expect(response.toolCalls).toEqual([]);
    expect(response.finishReason).toBe("stop");
    expect(response.structuredOutput).toMatchObject({
      type: "json_schema",
      name: "answer",
      parsed: { answer: "ok" },
    });
  });

  test("adds the context-management beta header when context management is configured", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-3-7-sonnet",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      contextManagement: {
        edits: [{ type: "clear_thinking_20251015", keep: "all" }],
      },
      fetchImpl,
    });

    await provider.chat([{ role: "user", content: "hello" }]);

    const request = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Headers;
    expect(request.context_management).toEqual({
      edits: [{ type: "clear_thinking_20251015", keep: "all" }],
    });
    expect(headers.get("anthropic-beta")).toContain("context-management-2025-06-27");
  });

  test("sends assembled AGENC.md context as a cacheable provider system block", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-3-7-sonnet",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const root = mkdtempSync(join(tmpdir(), "agenc-anthropic-context-"));
    const repoRoot = join(root, "repo");
    const cwd = join(repoRoot, "packages", "runtime");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repoRoot, "package.json"), "{}");
    writeFileSync(
      join(repoRoot, "AGENC.md"),
      "## Project Instructions\nUse the repo instructions loaded from disk.",
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });

    try {
      const projectInstructions = await loadProjectInstructions({ cwd });
      expect(projectInstructions?.path).toBe(join(repoRoot, "AGENC.md"));

      const config = { model: "claude-3-7-sonnet" };
      const assembled = await assembleSystemPrompt({
        session: {} as never,
        ctx: {
          config,
          configSnapshot: config,
          cwd,
          modelInfo: { slug: "claude-3-7-sonnet" },
          sandboxPolicy: { value: "workspace_write" },
          networkSandboxPolicy: {
            allowlist: [],
            denylist: [],
            allowManagedDomainsOnly: false,
            enabled: false,
          },
        } as never,
        projectInstructions: projectInstructions?.content,
        provider: "anthropic",
        enabledToolNames: new Set(["exec_command"]),
        simpleMode: false,
      });

      await provider.chat([
        { role: "system", content: assembled.text },
        { role: "user", content: "apply the project instructions" },
      ]);

      const request = JSON.parse(
        String(fetchImpl.mock.calls[0]?.[1]?.body),
      ) as Record<string, unknown>;
      expect(request.system).toEqual([
        {
          type: "text",
          text: assembled.text,
          cache_control: { type: "ephemeral" },
        },
      ]);
      expect(assembled.text).toContain(
        "Use the repo instructions loaded from disk.",
      );
      expect(request.messages).toEqual([
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "apply the project instructions",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("names the tool call that the output limit cut, and keeps the rest of the answer", async () => {
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-opus-5-6",
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-6","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"I write the file."}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_cut","name":"Write","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"a.txt\\""}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens","stop_sequence":null},"usage":{"output_tokens":64000}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])),
    });
    await expect(provider.chatStream([{ role: "user", content: "hello" }], () => {})).resolves.toMatchObject({
      content: "I write the file.",
      toolCalls: [],
      incompleteToolCalls: [{ id: "toolu_cut", name: "Write" }],
      finishReason: "length",
      usage: { completionTokens: 64_000, availability: "reported" },
    });
  });

  test("rejects streamed tool_use blocks with invalid completed JSON", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-3-7-sonnet","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad","name":"system.echo","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });
    const chunks: unknown[] = [];

    await expect(
      provider.chatStream(
        [{ role: "user", content: "hello" }],
        (chunk) => chunks.push(chunk),
      ),
    ).rejects.toThrow("invalid tool_use JSON");
    expect(
      chunks.some(
        (chunk) =>
          typeof chunk === "object" &&
          chunk !== null &&
          "toolCalls" in chunk,
      ),
    ).toBe(false);
  });

  test("serializes vision content into provider image blocks", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-3-7-sonnet",
          content: [{ type: "text", text: "image seen" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });

    await provider.chat([
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "http://localhost/screenshot.png" },
          },
          { type: "text", text: "Describe it" },
        ],
      },
    ]);

    const request = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(request.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "url",
              url: "http://localhost/screenshot.png",
            },
          },
          {
            type: "text",
            text: "Describe it",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  test("streams messages-api text deltas and emits final tool calls from tool_use blocks", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-3-7-sonnet","content":[],"usage":{"input_tokens":11,"output_tokens":0,"cache_read_input_tokens":4,"cache_creation_input_tokens":6,"server_tool_use":{"web_search_requests":1}}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"system.echo","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"text\\":\\"hi\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":3}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-3-7-sonnet",
      fetchImpl,
    });
    const chunks: Array<{
      content: string;
      done: boolean;
      toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    }> = [];

    const response = await provider.chatStream(
      [{ role: "user", content: "hello" }],
      (chunk) => chunks.push(chunk),
    );

    expect(chunks).toEqual([
      { content: "Hel", done: false },
      { content: "lo", done: false },
      {
        content: "",
        done: false,
        toolInputBlockStart: {
          callId: "toolu_1",
          index: 1,
          contentBlock: {
            type: "tool_use",
            id: "toolu_1",
            name: "system.echo",
            input: {},
          },
        },
      },
      {
        content: "",
        done: false,
        toolInputDelta: {
          callId: "toolu_1",
          index: 1,
          partialJson: '{"text":"hi"}',
        },
      },
      {
        content: "",
        done: false,
        toolCalls: [
          { id: "toolu_1", name: "system.echo", arguments: '{"text":"hi"}' },
        ],
      },
      {
        content: "",
        done: true,
        toolCalls: [
          { id: "toolu_1", name: "system.echo", arguments: '{"text":"hi"}' },
        ],
      },
    ]);
    expect(response.content).toBe("Hello");
    expect(response.toolCalls).toEqual([
      { id: "toolu_1", name: "system.echo", arguments: '{"text":"hi"}' },
    ]);
    expect(response.finishReason).toBe("tool_calls");
    // Cache reads and writes sit outside input_tokens (#2772).
    expect(response.usage).toEqual({
      cacheInputExcludedFromPrompt: true,
      promptTokens: 11,
      completionTokens: 3,
      totalTokens: 24,
      availability: "reported",
      provenance: "provider",
      cachedInputTokens: 4,
      cacheCreationInputTokens: 6,
      webSearchRequests: 1,
    });

    const request = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Headers;
    expect(request.stream).toBe(true);
    expect(headers.get("x-api-key")).toBe("anthropic-test");
    expect(headers.get("accept")).toBe("text/event-stream");
  });

  test("maps chat model_context_window_exceeded to length", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_window",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4.5",
          content: [
            { type: "text", text: "truncated answer" },
            {
              type: "tool_use",
              id: "toolu_cut",
              name: "system.echo",
              input: { text: "incomplete" },
            },
          ],
          stop_reason: "model_context_window_exceeded",
          usage: { input_tokens: 8, output_tokens: 4 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-sonnet-4.5",
      fetchImpl,
    });

    const response = await provider.chat(
      [{ role: "user", content: "fill the window" }],
    );

    expect(response.finishReason).toBe("length");
    expect(response.content).toBe("truncated answer");
  });

  test("rejects chat pause_turn as an unsupported provider state", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "msg_pause",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-7",
          content: [
            { type: "text", text: "searching" },
            {
              type: "server_tool_use",
              id: "srvtoolu_1",
              name: "web_search",
              input: { query: "latest news" },
            },
          ],
          stop_reason: "pause_turn",
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const provider = new AnthropicProvider({
      apiKey: "anthropic-test",
      model: "claude-opus-4-7",
      fetchImpl,
    });

    await expect(
      provider.chat([{ role: "user", content: "search the web" }]),
    ).rejects.toMatchObject({
      name: "LLMInvalidResponseError",
      message: expect.stringContaining("pause_turn"),
    });
  });
});
