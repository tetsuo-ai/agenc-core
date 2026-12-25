import { describe, expect, test } from "vitest";

import {
  buildProviderModelCatalog,
  mergeProviderModelLayer,
  resolveProviderModelInput,
  resolveProviderModelLayer,
  resolveProviderSlugOrThrow,
  UnknownProviderError,
} from "../../src/config/provider-model-authority.js";
import {
  AmbiguousModelError,
  defaultConfig,
  mergeConfigs,
} from "../../src/config/schema.js";

describe("provider/model configuration authority", () => {
  test("reports unknown providers with a stable typed error", () => {
    let error: unknown;
    try {
      resolveProviderSlugOrThrow("not-a-provider");
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(UnknownProviderError);
    expect(error).toMatchObject({
      provider: "not-a-provider",
      expectedProviders: expect.arrayContaining(["grok", "openai"]),
    });
  });

  test("does not let the current pair teach the model catalog", () => {
    const catalog = buildProviderModelCatalog(
      mergeConfigs(defaultConfig(), {
        model_provider: "grok",
        model: "private-openai-model",
      }),
    );

    expect(catalog.grok).not.toContain("private-openai-model");
  });

  test("provider-only selection resets to that provider's built-in default", () => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "openai",
      }),
    ).toMatchObject({ model_provider: "openai", model: "gpt-6.2-astra" });
  });

  test("provider-only selection respects that provider's configured default", () => {
    const base = mergeConfigs(defaultConfig(), {
      providers: { openai: { default_model: "private-openai-model" } },
    });

    expect(
      resolveProviderModelLayer(base, { model_provider: "openai" }),
    ).toMatchObject({
      model_provider: "openai",
      model: "private-openai-model",
    });
  });

  test("defaults Gemini to 3.8 Flash while keeping 3.1 Pro Preview selectable", () => {
    const base = defaultConfig();
    expect(
      resolveProviderModelLayer(base, { model_provider: "gemini" }),
    ).toMatchObject({ model_provider: "gemini", model: "gemini-3.8-flash" });
    expect(buildProviderModelCatalog(base).gemini).toEqual(
      expect.arrayContaining(["gemini-3.8-flash", "gemini-3.1-pro-preview"]),
    );
    expect(
      resolveProviderModelLayer(base, {
        model_provider: "gemini",
        model: "gemini-3.1-pro-preview",
      }),
    ).toMatchObject({ model_provider: "gemini", model: "gemini-3.1-pro-preview" });
  });

  test("provider-only selection restores an explicit top-level pair", () => {
    const base = mergeConfigs(defaultConfig(), {
      model_provider: "openai",
      model: "gpt-5-mini",
      providers: { openai: { default_model: "gpt-5" } },
    });

    expect(
      resolveProviderModelLayer(base, { model_provider: "openai" }),
    ).toMatchObject({
      model_provider: "openai",
      model: "gpt-5-mini",
    });
  });

  test.each([
    ["gpt-5", "openai", "gpt-5"],
    ["claude-opus-4-7", "anthropic", "claude-opus-4-7"],
    ["amazon.nova-pro-v1:0", "amazon-bedrock", "amazon.nova-pro-v1:0"],
    ["github:copilot", "github", "gpt-5.3-codex"],
  ])(
    "known model-only selection couples %s to %s",
    (model, provider, expectedModel) => {
      expect(
        resolveProviderModelLayer(defaultConfig(), { model }),
      ).toMatchObject({ model_provider: provider, model: expectedModel });
    },
  );

  test.each([
    { model: "github:copilot:gpt-5.3-codex" },
    { model: "GitHub:Copilot:gpt-5.3-codex" },
    { model: "github:gpt-5.3-codex" },
    { model_provider: "github", model: "gpt-5.3-codex" },
    {
      model_provider: "github",
      model: "github:copilot:gpt-5.3-codex",
    },
  ])("canonicalizes Copilot selection %#", (layer) => {
    expect(resolveProviderModelLayer(defaultConfig(), layer)).toMatchObject({
      model_provider: "github",
      model: "gpt-5.3-codex",
    });
  });

  test("keeps a bare shared Copilot slug owned by its native provider", () => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model: "gpt-5.3-codex",
      }),
    ).toMatchObject({
      model_provider: "openai",
      model: "gpt-5.3-codex",
    });
  });

  test("a model Copilot retired stays with Copilot when Copilot was selected", () => {
    // Anthropic still sells claude-opus-5 under the same id.
    for (const model of ["claude-opus-5", "claude-fable-5", "gpt-5.5", "github:copilot:claude-opus-5"]) {
      const local = model.replace("github:copilot:", "");
      expect(resolveProviderModelLayer(defaultConfig(), { model_provider: "github", model }))
        .toMatchObject({ model_provider: "github", model: local });
      expect(resolveProviderModelInput(defaultConfig(), "github", model)).toEqual({ provider: "github", model: local });
    }
    // Alone, or on its own provider, the id is the native provider's.
    expect(resolveProviderModelLayer(defaultConfig(), { model: "claude-opus-5" }))
      .toMatchObject({ model_provider: "anthropic", model: "claude-opus-5" });
    expect(resolveProviderModelInput(defaultConfig(), "anthropic", "claude-opus-5"))
      .toEqual({ provider: "anthropic", model: "claude-opus-5" });
  });

  test("unknown bare models stay on the inherited provider", () => {
    const base = mergeConfigs(defaultConfig(), {
      model_provider: "openai",
      model: "gpt-5",
    });

    expect(
      resolveProviderModelLayer(base, { model: "private-openai-model" }),
    ).toMatchObject({
      model_provider: "openai",
      model: "private-openai-model",
    });
  });

  test("a bare Claude Opus 5.5 slug selects Anthropic from another provider", () => {
    const base = mergeConfigs(defaultConfig(), {
      model_provider: "openai",
      model: "gpt-5",
    });

    expect(
      resolveProviderModelLayer(base, { model: "claude-opus-5-5" }),
    ).toMatchObject({ model_provider: "anthropic", model: "claude-opus-5-5" });
    // Opus 5 is legacy but stays selectable the same way.
    expect(
      resolveProviderModelLayer(base, { model: "claude-opus-5" }),
    ).toMatchObject({ model_provider: "anthropic", model: "claude-opus-5" });
  });

  test("unknown model-only partial layers remain partial without a provider", () => {
    expect(
      resolveProviderModelLayer({}, { model: "profile-private-model" }),
    ).toEqual({ model: "profile-private-model" });
  });

  test("a live provider qualifier explicitly selects an unknown model", () => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model: "openai:private-openai-model",
      }),
    ).toMatchObject({
      model_provider: "openai",
      model: "private-openai-model",
    });
  });

  test("ambiguous model-only selection fails", () => {
    const base = mergeConfigs(defaultConfig(), {
      providers: {
        grok: { default_model: "shared-model" },
        openai: { default_model: "shared-model" },
      },
    });

    expect(() =>
      resolveProviderModelLayer(base, { model: "shared-model" })
    ).toThrow(AmbiguousModelError);
  });

  test("an explicit provider disambiguates a shared model", () => {
    const base = mergeConfigs(defaultConfig(), {
      providers: {
        grok: { default_model: "shared-model" },
        openai: { default_model: "shared-model" },
      },
    });

    expect(
      resolveProviderModelLayer(base, {
        model_provider: "openai",
        model: "shared-model",
      }),
    ).toMatchObject({ model_provider: "openai", model: "shared-model" });
  });

  test("the retired AgenC account provider is not a provider/model route", () => {
    expect(buildProviderModelCatalog()).not.toHaveProperty("agenc");
    expect(() => mergeProviderModelLayer({}, {
      model_provider: "agenc",
      model: "deepseek/deepseek-v4.1-flash",
    })).toThrow(/unknown provider 'agenc'/u);
  });

  test("an explicit OpenRouter pair keeps a vendor/model id that only NIM lists", () => {
    // Like poolside/laguna-xs-2.1 on 2026-11-20: NIM serves it, OpenRouter stopped listing it.
    const model = "vendor/served-on-nim-only";
    const base = mergeConfigs(defaultConfig(), { providers: { "nvidia-nim": { default_model: model } } });
    expect(buildProviderModelCatalog(base)["nvidia-nim"]).toContain(model);
    expect(buildProviderModelCatalog(base).openrouter).not.toContain(model);
    for (const provider of ["openrouter", "nvidia-nim"] as const) {
      expect(resolveProviderModelLayer(base, { model_provider: provider, model }))
        .toMatchObject({ model_provider: provider, model });
    }
  });

  test("an explicit provider rejects a known foreign model", () => {
    expect(() =>
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "grok",
        model: "gpt-5",
      })
    ).toThrow(/belongs to provider 'openai'/u);
  });

  test("local Ollama keeps a model whose tag Ollama Cloud also lists", () => {
    // gpt-oss:20b and gemma4:31b are Ollama library tags and Ollama Cloud rows.
    for (const model of ["gpt-oss:20b", "gpt-oss:120b", "gemma4:31b"]) {
      expect(resolveProviderModelLayer(defaultConfig(), {
        model_provider: "ollama",
        model,
      })).toMatchObject({ model_provider: "ollama", model });
      expect(resolveProviderModelLayer(defaultConfig(), {
        model: `ollama:${model}`,
      })).toMatchObject({ model_provider: "ollama", model });
    }
    // The same tag without a provider still selects its hosted owner.
    expect(resolveProviderModelLayer(defaultConfig(), {
      model: "gpt-oss:20b",
    })).toMatchObject({ model_provider: "ollama-cloud", model: "gpt-oss:20b" });
  });

  test("an explicit provider accepts its unknown private model", () => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "openai",
        model: "private-openai-model",
      }),
    ).toMatchObject({
      model_provider: "openai",
      model: "private-openai-model",
    });
  });

  test("persists provider-local model IDs instead of family aliases", () => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "openai",
        model: "opus",
      }),
    ).toMatchObject({
      model_provider: "openai",
      model: "gpt-6.2-astra",
    });
  });

  test.each([
    ["opus", "us.anthropic.claude-opus-4-7-v1"],
    ["sonnet", "us.anthropic.claude-sonnet-4-6"],
    ["haiku", "us.anthropic.claude-haiku-4-5-20251001-v1:0"],
  ])("projects the %s alias to its Amazon Bedrock model id", (model, expected) => {
    expect(
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "amazon-bedrock",
        model,
      }),
    ).toMatchObject({ model_provider: "amazon-bedrock", model: expected });
  });

  test("applies model overrides while projecting an alias", () => {
    const override = "arn:aws:bedrock:example:opus-4-7";
    const base = mergeConfigs(defaultConfig(), {
      modelOverrides: { "claude-opus-4-7": override },
    });

    expect(
      resolveProviderModelLayer(base, {
        model_provider: "amazon-bedrock",
        model: "opus",
      }),
    ).toMatchObject({
      model_provider: "amazon-bedrock",
      model: override,
    });
  });

  test("conflicting explicit provider and model qualifier fail", () => {
    expect(() =>
      resolveProviderModelLayer(defaultConfig(), {
        model_provider: "grok",
        model: "openai:private-openai-model",
      })
    ).toThrow(/not explicitly selected provider 'grok'/u);
  });

  test.each([
    [{ model_provider: "" }, /provider selection values must be non-empty/u],
    [{ model: " " }, /model selection values must be non-empty/u],
    [
      { model: "openai:" },
      /provider-qualified model values must include a model/u,
    ],
  ])("rejects empty selection input %#", (layer, expected) => {
    expect(() => resolveProviderModelLayer(defaultConfig(), layer)).toThrow(
      expected,
    );
  });

  test("mergeProviderModelLayer applies the resolved pair atomically", () => {
    expect(
      mergeProviderModelLayer(defaultConfig(), { model_provider: "anthropic" }),
    ).toMatchObject({
      model_provider: "anthropic",
      model: "claude-opus-5-5",
    });
  });
});
