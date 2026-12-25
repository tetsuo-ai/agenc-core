/**
 * AgenC Desktop's composer modes put their words in front of the message ("Plan mode is on. ... use EnterPlanMode").
 * The tools those words name are in that message's first request: a model that had to search for them first wrote its
 * plan as text, so the approval card never came. Chats without a mode keep their tools.
 */
import { describe, expect, test } from "vitest";
import type { LLMChatOptions, LLMMessage, LLMResponse, LLMTool, LLMToolCall } from "../../src/llm/types.js";
import { assembleBaseInstructionsForModel } from "../../src/prompts/system-prompt.js";
import { SessionProviderService } from "../../src/session/provider-service.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { runTurn } from "../../src/session/run-turn.js";
import { buildToolRegistry } from "../../src/tool-registry.js";
import type { Tool } from "../../src/tools/types.js";
import { drain, mkCtx, mkProvider, mkSession } from "../fixtures.js";

/** The words of agenc-desktop src/renderer/src/components/composerModes.tsx. */
const PLAN = "Plan mode is on. If this needs real work, use EnterPlanMode: explore first, ask me anything you need with AskUserQuestion, then present the plan and wait for my approval through ExitPlanMode before changing anything. If it is a small or obvious change, just do it.\n";
const SWARM = "Swarm mode is on. If this splits into parts that can run at once, spawn one named teammate per part with spawn_agent, making all calls in parallel. Its required fields are exactly `message` and `task_name`. Omit optional fields unless you are setting a non-empty override, and do not invent fields that are not listed by the tool schema. Then wait for the teammates and merge their results into one answer. If it is one small thing, just do it.\n";
const PLAN_TOOLS = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"];
const SWARM_TOOLS = ["spawn_agent", "wait_agent", "send_message", "assign_task", "close_agent", "list_agents"];

interface Sent { readonly messages: LLMMessage[]; readonly tools: readonly LLMTool[] }

const agentTool = (name: string): Tool => ({
  name, description: `The ${name} tool. ${"Its long contract. ".repeat(40)}`, inputSchema: { type: "object", properties: {} },
  metadata: { source: "builtin", family: "agent", deferred: true, virtualNoFsWrites: true }, recoveryCategory: "side-effecting", execute: async () => ({ content: `${name} done` }),
} as unknown as Tool);

/** A Light chat on a model that answers `script`, one entry per request, over as many turns as the test sends. */
async function chat(identity: { provider: string; model: string }, script: (readonly Omit<LLMToolCall, "id">[])[] = [], depth = 0) {
  const sent: Sent[] = [];
  const provider = mkProvider();
  Object.assign(provider, { name: identity.provider });
  provider.chatStream = async (messages: LLMMessage[], _onChunk: unknown, options?: LLMChatOptions): Promise<LLMResponse> => {
    sent.push({ messages: structuredClone(messages), tools: structuredClone(options?.tools ?? []) as LLMTool[] });
    const calls = script[sent.length - 1] ?? [];
    return { content: calls.length > 0 ? "" : "Done.", toolCalls: calls.map((call, index) => ({ ...call, id: `call-${sent.length}-${index}` })),
      usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 }, model: identity.model, finishReason: calls.length > 0 ? "tool_calls" : "stop" };
  };
  const { session } = mkSession({ provider, model: identity.model, services: {
    providerService: new SessionProviderService({ initialProvider: provider, initialProviderName: identity.provider as never,
      initialModel: identity.model, environment: {}, sessionId: "composer-modes" }),
    runtimeOptions: resolveAgentRuntimeOptions({}, { lightMode: true }),
  } as never });
  const registry = buildToolRegistry({ workspaceRoot: "/tmp", lightMode: true, requireAdmission: false, getSession: () => session,
    extraTools: SWARM_TOOLS.map(agentTool), workflowController: { getPermissionModeRegistry: () => session.permissionModeRegistry } } as never);
  Object.assign(session.services, { registry });
  await session.permissionModeRegistry.update({ ...session.permissionModeRegistry.current(), mode: "bypassPermissions" });
  const context = { ...mkCtx({ depth, permissionMode: "bypassPermissions", modelProviderId: identity.provider,
    config: { maxTurns: 10, completionGate: { mode: "never" } } } as never), permissionInstructionsDeferred: true };
  const baseInstructions = await assembleBaseInstructionsForModel({ session, ctx: context, registry, provider: identity.provider,
    promptIdentity: identity, permissionContext: session.permissionModeRegistry.current(), profile: "light" });
  let turns = 0;
  return { session, sent, send: async (message: string) => { turns += 1; await drain(runTurn(session, { ...context, subId: `turn-${turns}`, baseInstructions }, message)); } };
}

const names = (request: Sent) => request.tools.map(tool => tool.function.name);
const text = (request: Sent) => request.messages.map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
const MODELS = [
  { provider: "abliteration", model: "abliterated-model-large-v2" }, { provider: "abliteration", model: "abliterated-model-large-flash-v2" },
  { provider: "deepseek", model: "deepseek-flash" }, { provider: "openai", model: "gpt-6-luna" }, { provider: "anthropic", model: "claude-opus-5-5" },
];

describe.each(MODELS)("composer modes on $provider $model", (identity) => {
  test("Plan: the first request carries what its words name, and entering plan mode keeps the list as it is", async () => {
    const plain = await chat(identity);
    await plain.send("The shop needs coupons.");
    for (const name of [...PLAN_TOOLS, ...SWARM_TOOLS]) expect(names(plain.sent[0]!)).not.toContain(name);

    const plan = await chat(identity, [[{ name: "EnterPlanMode", arguments: "{}" }]]);
    await plan.send(`${PLAN}The shop needs coupons. Plan this first.`);
    expect([...names(plan.sent[0]!)].sort()).toEqual([...names(plain.sent[0]!), ...PLAN_TOOLS].sort());
    expect(text(plan.sent[0]!)).not.toContain("deferred tools are now available");
    // The model entered plan mode with its first answer, without a search.
    expect(plan.sent).toHaveLength(2);
    expect(plan.session.permissionModeRegistry.current().mode).toBe("plan");
    // The same tools in the same order: what the provider has cached stays usable.
    expect(JSON.stringify(plan.sent[1]!.tools)).toBe(JSON.stringify(plan.sent[0]!.tools));
  });

  test("Swarm: the first request carries spawn_agent with the tools that wait for its agents", async () => {
    const swarm = await chat(identity, [[{ name: "spawn_agent", arguments: "{}" }], [{ name: "wait_agent", arguments: "{}" }]]);
    await swarm.send(`${SWARM}Review the auth, the billing and the search code.`);
    expect(names(swarm.sent[0]!)).toEqual(expect.arrayContaining(SWARM_TOOLS));
    expect(names(swarm.sent[0]!)).not.toEqual(expect.arrayContaining(["EnterPlanMode"]));
    expect(text(swarm.sent[0]!)).not.toContain("starts deferred in this session");
    expect(swarm.sent).toHaveLength(3);
    expect(text(swarm.sent[2]!)).toContain("spawn_agent done");
    expect(text(swarm.sent[2]!)).toContain("wait_agent done");
  });
});

test("a mode switched on later adds its tools with its message, and no notice repeats their descriptions", async () => {
  const later = await chat(MODELS[1]!);
  await later.send("What does this repository do?");
  await later.send(`${SWARM}${PLAN}Now rewrite the docs.`);
  const [before, after] = later.sent;
  // Tools a Light session starts with keep their form; the mode's own come with this request.
  for (const tool of before!.tools) expect(after!.tools.map(entry => JSON.stringify(entry))).toContain(JSON.stringify(tool));
  expect(names(after!)).toEqual(expect.arrayContaining([...PLAN_TOOLS, ...SWARM_TOOLS]));
  expect(text(after!)).not.toContain("deferred tools are now available");
  expect(text(after!)).not.toContain("Its long contract.");
  await later.send("Thanks.");
  expect(JSON.stringify(later.sent[2]!.tools)).toBe(JSON.stringify(after!.tools));
  expect(text(later.sent[2]!)).not.toContain("no longer available");
});

test("a sub-agent does not get the tools of the mode its task quotes", async () => {
  const child = await chat(MODELS[1]!, [], 1);
  await child.send(`${SWARM}Review the auth code.`);
  expect(names(child.sent[0]!)).not.toContain("spawn_agent");
});
