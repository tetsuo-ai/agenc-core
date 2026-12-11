import { describe, expect, test, vi } from "vitest";

import type { AgenCConfig } from "../../../utils/config.js";
import { DEFAULT_MODEL_COSTS, resolveModelCostEntry } from "../../../session/cost.js";
import { assertModelCatalogSelection } from "../../model-catalog-selection.js";
import { ModelMetadataResolver } from "../../model-metadata.js";
import { createProvider, readProviderIdentity } from "../../provider.js";
import { TrustedRouterProvider } from "./index.js";

const EMPTY_CONFIG = {} as unknown as AgenCConfig;

function successfulChat(model: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      id: "chatcmpl_trustedrouter",
      model,
      usage: { completion_tokens: 1, prompt_tokens: 3, total_tokens: 4 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

describe("TrustedRouter provider", () => {
  test("sends Chat Completions to the built-in endpoint with the key as a bearer token", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(successfulChat("trustedrouter/auto"));
    const provider = createProvider("trustedrouter", {
      apiKey: "trustedrouter-test",
      extra: { fetchImpl },
    });
    expect(provider).toBeInstanceOf(TrustedRouterProvider);
    expect(readProviderIdentity(provider)).toBe("trustedrouter");

    const response = await provider.chat([{ role: "user", content: "hello" }]);

    expect(response.content).toBe("ok");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.trustedrouter.com/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer trustedrouter-test");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "trustedrouter/auto" });
  });

  test("refuses to build without a key", () => {
    expect(() => createProvider("trustedrouter", {})).toThrow(/trustedrouter.*apiKey/i);
  });

  test("accepts any model id, because the router's own list owns them", () => {
    expect(() =>
      assertModelCatalogSelection(EMPTY_CONFIG, "trustedrouter", "anthropic/claude-opus-4.5", {}),
    ).not.toThrow();
  });

  test("reads a model's context window from the public models list", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ data: [{ id: "trustedrouter/auto", context_length: 1_048_576 }] }),
        { headers: { "content-type": "application/json" } },
      ),
    );

    const resolved = await new ModelMetadataResolver({ fetchImpl, env: {} }).resolve({
      provider: "trustedrouter",
      model: "trustedrouter/auto",
      config: EMPTY_CONFIG,
    });

    expect(resolved).toMatchObject({ contextWindow: 1_048_576, source: "live_endpoint" });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://api.trustedrouter.com/v1/models");
  });

  test("does not borrow another provider's price for the same model id", () => {
    expect(resolveModelCostEntry({ provider: "openrouter", model: "openai/gpt-5" }, DEFAULT_MODEL_COSTS))
      .not.toBeNull();
    expect(resolveModelCostEntry({ provider: "trustedrouter", model: "openai/gpt-5" }, DEFAULT_MODEL_COSTS))
      .toBeNull();
    expect(resolveModelCostEntry({ provider: "trustedrouter", model: "trustedrouter/auto" }, DEFAULT_MODEL_COSTS)?.entry)
      .toEqual({ inputUsdPer1K: 0.003165, outputUsdPer1K: 0.015825 });
  });
});
