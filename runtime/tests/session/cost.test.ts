import { describe, expect, test, vi } from "vitest";
import {
  CostSidecar,
  computeUsdCostWithResolution,
  computeUsdCost,
  DEFAULT_MODEL_COSTS,
  resolveModelCostEntry,
  formatUsdCost,
  formatTokenCount,
  formatDuration,
  registerCostSummaryOnExit,
} from "./cost.js";
import {
  BUILT_IN_PROVIDER_DEFAULT_MODELS,
  BUILT_IN_PROVIDER_MODEL_CATALOG,
} from "../config/resolve-provider.js";
import { BudgetTracker } from "../conversation/token-budget.js";
import { monotonicMs } from "../../src/utils/monotonic.js";

const ZERO_COST_DEFAULT_PROVIDERS = new Set([
  "lmstudio",
  "ollama",
  "openai-compatible",
]);

describe("cost helpers", () => {
  test("formatUsdCost", () => {
    expect(formatUsdCost(0)).toBe("$0.00");
    expect(formatUsdCost(0.0001)).toBe("$0.0001");
    expect(formatUsdCost(0.5)).toBe("$0.500");
    expect(formatUsdCost(12.345)).toBe("$12.35");
  });

  test("formatTokenCount", () => {
    expect(formatTokenCount(500)).toBe("500");
    expect(formatTokenCount(1500)).toBe("1.5K");
    expect(formatTokenCount(2_500_000)).toBe("2.50M");
  });

  test("formatDuration", () => {
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(15_000)).toBe("15.0s");
    expect(formatDuration(125_000)).toBe("2m5s");
  });

  test("computeUsdCost with known model", () => {
    const usage = {
      model: "grok-4-fast",
      inputTokens: 10_000,
      outputTokens: 5_000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 15_000,
      turns: 1,
    };
    const cost = computeUsdCost(usage, DEFAULT_MODEL_COSTS);
    // input 10_000 * 0.002 / 1000 = 0.02; output 5_000 * 0.01 / 1000 = 0.05 → 0.07
    expect(cost).toBeCloseTo(0.07, 4);
  });

  test("computeUsdCost resolves provider-specific local pricing before model fallback", () => {
    const usage = {
      provider: "lmstudio",
      model: "gpt-4o",
      inputTokens: 10_000,
      outputTokens: 5_000,
      cachedInputTokens: 1_000,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 15_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(true);
    expect(resolution.matchedKey).toBe("lmstudio");
    expect(resolution.costUsd).toBe(0);
  });

  test("computeUsdCost applies hosted cached-input pricing", () => {
    const usage = {
      provider: "openai",
      model: "gpt-4o",
      inputTokens: 1_000,
      outputTokens: 0,
      cachedInputTokens: 1_000,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 1_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(true);
    expect(resolution.matchedKey).toBe("openai:gpt-4o");
    expect(resolution.costUsd).toBeCloseTo(0.00125, 8);
  });

  test("computeUsdCost only charges uncached input at full rate", () => {
    const usage = {
      provider: "openai",
      model: "gpt-4o",
      inputTokens: 2_000,
      outputTokens: 0,
      cachedInputTokens: 500,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 2_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(true);
    expect(resolution.matchedKey).toBe("openai:gpt-4o");
    expect(resolution.costUsd).toBeCloseTo(0.004375, 8);
  });

  test("computeUsdCost applies mini-model cached-input pricing", () => {
    const usage = {
      provider: "openai",
      model: "gpt-4o-mini",
      inputTokens: 1_000,
      outputTokens: 0,
      cachedInputTokens: 1_000,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 1_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(true);
    expect(resolution.matchedKey).toBe("openai:gpt-4o-mini");
    expect(resolution.costUsd).toBeCloseTo(0.000075, 8);
  });

  test.each([
    ["gpt-5.4", 0.0025, 0.00025],
    ["gpt-5.4-mini", 0.00075, 0.000075],
    ["gpt-4.1", 0.002, 0.0005],
    ["o4-mini", 0.0011, 0.000275],
  ])(
    "computeUsdCost uses current cached-input accounting for %s",
    (model, inputUsdPer1K, cachedInputUsdPer1K) => {
      const fullCache = computeUsdCostWithResolution(
        {
          provider: "openai",
          model,
          inputTokens: 1_000,
          outputTokens: 0,
          cachedInputTokens: 1_000,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
          webSearchRequests: 0,
          totalTokens: 1_000,
          turns: 1,
        },
        DEFAULT_MODEL_COSTS,
      );
      expect(fullCache.known).toBe(true);
      expect(fullCache.matchedKey).toBe(`openai:${model}`);
      expect(fullCache.costUsd).toBeCloseTo(cachedInputUsdPer1K, 8);

      const partialCache = computeUsdCostWithResolution(
        {
          provider: "openai",
          model,
          inputTokens: 2_000,
          outputTokens: 0,
          cachedInputTokens: 500,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
          webSearchRequests: 0,
          totalTokens: 2_000,
          turns: 1,
        },
        DEFAULT_MODEL_COSTS,
      );
      expect(partialCache.known).toBe(true);
      expect(partialCache.matchedKey).toBe(`openai:${model}`);
      expect(partialCache.costUsd).toBeCloseTo(
        (1.5 * inputUsdPer1K) + (0.5 * cachedInputUsdPer1K),
        8,
      );
    },
  );

  // developers.openai.com/api/docs/pricing and the model pages, Standard
  // rows for prompts up to 272K input tokens (read 2026-09-22), per 1M:
  // Astra $10 / $1 cached / $50 output, GPT-6 Sol $2 / $0.20 / $10, GPT-6
  // Luna $0.10 / $0.01 / $0.50, GPT-5.6 Sol $5 / $0.50 / $30 (2026-12-23,
  // before that a promotional $4 / $0.40 / $20), Terra $2 / $0.20 / $12,
  // GPT-5.6 Luna $0.20 / $0.02 / $1.20, GPT-5.5 $5 / $0.50 / $30, GPT-5.3 Codex
  // $1.75 / $0.175 / $14.
  test.each([
    ["gpt-6-astra", 0.01, 0.001, 0.05],
    ["gpt-6-sol", 0.002, 0.0002, 0.01],
    ["gpt-6-luna", 0.0001, 0.00001, 0.0005],
    ["gpt-5.6-sol", 0.005, 0.0005, 0.03],
    ["gpt-5.6-terra", 0.002, 0.0002, 0.012],
    ["gpt-5.6-luna", 0.0002, 0.00002, 0.0012],
    ["gpt-5.5", 0.005, 0.0005, 0.03],
    ["gpt-5.3-codex", 0.00175, 0.000175, 0.014],
  ])(
    "prices %s at its documented standard rates",
    (model, inputUsdPer1K, cachedInputUsdPer1K, outputUsdPer1K) => {
      const resolution = computeUsdCostWithResolution(
        {
          provider: "openai",
          model,
          inputTokens: 2_000,
          outputTokens: 1_000,
          cachedInputTokens: 500,
          cacheCreationInputTokens: 0,
          // Reasoning tokens are part of output_tokens and bill at the
          // output rate; there is no separate reasoning rate.
          reasoningOutputTokens: 400,
          webSearchRequests: 0,
          totalTokens: 3_000,
          turns: 1,
        },
        DEFAULT_MODEL_COSTS,
      );
      expect(resolution.known).toBe(true);
      expect(resolution.matchedKey).toBe(`openai:${model}`);
      expect(resolution.costUsd).toBeCloseTo(
        1.5 * inputUsdPer1K + 0.5 * cachedInputUsdPer1K + outputUsdPer1K,
        10,
      );
      // OpenRouter has its own published tariff, tested in openrouter-catalog.test.ts.
      for (const alias of [model, `openai/${model}`]) {
        expect(DEFAULT_MODEL_COSTS[alias]).toBe(DEFAULT_MODEL_COSTS[`openai:${model}`]);
      }
    },
  );

  test("keeps GPT-5.x ids from collapsing onto another model's price", () => {
    const matchedKey = (model: string) =>
      resolveModelCostEntry({ provider: "openai", model }, DEFAULT_MODEL_COSTS)
        ?.key ?? null;
    // Dated snapshots and documented aliases keep their model's price.
    expect(matchedKey("gpt-5.5-2026-04-23")).toBe("openai:gpt-5.5");
    expect(matchedKey("gpt-5.6")).toBe("openai:gpt-5.6-sol");
    expect(matchedKey("gpt-5-2025-08-07")).toBe("openai:gpt-5");
    expect(matchedKey("gpt-5-codex")).toBe("openai:gpt-5");
    // A Pro sibling has its own documented row, never its base model's.
    expect(matchedKey("gpt-5.5-pro")).toBe("openai:gpt-5.5-pro");
    // A dotted minor is a different model, and a sibling of a priced model
    // is not that model: unpriced beats a borrowed price.
    for (const model of [
      "gpt-5.5-turbo",
      "gpt-5.6-cyber",
      "gpt-5.6-sol-unverified",
      "gpt-5.3-codex-spark",
      "gpt-5.9",
    ]) {
      expect(matchedKey(model), model).toBeNull();
    }
  });

  test("reuses slug normalization without retaining provider prices or live registry entries", () => {
    const first = { inputUsdPer1K: 1, outputUsdPer1K: 2 };
    const updated = { inputUsdPer1K: 3, outputUsdPer1K: 4 };
    const registry: Record<string, typeof first> = {
      "openai:gpt-5.6-sol": first,
      "custom:gpt-5.6-sol": updated,
    };
    const resolve = (model: string, provider = "openai") =>
      resolveModelCostEntry({ model, provider }, registry);
    expect(resolve("gpt-5.6")?.entry).toBe(first);
    expect(resolve("gpt-5.6")?.entry).toBe(first);
    expect(resolve("gpt-5.6", "custom")?.entry).toBe(updated);
    registry["openai:gpt-5.6-sol"] = updated;
    expect(resolve("gpt-5.6")?.entry).toBe(updated);
    delete registry["openai:gpt-5.6-sol"];
    expect(resolve("gpt-5.6")).toBeNull();
    registry["openai:gpt-5.6-sol"] = first;
    for (const model of ["unpriced", "x".repeat(300), "gpt-5.6-sol-unverified"]) {
      expect(resolve(model)).toBeNull();
      expect(resolve(model)).toBeNull();
      expect(resolve("gpt-5.6")?.entry).toBe(first);
    }
  });

  test("computeUsdCost reports unknown pricing without throwing", () => {
    const usage = {
      provider: "unknown-provider",
      model: "unknown-model",
      inputTokens: 10_000,
      outputTokens: 5_000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      webSearchRequests: 0,
      totalTokens: 15_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(false);
    expect(resolution.costUsd).toBeCloseTo(4.5, 6);
    expect(resolution.costEstimated).toBe(true);
  });

  test("built-in provider defaults with authoritative pricing resolve as known costs", () => {
    for (const [provider, model] of Object.entries(
      BUILT_IN_PROVIDER_DEFAULT_MODELS,
    )) {
      if (["openrouter", "qwen-token-plan", "zai-coding-plan", "agenc", "nvidia-nim", "amazon-bedrock"].includes(provider)) continue;
      const sidecar = new CostSidecar({
        defaultProvider: provider,
        defaultModel: model,
      });
      sidecar.onEvent({
        id: `usage-${provider}`,
        seq: 1,
        msg: {
          type: "token_count",
          payload: {
            promptTokens: 1000,
            completionTokens: 500,
            totalTokens: 1500,
          },
        },
      });

      expect(
        sidecar.hasUnknownModelCost(),
        `${provider}:${model} should use a known registry entry`,
      ).toBe(false);
      expect(
        computeUsdCostWithResolution(
          sidecar.getPerModelUsage()[0]!,
          DEFAULT_MODEL_COSTS,
        ).known,
        `${provider}:${model} should resolve with known=true`,
      ).toBe(true);
      if (!ZERO_COST_DEFAULT_PROVIDERS.has(provider)) {
        expect(sidecar.getTotalCostUsd()).toBeGreaterThan(0);
      }
    }
  });

  test("prices Ollama Cloud at the published peak rate", () => {
    expect(resolveModelCostEntry({provider: "ollama-cloud", model: "deepseek-v4.1-flash"}, DEFAULT_MODEL_COSTS)?.entry)
      .toMatchObject({ inputUsdPer1K: 0.0003, outputUsdPer1K: 0.0012, cachedInputUsdPer1K: 0.000006 });
  });

  test.each(BUILT_IN_PROVIDER_MODEL_CATALOG.meta)(
    "prices Meta model %s at its published rate",
    (model) => {
      const usage = {
        provider: "meta",
        model,
        inputTokens: 1_000,
        outputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
        webSearchRequests: 0,
        totalTokens: 1_500,
        turns: 1,
      };

      expect(resolveModelCostEntry(usage, DEFAULT_MODEL_COSTS)?.entry).toMatchObject(
        model === "muse-ember-1.0"
          ? { inputUsdPer1K: 0.0001, outputUsdPer1K: 0.0005, cachedInputUsdPer1K: 0.000004 }
          : model === "muse-ember-1.1"
          ? { inputUsdPer1K: 0.00007, outputUsdPer1K: 0.00035, cachedInputUsdPer1K: 0.000002 }
          : model === "muse-wonder-1.0"
          ? { inputUsdPer1K: 0.004, outputUsdPer1K: 0.02, cachedInputUsdPer1K: 0.0002 }
          : {
            inputUsdPer1K: model.endsWith("-contributor") ? 0.0001 : 0.00125,
            outputUsdPer1K: model.endsWith("-contributor") ? 0.0002 : 0.00425,
            cachedInputUsdPer1K: model.endsWith("-contributor") ? 0.000002 : 0.00015,
          },
      );
      expect(computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS))
        .toMatchObject({ known: true });
    },
  );

  test.each(
    (["qwen"] as const).flatMap((provider) =>
      BUILT_IN_PROVIDER_MODEL_CATALOG[provider].filter(model => provider !== "qwen" || DEFAULT_MODEL_COSTS[`qwen:${model}`] === undefined).map((model) => [
        provider,
        model,
      ] as const)
    ),
  )(
    "keeps %s model %s pricing unknown without a stable authoritative rate",
    (provider, model) => {
      const usage = {
        provider,
        model,
        inputTokens: 1_000,
        outputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
        webSearchRequests: 0,
        totalTokens: 1_500,
        turns: 1,
      };

      expect(resolveModelCostEntry(usage, DEFAULT_MODEL_COSTS)).toBeNull();
      expect(computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS))
        .toMatchObject({ known: false });
    },
  );

  test.each([
    ["qwen3.8-27b", 0.0005, 0.003, 0.0001],
    ["qwen3.8-2.4t-a95b", 0.002, 0.006, 0.00025],
    ["qwen3.8-omni-flash", 0.00015, 0.00047, 0.000016],
  ] as const)("prices Qwen PAYG %s without assigning rates to Token Plan", (model, input, output, cached) => {
    expect(resolveModelCostEntry({ provider: "qwen", model }, DEFAULT_MODEL_COSTS)?.entry)
      .toMatchObject({ inputUsdPer1K: input, outputUsdPer1K: output, cachedInputUsdPer1K: cached });
    // The Token Plan is a flat subscription: never the PAYG rate, a known $0 per call.
    expect(resolveModelCostEntry({ provider: "qwen-token-plan", model }, DEFAULT_MODEL_COSTS)?.entry)
      .toMatchObject({ inputUsdPer1K: 0, outputUsdPer1K: 0, label: "plan", localZeroCost: true });
  });

  test.each(BUILT_IN_PROVIDER_MODEL_CATALOG["qwen-token-plan"])("prices Token Plan model %s as included in the plan", (model) => {
    expect(computeUsdCostWithResolution({
      provider: "qwen-token-plan", model, inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 0,
      cacheCreationInputTokens: 0, reasoningOutputTokens: 0, webSearchRequests: 0, totalTokens: 1_500, turns: 1,
    }, DEFAULT_MODEL_COSTS)).toMatchObject({ known: true, costUsd: 0 });
  });

  test("uses the current official Cerebras token rates", () => {
    expect(DEFAULT_MODEL_COSTS["cerebras:gpt-oss-120b"]).toMatchObject({
      inputUsdPer1K: 0.00035,
      outputUsdPer1K: 0.00075,
    });
    expect(DEFAULT_MODEL_COSTS["cerebras:qwen-3.8-27b"]).toMatchObject({
      inputUsdPer1K: 0.00099,
      outputUsdPer1K: 0.00149,
    });
    expect(DEFAULT_MODEL_COSTS["cerebras:gemma-4-31b"]).toMatchObject({
      inputUsdPer1K: 0.00099,
      outputUsdPer1K: 0.00149,
    });
  });

  test("uses the official Z.ai list token rates", () => {
    expect(DEFAULT_MODEL_COSTS["zai:glm-5.3"]).toMatchObject({
      inputUsdPer1K: 0.0014,
      outputUsdPer1K: 0.0044,
      cachedInputUsdPer1K: 0.00026,
      cachedInputIncludedInInputTokens: true,
    });
    expect(DEFAULT_MODEL_COSTS["zai:glm-5.3-flash"]).toMatchObject({
      inputUsdPer1K: 0.00015,
      outputUsdPer1K: 0.0005,
      cachedInputUsdPer1K: 0.00003,
      cachedInputIncludedInInputTokens: true,
    });
    expect(DEFAULT_MODEL_COSTS["zai-coding-plan:glm-5.3"])
      .toBeUndefined();
    const codingPlan = new CostSidecar({
      defaultProvider: "zai-coding-plan",
      defaultModel: "glm-5.3",
    });
    codingPlan.onEvent({
      id: "coding-plan-usage",
      seq: 1,
      msg: {
        type: "token_count",
        payload: {
          promptTokens: 1_000,
          completionTokens: 100,
          totalTokens: 1_100,
        },
      },
    });
    // The GLM Coding Plan is a flat subscription: calls are included, never unknown.
    expect(codingPlan.hasUnknownModelCost()).toBe(false);
    expect(codingPlan.getTotalCostUsd()).toBe(0);
  });

  test("uses the official Moonshot global Kimi token rates", () => {
    expect(DEFAULT_MODEL_COSTS["kimi:kimi-k3"]).toMatchObject({
      inputUsdPer1K: 0.003,
      outputUsdPer1K: 0.015,
      cachedInputUsdPer1K: 0.0003,
      cachedInputIncludedInInputTokens: true,
    });
    expect(DEFAULT_MODEL_COSTS["kimi:kimi-k2.7-code"]).toMatchObject({
      inputUsdPer1K: 0.00095,
      outputUsdPer1K: 0.004,
      cachedInputUsdPer1K: 0.00019,
    });
    expect(DEFAULT_MODEL_COSTS["kimi:kimi-k2.7-code-highspeed"])
      .toMatchObject({
        inputUsdPer1K: 0.0019,
        outputUsdPer1K: 0.008,
        cachedInputUsdPer1K: 0.00038,
      });
    expect(DEFAULT_MODEL_COSTS["kimi:kimi-k2.6"]).toMatchObject({
      inputUsdPer1K: 0.00095,
      outputUsdPer1K: 0.004,
      cachedInputUsdPer1K: 0.00016,
    });
  });

  test("current DeepSeek and Mistral defaults use their official cached-token tiers", () => {
    expect(DEFAULT_MODEL_COSTS["deepseek:deepseek-v4-flash"]).toMatchObject({
      inputUsdPer1K: 0.0003,
      outputUsdPer1K: 0.0012,
      cachedInputUsdPer1K: 0.000006,
      cachedInputIncludedInInputTokens: true,
    });
    expect(DEFAULT_MODEL_COSTS["deepseek:deepseek-v4-pro"]).toMatchObject({
      inputUsdPer1K: 0.00132,
      outputUsdPer1K: 0.00396,
      cachedInputUsdPer1K: 0.000044,
      cachedInputIncludedInInputTokens: true,
    });
    for (const model of ["deepseek-flash", "deepseek-v4-flash-vision-exp"]) {
      expect(DEFAULT_MODEL_COSTS[`deepseek:${model}`]).toBe(DEFAULT_MODEL_COSTS["deepseek:deepseek-v4-flash"]);
    }
    expect(DEFAULT_MODEL_COSTS["mistral:mistral-medium-latest"])
      .toMatchObject({
        inputUsdPer1K: 0.0015,
        outputUsdPer1K: 0.0075,
        cachedInputUsdPer1K: 0.00015,
        cachedInputIncludedInInputTokens: true,
      });
  });

  test("Grok 4.7 uses the documented base token rates", () => {
    const match = resolveModelCostEntry({ model: "grok-4.7", provider: "grok" }, DEFAULT_MODEL_COSTS);
    expect(match?.entry).toMatchObject({
      inputUsdPer1K: 0.002,
      cachedInputUsdPer1K: 0.0005,
      outputUsdPer1K: 0.006,
    });
  });

  test("every catalog grok model prices as known, under its own name and with no surcharge for reasoning", () => {
    // grok-4.3 is the grok provider default (provider-info.ts). Both it and
    // grok-build-0.1 used to mis-resolve: grok-4.3 collapsed onto the
    // reasoning entry (wrong reasoning surcharge) and grok-build-0.1 fell to
    // DEFAULT_UNKNOWN_MODEL_COST. Since DEFAULT_MODEL_COSTS feeds dollar_cap
    // enforcement, mispricing here enforces budgets at the wrong threshold.
    const grokModels = [
      "grok-4.7",
      "grok-4.6",
      "grok-4.5",
      "grok-4.3",
      "grok-build-0.1",
      "grok-4.20-0309-reasoning",
      "grok-4.20-0309-non-reasoning",
      "grok-4.20-multi-agent-0309",
    ];
    for (const model of grokModels) {
      const match = resolveModelCostEntry(
        { model, provider: "grok" },
        DEFAULT_MODEL_COSTS,
      );
      expect(match, `${model} should resolve to a known cost entry`).not.toBe(
        null,
      );
      // Resolves to its OWN key — not collapsed onto another variant.
      expect(match!.key).toMatch(new RegExp(`^(?:xai:)?${model.replaceAll(".", "\\.")}$`, "u"));
      // xAI bills reasoning tokens inside the output tokens it reports.
      expect(
        match!.entry.reasoningOutputUsdPer1K,
        `${model} should not be charged the reasoning surcharge`,
      ).toBeUndefined();
    }

    // Concretely: grok-4.3 with reasoning tokens reported is billed at the
    // plain output rate only. input 10k * 0.00125/1k = 0.0125; output
    // 5k * 0.0025/1k = 0.0125 → 0.025 (docs.x.ai/developers/models/grok-4.3,
    // 2026-12-23).
    const usage = {
      model: "grok-4.3",
      provider: "grok",
      inputTokens: 10_000,
      outputTokens: 5_000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 2_000,
      webSearchRequests: 0,
      totalTokens: 17_000,
      turns: 1,
    };
    const resolution = computeUsdCostWithResolution(usage, DEFAULT_MODEL_COSTS);
    expect(resolution.known).toBe(true);
    expect(resolution.costUsd).toBeCloseTo(0.025, 6);

    // The grok provider default specifically must be a known cost.
    const defaultModel = BUILT_IN_PROVIDER_DEFAULT_MODELS.grok;
    expect(defaultModel).toBe("grok-4.6");
    expect(
      resolveModelCostEntry(
        { model: defaultModel, provider: "grok" },
        DEFAULT_MODEL_COSTS,
      ),
    ).not.toBe(null);
  });

  // docs.x.ai/developers/models, read 2026-12-23, per 1M tokens: input, cached
  // input, output. A prompt that reaches 200K tokens pays twice as much for
  // the whole request.
  test.each([
    ["grok-4.7", 2, 0.5, 6],
    ["grok-4.6", 2, 0.5, 6],
    ["grok-4.5", 2, 0.3, 6],
    ["grok-4.3", 1.25, 0.2, 2.5],
    ["grok-4.20-0309-reasoning", 1.25, 0.2, 2.5],
    ["grok-4.20-0309-non-reasoning", 1.25, 0.2, 2.5],
    ["grok-4.20-multi-agent-0309", 1.25, 0.2, 2.5],
  ] as const)("prices %s by xAI's table, below and from 200K prompt tokens", (model, input, cached, output) => {
    const cost = (prompt: number) => computeUsdCostWithResolution({
      model, provider: "grok", inputTokens: prompt, cachedInputTokens: 50_000, outputTokens: 10_000,
      cacheCreationInputTokens: 0, reasoningOutputTokens: 4_000, webSearchRequests: 0, totalTokens: prompt + 10_000, turns: 1, singleCall: true,
    }, DEFAULT_MODEL_COSTS).costUsd;
    const at = (prompt: number) => ((prompt - 50_000) * input + 50_000 * cached + 10_000 * output) / 1_000_000;
    expect(cost(199_999)).toBeCloseTo(at(199_999), 9);
    expect(cost(200_000)).toBeCloseTo(2 * at(200_000), 9);
  });

  test("grok-4.5 uses official input, cached-input, and output pricing", () => {
    const match = resolveModelCostEntry(
      { model: "grok-4.5-latest", provider: "grok" },
      DEFAULT_MODEL_COSTS,
    );

    expect(match).toMatchObject({
      key: "grok-4.5",
      entry: {
        inputUsdPer1K: 0.002,
        cachedInputUsdPer1K: 0.0003,
        outputUsdPer1K: 0.006,
      },
    });
    expect(match?.entry.reasoningOutputUsdPer1K).toBeUndefined();
  });

  test("computeUsdCost prices cache writes and web search requests", () => {
    const usage = {
      model: "claude-sonnet-4-5",
      inputTokens: 1_000,
      outputTokens: 1_000,
      cachedInputTokens: 1_000,
      cacheCreationInputTokens: 1_000,
      reasoningOutputTokens: 0,
      webSearchRequests: 2,
      totalTokens: 2_000,
      turns: 1,
    };
    const cost = computeUsdCost(usage, DEFAULT_MODEL_COSTS);
    expect(cost).toBeCloseTo(0.04205, 6);
  });
});

describe("CostSidecar", () => {
  test("accumulates per-model token usage", () => {
    const sidecar = new CostSidecar();
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: { type: "session_meta", payload: { sessionId: "s", timestamp: "", cwd: "", originator: "", agencVersion: "0.2.0", rolloutSchemaVersion: 1, model: "grok-4-fast" } },
    });
    sidecar.onEvent({
      id: "2",
      seq: 2,
      msg: {
        type: "token_count",
        payload: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      },
    });
    sidecar.onEvent({
      id: "3",
      seq: 3,
      msg: {
        type: "token_count",
        payload: { promptTokens: 2000, completionTokens: 1000, totalTokens: 3000 },
      },
    });
    expect(sidecar.getTotalInputTokens()).toBe(3000);
    expect(sidecar.getTotalOutputTokens()).toBe(1500);
    expect(sidecar.getTotalCostUsd()).toBeGreaterThan(0);
  });

  test("keeps provider/model usage buckets separate", () => {
    const sidecar = new CostSidecar({
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
    });
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: {
        type: "token_count",
        payload: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      },
    });
    sidecar.onEvent({
      id: "2",
      seq: 2,
      msg: {
        type: "token_count",
        payload: {
          provider: "lmstudio",
          model: "gpt-4o",
          promptTokens: 1000,
          completionTokens: 500,
          totalTokens: 1500,
        },
      },
    });
    const usage = sidecar.getPerModelUsage();
    expect(usage).toHaveLength(2);
    expect(usage.map((u) => `${u.provider}/${u.model}`).sort()).toEqual([
      "lmstudio/gpt-4o",
      "openai/gpt-4o",
    ]);
    expect(sidecar.getTotalCostUsd()).toBeCloseTo(0.0075, 4);
  });

  test("tracks unknown-cost models and marks summaries", () => {
    const sidecar = new CostSidecar();
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: {
        type: "token_count",
        payload: {
          provider: "unknown-provider",
          model: "unknown-model",
          promptTokens: 1000,
          completionTokens: 500,
          totalTokens: 1500,
        },
      },
    });
    expect(sidecar.hasUnknownModelCost()).toBe(true);
    expect(sidecar.getUnknownCostModels()).toEqual([
      "unknown-provider:unknown-model",
    ]);
    expect(sidecar.formatSummary()).toContain("unknown-cost");
    expect(sidecar.formatTotalCost()).toContain("unknown model pricing");
  });

  test("tracks cache writes and web search usage", () => {
    const sidecar = new CostSidecar({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-5",
    });
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: {
        type: "token_count",
        payload: {
          promptTokens: 1000,
          completionTokens: 500,
          cachedInputTokens: 200,
          cacheCreationInputTokens: 300,
          reasoningOutputTokens: 25,
          webSearchRequests: 2,
          totalTokens: 1525,
        },
      },
    });

    const usage = sidecar.getPerModelUsage()[0]!;
    expect(usage.cacheCreationInputTokens).toBe(300);
    expect(usage.webSearchRequests).toBe(2);
    expect(sidecar.getTotalCacheCreationInputTokens()).toBe(300);
    expect(sidecar.getTotalWebSearchRequests()).toBe(2);
    expect(sidecar.getTotalCostUsd()).toBeGreaterThan(0.02);
    expect(sidecar.formatTotalCost()).toContain("300 cache write");
    expect(sidecar.formatTotalCost()).toContain("2 web search");
  });

  test("adds Anthropic reasoning on top of completion in the budget", () => {
    const tracker = new BudgetTracker();
    const sidecar = new CostSidecar({
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-5",
      budgetTracker: tracker,
    });
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: {
        type: "token_count",
        payload: {
          promptTokens: 1000,
          completionTokens: 500,
          reasoningOutputTokens: 25,
          totalTokens: 1525,
        },
      },
    });
    expect(tracker.emitted).toBe(525);
  });

  test("tracks current-session API-without-retry and tool durations", async () => {
    const sidecar = new CostSidecar();
    sidecar.addToTotalApiDuration(23);
    sidecar.addToTotalApiDurationWithoutRetries(17);
    sidecar.onEvent({
      id: "tool-start",
      seq: 1,
      msg: {
        type: "tool_call_started",
        payload: {
          callId: "tool-1",
          toolName: "Read",
          args: "{}",
        },
      },
    });
    // A timer callback does not prove that two monotonic milliseconds elapsed.
    const toolStartedAt = monotonicMs();
    while (monotonicMs() - toolStartedAt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    sidecar.onEvent({
      id: "tool-end",
      seq: 2,
      msg: {
        type: "tool_call_completed",
        payload: {
          callId: "tool-1",
          result: "ok",
          isError: false,
        },
      },
    });

    expect(sidecar.getTotalApiDurationMs()).toBe(23);
    expect(sidecar.getTotalApiDurationWithoutRetriesMs()).toBe(17);
    expect(sidecar.getTotalToolDurationMs()).toBeGreaterThan(0);
  });

  test("turn_complete does not duplicate API duration already recorded by API logging", () => {
    const sidecar = new CostSidecar();
    sidecar.onEvent({
      id: "turn-start",
      seq: 1,
      msg: { type: "turn_started", payload: { turnId: "t1" } },
    });
    sidecar.addToTotalApiDuration(23);
    sidecar.addToTotalApiDurationWithoutRetries(17);
    sidecar.onEvent({
      id: "turn-complete",
      seq: 2,
      msg: { type: "turn_complete", payload: { turnId: "t1", durationMs: 99 } },
    });

    expect(sidecar.getTotalApiDurationMs()).toBe(23);
    expect(sidecar.getTotalApiDurationWithoutRetriesMs()).toBe(17);
  });

  test("formatTotalCost includes code change totals", () => {
    const sidecar = new CostSidecar();
    sidecar.addToTotalLinesChanged(1234, 2);

    expect(sidecar.formatTotalCost()).toContain(
      "Total code changes: 1.2K lines added, 2 lines removed",
    );
  });

  test("turn_complete increments turn count for active model", () => {
    const sidecar = new CostSidecar();
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: { type: "turn_context", payload: {
        cwd: "/",
        approvalPolicy: "never",
        sandboxPolicy: "read_only",
        model: "grok-4-fast",
      } },
    });
    sidecar.onEvent({
      id: "2",
      seq: 2,
      msg: {
        type: "token_count",
        payload: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      },
    });
    sidecar.onEvent({
      id: "3",
      seq: 3,
      msg: {
        type: "turn_complete",
        payload: { turnId: "t1" },
      },
    });
    expect(sidecar.getTotalTurns()).toBe(1);
  });

  test("turn_complete increments provider-scoped usage", () => {
    const sidecar = new CostSidecar({
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
    });
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: { type: "turn_started", payload: { turnId: "t1" } },
    });
    sidecar.onEvent({
      id: "2",
      seq: 2,
      msg: {
        type: "token_count",
        payload: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      },
    });
    sidecar.onEvent({
      id: "3",
      seq: 3,
      msg: {
        type: "turn_complete",
        payload: { turnId: "t1" },
      },
    });

    expect(sidecar.getPerModelUsage()).toMatchObject([
      { provider: "openai", model: "gpt-4o", turns: 1 },
    ]);
    expect(sidecar.formatSummary()).toContain("turns=1");
  });

  test("turn_context provider id updates attribution after provider switches", () => {
    const sidecar = new CostSidecar({
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
    });
    sidecar.onEvent({
      id: "1",
      seq: 1,
      msg: { type: "turn_started", payload: { turnId: "t1" } },
    });
    sidecar.onEvent({
      id: "2",
      seq: 2,
      msg: {
        type: "turn_context",
        payload: {
          cwd: "/",
          approvalPolicy: "never",
          sandboxPolicy: "read_only",
          model: "gpt-4o",
          modelProviderId: "lmstudio",
        },
      },
    });
    sidecar.onEvent({
      id: "3",
      seq: 3,
      msg: {
        type: "token_count",
        payload: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      },
    });
    sidecar.onEvent({
      id: "4",
      seq: 4,
      msg: {
        type: "turn_complete",
        payload: { turnId: "t1" },
      },
    });

    expect(sidecar.getPerModelUsage()).toMatchObject([
      { provider: "lmstudio", model: "gpt-4o", turns: 1 },
    ]);
    expect(sidecar.getTotalCostUsd()).toBe(0);
  });

  test("lifecycle start installs and stop disposes the exit summary hook", async () => {
    const handlers: Array<() => void> = [];
    const writes: string[] = [];
    const processLike = {
      stdout: { write: (value: string) => writes.push(value) },
      on: (event: "exit", handler: () => void) => {
        handlers.push(handler);
        return processLike;
      },
      off: (event: "exit", handler: () => void) => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
        return processLike;
      },
    };
    const sidecar = new CostSidecar({
      exitSummary: {
        processLike,
        getSummary: () => "lifecycle-summary",
      },
    });

    sidecar.start();
    expect(handlers).toHaveLength(1);
    await sidecar.stop();

    expect(handlers).toHaveLength(0);
    expect(writes).toEqual(["\nlifecycle-summary\n"]);
  });

  test("exitSummary false registers no process exit hook and writes nothing on stop", async () => {
    const on = vi.spyOn(process, "on");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const sidecar = new CostSidecar({ exitSummary: false });
      sidecar.start();
      expect(on.mock.calls.filter(([event]) => event === "exit")).toHaveLength(0);
      await sidecar.stop();
      expect(write).not.toHaveBeenCalled();
    } finally {
      on.mockRestore();
      write.mockRestore();
    }
  });

  test("formatSummary produces one-line output", () => {
    const sidecar = new CostSidecar();
    const line = sidecar.formatSummary();
    expect(line).toContain("turns=0");
  });

  test("registerCostSummaryOnExit writes and unregisters the summary hook", () => {
    const sidecar = new CostSidecar();
    const handlers: Array<() => void> = [];
    const writes: string[] = [];
    const processLike = {
      stdout: { write: (value: string) => writes.push(value) },
      on: (event: string, handler: () => void) => {
        if (event === "exit") handlers.push(handler);
        return processLike;
      },
      off: (event: string, handler: () => void) => {
        if (event === "exit") {
          const index = handlers.indexOf(handler);
          if (index >= 0) handlers.splice(index, 1);
        }
        return processLike;
      },
    };

    const dispose = registerCostSummaryOnExit(sidecar, {
      processLike,
      getSummary: () => "summary",
    });
    expect(handlers).toHaveLength(1);
    handlers[0]!();
    expect(writes).toEqual(["\nsummary\n"]);

    dispose();
    expect(handlers).toHaveLength(0);
  });
});

test("Haiku 5.5 session cost keeps per-request tiers and one-hour writes across multiple turns", () => {
  const sidecar = new CostSidecar({ defaultProvider: "anthropic", defaultModel: "claude-haiku-5-5" });
  for (const [seq, promptTokens] of [60_000, 60_001, 60_000].entries()) {
    sidecar.onEvent({ id: String(seq), seq, msg: { type: "token_count", payload: {
      model: "claude-haiku-5-5", provider: "anthropic", promptTokens, completionTokens: 1000,
      cachedInputTokens: 20_000, cacheCreationInputTokens: 20_000, cacheCreation1hInputTokens: 10_000,
      totalTokens: promptTokens + 41_000,
    } } });
  }
  const short = (60_000 * 0.1 + 1000 * 0.5 + 20_000 * 0.01 + 10_000 * 0.125 + 10_000 * 0.2) / 1e6;
  const long = (60_001 * 0.5 + 1000 * 2.5 + 20_000 * 0.05 + 10_000 * 0.625 + 10_000 * 1) / 1e6;
  expect(sidecar.getTotalCostUsd()).toBeCloseTo(2 * short + long, 10);
  expect(sidecar.getPerModelUsage()[0]?.cacheCreation1hInputTokens).toBe(30_000);
});
