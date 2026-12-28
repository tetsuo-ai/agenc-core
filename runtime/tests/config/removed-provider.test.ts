/**
 * Amazon Bedrock is no longer a provider. Whoever has it set up still starts
 * AgenC, is told once, and chooses. No other provider takes its place.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  readStartupCliFlags,
  resolveCanonicalStartupSelection,
  resolvedStartupProfileName,
  startupConfigLayerOptions,
} from "../../src/bin/startup-selection.js";
import { assertCanonicalEnvironmentIngress } from "../../src/config/environment-ingress.js";
import { configuredModelForProvider } from "../../src/config/resolve-model.js";
import { ConfigStore } from "../../src/config/store.js";
import { BUILT_IN_PROVIDER_DEFAULT_MODELS } from "../../src/llm/registry/provider-info.js";
import { removedProviderOfModel } from "../../src/provider-identity.js";
import { resolveProviderModelSelection } from "../../src/session/provider-model-selection.js";
import { takeTuiStartupNotices } from "../../src/tui/startup-notices.js";

const NOTICE = "AgenC no longer supports Amazon Bedrock. Choose another provider with /providers.";
const NOVA = "amazon.nova-pro-v1:0";
const roots: string[] = [];

interface Setup {
  readonly user?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly argv?: readonly string[];
}

/** What a start of the CLI does up to the provider/model pair. */
async function start({ user = "", env = {}, argv = [] }: Setup) {
  const root = mkdtempSync(join(tmpdir(), "agenc-removed-provider-"));
  roots.push(root);
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(home, "config.toml"), `config_version = 2\n${user}`);
  const cli = readStartupCliFlags(["node", "agenc", ...argv]);
  const store = new ConfigStore({ home, env, cwd, ...startupConfigLayerOptions({ cli, cwd }) });
  const config = await store.reload();
  const profileName = resolvedStartupProfileName(cli, env);
  const { provider, model } = resolveCanonicalStartupSelection({
    config,
    env,
    ...(cli.model !== undefined ? { explicitModel: cli.model } : {}),
    ...(profileName !== undefined ? { profileName } : {}),
  });
  return { config, provider, model, notices: takeTuiStartupNotices().map(({ text }) => text) };
}

const pair = (provider: string, model?: string): string =>
  `model_provider = "${provider}"\n${model === undefined ? "" : `model = "${model}"\n`}`;
const OPENAI = pair("openai", "gpt-6.2-astra");

afterEach(() => {
  takeTuiStartupNotices();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a start with Amazon Bedrock set up", () => {
  const cases: readonly (readonly [name: string, setup: Setup, model: string])[] = [
    ["the saved pair", { user: pair("amazon-bedrock", NOVA) }, NOVA],
    ["the saved provider alone", { user: pair("amazon-bedrock") }, "none"],
    ["the saved provider in capitals", { user: pair("Amazon-Bedrock", NOVA) }, NOVA],
    ["a model that names it", { user: `model = "amazon-bedrock:${NOVA}"\n` }, NOVA],
    ["a model id only it used", { user: `model = "${NOVA}"\n` }, NOVA],
    ["a model of another provider beside it", { user: pair("amazon-bedrock", "grok-4.6") }, "grok-4.6"],
    ["AGENC_PROVIDER", { user: OPENAI, env: { AGENC_PROVIDER: "amazon-bedrock" } }, "none"],
    ["AGENC_PROVIDER and AGENC_MODEL", { env: { AGENC_PROVIDER: "amazon-bedrock", AGENC_MODEL: NOVA } }, NOVA],
    ["AGENC_MODEL", { user: OPENAI, env: { AGENC_MODEL: `amazon-bedrock:${NOVA}` } }, NOVA],
    ["--provider", { user: OPENAI, argv: ["--provider", "amazon-bedrock"] }, "none"],
    ["--provider and --model", { argv: ["--provider", "amazon-bedrock", "--model", NOVA] }, NOVA],
    ["--model", { user: OPENAI, argv: ["--model", `amazon-bedrock:${NOVA}`] }, NOVA],
    ["--profile", { user: `${OPENAI}[profiles.aws]\n${pair("amazon-bedrock", NOVA)}`, argv: ["--profile", "aws"] }, NOVA],
    ["AGENC_PROFILE", { user: `${OPENAI}[profiles.aws]\n${pair("amazon-bedrock")}`, env: { AGENC_PROFILE: "aws" } }, "none"],
    ["a profile that changes something else", {
      user: `${pair("amazon-bedrock", NOVA)}[profiles.ask]\napproval_policy = "untrusted"\n`, argv: ["--profile", "ask"],
    }, NOVA],
  ];

  test.each(cases)("%s: it starts, says so once, and no other provider takes over", async (_name, setup, model) => {
    expect(await start(setup)).toMatchObject({ provider: "amazon-bedrock", model, notices: [NOTICE] });
  });

  test("a model id only it used, saved or typed beside another provider, chooses nothing", async () => {
    for (const setup of [
      { user: pair("anthropic", "us.anthropic.claude-opus-4-7-v1") },
      { user: pair("grok", NOVA) },
      { user: OPENAI, argv: ["--model", "global.anthropic.claude-opus-5-5"] },
    ]) {
      expect(await start(setup)).toMatchObject({ provider: "amazon-bedrock", notices: [NOTICE] });
    }
  });

  test("a choice in a stronger place wins, without a word about it", async () => {
    const saved = pair("amazon-bedrock", NOVA);
    for (const setup of [
      { user: saved, argv: ["--provider", "openai", "--model", "gpt-6.2-astra"] },
      { user: saved, env: { AGENC_PROVIDER: "openai", AGENC_MODEL: "gpt-6.2-astra" } },
      { user: saved, argv: ["--model", "openai:gpt-6.2-astra"] },
      { user: `${saved}[profiles.mine]\n${OPENAI}`, argv: ["--profile", "mine"] },
    ]) {
      expect(await start(setup)).toMatchObject({ provider: "openai", model: "gpt-6.2-astra", notices: [] });
    }
    // The other provider without a model gets its own default, not the old id.
    expect(await start({ user: saved, argv: ["--provider", "openai"] }))
      .toMatchObject({ provider: "openai", model: BUILT_IN_PROVIDER_DEFAULT_MODELS.openai, notices: [] });
  });

  test("a server of the person's own may know such an id", async () => {
    for (const setup of [
      { user: pair("ollama", NOVA) },
      { user: pair("lmstudio", NOVA) },
      { user: `${pair("openai-compatible", NOVA)}[providers.openai-compatible]\nbase_url = "http://127.0.0.1:4010/v1"\n` },
      { user: pair("anthropic", NOVA), env: { ANTHROPIC_BASE_URL: "https://gateway.example/v1" } },
    ]) {
      const { provider, model, notices } = await start(setup);
      expect({ provider, model, notices }).toEqual({
        provider: /model_provider = "([^"]+)"/u.exec(setup.user)![1], model: NOVA, notices: [],
      });
    }
  });

  test("the AWS names people keep in their environment change nothing", async () => {
    const env = {
      AWS_ACCESS_KEY_ID: "fixture", AWS_SECRET_ACCESS_KEY: "fixture", AWS_SESSION_TOKEN: "fixture",
      AWS_REGION: "eu-west-1", AWS_BEDROCK_BASE_URL: "https://bedrock.example", AWS_BEDROCK_MODEL: NOVA,
    };
    expect(() => assertCanonicalEnvironmentIngress(env)).not.toThrow();
    expect(await start({ user: OPENAI, env })).toMatchObject({ provider: "openai", notices: [] });
  });
});

describe("other settings that name Amazon Bedrock", () => {
  test("the rest of a list stays in force", async () => {
    const { config } = await start({
      user: `${OPENAI}[agents]\nallowed_providers = ["amazon-bedrock", "deepseek"]\n` +
        `[agents.subagent_limits.amazon-bedrock]\neffort = "high"\n[agents.subagent_limits.deepseek]\neffort = "low"\n`,
    });
    expect(config.agents?.allowed_providers).toEqual(["deepseek"]);
    expect(config.agents?.subagent_limits).toEqual({ deepseek: { effort: "low" } });
  });

  test("a list that named only it allows nothing", async () => {
    const { config } = await start({
      user: `${OPENAI}[agents]\ncross_provider_enabled = true\nallowed_providers = ["amazon-bedrock"]\n`,
    });
    expect(config.agents?.allowed_providers).toEqual([]);
  });

  test("its own table loads and does nothing, and nothing falls back to it", async () => {
    const { config, provider } = await start({
      user: `${OPENAI}[providers.amazon-bedrock]\nbase_url = "https://bedrock.example"\ndefault_model = "${NOVA}"\n` +
        `[providers.openai.fallback]\nmax_failures = 2\ntargets = [{ provider = "amazon-bedrock", model = "${NOVA}" }, ` +
        `{ model = "amazon-bedrock:${NOVA}" }, { model = "gpt-6-luna" }]\n`,
    });
    expect(provider).toBe("openai");
    expect(config.providers).not.toHaveProperty("amazon-bedrock");
    expect(config.providers?.openai?.fallback).toEqual({ max_failures: 2, targets: [{ model: "gpt-6-luna" }] });
  });

  test("a model override to one of its ids does not follow an alias to another provider", async () => {
    const overrides = `[modelOverrides]\n"claude-opus-4-7" = "us.anthropic.claude-opus-4-7-v1"\n"claude-opus-5-5" = "mine"\n`;
    expect((await start({ user: `${OPENAI}${overrides}` })).config.modelOverrides).toEqual({ "claude-opus-5-5": "mine" });
    // A gateway of the person's own may serve that id.
    for (const own of [
      { user: `${OPENAI}${overrides}[providers.anthropic]\nbase_url = "https://gateway.example/v1"\n` },
      { user: `${OPENAI}${overrides}`, env: { ANTHROPIC_BASE_URL: "https://gateway.example/v1" } },
    ]) {
      expect((await start(own)).config.modelOverrides).toHaveProperty("claude-opus-4-7", "us.anthropic.claude-opus-4-7-v1");
    }
  });

  test("no other provider shows the model saved beside it as its own", async () => {
    const { config } = await start({ user: pair("amazon-bedrock", NOVA) });
    expect(config.model).toBe(NOVA);
    for (const provider of ["grok", "openai", "anthropic"] as const) {
      expect(configuredModelForProvider(config, provider)).not.toBe(NOVA);
    }
  });

  test("a policy's list of allowed models that names its ids allows the rest", () => {
    const env = {};
    const config = { model_provider: "openai", model: "gpt-6.2-astra", availableModels: [NOVA, "gpt-6.2-astra"] };
    expect(resolveCanonicalStartupSelection({ config, env }).provider).toBe("openai");
    expect(() => resolveCanonicalStartupSelection({ config: { ...config, availableModels: [NOVA] }, env }))
      .toThrow(/not allowed|not permitted|availableModels/u);
  });
});

describe("a model id that only Amazon Bedrock used", () => {
  test.each([
    NOVA, "us.amazon.nova-premier-v1:0", "anthropic.claude-sonnet-4-6", "global.anthropic.claude-opus-5-5",
    "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "apac.amazon.nova-lite-v1:0", "deepseek.v3.2", "meta.llama3-1-70b-instruct-v1:0", "moonshotai.kimi-k2.5",
    "openai.gpt-oss-120b-1:0", "xai.grok-4.6", "zai.glm-5", "writer.palmyra-x5-v1:0",
    "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6",
    "arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/amazon.nova-pro-v1:0",
  ])("%s is recognized", (model) => {
    expect(removedProviderOfModel(model)).toBe("amazon-bedrock");
  });

  test("no id another provider offers is taken for one", async () => {
    const { BUILT_IN_PROVIDER_MODEL_CATALOG } = await import("../../src/llm/registry/provider-info.js");
    const { listRegisteredModelCatalogEntries } = await import("../../src/llm/registry/model-catalog.js");
    const offered = Object.entries(BUILT_IN_PROVIDER_MODEL_CATALOG).flatMap(([provider, models]) => [
      ...models,
      ...listRegisteredModelCatalogEntries(provider).map((entry) => entry.model),
    ]);
    expect(offered.length).toBeGreaterThan(500);
    expect(offered.filter((model) => removedProviderOfModel(model) !== undefined)).toEqual([]);
  });
});

describe("a new choice of Amazon Bedrock", () => {
  const current = { provider: "openai", model: "gpt-6.2-astra" };

  test.each([
    { model_provider: "amazon-bedrock" },
    { model_provider: "amazon-bedrock", model: NOVA },
    { model: `amazon-bedrock:${NOVA}` },
    { model: NOVA },
    { model: "global.anthropic.claude-opus-5-5" },
  ])("%j is refused with the notice", (layer) => {
    const refused = expect.objectContaining({ name: "RemovedProviderError", message: NOTICE });
    expect(() => resolveProviderModelSelection({}, current, layer, {})).toThrow(refused);
  });

  test("a session on another provider is not opened again on it", () => {
    for (const layer of [{ model_provider: "amazon-bedrock" }, { model: `amazon-bedrock:${NOVA}` }]) {
      expect(() => resolveProviderModelSelection({}, current, layer, {}, { validateCatalog: false })).toThrow(NOTICE);
    }
  });

  test("a session that ran on it keeps its pair when it opens again", () => {
    const old = { provider: "amazon-bedrock", model: NOVA };
    // An old session under other settings, and one under its own.
    for (const config of [{}, { model_provider: "openai", model: "gpt-6.2-astra" }, { model_provider: "amazon-bedrock", model: NOVA }]) {
      expect(resolveProviderModelSelection(config, old, {}, {}, { validateCatalog: false }))
        .toEqual({ ...old, providerChanged: false });
    }
  });

  test("a session on it moves to whatever is chosen", () => {
    const old = { provider: "amazon-bedrock", model: NOVA };
    expect(resolveProviderModelSelection({}, old, { model_provider: "openai" }, {}))
      .toMatchObject({ provider: "openai", model: BUILT_IN_PROVIDER_DEFAULT_MODELS.openai, providerChanged: true });
    expect(resolveProviderModelSelection({}, old, { model: "claude-opus-5-5" }, {}))
      .toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", providerChanged: true });
  });
});
