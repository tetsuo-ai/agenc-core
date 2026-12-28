import { expect, test } from "vitest";
import { computeUsdCostWithResolution, DEFAULT_MODEL_COSTS } from "../../src/session/cost.js";

const flashIds = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"];

function charge(provider: string, model: string) {
  return computeUsdCostWithResolution({ provider, model, inputTokens: 100, outputTokens: 30, totalTokens: 130,
    cachedInputTokens: 20, reasoningOutputTokens: 0, cacheCreationInputTokens: 0, turns: 1, webSearchRequests: 1,
  }, DEFAULT_MODEL_COSTS);
}

// Only the native model's server tools became token-only. https://api-docs.deepseek.com/quick_start/pricing/
test.each(flashIds)("preserves both foreign bare-ID prices for %s", model => {
  for (const provider of ["openrouter", "custom"]) {
    for (const id of [model, "deepseek:" + model]) {
      expect(charge(provider, id)).toEqual({ known: true, matchedKey: id, costUsd: 0.00081012 });
    }
  }
});

test.each(flashIds)("charges only tokens for server searches on native %s", model => {
  expect(charge("deepseek", model)).toEqual({ known: true, matchedKey: "deepseek:" + model, costUsd: 0.000060119999999999994 });
});

test("keeps the independently priced OpenRouter route and native Pro unchanged", () => {
  expect(charge("openrouter", "deepseek/deepseek-v4-flash")).toEqual({
    known: false, costEstimated: true, matchedKey: "openrouter:deepseek/deepseek-v4-flash", costUsd: 0.043000000000000003,
  });
  expect(charge("ollama-cloud", "deepseek-v4.1-flash")).toEqual({
    known: true, matchedKey: "ollama-cloud:deepseek-v4.1-flash", costUsd: 0.000060119999999999994,
  });
  expect(charge("deepseek", "deepseek-v4-pro")).toEqual({
    known: true, matchedKey: "deepseek:deepseek-v4-pro", costUsd: 0.00022528,
  });
});
