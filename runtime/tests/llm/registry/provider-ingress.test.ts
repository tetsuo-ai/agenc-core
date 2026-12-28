import { describe, expect, expectTypeOf, it } from "vitest";

import {
  GROK_OAUTH_CREDENTIAL_PROVENANCE,
  providerCredentialEnvironmentProvenance,
  resolveProviderApiKeyEnvironment,
  resolveProviderBaseURLEnvironment,
  resolveProviderCredentialEnvironment,
} from "./provider-ingress.js";
import { BUILT_IN_PROVIDER_DEFINITIONS } from "./provider-info.js";

describe("provider environment ingress", () => {
  it("resolves every declared key and endpoint alias", () => {
    for (const [provider, definition] of Object.entries(
      BUILT_IN_PROVIDER_DEFINITIONS,
    )) {
      if (definition.credentials.kind === "api-key") {
        for (const envVar of definition.credentials.apiKey.envVars) {
          expect(
            resolveProviderApiKeyEnvironment(provider, {
              [envVar]: `  ${provider}-key  `,
            }),
          ).toEqual({ envVar, value: `${provider}-key` });
        }
      }
      for (const envVar of definition.baseURLEnvVars) {
        expect(
          resolveProviderBaseURLEnvironment(provider, {
            [envVar]: `  https://${provider}.example/v1  `,
          }),
        ).toEqual({ envVar, value: `https://${provider}.example/v1` });
      }
    }
  });

  it("uses registry order and skips empty values", () => {
    expect(
      resolveProviderApiKeyEnvironment("grok", {
        XAI_API_KEY: "  ",
        GROK_API_KEY: " grok-key ",
      }),
    ).toEqual({ envVar: "GROK_API_KEY", value: "grok-key" });
    expect(
      resolveProviderApiKeyEnvironment("gemini", {
        GEMINI_API_KEY: "first",
        GOOGLE_API_KEY: "second",
      }),
    ).toEqual({ envVar: "GEMINI_API_KEY", value: "first" });
    expect(
      resolveProviderBaseURLEnvironment("openai-compatible", {
        OPENAI_COMPATIBLE_BASE_URL: "",
        OPENAI_BASE_URL: "  ",
        OPENAI_API_BASE: " https://compatible.example/v1 ",
      }),
    ).toEqual({
      envVar: "OPENAI_API_BASE",
      value: "https://compatible.example/v1",
    });
  });

  it("treats the literal undefined sentinel as absent and falls back", () => {
    expect(
      resolveProviderApiKeyEnvironment("grok", {
        XAI_API_KEY: " undefined ",
        GROK_API_KEY: " grok-key ",
      }),
    ).toEqual({ envVar: "GROK_API_KEY", value: "grok-key" });
    expect(
      resolveProviderBaseURLEnvironment("openai", {
        OPENAI_BASE_URL: "UNDEFINED",
        OPENAI_API_BASE: " https://openai.example/v1 ",
      }),
    ).toEqual({
      envVar: "OPENAI_API_BASE",
      value: "https://openai.example/v1",
    });
  });

  it("resolves an API key to one frozen credential set", () => {
    const resolution = resolveProviderCredentialEnvironment("github", {
      GITHUB_TOKEN: "undefined",
      GH_TOKEN: " fallback-token ",
    });
    const apiKey = { role: "apiKey", envVar: "GH_TOKEN", value: "fallback-token" };

    expect(resolution).toEqual({
      kind: "api-key",
      apiKey,
      sources: [apiKey],
      missingRequired: [],
    });
    expect(Object.isFrozen(resolution)).toBe(true);
    expect(Object.isFrozen(resolution?.sources)).toBe(true);
    expect(Object.isFrozen(resolution?.missingRequired)).toBe(true);
  });

  it("returns frozen registry-owned requirements for absent API keys", () => {
    const resolution = resolveProviderCredentialEnvironment("grok", {});

    expect(resolution).toEqual({
      kind: "api-key",
      sources: [],
      missingRequired: [
        {
          role: "apiKey",
          envVars: ["XAI_API_KEY", "GROK_API_KEY"],
        },
      ],
    });
    expect(Object.isFrozen(resolution?.missingRequired[0])).toBe(true);
    expect(Object.isFrozen(resolution?.missingRequired[0]?.envVars)).toBe(true);
  });

  it("maps resolved fields to frozen, value-free credential provenance", () => {
    const resolution = resolveProviderCredentialEnvironment("github", {
      GH_TOKEN: "token-secret",
    });
    if (resolution === undefined) {
      throw new Error("expected GitHub credential metadata");
    }

    const provenance = providerCredentialEnvironmentProvenance(resolution);
    expect(provenance).toEqual({
      kind: "environment",
      fields: [{ role: "apiKey", envVar: "GH_TOKEN" }],
    });
    expect(JSON.stringify(provenance)).not.toContain("token-secret");
    expect(Object.isFrozen(provenance)).toBe(true);
    expect(Object.isFrozen(provenance?.fields)).toBe(true);
    expect(Object.isFrozen(provenance?.fields[0])).toBe(true);
  });

  it("omits empty environment provenance and owns the frozen Grok OAuth provenance", () => {
    const empty = resolveProviderCredentialEnvironment("grok", {});
    if (empty === undefined) {
      throw new Error("expected Grok credential metadata");
    }

    expect(providerCredentialEnvironmentProvenance(empty)).toBeUndefined();
    expect(GROK_OAUTH_CREDENTIAL_PROVENANCE).toEqual({
      kind: "oauth",
      provider: "grok",
    });
    expect(Object.isFrozen(GROK_OAUTH_CREDENTIAL_PROVENANCE)).toBe(true);
  });

  it("types credential fields with their exact roles", () => {
    const apiKey = resolveProviderCredentialEnvironment("grok", {
      XAI_API_KEY: "xai-key",
    });
    if (apiKey?.kind !== "api-key") {
      throw new Error("expected API-key credential metadata");
    }
    expectTypeOf(apiKey.apiKey?.role).toEqualTypeOf<"apiKey" | undefined>();
    expectTypeOf(apiKey.missingRequired[0]?.role).toEqualTypeOf<
      "apiKey" | undefined
    >();
    expectTypeOf(apiKey.sources[0]?.role).toEqualTypeOf<
      "apiKey" | undefined
    >();

    const none = resolveProviderCredentialEnvironment("ollama", {});
    if (none?.kind !== "none") {
      throw new Error("expected credential-free metadata");
    }
    expectTypeOf<typeof none.sources[number]>().toEqualTypeOf<never>();
  });

  it("does not leak aliases across providers", () => {
    expect(
      resolveProviderApiKeyEnvironment("lmstudio", {
        OPENAI_API_KEY: "not-an-lm-studio-key",
      }),
    ).toBeUndefined();
    expect(
      resolveProviderBaseURLEnvironment("lmstudio", {
        OPENAI_BASE_URL: "https://not-lm-studio.example/v1",
      }),
    ).toBeUndefined();
    expect(
      resolveProviderApiKeyEnvironment("agenc", {
        AGENC_API_KEY: "managed-auth-not-byok",
      }),
    ).toBeUndefined();
    expect(
      resolveProviderApiKeyEnvironment("unknown", {
        OPENAI_API_KEY: "ignored",
      }),
    ).toBeUndefined();
  });
});
