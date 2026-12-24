/** A call that never reached its provider gives its whole reservation back. A connection that was lost on the way keeps it. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAdmittedModelCall } from "../../src/budget/admitted-model-call.js";
import { ExecutionAdmissionKernel } from "../../src/budget/execution-admission-kernel.js";
import { createProvider } from "../../src/llm/provider.js";
import { createGeminiEndpointPlan } from "../../src/llm/providers/gemini/endpoint-plan.js";
import { GeminiProvider } from "../../src/llm/providers/gemini/index.js";
import { neverConnected } from "../../src/llm/transport-failure.js";
import type { LLMMessage } from "../../src/llm/types.js";
import type { Session } from "../../src/session/session.js";

let directory: string;
let kernel: ExecutionAdmissionKernel;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agenc-no-connection-"));
  mkdirSync(join(directory, "workspace", ".git"), { recursive: true });
  kernel = new ExecutionAdmissionKernel({ agencHome: join(directory, "home"), ownerId: "no-connection", ownerPid: process.pid,
    limits: { global: 1, workspace: 1, session: 1, parent: 1, provider: 1 } });
});
afterEach(() => {
  kernel.close();
  rmSync(directory, { recursive: true, force: true });
});

type Failure = { readonly code?: string; readonly syscall?: string; readonly message?: string; readonly errors?: readonly Failure[] };
/** What Node's fetch throws: its own two words, and underneath what happened to the connection. */
const failed = ({ message = "", ...failure }: Failure) => new TypeError("fetch failed", { cause: Object.assign(new Error(message), failure) });

const NEVER: readonly Failure[] = [
  { code: "ENOTFOUND", syscall: "getaddrinfo" },
  { code: "EAI_AGAIN", syscall: "getaddrinfo" },
  { code: "ECONNREFUSED", syscall: "connect" },
  { code: "ETIMEDOUT", syscall: "connect" },
  { code: "ENETUNREACH", syscall: "connect" },
  { code: "ECONNREFUSED", errors: [{ code: "ECONNREFUSED", syscall: "connect" }, { code: "ENETUNREACH", syscall: "connect" }] },
  { code: "UND_ERR_CONNECT_TIMEOUT" },
  { code: "ECONNRESET", message: "Client network socket disconnected before secure TLS connection was established" },
];
const MAYBE: readonly Failure[] = [
  { code: "ECONNRESET", syscall: "read" },
  { code: "ETIMEDOUT", syscall: "read" },
  { code: "ENETUNREACH", syscall: "write" },
  { code: "UND_ERR_SOCKET", message: "other side closed" },
  { code: "UND_ERR_HEADERS_TIMEOUT" },
  { code: "ECONNRESET", errors: [{ code: "ECONNREFUSED", syscall: "connect" }, { code: "ECONNRESET", syscall: "read" }] },
];

it("tells a connection that never came about from one that was lost", () => {
  for (const failure of NEVER) expect([failure.code, neverConnected(failed(failure))]).toEqual([failure.code, true]);
  for (const failure of MAYBE) expect([failure.code, neverConnected(failed(failure))]).toEqual([failure.code, false]);
  for (const other of [new TypeError("fetch failed"), new Error("ENOTFOUND"), "ENOTFOUND", null, undefined, { errors: [] }]) expect(neverConnected(other)).toBe(false);
  const loop: { cause?: unknown } = {};
  loop.cause = loop;
  expect(neverConnected(loop)).toBe(false);
});

const CAP = 5;
it.each([
  ["anthropic", "claude-opus-5-6"], ["openai", "gpt-6.2-sol"], ["openai", "gpt-5.4-mini"], ["gemini", "gemini-3.8-flash"], ["grok", "grok-4.7"], ["deepseek", "deepseek-flash"],
] as const)("keeps the money of a job while its provider cannot be reached: %s, %s", async (name, model) => {
  for (const [failure, free] of [[NEVER[0]!, true], [NEVER[5]!, true], [MAYBE[0]!, false]] as const) for (const streams of [false, true]) {
    const runId = `${name}-${failure.code}-${String(streams)}`;
    const client = kernel.bindClient({ cwd: join(directory, "workspace"), scope: { runId, sessionId: runId, autonomous: false, maxCostUsd: CAP } });
    let asked = 0;
    const fetchImpl = (async () => { asked += 1; throw failed(failure); }) as typeof fetch;
    const provider = name === "gemini"
      ? new GeminiProvider({ model, fetchImpl, endpointPlan: createGeminiEndpointPlan(), credentialPlan: { kind: "api-key", credential: "test-only", source: "factory" } })
      : createProvider(name, { apiKey: "test-only", model, extra: { fetchImpl } });
    const session = { conversationId: runId, abortTerminal() {},
      services: { executionAdmission: client, admissionRequired: true, agentControl: {} } } as unknown as Session;
    const messages: LLMMessage[] = [{ role: "user", content: "work" }];
    const error: unknown = await runAdmittedModelCall({ session, provider, messages, model, providerName: name, stepId: "step",
      options: { maxOutputTokens: 32_000, contextWindowTokens: 200_000 },
      invoke: options => streams ? provider.chatStream(messages, () => {}, options) : provider.chat(messages, options),
    }).then(() => null, (reason: unknown) => reason);
    expect(asked, runId).toBeGreaterThan(0);
    expect([runId, neverConnected(error)]).toEqual([runId, free]);
    if (free) expect(client.getRemainingCostUsd?.(), runId).toBe(CAP);
    else expect(client.getRemainingCostUsd?.(), runId).toBeLessThan(CAP);
  }
});
