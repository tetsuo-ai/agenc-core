import { afterEach, expect, it, vi } from "vitest";
import { DeepSeekProvider } from "../../src/llm/providers/deepseek/index.js";
import { oneShotFastModeActive } from "../../src/one-shot-fast-mode.js";
import { PermissionModeRegistry } from "../../src/permissions/permission-mode.js";
import { runTurn } from "../../src/session/run-turn.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { createTestConfigStore, drain, mkCtx, mkSession } from "../fixtures.js";
import { sseResponse } from "../llm/providers/openai-compatible-test-helpers.js";

const model = "deepseek-v4-flash";
const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 80 };
const frame = (delta: object, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage } : {}) })}\n\n`;
const done = "data: [DONE]\n\n";
const text = { content: "discarded fragment" };
const tool = { tool_calls: [{ index: 0, id: "incomplete-call", type: "function",
  function: { name: "echo", arguments: '{"text":' } }] };

afterEach(() => { vi.restoreAllMocks(); });

async function interruptedTurn(reason: number | string, partial: object, fast = false) {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const bodies: string[] = [];
  const fastCalls: boolean[] = [];
  const error = { type: "server_error", message: "provider failed", ...(typeof reason === "number" ? { status: reason } : {}) };
  const terminal = typeof reason === "number" || reason === "server_error"
    ? `data: ${JSON.stringify({ model, error, usage })}\n\n`
    : frame({}, reason);
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(String(init?.body));
    fastCalls.push(oneShotFastModeActive());
    return bodies.length === 1 ? sseResponse([frame(partial), terminal, done]) :
      sseResponse([frame({ content: "Recovered." }), frame({}, "stop"), done]);
  });
  const provider = new DeepSeekProvider({ apiKey: "test-only", model, fetchImpl });
  const { session, events, state } = mkSession({ provider, model, services: {
    configStore: createTestConfigStore({ base: {
      provider_outage_wait_ms: 0, providers: { deepseek: { app_tools: false } },
    } }),
    ...(fast ? { runtimeOptions: resolveAgentRuntimeOptions({}, { lightMode: true, nonInteractive: true,
      dangerouslyBypassApprovalsAndSandbox: true, relaxedOneShot: true }) } : {}),
  } });
  await session.services.configStore.reload();
  const ctx = mkCtx({ modelProviderId: "deepseek", modelInfo: session.modelInfo });
  if (fast) {
    Object.assign(session.services, { permissionModeRegistry: new PermissionModeRegistry({
      ...session.permissionModeRegistry.current(), mode: "bypassPermissions", isBypassPermissionsModeAvailable: true,
    }) });
    await drain(runTurn(session, { ...ctx, permissionMode: "bypassPermissions", sandboxPolicy: { value: "danger_full_access" },
      config: { ...ctx.config, bypassFastMode: true } }, "Finish.", { exactOutput: true }));
  } else {
    await drain(session.runTurn("Finish.", { ctx }));
  }
  expect(JSON.parse(bodies[0]!)).toMatchObject({ model, stream: true });
  expect(bodies[0]).not.toContain("deepseek_web_search");
  expect(events.some(e => e.msg.type === "tool_call_started")).toBe(false);
  expect(JSON.stringify(state.history)).not.toMatch(/discarded fragment|incomplete-call/);
  const counts = events.flatMap(e => e.msg.type === "token_count" ? [e.msg.payload.totalTokens] : []);
  const end = events.filter(e => ["turn_failed", "turn_complete"].includes(e.msg.type)).map(e => e.msg);
  return { bodies, counts, end, fastCalls, totals: state.totalTokenUsage };
}

it.each([
  [503, text], [503, tool], ["insufficient_system_resource", {}],
  ["insufficient_system_resource", text], ["insufficient_system_resource", tool], ["aborted", {}],
] as const)("retries DeepSeek %s after %j without replaying partial output", async (reason, partial) => {
  const { bodies, counts, end, totals } = await interruptedTurn(reason, partial);
  expect(bodies).toEqual([bodies[0], bodies[0]]);
  expect(totals).toMatchObject({ promptTokens: 200, completionTokens: 10, cachedInputTokens: 160 });
  expect(counts).toEqual([105, 105]);
  expect(end).toMatchObject([{ type: "turn_complete", payload: {
    lastAgentMessage: "Recovered.", usableFinalAnswer: true,
  } }]);
});

it.each([503, "insufficient_system_resource"])("hands billed DeepSeek %s to the normal loop once", async reason => {
  const { fastCalls, counts, end } = await interruptedTurn(reason, text, true);
  expect(fastCalls).toEqual([true, false]);
  expect(counts).toEqual([105, 105]);
  expect(end).toMatchObject([{ type: "turn_complete", payload: { lastAgentMessage: "Recovered." } }]);
});

it.each([401, "server_error"])("counts DeepSeek %s once without forcing a retry", async reason => {
  const { bodies, counts, end } = await interruptedTurn(reason, text);
  expect(bodies).toHaveLength(1);
  expect(counts).toEqual([105]);
  expect(end).toMatchObject([{ type: "turn_failed" }]);
});
