/**
 * Canonical provider identity authority.
 *
 * Runtime selection accepts canonical slugs only. Retired spellings are
 * translated exclusively by the explicit config-v1 migration path; every live
 * ingress receives an actionable error instead of a compatibility alias.
 */

export const RETIRED_PROVIDER_SELECTOR_REPLACEMENTS = Object.freeze({
  xai: "grok",
  custom: "openai-compatible",
  openai_compatible: "openai-compatible",
} as const);

export type RetiredProviderSelector =
  keyof typeof RETIRED_PROVIDER_SELECTOR_REPLACEMENTS;

export class RetiredProviderSelectorError extends Error {
  readonly selector: RetiredProviderSelector;
  readonly replacement: string;

  constructor(
    selector: RetiredProviderSelector,
    replacement: string,
    boundary = "provider selection",
  ) {
    super(
      `retired provider selector "${selector}" is not accepted at ${boundary}; ` +
        `use "${replacement}" instead`,
    );
    this.name = "RetiredProviderSelectorError";
    this.selector = selector;
    this.replacement = replacement;
  }
}

function normalizedProviderText(
  provider: string | undefined,
): string | undefined {
  const normalized = provider?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

/**
 * Normalize provider labels carried only as historical/upstream metadata.
 * Never use this function for provider selection.
 */
export function normalizeProviderMetadataIdentity(
  provider: string | undefined,
): string | undefined {
  const normalized = normalizedProviderText(provider);
  // Upstream catalogs and historical events use both company/API spellings.
  // This is metadata compatibility only; live selectors go through the strict
  // normalizeProviderIdentity boundary below and reject `xai`.
  return normalized === "xai" || normalized === "x-ai" ? "grok" : normalized;
}

/**
 * Normalize a live provider identity without aliasing it.
 *
 * Arbitrary configured slugs remain valid identities; only the three retired
 * selector spellings are rejected. Built-in membership is resolved by the
 * provider registry, not by this neutral module.
 */
export function normalizeProviderIdentity(
  provider: string | undefined,
  boundary = "provider selection",
): string | undefined {
  const normalized = normalizedProviderText(provider);
  if (normalized === undefined) return undefined;
  if (Object.hasOwn(RETIRED_PROVIDER_SELECTOR_REPLACEMENTS, normalized)) {
    const selector = normalized as RetiredProviderSelector;
    throw new RetiredProviderSelectorError(
      selector,
      RETIRED_PROVIDER_SELECTOR_REPLACEMENTS[selector],
      boundary,
    );
  }
  return normalized;
}

/** Explicit-migration-only translation for retired provider selectors. */
export function migrateRetiredProviderSelector(
  provider: string | undefined,
): string | undefined {
  const normalized = normalizedProviderText(provider);
  if (normalized === undefined) return undefined;
  return Object.hasOwn(RETIRED_PROVIDER_SELECTOR_REPLACEMENTS, normalized)
    ? RETIRED_PROVIDER_SELECTOR_REPLACEMENTS[
        normalized as RetiredProviderSelector
      ]
    : normalized;
}

export function isRetiredProviderSelector(
  provider: string | undefined,
): provider is RetiredProviderSelector {
  const normalized = normalizedProviderText(provider);
  return normalized !== undefined &&
    Object.hasOwn(RETIRED_PROVIDER_SELECTOR_REPLACEMENTS, normalized);
}

/**
 * Providers AgenC no longer has, by the name old settings and sessions use.
 *
 * Such a name still loads wherever it was saved. It is never offered, nothing
 * is sent for it, and no other provider takes its place: a person reads the
 * notice and chooses. `modelIds` are the ids only that provider used, so a
 * saved model without a provider name is recognized too.
 */
const REMOVED_PROVIDERS = Object.freeze({
  "amazon-bedrock": {
    name: "Amazon Bedrock",
    modelIds:
      /^(?:arn:aws[a-z-]*:bedrock:|(?:[a-z]{2,6}(?:-[a-z]+)?\.)?(?:amazon|anthropic|deepseek|google|meta|minimax|mistral|moonshot|moonshotai|nvidia|openai|qwen|writer|xai|zai)\.[a-z])/iu,
  },
});

export type RemovedProviderSlug = keyof typeof REMOVED_PROVIDERS;

/** The model name of a saved choice of a removed provider that named no model. */
export const REMOVED_PROVIDER_MODEL = "none";

export function removedProviderSlug(
  provider: string | undefined,
): RemovedProviderSlug | undefined {
  const normalized = normalizedProviderText(provider);
  return normalized !== undefined && Object.hasOwn(REMOVED_PROVIDERS, normalized)
    ? normalized as RemovedProviderSlug
    : undefined;
}

/** The parts of `<removed provider>:<model>` (or `/`), undefined for any other value. */
export function removedProviderQualifiedModel(
  model: string | undefined,
): { readonly provider: RemovedProviderSlug; readonly model: string } | undefined {
  const [, prefix, rest] = /^([^:/]+)[:/](.*)$/su.exec(model?.trim() ?? "") ?? [];
  const provider = removedProviderSlug(prefix);
  return provider === undefined
    ? undefined
    : { provider, model: rest?.trim() || REMOVED_PROVIDER_MODEL };
}

/** The removed provider whose own id this is, or that the value names. */
export function removedProviderOfModel(
  model: string | undefined,
): RemovedProviderSlug | undefined {
  const value = model?.trim() ?? "";
  return removedProviderQualifiedModel(value)?.provider ??
    (Object.keys(REMOVED_PROVIDERS) as RemovedProviderSlug[]).find(
      (slug) => REMOVED_PROVIDERS[slug].modelIds.test(value),
    );
}

/** What a person reads where a removed provider was saved or asked for. */
export function removedProviderNotice(provider: RemovedProviderSlug): string {
  return `AgenC no longer supports ${REMOVED_PROVIDERS[provider].name}. Choose another provider with /providers.`;
}

/** Whether a message that came from the daemon is that notice, and not a fault of the daemon. */
export function isRemovedProviderNotice(message: string): boolean {
  return (Object.keys(REMOVED_PROVIDERS) as RemovedProviderSlug[]).some(
    (slug) => message.trim() === removedProviderNotice(slug),
  );
}

export class RemovedProviderError extends Error {
  constructor(readonly provider: RemovedProviderSlug) {
    super(removedProviderNotice(provider));
    this.name = "RemovedProviderError";
  }
}
