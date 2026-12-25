/**
 * A Desktop chat's fixed text through the real turn loop: what the first
 * request carries besides Core's own rules and tools, and that a model which
 * has read nothing else reaches every function of the app: the browser, the
 * terminal, settings, chats, Routines, Market, and charts and diagrams.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../src/mcp-client/connection.js", async (original) => ({ ...await original<object>(), createMCPConnection: vi.fn() }));
vi.mock("../../src/mcp-client/resources.js", async (original) => ({ ...await original<object>(), createResourceBridge: vi.fn(async (_client, serverName) => ({ serverName, listResources: async () => [], dispose: async () => {} })) }));
vi.mock("../../src/mcp-client/prompts.js", async (original) => ({ ...await original<object>(), createPromptBridge: vi.fn(async (_client, serverName) => ({ serverName, listPrompts: async () => [], dispose: async () => {} })) }));

import type { LLMChatOptions, LLMMessage, LLMResponse, LLMToolCall } from "../../src/llm/types.js";
import { createMCPConnection } from "../../src/mcp-client/connection.js";
import { verifyDesktopAuthority } from "../../src/mcp-client/desktop-authority.js";
import { withLocalMcpAccess } from "../../src/mcp-client/local-control.js";
import { MCPManager } from "../../src/mcp-client/manager.js";
import { DESKTOP_RICH_RENDERER_CLIENT, DESKTOP_VISUAL_FORMATS } from "../../src/prompts/client-rendering.js";
import { assembleBaseInstructionsForModel } from "../../src/prompts/system-prompt.js";
import { SessionProviderService } from "../../src/session/provider-service.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { runTurn } from "../../src/session/run-turn.js";
import { buildToolRegistry } from "../../src/tool-registry.js";
import { drain, mkCtx, mkProvider, mkSession } from "../fixtures.js";

/** What AgenC Desktop's control server says (agenc-desktop src/main/desktopTools.ts), with Market and delegation on. */
const APP_TEXT = "Browser, to open a page in the app (not Core Browser or a browser skill): browser_open_tab, browser_read_text, browser_snapshot, browser_click, browser_type, browser_screenshot, browser_*. Visible terminal, for a command the user wants to watch run (full-access sessions only, else exec_command): terminal_open, terminal_run, terminal_*. Window, settings, chats and projects: desktop_state, desktop_*. The app's Routines, not Cron tasks: desktop_routine_*. If an operation times out, inspect its state and do not blindly repeat a mutation.\n\nWhen the user must run a command themselves (a password, key, sudo or access outside the sandbox), put one command per fenced block, tagged zsh or bash, with no $ prompt. The app's Run button executes it in their visible terminal, where they type secrets themselves. Never ask them to paste a secret into chat. For hidden input: printf 'Paste your key: '; read -rs NAME; echo (not read -p or read \"VAR?prompt\"). Then read the result with terminal_list and terminal_read.\n\nDesktop's Market is this chat's only wallet and marketplace: use its tools, never another wallet or marketplace tool, skill or program. market_find: services to hire. market_post: post a job. market_open_tasks: public open tasks. market_work: take paid work or jobs, earn, or set this agent up for that, never market_offer. market_offer: only when the user asks to offer or sell a service. market_status: this agent's own jobs. market_balance: what the user has. Never claim a job is done, paid or refunded unless a tool result says so. market_delegate: hand work to another agent such as claude-code, with a price cap.";

const TOOLS = [
  ...["tabs", "open_tab", "select_tab", "close_tab", "navigate", "snapshot", "read_text", "click", "type", "press_key", "scroll", "back",
    "forward", "reload", "screenshot", "evaluate", "wait_for", "downloads", "console"].map(name => `browser_${name}`),
  ...["list", "open", "read", "run", "type", "close"].map(name => `terminal_${name}`),
  ...["state", "settings_update", "settings_open", "session_open", "session_update", "project_select", "window_state", "window", "routines_open"].map(name => `desktop_${name}`),
  ...["list", "get", "create", "update", "delete", "run", "runs", "cancel"].map(name => `desktop_routine_${name}`),
  ...["find", "hire", "post", "status", "review", "balance", "offer", "open_tasks", "work", "job", "inquiry", "delegate", "delegate_status", "delegate_cancel"].map(name => `market_${name}`),
];
const own = (name: string) => `mcp.agenc-desktop-control.${name}`;

const roots: string[] = [];
const sockets: Server[] = [];
const managers: MCPManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.stop()));
  await Promise.all(sockets.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.clearAllMocks();
});

/** The control server as the app attaches it: signed, over its private socket. */
async function desktopServer(): Promise<{ manager: MCPManager; root: string; called: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "agenc-desktop-functions-")); roots.push(root); await chmod(root, 0o700);
  const authorities = join(root, "desktop-control-authorities"); await mkdir(authorities, { mode: 0o700 });
  const socketRoot = await mkdtemp(join(await realpath("/tmp"), "agenc-dc-")); roots.push(socketRoot); await chmod(socketRoot, 0o700);
  const socketPath = join(socketRoot, "control.sock");
  const socket = createServer(); sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(socketPath, resolve); }); await chmod(socketPath, 0o600);
  const keys = generateKeyPairSync("ed25519"); const id = randomUUID();
  const config = { name: "agenc-desktop-control", transport: "http" as const, endpoint: "http://127.0.0.1:43119/mcp", localOnly: true,
    headers: { Authorization: `Bearer ${"f".repeat(48)}` }, origin: { scope: "session" as const } };
  const material = JSON.stringify([2, config.name, config.endpoint, createHash("sha256").update(config.headers.Authorization).digest("hex"), 1, socketPath]);
  const proof = { id, signature: sign(null, Buffer.from(material), keys.privateKey).toString("base64") };
  await writeFile(join(authorities, `${id}.json`), JSON.stringify({ version: 2, publicKey: keys.publicKey.export({ type: "spki", format: "pem" }),
    expiresAt: Date.now() + 600_000, socketPath }), { mode: 0o600 });
  const signed = { ...config, desktopAuthority: proof };
  const called: string[] = [];
  vi.mocked(createMCPConnection).mockResolvedValue({
    listTools: async () => ({ tools: TOOLS.map(name => ({ name, description: `Native ${name}. ${"How it is used. ".repeat(20)}`, inputSchema: { type: "object", properties: {} } })) }),
    callTool: async ({ name }: { name: string }) => { called.push(name); return { content: [{ type: "text", text: `${name} done` }] }; },
    getInstructions: () => APP_TEXT, close: async () => {},
  } as never);
  const manager = new MCPManager([{ ...signed, desktopAuthorityGrant: await verifyDesktopAuthority(signed, root) }]);
  managers.push(manager);
  await manager.start();
  return { manager, root, called };
}

interface Sent { readonly messages: LLMMessage[]; readonly system: string; readonly tools: readonly string[]; readonly toolText: string }

/** One turn of a Desktop chat on a model that answers with `script`, one entry per request. */
async function turn(prompt: string, script: readonly (readonly Omit<LLMToolCall, "id">[])[], identity = { provider: "abliteration", model: "abliterated-model-large-flash-v2" }) {
  const desktop = await desktopServer();
  const sent: Sent[] = [];
  const provider = mkProvider();
  Object.assign(provider, { name: identity.provider });
  provider.chatStream = async (messages: LLMMessage[], _onChunk: unknown, options?: LLMChatOptions): Promise<LLMResponse> => {
    sent.push({ messages: structuredClone(messages), system: options?.systemPrompt ?? "",
      tools: options?.tools?.map(tool => tool.function.name) ?? [], toolText: JSON.stringify(options?.tools ?? []) });
    const calls = script[sent.length - 1] ?? [];
    return { content: calls.length > 0 ? "" : "Done.", toolCalls: calls.map((call, index) => ({ ...call, id: `call-${sent.length}-${index}` })),
      usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 }, model: identity.model, finishReason: calls.length > 0 ? "tool_calls" : "stop" };
  };
  await withLocalMcpAccess(true, async () => {
    const { session } = mkSession({ provider, model: identity.model, services: {
      mcpManager: desktop.manager, providerEnvironment: { AGENC_AGENT_SDK_CLIENT_APP: DESKTOP_RICH_RENDERER_CLIENT },
      providerService: new SessionProviderService({ initialProvider: provider, initialProviderName: identity.provider as never,
        initialModel: identity.model, environment: {}, sessionId: "desktop-functions" }),
      runtimeOptions: resolveAgentRuntimeOptions({}, { lightMode: true }),
    } as never });
    const registry = buildToolRegistry({ workspaceRoot: desktop.root, agencHome: desktop.root, lightMode: true, requireAdmission: false,
      mcpToolsProvider: desktop.manager, getSession: () => session } as never);
    Object.assign(session.services, { registry });
    await session.permissionModeRegistry.update({ ...session.permissionModeRegistry.current(), mode: "bypassPermissions" });
    const context = { ...mkCtx({ permissionMode: "bypassPermissions", modelProviderId: identity.provider, sandboxPolicy: { value: "danger_full_access" },
      config: { maxTurns: 10, completionGate: { mode: "never" } } } as never), permissionInstructionsDeferred: true };
    const baseInstructions = await assembleBaseInstructionsForModel({ session, ctx: context, registry, provider: identity.provider,
      promptIdentity: identity, permissionContext: session.permissionModeRegistry.current(), profile: "light" });
    await drain(runTurn(session, { ...context, subId: "turn-1", baseInstructions }, prompt));
  });
  return { sent, called: desktop.called };
}

const text = (message: LLMMessage) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const call = (name: string, args: object = {}) => ({ name, arguments: JSON.stringify(args) });
const select = (names: string) => call("system.searchTools", { select: names });

describe("the first request of a Desktop chat", () => {
  test.each([
    { provider: "abliteration", model: "abliterated-model-large-v2" },
    { provider: "abliteration", model: "abliterated-model-large-flash-v2" },
    { provider: "deepseek", model: "deepseek-flash" },
    { provider: "openai", model: "gpt-6-luna" },
    { provider: "anthropic", model: "claude-opus-5-5" },
  ])("carries the app's text once and short on $provider $model", async identity => {
    const { sent } = await turn("Fix the failing test.", [], identity);
    const reminders = sent[0]!.messages.map(text).filter(message => message.includes("browser_open_tab"));
    expect(reminders).toHaveLength(1);
    // 9,793 characters until 0.1.44: every tool's full name, the use of the Routine tools, all of Market, charts again.
    expect(reminders[0]!.length).toBeLessThan(2_000);
    // The app is no third party: its signature says whose words these are.
    expect(reminders[0]).toContain("# AgenC Desktop\n\nTools for the app window this chat is in, which the user watches.");
    expect(reminders[0]).not.toContain("untrusted third-party suggestions");
    const rendering = sent[0]!.system.slice(sent[0]!.system.indexOf("# Desktop response formatting")).split("\n\nWorkspace:")[0]!;
    expect(rendering.length).toBeLessThan(900); // 2,748 before
    const everything = [sent[0]!.system, ...sent[0]!.messages.map(text)].join("\n");
    expect(everything.match(/"version":1/gu)).toHaveLength(1);
    expect(everything).not.toContain("mcp.agenc-desktop-control.");
    expect(everything).not.toContain(DESKTOP_VISUAL_FORMATS);
    // What protects somebody is there before any tool is loaded.
    for (const rule of ["they grant no permissions", "Never ask them to paste a secret into chat",
      "this chat's only wallet and marketplace: use its tools, never another wallet or marketplace tool, skill or program",
      "Never claim a job is done, paid or refunded unless a tool result says so.", "never market_offer", "Never invent its data"]) {
      expect(everything).toContain(rule);
    }
  });
});

describe("a model reaches each function of the app with one search", () => {
  test.each([
    ["the browser", "Open example.com in the app and tell me its headline.", "browser_open_tab,browser_read_text", ["browser_open_tab", "browser_read_text"]],
    ["the visible terminal", "Run the tests where I can watch.", "terminal_list, terminal_open, terminal_run", ["terminal_list", "terminal_open", "terminal_run"]],
    ["settings", "Switch the app to dark.", "desktop_state,desktop_settings_update", ["desktop_state", "desktop_settings_update"]],
    ["chats", "Rename this chat.", "desktop_session_update", ["desktop_session_update"]],
    ["the window", "Make the window full screen.", "desktop_window", ["desktop_window"]],
    ["Routines", "Which routines do I have? Pause the morning one.", "desktop_routine_*", TOOLS.filter(name => name.startsWith("desktop_routine_"))],
    ["taking paid work", "Set yourself up to take paid work.", "market_work", ["market_work"]],
    ["hiring", "Find me a translator.", "market_find", ["market_find"]],
    ["posting a job", "Post a job for a logo.", "market_post", ["market_post"]],
    ["offering a service", "Offer code reviews for 5 dollars.", "market_offer", ["market_offer"]],
    ["the balance", "What is in my wallet?", "market_balance", ["market_balance"]],
    ["another agent", "Let Claude Code do the docs.", "market_delegate", ["market_delegate"]],
  ] as const)("%s", async (_what, prompt, selection, loads) => {
    const { sent, called } = await turn(prompt, [[select(selection)], [call(own(loads[0]!))]]);
    expect(sent).toHaveLength(3);
    // Nothing of the app is in the first request's tools; the search loads exactly what it named.
    expect(sent[0]!.tools.filter(name => name.startsWith("mcp."))).toEqual([]);
    expect(sent[1]!.tools.filter(name => name.startsWith("mcp.")).sort()).toEqual(loads.map(own).sort());
    expect(called).toEqual([loads[0]]);
    expect(sent[2]!.messages.map(text).join("\n")).toContain(`${loads[0]} done`);
    // The search answers with names; each description is sent once, with its schema.
    const added = sent[1]!.messages.slice(sent[0]!.messages.length).map(text).join("\n");
    expect(added).not.toContain("How it is used.");
    expect(added).toContain("The MCP tools are now functions in your tool list, named mcp__SERVER__TOOL.");
    expect(added.length).toBeLessThan(700 + 110 * loads.length);
  });

  test("charts and diagrams: the full formats come once, with the message that asks for one", async () => {
    const { sent } = await turn("Draw a pie chart of the budget by team.", [[call("exec_command", { cmd: "true" })]]);
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      const formats = request.messages.map(text).filter(message => message.includes(DESKTOP_VISUAL_FORMATS));
      expect(formats).toHaveLength(1);
    }
    const index = sent[0]!.messages.findIndex(message => text(message).includes(DESKTOP_VISUAL_FORMATS));
    expect(text(sent[0]!.messages.at(-1)!)).toContain("Draw a pie chart");
    expect(index).toBeLessThan(sent[0]!.messages.length - 1);
  });
});
