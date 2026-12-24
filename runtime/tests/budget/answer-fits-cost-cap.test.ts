/** Under a cost cap an answer gets the room that the rest of the cap still pays for, call after call, and never more. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fitOutputReservationToCost, runAdmittedModelCall } from "../../src/budget/admitted-model-call.js";
import { ExecutionAdmissionKernel } from "../../src/budget/execution-admission-kernel.js";
import { AnthropicProvider } from "../../src/llm/providers/anthropic/adapter.js";
import type { LLMChatOptions, LLMMessage } from "../../src/llm/types.js";
import type { Session } from "../../src/session/session.js";

let directory: string;
let kernel: ExecutionAdmissionKernel;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agenc-answer-cap-"));
  mkdirSync(join(directory, "workspace", ".git"), { recursive: true });
  kernel = new ExecutionAdmissionKernel({ agencHome: join(directory, "home"), ownerId: "answer-cap", ownerPid: process.pid,
    limits: { global: 1, workspace: 1, session: 1, parent: 1, provider: 1 } });
});
afterEach(() => {
  kernel.close();
  rmSync(directory, { recursive: true, force: true });
});

/** Claude Opus 5.6: at most $5 for a million tokens in (a cache write) and $20 out. */
const INPUT = 10_000, PROMPT_USD = 0.05, TOKEN_USD = 0.00002;
let runs = 0;

/** A session of its own with this cap, against a stand-in for the Messages API. */
function chat(maxCostUsd: number | undefined, reasoningEffort: LLMChatOptions["reasoningEffort"], holdsCeiling = true, model = "claude-opus-5-6", goesOn = false) {
  const runId = `run-${runs += 1}`;
  const client = kernel.bindClient({ cwd: join(directory, "workspace"),
    scope: { runId, sessionId: runId, autonomous: false, ...(maxCostUsd !== undefined && { maxCostUsd }) } });
  let output = 0, sent = 0, busy = 0;
  const provider = new AnthropicProvider({ apiKey: "test", model, fetchImpl: async (url, init) => {
    if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: INPUT });
    if (busy > 0) {
      busy -= 1;
      return Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 });
    }
    sent = (JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens;
    return Response.json({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", usage: { input_tokens: INPUT, output_tokens: Math.min(output, sent) } });
  } });
  const profile = provider.getExecutionProfile.bind(provider);
  if (!holdsCeiling) provider.getExecutionProfile = async options =>
    ({ ...await profile(options), supportsMaxOutputTokens: false, modelMaximumOutputTokens: 128_000 });
  const session = { conversationId: runId, abortTerminal() {},
    services: { executionAdmission: client, admissionRequired: true, agentControl: {} } } as unknown as Session;
  const messages: LLMMessage[] = [{ role: "user", content: "work" }];
  if (goesOn) messages.push({ role: "assistant", content: "One part is done." }, { role: "user", content: "go on" });
  let step = 0;
  return {
    client,
    /** The API answers so many calls with 529 before it takes one. */
    overload(times: number): void { busy = times; },
    /** One call that writes so many tokens, or as many as it may. Returns the ceiling it was sent with. */
    async call(tokens: number): Promise<number> {
      output = tokens;
      await runAdmittedModelCall({
        session, provider, messages, model, providerName: "anthropic", stepId: `step-${step += 1}`,
        options: { maxOutputTokens: 128_000, contextWindowTokens: 1_000_000, ...(reasoningEffort !== undefined && { reasoningEffort }) },
        invoke: options => provider.chat(messages, options),
      });
      return sent;
    },
  };
}

it("asks for the whole answer while the cap covers it, then for what is left, and stops when no answer fits", async () => {
  const cap = 3, { call, client } = chat(cap, "high");
  let spent = 0;
  const sent: number[] = [];
  for (;;) {
    const left = cap - spent, room = Math.min(128_000, (left - PROMPT_USD) / TOKEN_USD);
    if (room < 16_384) break;
    const ceiling = await call(40_000);
    sent.push(ceiling);
    // At most what the rest pays for, and as good as all of it: Core counts a prompt with a small margin.
    expect(ceiling).toBeLessThanOrEqual(room);
    expect(ceiling).toBeGreaterThan(room - 500);
    spent += 0.04 + Math.min(40_000, ceiling) * TOKEN_USD;
    expect(client.getRemainingCostUsd?.()).toBeCloseTo(cap - spent, 6);
  }
  expect(sent[0]).toBe(128_000);
  expect(sent.length).toBe(4);
  await expect(call(1)).rejects.toThrow("budget_exceeded");
});

it("needs more room at more effort, because the thinking is part of the answer", async () => {
  // Pays for 47,500 tokens after the prompt.
  await expect(chat(1, "max").call(1)).rejects.toThrow("budget_exceeded");
  const ceiling = await chat(1, "xhigh").call(1);
  expect(ceiling).toBeLessThanOrEqual(47_500);
  expect(ceiling).toBeGreaterThan(47_000);
});

it("goes on after its first answer while the cap pays for a short one, whatever the effort", async () => {
  const later = (cap: number, effort: LLMChatOptions["reasoningEffort"]) => chat(cap, effort, true, "claude-opus-5-6", true);
  // Pays for 47,500 tokens after the prompt: too little to begin at this effort, enough to go on.
  const ceiling = await later(1, "max").call(1);
  expect(ceiling).toBeLessThanOrEqual(47_500);
  expect(ceiling).toBeGreaterThan(47_000);
  // 10,000 tokens and 7,500.
  expect(await later(0.25, "max").call(1)).toBeGreaterThan(9_500);
  for (const effort of ["max", "low"] as const) await expect(later(0.2, effort).call(1)).rejects.toThrow("budget_exceeded");
  // The same for a call that has to stay short to keep its price.
  expect(await chat(0.0065, "xhigh", true, "claude-haiku-5-5", true).call(1)).toBeGreaterThan(8_192);
  await expect(chat(0.0065, "xhigh", true, "claude-haiku-5-5").call(1)).rejects.toThrow("budget_exceeded");
});

it("keeps a ceiling that the provider would not hold, and one that nothing caps", async () => {
  await expect(chat(1, "low", false).call(1)).rejects.toThrow("budget_exceeded");
  expect(await chat(undefined, "max").call(1)).toBe(128_000);
});

it("prices an answer that keeps the call short without the surcharge for a long one", async () => {
  // Claude Haiku 5.5 costs five times as much above 100,000 tokens. The whole ceiling would count as such a call.
  const ceiling = await chat(0.03, "medium", true, "claude-haiku-5-5").call(1);
  // At most $0.20 for a million tokens in (a cache write) and $0.50 out: about 55,000 tokens for the answer.
  expect(ceiling).toBeGreaterThan(55_000);
  expect(ceiling).toBeLessThanOrEqual((0.03 - INPUT * 0.2e-6) / 0.5e-6);
});

it("never raises a small ceiling, and leaves one alone that is smaller than any answer", () => {
  const ask = { remainingUsd: 0.1, promptCostUsd: 0.05, reasoningEffort: "low" };
  expect(fitOutputReservationToCost({ ...ask, costUsd: 0.09, maxOutputTokens: 2_000 })).toBe(2_000);
  expect(fitOutputReservationToCost({ ...ask, costUsd: 0.2, maxOutputTokens: 7_500 })).toBeUndefined();
  expect(fitOutputReservationToCost({ ...ask, remainingUsd: 0.01, costUsd: 2, maxOutputTokens: 64_000 })).toBeUndefined();
  expect(fitOutputReservationToCost({ ...ask, goesOn: true, costUsd: 0.2, maxOutputTokens: 7_500 })).toBeUndefined();
});

it("keeps the cap for the next try when the API was too busy to take a call", async () => {
  const { call, client, overload } = chat(1, "high");
  overload(1);
  await expect(call(1)).rejects.toThrow();
  expect(client.getRemainingCostUsd?.()).toBe(1);
  expect(await call(1)).toBeGreaterThan(47_000);
});
