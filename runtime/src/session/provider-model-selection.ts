import {
  assertModelCatalogSelection,
  assertModelNotRetired,
} from "../llm/model-catalog-selection.js";
import {
  mergeProviderModelLayer,
  resolveProviderSlugOrThrow,
  UnknownProviderError,
  type ProviderSlug,
} from "../config/provider-model-authority.js";
import { defaultConfig, type AgenCConfig } from "../config/schema.js";
import { configuredModelForProvider } from "../config/resolve-model.js";
import { resolveBuiltInProviderSlug } from "../llm/registry/provider-info.js";
import { readSessionCachedLiveModelList } from "./cached-live-model-list.js";
import type { Session } from "./session.js";
import { asRecord } from "../utils/record.js";
import {
  RemovedProviderError,
  removedProviderSlug,
  type RemovedProviderSlug,
} from "../provider-identity.js";
import {
  isModelAllowed,
  ModelNotAllowedError,
} from "../utils/model/modelAllowlist.js";

export interface SessionSelection {
  readonly provider: string;
  readonly model: string;
}

export interface BuiltInSessionSelection extends SessionSelection {
  /** A provider AgenC no longer has while the session is still on it. */
  readonly provider: ProviderSlug | RemovedProviderSlug;
  /** Non-empty when an invalid live provider pair was rejected. */
  readonly rejectedProvider?: string;
}

export interface ResolvedSessionSelection extends BuiltInSessionSelection {
  readonly providerChanged: boolean;
}

export interface ReadSessionSelectionOptions {
  /** Prefer the complete pair staged for the next turn, when present. */
  readonly includePending?: boolean;
  /** Canonical config snapshot for bridge sessions without a ConfigStore. */
  readonly fallbackConfig?: AgenCConfig;
}

export interface CatalogValidationOptions {
  /** False for pairs that are replayed, not newly chosen: profiles, recovery, restore. */
  readonly validateCatalog?: boolean;
  /** The clock a retirement date is read against. Tests pass their own. */
  readonly now?: Date;
  /**
   * Reads into this process the live model list the home's cache holds now
   * for a provider (cached-live-model-list.ts). Asked only when the catalog
   * check is about to refuse the model, and then the check runs once more.
   */
  readonly readCachedLiveList?: (provider: ProviderSlug) => void;
}

export function resolveProviderModelSelection(
  config: AgenCConfig | undefined,
  current: SessionSelection,
  layer: Pick<AgenCConfig, "model_provider" | "model">,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: CatalogValidationOptions = {},
): ResolvedSessionSelection {
  const configuredBase = mergeProviderModelLayer(defaultConfig(), config ?? {});
  const currentProvider = resolveBuiltInProviderSlug(current.provider) ??
    removedProviderSlug(current.provider);
  const base =
    currentProvider === undefined || current.model === "unknown"
      ? configuredBase
      : mergeProviderModelLayer(configuredBase, {
          model_provider: currentProvider,
          model: current.model,
        });
  const resolutionBase = Object.prototype.hasOwnProperty.call(
    layer,
    "model_provider",
  )
    ? configuredBase
    : base;
  const resolved = mergeProviderModelLayer(resolutionBase, layer);
  const model = nonEmptyString(resolved.model);
  if (model === undefined) {
    throw new Error("model selection values must be non-empty");
  }
  const removed = removedProviderSlug(resolved.model_provider);
  if (removed !== undefined) {
    // A session that ran on it opens again on the same pair, to be read. A
    // new choice of it is refused.
    if (options.validateCatalog !== false || removed !== currentProvider) {
      throw new RemovedProviderError(removed);
    }
    return Object.freeze({ provider: removed, model, providerChanged: false });
  }
  const provider = resolveProviderSlugOrThrow(resolved.model_provider ?? "");
  // A saved OpenRouter selection may name a private route or outlive the
  // public catalog. Validate newly typed IDs while preserving that saved pair.
  const savedOpenRouterModel = provider === "openrouter" &&
    configuredModelForProvider(config ?? {}, provider) === model;
  if (options.validateCatalog !== false) {
    const check = (): void => {
      // Choosing the saved pair again skips the catalog's listing check,
      // never its retirement date.
      if (savedOpenRouterModel) assertModelNotRetired(provider, model, options.now);
      else assertModelCatalogSelection(config ?? {}, provider, model, env, options.now);
    };
    try {
      check();
    } catch (refusal) {
      // The refusal rests on the provider list this process holds, or on a
      // bundled date for want of one. Another process may have read a newer
      // list since this one last looked (the TUI reads it for its menus, the
      // daemon checks the model picked there), and the provider's own list
      // wins. So read what the home's cache holds now and decide once more:
      // for a retirement date, and for "the provider does not list it".
      if (options.readCachedLiveList === undefined) throw refusal;
      options.readCachedLiveList(provider);
      check();
    }
  }
  if (!isModelAllowed(provider, model, config ?? {})) {
    throw new ModelNotAllowedError(model);
  }
  return Object.freeze({
    provider,
    model,
    providerChanged: provider !== currentProvider,
  });
}

const UNKNOWN_SELECTION: SessionSelection = Object.freeze({
  provider: "unknown",
  model: "unknown",
});

export function formatSessionSelectionError(error: unknown): string {
  if (error instanceof UnknownProviderError) {
    return `unknown provider '${error.provider}'`;
  }
  return error instanceof Error ? error.message : String(error);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function pair(provider: unknown, model: unknown): SessionSelection | undefined {
  const normalizedProvider = nonEmptyString(provider);
  const normalizedModel = nonEmptyString(model);
  if (normalizedProvider === undefined || normalizedModel === undefined) {
    return undefined;
  }
  return Object.freeze({
    provider: normalizedProvider,
    model: normalizedModel,
  });
}

function configPair(config: unknown): SessionSelection | undefined {
  const record = asRecord(config);
  return pair(record?.model_provider, record?.model);
}

function configStoreCurrent(sessionRecord: Record<string, unknown> | null):
  | AgenCConfig
  | undefined {
  const services = asRecord(sessionRecord?.services);
  const configStore = asRecord(services?.configStore);
  const current = configStore?.current;
  return typeof current === "function"
    ? (current.call(services?.configStore) as AgenCConfig | undefined)
    : undefined;
}

function sessionConfigurationPair(
  configuration: unknown,
): SessionSelection | undefined {
  const record = asRecord(configuration);
  return pair(
    asRecord(record?.provider)?.slug,
    asRecord(record?.collaborationMode)?.model,
  );
}

/**
 * Read one atomic provider/model pair from session-owned runtime authority.
 *
 * A source is used only when it supplies both fields. This prevents a stale
 * session model, React projection, or partial bridge object from being paired
 * with a provider selected by a different authority.
 */
export function readSessionSelection(
  session: Session | unknown,
  options: ReadSessionSelectionOptions = {},
): SessionSelection {
  const sessionRecord = asRecord(session);

  if (options.includePending === true) {
    const pending = asRecord(sessionRecord?.pendingProviderSwitch);
    const pendingPair = pair(pending?.provider, pending?.model);
    if (pendingPair !== undefined) return pendingPair;
  }

  const services = asRecord(sessionRecord?.services);
  const providerService = asRecord(services?.providerService);
  const current = providerService?.current;
  if (typeof current === "function") {
    const binding = asRecord(current.call(services?.providerService));
    const servicePair = pair(binding?.provider, binding?.model);
    if (servicePair !== undefined) return servicePair;
  }

  const state = asRecord(sessionRecord?.state);
  const peek = state?.unsafePeek;
  if (typeof peek === "function") {
    const snapshot = asRecord(peek.call(sessionRecord?.state));
    const statePair = sessionConfigurationPair(snapshot?.sessionConfiguration);
    if (statePair !== undefined) return statePair;
  }

  const directPair = sessionConfigurationPair(
    sessionRecord?.sessionConfiguration,
  );
  if (directPair !== undefined) return directPair;

  const fallbackPair = configPair(options.fallbackConfig);
  if (fallbackPair !== undefined) return fallbackPair;

  const storePair = configPair(configStoreCurrent(sessionRecord));
  if (storePair !== undefined) return storePair;

  return UNKNOWN_SELECTION;
}

function canonicalConfigSelection(config?: AgenCConfig): BuiltInSessionSelection {
  const canonical = mergeProviderModelLayer(defaultConfig(), config ?? {});
  const provider = removedProviderSlug(canonical.model_provider) ??
    resolveProviderSlugOrThrow(canonical.model_provider ?? "");
  const model = nonEmptyString(canonical.model);
  if (model === undefined) {
    throw new Error("model selection values must be non-empty");
  }
  return Object.freeze({ provider, model });
}

/**
 * Read a live built-in pair, falling back through the canonical config engine.
 * Menus use this projection instead of maintaining their own provider/model
 * fallback trees.
 */
export function readBuiltInSessionSelection(
  session: Session | unknown,
  options: ReadSessionSelectionOptions = {},
): BuiltInSessionSelection {
  const current = readSessionSelection(session, options);
  const provider = resolveBuiltInProviderSlug(current.provider) ??
    removedProviderSlug(current.provider);
  if (provider !== undefined && current.model !== "unknown") {
    return Object.freeze({ provider, model: current.model });
  }

  const sessionRecord = asRecord(session);
  const fallback = canonicalConfigSelection(
    options.fallbackConfig ?? configStoreCurrent(sessionRecord),
  );
  return current.provider === "unknown" || provider !== undefined
    ? fallback
    : Object.freeze({
        ...fallback,
        rejectedProvider: current.provider,
      });
}

/**
 * Resolve one provider/model request against the session's atomic live pair
 * and canonical ConfigStore snapshot. Every command ingress uses this adapter;
 * only the config authority decides provider inference and provider defaults.
 */
export function resolveSessionProviderModelSelection(
  session: Session | unknown,
  layer: Pick<AgenCConfig, "model_provider" | "model">,
  options: ReadSessionSelectionOptions & CatalogValidationOptions = {},
): ResolvedSessionSelection {
  const sessionRecord = asRecord(session);
  const config = options.fallbackConfig ?? configStoreCurrent(sessionRecord);
  const current = readSessionSelection(session, {
    ...options,
    ...(config === undefined ? {} : { fallbackConfig: config }),
  });
  const environment = asRecord(asRecord(sessionRecord?.services)?.providerEnvironment) ?? undefined;
  return resolveProviderModelSelection(
    config, current, layer,
    environment as Readonly<Record<string, string | undefined>> | undefined,
    {
      validateCatalog: options.validateCatalog,
      now: options.now,
      // The list cached in this session's home, for this session's key.
      readCachedLiveList: options.readCachedLiveList ??
        ((provider) => readSessionCachedLiveModelList(session, provider)),
    },
  );
}
