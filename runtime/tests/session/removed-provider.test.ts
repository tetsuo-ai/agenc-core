/**
 * A session that ran on Amazon Bedrock, which AgenC no longer has: it opens on
 * its old pair, can be read, sends nothing, and goes on after a choice.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { __installDaemonTurnDriverHooksForTest } from "../../src/app-server/background-agent-runner.js";
import { bootstrapLocalRuntimeSession } from "../../src/bin/bootstrap.js";
import { LLMModelRetiredError } from "../../src/llm/errors.js";
import { createRemovedProvider } from "../../src/llm/removed-provider.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { Session } from "../../src/session/session.js";
import { takeTuiStartupNotices } from "../../src/tui/startup-notices.js";

const NOTICE = "AgenC no longer supports Amazon Bedrock. Choose another provider with /providers.";
const NOVA = "amazon.nova-pro-v1:0";
const OWN = ["--provider", "openai-compatible", "--model", "my-model"];
const OLD = ["--provider", "amazon-bedrock", "--model", NOVA];

let home: string;
let workspace: string;
let server: Server;
let bodies: string[];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "agenc-removed-home-"));
  workspace = mkdtempSync(join(tmpdir(), "agenc-removed-ws-"));
  bodies = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      if (request.method !== "POST") return void response.end(JSON.stringify({ data: [{ id: "my-model" }] }));
      bodies.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of [
        { choices: [{ index: 0, delta: { role: "assistant", content: `answer ${bodies.length}` } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      ]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(join(home, "config.toml"),
    `config_version = 2\n[providers.openai-compatible]\nbase_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\n`);
  vi.spyOn(Session.prototype, "startMcpManager").mockResolvedValue(undefined);
  // Only this server answers. The public lists of models are empty here.
  const own = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : input).hostname === "127.0.0.1" ? own(input, init) : Promise.resolve(Response.json({})));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  takeTuiStartupNotices();
  await new Promise((resolve) => server.close(resolve));
  for (const path of [home, workspace]) rmSync(path, { recursive: true, force: true });
});

async function open(argv: readonly string[], resume: boolean) {
  const env = { ...process.env, HOME: home, AGENC_HOME: home, AGENC_WORKSPACE: workspace };
  const boot = await bootstrapLocalRuntimeSession({
    conversationId: "conv-removed-provider", resumeConversation: resume, costSummaryOnExit: false, env,
    argv: ["node", "agenc", ...argv],
    runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: true, lightMode: true }),
  });
  __installDaemonTurnDriverHooksForTest(boot.session, boot.configStore);
  return boot;
}

test("a new session on it is refused with the notice", async () => {
  await expect(open(OLD, false)).rejects.toThrow(NOTICE);
  expect(bodies).toEqual([]);
});

test("an old session opens, refuses to send, and goes on after another provider was chosen", async () => {
  const before = await open(OWN, false);
  await before.session.submit("remember the word zebra");
  await before.shutdown();
  expect(bodies).toHaveLength(1);

  const { session, configStore, shutdown } = await open(OLD, true);
  try {
    expect(session.providerService.current()).toMatchObject({ provider: "amazon-bedrock", model: NOVA });
    expect(JSON.stringify(session.snapshotHistoryMessages())).toContain("remember the word zebra");

    const events = vi.spyOn(session, "emit");
    await session.submit("do you remember it?").catch(() => undefined);
    expect(JSON.stringify(events.mock.calls)).toContain(NOTICE);
    expect(bodies).toHaveLength(1);

    // A settings reload prepares the live pair again and leaves it as it is.
    await session.prepareProviderSwitch({ provider: "amazon-bedrock", model: NOVA }, configStore.current());
    expect(session.providerService.current()).toMatchObject({ provider: "amazon-bedrock", model: NOVA });

    session.setPendingProviderSwitch({ provider: "openai-compatible", model: "my-model" });
    await session.submit("and now?");
    expect(session.providerService.current()).toMatchObject({ provider: "openai-compatible", model: "my-model" });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain("remember the word zebra");
    expect(bodies[1]).toContain("and now?");

    // Once it has moved, it cannot be put back.
    await expect(session.prepareProviderSwitch({ provider: "amazon-bedrock", model: NOVA })).rejects.toThrow(NOTICE);
  } finally {
    await shutdown();
  }
}, 60_000);

test("what such a session holds refuses every request before anything is sent", async () => {
  const provider = createRemovedProvider("amazon-bedrock", NOVA);
  const refused = expect.objectContaining({ message: NOTICE });
  await expect(provider.chat([])).rejects.toThrow(refused);
  await expect(provider.chat([])).rejects.toBeInstanceOf(LLMModelRetiredError);
  await expect(provider.chatStream([], () => {})).rejects.toThrow(refused);
  await expect(provider.healthCheck()).resolves.toBe(false);
});
