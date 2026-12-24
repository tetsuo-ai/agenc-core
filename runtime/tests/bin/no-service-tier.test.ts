/**
 * Whole sessions with a user config that asks for the priority tier and a
 * settings file for one session that says `service_tier = "default"`: what
 * each provider with a Fast tier is sent, over the bootstrap and the daemon
 * turn driver.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __installDaemonTurnDriverHooksForTest } from "../../src/app-server/background-agent-runner.js";
import { bootstrapLocalRuntimeSession } from "../../src/bin/bootstrap.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { Session } from "../../src/session/session.js";
import { ClaudeMessagesApi } from "../helpers/claude-messages-api.js";
import { controlGitBranchSpawn, git } from "./resume-prefix-harness.js";

type Body = Record<string, unknown>;
interface Sent { readonly path: string; readonly body: Body; readonly betas: string }

/** What OpenAI and xAI answer on the Responses API, at the tier that was asked for. */
function response(body: Body): Response {
  const message = { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done.", annotations: [] }] };
  const done = { id: "resp_1", object: "response", status: "completed", model: body.model, service_tier: body.service_tier ?? "default", output: [message],
    usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } };
  if (body.stream !== true) return Response.json(done);
  const events = [{ type: "response.created", response: { ...done, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: message }, { type: "response.completed", response: done }];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** One turn of a session with this user config and, on top of it, this settings file. Returns what the provider was sent. */
async function turn(provider: string, model: string, settings?: string): Promise<readonly Sent[]> {
  const home = await mkdtemp(join(tmpdir(), "st-home-")), workspace = await mkdtemp(join(tmpdir(), "st-ws-"));
  const sent: Sent[] = [], claude = new ClaudeMessagesApi();
  const standIn: typeof fetch = async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const text = init?.body ?? (input instanceof Request ? await input.text() : "{}");
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = JSON.parse(String(text)) as Body;
    sent.push({ path, body, betas: headers.get("anthropic-beta") ?? "" });
    return provider === "anthropic" ? claude.fetch(input, init) : response(body);
  };
  const providers = await import("../../src/llm/provider.js"), create = providers.createProvider;
  vi.spyOn(providers, "createProvider").mockImplementation(((name: string, options?: Parameters<typeof create>[1]) =>
    create(name as never, { ...options, extra: { ...options?.extra, fetchImpl: standIn } } as never)) as never);
  vi.spyOn(Session.prototype, "startMcpManager").mockResolvedValue(undefined);
  controlGitBranchSpawn();
  git(workspace, "init", "-q", "-b", "main");
  await writeFile(join(home, "config.toml"), 'config_version = 2\nservice_tier = "priority"\n');
  const file = join(home, "session.toml");
  if (settings !== undefined) await writeFile(file, settings);
  const env = { ...process.env, HOME: home, AGENC_HOME: home, AGENC_WORKSPACE: workspace, AGENC_PROVIDER: provider, AGENC_MODEL: model,
    ANTHROPIC_API_KEY: "test", OPENAI_API_KEY: "test", XAI_API_KEY: "test" };
  const boot = await bootstrapLocalRuntimeSession({
    apiKey: "test", conversationId: "conv-tier-1", costSummaryOnExit: false, resumeConversation: false,
    argv: ["node", "agenc", ...(settings !== undefined ? ["--config", file] : []), "--permission-mode", "default"],
    runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: true }), env,
  });
  try {
    __installDaemonTurnDriverHooksForTest(boot.session, boot.configStore);
    await boot.session.submit("Say done.");
  } finally {
    await boot.shutdown();
    for (const folder of [home, workspace]) await rm(folder, { recursive: true, force: true });
  }
  return sent.filter(({ path }) => /\/(?:messages|responses)$/.test(path));
}

const fast = ({ body, betas }: Sent): boolean =>
  body.speed === "fast" || body.service_tier === "priority" || body.service_tier === "fast" || betas.includes("fast-mode");

afterEach(() => { vi.restoreAllMocks(); });

describe.each([["anthropic", "claude-opus-5-5"], ["openai", "gpt-6.2-sol"], ["grok", "grok-4.7"]])("a session on %s with %s", (provider, model) => {
  it("asks for no Fast tier once its own settings file says default", async () => {
    const usual = await turn(provider, model);
    expect(usual.length).toBeGreaterThan(0);
    expect(usual.every(fast)).toBe(true);
    vi.restoreAllMocks();
    const own = await turn(provider, model, 'config_version = 2\nservice_tier = "default"\n');
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter(fast)).toEqual([]);
    expect(own.every(({ body }) => body.model === model)).toBe(true);
  }, 120_000);
});
