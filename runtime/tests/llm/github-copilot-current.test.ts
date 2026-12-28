/**
 * GitHub Copilot's list of 2026-12-25: what is offered, what a retired model
 * is answered with, and a whole session turn on the new models. Chat models
 * answer on /chat/completions, GPT, MAI Code 2 and Grok 4.7 on /responses.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { resolveCanonicalStartupSelection } from "../../src/bin/startup-selection.js";
import { readModelMenuSnapshot } from "../../src/commands/model-menu-snapshot.js";
import { resolveHomeContext } from "../../src/config/home.js";
import { defaultConfig } from "../../src/config/schema.js";
import { isLLMPreGenerationRejection, LLMModelRetiredError } from "../../src/llm/errors.js";
import { assertModelCatalogSelection, retiredModelNotice } from "../../src/llm/model-catalog-selection.js";
import { createProvider } from "../../src/llm/provider.js";
import { GITHUB_COPILOT_MODEL_IDS, GITHUB_COPILOT_RETIRED_MODEL_CATALOG } from "../../src/llm/registry/github-copilot-models.js";
import { listRegisteredModelCatalogEntries } from "../../src/llm/registry/model-catalog.js";
import { BUILT_IN_PROVIDER_DEFAULT_MODELS, BUILT_IN_PROVIDER_MODEL_CATALOG } from "../../src/llm/registry/provider-info.js";
import { isTransientProviderError } from "../../src/recovery/api-errors.js";
import { DEFAULT_MODEL_COSTS, resolveModelCostEntry } from "../../src/session/cost.js";
import { chatTurn, PNG, responsesTurn, runModelTurn } from "../helpers/provider-model-session.js";

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const RETIRED = [
  ["claude-sonnet-4.6", "2026-09-01", "claude-sonnet-5.6"],
  ["claude-opus-4.7", "2026-10-02", "claude-opus-5.6"],
  ["gemini-3.5-flash", "2026-10-02", "gemini-helium"],
  ["gemini-3.6-flash", "2026-10-02", "gemini-helium"],
  ["kimi-k2.7-code", "2026-10-02", "kimi-k3.1-pro"],
  ["gemini-3.7-flash", "2026-10-19", "gemini-helium"],
  ["gpt-5-mini", "2026-10-19", "gpt-6.1-terra"],
  ["gpt-5.4", "2026-10-19", "gpt-6.2-sol"],
  ["gpt-5.4-mini", "2026-10-19", "gpt-6.1-terra"],
  ["gpt-5.5", "2026-10-19", "gpt-6.2-sol"],
  ["claude-opus-4.8", "2026-11-16", "claude-opus-5.6"],
  ["claude-opus-5", "2026-11-16", "claude-opus-5.6"],
  ["gpt-5.6-terra", "2026-11-16", "gpt-6.1-terra"],
  ["claude-fable-5", "2026-12-14", "claude-fable-5.2"],
  ["claude-haiku-4.5", "2026-12-14", "claude-haiku-5.5"],
  ["gemini-3.8-flash", "2026-12-14", "gemini-helium"],
  ["gemini-4-argon", "2026-12-14", "gemini-4-carbon"],
  ["grok-4.6", "2026-12-14", "grok-4.7"],
  ["kimi-k3", "2026-12-18", "kimi-k3.1-pro"],
  ["mai-code-1.1-flash", "2026-12-18", "mai-code-2-flash"],
] as const;
const HI = [{ role: "user" as const, content: "hi" }];

describe("models GitHub Copilot retired", () => {
  test("holds the retirement table and names a model of today's list for each", () => {
    expect(GITHUB_COPILOT_RETIRED_MODEL_CATALOG.map(row => [row.model, row.retiresOn, row.replacedBy])).toEqual(RETIRED);
    const offered = new Set<string>(GITHUB_COPILOT_MODEL_IDS);
    for (const [model, , replacedBy] of RETIRED) {
      expect(offered.has(model), model).toBe(false);
      expect(offered.has(replacedBy), replacedBy).toBe(true);
      expect(BUILT_IN_PROVIDER_MODEL_CATALOG.github).not.toContain(`github:copilot:${model}`);
    }
    // Date-only rows: no list and no capability lookup finds them.
    expect(listRegisteredModelCatalogEntries("github")).toEqual([]);
    expect(offered.has(BUILT_IN_PROVIDER_DEFAULT_MODELS.github)).toBe(true);
  });

  test.each(RETIRED)("%s is refused before anything is sent, naming the replacement", async (model, date, replacedBy) => {
    const sentence = `GitHub Copilot retired '${model}' on ${date}. Pick '${replacedBy}' instead.`;
    for (const spelling of [model, `github:copilot:${model}`, `copilot:${model.toUpperCase()}`]) {
      const fetchImpl = vi.fn<typeof fetch>();
      const provider = createProvider("github", { apiKey: "test-key", model: spelling, extra: { fetchImpl, maxRetries: 0 } });
      const refused = await provider.chat(HI).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(LLMModelRetiredError);
      // Settled at zero usage and never tried again.
      expect(isLLMPreGenerationRejection(refused, "github")).toBe(true);
      expect(isTransientProviderError(refused)).toBe(false);
      await expect(provider.chatStream(HI, () => {})).rejects.toThrow(sentence);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(retiredModelNotice("github", spelling)).toBe(sentence);
      expect(() => assertModelCatalogSelection({}, "github", spelling)).toThrow(new Error(sentence));
    }
    // The day before it still answered.
    expect(retiredModelNotice("github", model, new Date(Date.parse(`${date}T00:00:00Z`) - 1))).toBeUndefined();
  });

  test("a saved setting still starts and is told what to pick", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = { ...defaultConfig(), model_provider: "github", model: "claude-opus-5" };
    expect(resolveCanonicalStartupSelection({ config, env: {} })).toMatchObject({ provider: "github", model: "claude-opus-5" });
    expect(warn.mock.calls).toEqual([["GitHub Copilot retired 'claude-opus-5' on 2026-11-16. Pick 'claude-opus-5.6' instead."]]);
  });

  test("/model offers today's list and shows a session's own retired model as such", () => {
    const home = mkdtempSync(join(tmpdir(), "copilot-models-"));
    homes.push(home);
    const environment = { AGENC_HOME: home };
    const rows = (model: string) => readModelMenuSnapshot({ argsRaw: "", cwd: home, home, session: {
      state: { unsafePeek: () => ({ sessionConfiguration: { provider: { slug: "github" }, collaborationMode: { model } }, history: [] }) },
      activeTurn: { unsafePeek: () => null },
      services: { providerEnvironment: environment, configStore: {
        homeContext: resolveHomeContext(environment, { platformHome: home }), current: () => ({}),
      } },
    } } as never).rows.filter(row => row.provider === "github");
    const offered = rows("gpt-5.3-codex").map(row => row.displayModel);
    expect([...offered].sort()).toEqual([...GITHUB_COPILOT_MODEL_IDS].sort());
    expect(rows("gpt-5.5").find(row => row.displayModel === "gpt-5.5")).toMatchObject({ selectable: false, status: "current" });
  });

  test("a model of today's list, a private one and a vendor id are left alone", () => {
    for (const model of [...GITHUB_COPILOT_MODEL_IDS, "enterprise-private-model", "openai/gpt-5.4", "gpt-5.4-nano"]) {
      expect(retiredModelNotice("github", model), model).toBeUndefined();
    }
  });
});

describe("the models Copilot sells now", () => {
  test("every one has Copilot's own price, not another provider's", () => {
    for (const model of GITHUB_COPILOT_MODEL_IDS) {
      const price = resolveModelCostEntry({ provider: "github", model }, DEFAULT_MODEL_COSTS);
      expect(price?.key, model).toBe(`github:${model}`);
      expect(price?.entry.webSearchUsdPerRequest, model).toBeUndefined();
    }
    const rates = (model: string) => resolveModelCostEntry({ provider: "github", model }, DEFAULT_MODEL_COSTS)!.entry;
    expect(rates("claude-haiku-5.5").longContext).toMatchObject({ aboveInputTokens: 100_000, rates: { inputUsdPer1K: 0.0005 } });
    expect(rates("gpt-6.3-astra").longContext).toMatchObject({ aboveInputTokens: 272_000, rates: { outputUsdPer1K: 0.06 } });
    expect(rates("grok-4.7")).toMatchObject({ cachedInputUsdPer1K: 0.0005, longContext: { aboveInputTokens: 200_000 } });
  });

  // 600 fresh, 400 cached and 100 out in each of three calls, at the row's price.
  test.each([
    ["claude-opus-5.6", 4, 0.2, 20], ["claude-sonnet-5.6", 2, 0.1, 10], ["claude-fable-5.2", 8, 0.2, 40],
    ["gemini-4-carbon", 4, 0.2, 20], ["gemini-4-neon", 3, 0.15, 15], ["gemini-helium", 1.5, 0.075, 7.5],
    ["kimi-k3.1-pro", 2, 0.2, 10],
  ] as const)("runs a whole session turn on %s over Chat Completions", async (model, input, cached, output) => {
    const turn = await runModelTurn({ provider: "github", model, picture: true, answer: chatTurn(model, {}) });
    expect(turn.errors).toEqual([]);
    expect(turn.requests.map(request => request.url)).toEqual(Array(3).fill("https://api.githubcopilot.com/chat/completions"));
    const first = turn.requests[0]!.body;
    expect(first.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining("You are AgenC") });
    expect(JSON.stringify(first.messages[1])).toContain(PNG);
    expect(first.stream).toBe(true);
    expect(turn.calls.map(call => `${call.name} ${call.city}`)).toEqual(["city_time Oslo", "city_weather Bergen", "city_weather Bergen"]);
    expect(turn.requests[2]!.body.messages.map((message: { role: string }) => message.role))
      .toEqual(["system", "user", "assistant", "tool", "tool", "assistant", "tool"]);
    expect(turn.answer).toBe("Oslo 12:00, Bergen rain.");
    expect(turn.cost).toMatchObject({ hasUnknownCost: false });
    expect(turn.cost.totalCostUsd).toBeCloseTo(3 * (600 * input + 400 * cached + 100 * output) / 1e6, 10);
  });

  test.each([
    ["gpt-6.3-astra", 8, 0.4, 40], ["gpt-6.2-astra", 8, 0.4, 40], ["gpt-6.2-sol", 2, 0.1, 10], ["gpt-6.1-terra", 1, 0.05, 5],
    ["mai-code-2", 1, 0.05, 5], ["mai-code-2-flash", 0.1, 0.01, 0.5], ["grok-4.7", 2, 0.5, 6],
  ] as const)("runs a whole session turn on %s over Responses", async (model, input, cached, output) => {
    const turn = await runModelTurn({ provider: "github", model, picture: true, answer: responsesTurn(model) });
    expect(turn.errors).toEqual([]);
    expect(turn.requests.map(request => request.url)).toEqual(Array(3).fill("https://api.githubcopilot.com/responses"));
    const first = turn.requests[0]!.body;
    expect(first.instructions).toContain("You are AgenC");
    expect(JSON.stringify(first.input)).toContain(PNG);
    expect(turn.calls.map(call => `${call.name} ${call.city}`)).toEqual(["city_time Oslo", "city_weather Bergen", "city_weather Bergen"]);
    const kinds = (turn.requests[2]!.body.input as Array<{ type: string }>).map(item => item.type);
    expect(kinds.filter(kind => kind === "function_call")).toHaveLength(3);
    expect(kinds.filter(kind => kind === "function_call_output")).toHaveLength(3);
    expect(turn.answer).toBe("Oslo 12:00, Bergen rain.");
    expect(turn.cost).toMatchObject({ hasUnknownCost: false });
    expect(turn.cost.totalCostUsd).toBeCloseTo(3 * (600 * input + 400 * cached + 100 * output) / 1e6, 10);
  });
});
