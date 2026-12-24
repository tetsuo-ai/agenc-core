/**
 * Whole chats with Claude Opus 5.6 over the bootstrap and the daemon turn
 * driver, against a stand-in for the Messages API that refuses what its pages
 * say it refuses: above all a thinking block behind anything that changed.
 * Covered is what changes a conversation: a resume, new permissions, a loaded
 * tool, a summary, another model.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __installDaemonTurnDriverHooksForTest } from "../../src/app-server/background-agent-runner.js";
import { bootstrapLocalRuntimeSession } from "../../src/bin/bootstrap.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { Session } from "../../src/session/session.js";
import { ClaudeMessagesApi, type Recorded, type Step, type WireBody } from "../helpers/claude-messages-api.js";
import { controlGitBranchSpawn, git } from "./resume-prefix-harness.js";

type Boot = Awaited<ReturnType<typeof bootstrapLocalRuntimeSession>>;
const MODEL = "claude-opus-5-6";
const FILES = Array.from({ length: 4 }, (_, index) => `file${index}.txt`);

const plain = (value: unknown): string => JSON.stringify(value, (key, item: unknown) => key === "cache_control" ? undefined : item);
const blocks = (body: WireBody) => body.messages.flatMap(message => typeof message.content === "string" ? [] : message.content);
const thoughts = (content: readonly Record<string, unknown>[]): string[] =>
  content.filter(block => block.type === "thinking").map(block => String(block.thinking));
const thinkingIn = (body: WireBody): string[] => thoughts(blocks(body));
const read = (file: string): Step => [{ thinking: `I look at ${file}.` }, { tool: "FileRead", input: { file_path: file } }];
const says = (text: string): Step => [{ thinking: `I say ${text}` }, { text }];

/** Everything of `before` stands unchanged at the front of `after`, and what Claude thought for its answer came with it. */
function expectOnlyAdded(before: Recorded, after: Recorded): void {
  expect(plain([after.body.system, after.body.tools])).toBe(plain([before.body.system, before.body.tools]));
  expect(plain(after.body.messages.slice(0, before.body.messages.length))).toBe(plain(before.body.messages));
  expect(thinkingIn(after.body).slice(0, thinkingIn(before.body).length + 1)).toEqual([...thinkingIn(before.body), ...thoughts(before.answer)]);
}

class ClaudeChat {
  readonly api = new ClaudeMessagesApi();
  private boot: Boot | undefined;
  private constructor(readonly home: string, readonly workspace: string, readonly light: boolean) {}

  static async open(mode: "light" | "standard"): Promise<ClaudeChat> {
    const chat = new ClaudeChat(await mkdtemp(join(tmpdir(), "cc-home-")), await mkdtemp(join(tmpdir(), "cc-ws-")), mode === "light");
    controlGitBranchSpawn();
    git(chat.workspace, "init", "-q", "-b", "main");
    for (const [index, name] of FILES.entries()) await writeFile(join(chat.workspace, name), `line ${index}\n`.repeat(1_500));
    git(chat.workspace, "add", ".");
    git(chat.workspace, "commit", "-qm", "init");
    chat.api.aside = body => {
      const asked = plain([body.system, body.messages.at(-1)]);
      if (asked.includes("bounded conversation compactor")) {
        return says(JSON.stringify({ narrative: "Files were read.", facts: [], open_actions: [] }));
      }
      return asked.includes("<completion_gate") ? says("- [x] Read the file (FileRead).") : undefined;
    };
    const { AnthropicProvider } = await import("../../src/llm/providers/anthropic/adapter.js");
    const providers = await import("../../src/llm/provider.js");
    vi.spyOn(providers, "createProvider").mockImplementation(((_name: string, options?: { readonly model?: string }) =>
      new AnthropicProvider({ apiKey: "test", model: options?.model ?? MODEL, fetchImpl: chat.api.fetch })) as never);
    vi.spyOn(Session.prototype, "startMcpManager").mockResolvedValue(undefined);
    await chat.start(false);
    return chat;
  }

  get session(): Session {
    return this.boot!.session;
  }

  async start(resume: boolean): Promise<void> {
    const env = { ...process.env, HOME: this.home, AGENC_HOME: this.home, AGENC_WORKSPACE: this.workspace,
      AGENC_PROVIDER: "anthropic", AGENC_MODEL: MODEL };
    this.boot = await bootstrapLocalRuntimeSession({
      apiKey: "test", conversationId: "conv-claude-1", costSummaryOnExit: false, resumeConversation: resume,
      argv: ["node", "agenc", "--permission-mode", "acceptEdits"],
      runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: true, ...(this.light && { lightMode: true }) }), env,
    });
    __installDaemonTurnDriverHooksForTest(this.boot.session, this.boot.configStore);
  }

  /** One turn that reads these files and says something. Returns its own requests. */
  async turn(...files: readonly string[]): Promise<readonly Recorded[]> {
    const from = this.api.served.length;
    this.api.then(...files.map(read), says(`Read ${files.length}.`));
    await this.session.submit(`Read ${files.join(", ")}.`);
    return this.api.served.slice(from);
  }

  async stop(): Promise<void> {
    const boot = this.boot;
    this.boot = undefined;
    await boot?.shutdown();
  }

  async close(): Promise<void> {
    await this.stop().catch(() => undefined);
    for (const folder of [this.home, this.workspace]) await rm(folder, { recursive: true, force: true });
  }
}

describe.each(["light", "standard"] as const)("a %s chat with Claude Opus 5.6", mode => {
  let chat: ClaudeChat;
  afterEach(async () => {
    await chat.close();
    vi.restoreAllMocks();
  });

  it("only adds to what it sent, and sends all thinking back, in a tool loop, in the next turn and after a resume", async () => {
    chat = await ClaudeChat.open(mode);
    await chat.turn("file0.txt", "file1.txt");
    await chat.turn("file2.txt");
    await chat.stop();
    await chat.start(true);
    await chat.turn("file3.txt");
    const { served, refused } = chat.api;
    expect(refused).toEqual([]);
    for (const [index, request] of served.entries()) {
      expect(request.dropped).toEqual([]);
      if (index > 0) expectOnlyAdded(served[index - 1]!, request);
    }
    expect(thinkingIn(served.at(-1)!.body).length).toBeGreaterThan(6);
  }, 120_000);

  it("says new permissions at the end", async () => {
    chat = await ClaudeChat.open(mode);
    const before = (await chat.turn("file0.txt")).at(-1)!;
    const registry = chat.session.permissionModeRegistry;
    await registry.update({ ...registry.current(), mode: "default" });
    const [first, second] = await chat.turn("file1.txt");
    expect(chat.api.refused).toEqual([]);
    // Core takes its first note on the mode out of the history then, so the thinking begins anew.
    expect(first!.body.messages[0]).not.toEqual(before.body.messages[0]);
    expect(thinkingIn(first!.body)).toEqual([]);
    expectOnlyAdded(first!, second!);
    expect(plain(first!.body.messages.slice(-2))).toContain("This replaces the earlier version");
  }, 120_000);

  it("leaves out the thinking from before a tool was loaded, and keeps what comes after", async () => {
    chat = await ClaudeChat.open(mode);
    const before = (await chat.turn("file0.txt")).at(-1)!;
    const registry = chat.session.services.registry;
    const offered = registry.toLLMTools.bind(registry);
    vi.spyOn(registry, "toLLMTools").mockImplementation(() => [...offered(), { type: "function",
      function: { name: "LoadedLater", description: "A tool the chat found.", parameters: { type: "object", properties: {} } } }]);
    const [first, second] = await chat.turn("file1.txt");
    expect(chat.api.refused).toEqual([]);
    expect(first!.body.tools!.length).toBe(before.body.tools!.length + 1);
    expect(thinkingIn(first!.body)).toEqual([]);
    expect(thinkingIn(second!.body)).toEqual(["I look at file1.txt."]);
  }, 120_000);

  it("asks for a summary with the whole conversation in front, and starts anew behind it", async () => {
    chat = await ClaudeChat.open(mode);
    const before = (await chat.turn("file0.txt", "file1.txt")).at(-1)!;
    expect(await chat.session.partialCompactFromMessage({ messageOrdinal: 0, direction: "from" })).toMatchObject({ ok: true });
    const summary = chat.api.served.at(-1)!;
    expect(plain(summary.body)).toContain(plain(before.body.messages).slice(1, -1));
    expect(thinkingIn(summary.body).slice(0, -1)).toEqual(thinkingIn(before.body).slice(0, thinkingIn(summary.body).length - 1));
    const [first, second] = await chat.turn("file2.txt");
    expect(chat.api.refused).toEqual([]);
    expect(plain(first!.body)).toContain("Files were read.");
    expect(thinkingIn(first!.body)).toEqual([]);
    expect(thinkingIn(second!.body)).toEqual(["I look at file2.txt."]);
  }, 120_000);

  it.each([["the call", 1], ["the count before it", 0]])("goes on without thinking when the API refuses it in %s", async (where, refusedCalls) => {
    chat = await ClaudeChat.open(mode);
    chat.api.refusing = body => thinkingIn(body).length > 0 && (where !== "the call" || body.max_tokens !== undefined)
      ? "messages.3.content.0: Invalid `signature` in `thinking` block" : undefined;
    const requests = await chat.turn("file0.txt", "file1.txt");
    expect(chat.api.refused).toHaveLength(refusedCalls);
    expect(requests.flatMap(request => thinkingIn(request.body))).toEqual([]);
    expect(plain(chat.session.snapshotHistoryMessages())).toContain("Read 2.");
  }, 120_000);

  it("changes to another Claude model and back without losing what either thought", async () => {
    chat = await ClaudeChat.open(mode);
    const before = (await chat.turn("file0.txt")).at(-1)!;
    chat.session.setPendingProviderSwitch({ provider: "anthropic", model: "claude-opus-5-5" });
    const [there] = await chat.turn("file1.txt");
    chat.session.setPendingProviderSwitch({ provider: "anthropic", model: MODEL });
    const [back] = await chat.turn("file2.txt");
    expect(chat.api.refused).toEqual([]);
    expect([before, there, back].map(request => request!.body.model)).toEqual([MODEL, "claude-opus-5-5", MODEL]);
    // Opus 5.5 cannot read what 5.6 thought. The API leaves it out, and 5.6 reads all of it again.
    expect(there!.dropped).toHaveLength(thinkingIn(there!.body).length);
    expect(back!.dropped).toEqual([]);
    expectOnlyAdded(before, there!);
    expectOnlyAdded(there!, back!);
  }, 120_000);
});
