import { defaultModelForProvider } from "../config/resolve-model.js";
import { assertModelCatalogSelection, openRouterSelectionNotice, providerRetirementApplies, removedProviderOfChoice, retiredModelNotice } from "../llm/model-catalog-selection.js";
import { removedProviderNotice, removedProviderSlug, type RemovedProviderSlug } from "../provider-identity.js";
import { resolve as resolvePath } from "node:path";

import { ModelMetadataResolver, type ModelMetadataResolverOptions } from "../llm/model-metadata.js";
import { veniceDefaultModel } from "../llm/registry/venice-models.js";
import { chatGptAccountDefaultModel } from "../llm/providers/openai/chatgpt-account-models.js";
import type { HomeContext } from "../config/home.js";
import type { ProviderName } from "../llm/provider.js";
import {
  resolveProviderModelLayer,
  resolveProviderSlugOrThrow,
} from "../config/provider-model-authority.js";
import { resolveProfileName } from "../config/env.js";
import type { AgenCConfig } from "../config/schema.js";
import { tokenizeCliOptionRegion } from "./cli-option-region.js";
import { extractFlagValue } from "./route.js";
import {
  parseDeadlineFlag,
  parseDeadlineReserveFlag,
  resolveDeadlineReserveMs,
} from "../session/run-deadline.js";
import {
  isModelAllowed,
  ModelNotAllowedError,
} from "../utils/model/modelAllowlist.js";
import { queueTuiStartupNotice } from "../tui/startup-notices.js";
import type { StartupCliFlags } from "./startup-cli-flags.js";
export { readStartupCliFlags, type StartupCliFlags } from "./startup-cli-flags.js";

/**
 * `--deadline` / `--deadline-reserve` for a print-mode run (#2503), resolved
 * once against `nowMs` into the runtime options the daemon receives. The
 * router has already rejected malformed values and non-print modes.
 */
export function readRunDeadlineFlags(
  argv: readonly string[],
  nowMs: number,
): { readonly deadlineAt?: number; readonly deadlineReserveMs?: number } {
  const { optionArgs } = tokenizeCliOptionRegion(argv.slice(2));
  const deadline = extractFlagValue(optionArgs, "--deadline");
  if (deadline === null) return {};
  const deadlineAt = parseDeadlineFlag(deadline, nowMs);
  const reserve = extractFlagValue(optionArgs, "--deadline-reserve");
  return {
    deadlineAt,
    deadlineReserveMs: resolveDeadlineReserveMs(
      deadlineAt - nowMs,
      reserve === null ? undefined : parseDeadlineReserveFlag(reserve),
    ),
  };
}

export interface StartupSelection {
  readonly config: AgenCConfig;
  readonly profileName?: string;
  /** A provider AgenC no longer has when that is what was saved or asked for. */
  readonly provider: ProviderName | RemovedProviderSlug;
  readonly model: string;
}

export interface StartupConfigLayerOptions {
  readonly flagConfigPath?: string;
  readonly profileName?: string;
  readonly cliOverrides?: AgenCConfig;
}

/**
 * Build the immutable layers for the one ConfigStore owned by this startup.
 * Provider/model coupling belongs to the repository layer merger. Startup
 * contributes only the operator's literal CLI patch.
 */
export function startupConfigLayerOptions(params: {
  readonly cli: StartupCliFlags;
  readonly cwd: string;
}): StartupConfigLayerOptions {
  const hasProviderOrModelOverride =
    params.cli.provider !== undefined || params.cli.model !== undefined ||
    params.cli.taskTokenBudget !== undefined || params.cli.taskMaxCalls !== undefined;
  const cliOverrides = hasProviderOrModelOverride
    ? Object.freeze({
        ...(params.cli.budgetLevel !== undefined ? { budget_level: params.cli.budgetLevel } : {}),
        ...(params.cli.taskTokenBudget !== undefined ? { task_token_budget: params.cli.taskTokenBudget } : {}),
        ...(params.cli.taskMaxCalls !== undefined ? { task_max_calls: params.cli.taskMaxCalls } : {}),
        ...(params.cli.provider !== undefined
          ? { model_provider: params.cli.provider }
          : {}),
        ...(params.cli.model !== undefined
          ? { model: params.cli.model }
          : {}),
      })
    : undefined;
  return Object.freeze({
    ...(params.cli.configPath !== undefined
      ? { flagConfigPath: resolvePath(params.cwd, params.cli.configPath) }
      : {}),
    ...(params.cli.profile !== undefined
      ? { profileName: params.cli.profile }
      : {}),
    ...(cliOverrides !== undefined ? { cliOverrides } : {}),
  });
}

export function resolvedStartupProfileName(
  cli: StartupCliFlags,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return cli.profile ?? resolveProfileName(env);
}

const printedSavedModelNotices = new Set<string>();

/**
 * Tell the owner of a saved model that its provider has retired it. Startup
 * resolves the selection more than once in a process (the trust preflight,
 * then the session), so a notice is given once. It is advice: a catalog row
 * that cannot be read means no notice, never a start that fails.
 */
function noteRetiredSavedModel(provider: ProviderName, model: string, now: Date | undefined): void {
  let notice: string | undefined;
  try {
    notice = retiredModelNotice(provider, model, now);
  } catch {
    return;
  }
  if (notice === undefined || printedSavedModelNotices.has(notice)) return;
  printedSavedModelNotices.add(notice);
  // On stderr of the process that resolves the start. An interactive start
  // draws the TUI over it, so the TUI is handed the same text to show once
  // it has mounted. A print run served by a running daemon is resolved in
  // the daemon: the line goes to the daemon's stderr, not to the caller's.
  console.warn(notice);
  queueTuiStartupNotice({ key: `retired-model:${provider}/${model}`, text: notice });
}

/**
 * Resolve provider/model metadata from an already layered canonical
 * snapshot. Generic provider/model/profile env and CLI selectors are not read
 * again here: ConfigStore has already projected those authorities. Credentials
 * and provider transport options belong to the runtime provider authority.
 */
export function resolveCanonicalStartupSelection(params: {
  readonly config: AgenCConfig;
  /** The same scoped provider environment used to create this session. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Catalog dependencies captured at ingress, never rediscovered from env. */
  readonly metadata?: Omit<ModelMetadataResolverOptions, "env">;
  /** A model typed at CLI ingress. Omit for saved, profile, or restored selections. */
  readonly explicitModel?: string;
  readonly profileName?: string;
  /** The clock a model's retirement date is read against. Tests pass their own. */
  readonly now?: Date;
}): StartupSelection {
  const config = params.config;
  const configuredProvider = config.model_provider?.trim();
  const model = config.model?.trim();
  if (!configuredProvider || !model) {
    throw new Error(
      "canonical startup config must contain a provider/model pair",
    );
  }
  const canonicalPair = resolveProviderModelLayer(config, {
    model_provider: configuredProvider,
    model,
  });
  const canonicalModel = canonicalPair.model?.trim();
  if (!canonicalModel) {
    throw new Error(
      "canonical startup config must contain a provider/model pair",
    );
  }
  const removed = removedProviderSlug(canonicalPair.model_provider) ??
    removedProviderOfChoice(config, resolveProviderSlugOrThrow(canonicalPair.model_provider ?? ""), canonicalModel, params.env);
  if (removed !== undefined) {
    // It still starts: refusing it here would leave its owner unable to open
    // AgenC and choose. Nothing is chosen for them, and nothing is sent. The
    // TUI shows the notice; a run without a screen ends with it.
    queueTuiStartupNotice({ key: `removed-provider:${removed}`, text: removedProviderNotice(removed) });
    return {
      config: Object.freeze({ ...config, model_provider: removed, model: canonicalModel }),
      ...(params.profileName !== undefined ? { profileName: params.profileName } : {}),
      provider: removed,
      model: canonicalModel,
    };
  }
  const provider: ProviderName = resolveProviderSlugOrThrow(
    canonicalPair.model_provider ?? "",
  );
  if (provider === "openrouter" && params.metadata !== undefined) {
    new ModelMetadataResolver({ ...params.metadata, env: params.env }).readOpenRouterCatalog();
  }
  // Saved models may outlive a curated catalog entry or arrive before Core
  // learns about them. Preserve main's startup behavior for those selections.
  if (params.explicitModel !== undefined) {
    assertModelCatalogSelection(config, provider, canonicalModel, params.env, params.now);
    const note = provider === "openrouter" ? openRouterSelectionNotice(canonicalModel) : undefined;
    if (note !== undefined) console.warn(note);
  } else {
    // A saved model the provider has retired still starts: refusing it here
    // would leave its owner unable to open AgenC and pick another one. They
    // are told instead.
    if (providerRetirementApplies(config, provider, params.env)) {
      noteRetiredSavedModel(provider, canonicalModel, params.now);
    }
  }
  if (!isModelAllowed(provider, canonicalModel, config)) {
    throw new ModelNotAllowedError(canonicalModel);
  }
  const canonicalConfig =
    provider === configuredProvider && canonicalModel === model
      ? config
      : Object.freeze({
          ...config,
          model_provider: provider,
          model: canonicalModel,
        });

  return {
    config: canonicalConfig,
    ...(params.profileName !== undefined
      ? { profileName: params.profileName }
      : {}),
    provider,
    model: canonicalModel,
  };
}

/** How long a start waits for a ChatGPT account's model list before it keeps the provider default. */
const CHATGPT_DEFAULT_TIMEOUT_MS = 5_000;

/** Discover only a provider default. Explicit CLI/config model choices stay pinned. */
export async function resolveDiscoveredStartupDefault(
  startup: StartupSelection,
  modelSelectionSource: "explicit" | "provider_default" | undefined,
  metadata: ModelMetadataResolverOptions & {
    /** The home whose OpenAI sign-in the session uses (ChatGPT account default). */
    readonly credentialHome?: HomeContext;
  },
): Promise<StartupSelection> {
  // A ChatGPT plan may not offer OpenAI's default (GPT-6.2 Astra): a start on
  // the provider default with a ChatGPT sign-in takes the best model the
  // account lists instead. Without a list it keeps the default.
  if (startup.provider === "openai" && modelSelectionSource === "provider_default" &&
      !startup.config.providers?.openai?.default_model && metadata.credentialHome !== undefined) {
    const chosen = await chatGptAccountDefaultModel({
      home: metadata.credentialHome,
      environment: metadata.env ?? process.env,
      ...(metadata.fetchImpl === undefined ? {} : { fetchImpl: metadata.fetchImpl }),
      timeoutMs: CHATGPT_DEFAULT_TIMEOUT_MS,
    });
    if (chosen === undefined || chosen.model === startup.model) return startup;
    return { ...startup, model: chosen.model, config: { ...startup.config, model: chosen.model } };
  }
  if (startup.provider === "openrouter" && modelSelectionSource === "provider_default" &&
      !startup.config.providers?.openrouter?.default_model) {
    const resolver = new ModelMetadataResolver(metadata);
    resolver.readOpenRouterCatalog();
    void resolver.discoverOpenRouterModels();
    const model = defaultModelForProvider("openrouter");
    if (model !== startup.model) return { ...startup, model, config: { ...startup.config, model } };
    return startup;
  }
  if (startup.provider !== "venice" || startup.config.providers?.venice?.default_model) return startup;
  if (modelSelectionSource !== "provider_default") return startup;
  const models = await new ModelMetadataResolver(metadata).discoverVeniceModels(startup.config);
  const model = veniceDefaultModel(models ?? []);
  if (!model || model === startup.model) return startup;
  return resolveCanonicalStartupSelection({
    config: { ...startup.config, model },
    env: metadata.env ?? process.env,
    ...(startup.profileName === undefined ? {} : { profileName: startup.profileName }),
  });
}
