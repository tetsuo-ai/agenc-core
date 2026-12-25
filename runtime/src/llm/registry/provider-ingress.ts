import {
  resolveBuiltInProviderInfo,
  type BuiltInProviderInfo,
  type ProviderCredentialFieldDefinition,
} from "./provider-info.js";

export type ProviderIngressEnvironment = Readonly<
  Record<string, string | undefined>
>;

export interface ProviderEnvironmentMatch {
  readonly envVar: string;
  readonly value: string;
}

export type ProviderCredentialFieldRole = "apiKey";

export interface ProviderCredentialEnvironmentSource
  extends ProviderEnvironmentMatch {
  readonly role: ProviderCredentialFieldRole;
}

export interface ProviderCredentialEnvironmentRequirement {
  readonly role: ProviderCredentialFieldRole;
  readonly envVars: readonly string[];
}

export interface ProviderCredentialEnvironmentReference {
  readonly role: ProviderCredentialFieldRole;
  readonly envVar: string;
}

export interface ProviderCredentialEnvironmentProvenance {
  readonly kind: "environment";
  readonly fields: readonly ProviderCredentialEnvironmentReference[];
}

export type ProviderCredentialProvenance =
  | ProviderCredentialEnvironmentProvenance
  | { readonly kind: "oauth"; readonly provider: "grok" };

export const GROK_OAUTH_CREDENTIAL_PROVENANCE: Extract<
  ProviderCredentialProvenance,
  { readonly kind: "oauth" }
> = Object.freeze({ kind: "oauth", provider: "grok" });

export type ProviderCredentialEnvironmentResolution =
  | {
      readonly kind: "none";
      readonly sources: readonly never[];
      readonly missingRequired: readonly never[];
    }
  | {
      readonly kind: "api-key";
      readonly apiKey?: ProviderCredentialEnvironmentSource;
      readonly sources: readonly ProviderCredentialEnvironmentSource[];
      readonly missingRequired: readonly ProviderCredentialEnvironmentRequirement[];
    };

function firstEnvironmentMatch(
  env: ProviderIngressEnvironment,
  names: readonly string[],
): ProviderEnvironmentMatch | undefined {
  for (const envVar of names) {
    const value = env[envVar]?.trim();
    if (value && value.toLowerCase() !== "undefined") {
      return Object.freeze({ envVar, value });
    }
  }
  return undefined;
}

function credentialFieldMatch(
  env: ProviderIngressEnvironment,
  field: ProviderCredentialFieldDefinition,
): ProviderCredentialEnvironmentSource | undefined {
  const match = firstEnvironmentMatch(env, field.envVars);
  return match === undefined
    ? undefined
    : Object.freeze({ role: "apiKey", ...match });
}

function resolveProviderInfo(
  provider: string,
): BuiltInProviderInfo | undefined {
  return resolveBuiltInProviderInfo(provider);
}

/** Variables the selected provider itself reads: its credential fields and base-URL override. */
export function providerEnvironmentKeys(provider: string | undefined): readonly string[] {
  const info = resolveBuiltInProviderInfo(provider);
  if (info === undefined) return [];
  const keys = [...info.baseURLEnvVars];
  const credentials = info.credentials;
  if (credentials.kind === "api-key") keys.push(...credentials.apiKey.envVars);
  return keys;
}

/** Resolve every environment-backed credential field from registry metadata. */
export function resolveProviderCredentialEnvironment(
  provider: string,
  env: ProviderIngressEnvironment,
): ProviderCredentialEnvironmentResolution | undefined {
  const info = resolveProviderInfo(provider);
  if (info === undefined) return undefined;
  const credentials = info.credentials;
  if (credentials.kind === "none") {
    return Object.freeze({
      kind: "none",
      sources: Object.freeze([]),
      missingRequired: Object.freeze([]),
    });
  }
  const apiKey = credentialFieldMatch(env, credentials.apiKey);
  return Object.freeze({
    kind: "api-key",
    ...(apiKey !== undefined ? { apiKey } : {}),
    sources: Object.freeze(apiKey === undefined ? [] : [apiKey]),
    missingRequired: Object.freeze(
      credentials.apiKey.required && apiKey === undefined
        ? [Object.freeze({ role: "apiKey" as const, envVars: credentials.apiKey.envVars })]
        : [],
    ),
  });
}

/** Describe the required credential fields still absent from the environment. */
export function missingProviderCredentialEnvironmentLabel(
  provider: string,
  env: ProviderIngressEnvironment,
): string | undefined {
  const resolution = resolveProviderCredentialEnvironment(provider, env);
  if (resolution === undefined || resolution.missingRequired.length === 0) {
    return undefined;
  }
  return resolution.missingRequired
    .map((requirement) => requirement.envVars.join(" or "))
    .join(" and ");
}

/** Redact resolved credential values into canonical, exact provenance. */
export function providerCredentialEnvironmentProvenance(
  resolution: ProviderCredentialEnvironmentResolution,
): ProviderCredentialEnvironmentProvenance | undefined {
  if (resolution.sources.length === 0) return undefined;
  return Object.freeze({
    kind: "environment",
    fields: Object.freeze(
      resolution.sources.map(({ role, envVar }) =>
        Object.freeze({ role, envVar })
      ),
    ),
  });
}

/**
 * Canonical API-key alias for BYOK storage and display (the leading alias
 * of the authored table), or undefined for keyless credential kinds. Alias
 * order stays a private concern of this module.
 */
export function canonicalProviderApiKeyEnvVar(
  provider: string,
): string | undefined {
  const info = resolveProviderInfo(provider);
  if (info?.credentials.kind !== "api-key") return undefined;
  const [canonical] = info.credentials.apiKey.envVars;
  return canonical;
}

/** Resolve the first non-empty API-key alias in canonical provider order. */
export function resolveProviderApiKeyEnvironment(
  provider: string,
  env: ProviderIngressEnvironment,
): ProviderEnvironmentMatch | undefined {
  const resolution = resolveProviderCredentialEnvironment(provider, env);
  const match = resolution?.kind === "api-key"
    ? resolution.apiKey
    : undefined;
  return match === undefined
    ? undefined
    : Object.freeze({ envVar: match.envVar, value: match.value });
}

/** Resolve the first non-empty endpoint alias in canonical provider order. */
export function resolveProviderBaseURLEnvironment(
  provider: string,
  env: ProviderIngressEnvironment,
): ProviderEnvironmentMatch | undefined {
  const info = resolveProviderInfo(provider);
  return info === undefined
    ? undefined
    : firstEnvironmentMatch(env, info.baseURLEnvVars);
}

/** A shared OpenAI key may authorize a configured compatible server, but not Ollama. */
export function allowsOpenAICompatibleKeyFallback(
  configuredBaseURL: string | undefined,
): boolean {
  if (configuredBaseURL === undefined) return false;
  try {
    const url = new URL(configuredBaseURL);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.port !== "11434";
  } catch {
    return false;
  }
}
