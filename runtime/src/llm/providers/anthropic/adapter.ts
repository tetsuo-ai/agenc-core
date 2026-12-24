/**
 * Messages API provider adapter.
 *
 * @module
 */

import type {
  LLMChatOptions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  LLMToolCall,
  StreamProgressCallback,
} from "../../types.js";
import {
  LLMAuthenticationError,
  LLMInvalidResponseError,
  LLMProviderError,
  mapLLMError,
  markLLMInitialHttpRejection,
  isLLMPreGenerationRejection,
  markLLMPreGenerationRejection,
} from "../../errors.js";
import { ProviderHttpClient } from "../../client.js";
import {
  ProviderHttpError,
  isInitialProviderHttpRejection,
  type ProviderHttpStreamResponse,
} from "../../client-session.js";
import {
  isFallbackTriggeredError,
  isResampleableStreamInterruption,
} from "../../../recovery/api-errors.js";
import {
  assertNonEmptyApiKey,
  buildBearerAuthHeaders,
} from "../../auth/bearer.js";
import {
  buildAnthropicMessagesRequest,
  markAnthropicReasoningIncludedInCompletion,
  parseAnthropicMessagesResponse,
  readAnthropicReasoningOutputTokens,
  readAnthropicThinkingTokenDetails,
  withAnthropicProcessedTokenTotal,
} from "../../wire/messages-anthropic.js";
import {
  AnthropicThinkingRefusedError,
  isAnthropicThinkingRefusal,
  sendsAnthropicThinking,
} from "../../wire/anthropic-thinking-replay.js";
import { createProviderToolNameWireLookup, decodeMcpToolNameFromWire } from "../../wire/mcp-tool-naming.js";
import { coerceUsage } from "../../wire/shared.js";
import {
  assertProviderStructuredOutputCompatibility,
} from "../../provider-capabilities.js";
import {
  ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
} from "../../structured-output.js";
import type { AnthropicProviderConfig } from "./types.js";
import { parseSSEFrames } from "../../_deps/sse.js";
import { CONTEXT_MANAGEMENT_BETA_HEADER } from "../../_deps/betas.js";
import { ANTHROPIC_FAST_MODE_BETA_HEADER } from "./fast-mode.js";
import {
  createTokenAccountingConfigurationRevision,
  type ProviderNativeTokenCountResult,
  type ProviderTokenCountCapability,
  type TokenAccountingRequest,
} from "../../token-accounting.js";
import {
  evaluateProviderFallback,
  normalizeFallbackRetryBudget,
  type ProviderFallbackDecision,
} from "../../api/fallback-ladder.js";
import { getRetryDelay, sleepMs } from "../../api/retry.js";
import { isProviderFundsFailure } from "../../funds.js";
import {
  BUILT_IN_PROVIDER_BASE_URLS,
  providerApiKeyEnvironmentLabel,
} from "../../registry/provider-info.js";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

interface AnthropicSseEvent {
  readonly event?: string;
  readonly data: Record<string, unknown>;
}

interface AnthropicUsageAccumulator {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly reported: boolean;
  /** `usage.speed` ("fast" or "standard") when the API reports it. */
  readonly speed?: string;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_creation?: { readonly ephemeral_1h_input_tokens?: number };
  readonly reasoning_output_tokens?: number;
  readonly output_tokens_details?: {
    readonly thinking_tokens: unknown;
  };
  readonly server_tool_use?: {
    readonly web_search_requests?: number;
  };
}

function withStreamingMetrics(response: LLMResponse): LLMResponse {
  return {
    ...response,
    requestMetrics: response.requestMetrics
      ? { ...response.requestMetrics, stream: true }
      : response.requestMetrics,
  };
}

function resolveMaxTokens(
  options: LLMChatOptions | undefined,
  fallback: number | undefined,
): number | undefined {
  const value = options?.maxOutputTokens ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : undefined;
}

function preferDefined<Key extends string, Value>(
  key: Key,
  primary: Value | undefined,
  fallback: Value | undefined,
): Partial<Record<Key, Value>> {
  const chosen = primary ?? fallback;
  if (chosen === undefined) return {};
  const defined: Partial<Record<Key, Value>> = {};
  defined[key] = chosen;
  return defined;
}

function mergeAnthropicUsage(
  usage: AnthropicUsageAccumulator,
  partUsage: unknown,
): AnthropicUsageAccumulator {
  if (!partUsage || typeof partUsage !== "object") return usage;
  const record = partUsage as Record<string, unknown>;
  const serverToolUse =
    record.server_tool_use &&
      typeof record.server_tool_use === "object" &&
      !Array.isArray(record.server_tool_use)
      ? (record.server_tool_use as Record<string, unknown>)
      : undefined;
  const webSearchRequests =
    typeof serverToolUse?.web_search_requests === "number" &&
      Number.isFinite(serverToolUse.web_search_requests)
      ? serverToolUse.web_search_requests
      : undefined;
  const reported =
    usage.reported ||
    (typeof record.input_tokens === "number" &&
      Number.isFinite(record.input_tokens)) ||
    (typeof record.output_tokens === "number" &&
      Number.isFinite(record.output_tokens));
  const thinkingDetails = readAnthropicThinkingTokenDetails(record);
  const reasoningOutputTokens =
    typeof record.reasoning_output_tokens === "number"
      ? record.reasoning_output_tokens
      : undefined;
  return {
    reported,
    ...(typeof record.speed === "string"
      ? { speed: record.speed }
      : usage.speed !== undefined
        ? { speed: usage.speed }
        : {}),
    input_tokens:
      typeof record.input_tokens === "number" &&
      Number.isFinite(record.input_tokens) &&
      record.input_tokens >= 0
        ? record.input_tokens
        : usage.input_tokens,
    output_tokens:
      typeof record.output_tokens === "number"
        ? record.output_tokens
        : usage.output_tokens,
    ...(typeof record.cache_read_input_tokens === "number"
      ? { cache_read_input_tokens: record.cache_read_input_tokens }
      : usage.cache_read_input_tokens !== undefined
        ? { cache_read_input_tokens: usage.cache_read_input_tokens }
        : {}),
    ...(typeof record.cache_creation_input_tokens === "number"
      ? { cache_creation_input_tokens: record.cache_creation_input_tokens }
      : usage.cache_creation_input_tokens !== undefined
        ? { cache_creation_input_tokens: usage.cache_creation_input_tokens }
        : {}),
    ...preferDefined("cache_creation", record.cache_creation as AnthropicUsageAccumulator["cache_creation"], usage.cache_creation),
    ...preferDefined(
      "reasoning_output_tokens",
      reasoningOutputTokens,
      usage.reasoning_output_tokens,
    ),
    ...preferDefined(
      "output_tokens_details",
      thinkingDetails,
      usage.output_tokens_details,
    ),
    ...preferDefined(
      "server_tool_use",
      webSearchRequests !== undefined
        ? { web_search_requests: webSearchRequests }
        : undefined,
      usage.server_tool_use,
    ),
  };
}

function parseToolInputObject(
  argumentsJson: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argumentsJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface AnthropicThinkingBlockState {
  text: string;
  signature: string;
  redacted: boolean;
}

interface AnthropicCompletedThinkingBlock {
  text: string;
  signature?: string;
  redacted: boolean;
}

function hasEmittedAnthropicStreamOutput(
  content: string,
  completedToolCalls: { readonly length: number },
  toolBlocks: { readonly size: number },
  thinkingBlocks: { readonly size: number },
  completedThinkingBlocks: { readonly length: number },
): boolean {
  return (
    content.length > 0 ||
    completedToolCalls.length > 0 ||
    toolBlocks.size > 0 ||
    thinkingBlocks.size > 0 ||
    completedThinkingBlocks.length > 0
  );
}

function completeThinkingBlock(
  index: number,
  block: AnthropicThinkingBlockState,
  completedThinkingBlocks: AnthropicCompletedThinkingBlock[],
  onChunk: StreamProgressCallback,
): void {
  completedThinkingBlocks.push({
    text: block.text,
    ...(block.signature.length > 0 ? { signature: block.signature } : {}),
    redacted: block.redacted,
  });
  onChunk({
    content: "",
    done: false,
    thinkingBlockStop: { index },
    // Signed: the reasoning is done, so what may follow quietly is new.
    ...(block.signature.length > 0 ? { bufferedContentProgress: true } : {}),
  });
}

function finalizeOpenThinkingBlocks(
  thinkingBlocks: Map<number, AnthropicThinkingBlockState>,
  completedThinkingBlocks: AnthropicCompletedThinkingBlock[],
  onChunk: StreamProgressCallback,
): void {
  for (const [index, block] of thinkingBlocks) {
    completeThinkingBlock(index, block, completedThinkingBlocks, onChunk);
  }
  thinkingBlocks.clear();
}

function isAnthropicStreamAbort(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  // Caller aborts only. stream-model's watchdog aborts options.signal, so
  // this rethrow still lets that path convert to stream_idle. client-session's
  // per-attempt idle watchdog never aborts options.signal; its
  // "provider stream timed out" / "stream idle for Nms" text is not an abort
  // here. Treating that text as transient for the #2463 ladder would be a
  // classifier change in api-errors.ts, not this check.
  if (signal?.aborted === true) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.name === "AbortError" || code === "ABORT_ERR";
}

function thinkingFromCompletedBlocks(
  completedThinkingBlocks: readonly AnthropicCompletedThinkingBlock[],
): LLMResponse["thinking"] {
  if (completedThinkingBlocks.length === 0) {
    return undefined;
  }
  return completedThinkingBlocks.map((block) => ({
    text: block.text,
    ...(block.signature !== undefined ? { signature: block.signature } : {}),
    redacted: block.redacted,
    kind: "thinking" as const,
  }));
}

function anthropicStreamFallbackCandidate(
  errorRecord: Record<string, unknown>,
  fallbackMessage: string,
): Error & { status?: number } {
  const status =
    typeof errorRecord.status === "number"
      ? errorRecord.status
      : errorRecord.type === "overloaded_error"
        ? 529
        : undefined;
  const message = JSON.stringify(errorRecord) || fallbackMessage;
  const error = new Error(message) as Error & { status?: number };
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

type ProviderFallbackWaitDecision = Extract<
  ProviderFallbackDecision,
  { readonly kind: "wait" }
>;

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  readonly tokenCountCapability: ProviderTokenCountCapability;

  private readonly config: AnthropicProviderConfig;
  private readonly client: ProviderHttpClient;
  /** Beta headers every request carries; fast mode adds its own per request. */
  private readonly betaHeaderValues: readonly string[];
  /** Off once the API has refused a thinking block that was sent back. */
  private replayThinking = true;

  constructor(config: AnthropicProviderConfig) {
    this.config = config;
    const apiKeyEnvLabel = providerApiKeyEnvironmentLabel(this.name);
    if (apiKeyEnvLabel === undefined) {
      throw new Error("anthropic provider registry is missing API-key metadata");
    }
    const apiKey = config.apiKey?.trim();
    const authToken = config.authToken?.trim();
    if (apiKey && authToken) {
      throw new Error(
        "anthropic provider requires exactly one prepared credential: apiKey or authToken",
      );
    }
    const authHeaders = authToken
      ? buildBearerAuthHeaders({ apiKey: authToken })
      : buildBearerAuthHeaders({
          apiKey: assertNonEmptyApiKey(
            this.name,
            apiKey,
            `${apiKeyEnvLabel} or ANTHROPIC_AUTH_TOKEN`,
          ),
          headerName: "x-api-key",
          prefix: "",
        });
    if (authHeaders["x-api-key"] !== undefined) {
      authHeaders["x-api-key"] = authHeaders["x-api-key"].trimStart();
    }
    const betaHeaders = new Set(config.betaHeaders ?? []);
    if (config.contextManagement) {
      betaHeaders.add(CONTEXT_MANAGEMENT_BETA_HEADER);
    }
    this.betaHeaderValues = Object.freeze([...betaHeaders]);
    this.client = new ProviderHttpClient({
      providerName: this.name,
      baseURL: config.baseURL ?? BUILT_IN_PROVIDER_BASE_URLS.anthropic,
      model: config.model,
      defaultHeaders: {
        ...(config.defaultHeaders ?? {}),
        "anthropic-version":
          config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
        ...(betaHeaders.size > 0
          ? { "anthropic-beta": [...betaHeaders].join(",") }
          : {}),
      },
      authHeaders,
      timeoutMs: config.timeoutMs,
      fetchImpl: config.fetchImpl,
      providerFallback: config.providerFallback,
      emitWarning: config.emitWarning,
      onCapabilityDrift: config.onCapabilityDrift,
    });
    this.tokenCountCapability = Object.freeze({
      capabilityVersion: "anthropic-messages-count-tokens-v1",
      adapterRevision: "anthropic-messages-wire-v1",
      configurationRevision: createTokenAccountingConfigurationRevision({
        anthropicVersion: config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
        betaHeaders: [...betaHeaders].sort(),
        contextManagement: config.contextManagement ?? null,
        defaultHeaders: config.defaultHeaders ?? {},
        systemPrompt: config.systemPrompt ?? "",
        tools: config.tools ?? [],
      }),
      countTokens: (request: TokenAccountingRequest, signal: AbortSignal) =>
        this.countRequestTokens(request, signal),
    });
  }

  /**
   * Per-request headers for a shaped Messages body. Fast mode is a beta:
   * the `anthropic-beta` header must list `fast-mode-2026-02-01` alongside
   * the betas the client always sends, so the merged value replaces the
   * default header only on requests that carry `speed: "fast"`.
   */
  private requestHeadersFor(
    body: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, string>> {
    if (body.speed !== "fast") return {};
    return {
      "anthropic-beta": [...this.betaHeaderValues, ANTHROPIC_FAST_MODE_BETA_HEADER].join(","),
    };
  }

  /**
   * A request asked for fast mode; say so when the API served standard speed
   * (rate limit, capacity, or an organization without preview access), since
   * the turn then runs at standard speed and price without any other signal.
   */
  private noteServedSpeed(
    body: Readonly<Record<string, unknown>>,
    servedSpeed: unknown,
  ): void {
    if (body.speed !== "fast" || servedSpeed === "fast") return;
    this.config.emitWarning?.({
      cause: "fast_mode_not_applied",
      message: `${this.name}/${String(body.model)} asked for fast mode but was served at ${
        typeof servedSpeed === "string" ? servedSpeed : "standard"
      } speed`,
    });
  }

  /**
   * True when the API refused `body` for a thinking block in it. Core only
   * sends a block whose surroundings are unchanged, so this is not expected;
   * should it happen, a chat goes on without the thinking of earlier answers
   * instead of failing on every further request.
   */
  private refusedThinking(
    error: unknown,
    body: Readonly<Record<string, unknown>>,
  ): boolean {
    if (
      !(error instanceof ProviderHttpError) ||
      !isAnthropicThinkingRefusal(error.status, `${error.message} ${JSON.stringify(error.body ?? "")}`) ||
      !sendsAnthropicThinking(body)
    ) {
      return false;
    }
    this.replayThinking = false;
    this.config.emitWarning?.({
      cause: "thinking_replay_refused",
      message: `${this.name}/${String(body.model)} refused the thinking of an earlier answer; the chat goes on without it`,
    });
    return true;
  }

  private async countRequestTokens(
    request: TokenAccountingRequest,
    signal: AbortSignal,
  ): Promise<ProviderNativeTokenCountResult> {
    const model =
      request.options.model?.trim() || request.model || this.config.model;
    const tools = request.options.tools
      ? [...request.options.tools]
      : this.config.tools ?? [];
    const inferenceBody = buildAnthropicMessagesRequest({
      model,
      messages: request.messages,
      tools,
      options: request.options,
      maxTokens: resolveMaxTokens(request.options, this.config.maxTokens),
      contextManagement: this.config.contextManagement,
      replayThinking: this.replayThinking,
    });
    const {
      max_tokens: _maxTokens,
      stream: _stream,
      // Fast mode is an inference-time setting; the counter does not take it.
      speed: _speed,
      ...countBody
    } = inferenceBody;
    const session = this.client.createTurnSession({ wireApi: "custom" });
    const response = await session.requestJson<Record<string, unknown>>({
      path: "/messages/count_tokens",
      method: "POST",
      body: countBody,
      signal,
      retryBudget: { maxRetries: 0 },
      singleWireAttempt: true,
    }).catch((error: unknown) => {
      if (this.refusedThinking(error, countBody)) return undefined;
      throw error;
    });
    if (response === undefined) return this.countRequestTokens(request, signal);
    const inputTokens = response.data.input_tokens;
    if (
      typeof inputTokens !== "number" ||
      !Number.isSafeInteger(inputTokens) ||
      inputTokens < 0
    ) {
      throw new Error("Anthropic token counter returned invalid input_tokens");
    }
    return {
      inputTokens,
      complete: true,
      // The endpoint covers the complete input surface, but the provider
      // documents that billed usage can differ by a small amount.
      confidence: "high",
      countedComponents: [
        "system",
        "messages",
        "tools",
        "tool_choice",
        "structured_output",
        "images",
        "documents",
        "provider_framing",
      ],
    };
  }

  private evaluateConfiguredFallback(
    error: unknown,
    consecutiveFailures: number,
    model: string = this.config.model,
  ): ProviderFallbackDecision | null {
    if (isProviderFundsFailure(this.name, error)) return null;
    if (!this.config.providerFallback) return null;
    const decision = evaluateProviderFallback({
      ...this.config.providerFallback,
      model,
      error,
      consecutiveFailures,
    });
    if (decision.kind === "trigger") {
      throw decision.error;
    }
    return decision;
  }

  private providerFallbackForModel(
    model: string,
    singleWireAttempt = false,
  ): AnthropicProviderConfig["providerFallback"] {
    return this.config.providerFallback
      ? {
          ...this.config.providerFallback,
          model,
          ...(singleWireAttempt ? { maxFailures: 1 } : {}),
        }
      : undefined;
  }

  private async waitForConfiguredFallbackRetry(
    decision: ProviderFallbackWaitDecision,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (
      decision.consecutiveFailures >
      normalizeFallbackRetryBudget(this.config.maxRetries)
    ) {
      return false;
    }
    await sleepMs(getRetryDelay(decision.consecutiveFailures), signal);
    return true;
  }

  validateRequest(messages: readonly LLMMessage[], options: LLMChatOptions): void {
    const model = options.model?.trim() || this.config.model;
    const tools = options.tools ?? this.config.tools ?? [];
    assertProviderStructuredOutputCompatibility({
      providerName: this.name, model, structuredOutput: options.structuredOutput,
      toolsRequested: tools.length > 0, api: "messages",
    });
    createProviderToolNameWireLookup(tools.map((tool) => tool.function.name));
    if (options.structuredOutput?.enabled !== false && options.structuredOutput?.schema) {
      // Reuse the wire builder's reserved-tool/schema checks. Ordinary text
      // turns do not need a second history projection at admission.
      buildAnthropicMessagesRequest({ model, messages, tools, options,
        maxTokens: resolveMaxTokens(options, this.config.maxTokens),
        contextManagement: this.config.contextManagement });
    }
  }

  async chat(
    messages: LLMMessage[],
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    return this.againWithoutThinking(options, () => this.chatOnce(messages, options));
  }

  async chatStream(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    return this.againWithoutThinking(options, () => this.chatStreamOnce(messages, onChunk, options));
  }

  /** A refused thinking block costs one more call, unless the caller has to admit it first. */
  private async againWithoutThinking(
    options: LLMChatOptions | undefined,
    call: () => Promise<LLMResponse>,
  ): Promise<LLMResponse> {
    try {
      return await call();
    } catch (error) {
      if (
        !(error instanceof AnthropicThinkingRefusedError) ||
        options?.singleWireAttempt === true
      ) {
        throw error;
      }
      return call();
    }
  }

  private async chatOnce(
    messages: LLMMessage[],
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const session = this.client.createTurnSession({
      wireApi: "messages",
    });
    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    const requestTools = options?.tools
      ? [...options.tools]
      : this.config.tools ?? [];
    const model = options?.model?.trim() || this.config.model;

    try {
      assertProviderStructuredOutputCompatibility({
        providerName: this.name,
        model,
        structuredOutput: options?.structuredOutput,
        toolsRequested: requestTools.length > 0,
        api: "messages",
      });
      const requestOptions = {
        model,
        messages,
        tools: requestTools,
        options,
        maxTokens: resolveMaxTokens(options, this.config.maxTokens),
        replayThinking: this.replayThinking,
      };
      const request = buildAnthropicMessagesRequest({
        ...requestOptions,
        contextManagement: this.config.contextManagement,
      });
      const response = await session.requestJson<Record<string, unknown>>({
        api: "messages",
        method: "POST",
        headers: this.requestHeadersFor(request),
        body: request,
        timeoutMs,
        signal: options?.signal,
        providerFallback: this.providerFallbackForModel(
          model,
          options?.singleWireAttempt,
        ),
        singleWireAttempt: options?.singleWireAttempt,
      }).catch(error => {
        if (this.refusedThinking(error, request)) {
          throw new AnthropicThinkingRefusedError(this.name);
        }
        if (isInitialProviderHttpRejection(error)) {
          markLLMInitialHttpRejection(error, this.name, error.status, options?.singleWireAttempt);
        }
        throw error;
      });
      const responseUsage = response.data.usage;
      this.noteServedSpeed(
        request,
        responseUsage && typeof responseUsage === "object"
          ? (responseUsage as Record<string, unknown>).speed
          : undefined,
      );
      return parseAnthropicMessagesResponse(model, response.data, requestOptions);
    } catch (error) {
      if (isFallbackTriggeredError(error) || error instanceof AnthropicThinkingRefusedError) {
        throw error;
      }
      const mappedError = error instanceof ProviderHttpError && error.status === 401
        ? new LLMAuthenticationError(this.name, error.status)
        : mapLLMError(this.name, error, timeoutMs ?? 0);
      if (isLLMPreGenerationRejection(error, this.name)) {
        markLLMPreGenerationRejection(mappedError, this.name);
      }
      throw mappedError;
    }
  }

  private async chatStreamOnce(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const requestModel = options?.model?.trim() || this.config.model;
    const requestOptions = {
      model: requestModel,
      messages,
      tools: options?.tools ? [...options.tools] : this.config.tools ?? [],
      options,
      maxTokens: resolveMaxTokens(options, this.config.maxTokens),
      contextManagement: this.config.contextManagement,
      replayThinking: this.replayThinking,
    };
    assertProviderStructuredOutputCompatibility({
      providerName: this.name,
      model: requestModel,
      structuredOutput: options?.structuredOutput,
      toolsRequested: requestOptions.tools.length > 0,
      api: "messages",
    });
    const request = {
      ...buildAnthropicMessagesRequest(requestOptions),
      stream: true,
    };
    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    const session = this.client.createTurnSession({
      wireApi: "messages",
    });

    let consecutiveFallbackFailures = 0;
    streamAttempts: while (true) {
      let content = "";
      let model = requestModel;
      let stopReason = "end_turn";
      let sawMessageStop = false;
      let sawFinalMessageDelta = false;
      let usage: AnthropicUsageAccumulator = {
        input_tokens: 0,
        output_tokens: 0,
        reported: false,
      };
      const toolBlocks = new Map<
        number,
        { id: string; name: string; arguments: string }
      >();
      const completedToolCalls: Array<{
        id: string;
        name: string;
        arguments: string;
      }> = [];
      const thinkingBlocks = new Map<
        number,
        { text: string; signature: string; redacted: boolean }
      >();
      const completedThinkingBlocks: Array<{
        text: string;
        signature?: string;
        redacted: boolean;
      }> = [];
      // The answer's blocks in the order they came, the order they go back in.
      const answered: Array<Record<string, unknown>> = [];
      let openText: { type: "text"; text: string } | undefined;
      let cutToolCall: { readonly id: string; readonly name: string } | undefined;
      const streamHasEmittedOutput = () =>
        hasEmittedAnthropicStreamOutput(
          content,
          completedToolCalls,
          toolBlocks,
          thinkingBlocks,
          completedThinkingBlocks,
        );
    try {
      const response = await session.requestStream({
        api: "messages",
        method: "POST",
        headers: {
          accept: "text/event-stream",
          ...this.requestHeadersFor(request),
        },
        body: request,
        timeoutMs,
        signal: options?.signal,
        providerFallback: this.providerFallbackForModel(
          requestModel,
          options?.singleWireAttempt,
        ),
        singleWireAttempt: options?.singleWireAttempt,
        // Provider SSE streams are not resumable; preserve single-attempt
        // stream semantics while using the shared session transport contract.
        retryBudget: { maxRetries: 0 },
      }).catch(error => {
        if (this.refusedThinking(error, request)) {
          throw new AnthropicThinkingRefusedError(this.name);
        }
        if (isInitialProviderHttpRejection(error)) {
          markLLMInitialHttpRejection(error, this.name, error.status, options?.singleWireAttempt);
        }
        throw error;
      });

      for await (const event of this.readSseEvents(response)) {
        const eventType = event.event ?? String(event.data.type ?? "");

        if (eventType === "message_start") {
          const message =
            event.data.message && typeof event.data.message === "object"
              ? (event.data.message as Record<string, unknown>)
              : {};
          if (typeof message.model === "string" && message.model.length > 0) {
            model = message.model;
          }
          usage = mergeAnthropicUsage(usage, message.usage);
          continue;
        }

        if (eventType === "content_block_start") {
          openText = undefined;
          const index =
            typeof event.data.index === "number" ? event.data.index : -1;
          const block =
            event.data.content_block &&
            typeof event.data.content_block === "object"
              ? (event.data.content_block as Record<string, unknown>)
              : {};
          if (block.type === "tool_use" && index >= 0) {
            const id = String(block.id ?? "");
            // Streaming-path decode (mirrors `parseAnthropicMessagesResponse`).
            // Without this, every downstream emit carries the wire-form
            // `mcp__server__tool` and the dispatcher misses (registry
            // keys on the dotted internal form). Decoding once at the
            // accumulator boundary covers both `toolInputBlockStart`
            // mid-stream emit and the `completedToolCall` emit at
            // content_block_stop.
            const name = decodeMcpToolNameFromWire(
              String(block.name ?? ""),
              requestOptions.tools.map((tool) => tool.function.name),
            );
            toolBlocks.set(index, {
              id,
              name,
              arguments: "",
            });
            if (name === ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME) {
              continue;
            }
            // Forward a streaming-tool-use start signal alongside the
            // normal accumulator. Downstream consumers translate this
            // into a `tool_input_block_start` session event for the
            // TUI bridge (see runtime/src/phases/stream-model.ts and
            // the TUI message adapter). Mirrors upstream
            // content_block_start handling.
            onChunk({
              content: "",
              done: false,
              toolInputBlockStart: {
                callId: id,
                index,
                contentBlock: {
                  type: "tool_use",
                  id,
                  name,
                  input: {},
                },
              },
            });
          } else if (
            (block.type === "thinking" || block.type === "redacted_thinking") &&
            index >= 0
          ) {
            // Extended-thinking block opening. The block's content arrives
            // via `content_block_delta` with delta.type === 'thinking_delta'
            // (or no deltas at all for redacted_thinking blocks). Initialise
            // the accumulator and forward a start signal so the TUI bridge
            // can mount its streamingThinking row before the first delta.
            const redacted = block.type === "redacted_thinking";
            const initialText =
              redacted && typeof block.data === "string" ? block.data : "";
            thinkingBlocks.set(index, {
              text: initialText,
              signature: "",
              redacted,
            });
            onChunk({
              content: "",
              done: false,
              thinkingBlockStart: { index, redacted },
            });
          }
          continue;
        }

        if (eventType === "content_block_delta") {
          const index =
            typeof event.data.index === "number" ? event.data.index : -1;
          const delta =
            event.data.delta && typeof event.data.delta === "object"
              ? (event.data.delta as Record<string, unknown>)
              : {};
          if (delta.type === "text_delta") {
            const text =
              typeof delta.text === "string" ? delta.text : "";
            if (text.length > 0) {
              content += text;
              if (openText === undefined) {
                openText = { type: "text", text: "" };
                answered.push(openText);
              }
              openText.text += text;
              onChunk({ content: text, done: false });
            }
            continue;
          }
          if (delta.type === "input_json_delta" && index >= 0) {
            const block = toolBlocks.get(index);
            if (block && typeof delta.partial_json === "string") {
              block.arguments += delta.partial_json;
              if (block.name === ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME) {
                continue;
              }
              // Forward the partial JSON delta so the TUI bridge can
              // render the synthetic streaming-tool-use cell as the
              // arguments arrive. Mirrors the upstream input_json_delta
              // handler.
              onChunk({
                content: "",
                done: false,
                toolInputDelta: {
                  callId: block.id,
                  index,
                  partialJson: delta.partial_json,
                },
              });
            }
            continue;
          }
          if (delta.type === "thinking_delta" && index >= 0) {
            const block = thinkingBlocks.get(index);
            const text = typeof delta.thinking === "string" ? delta.thinking : "";
            if (block && text.length > 0 && !block.redacted) {
              // Claude 5.6 sends a summary when the reasoning it sums up is
              // done, minutes later at times: its first words are progress.
              const first = block.text.length === 0;
              block.text += text;
              onChunk({
                content: "",
                done: false,
                thinkingDelta: { delta: text, index },
                ...(first ? { bufferedContentProgress: true } : {}),
              });
            }
            continue;
          }
          if (delta.type === "signature_delta" && index >= 0) {
            // Cryptographic signature for the thinking block — required for
            // round-tripping the block back to the provider on the next
            // request, but not assistant content. Capture on the block; do
            // NOT forward through onChunk (the TUI must not display it, and
            // it must not inflate the streaming token counter; signatures
            // are excluded from onUpdateLength).
            const block = thinkingBlocks.get(index);
            const sig = typeof delta.signature === "string" ? delta.signature : "";
            if (block && sig.length > 0) {
              block.signature += sig;
            }
            continue;
          }
          continue;
        }

        if (eventType === "content_block_stop") {
          const index =
            typeof event.data.index === "number" ? event.data.index : -1;
          const block = toolBlocks.get(index);
          if (block) {
            const completedToolCall = {
              ...block,
              arguments: block.arguments.length > 0 ? block.arguments : "{}",
            };
            const parsedInput = parseToolInputObject(
              completedToolCall.arguments,
            );
            if (!parsedInput) {
              // The output limit can end an answer inside a call. Only the
              // stop reason, which comes after the block, tells (below).
              cutToolCall ??= { id: completedToolCall.id, name: completedToolCall.name };
              toolBlocks.delete(index);
              continue;
            }
            completedToolCalls.push(completedToolCall);
            answered.push({
              type: "tool_use",
              id: completedToolCall.id,
              name: completedToolCall.name,
              input: parsedInput,
            });
            if (
              completedToolCall.name !== ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME
            ) {
              onChunk({
                content: "",
                done: false,
                toolCalls: [completedToolCall],
              });
            }
            toolBlocks.delete(index);
            continue;
          }
          const thinkingBlock = thinkingBlocks.get(index);
          if (thinkingBlock) {
            completeThinkingBlock(
              index,
              thinkingBlock,
              completedThinkingBlocks,
              onChunk,
            );
            answered.push(thinkingBlock.redacted
              ? { type: "redacted_thinking", data: thinkingBlock.text }
              : {
                  type: "thinking",
                  thinking: thinkingBlock.text,
                  ...(thinkingBlock.signature.length > 0
                    ? { signature: thinkingBlock.signature }
                    : {}),
                });
            thinkingBlocks.delete(index);
          }
          continue;
        }

        if (eventType === "message_delta") {
          const delta =
            event.data.delta && typeof event.data.delta === "object"
              ? (event.data.delta as Record<string, unknown>)
              : {};
          usage = mergeAnthropicUsage(usage, event.data.usage);
          if (typeof delta.stop_reason === "string") {
            stopReason = delta.stop_reason;
            sawFinalMessageDelta = true;
          }
          continue;
        }

        if (eventType === "message_stop") {
          sawMessageStop = true;
          break;
        }

        if (eventType === "error") {
          const errorRecord =
            event.data.error && typeof event.data.error === "object"
              ? (event.data.error as Record<string, unknown>)
              : event.data;
          const message =
            typeof errorRecord.message === "string"
              ? errorRecord.message
              : "Provider stream failed";
          if (!streamHasEmittedOutput()) {
            const fallbackDecision = this.evaluateConfiguredFallback(
              anthropicStreamFallbackCandidate(errorRecord, message),
              consecutiveFallbackFailures,
              requestModel,
            );
            if (
              options?.singleWireAttempt !== true &&
              fallbackDecision?.kind === "wait" &&
              await this.waitForConfiguredFallbackRetry(
                fallbackDecision,
                options?.signal,
              )
            ) {
              consecutiveFallbackFailures = fallbackDecision.consecutiveFailures;
              continue streamAttempts;
            }
          }
          consecutiveFallbackFailures = 0;
          throw new LLMProviderError(this.name, message);
        }
      }

      if (cutToolCall !== undefined && stopReason !== "max_tokens" && stopReason !== "model_context_window_exceeded") {
        // Malformed tool_use JSON is a protocol error, not a transport
        // fault. It must rethrow even after thinking was forwarded so
        // the turn does not persist a partial that hides the bad block.
        throw new LLMInvalidResponseError(
          this.name,
          `Provider stream emitted invalid tool_use JSON for ${cutToolCall.name || cutToolCall.id}`,
        );
      }
      if (!sawMessageStop) {
        throw new LLMProviderError(
          this.name,
          "Stream closed without a message_stop event",
        );
      }

      const parsed = withStreamingMetrics(
        parseAnthropicMessagesResponse(
          requestModel,
          {
            model,
            content: answered,
            stop_reason: stopReason,
            usage,
          },
          requestOptions,
        ),
      );
      this.noteServedSpeed(request, usage.speed);
      const finalResponse: LLMResponse = {
        ...parsed,
        ...(cutToolCall !== undefined ? { incompleteToolCalls: [cutToolCall] } : {}),
        usage: withAnthropicProcessedTokenTotal({
          ...parsed.usage,
          availability: usage.reported ? "reported" : "unknown",
          provenance: usage.reported ? "provider" : "synthetic",
        }),
      };
      onChunk({
        content: "",
        done: true,
        ...(finalResponse.toolCalls.length > 0
          ? { toolCalls: finalResponse.toolCalls }
          : {}),
      });
      return finalResponse;
    } catch (error) {
      if (isFallbackTriggeredError(error) || error instanceof AnthropicThinkingRefusedError) {
        throw error;
      }
      // Only retry the stream from scratch when nothing has been emitted to the
      // consumer yet. Once partial text, tool calls, or thinking events have
      // been forwarded via onChunk, re-running the attempt would replay (and
      // thus duplicate) the already-rendered output, leave thinking
      // start/stop unbalanced, and inflate mid-stream token estimates, so we
      // surface a partial response instead (mirrors the in-stream `error`
      // branch and the grok adapter). Thinking is model-visible: a
      // transparent retry after a thinking start/delta is the same class of
      // bug as retrying after text (#2107).
      if (!streamHasEmittedOutput()) {
        const fallbackDecision = this.evaluateConfiguredFallback(
          error,
          consecutiveFallbackFailures,
          requestModel,
        );
        if (
          options?.singleWireAttempt !== true &&
          fallbackDecision?.kind === "wait" &&
          await this.waitForConfiguredFallbackRetry(
            fallbackDecision,
            options?.signal,
          )
        ) {
          consecutiveFallbackFailures = fallbackDecision.consecutiveFailures;
          continue streamAttempts;
        }
      }
      consecutiveFallbackFailures = 0;
      // Close any thinking block the consumer already opened so failure
      // paths stay start/stop balanced even when we rethrow.
      finalizeOpenThinkingBlocks(
        thinkingBlocks,
        completedThinkingBlocks,
        onChunk,
      );
      const mappedError = error instanceof ProviderHttpError && error.status === 401
        ? new LLMAuthenticationError(this.name, error.status)
        : mapLLMError(this.name, error, timeoutMs ?? 0);
      if (isLLMPreGenerationRejection(error, this.name)) {
        markLLMPreGenerationRejection(mappedError, this.name);
      }
      if (error instanceof ProviderHttpError && error.status === 401) throw mappedError;
      const streamedToolCount = toolBlocks.size + completedToolCalls.length;
      const thinking = thinkingFromCompletedBlocks(completedThinkingBlocks);
      // What the #2463 reconnect ladder can re-sample: a transient transport
      // fault that has not streamed a tool call (`isResampleableStreamInterruption`).
      // Nothing executed, and stream-model closes thinking displays before the
      // next attempt, so thinking already forwarded to the consumer does not
      // by itself make the fault unreproducible. #2107 is the in-adapter
      // fallback above: `streamHasEmittedOutput()` refuses that restart once
      // thinking was delivered, because a second `onChunk` pass would duplicate
      // it. Once the final message_delta arrives, preserve its usage in a
      // partial even for transient faults to avoid re-sampling billed output.
      // Otherwise, a partial is only for a fault the ladder cannot re-sample
      // when user-visible text or thinking was already delivered. Rethrowing a
      // non-transient fault would drop that content, and a streamed tool call
      // may already have been dispatched. A caller abort (options.signal or
      // AbortError) rethrows so stream-model can turn its own watchdog abort
      // into `stream_idle`. client-session's per-attempt idle timeout does not
      // abort options.signal, so delivered text still becomes a partial.
      // Protocol errors (invalid tool_use JSON) rethrow even after text or
      // thinking.
      const deliveredVisibleContent =
        content.length > 0 || thinking !== undefined;
      const shouldSurfacePartial =
        deliveredVisibleContent &&
        !isAnthropicStreamAbort(error, options?.signal) &&
        !(error instanceof LLMInvalidResponseError) &&
        (sawFinalMessageDelta ||
          !isResampleableStreamInterruption(mappedError, streamedToolCount));
      if (shouldSurfacePartial) {
        const partialToolCalls: LLMToolCall[] = completedToolCalls.flatMap(
          (toolCall) => {
            if (!parseToolInputObject(toolCall.arguments)) return [];
            return [{
              id: toolCall.id,
              name: toolCall.name,
              arguments: toolCall.arguments,
            }];
          },
        );
        onChunk({
          content: "",
          done: true,
          ...(partialToolCalls.length > 0
            ? { toolCalls: partialToolCalls }
            : {}),
        });
        return {
          content,
          toolCalls: partialToolCalls,
          usage: withAnthropicProcessedTokenTotal(
            markAnthropicReasoningIncludedInCompletion(coerceUsage({
              promptTokens: usage.input_tokens,
              completionTokens: usage.output_tokens,
              cachedInputTokens: usage.cache_read_input_tokens,
              cacheCreationInputTokens: usage.cache_creation_input_tokens,
              cacheCreation1hInputTokens: usage.cache_creation?.ephemeral_1h_input_tokens,
              reasoningOutputTokens: readAnthropicReasoningOutputTokens({
                ...usage,
              }),
              webSearchRequests: usage.server_tool_use?.web_search_requests,
              availability: "unknown",
              provenance: "synthetic",
            })),
          ),
          model,
          ...(thinking !== undefined ? { thinking } : {}),
          finishReason: "error",
          error: mappedError,
          partial: true,
        };
      }
      throw mappedError;
    }
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const session = this.client.createTurnSession();
      await session.requestJson<Record<string, unknown>>({
        path: "/models",
        method: "GET",
      });
      return true;
    } catch {
      return false;
    }
  }

  async getExecutionProfile() {
    const maxOutputTokens = resolveMaxTokens(undefined, this.config.maxTokens);
    return {
      provider: this.name,
      model: this.config.model,
      usageReporting: "authoritative" as const,
      supportsMaxOutputTokens: true,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    };
  }

  private async *readSseEvents(
    response: ProviderHttpStreamResponse,
  ): AsyncGenerator<AnthropicSseEvent> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response) {
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = parseSSEFrames(buffer, this.name);
      buffer = parsed.remaining;

      for (const frame of parsed.frames) {
        if (!frame.data) continue;
        try {
          const data = JSON.parse(frame.data) as Record<string, unknown>;
          yield { event: frame.event, data };
        } catch {
          continue;
        }
      }
    }

    buffer += decoder.decode();
    const parsed = parseSSEFrames(buffer, this.name);
    for (const frame of parsed.frames) {
      if (!frame.data) continue;
      try {
        const data = JSON.parse(frame.data) as Record<string, unknown>;
        yield { event: frame.event, data };
      } catch {
        continue;
      }
    }
  }
}
