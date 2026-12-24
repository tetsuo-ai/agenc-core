/** Shared M3 boundary for logical model calls. */

import { accountingEnvironment, planAccountingEnabled, isChatGptPlan } from "../session/usage-billing.js";

import type { Session } from "../session/session.js";
import { billableTokenUsage as reconciledTokenUsage } from "../llm/usage.js";
import type {
  LLMChatOptions,
  LLMMessage,
  LLMProvider,
  LLMProviderExecutionProfile,
  LLMResponse,
} from "../llm/types.js";
import {
  readProviderFactoryOptions,
  type ProviderFactoryOptions,
  type ProviderRuntimeExtra,
} from "../llm/provider.js";
import { supportsDeepSeekAppTools } from "../llm/providers/deepseek/app-tools.js";
import { readGeminiRuntimeOptions } from "../llm/providers/gemini/runtime-options.js";
import { getProviderNativeToolDefinitions } from "../llm/provider-native-search.js";
import {
  createTokenAccountingConfigurationRevision,
  createTokenAccountingRequest,
  tokenAccountingService,
  type TokenAccountingResult,
} from "../llm/token-accounting.js";
import { getContextWindowForModel } from "../utils/context.js";
import {
  computeUsdCostWithResolution,
  DEFAULT_MODEL_COSTS,
  conservativeModelCost,
  hasManagedRoutePrice,
  resolveModelCostEntry,
  selectCallRates,
  type ModelCostEntry,
  type ModelUsage,
} from "../session/cost.js";
import {
  anthropicFastModeRequested,
  anthropicSupportsFastMode,
} from "../llm/providers/anthropic/fast-mode.js";
import { xaiSendsPriorityProcessing } from "../llm/providers/grok/priority-processing.js";
import { taskBudgetOf, prepareInteractiveTaskBudgetCall } from "../session/task-budget.js";
import { AdmissionDeniedError } from "./admission-client.js";
import { hitM4DurabilityFailpoint } from "../durability/failpoints.js";
import {
  isLLMPreGenerationRejection,
  LLMCapabilityError,
  LLMContextWindowExceededError,
  LLMManagedAdmissionError,
} from "../llm/errors.js";
import { neverConnected } from "../llm/transport-failure.js";
import { oneShotFastModeActive } from "../one-shot-fast-mode.js";
import { OpenAIAuthRetryError, type OpenAIAuthRetryChatOptions } from "../llm/providers/openai/auth.js";
import { AnthropicThinkingRefusedError } from "../llm/wire/anthropic-thinking-replay.js";

// A local-only count has no cache consumer. Match a SHA-256 revision's encoded
// width so omitting that unused digest does not change the aggregate byte cap.
// This label is never supplied to a provider-native token counter.
const UNCACHED_CONFIGURATION_REVISION = "uncached-local-fallback".padEnd(64, "-");

export interface AdmittedModelCallOptions {
  readonly session: Session;
  readonly provider: LLMProvider;
  readonly messages: LLMMessage[];
  readonly options: LLMChatOptions;
  readonly stepId: string;
  readonly sessionId?: string;
  readonly parentRunId?: string;
  readonly parentScopeId?: string;
  readonly model: string;
  readonly providerName: string;
  readonly signal?: AbortSignal;
  readonly fallback?: {
    readonly fromModel: string;
    readonly fromProvider?: string;
    readonly reason: string;
  };
  /** Called only after an acquired step has durable fallback evidence. */
  readonly onFallbackRecorded?: () => void;
  readonly invoke: (options: LLMChatOptions) => Promise<LLMResponse>;
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function nonBlankString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

export function accountingOptionsForProvider(
  provider: LLMProvider,
  factoryOptions: ProviderFactoryOptions,
  options: LLMChatOptions,
  contextWindowTokens: number,
): LLMChatOptions {
  const extra = factoryOptions.extra ?? {};
  const configuredSystemPrompt =
    typeof extra.systemPrompt === "string" ? extra.systemPrompt : undefined;
  const configuredTemperature =
    typeof extra.temperature === "number" ? extra.temperature : undefined;
  const configuredCachedContent =
    provider.name === "gemini"
      ? readGeminiRuntimeOptions(extra)?.cachedContent
      : undefined;
  return {
    ...options,
    contextWindowTokens,
    ...(options.systemPrompt === undefined &&
    configuredSystemPrompt !== undefined
      ? { systemPrompt: configuredSystemPrompt }
      : {}),
    ...(options.tools === undefined && factoryOptions.tools !== undefined
      ? { tools: factoryOptions.tools }
      : {}),
    ...(options.temperature === undefined && configuredTemperature !== undefined
      ? { temperature: configuredTemperature }
      : {}),
    ...(options.promptCacheKey === undefined &&
    configuredCachedContent !== undefined
      ? { promptCacheKey: configuredCachedContent }
      : {}),
  };
}

export function projectProviderAccountingRequest(
  provider: LLMProvider,
  messages: readonly LLMMessage[],
  options: LLMChatOptions,
): {
  readonly messages: readonly LLMMessage[];
  readonly options: LLMChatOptions;
  readonly providerNativeTools?: readonly Readonly<Record<string, unknown>>[];
} {
  return provider.projectRequestForAccounting?.(messages, options) ?? { messages, options };
}

export function providerNativeToolsForAccounting(
  provider: LLMProvider,
  providerName: string,
  model: string,
  extra: ProviderRuntimeExtra,
  options: LLMChatOptions,
): readonly Readonly<Record<string, unknown>>[] {
  if (provider.name === "deepseek" && options.deepSeekAppTools === true &&
      options.toolChoice !== "none" && supportsDeepSeekAppTools(providerName, model)) {
    return ["deepseek_web_search", "deepseek_read_url"].map(name => ({
      name, toolType: "web_search", payload: { type: name },
    }));
  }
  if (provider.name !== "grok" && providerName !== "grok") return [];
  const definitions = getProviderNativeToolDefinitions({
    provider: "grok",
    model,
    ...(extra.webSearch !== undefined ? { webSearch: extra.webSearch } : {}),
    ...(extra.searchMode !== undefined ? { searchMode: extra.searchMode } : {}),
    ...(extra.webSearchOptions !== undefined
      ? { webSearchOptions: extra.webSearchOptions }
      : {}),
    ...(extra.xSearch !== undefined ? { xSearch: extra.xSearch } : {}),
    ...(extra.xSearchOptions !== undefined
      ? { xSearchOptions: extra.xSearchOptions }
      : {}),
    ...(extra.codeExecution !== undefined
      ? { codeExecution: extra.codeExecution }
      : {}),
    ...(extra.collectionsSearch !== undefined
      ? { collectionsSearch: extra.collectionsSearch as never }
      : {}),
    ...(extra.remoteMcp !== undefined
      ? { remoteMcp: extra.remoteMcp as never }
      : {}),
  });
  const allowedToolNames = options.toolRouting?.allowedToolNames;
  const selectedDefinitions =
    allowedToolNames === undefined
      ? options.toolChoice === "none"
        ? []
        : definitions
      : (() => {
          const allowed = new Set(
            allowedToolNames
              .map((name) => name.trim())
              .filter((name) => name.length > 0),
          );
          return definitions.filter(({ name }) => allowed.has(name));
        })();
  return selectedDefinitions.map(({ name, toolType, payload }) => ({
    name,
    toolType,
    payload,
  }));
}

/**
 * Strip a cross-provider "provider:model" prefix down to the provider-local
 * model slug. Only an exact, case-insensitive match of the resolved provider
 * name is stripped; colons inside provider-local ids are preserved.
 */
export function providerLocalModelSlug(
  model: string,
  provider: string,
): string {
  const prefix = `${provider}:`;
  if (
    provider.length > 0 &&
    model.length > prefix.length &&
    model.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
  ) {
    return model.slice(prefix.length);
  }
  return model;
}

function pricedEntry(model: string, provider: string): ModelCostEntry {
  const resolved = resolveModelCostEntry(
    { model, provider },
    DEFAULT_MODEL_COSTS,
  );
  if (resolved === null || resolved.entry.costEstimated) return conservativeModelCost();
  const entry = resolved.entry;
  // Entries explicitly declared localZeroCost are the registry's statement
  // that this provider bills nothing. Treating them as unpriced held every
  // successful ollama/lmstudio response in
  // `held_unknown(unpriced_provider_response)` and denied local model calls
  // under hard USD caps (#1752).
  if (entry.localZeroCost === true) return entry;
  const rates = [
    entry.inputUsdPer1K,
    entry.outputUsdPer1K,
    entry.cachedInputUsdPer1K ?? 0,
    entry.cacheCreationUsdPer1K ?? 0,
    entry.cacheCreation1hUsdPer1K ?? 0,
    entry.reasoningOutputUsdPer1K ?? 0,
    entry.webSearchUsdPerRequest ?? 0,
  ];
  // A zero-rate entry without the explicit local label does not prove that an
  // arbitrary provider/model alias is free. Use the conservative estimate.
  return rates.some((rate) => rate > 0) ? entry : conservativeModelCost();
}

/**
 * Anthropic fast mode rides the "priority" service tier on the models that
 * accept it. Such a request may be served fast and billed at fast-mode
 * rates, so its reservation has to cover those rates; a hard cap would
 * otherwise flag a fast turn as a provider overrun.
 */
function requestsAnthropicFastMode(
  model: string,
  provider: string,
  options: LLMChatOptions,
): boolean {
  return (
    provider.trim().toLowerCase() === "anthropic" &&
    anthropicFastModeRequested(options) &&
    anthropicSupportsFastMode(model)
  );
}

function isOpenAiProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === "openai";
}

/**
 * OpenAI Fast mode is `service_tier: "priority"` (or "fast") and bills at
 * the model's Fast rates when the response reports that tier.
 */
function requestsOpenAiFastMode(
  provider: string,
  options: LLMChatOptions,
): boolean {
  return isOpenAiProvider(provider) && options.serviceTier === "priority";
}

/**
 * xAI priority processing is `service_tier: "priority"` on the Grok models
 * with a Fast tier, sent only off the xAI sign-in route (the recorded
 * `authMode`), and billed at 2x when the response reports that tier.
 */
function requestsXaiPriorityProcessing(
  model: string,
  provider: string,
  options: LLMChatOptions,
  factoryOptions: ProviderFactoryOptions,
): boolean {
  return (
    provider.trim().toLowerCase() === "grok" &&
    xaiSendsPriorityProcessing({
      model,
      serviceTier: options.serviceTier,
      authMode: factoryOptions.extra?.authMode,
    })
  );
}

/**
 * Reserve the most expensive documented outcome, or the registry ceiling
 * when the model or requested tier is unpriced. Fast requests reserve fast
 * rates. A reservation admits up to `inputTokens + outputTokens`
 * before reconciliation counts a token overrun, so a price that depends on
 * one request's input length (OpenAI long context above 272K) is taken at
 * the tier that total can reach. Undocumented tiers use the registry ceiling.
 */
function reservationRates(
  model: string,
  provider: string,
  inputTokens: number,
  outputTokens: number,
  options: LLMChatOptions,
  factoryOptions: ProviderFactoryOptions,
): ModelCostEntry {
  const standardEntry = pricedEntry(model, provider);
  const fast =
    requestsAnthropicFastMode(model, provider, options) ||
    requestsOpenAiFastMode(provider, options) ||
    (provider.trim().toLowerCase() === "minimax" &&
      model.trim().toLowerCase() === "minimax-m3" && options.serviceTier === "priority") ||
    requestsXaiPriorityProcessing(model, provider, options, factoryOptions);
  const selected = selectCallRates(standardEntry, {
    ...(fast ? { speed: "fast" as const } : {}),
    singleCallInputTokens: inputTokens + outputTokens,
  });
  return selected.documented ? selected.rates : conservativeModelCost();
}

function maximumTokenCostUsd(
  entry: Readonly<ModelCostEntry> | null,
  inputTokens: number,
  outputTokens: number,
  serverTools: readonly string[],
): number | null {
  if (entry === null) return null;
  const worstInputRate = Math.max(
    entry.inputUsdPer1K,
    entry.cachedInputUsdPer1K ?? 0,
    entry.cacheCreationUsdPer1K ?? 0,
    entry.cacheCreation1hUsdPer1K ?? 0,
  );
  const worstOutputRate = Math.max(
    entry.outputUsdPer1K,
    entry.reasoningOutputUsdPer1K ?? 0,
  );
  const tokenCost =
    (inputTokens / 1_000) * worstInputRate +
    (outputTokens / 1_000) * worstOutputRate;
  if (
    serverTools.some((name) => name !== "web_search" && name !== "x_search")
  ) {
    return null;
  }
  if (serverTools.length === 0) return tokenCost;
  if (
    entry.webSearchUsdPerRequest === undefined ||
    entry.webSearchUsdPerRequest < 0
  ) {
    return null;
  }
  // A provider-native search invocation consumes output tokens to encode its
  // call. One request per admitted output token is deliberately loose but is
  // a finite, conservative ceiling; hard-capped runs still deny these server
  // tools rather than reserving this impractically broad amount.
  return tokenCost + outputTokens * entry.webSearchUsdPerRequest;
}

function withoutProviderCharge(usage: LLMResponse["usage"]): LLMResponse["usage"] {
  const { providerCostUsd: _charge, ...rest } = usage;
  return rest;
}

function usageCostUsd(
  model: string,
  provider: string,
  usage: LLMResponse["usage"],
  serverTools: readonly string[],
): { costUsd: number; costEstimated?: boolean } | null {
  const entry = pricedEntry(model, provider);
  if (
    serverTools.some(
      (name) => name !== "web_search" && name !== "x_search",
    )
  ) {
    return null;
  }
  const cachedInputTokens = usage.cachedInputTokens ?? 0;
  // Chat Completions cannot report prompt-cache writes as their own field
  // (usage.cacheWritesUnreported), so a real write there is indistinguishable
  // from ordinary input and would otherwise be priced at the input rate
  // instead of the model's higher cache-write rate. The reservation already
  // assumes the worst case (maximumTokenCostUsd reserves every input token at
  // the dearest of input/cached/cache-write rate), so reconciliation has to
  // match that worst case here, or it releases too much of the reservation
  // and a later call can be admitted past the real cumulative spend. Price
  // every uncached input token as a cache write; models without a higher
  // cache-write rate are unaffected and price exactly as before.
  const reconstructedCacheWriteTokens =
    usage.cacheWritesUnreported === true &&
    entry.cacheCreationUsdPer1K !== undefined &&
    entry.cacheCreationUsdPer1K > entry.inputUsdPer1K
      ? Math.max(0, usage.promptTokens - cachedInputTokens)
      : undefined;
  const modelUsage: ModelUsage = {
    model,
    provider,
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    cachedInputTokens,
    cacheCreationInputTokens:
      reconstructedCacheWriteTokens ?? usage.cacheCreationInputTokens ?? 0,
    cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens ?? 0,
    webSearchRequests: usage.webSearchRequests ?? 0,
    totalTokens: usage.totalTokens,
    turns: 1,
    // One request: per-request rates such as OpenAI long context apply.
    singleCall: true,
    // Charge by the speed the provider reports it served, not the one
    // requested: a fast request served at standard speed bills standard.
    ...(usage.speed === "fast" ? { speed: "fast" as const } : {}),
    // What the provider says it charged is the price of record.
    ...(usage.providerCostUsd !== undefined ? { providerCostUsd: usage.providerCostUsd } : {}),
  };
  const resolved = computeUsdCostWithResolution(
    modelUsage,
    DEFAULT_MODEL_COSTS,
  );
  return {
    costUsd: resolved.costUsd,
    ...(resolved.costEstimated ? { costEstimated: true } : {}),
  };
}


function paidServerToolNames(
  options: LLMChatOptions,
  nativeTools: readonly Readonly<Record<string, unknown>>[],
  actualCatalogKnown = false,
): readonly string[] {
  const paidNames = new Set([
    "web_search", "x_search", "code_interpreter", "file_search", "mcp",
  ]);
  // Native definitions include defaults selected without an allowlist and
  // normalize named MCP servers to their billable tool type. Keep explicit
  // routing guards for providers whose native catalogs are not projected here.
  return [...new Set([
    ...(actualCatalogKnown ? [] : options.toolRouting?.allowedToolNames ?? []),
    ...nativeTools.map((tool) => tool.toolType),
  ].filter((name): name is string => typeof name === "string" && paidNames.has(name)))];
}

function cancellationAfterDispatch(signal: AbortSignal): Error | undefined {
  if (!signal.aborted) return undefined;
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new AdmissionDeniedError(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "admission_cancelled",
    "cancelled",
  );
}

/**
 * Admit, bound, dispatch and reconcile one logical provider call.
 *
 * A provider failure after the dispatch marker is conservative: usage becomes
 * `held_unknown`; generic catch/finally code must never refund it as zero.
 */
/**
 * Whether a provider-reported model id names the model we asked for.
 *
 * Local servers answer with their own canonical id: ask LM Studio for
 * `unsloth/qwen3.8-27b` and it replies `qwen3.8-27b`. Compared as raw
 * strings that reads as the provider silently switching models, which
 * books a fallback against a step that already exists and kills the turn
 * with AdmissionStepConflictError — the user sees an empty answer.
 * Vendor prefix and case are not identity.
 */
function isSameModelIdentity(reported: string, requested: string): boolean {
  const normalize = (value: string): string =>
    value.trim().toLowerCase().split("/").pop() ?? value.trim().toLowerCase();
  if (reported.trim().toLowerCase() === requested.trim().toLowerCase()) {
    return true;
  }
  return normalize(reported) === normalize(requested);
}

/**
 * Smallest answer worth admitting a turn for.
 *
 * Below this the window is genuinely spent: the reply would be truncated into
 * uselessness and the turn is better refused with a reason than answered with
 * a fragment. Compaction is the path back from here, not a smaller ceiling.
 */
export const MIN_ADMISSIBLE_OUTPUT_TOKENS = 1_024;

/** The provider's context-length refusal, when it is the error or one of its causes. */
function contextWindowRefusalIn(
  error: unknown,
): LLMContextWindowExceededError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof LLMContextWindowExceededError) return current;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Shared context-fit authority for admission and advisory-compaction preflight.
 * Keep the complete input; only lower the requested output ceiling. A caller's
 * explicit smaller ceiling remains valid when it fits without clamping.
 */
export function fitOutputReservationToContext(
  accounting: Pick<TokenAccountingResult, "admissible" | "inputTokens" | "totalTokens">,
  contextWindowTokens: number,
  maxOutputTokens: number,
  // Room the provider itself withholds before it will accept a request. A
  // provider that declares nothing keeps the previous arithmetic exactly.
  providerContextSafetyBufferTokens = 0,
): number | undefined {
  if (!accounting.admissible) return undefined;
  const providerBuffer = Number.isFinite(providerContextSafetyBufferTokens)
    ? Math.max(0, Math.floor(providerContextSafetyBufferTokens))
    : 0;
  if (accounting.totalTokens + providerBuffer <= contextWindowTokens) {
    return maxOutputTokens;
  }
  const roomLeftByPrompt =
    contextWindowTokens - accounting.inputTokens - providerBuffer;
  return roomLeftByPrompt >= MIN_ADMISSIBLE_OUTPUT_TOKENS
    ? Math.min(maxOutputTokens, roomLeftByPrompt)
    : undefined;
}

/**
 * The least room an answer needs to be worth its call when money runs out, by
 * effort. Thinking counts as output, a model thinks longer with more effort,
 * and an answer that is cut off in its thinking says nothing.
 */
const LEAST_ANSWER_TOKENS: Readonly<Partial<Record<string, number>>> = Object.freeze({
  medium: 16_384, high: 16_384, xhigh: 32_768, max: 65_536,
});
const SHORT_ANSWER_TOKENS = 8_192;

/**
 * That goes for the first answer. A conversation that has one goes on while
 * the cap still pays for a short answer: its work so far is paid for, and a
 * refused call would lose it with most of the cap unspent.
 */
function leastAnswerTokens(reasoningEffort: string | undefined, goesOn = false): number {
  return goesOn ? SHORT_ANSWER_TOKENS : LEAST_ANSWER_TOKENS[reasoningEffort ?? "none"] ?? SHORT_ANSWER_TOKENS;
}

/**
 * The same for a cost cap: the prompt is fixed, so the answer gets what the
 * rest of the cap still pays for after it. Only ever lowers the ceiling.
 * Undefined when too little is left for an answer at this effort: the call is
 * then refused with the figures it was asked for with.
 */
export function fitOutputReservationToCost(input: {
  readonly remainingUsd: number;
  readonly promptCostUsd: number;
  /** What the call costs at most with the whole ceiling. */
  readonly costUsd: number;
  readonly maxOutputTokens: number;
  readonly reasoningEffort?: string;
  /** Whether the conversation already holds an answer of the model. */
  readonly goesOn?: boolean;
}): number | undefined {
  const { remainingUsd, promptCostUsd, costUsd, maxOutputTokens } = input;
  if (costUsd <= remainingUsd) return maxOutputTokens;
  // One token less, so that rounding never takes the reservation over the cap.
  const fitted = Math.floor(((remainingUsd - promptCostUsd) * maxOutputTokens) / (costUsd - promptCostUsd)) - 1;
  return fitted >= leastAnswerTokens(input.reasoningEffort, input.goesOn) ? Math.min(fitted, maxOutputTokens) : undefined;
}

export async function runAdmittedModelCall(
  params: AdmittedModelCallOptions,
): Promise<LLMResponse> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await runAdmittedModelAttempt(attempt === 0 ? params : {
        ...params,
        stepId: `${params.stepId}:openai-auth:${attempt}`,
        options: { ...params.options, openAiAuthRetryAttempt: attempt } as typeof params.options & OpenAIAuthRetryChatOptions,
      });
      if (isChatGptPlan(params.providerName, readProviderFactoryOptions(params.provider), accountingEnvironment(params.session))) {
        return { ...response, usage: { ...response.usage, billingMode: "plan" } };
      }
      return response;
    } catch (error) {
      if (error instanceof AnthropicThinkingRefusedError) {
        // Nothing was generated or billed, and the adapter sends no earlier
        // thinking any more: the same call once more, admitted anew.
        params.signal?.throwIfAborted();
        return runAdmittedModelCall({ ...params, stepId: `${params.stepId}:without-thinking` });
      }
      if (params.providerName !== "openai" || !(error instanceof OpenAIAuthRetryError) || attempt >= 2) {
        throw error;
      }
      params.signal?.throwIfAborted();
    }
  }
}

async function runAdmittedModelAttempt(
  params: AdmittedModelCallOptions,
): Promise<LLMResponse> {
  const taskBudget = taskBudgetOf(params.session);
  const client = params.session.services.executionAdmission;
  const invoke = (options: LLMChatOptions): Promise<LLMResponse> => {
    if (!taskBudget) return params.invoke(options);
    return (async () => {
      const reserve = (options.accountedInputTokens ?? 0) + (options.maxOutputTokens ?? 0);
      // Admission checked the checkpoint before acquiring its lease. Reading
      // durable usage again here would count that same lease a second time and
      // could pause after markDispatched. Embedders without admission still
      // need the local checkpoint before invoking the provider.
      if (client === undefined) {
        await prepareInteractiveTaskBudgetCall(params.session, reserve, params.signal);
      }
      return taskBudget.invoke(reserve, () => params.invoke(options));
    })();
  };
  const providerFactoryOptions = readProviderFactoryOptions(params.provider);
  const accountingEnv = accountingEnvironment(params.session);
  // A few structurally typed embedding/test providers predate the explicit
  // identity fields on this boundary. Keep the admission path fail-safe at
  // runtime by resolving the same concrete identity from request, factory,
  // session, and provider data instead of dereferencing an unchecked cast.
  const requestedProvider =
    nonBlankString(params.providerName) ??
    nonBlankString(params.provider.name) ??
    "unknown";
  const sessionModel = nonBlankString(params.session.modelInfo?.slug);
  // Config and recovery surfaces reference models in cross-provider
  // "provider:model" form. The admitted identity must be the provider-local
  // slug: it is what reaches the provider wire (ollama rejects a
  // "ollama:"-prefixed name outright), and it is the key for session
  // context-window and pricing lookups. Only an exact provider-name prefix is
  // stripped, so provider-local ids that legitimately contain colons (for
  // example "amazon.nova-pro-v1:0" or "qwen3-coder:30b") pass through.
  const requestedModel = providerLocalModelSlug(
    nonBlankString(params.model) ??
      nonBlankString(params.options.model) ??
      nonBlankString(providerFactoryOptions.model) ??
      sessionModel ??
      "unknown",
    requestedProvider,
  );

  const recordLocalRejection = async (error: unknown, localValidation = false): Promise<void> => {
    if (!(error instanceof LLMCapabilityError) && !localValidation) return;
    const capability = error instanceof LLMCapabilityError ? error.capability : "request_features";
    // Never persist request text, arbitrary adapter messages or credentials in
    // this diagnostic. The capability is a closed, local classification.
    params.session.emit?.({
      id: `${params.stepId}:capability`,
      msg: { type: "warning", payload: {
        cause: "local_provider_capability_rejection",
        message: `Local provider capability rejection (${capability}); no model request was dispatched.`,
      } },
    });
    if (client === undefined) return;
    try {
      const rejectedLease = await client.acquire({
        stepId: params.stepId, kind: "model_turn",
        ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
        ...(params.parentRunId !== undefined ? { parentRunId: params.parentRunId } : {}),
        ...(params.parentScopeId !== undefined ? { parentScopeId: params.parentScopeId } : {}),
        model: requestedModel, provider: requestedProvider,
        maxInputTokens: 0, maxOutputTokens: 0, maxCostUsd: 0,
        denialReason: "local_provider_capability_rejection",
      }, params.signal);
      // Embedders must honor denialReason. Remain fail-closed even if an old
      // client incorrectly grants this explicitly rejected request.
      try { client.void(rejectedLease.reservation.reservationId, "local_provider_capability_rejection"); }
      finally { client.acknowledgeCompletion(rejectedLease.reservation.reservationId); }
    } catch (denial) {
      if (!(denial instanceof AdmissionDeniedError)) throw denial;
    }
  };

  const stagedFallbackEvent =
    params.fallback === undefined
      ? undefined
      : {
          stepId: params.stepId,
          fromModel: params.fallback.fromModel,
          toModel: requestedModel,
          ...(params.fallback.fromProvider !== undefined
            ? { fromProvider: params.fallback.fromProvider }
            : {}),
          toProvider: requestedProvider,
          reason: params.fallback.reason,
        };

  // Managed providers may route from the request-scoped model override. The
  // returned opaque handle pins that exact delegate through admission and the
  // one permitted wire attempt, eliminating profile/dispatch re-resolution.
  let profile: LLMProviderExecutionProfile | undefined;
  try {
    profile = await params.provider.getExecutionProfile?.(params.options);
  } catch (error) {
    // Profile resolution precedes acquisition because its concrete identity
    // determines the reservation. If this exact step already exists (for
    // example after restart), preserve the staged fallback in its journal.
    // recordFallback is otherwise a no-op; the caller intentionally receives
    // no handoff callback and retains the decision for a later retry.
    if (stagedFallbackEvent !== undefined && client !== undefined) {
      try {
        client.recordFallback(stagedFallbackEvent);
      } catch {
        // No lease exists to clean up and the pending decision remains the
        // recovery authority. Preserve the profile error as the primary cause.
      }
    }
    await recordLocalRejection(error);
    throw error;
  }
  const routedProvider = profile?.provider?.trim();
  const usesConcreteExecutionIdentity =
    routedProvider !== undefined &&
    routedProvider.length > 0 &&
    routedProvider !== requestedProvider;
  const effectiveProvider = usesConcreteExecutionIdentity
    ? routedProvider
    : requestedProvider;
  const effectiveModel =
    usesConcreteExecutionIdentity && profile?.model?.trim()
      ? providerLocalModelSlug(profile.model.trim(), effectiveProvider)
      : requestedModel;
  // A managed AgenC call is charged in AgenC credits at the gateway's price
  // for the route it was admitted on, not at the concrete provider's public
  // price. A route with its own `agenc:` price is reserved and settled at it.
  // The gateway refuses a response whose model is not a reviewed id of the
  // route, so a reported generation id never changes that price. Any other
  // managed route keeps the concrete provider's price.
  const managedRoutePriced =
    requestedProvider === "agenc" &&
    usesConcreteExecutionIdentity &&
    hasManagedRoutePrice(effectiveModel);
  const pricingProvider = managedRoutePriced ? "agenc" : effectiveProvider;
  const configuredMaxOutputTokens =
    positiveInteger(params.options.maxOutputTokens) ??
    positiveInteger(profile?.maxOutputTokens);
  const hasHardCostCap =
    client?.scope.hasHardCostCap === true ||
    client?.scope.maxCostUsd !== undefined;
  const hasHardTokenCap =
    client?.scope.hasHardTokenCap === true ||
    client?.scope.maxTokens !== undefined;
  // A provider that cannot take a request ceiling may still declare the
  // model's documented maximum output (the ChatGPT sign-in backend). No
  // answer can exceed it, so under a hard cap the reservation uses it.
  const modelOutputBound = profile?.supportsMaxOutputTokens === true
    ? undefined
    : positiveInteger(profile?.modelMaximumOutputTokens);
  // A denied preflight still enters the durable admission API. Zero is only
  // a persisted placeholder for the rejected request; it never reaches a
  // provider because denialReason is resolved before queue/claim.
  const maxOutputTokens =
    (hasHardCostCap || hasHardTokenCap) &&
    modelOutputBound !== undefined &&
    configuredMaxOutputTokens !== undefined
      ? Math.max(configuredMaxOutputTokens, modelOutputBound)
      : configuredMaxOutputTokens ?? 0;
  // Under a hard aggregate token/USD cap the reservation must be a real
  // upper bound, so the provider has to enforce the request-scoped output
  // ceiling and report authoritative usage. Without a hard cap that
  // requirement would brick every provider that cannot accept an output
  // ceiling at all — the ChatGPT subscription backend rejects
  // max_output_tokens by design — so uncapped calls admit as before and
  // their usage is conservatively held unknown after dispatch.
  const providerContractUnavailable =
    (hasHardCostCap || hasHardTokenCap) &&
    (profile?.usageReporting !== "authoritative" ||
      (profile.supportsMaxOutputTokens !== true &&
        modelOutputBound === undefined));

  const contextWindowTokens =
    positiveInteger(params.options.contextWindowTokens) ??
    positiveInteger(profile?.contextWindowTokens) ??
    (sessionModel === effectiveModel
      ? positiveInteger(params.session.modelInfo?.contextWindow)
      : undefined) ??
    getContextWindowForModel(effectiveModel);
  const accountingOptions = accountingOptionsForProvider(
    params.provider,
    providerFactoryOptions,
    {
      ...params.options,
      model: effectiveModel,
      // An omitted service_tier runs at the OpenAI project's default tier,
      // which can be Fast (fast-mode guide). Under a hard USD cap the
      // Standard reservation must bound the call, so name Standard.
      ...(hasHardCostCap &&
      isOpenAiProvider(effectiveProvider) &&
      params.options.serviceTier === undefined
        ? { serviceTier: "default" as const }
        : {}),
      ...(configuredMaxOutputTokens !== undefined
        ? { maxOutputTokens: configuredMaxOutputTokens }
        : {}),
      ...(profile?.providerExecutionHandle !== undefined
        ? { providerExecutionHandle: profile.providerExecutionHandle }
        : {}),
    },
    contextWindowTokens,
  );
  let accountingProjection: ReturnType<typeof projectProviderAccountingRequest>;
  try {
    await params.provider.validateRequest?.(params.messages, accountingOptions);
    accountingProjection = projectProviderAccountingRequest(params.provider, params.messages, accountingOptions);
  } catch (error) {
    // Validation and pure accounting projection prove no model dispatch,
    // including a local builder's TypeError. Never infer this around invoke().
    await recordLocalRejection(error, true);
    throw error;
  }
  const providerNativeTools = accountingProjection.providerNativeTools ?? providerNativeToolsForAccounting(
    params.provider,
    effectiveProvider,
    effectiveModel,
    providerFactoryOptions.extra ?? {},
    accountingProjection.options,
  );
  const paidServerTools = paidServerToolNames(
    accountingProjection.options,
    providerNativeTools,
    accountingProjection.providerNativeTools !== undefined,
  );
  const tokenCountCapability = params.provider.tokenCountCapability;
  const accountingRequest = createTokenAccountingRequest({
    provider: effectiveProvider,
    model: effectiveModel,
    // The usage this call reports calibrates later fallback estimates in the conversation.
    ...(params.session.conversationId
      ? { calibrationScope: params.session.conversationId }
      : {}),
    messages: accountingProjection.messages,
    options: accountingProjection.options,
    ...(providerNativeTools.length > 0 ? { providerNativeTools } : {}),
    endpointIdentity: providerFactoryOptions.baseURL,
    configurationRevision: oneShotFastModeActive() && tokenCountCapability === undefined
      ? UNCACHED_CONFIGURATION_REVISION
      : createTokenAccountingConfigurationRevision({
      systemPrompt: accountingProjection.options.systemPrompt ?? "",
      tools: accountingProjection.options.tools ?? [],
      temperature: accountingProjection.options.temperature ?? null,
      providerNativeTools,
      contextWindowTokens,
      maxOutputTokens,
    }),
    contextWindowTokens,
    reservedOutputTokens: maxOutputTokens,
  });
  let accountingResult: TokenAccountingResult | undefined;
  let accountingFailureReason: string | undefined;
  // Reduced below when the prompt leaves less room than the reservation asks
  // for. Everything downstream — cost ceiling, lease, provider request — reads
  // the admitted value, so the reservation and the wire request cannot drift.
  let admittedMaxOutputTokens = maxOutputTokens;
  try {
    accountingResult = await tokenAccountingService.count(accountingRequest, {
      ...(tokenCountCapability !== undefined
        ? { capability: tokenCountCapability }
        : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
    if (!accountingResult.admissible) {
      accountingFailureReason = "token_accounting_uncertain";
    } else {
      // The prompt and the reservation share one window, and only the prompt
      // is fixed. Denying here throws away a turn the model could still have
      // answered, just more briefly, so spend what the prompt left instead.
      //
      // The reservation is a ceiling on the answer, not a promise of one, and
      // it only ever shrinks on this path: a caller cannot widen its budget by
      // sending a longer prompt. Deny remains for the case that is genuinely
      // unanswerable, where the prompt alone leaves less room than a usable
      // reply needs.
      const fittedOutputTokens = fitOutputReservationToContext(
        accountingResult, contextWindowTokens, maxOutputTokens,
        profile?.contextSafetyBufferTokens ?? 0,
      );
      if (fittedOutputTokens === undefined) {
        accountingFailureReason = "context_window_exceeded";
      } else {
        admittedMaxOutputTokens = fittedOutputTokens;
      }
    }
  } catch (error) {
    if (params.signal?.aborted === true) {
      throw params.signal.reason ?? error;
    }
    accountingFailureReason = "token_accounting_unavailable";
  }
  const countedInputTokens = accountingResult?.inputTokens ?? 0;
  // Provider-native server tools (web_search, x_search, code_interpreter,
  // file_search, mcp) execute on the provider side and feed their results back
  // into the same turn's context. Token accounting can only count the messages
  // this process sends, so the counted total systematically under-states the
  // real input for these turns: an observed web_search reserved 2,565 tokens
  // and reported 10,104, and reservations of ~2.6k against reported 48k-53k
  // are routine. Reconciliation then sees actualTokens > reserved_tokens,
  // flags provider_overrun, and sets blocked_by_provider_overrun on the
  // allocation, which cancels every later step in the run. A single search
  // takes down the whole session.
  //
  // The provider cannot feed back more than the context window, so that is the
  // true upper bound for these turns. Reserve it instead of the uncountable
  // estimate. This only widens the reservation; the authoritative reported
  // usage is still what gets charged at reconciliation.
  const maxInputTokens =
    paidServerTools.length > 0 &&
    contextWindowTokens > countedInputTokens
      ? contextWindowTokens
      : countedInputTokens;
  const unboundedPaidServerTool =
    hasHardCostCap && paidServerTools.length > 0;
  const ratesFor = (outputTokens: number) => reservationRates(
    effectiveModel,
    pricingProvider,
    maxInputTokens,
    outputTokens,
    accountingProjection.options,
    providerFactoryOptions,
  );
  let reservedRates = ratesFor(admittedMaxOutputTokens);
  const costOf = (outputTokens: number, rates = reservedRates) => maximumTokenCostUsd(
    rates,
    maxInputTokens,
    outputTokens,
    paidServerTools,
  );
  let maximumCost = costOf(admittedMaxOutputTokens);
  // The provider has to hold the ceiling, or a lower one would promise what nobody keeps.
  if (hasHardCostCap && maximumCost !== null && accountingFailureReason === undefined &&
      paidServerTools.length === 0 && profile?.supportsMaxOutputTokens === true) {
    const remainingUsd = client?.getRemainingCostUsd?.();
    const { reasoningEffort } = accountingOptions;
    const goesOn = params.messages.some((message) => message.role === "assistant");
    const fit = (ceiling: number, rates: ModelCostEntry) => remainingUsd === undefined ? undefined : fitOutputReservationToCost({
      remainingUsd, promptCostUsd: costOf(0, rates) ?? 0, costUsd: costOf(ceiling, rates) ?? 0, maxOutputTokens: ceiling,
      goesOn, ...(reasoningEffort !== undefined && { reasoningEffort }),
    });
    let fitted = fit(admittedMaxOutputTokens, reservedRates);
    // A request over some length costs more for all of its tokens, and the answer counts with it here. What is left
    // may still pay for an answer that keeps the call below that length.
    const short = (pricedEntry(effectiveModel, pricingProvider).longContext?.aboveInputTokens ?? 0) - maxInputTokens;
    if (short < admittedMaxOutputTokens && short >= leastAnswerTokens(reasoningEffort, goesOn)) {
      const rates = ratesFor(short), shorter = fit(short, rates);
      if (fitted !== admittedMaxOutputTokens && shorter !== undefined && shorter > (fitted ?? 0)) {
        fitted = shorter;
        reservedRates = rates;
      }
    }
    if (fitted !== undefined && fitted < admittedMaxOutputTokens) {
      admittedMaxOutputTokens = fitted;
      maximumCost = costOf(fitted);
    }
  }
  const denialReason =
    accountingFailureReason ??
    (configuredMaxOutputTokens === undefined
      ? "unbounded_model_output"
      : providerContractUnavailable
        ? "provider_budget_contract_unavailable"
        : unboundedPaidServerTool
          ? "unbounded_provider_tool_under_hard_cap"
          : hasHardCostCap && maximumCost === null
            ? "unpriced_provider_tool_under_hard_cap"
            : undefined);
  if (client === undefined) {
    if (params.session.services.admissionRequired !== false) {
      throw new AdmissionDeniedError("admission_kernel_unavailable");
    }
    if (accountingFailureReason !== undefined) {
      throw new AdmissionDeniedError(accountingFailureReason);
    }
    return invoke({
      ...accountingOptions,
      ...(configuredMaxOutputTokens !== undefined
        ? { maxOutputTokens: admittedMaxOutputTokens }
        : {}),
      // Warning only, and only when fitting actually took something away.
      // The adapter would otherwise see the fitted value as the request and
      // could not report the squeeze. Omitted when nothing was lowered, so a
      // call that was never squeezed dispatches exactly the options it did
      // before. Never widens the wire ceiling.
      ...(configuredMaxOutputTokens !== undefined &&
      admittedMaxOutputTokens < configuredMaxOutputTokens
        ? { requestedMaxOutputTokens: configuredMaxOutputTokens }
        : {}),
      ...(accountingResult !== undefined
        ? { accountedInputTokens: accountingResult.inputTokens }
        : {}),
    });
  }
  const fallbackEvent =
    stagedFallbackEvent === undefined
      ? undefined
      : {
          ...stagedFallbackEvent,
          toModel: effectiveModel,
          toProvider: effectiveProvider,
        };
  const routingEvent = usesConcreteExecutionIdentity
    ? {
        stepId: params.stepId,
        fromModel: requestedModel,
        toModel: effectiveModel,
        fromProvider: requestedProvider,
        toProvider: effectiveProvider,
        reason: "provider_execution_profile_resolution",
      }
    : undefined;
  let lease;
  await prepareInteractiveTaskBudgetCall(params.session, maxInputTokens + admittedMaxOutputTokens, params.signal);
  if (taskBudget?.limit !== undefined &&
      taskBudget.tokens + maxInputTokens + admittedMaxOutputTokens > taskBudget.limit) {
    taskBudget.stop();
  }
  try {
    lease = await client.acquire(
      {
        stepId: params.stepId,
        kind: "model_turn",
        ...(params.sessionId !== undefined
          ? { sessionId: params.sessionId }
          : {}),
        ...(params.parentRunId !== undefined
          ? { parentRunId: params.parentRunId }
          : {}),
        ...(params.parentScopeId !== undefined
          ? { parentScopeId: params.parentScopeId }
          : {}),
        model: effectiveModel,
        provider: effectiveProvider,
        maxInputTokens,
        maxOutputTokens: admittedMaxOutputTokens,
        maxCostUsd: maximumCost,
        ...(reservedRates.costEstimated || reservedRates.catalogEstimate ? { costEstimated: true } : {}),
        ...(denialReason !== undefined ? { denialReason } : {}),
      },
      params.signal,
    );
  } catch (error) {
    if (error instanceof AdmissionDeniedError && error.reason === "model_call_budget_exceeded") {
      taskBudget?.stop();
    }
    // Denied/queued-then-cancelled attempts still need durable routing
    // evidence. recordFallback is a no-op only when acquisition failed before
    // the repository could create the step row.
    if (fallbackEvent !== undefined) client.recordFallback(fallbackEvent);
    if (routingEvent !== undefined) client.recordFallback(routingEvent);
    throw error;
  }

  const reservationId = lease.reservation.reservationId;
  let dispatched = false;
  let settled = false;
  let lateCancellation: Error | undefined;
  try {
    // Acquisition owns durable budget and concurrency capacity. Keep routing
    // evidence inside the guarded settlement region so a journal failure
    // before the wire attempt voids the reservation and the finally path still
    // acknowledges physical completion.
    if (fallbackEvent !== undefined) {
      client.recordFallback(fallbackEvent);
      // A successful acquisition proves the step row exists, so a successful
      // recordFallback call is the durable handoff point. Profile resolution
      // and pre-acquisition failures never reach this callback, allowing the
      // caller to retain a pending recovery decision for another attempt.
      params.onFallbackRecorded?.();
    }
    if (routingEvent !== undefined) client.recordFallback(routingEvent);
    taskBudget?.assertFits(maxInputTokens + Math.min(
      admittedMaxOutputTokens, lease.request.estimate.maxOutputTokens));
    client.markDispatched(reservationId, {
      boundary: "provider_wire",
      details: {
        model: effectiveModel,
        provider: effectiveProvider,
        ...(usesConcreteExecutionIdentity
          ? {
              routedFromModel: params.model,
              routedFromProvider: params.providerName,
            }
          : {}),
        maxOutputTokens: admittedMaxOutputTokens,
        tokenAccountingSource: accountingResult?.source,
        tokenAccountingConfidence: accountingResult?.confidence,
        tokenAccountingCoverageComplete: accountingResult?.coverage.complete,
        // The billing route, so a call that never reports usage is still known as a plan call.
        ...(planAccountingEnabled(accountingEnv) && (isChatGptPlan(requestedProvider, providerFactoryOptions, accountingEnv) ||
          resolveModelCostEntry({ model: effectiveModel, provider: effectiveProvider }, DEFAULT_MODEL_COSTS)?.entry.label === "plan")
          ? { billingMode: "plan" } : {}),
      },
    });
    dispatched = true;
    // The lease minimum can be lower than the admitted ceiling, so this is the
    // figure actually dispatched and therefore the one a squeeze is measured
    // against.
    const dispatchedMaxOutputTokens = Math.min(
      admittedMaxOutputTokens,
      lease.request.estimate.maxOutputTokens,
    );
    const response = await invoke({
      ...accountingOptions,
      ...(profile?.providerExecutionHandle !== undefined
        ? { providerExecutionHandle: profile.providerExecutionHandle }
        : {}),
      // A retry or continuation fallback is a new wire attempt and therefore
      // requires a new durable reservation. Adapters must surface the error
      // to the caller instead of retrying beneath this lease.
      singleWireAttempt: true,
      ...(accountingResult !== undefined
        ? { accountedInputTokens: accountingResult.inputTokens }
        : {}),
      // The admitted maximum is the provider-facing maximum. A caller cannot
      // raise it after reservation by mutating/rebuilding options.
      maxOutputTokens: dispatchedMaxOutputTokens,
      // Warning only, as above, measured against what is actually dispatched.
      ...(configuredMaxOutputTokens !== undefined &&
      dispatchedMaxOutputTokens < configuredMaxOutputTokens
        ? { requestedMaxOutputTokens: configuredMaxOutputTokens }
        : {}),
      // The lease signal also carries parent cancellation, deadline expiry,
      // daemon shutdown, and restart recovery decisions.
      signal: lease.signal,
    });
    // The provider has physically answered, but no durable accounting result
    // has committed. A process loss here must recover as unknown, never free.
    hitM4DurabilityFailpoint("before_model_response_commit");
    // Snapshot cancellation at physical provider settlement. Reconciliation
    // below may itself abort the lease on overrun, which is a different
    // terminal cause from a cancellation that already won the wire race.
    lateCancellation = cancellationAfterDispatch(lease.signal);
    const usage = response.usage;
    if (usage.availability !== "reported" || usage.provenance !== "provider") {
      client.holdUnknown(reservationId, "missing_provider_usage");
      settled = true;
      hitM4DurabilityFailpoint("after_model_response_commit");
      // An abort-ignoring provider may still resolve after durable
      // cancellation. Keep its conservative settlement, but never revive the
      // cancelled call by returning that response to the caller.
      if (lateCancellation !== undefined) throw lateCancellation;
      return response;
    }
    if (
      response.model !== "" &&
      !isSameModelIdentity(response.model, effectiveModel)
    ) {
      client.recordFallback({
        stepId: params.stepId,
        fromModel: effectiveModel,
        toModel: response.model,
        fromProvider: effectiveProvider,
        toProvider: effectiveProvider,
        reason: "provider_reported_model_change",
      });
    }
    const actualModel = response.model || effectiveModel;
    const actualPrice = usageCostUsd(
      managedRoutePriced ? effectiveModel : actualModel,
      pricingProvider,
      // A managed call is billed in AgenC credits, never at what the upstream
      // provider charged the gateway.
      requestedProvider === "agenc" ? withoutProviderCharge(usage) : usage,
      paidServerTools,
    );
    if (actualPrice === null) {
      if (hasHardCostCap) {
        // This is one durable transaction, not holdUnknown followed by a
        // separate cancellation: the dispatched reservation remains fully
        // charged while the canonical run tree, spawn edges, and admission
        // locks are committed together before any live shutdown is attempted.
        client.cancelRun("unpriced_provider_response");
      } else {
        // Tokens are authoritative even when monetary pricing is unavailable.
        // Reconcile them while retaining the conservative monetary hold.
        const reported = reconciledTokenUsage(usage);
        client.reconcile(reservationId, { ...reported, costUsd: null });
      }
      settled = true;
      hitM4DurabilityFailpoint("after_model_response_commit");
      if (hasHardCostCap) {
        params.session.abortTerminal("provider_overrun");
        void params.session.services.agentControl.shutdownAgentTree?.(
          params.session.conversationId,
        );
        if (lateCancellation !== undefined) throw lateCancellation;
        throw new AdmissionDeniedError("unpriced_provider_response");
      }
      if (lateCancellation !== undefined) throw lateCancellation;
      return response;
    }
    const reconciled = reconciledTokenUsage(usage);
    if (accountingResult !== undefined) {
      tokenAccountingService.recordProviderUsage(
        accountingResult,
        reconciled.inputTokens,
        // A provider-native server tool feeds its results (search pages, code
        // output) back into this turn on the provider side, so the reported
        // input exceeds anything this process could count. Learning from that
        // ratio locked a grok-4.7 conversation's factor at the cap after two
        // web searches (reported 58,887 and 62,442 against a query-sized
        // count), and every later turn was then denied context_window_exceeded
        // with the real prompt at 86k of a 500k window. Only the provider-native
        // tools actually configured for this call count: a client tool that
        // happens to be named web_search runs here and is counted normally.
        { calibrate: providerNativeTools.length === 0 },
      );
    }
    const outcome = client.reconcile(reservationId, {
      inputTokens: reconciled.inputTokens,
      outputTokens: reconciled.outputTokens,
      costUsd: actualPrice.costUsd,
      ...(planAccountingEnabled(accountingEnv) ? { billingDetails: {
        billingMode: isChatGptPlan(requestedProvider, providerFactoryOptions, accountingEnv) ||
          resolveModelCostEntry({ model: actualModel, provider: pricingProvider }, DEFAULT_MODEL_COSTS)?.entry.label === "plan"
          ? "plan" as const : "metered" as const,
        ...(usage.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
        ...(pricingProvider === "deepseek" ? { offPeakEligibleCostUsd: usage.providerCostUsd !== undefined ? 0 :
          Math.max(0, actualPrice.costUsd - (usage.webSearchRequests ?? 0) *
            (resolveModelCostEntry({ model: actualModel, provider: pricingProvider }, DEFAULT_MODEL_COSTS)?.entry.webSearchUsdPerRequest ?? 0)) } : {}),
        ...(isChatGptPlan(requestedProvider, providerFactoryOptions, accountingEnv)
          ? actualPrice.costEstimated ? { apiEquivalentUnknown: true } : { apiEquivalentUsd: actualPrice.costUsd }
          : {}),
      } } : {}),
      ...(actualPrice.costEstimated ? { costEstimated: true } : {}),
    });
    settled = true;
    hitM4DurabilityFailpoint("after_model_response_commit");
    if (outcome.outcome === "provider_overrun") {
      params.session.abortTerminal("provider_overrun");
      void params.session.services.agentControl.shutdownAgentTree?.(
        params.session.conversationId,
      );
      if (lateCancellation !== undefined) throw lateCancellation;
      throw new AdmissionDeniedError("provider_overrun");
    }
    if (lateCancellation !== undefined) throw lateCancellation;
    return response;
  } catch (error) {
    // A context-length refusal of a request admitted on a calibrated estimate
    // corrects that calibration before compaction retries the request.
    if (dispatched && accountingResult !== undefined) {
      const refusal = contextWindowRefusalIn(error);
      if (refusal !== undefined) {
        tokenAccountingService.recordContextOverflow(accountingResult, refusal.message);
      }
    }
    if (settled) {
      // Reconciliation/unknown-hold already reached an exactly-once terminal
      // state. Never overwrite it from a broad catch path.
    } else if (dispatched && (
      isLLMPreGenerationRejection(error, effectiveProvider) || neverConnected(error) ||
      (params.providerName === "agenc" && error instanceof LLMManagedAdmissionError)
    )) {
      // The adapter/gateway proved this exact attempt never generated, or no
      // connection to the provider came about. A plain rate-limit error or
      // missing/partial usage is not sufficient evidence.
      client.reconcile(reservationId, { inputTokens: 0, outputTokens: 0, costUsd: 0 });
    } else if (dispatched) {
      client.holdUnknown(reservationId, "provider_call_failed_after_dispatch");
    } else {
      client.void(reservationId, "provider_call_failed_before_dispatch");
    }
    if (lateCancellation !== undefined) throw lateCancellation;
    throw error;
  } finally {
    // Durable cancel/abort marks usage unknown immediately, but it must not
    // admit replacement work while an abort-ignoring provider is still live.
    // This is intentionally separate from durable reconciliation and is
    // idempotent when reconcile/holdUnknown/void already released the slot.
    client.acknowledgeCompletion(reservationId);
  }
}
