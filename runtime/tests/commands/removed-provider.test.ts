/** Commands, menus and sub-agents on Amazon Bedrock, which AgenC no longer has. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { assertCrossProviderAllowed, resolveChildSelection } from "../../src/agents/cross-provider.js";
import { runAgenCConfigCli } from "../../src/bin/config-cli.js";
import { configCommand } from "../../src/commands/config.js";
import { readModelMenuSnapshot } from "../../src/commands/model-menu-snapshot.js";
import { modelCommand } from "../../src/commands/model.js";
import { readProviderUsageDetail } from "../../src/commands/provider-usage.js";
import { providerCommand } from "../../src/commands/provider.js";
import { readProvidersHubSnapshot } from "../../src/commands/providers-hub-snapshot.js";
import type { SlashCommand, SlashCommandContext } from "../../src/commands/types.js";
import { resolveHomeContext } from "../../src/config/home.js";
import { defaultConfig, type AgenCConfig } from "../../src/config/schema.js";
import type { Session } from "../../src/session/session.js";

const NOTICE = "AgenC no longer supports Amazon Bedrock. Choose another provider with /providers.";
const NOVA = "amazon.nova-pro-v1:0";
let home: string;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agenc-removed-command-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function session(provider: string, model: string, config: Partial<AgenCConfig> = {}) {
  const configuration = { provider: { slug: provider }, collaborationMode: { model } };
  return {
    state: { unsafePeek: () => ({ sessionConfiguration: configuration, history: [] }) },
    sessionConfiguration: configuration,
    activeTurn: { unsafePeek: () => null },
    abortTerminal: vi.fn(),
    modelInfo: { slug: model },
    pendingProviderSwitch: null as unknown,
    services: {
      configStore: {
        homeContext: resolveHomeContext({ AGENC_HOME: home }, { platformHome: home }),
        current: () => ({ ...defaultConfig(), ...config }),
      },
      providerEnvironment: Object.freeze({ XAI_API_KEY: "key", OPENAI_API_KEY: "key" }),
    },
    setPendingProviderSwitch(next: unknown) { this.pendingProviderSwitch = next; },
  };
}

type FakeSession = ReturnType<typeof session>;

const context = (on: FakeSession, argsRaw = ""): SlashCommandContext =>
  ({ session: on as unknown as Session, argsRaw, cwd: home, home });

/** What a person reads after a command. */
async function answer(command: SlashCommand, on: FakeSession, argsRaw: string): Promise<string> {
  const result = await command.execute(context(on, argsRaw));
  return result.kind === "error" ? result.message : result.kind === "text" ? result.text : result.kind;
}

describe("choosing it", () => {
  test.each([
    ["/provider", providerCommand, "amazon-bedrock"],
    ["/provider with a model", providerCommand, `amazon-bedrock ${NOVA}`],
    ["/model with its name", modelCommand, `amazon-bedrock:${NOVA}`],
    ["/model with an id only it used", modelCommand, NOVA],
    ["/config profile", configCommand, "profile aws"],
  ])("%s is refused with the notice, and the session stays where it is", async (_name, command, args) => {
    const on = session("openai", "gpt-6.2-astra", {
      profiles: { aws: { model_provider: "amazon-bedrock", model: NOVA } },
    } as Partial<AgenCConfig>);
    expect(await answer(command, on, args)).toContain(NOTICE);
    expect(on.pendingProviderSwitch).toBeNull();
  });

  test("agenc config set refuses it and keeps the file", async () => {
    const path = join(home, "config.toml");
    writeFileSync(path, 'config_version = 2\nmodel_provider = "openai"\n');
    const io = { stdout: { write: vi.fn() }, stderr: { write: vi.fn() } };
    const run = runAgenCConfigCli(
      { kind: "set", key: "model_provider", value: "amazon-bedrock" } as never,
      { agencHome: home, io } as never,
    );
    await run.catch((error: Error) => io.stderr.write(error.message));
    expect(io.stderr.write.mock.calls.join("")).toContain(NOTICE);
    expect(readFileSync(path, "utf8")).toContain('model_provider = "openai"');
  });

  test("/usage for it says so", async () => {
    const result = await readProviderUsageDetail(context(session("openai", "gpt-6.2-astra")), "amazon-bedrock", {});
    expect(result).toEqual({ kind: "error", message: NOTICE });
  });
});

describe("a session that is still on it", () => {
  const old = () => session("amazon-bedrock", NOVA, { model_provider: "amazon-bedrock", model: NOVA });

  test("the menus offer every provider, none of them as the current one", () => {
    const hub = readProvidersHubSnapshot(context(old()));
    expect(hub.currentProvider).toBe("amazon-bedrock");
    expect(hub.rows.map((row) => row.provider)).toContain("grok");
    expect(hub.rows.map((row) => row.provider)).not.toContain("amazon-bedrock");
    expect(hub.rows.filter((row) => row.connection === "current")).toEqual([]);

    const models = readModelMenuSnapshot(context(old()));
    expect(models.rows.length).toBeGreaterThan(0);
    expect(models.rows.filter((row) => row.status === "current")).toEqual([]);
    expect(models.rows.some((row) => row.model === NOVA)).toBe(false);
  });

  test.each([
    ["/provider grok", providerCommand, "grok", { provider: "grok" }],
    ["/model grok-4.6", modelCommand, "grok-4.6", { provider: "grok", model: "grok-4.6" }],
    ["/model openai:gpt-6.2-astra", modelCommand, "openai:gpt-6.2-astra", { provider: "openai", model: "gpt-6.2-astra" }],
  ])("%s moves it", async (_name, command, args, chosen) => {
    const on = old();
    await answer(command, on, args);
    expect(on.pendingProviderSwitch).toMatchObject(chosen);
  });
});

describe("a sub-agent on it", () => {
  test("is refused with the notice, by provider or by model", async () => {
    const on = { ...session("openai", "gpt-6.2-astra") } as unknown as Session;
    await expect(resolveChildSelection(on, "amazon-bedrock", NOVA)).rejects.toThrow(NOTICE);
    await expect(resolveChildSelection(on, undefined, `amazon-bedrock/${NOVA}`)).rejects.toThrow(NOTICE);
  });

  test("a list that is empty without it allows no other provider", () => {
    const on = session("openai", "gpt-6.2-astra", {
      agents: { cross_provider_enabled: true, allowed_providers: [] },
    } as Partial<AgenCConfig>) as unknown as Session;
    expect(() => assertCrossProviderAllowed(on, "deepseek")).toThrow("not allowed for subagents");
  });
});
