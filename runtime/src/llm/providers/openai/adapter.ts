import { ToolArgumentProgress } from "./tool-argument-progress.js";
import { oneShotFastModeActive } from "../../../one-shot-fast-mode.js";
import { deepSeekReasoningOnlyReplayProvenance } from "../../deepseek-reasoning-only-replay.js";
import { openAiModelRequiresResponses, openAiModelRequiresBufferedResponse } from "../../registry/openai-current-models.js";
/**
 * OpenAI provider adapter.
 *
 * Uses the new T13 wire shims rather than the compatibility `openai` SDK path.
 *
 * @module
 */

import { createHash, randomUUID } from "node:crypto";
import { normalizePromptCacheKey } from "../../prompt-cache-key.js";
import type {
  LLMChatOptions,
  LLMMessage,
  LLMProvider,
  LLMProviderStartupPrewarmParams,
  LLMResponse,
  LLMStoredResponse,
  LLMStoredResponseDeleteResult,
  LLMTool,
  LLMToolCall,
  StreamProgressCallback,
} from "../../types.js";
import { validateToolCallDetailed } from "../../types.js";
import {
  LLMCapabilityError,
  LLMAuthenticationError,
  LLMContextWindowExceededError,
  LLMInvalidResponseError,
  LLMProviderError,
  LLMFundsError,
  LLMStreamTruncatedError,
  LLMStreamRetryDeniedError,
  LLMManagedAdmissionError,
  LLMManagedUsagePendingError,
  LLMRateLimitError,
  LLMServerError,
  mapLLMError,
  markLLMInitialHttpRejection,
  isLLMPreGenerationRejection,
  markLLMPreGenerationRejection,
} from "../../errors.js";
import { isProviderFundsFailure } from "../../funds.js";
import { transportFailureOf } from "../../transport-failure.js";
import { isQwen4MaxModel, QWEN4_MAX_MODEL, resolveQwenCurrentModel, type QwenCurrentModel } from "../../registry/qwen-current-models.js";
import { isQwen4MaxPreviewModel, QWEN4_MAX_PREVIEW_MODEL, resolveQwenTokenPlanHostedModel } from "../../registry/qwen-token-plan-models.js";
import { ProviderHttpClient } from "../../client.js";
import {
  ProviderHttpError,
  isInitialProviderHttpRejection,
  type ProviderHttpStreamChunk,
  type ProviderHttpStreamResponse,
} from "../../client-session.js";
import { isFallbackTriggeredError } from "../../../recovery/api-errors.js";
import {
  buildOpenAICompatibilityErrorMessage,
  classifyOpenAIHttpFailure,
  classifyOpenAINetworkFailure,
} from "../../../errors/openai-compatible.js";
import {
  buildChatCompletionsRequest,
  collectChatCompletionsRequestMetadata,
  parseChatCompletionsResponse,
  type ChatCompletionsMaxTokenField,
  type ChatCompletionsRequestMetadata,
} from "../../wire/chat-completions.js";
import {
  chatCompletionsCapabilityHintsForProvider,
  type ChatCompletionsCapabilityHints,
} from "../../wire/capability-gating.js";
import { sharedPrefixTailEnabled } from "../../wire/shared-prefix-tail.js";
import { createProviderToolNameWireLookup, decodeMcpToolNameFromWire } from "../../wire/mcp-tool-naming.js";
import { parseProviderJson } from "../../wire/parse-json.js";
import {
  customToolCallItemIdKey,
  functionCallFromCustomToolCall,
  functionCallsFromCustomToolCalls,
  itemIdRecord,
  openAiModelTakesCustomTools,
} from "../../wire/responses-openai-freeform.js";
import {
  coerceUsage,
  assistantTextFromContentBlocks,
  thinkingTextFromContentBlocks,
  normalizeFinishReason,
  serializeProviderToolArguments,
} from "../../wire/shared.js";
import { ThinkTagStreamFilter } from "../../wire/think-tags.js";
import { DeepSeekWebStream } from "../../wire/deepseek-web-tools.js";
import { isDeepSeekInterruption } from "../deepseek/finish-reason.js";
import { supportsDeepSeekAppTools } from "../deepseek/app-tools.js";
import { ReasoningDetailsAccumulator } from "../../wire/reasoning-details.js";
import {
  advertisedResponsesToolNames,
  buildOpenAIResponsesRequest,
  extractOpenAIReasoningReplay,
  parseOpenAIResponsesResponse,
  parseOpenAIResponsesUsage,
  type OpenAIResponsesRequestOptions,
} from "../../wire/responses-openai.js";
import { isRegisteredMetaChatModel, metaModelUsesResponsesApi } from "../../registry/meta-models.js";
import { transportSilenceFetch } from "../../transport-silence.js";
import { resolveReasoningEffort } from "../../reasoning-effort.js";
import { ResponsesFunctionCallItemIds } from "../../wire/responses-function-call-ids.js";
import { assertKimiRequestPayloadSize } from "../../wire/kimi-contract.js";
import {
  assertProviderStructuredOutputCompatibility,
} from "../../provider-capabilities.js";
import type { OpenAIProviderConfig } from "./types.js";
import type { ResponsesWebSocketSession, ResponsesWebSocketTurn } from "./responses-websocket.js";
import { currentSessionWriteBehind } from "../../../session/write-behind.js";
import { resolveStreamIdleTimeoutMs } from "../../stream-watchdog.js";
import { OpenAIAuthSession, openAiAuthRetryAttemptOf } from "./auth.js";
import { parseSSEFrames, type SSEFrame } from "../../_deps/sse.js";
import {
  evaluateProviderFallback,
  normalizeFallbackRetryBudget,
  type ProviderFallbackDecision,
} from "../../api/fallback-ladder.js";
import { getRetryDelay, sleepMs } from "../../api/retry.js";
import {
  isOpenAiReasoningFamilyModel,
  openAiChatCompletionsRejectsEffort,
  openAiChatCompletionsRejectsFunctionTools,
  openAiModelDefaultsToNoReasoning,
} from "../../registry/openai-reasoning-models.js";
import { resolveModelCatalogMetadata } from "../../registry/model-catalog.js";
import {
  providerApiKeyEnvironmentLabel,
  resolveBuiltInProviderInfo,
} from "../../registry/provider-info.js";
import { getSelectedProviderEnvironment } from "../../../utils/model/providers.js";
import { isEnvDefinedFalsy } from "../../../utils/envBoolean.js";
import {
  openRouterRoutingErrorMessage,
  readOpenRouterRoutingRefusal,
} from "../openrouter/data-policy.js";
const OPENAI_RESPONSES_INVALID_FUNCTION_CALL_MESSAGE =
  "OpenAI Responses stream emitted invalid function_call";
const OPENAI_STREAM_FAILED_MESSAGE = "OpenAI stream failed";
/** Connect timeout of a WebSocket tried by default against a local endpoint. */
const PROBE_WEBSOCKET_CONNECT_TIMEOUT_MS = 3_000;

/** api.openai.com and its regional hosts, and the ChatGPT backend's host. */
function isOpenAiHost(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return host === "api.openai.com" || host.endsWith(".api.openai.com") || host === "chatgpt.com";
  } catch {
    return false;
  }
}
const OPENAI_STREAM_RATE_LIMIT_CODES: ReadonlySet<string> = new Set([
  "rate_limit_exceeded",
  "rate_limit",
  "rate_limited",
  "too_many_requests",
]);
const OPENAI_CHAT_COMPLETIONS_INVALID_TOOL_CALL_MESSAGE =
  "OpenAI chat-completions stream emitted invalid tool_call";
const CHAT_COMPLETIONS_CONTEXT_SAFETY_BUFFER_TOKENS = 1024;
const CHAT_COMPLETIONS_MIN_OUTPUT_TOKENS = 256;
/**
 * `fitRequestWithinContextWindow` keeps a request admissible by shrinking its
 * output reservation to whatever the estimated prompt leaves. That is silent
 * by design for a one-off large prompt, but on a long tool loop it is the
 * only visible sign that the history is walking into the context window:
 * one observed run (#2520) decayed from 131,072 to 1,256 reserved output
 * tokens over 80 minutes and ~110 dispatches, with no compaction event,
 * before the adapter refused the next request. Below this fraction of the
 * requested maximum the squeeze is reported as a warning so the run degrades
 * loudly. The fit itself is unchanged.
 */
const OUTPUT_RESERVATION_SQUEEZE_WARNING_FRACTION = 0.5;

interface OpenAISseEvent {
  readonly event?: string;
  readonly data: Record<string, unknown>;
}

function decodeOpenAISseEvent(
  frame: SSEFrame,
  providerName: string,
): OpenAISseEvent | undefined {
  if (!frame.data) return undefined;
  return {
    event: frame.event,
    data: parseProviderJson(
      providerName,
      frame.data,
      `${strictSseProviderLabel(providerName)} SSE event`,
    ) as Record<string, unknown>,
  };
}

function decodeOpenAISseEventBatch(
  frames: readonly SSEFrame[],
  providerName: string,
): { readonly events: readonly OpenAISseEvent[]; readonly done: boolean } {
  const events: OpenAISseEvent[] = [];
  for (const frame of frames) {
    if (frame.data === "[DONE]") return { events, done: true };
    const event = decodeOpenAISseEvent(frame, providerName);
    if (event !== undefined) events.push(event);
  }
  return { events, done: false };
}

type CompatibleSseRemainder =
  | { readonly kind: "comment" }
  | { readonly kind: "done" }
  | { readonly kind: "event"; readonly event: OpenAISseEvent }
  | { readonly kind: "unparsed" };

function remainderIsCommentOnly(remainder: string): boolean {
  const lines = remainder.replaceAll("\r", "").split("\n");
  const nonempty = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return nonempty.length > 0 && nonempty.every((line) => line.startsWith(":"));
}

function flushCompatibleSseRemainder(
  remainder: string,
  providerName: string,
): CompatibleSseRemainder {
  if (remainderIsCommentOnly(remainder)) return { kind: "comment" };
  const flushed = parseSSEFrames(`${remainder}\n\n`, providerName);
  for (const frame of flushed.frames) {
    if (!frame.data) continue;
    if (frame.data === "[DONE]") return { kind: "done" };
    try {
      const data = JSON.parse(frame.data) as unknown;
      if (typeof data === "object" && data !== null && !Array.isArray(data)) {
        return {
          kind: "event",
          event: { event: frame.event, data: data as Record<string, unknown> },
        };
      }
    } catch {
      return { kind: "unparsed" };
    }
  }
  return { kind: "unparsed" };
}

function resolveTimeoutMs(
  providerTimeoutMs: number | undefined,
  callTimeoutMs: number | undefined,
): number | undefined {
  if (typeof callTimeoutMs === "number") return callTimeoutMs;
  return providerTimeoutMs;
}

function normalizeTimeoutMs(
  value: number | undefined,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value <= 0) return undefined;
  return Math.max(1, Math.floor(value));
}

function normalizePositiveInteger(
  value: number | undefined,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : undefined;
}

function isLocalBaseURL(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1"
    );
  } catch {
    return false;
  }
}

function providerHttpBodyToString(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined) return "";
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

function readNestedProviderMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 5 || value === null || value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.message === "string") return record.message;
  if (typeof record.error === "string") return record.error;
  const nestedError = readNestedProviderMessage(record.error, depth + 1);
  if (nestedError !== undefined) return nestedError;
  if (Array.isArray(record.previous_errors)) {
    for (const item of record.previous_errors) {
      const itemMessage = readNestedProviderMessage(item, depth + 1);
      if (itemMessage !== undefined) return itemMessage;
    }
  }
  if (Array.isArray(record.previousErrors)) {
    for (const item of record.previousErrors) {
      const itemMessage = readNestedProviderMessage(item, depth + 1);
      if (itemMessage !== undefined) return itemMessage;
    }
  }
  return undefined;
}

function isOpenRouterBudgetLimitFailure(args: {
  readonly providerName: string;
  readonly status: number;
  readonly body: unknown;
  readonly message: string;
}): boolean {
  if (args.providerName !== "openrouter") return false;
  if (args.status !== 402 && args.status !== 403 && args.status !== 429) {
    return false;
  }
  const nested = readNestedProviderMessage(args.body);
  const text = `${args.message}\n${nested ?? ""}\n${providerHttpBodyToString(args.body)}`;
  const lower = text.toLowerCase();
  // A request can exceed its output reservation even when the account still
  // has funds. Keep that redacted guidance separate from exhausted billing.
  return lower.includes("can only afford") && lower.includes("max_tokens");
}

function readNestedProviderCode(
  value: unknown,
  depth = 0,
): string | undefined {
  if (depth > 5 || value === null || value === undefined) return undefined;
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    (typeof record.code === "string" && record.code.trim().length > 0) ||
    (typeof record.code === "number" && Number.isFinite(record.code))
  ) {
    return String(record.code).trim();
  }
  return readNestedProviderCode(record.error, depth + 1);
}

function isZaiProviderName(providerName: string): boolean {
  return providerName === "zai" || providerName === "zai-coding-plan";
}

function strictSseProviderLabel(providerName: string): string {
  if (providerName === "kimi") return "Kimi";
  if (providerName === "deepseek") return "DeepSeek";
  if (providerName === "meta") return "Meta";
  if (isZaiProviderName(providerName)) return "Z.AI";
  if (providerName === "openai-compatible") return "OpenAI-compatible";
  if (providerName === "openai") return "OpenAI";
  return providerName;
}

function missingCompatibleTerminalMessage(
  providerName: string,
  endedWithUnterminatedEvent: boolean,
  requireDoneMarker: boolean,
): string {
  const label = strictSseProviderLabel(providerName);
  const terminal = requireDoneMarker
    ? "a finish_reason or [DONE]"
    : "any finish_reason";
  return endedWithUnterminatedEvent
    ? `${label} SSE stream ended with an unterminated event before ${terminal}`
    : `${label} SSE stream closed before ${terminal}`;
}

/**
 * Providers whose chat-completions streams always end with a terminal signal, so a stream that closes without one was
 * cut. DeepSeek documents a last chunk with a non-null finish_reason and usage, then `data: [DONE]`.
 */
function requiresStrictChatCompletionsSse(providerName: string): boolean {
  return isZaiProviderName(providerName) || providerName === "kimi" ||
    providerName === "deepseek" || providerName === "meta";
}

/**
 * Z.AI refuses a streaming request without a content-type header, so the
 * shared HTTP client keeps its JSON error body as text; a non-streaming
 * refusal carries application/json and arrives parsed. Read that text as
 * JSON before looking for the provider code.
 */
function readJsonErrorBody(body: unknown): unknown {
  if (typeof body !== "string" || !body.trimStart().startsWith("{")) {
    return body;
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

function isZaiInsufficientBalanceFailure(args: {
  readonly providerName: string;
  readonly body: unknown;
}): boolean {
  return isZaiProviderName(args.providerName) &&
    readNestedProviderCode(readJsonErrorBody(args.body)) === "1113";
}

/** abliteration.ai's error bodies carry `request_id` beside the code. */
function readNestedRequestId(value: unknown, depth = 0): string | undefined {
  if (depth > 5 || value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.request_id === "string" && record.request_id.trim().length > 0) {
    return record.request_id.trim().slice(0, 128);
  }
  return readNestedRequestId(record.error, depth + 1);
}

/**
 * abliteration.ai refuses a request a project policy blocks with 403
 * `policy_violation`, and ends a streamed reply it withholds with the same
 * code in an error frame. The same input is blocked again, so this is neither
 * a key problem nor worth a retry. 503 `policy_evaluation_unavailable` means a
 * blocking policy could not be evaluated in time; that one may be retried.
 * https://docs.abliteration.ai/api/errors
 */
function abliterationPolicyFailure(args: {
  readonly providerName: string;
  readonly body: unknown;
  readonly status?: number;
}): Error | undefined {
  if (args.providerName !== "abliteration") return undefined;
  const body = readJsonErrorBody(args.body);
  const code = readNestedProviderCode(body);
  if (code !== "policy_violation" && code !== "policy_evaluation_unavailable") return undefined;
  const requestId = readNestedRequestId(body);
  const reference = requestId === undefined ? "" : ` Request ID: ${requestId}.`;
  if (code === "policy_evaluation_unavailable") {
    return new LLMServerError(
      args.providerName,
      503,
      `abliteration.ai could not evaluate a policy in time and withheld the reply. A retry may succeed.${reference}`,
    );
  }
  return new LLMProviderError(
    args.providerName,
    "abliteration.ai blocked this request with a policy (policy_violation). " +
      `Sending the same input again is blocked again. Change the request or the project's policies.${reference}`,
    args.status ?? 403,
  );
}

/** Printable ASCII, which every fetch implementation accepts as a header value. */
const HEADER_SAFE_PROMPT_CACHE_KEY = /^[\x21-\x7e]{1,256}$/u;

/**
 * The prepared body's `prompt_cache_key`, repeated in each header the provider
 * reads it from (`promptCacheKeyHeaders`). Without such a header, or without a
 * key in the body, the request headers stay as they are.
 */
function withPromptCacheKeyHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  hints: ChatCompletionsCapabilityHints,
  request: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> | undefined {
  const names = hints.promptCacheKeyHeaders ?? [];
  const key = request.prompt_cache_key;
  if (names.length === 0 || typeof key !== "string" || !HEADER_SAFE_PROMPT_CACHE_KEY.test(key)) {
    return headers;
  }
  return { ...headers, ...Object.fromEntries(names.map(name => [name, key])) };
}

/**
 * The ChatGPT subscription backend keeps a conversation's requests on the host
 * that holds its cached prefix by the `session_id` request header. The body's
 * `prompt_cache_key` does not do that there: measured 2026-11-11 on
 * gpt-6.1-sol with a byte-identical request prefix, 18 of 18 follow-up calls
 * read no cached tokens without the header and 7 of 36 with it.
 * `conversation_id` had no effect. Only this backend gets the header; the
 * platform API and every other Responses destination are unchanged.
 */
function withChatGptSessionHeader(
  headers: Readonly<Record<string, string>> | undefined,
  chatgptBackend: boolean,
  request: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> | undefined {
  const key = request.prompt_cache_key;
  if (!chatgptBackend || typeof key !== "string" || !HEADER_SAFE_PROMPT_CACHE_KEY.test(key)) {
    return headers;
  }
  return { session_id: key, ...headers };
}

/**
 * The QwenCloud Token Plan quota refusal (HTTP 429 insufficient_quota) blocks
 * every call until the plan's quota returns (token-plan-faq). Say so instead of
 * the generic billing sentence, and never retry it as throttling.
 */
function fundsErrorMessage(providerName: string, status: number | undefined): string | undefined {
  if (providerName !== "qwen-token-plan" || status !== 429) return undefined;
  return [
    "QwenCloud Token Plan reports that the plan quota is used up (HTTP 429 insufficient_quota).",
    "This is not a transient rate limit, so it is not retried.",
    "It clears at the monthly quota reset, or after a quota pack, more seats or a plan upgrade.",
  ].join(" ");
}

function zaiInsufficientBalanceErrorMessage(): string {
  return [
    "Z.AI code 1113 reports insufficient balance or plan entitlement.",
    "This is a billing/configuration error, not a transient rate limit.",
    "Verify that zai Pay-As-You-Go or zai-coding-plan is selected with its matching endpoint and dedicated key.",
  ].join(" ");
}

/**
 * Z.AI codes that refuse a request for the account's plan, usage quota or
 * entitlement (docs.z.ai/api-reference/api-code). Each arrives as HTTP 429,
 * yet none clears within a turn: the usage limits name a reset 5 hours, 7 days
 * or a month away, and the rest need a renewal, a plan change or another key.
 * 1302 (request rate) and 1305 (overload) are the 429 codes that clear on
 * their own, and they stay retryable.
 */
const ZAI_PLAN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "1308", // usage limit for {number} {unit}, resets at {next_flush_time}
  "1309", // GLM Coding Plan package expired
  "1310", // weekly or monthly limit exhausted, resets at {next_flush_time}
  "1311", // the plan does not include the model
  "1313", // Fair Usage Policy limited the request frequency
  "1314", // enterprise package expired
  "1315", // key limited to enterprise coding package scenarios
  "1316", // 5-hour usage limit, no balance for extra usage
  "1317", // 7-day usage limit, no balance for extra usage
  "1318", // 5-hour usage limit, monthly spend limit blocks extra usage
  "1319", // 7-day usage limit, monthly spend limit blocks extra usage
  "1320", // 5-hour usage limit, monthly spend limit blocks extra usage
  "1321", // 7-day usage limit, monthly spend limit blocks extra usage
]);

/** Z.AI's own refusal text carries the reset time; keep it, on one bounded line. */
const ZAI_REFUSAL_DETAIL_MAX_CHARS = 300;

interface ZaiPlanRefusal {
  readonly code: string;
  readonly detail?: string;
}

function readZaiPlanRefusal(args: {
  readonly providerName: string;
  readonly body: unknown;
}): ZaiPlanRefusal | undefined {
  if (!isZaiProviderName(args.providerName)) return undefined;
  const body = readJsonErrorBody(args.body);
  const code = readNestedProviderCode(body);
  if (code === undefined || !ZAI_PLAN_REFUSAL_CODES.has(code)) return undefined;
  const detail = readNestedProviderMessage(body)
    ?.replace(/\s+/g, " ")
    .trim()
    .slice(0, ZAI_REFUSAL_DETAIL_MAX_CHARS)
    .trim();
  return detail ? { code, detail } : { code };
}

function zaiPlanRefusalErrorMessage(refusal: ZaiPlanRefusal): string {
  const reason = `Z.AI code ${refusal.code} refuses the request for the account's plan or quota`;
  return [
    refusal.detail ? `${reason}: ${refusal.detail.replace(/[.\s]+$/, "")}.` : `${reason}.`,
    "This is not a transient rate limit, so it is not retried.",
    "It clears only at the reset time Z.AI names, or after the account's plan, renewal or key changes.",
  ].join(" ");
}

function openRouterBudgetLimitErrorMessage(): string {
  return [
    "This hosted model request is too large for the current allowance.",
    "You may still have usage left; run /usage, ask for a shorter response, or choose a cheaper hosted model.",
    "[openai_category=rate_limited]",
    "Upstream account details were redacted.",
  ].join(" ");
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      current &&
      typeof current === "object" &&
      "code" in current &&
      typeof (current as { code?: unknown }).code === "string"
    ) {
      return (current as { code: string }).code;
    }
    if (
      current &&
      typeof current === "object" &&
      "cause" in current &&
      (current as { cause?: unknown }).cause !== current
    ) {
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return undefined;
}

function errorName(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (
      current &&
      typeof current === "object" &&
      "name" in current &&
      typeof (current as { name?: unknown }).name === "string"
    ) {
      return (current as { name: string }).name;
    }
    if (
      current &&
      typeof current === "object" &&
      "cause" in current &&
      (current as { cause?: unknown }).cause !== current
    ) {
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return undefined;
}

function isAbortLikeError(error: unknown): boolean {
  return errorCode(error) === "ABORT_ERR" || errorName(error) === "AbortError";
}

/**
 * The shared-prefix layout for providers that share cached prefixes across
 * sessions (native DeepSeek) follows the session's `AGENC_SHARED_PREFIX_TAIL`,
 * read from the environment the session captured at ingress, so a client can
 * turn it off per session. Without a session or startup scope there is no such
 * environment, and the layout stays on.
 */
function sessionSharedPrefixTail(): boolean {
  try {
    return sharedPrefixTailEnabled(getSelectedProviderEnvironment());
  } catch {
    return true;
  }
}

function isTransportFailure(error: unknown): boolean {
  if (isAbortLikeError(error)) return false;

  const code = errorCode(error);
  if (
    code &&
    [
      "ECONNABORTED",
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETDOWN",
      "ENETUNREACH",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(code)
  ) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /(?:fetch failed|network|socket|connect econn|getaddrinfo|timed out|timeout)/i.test(
    message,
  );
}

/**
 * Encrypted reasoning replay defaults on for OpenAI reasoning calls.
 * The explicit opt-out is read from the environment captured at ingress,
 * never from mutable process-global state. Without a bound provider scope
 * no environment is available, so replay stays off.
 */
function openAiReasoningReplayEnabled(): boolean {
  try {
    return !isEnvDefinedFalsy(
      getSelectedProviderEnvironment().AGENC_OPENAI_REASONING_REPLAY,
    );
  } catch {
    return false;
  }
}

function withStreamingMetrics(response: LLMResponse): LLMResponse {
  if (oneShotFastModeActive()) {
    const descriptor = Object.getOwnPropertyDescriptor(response, "requestMetrics");
    let cached: LLMResponse["requestMetrics"];
    let read = false;
    Object.defineProperty(response, "requestMetrics", { enumerable: true, configurable: true,
      get: () => {
        if (!read) {
          const metrics = descriptor?.get?.call(response) ?? descriptor?.value;
          cached = metrics ? { ...metrics, stream: true } : undefined;
          read = true;
        }
        return cached;
      } });
    return response;
  }
  return {
    ...response,
    requestMetrics: response.requestMetrics
      ? { ...response.requestMetrics, stream: true }
      : response.requestMetrics,
  };
}

function readRetryAfterMs(errorBody: unknown): number | undefined {
  if (!errorBody || typeof errorBody !== "object") return undefined;
  const record = errorBody as Record<string, unknown>;
  const candidate =
    record.retry_after_ms ??
    record.retry_after ??
    (record.error &&
    typeof record.error === "object"
      ? (record.error as Record<string, unknown>).retry_after_ms ??
        (record.error as Record<string, unknown>).retry_after
      : undefined);
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    return undefined;
  }
  return candidate > 0 && candidate < 1_000 ? candidate * 1_000 : candidate;
}

function inferErrorStatus(
  errorBody: unknown,
): number | undefined {
  if (!errorBody || typeof errorBody !== "object") return undefined;
  const record = errorBody as Record<string, unknown>;
  const candidates = [
    record.status,
    record.status_code,
    record.code,
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>).status
      : undefined,
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>).status_code
      : undefined,
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>).code
      : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
    if (typeof candidate === "string") {
      const parsed = Number.parseInt(candidate, 10);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function mapOpenAIHttpFailureToError(args: {
  readonly providerName: string;
  readonly message: string;
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs?: number;
}): Error {
  if (isOpenRouterBudgetLimitFailure(args)) {
    return new LLMProviderError(
      args.providerName,
      openRouterBudgetLimitErrorMessage(),
      args.status,
    );
  }
  const routingRefusal = readOpenRouterRoutingRefusal(args);
  if (routingRefusal !== undefined) {
    return new LLMProviderError(
      args.providerName,
      openRouterRoutingErrorMessage(routingRefusal),
      args.status,
    );
  }
  if (isProviderFundsFailure(args.providerName, {
    status: args.status, body: args.body, message: args.message,
  })) {
    const error = new LLMFundsError(args.providerName, args.status, fundsErrorMessage(args.providerName, args.status));
    const retryAfterMs = args.retryAfterMs ?? readRetryAfterMs(args.body);
    if (retryAfterMs !== undefined) Object.assign(error, { retryAfterMs });
    return error;
  }
  if (isZaiInsufficientBalanceFailure(args)) {
    return new LLMFundsError(
      args.providerName,
      args.status,
      zaiInsufficientBalanceErrorMessage(),
    );
  }
  const policyFailure = abliterationPolicyFailure(args);
  if (policyFailure !== undefined) return policyFailure;
  const zaiPlanRefusal = readZaiPlanRefusal(args);
  if (zaiPlanRefusal !== undefined) {
    return new LLMFundsError(
      args.providerName,
      args.status,
      zaiPlanRefusalErrorMessage(zaiPlanRefusal),
    );
  }
  const bodyText = providerHttpBodyToString(args.body);
  const failure = classifyOpenAIHttpFailure({
    status: args.status,
    body: `${args.message}\n${bodyText}`.trim(),
  });
  const message = buildOpenAICompatibilityErrorMessage(args.message, failure);

  if (failure.category === "rate_limited") {
    return new LLMRateLimitError(
      args.providerName,
      args.retryAfterMs ?? readRetryAfterMs(args.body),
      message,
    );
  }
  if (failure.category === "provider_unavailable") {
    const error = new LLMServerError(args.providerName, args.status, message);
    // The turn waits as long as a busy abliteration.ai says, as after a 429.
    const retryAfterMs = args.providerName === "abliteration"
      ? args.retryAfterMs ?? readRetryAfterMs(args.body) : undefined;
    return retryAfterMs === undefined ? error : Object.assign(error, { retryAfterMs });
  }
  if (failure.category === "context_overflow") {
    return new LLMContextWindowExceededError(args.providerName, message);
  }
  if (failure.category === "malformed_provider_response") {
    return new LLMInvalidResponseError(args.providerName, message);
  }
  if (
    failure.category === "auth_invalid" &&
    (args.status === 401 || args.status === 403)
  ) {
    return new LLMAuthenticationError(args.providerName, args.status, message);
  }
  return new LLMProviderError(args.providerName, message, args.status);
}

function mapOpenAINetworkFailureToError(args: {
  readonly providerName: string;
  readonly error: unknown;
  readonly url: string;
}): Error | null {
  if (!isTransportFailure(args.error)) return null;
  const failure = classifyOpenAINetworkFailure(args.error, { url: args.url });
  // The transport error stays underneath, as in mapLLMError: it says whether a connection came about.
  return Object.assign(new LLMProviderError(
    args.providerName,
    buildOpenAICompatibilityErrorMessage(failure.message, failure),
  ), { cause: args.error });
}

function forbidsStreamRetry(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  const headers = record.headers;
  return (headers !== null && typeof headers === "object" &&
    Object.entries(headers).some(([name, value]) =>
      name.toLowerCase() === "x-retry-metadata" && value === "NO_MORE_RETRY")) ||
    (record.error !== null && typeof record.error === "object" &&
      forbidsStreamRetry(record.error));
}

function mapOpenAIStreamError(args: {
  readonly providerName: string;
  readonly errorBody: unknown;
  readonly fallbackMessage: string;
  readonly responsesAttempt?: {
    readonly hasOutput: boolean;
    readonly retryDenied: boolean;
    readonly status?: number;
  };
}): Error {
  const status = inferErrorStatus(args.errorBody) ?? args.responsesAttempt?.status;
  const message =
    typeof (args.errorBody as { message?: unknown })?.message === "string"
      ? String((args.errorBody as { message: string }).message)
      : typeof (
          args.errorBody &&
          typeof args.errorBody === "object" &&
          "error" in (args.errorBody as Record<string, unknown>) &&
          (args.errorBody as Record<string, unknown>).error &&
          typeof (args.errorBody as Record<string, unknown>).error === "object" &&
          (args.errorBody as {
            error: { message?: unknown };
          }).error.message
        ) === "string"
        ? String(
            (args.errorBody as {
              error: { message: string };
            }).error.message,
          )
        : args.fallbackMessage;
  if (isProviderFundsFailure(args.providerName, {
    status, body: args.errorBody, message,
  })) {
    const error = new LLMFundsError(args.providerName, status, fundsErrorMessage(args.providerName, status));
    const retryAfterMs = readRetryAfterMs(args.errorBody);
    if (retryAfterMs !== undefined) Object.assign(error, { retryAfterMs });
    return error;
  }
  // A policy that withholds a streamed reply ends it with an error frame.
  const policyFailure = abliterationPolicyFailure({
    providerName: args.providerName, body: args.errorBody, ...(status !== undefined ? { status } : {}),
  });
  if (policyFailure !== undefined) return policyFailure;
  // HTTP 200 can carry a statusless server failure in Responses SSE. These
  // structured codes, before any output, enter the existing reconnect ladder.
  // The earlier `error` event can carry a directive omitted by response.failed.
  if (args.providerName === "openai" && args.responsesAttempt !== undefined &&
    ["server_is_overloaded", "server_error"].includes(readNestedProviderCode(args.errorBody) ?? "")) {
    if (args.responsesAttempt.retryDenied || forbidsStreamRetry(args.errorBody)) {
      return new LLMStreamRetryDeniedError(args.providerName, message, "provider_directive");
    }
    if (args.responsesAttempt.hasOutput) {
      return new LLMStreamRetryDeniedError(args.providerName, message, "partial_output");
    }
    if (status === undefined) return new LLMServerError(args.providerName,
      readNestedProviderCode(args.errorBody) === "server_error" ? 500 : 503, message);
    if (status >= 400 && status < 500 && status !== 429) {
      const failure = mapOpenAIHttpFailureToError({
        providerName: args.providerName, message, status, body: args.errorBody,
      });
      // Preserve specific auth/context/billing types. An ordinary client error
      // must also stay terminal even when its prose resembles a socket failure.
      return failure.constructor === LLMProviderError
        ? new LLMStreamRetryDeniedError(args.providerName, message, "provider_status", status)
        : failure;
    }
    // A numeric status keeps the established auth/context/4xx mapping below.
  }
  if (OPENAI_STREAM_RATE_LIMIT_CODES.has(readNestedProviderCode(args.errorBody) ?? "")) {
    return new LLMRateLimitError(
      args.providerName,
      readRetryAfterMs(args.errorBody),
      buildOpenAICompatibilityErrorMessage(
        message,
        classifyOpenAIHttpFailure({ status: 429, body: message }),
      ),
    );
  }
  if (typeof status === "number") {
    return mapOpenAIHttpFailureToError({
      providerName: args.providerName,
      message,
      status,
      body: args.errorBody,
    });
  }
  return new LLMProviderError(args.providerName, message);
}

// Meta's transient stream failures: a draining instance during a deploy, an
// overloaded backend, an unreachable backend dependency, or a server error.
// https://dev.meta.ai/docs/error-handling (503, 500, Streaming errors)
const META_TRANSIENT_STREAM_CODES: ReadonlySet<string> = new Set([
  "server_shutting_down",
  "service_overloaded",
  "backend_unavailable",
  "server_error",
]);

/**
 * A Meta stream fails with a terminal `response.failed` (error inside the
 * response) or a top-level `error` event (code and message at the top level).
 * Meta asks for the full request to be sent again after a transient code:
 * before any output that is a server error, after output a truncated stream.
 */
function mapMetaStreamFailure(errorBody: unknown, hasOutput: boolean, fallbackMessage: string): Error {
  const message = readNestedProviderMessage(errorBody) ?? fallbackMessage;
  if (META_TRANSIENT_STREAM_CODES.has(readNestedProviderCode(errorBody) ?? "")) {
    return hasOutput
      ? new LLMStreamTruncatedError("meta", message)
      : new LLMServerError("meta", 503, message);
  }
  return mapOpenAIStreamError({ providerName: "meta", errorBody, fallbackMessage: message });
}

// Only settle a failed DeepSeek call from terminal, usable token counters.
// A missing or malformed usage object must keep the normal throw path.
function deepSeekErrorUsage(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 ||
      typeof output !== "number" || !Number.isSafeInteger(output) || output < 0 ||
      !Number.isSafeInteger(input + output) || (total !== undefined && total !== input + output)) return undefined;
  return usage;
}

function openAIStreamFallbackCandidate(
  errorBody: unknown,
  fallbackMessage: string,
): Error & { status?: number } {
  const status = inferErrorStatus(errorBody);
  const bodyText = providerHttpBodyToString(errorBody);
  const message = bodyText.length > 0 ? bodyText : fallbackMessage;
  const error = new Error(message) as Error & { status?: number };
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

function validateProviderToolCallOrThrow(
  providerName: string,
  raw: unknown,
  context: string,
): LLMToolCall {
  const result = validateToolCallDetailed(raw);
  if (result.toolCall) {
    return result.toolCall;
  }
  throw new LLMProviderError(
    providerName,
    `${context}: ${result.failure?.message ?? "invalid tool call payload"}`,
  );
}

type ProviderFallbackWaitDecision = Extract<
  ProviderFallbackDecision,
  { readonly kind: "wait" }
>;

type ResolvedOpenAIProviderConfig = OpenAIProviderConfig & {
  readonly baseURL: string;
  readonly providerName: string;
};

function resolveOpenAIProviderConfig(
  config: OpenAIProviderConfig,
): ResolvedOpenAIProviderConfig {
  const providerName = config.providerName ?? "openai";
  const providerInfo = resolveBuiltInProviderInfo(providerName);
  const baseURL = config.baseURL ?? providerInfo?.baseURL;
  if (baseURL === undefined || baseURL.trim().length === 0) {
    throw new Error(
      `${providerName} provider requires an explicit baseURL because it is not registered`,
    );
  }

  const apiKeyEnvLabel =
    config.apiKeyEnvLabel ?? providerApiKeyEnvironmentLabel(providerName);
  const authStrategy = config.authStrategy ?? "bearer";
  const hasOAuthCredential =
    config.authMode === "oauth" &&
    Boolean(config.oauth?.accessToken.trim());
  if (
    !hasOAuthCredential &&
    authStrategy === "bearer" &&
    apiKeyEnvLabel === undefined
  ) {
    throw new Error(
      `${providerName} provider requires an explicit apiKeyEnvLabel because it is not registered`,
    );
  }

  return {
    ...config,
    providerName,
    baseURL,
    ...(apiKeyEnvLabel !== undefined ? { apiKeyEnvLabel } : {}),
  };
}

export class OpenAIProvider implements LLMProvider {
  readonly name: string;

  private readonly config: ResolvedOpenAIProviderConfig;
  private readonly client: ProviderHttpClient;
  private readonly auth: OpenAIAuthSession;
  // Keep authority-local identities separate from other sessions/endpoints,
  // including another adapter with the same provider name.
  private readonly functionCallItemIds = new ResponsesFunctionCallItemIds();
  /**
   * Output reservation the last `output_reservation_squeezed` warning
   * reported, so a decaying run warns as it halves rather than on every
   * dispatch; cleared once a request fits above the warning fraction again.
   */
  private lastSqueezeWarningOutputTokens: number | undefined;
  /**
   * The session's socket for streamed Responses calls, created when the
   * session starts (`prewarmStartup`) or on the first such call that travels
   * over WebSocket. Its module (and the `ws` package) loads only then.
   */
  private webSocket: {
    readonly module: typeof import("./responses-websocket.js");
    readonly session: ResponsesWebSocketSession;
  } | undefined;
  /** WebSocket transport notices already given to this session. */
  private readonly webSocketNotices = new Set<string>();
  private webSocketDisposed = false;
  /** Set when the owner released the socket; a new session start clears it. */
  private webSocketReleased = false;

  constructor(config: OpenAIProviderConfig) {
    this.config = resolveOpenAIProviderConfig(config);
    this.name = this.config.providerName;
    if (this.name === "openai") this.prewarmStartup = (params) => this.preconnectAtStartup(params);
    this.auth = new OpenAIAuthSession(this.config);
    this.client = new ProviderHttpClient({
      providerName: this.name,
      baseURL: this.config.baseURL,
      model: this.config.model,
      defaultHeaders: this.config.defaultHeaders,
      resolveAuthHeaders: (context) => this.auth.resolveHeaders(context),
      timeoutMs: this.config.timeoutMs,
      fetchImpl: this.config.fetchImpl,
      providerFallback: this.config.providerFallback,
      emitWarning: this.config.emitWarning,
      onCapabilityDrift: this.config.onCapabilityDrift,
    });
    if (this.name === "openai") this.client.registerTransportRelease(() => this.releaseWebSocket());
  }

  private evaluateConfiguredFallback(
    error: unknown,
    consecutiveFailures: number,
    model: string = this.config.model,
    deferTrigger = false,
  ): ProviderFallbackDecision | null {
    if (isProviderFundsFailure(this.name, error)) return null;
    if (!this.config.providerFallback) return null;
    const decision = evaluateProviderFallback({
      ...this.config.providerFallback,
      model,
      error,
      consecutiveFailures,
    });
    if (decision.kind === "trigger" && !deferTrigger) {
      throw decision.error;
    }
    return decision;
  }

  private providerFallbackForModel(
    model: string,
    singleWireAttempt = false,
  ): OpenAIProviderConfig["providerFallback"] {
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
    const responsesApi = this.usesResponsesApi(model, tools, options);
    assertProviderStructuredOutputCompatibility({
      providerName: this.name,
      model,
      structuredOutput: options.structuredOutput,
      toolsRequested: tools.length > 0,
      api: responsesApi ? "responses" : "chat_completions",
    });
    const toolChoicePolicy = responsesApi
      ? this.responsesContractOptions(model).toolChoicePolicy
      : this.chatCapabilityHints(model).toolChoicePolicy;
    // Validate only the catalog the wire will advertise, without projecting
    // the conversation a second time for ordinary text requests.
    if (!(toolChoicePolicy === "auto_only" && options.toolChoice === "none")) {
      createProviderToolNameWireLookup(tools.map((tool) => tool.function.name));
    }
    if (responsesApi) return;
    const hints = this.chatCapabilityHints(model);
    const exceedsToolLimit = hints.maxToolDefinitions !== undefined && tools.length > hints.maxToolDefinitions;
    const hasUnsupportedImage = hints.acceptsDirectImageInput === false && messages.some((message) =>
      message.role !== "tool" && Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image_url"));
    // The matrix also has local image, payload-size, and tool-count gates.
    // Reuse their exact wire projection only on those affected requests;
    // ordinary text calls do not need another prompt serialization.
    if (!hints.imageInputContract && !exceedsToolLimit && !hasUnsupportedImage && options.deepSeekAppTools !== true) return;
    try {
      buildChatCompletionsRequest({ model, messages, tools, options,
        maxTokens: this.resolveRequestMaxTokens(options),
        maxTokenField: this.resolveChatCompletionsMaxTokenField(model),
        providerCapabilityHints: hints,
        sharedPrefixTail: sessionSharedPrefixTail() });
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new LLMCapabilityError(this.name, "request_features", error.message);
      }
      throw error;
    }
  }

  async chat(
    messages: LLMMessage[],
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const headers = this.managedRequestHeaders(options);
    const timeoutMs = resolveTimeoutMs(this.config.timeoutMs, options?.timeoutMs);
    const model = options?.model?.trim() || this.config.model;
    // Qwen's older open-source thinking deployments and Omni routes require
    // SSE. Preserve the public chat() contract by buffering our existing
    // stream parser, including tool arguments, reasoning provenance and usage.
    if (this.qwenDeploymentContract(model)?.bufferedChat === true) {
      return this.chatStream(messages, () => {}, options);
    }
    const requestTools = options?.tools
      ? [...options.tools]
      : this.config.tools ?? [];

    try {
      return await this.auth.withAuthorizedOperation(async () => {
        if (this.usesResponsesApi(model, requestTools, options)) {
          assertProviderStructuredOutputCompatibility({
            providerName: this.name,
            model,
            structuredOutput: options?.structuredOutput,
            toolsRequested: requestTools.length > 0,
            api: "responses",
          });
          const session = this.client.createTurnSession({
            wireApi: "responses",
            ...this.transportOptions(model),
          });
          const reasoningReplay = this.reasoningReplayOptions(model, options);
          const functionCallItemId = this.functionCallItemIdOptions();
          const responsesContract = this.responsesContractOptions(model);
          const request = buildOpenAIResponsesRequest({
            model,
            messages,
            tools: requestTools,
            options,
            store: this.config.store,
            maxOutputTokens: this.resolveRequestMaxTokens(options),
            ...(this.isChatGptBackend() ? { chatgptBackend: true as const } : {}),
            ...reasoningReplay,
            ...functionCallItemId,
            ...responsesContract,
          });
          const response = await session.requestJson<Record<string, unknown>>({
            api: "responses",
            headers: withChatGptSessionHeader(headers, this.isChatGptBackend(), request),
            path: this.resolvePath("/responses"),
            method: "POST",
            body: request,
            timeoutMs,
            signal: options?.signal,
            providerFallback: this.providerFallbackForModel(
              model,
              options?.singleWireAttempt,
            ),
            singleWireAttempt: options?.singleWireAttempt,
          }).catch(error => {
            throw this.initialHttpRejection(error, options?.singleWireAttempt);
          });
          this.functionCallItemIds.rememberAll(
            this.name,
            Array.isArray(response.data.output) ? response.data.output.map(itemIdRecord) : response.data.output,
          );
          return parseOpenAIResponsesResponse(
            model,
            response.data,
            {
              model,
              messages,
              tools: requestTools,
              options,
              store: this.config.store,
              maxOutputTokens: this.resolveRequestMaxTokens(options),
              ...reasoningReplay,
              ...functionCallItemId,
              ...responsesContract,
            },
          );
        }

        const session = this.client.createTurnSession({
          wireApi: "chat_completions",
          ...this.transportOptions(model),
        });
        assertProviderStructuredOutputCompatibility({
          providerName: this.name,
          model,
          structuredOutput: options?.structuredOutput,
          toolsRequested: requestTools.length > 0,
          api: "chat_completions",
        });
        const request = this.prepareChatCompletionsRequest({
          model,
          messages,
          tools: requestTools,
          options,
        });
        const providerCapabilityHints = this.chatCapabilityHints(model);
        const response = await session.requestJson<Record<string, unknown>>({
          api: "chat_completions",
          headers: withPromptCacheKeyHeaders(headers, providerCapabilityHints, request),
          path: this.resolvePath("/chat/completions"),
          method: "POST",
          body: request,
          timeoutMs,
          signal: options?.signal,
          providerFallback: this.providerFallbackForModel(
            model,
            options?.singleWireAttempt,
          ),
          singleWireAttempt: options?.singleWireAttempt,
        }).catch(error => {
          throw this.initialHttpRejection(error, options?.singleWireAttempt);
        });
        return parseChatCompletionsResponse(model, response.data, {
          model,
          messages,
          tools: requestTools,
          options,
          maxTokens: this.resolveRequestMaxTokens(options),
          maxTokenField: this.resolveChatCompletionsMaxTokenField(model),
          providerCapabilityHints,
          toolCallIdNamespace: headers?.["Idempotency-Key"],
        }, {
          responseHeaders: response.headers,
          mapDeepSeekError: errorBody => {
            const error = mapOpenAIStreamError({
              providerName: this.name, errorBody, fallbackMessage: "DeepSeek failed to generate a complete response.",
            });
            if (this.config.apiKey) error.message = error.message.replaceAll(this.config.apiKey, "[redacted]");
            return error;
          },
        });
      }, { singleWireAttempt: options?.singleWireAttempt, openAiAuthRetryAttempt: openAiAuthRetryAttemptOf(options), signal: options?.signal });
    } catch (error) {
      if (isFallbackTriggeredError(error)) {
        throw error;
      }
      if (error instanceof ProviderHttpError) {
        const admissionError = this.managedRequestError(error, headers);
        if (admissionError) throw admissionError;
        const mappedError = mapOpenAIHttpFailureToError({
          providerName: this.name,
          message: error.message,
          status: error.status,
          body: error.body,
          retryAfterMs: error.retryAfterMs,
        });
        if (isLLMPreGenerationRejection(error, this.name)) {
          markLLMPreGenerationRejection(mappedError, this.name);
        }
        throw mappedError;
      }
      const networkError = mapOpenAINetworkFailureToError({
        providerName: this.name,
        error,
        url: this.config.baseURL,
      });
      if (networkError) {
        throw networkError;
      }
      throw mapLLMError(this.name, error, timeoutMs ?? 0);
    }
  }

  async chatStream(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    // o1-pro and o3-pro expose Responses without SSE. Keep the public stream
    // contract while making exactly one ordinary, cancellable JSON request.
    if (this.name === "openai" && openAiModelRequiresBufferedResponse(options?.model?.trim() || this.config.model)) {
      const response = await this.chat(messages, options);
      onChunk({ content: response.content, done: true,
        ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}) });
      return response;
    }
    const headers = this.managedRequestHeaders(options);
    const timeoutMs = resolveTimeoutMs(this.config.timeoutMs, options?.timeoutMs);

    try {
      return await this.auth.withAuthorizedOperation(async () => {
        if (
          this.usesResponsesApi(
            options?.model?.trim() || this.config.model,
            options?.tools ?? this.config.tools ?? [],
            options,
          )
        ) {
          return await this.streamResponses(messages, onChunk, options, timeoutMs, headers);
        }
        return await this.streamChatCompletions(
          messages,
          onChunk,
          options,
          timeoutMs,
          headers,
        );
      }, { singleWireAttempt: options?.singleWireAttempt, openAiAuthRetryAttempt: openAiAuthRetryAttemptOf(options), signal: options?.signal });
    } catch (error) {
      // Structured provider failures are already classified; their prose is
      // not evidence of a second, transport-level failure.
      if (error instanceof LLMProviderError || error instanceof LLMServerError ||
        error instanceof LLMAuthenticationError) throw error;
      if (isFallbackTriggeredError(error)) {
        throw error;
      }
      if (error instanceof ProviderHttpError) {
        const admissionError = this.managedRequestError(error, headers);
        if (admissionError) throw admissionError;
        const mappedError = mapOpenAIHttpFailureToError({
          providerName: this.name,
          message: error.message,
          status: error.status,
          body: error.body,
          retryAfterMs: error.retryAfterMs,
        });
        if (isLLMPreGenerationRejection(error, this.name)) {
          markLLMPreGenerationRejection(mappedError, this.name);
        }
        throw mappedError;
      }
      const networkError = mapOpenAINetworkFailureToError({
        providerName: this.name,
        error,
        url: this.config.baseURL,
      });
      if (networkError) {
        throw networkError;
      }
      throw mapLLMError(this.name, error, timeoutMs ?? 0);
    }
  }

  /**
   * Chat Completions unless configured otherwise. OpenAI's Chat Completions
   * rejects function tools with a reasoning effort on GPT-6 Sol and Luna,
   * any function tool on GPT-6 Astra and the effort max on GPT-6.3 Astra, so
   * such a request goes to the Responses API of the same endpoint, which
   * accepts it.
   */
  private usesResponsesApi(
    model: string,
    tools: readonly LLMTool[],
    options: LLMChatOptions | undefined,
  ): boolean {
    if (this.config.useResponsesApi !== false) return true;
    if (this.name === "openai" && openAiModelRequiresResponses(model)) return true;
    if (this.name === "meta" && metaModelUsesResponsesApi(model)) return true;
    return this.name === "openai" && (
      openAiChatCompletionsRejectsEffort(model, options?.reasoningEffort) ||
      (tools.length > 0 && openAiChatCompletionsRejectsFunctionTools(model, options?.reasoningEffort))
    );
  }

  async healthCheck(): Promise<boolean> {
    try {
      const session = this.client.createTurnSession();
      await this.auth.withAuthorizedOperation(async () => {
        await session.requestJson<Record<string, unknown>>({
          path: this.resolvePath("/models"),
          method: "GET",
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  async getExecutionProfile(options?: LLMChatOptions) {
    const model = options?.model?.trim() || this.config.model;
    const qwenModel = this.qwenDeploymentContract(model);
    // An answer-only cap plus an independent thinking budget can produce more
    // billable output than the single reservation. Keep uncapped sessions
    // usable, but do not promise a total ceiling to hard-budget admission.
    const separateThinkingLimit = qwenModel !== undefined &&
      !qwenModel.totalOutputCap && qwenModel.thinking !== "none";
    return {
      provider: this.name,
      model,
      usageReporting: "authoritative" as const,
      // App tools cap each inference step, not the sum of an entire server round.
      supportsMaxOutputTokens: this.config.chatgptBackend !== true && !separateThinkingLimit &&
        !(options?.deepSeekAppTools === true && supportsDeepSeekAppTools(this.name, model)),
      // The ChatGPT backend rejects max_output_tokens, but the model still
      // cannot answer past its documented maximum, which bounds hard budgets.
      ...(this.config.chatgptBackend === true && !separateThinkingLimit
        ? chatGptModelOutputBound(model)
        : {}),
      // Only the chat-completions path applies this buffer
      // (`fitRequestWithinContextWindow`). The Responses path does not, so it
      // must not inherit it.
      ...(this.config.useResponsesApi === false &&
        !(this.name === "meta" && metaModelUsesResponsesApi(model))
        ? {
            contextSafetyBufferTokens:
              this.contextSafetyBufferTokens(this.resolveContextWindowTokens(options)),
          }
        : {}),
      ...(this.config.contextWindowTokens !== undefined
        ? { contextWindowTokens: this.config.contextWindowTokens }
        : {}),
      ...(this.config.contextWindowTokens !== undefined
        ? { contextWindowSource: "explicit_config" as const }
        : {}),
      ...(this.config.maxTokens !== undefined
        ? { maxOutputTokens: this.config.maxTokens }
        : {}),
    };
  }

  async retrieveStoredResponse(responseId: string): Promise<LLMStoredResponse> {
    const session = this.client.createTurnSession({
      wireApi: "responses",
    });
    const response = await this.auth.withAuthorizedOperation(async () =>
      session.requestJson<Record<string, unknown>>({
        path: this.resolvePath(`/responses/${encodeURIComponent(responseId)}`),
        method: "GET",
      }));
    const parsed = parseOpenAIResponsesResponse(this.config.model, response.data, {
      model: this.config.model,
      messages: [],
      tools: [],
      store: this.config.store,
    });
    return {
      id: String(response.data.id ?? responseId),
      provider: this.name,
      model:
        typeof response.data.model === "string"
          ? response.data.model
          : this.config.model,
      status:
        typeof response.data.status === "string"
          ? response.data.status
          : undefined,
      content: parsed.content,
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      output: Array.isArray(response.data.output)
        ? (response.data.output as Array<Record<string, unknown>>)
        : undefined,
      raw: response.data,
    };
  }

  async deleteStoredResponse(
    responseId: string,
  ): Promise<LLMStoredResponseDeleteResult> {
    const session = this.client.createTurnSession({
      wireApi: "responses",
    });
    const response = await this.auth.withAuthorizedOperation(async () =>
      session.requestJson<Record<string, unknown>>({
        path: this.resolvePath(`/responses/${encodeURIComponent(responseId)}`),
        method: "DELETE",
      }));
    return {
      id: String(response.data.id ?? responseId),
      provider: this.name,
      deleted: response.data.deleted === true,
      raw: response.data,
    };
  }

  /**
   * The registered QwenCloud deployment contract for this model: the PAYG
   * catalog on `qwen`, the hosted deployments and plan-only preview on the
   * Token Plan, nothing elsewhere.
   */
  private qwenDeploymentContract(model: string): QwenCurrentModel | undefined {
    if (this.name === "qwen" && isQwen4MaxPreviewModel(model)) {
      throw new Error("Qwen4 Max Preview is available through Token Plan only; select qwen-token-plan");
    }
    if (this.name === "qwen") return resolveQwenCurrentModel(model);
    if (this.name === "qwen-token-plan") return resolveQwenTokenPlanHostedModel(model);
    return undefined;
  }

  private resolveChatCompletionsMaxTokenField(model: string): ChatCompletionsMaxTokenField {
    const qwenModel = this.qwenDeploymentContract(model);
    if (qwenModel !== undefined && !qwenModel.totalOutputCap) return "max_tokens";
    if (
      this.name === "meta" ||
      this.name === "cerebras" ||
      this.name === "qwen" ||
      this.name === "qwen-token-plan" ||
      this.name === "kimi"
    ) {
      return "max_completion_tokens";
    }
    if (this.name !== "openai" || isLocalBaseURL(this.config.baseURL)) {
      return "max_tokens";
    }
    return "max_completion_tokens";
  }

  private resolveRequestMaxTokens(
    options: LLMChatOptions | undefined,
  ): number | undefined {
    const requested = (
      normalizePositiveInteger(options?.maxOutputTokens) ??
      normalizePositiveInteger(this.config.maxTokens)
    );
    if (this.name === "qwen-token-plan" && isQwen4MaxPreviewModel(options?.model?.trim() || this.config.model)) {
      // Unlike older Qwen, thinking shares this cap. The 32k chat fallback
      // can exhaust the whole answer budget before xhigh finishes thinking.
      const ceiling = QWEN4_MAX_PREVIEW_MODEL.maxOutputTokens;
      return Math.min(requested ?? ceiling, ceiling);
    }
    if (
      (this.name === "qwen" || this.name === "qwen-token-plan") &&
      isQwen4MaxModel(options?.model?.trim() || this.config.model)
    ) {
      // Thinking and the answer share this cap (default thinking budget 131,072).
      const ceiling = QWEN4_MAX_MODEL.maxOutputTokens;
      return Math.min(requested ?? ceiling, ceiling);
    }
    return requested;
  }

  private resolveContextWindowTokens(
    options: LLMChatOptions | undefined,
  ): number | undefined {
    return (
      normalizePositiveInteger(options?.contextWindowTokens) ??
      normalizePositiveInteger(this.config.contextWindowTokens)
    );
  }

  private emitRequestMetadata(
    api: "chat_completions",
    metadata: ChatCompletionsRequestMetadata,
  ): void {
    this.config.emitDiagnostic?.({
      cause: "llm_request_metadata",
      message: JSON.stringify({
        provider: this.name,
        api,
        model: metadata.model,
        messageCount: metadata.messageCount,
        roleSequence: metadata.roleSequence,
        estimatedPromptTokens: metadata.estimatedPromptTokens,
        maxTokens: metadata.maxTokens,
        maxTokenField: metadata.maxTokenField,
        toolsAttached: metadata.toolsAttached,
        toolCount: metadata.toolCount,
      }),
    });
  }

  private contextSafetyBufferTokens(contextWindowTokens: number | undefined): number {
    // Small routed models cannot spend a fixed 1024 tokens on padding as well
    // as admission's minimum reply reservation. Keep the existing buffer for
    // normal windows and scale it to 5% for small OpenRouter contexts.
    return this.name === "openrouter" && this.config.managedRequestId !== true &&
        contextWindowTokens !== undefined
      ? Math.min(CHAT_COMPLETIONS_CONTEXT_SAFETY_BUFFER_TOKENS, Math.max(1, Math.floor(contextWindowTokens * 0.05)))
      : CHAT_COMPLETIONS_CONTEXT_SAFETY_BUFFER_TOKENS;
  }

  private fitRequestWithinContextWindow(
    request: Record<string, unknown>,
    metadata: ChatCompletionsRequestMetadata,
    contextWindowTokens: number | undefined,
    requestedOutputTokens?: number,
  ): ChatCompletionsRequestMetadata {
    if (contextWindowTokens === undefined || metadata.maxTokens === undefined) {
      return metadata;
    }
    const maxTokenField = metadata.maxTokenField;
    if (maxTokenField === undefined) return metadata;
    const safetyBufferTokens = this.contextSafetyBufferTokens(contextWindowTokens);
    const availableOutputTokens = Math.floor(
      contextWindowTokens -
        metadata.estimatedPromptTokens -
        safetyBufferTokens,
    );
    if (metadata.maxTokens <= availableOutputTokens) {
      // Nothing left for this method to shrink. That is not the same as no
      // squeeze: admission fits the reservation before dispatch, so on that
      // path the value below is already the fitted one and comparing it with
      // itself can never report anything. The pre-admission ceiling, when the
      // caller passes it, is what makes the squeeze visible. Without it the
      // helper's own fraction check just clears the latch, as before.
      this.warnOnSqueezedOutputReservation(
        metadata,
        metadata.maxTokens,
        contextWindowTokens,
        requestedOutputTokens,
      );
      return metadata;
    }
    if (availableOutputTokens >= CHAT_COMPLETIONS_MIN_OUTPUT_TOKENS) {
      request[maxTokenField] = availableOutputTokens;
      // The pre-admission ceiling matters here too. Admission may already have
      // fitted the reservation and this method then shrinks it again, so
      // measuring against metadata.maxTokens would compare the second squeeze
      // against the result of the first and stay silent through both.
      this.warnOnSqueezedOutputReservation(
        metadata,
        availableOutputTokens,
        contextWindowTokens,
        requestedOutputTokens,
      );
      return collectChatCompletionsRequestMetadata(request);
    }
    const requestedTokens = metadata.estimatedPromptTokens + metadata.maxTokens;
    throw new LLMContextWindowExceededError(
      this.name,
      `estimated prompt (${metadata.estimatedPromptTokens}) plus reserved output (${metadata.maxTokens}) exceeds context window (${contextWindowTokens}) after ${safetyBufferTokens} token safety buffer`,
      {
        effectiveTokens: requestedTokens,
        maxTokens: contextWindowTokens,
      },
    );
  }

  /**
   * Report a squeeze that left less than
   * `OUTPUT_RESERVATION_SQUEEZE_WARNING_FRACTION` of the requested output.
   * Emitted when the squeeze first crosses the fraction and again each time
   * the remaining reservation halves, so a run that decays over hours leaves
   * a handful of escalating warnings instead of one per dispatch.
   */
  private warnOnSqueezedOutputReservation(
    metadata: ChatCompletionsRequestMetadata,
    availableOutputTokens: number,
    contextWindowTokens: number,
    requestedOutputTokens?: number,
  ): void {
    // The pre-admission ceiling when the caller supplied one, otherwise the
    // request's own maximum, which is what the un-admitted path still sends.
    const requested = requestedOutputTokens ?? metadata.maxTokens;
    if (requested === undefined) return;
    if (
      availableOutputTokens >=
      requested * OUTPUT_RESERVATION_SQUEEZE_WARNING_FRACTION
    ) {
      this.lastSqueezeWarningOutputTokens = undefined;
      return;
    }
    const previous = this.lastSqueezeWarningOutputTokens;
    if (previous !== undefined && availableOutputTokens > previous / 2) return;
    this.lastSqueezeWarningOutputTokens = availableOutputTokens;
    const percent = Math.floor((availableOutputTokens / requested) * 100);
    this.config.emitWarning?.({
      cause: "output_reservation_squeezed",
      message:
        `${this.name} reduced the output reservation to ${availableOutputTokens} of the requested ${requested} tokens (${percent}%): ` +
        `the estimated prompt (${metadata.estimatedPromptTokens}) leaves that much of the ${contextWindowTokens} token context window ` +
        `after the ${this.contextSafetyBufferTokens(contextWindowTokens)} token safety buffer; the prompt is approaching the context window`,
    });
  }

  private fastCapabilityMemo: { model: string; provider: string; managed: boolean | undefined;
    reasoningOnlyReplay: boolean;
    value: ReturnType<typeof chatCompletionsCapabilityHintsForProvider> } | undefined;

  protected chatCapabilityHints(model: string): ReturnType<typeof chatCompletionsCapabilityHintsForProvider> {
    const managed = this.config.managedRequestId;
    const reasoningOnlyReplay = deepSeekReasoningOnlyReplayProvenance(this.name, model) !== undefined;
    const memo = this.fastCapabilityMemo;
    if (oneShotFastModeActive() && memo?.model === model && memo.provider === this.name && memo.managed === managed && memo.reasoningOnlyReplay === reasoningOnlyReplay) return memo.value;
    const base = chatCompletionsCapabilityHintsForProvider(this.name, model, { managedGateway: managed });
    const value = reasoningOnlyReplay ? { ...base, preservesReasoningOnlyMessages: true } : base;
    if (oneShotFastModeActive()) this.fastCapabilityMemo = { model, provider: this.name, managed, reasoningOnlyReplay, value };
    return value;
  }

  private prepareChatCompletionsRequest(args: {
    readonly model: string;
    readonly messages: readonly LLMMessage[];
    readonly tools: readonly LLMTool[];
    readonly options?: LLMChatOptions;
  }): Record<string, unknown> {
    // Resolve per-provider capability hints from `this.name` (the
    // provider slug each subclass passes via `config.providerName`).
    // Subclasses (lmstudio, ollama, openrouter, deepseek, …) inherit
    // the gating automatically: the hint matrix lives in one place
    // and keys on the slug, so adding a new openai-compat provider
    // doesn't require new override boilerplate.
    const providerCapabilityHints = this.chatCapabilityHints(args.model);
    const request = buildChatCompletionsRequest({
      model: args.model,
      messages: args.messages,
      tools: args.tools,
      options: args.options,
      maxTokens: this.resolveRequestMaxTokens(args.options),
      maxTokenField: this.resolveChatCompletionsMaxTokenField(args.model),
      providerCapabilityHints,
      sharedPrefixTail: sessionSharedPrefixTail(),
    });
    for (const [key, value] of Object.entries(this.config.extraBody ?? {})) {
      request[key] = value;
    }
    const qwenModel = this.qwenDeploymentContract(args.model);
    if (qwenModel?.model.startsWith("qwen") && !qwenModel.totalOutputCap &&
      qwenModel.thinking !== "none" && request.enable_thinking !== false &&
      request.thinking_budget === undefined && typeof request.max_tokens === "number") {
      // These older Qwen routes cap the answer separately from reasoning.
      // Bound both parts when Core supplies an output reservation.
      request.thinking_budget = request.max_tokens;
    }
    if (typeof request.prompt_cache_key === "string") {
      request.prompt_cache_key = normalizePromptCacheKey(request.prompt_cache_key);
    }
    if (oneShotFastModeActive()) return request;
    const accountedInputTokens = normalizePositiveInteger(
      args.options?.accountedInputTokens,
    );
    // The admitted input count replaces the wire estimate, so it is not built.
    let metadata = collectChatCompletionsRequestMetadata(request, accountedInputTokens);
    metadata = this.fitRequestWithinContextWindow(
      request,
      metadata,
      this.resolveContextWindowTokens(args.options),
      normalizePositiveInteger(args.options?.requestedMaxOutputTokens),
    );
    this.emitRequestMetadata("chat_completions", metadata);
    return request;
  }

  /**
   * True when this provider talks to the ChatGPT subscription backend
   * rather than the platform API. That host speaks the Responses shape
   * but rejects some platform-only fields, so the wire needs to know.
   */
  private isChatGptBackend(): boolean {
    return this.config.chatgptBackend === true;
  }

  /**
   * Encrypted reasoning replay for OpenAI itself, platform API and ChatGPT
   * subscription alike, and for Meta's Responses models, which always
   * reason (Meta rejects effort `none`) and keep no reasoning between turns
   * without it. Other providers served by this adapter keep their current
   * Responses wire.
   */
  private reasoningReplayOptions(
    model: string,
    options: LLMChatOptions | undefined,
  ): { readonly reasoningReplayProvider?: string } {
    if (this.name === "meta") {
      return metaModelUsesResponsesApi(model)
        ? { reasoningReplayProvider: this.name }
        : {};
    }
    const reasoningEnabled = options?.reasoningEffort === undefined
      ? !openAiModelDefaultsToNoReasoning(model)
      : options.reasoningEffort !== "none";
    return this.name === "openai" && isOpenAiReasoningFamilyModel(model) &&
      reasoningEnabled && openAiReasoningReplayEnabled()
      ? { reasoningReplayProvider: this.name }
      : {};
  }

  /**
   * Request rules of a Responses destination. OpenAI's platform API converts
   * a function tool sent without `strict` to strict mode, which requires
   * every property, so tools with optional fields declare `strict: false`
   * (https://developers.openai.com/api/docs/guides/function-calling#strict-mode).
   * Meta accepts only `tool_choice: "auto"`, requires intermediate assistant
   * text replayed before a function call to be tagged as commentary, and
   * takes only its documented effort values.
   * https://dev.meta.ai/docs/tool-calling
   * https://dev.meta.ai/docs/protocols/responses
   */
  private responsesContractOptions(
    model: string,
  ): Pick<
    OpenAIResponsesRequestOptions,
    | "toolChoicePolicy"
    | "assistantCommentaryPhase"
    | "reasoningEffortAllowedValues"
    | "declareNonStrictTools"
    | "appendOnlyContext"
    | "freeformApplyPatch"
    | "interruptedTurnNoteInPlace"
  > {
    if (this.name === "openai") {
      // OpenAI's own models only (GPT-5 and later take custom tools).
      const freeform = this.config.responsesToolFormat === "freeform" && openAiModelTakesCustomTools(model)
        ? { freeformApplyPatch: true as const } : {};
      // The ChatGPT backend is not verified for the other fields and keeps
      // its request shape.
      return this.isChatGptBackend() ? { ...freeform, interruptedTurnNoteInPlace: true }
        : { declareNonStrictTools: true, appendOnlyContext: true, ...freeform, interruptedTurnNoteInPlace: true };
    }
    if (this.name !== "meta") return {};
    const effort = resolveReasoningEffort({ provider: this.name, model });
    return {
      toolChoicePolicy: "auto_only",
      assistantCommentaryPhase: true,
      reasoningEffortAllowedValues: effort.chatLevels ?? new Set<string>(),
    };
  }

  /**
   * History function calls go back with the item ids this provider issued
   * for them (recorded as responses arrive), or with none.
   */
  exportFunctionCallItemIds(): readonly (readonly [string, string])[] {
    return this.functionCallItemIds.snapshotFor(this.name);
  }

  /**
   * The issued ids of these calls, function or custom, under the keys the
   * id map keeps them (prompt-cache-deltas.ts saves them as they happen).
   */
  functionCallItemIdsFor(callIds: readonly string[]): readonly (readonly [string, string])[] {
    return callIds.flatMap((callId) => [callId, customToolCallItemIdKey(callId)].flatMap((key) => {
      const itemId = this.functionCallItemIds.get(this.name, key);
      return itemId === undefined ? [] : [[key, itemId] as const];
    }));
  }

  get functionCallItemIdsScope(): string {
    return createHash("sha256").update(`${this.name}\n${this.config.baseURL}`).digest("hex");
  }

  restoreFunctionCallItemIds(entries: unknown): void {
    this.functionCallItemIds.restoreFor(this.name, entries);
  }

  private functionCallItemIdOptions(): {
    readonly functionCallItemId: (callId: string) => string | undefined;
  } {
    return {
      functionCallItemId: this.functionCallItemIds.lookupFor(this.name),
    };
  }

  private managedRequestHeaders(
    options: LLMChatOptions | undefined,
  ): Readonly<Record<string, string>> | undefined {
    // Session reconnects carry the immutable sampling snapshot's UUID. For
    // standalone calls, mint one outside authentication and stream fallback
    // loops so their transport retries keep the same remote charge identity.
    return this.config.managedRequestId === true
      ? { "Idempotency-Key": options?.managedRequestId ?? randomUUID() }
      : undefined;
  }

  private managedRequestError(error: ProviderHttpError, headers: Readonly<Record<string, string>> | undefined): Error | undefined {
    const requestId = headers?.["Idempotency-Key"];
    if (this.config.managedRequestId !== true || !requestId ||
      error.headers.get("x-agenc-request-id") !== requestId) return undefined;
    const usageState = error.headers.get("x-agenc-usage-status");
    const code = readNestedProviderCode(error.body);
    if (error.status === 429 && usageState === "not_started" && code === "too_many_requests") {
      return new LLMManagedAdmissionError();
    }
    if (error.status === 402 && usageState === "not_started" &&
      (code === "insufficient_credits" || code === "credits_unavailable")) {
      return new LLMManagedAdmissionError(code);
    }
    if ((error.status === 502 && usageState === "pending" && code === "provider_unavailable") ||
      (error.status === 409 && ["pending", "started", "uncertain"].includes(usageState ?? "") && code === "request_already_recorded")) {
      return new LLMManagedUsagePendingError();
    }
    return undefined;
  }

  /** Close the socket between uses; see `ResponsesWebSocketSession.standDown`. */
  private releaseWebSocket(): void {
    this.webSocketReleased = true;
    this.webSocket?.session.standDown();
  }

  /** Release the session's socket, if it opened one. */
  dispose(): void {
    this.webSocketDisposed = true;
    this.webSocket?.session.dispose();
  }

  /**
   * How a streamed Responses call travels. Only the `openai` provider has the
   * choice: a configured transport wins, and without one the calls of a Light
   * session go over the session's WebSocket and every other call over HTTP.
   * The default never applies where the socket would leave the path HTTP
   * takes or reach a service not known to have the mode: an injected fetch
   * or a remote host that is not OpenAI's. A local endpoint (a proxy or
   * recorder in front of OpenAI, a local server) gets one quiet try. With an
   * HTTP proxy for the endpoint, which the socket does not use, the session
   * setup configures `http` (see `resolveProviderRuntimeRequest`).
   */
  private responsesTransportFor(lightSession: boolean): "http" | "websocket" {
    if (this.name !== "openai") return "http";
    if (this.config.responsesTransport !== undefined) return this.config.responsesTransport;
    if (!lightSession || this.config.fetchImpl !== undefined) return "http";
    return this.isChatGptBackend() || isOpenAiHost(this.config.baseURL) || isLocalBaseURL(this.config.baseURL)
      ? "websocket" : "http";
  }

  /**
   * True when the socket is tried by default against a local endpoint.
   * Nobody asked for a WebSocket there, so one failed start settles it and
   * the session says nothing.
   */
  private webSocketIsProbe(): boolean {
    return this.config.responsesTransport === undefined && !this.isChatGptBackend() &&
      !isOpenAiHost(this.config.baseURL);
  }

  private async ensureWebSocket(): Promise<NonNullable<OpenAIProvider["webSocket"]>> {
    if (this.webSocket === undefined) {
      const module = await import("./responses-websocket.js");
      const probe = this.webSocketIsProbe();
      this.webSocket ??= {
        module,
        session: new module.ResponsesWebSocketSession({
          providerName: this.name,
          captureAuthFailures: this.config.authMode === "oauth" && this.isChatGptBackend(),
          ...(probe ? { failuresBeforeHttpOnly: 1, connectTimeoutMs: PROBE_WEBSOCKET_CONNECT_TIMEOUT_MS } : {}),
        }),
      };
      if (this.webSocketDisposed) this.webSocket.session.dispose();
    }
    return this.webSocket;
  }

  /**
   * Session start: open the Responses socket now, so the first model call
   * does not wait for the connect, and have it reopened when it is lost
   * between calls. Nothing is sent on it. No socket for another provider,
   * for the `http` transport, or for a session that is not Light unless the
   * WebSocket transport was configured. Returns no handle: the first turn
   * uses this provider as usual and finds the socket open or opening.
   * Only the `openai` provider has the hook (set in the constructor, bound:
   * the session calls it detached), so no other provider built on this
   * adapter gains a startup step.
   */
  readonly prewarmStartup?: (params: LLMProviderStartupPrewarmParams) => void;

  private preconnectAtStartup(params: LLMProviderStartupPrewarmParams): void {
    if (this.responsesTransportFor(params.lightSession === true) !== "websocket") return;
    const model = this.config.model;
    if (openAiModelRequiresBufferedResponse(model) ||
      !this.usesResponsesApi(model, this.config.tools ?? [], undefined)) {
      return;
    }
    this.webSocketReleased = false;
    void this.preconnectWebSocket(params.conversationId).catch(() => undefined);
  }

  private async preconnectWebSocket(conversationId: string): Promise<void> {
    const { session } = await this.ensureWebSocket();
    // Released while the socket module loaded: the owner is gone.
    if (this.webSocketReleased) return;
    // The ChatGPT backend's upgrade carries the session header its requests carry.
    const key = conversationId.trim();
    const headers = withChatGptSessionHeader(
      undefined,
      this.isChatGptBackend(),
      key.length > 0 ? { prompt_cache_key: normalizePromptCacheKey(key) } : {},
    );
    const outcome = await session.preconnect(() =>
      this.auth.withAuthorizedOperation(() =>
        this.client.createTurnSession({ wireApi: "responses" }).resolveWebSocketTarget({
          api: "responses",
          path: this.resolvePath("/responses"),
          headers,
        })));
    if (outcome === "failed" && !this.webSocketDisposed) {
      this.config.emitDiagnostic?.({
        cause: "openai_websocket_preconnect_failed",
        message: JSON.stringify({ provider: this.name, ...session.stats }),
      });
    }
  }

  /**
   * Start a streamed Responses call on the session's socket (the WebSocket
   * transport of the `openai` provider). Returns nothing when the
   * call goes over HTTP instead, with the same body: the transport is off,
   * the socket is carrying another response, or it could not connect or
   * start this one. An `error` frame before the first response event is a
   * refusal, so nothing was generated and HTTP is still the only attempt
   * that can generate. A socket that died after the frame was sent may have
   * run the request, so a single-attempt call reports that instead.
   */
  private async beginWebSocketResponse(
    request: Record<string, unknown>,
    headers: Readonly<Record<string, string>> | undefined,
    timeoutMs: number | undefined,
    options: LLMChatOptions | undefined,
  ): Promise<ResponsesWebSocketTurn | undefined> {
    if (this.responsesTransportFor(options?.lightSession === true) !== "websocket") return undefined;
    // A header that belongs to one request (the managed idempotency key)
    // cannot ride a socket whose upgrade request was sent earlier.
    if (headers !== undefined && Object.keys(headers).length > 0) return undefined;
    const { module, session } = await this.ensureWebSocket();
    if (!session.available) return undefined;
    const writeBehind = currentSessionWriteBehind();
    writeBehind?.assertHealthy();
    let turn: ResponsesWebSocketTurn;
    try {
      turn = await session.begin({
        target: () => this.client.createTurnSession({ wireApi: "responses" }).resolveWebSocketTarget({
          api: "responses",
          path: this.resolvePath("/responses"),
          headers: withChatGptSessionHeader(headers, this.isChatGptBackend(), request),
        }),
        body: request,
        signal: options?.signal,
        idleTimeoutMs: normalizeTimeoutMs(timeoutMs) ?? resolveStreamIdleTimeoutMs(),
      });
    } catch (error) {
      if (!(error instanceof module.ResponsesWebSocketFallback)) {
        writeBehind?.finish();
        throw error;
      }
      if (this.name === "openai" && this.config.authMode === "oauth" && this.isChatGptBackend() &&
          (error.statusCode === 401 || (error.refused && inferErrorStatus(error.errorFrame) === 401))) {
        writeBehind?.finish();
        // The upgrade authenticated the entire socket with the rejected token.
        // The next admitted attempt must connect with the recovered credential.
        session.standDown();
        const failure = Object.assign(new Error(
          readNestedProviderMessage(error.errorFrame) ?? error.message,
        ), { status: 401, body: error.errorFrame });
        throw markLLMPreGenerationRejection(failure, this.name);
      }
      if (error.refused && error.errorFrame !== undefined && forbidsStreamRetry(error.errorFrame)) {
        // The service refused the request and forbade a retry. Resubmitting
        // over HTTP would be that retry: hand the frame to the event loop,
        // which ends the call as it does for the same event over SSE.
        writeBehind?.finish();
        const frame = error.errorFrame;
        return {
          incremental: false,
          events: async function* () {
            yield { data: frame };
          },
          cancel: () => undefined,
        };
      }
      this.reportWebSocketFallback(session, error.message);
      if (error.afterSend && !error.refused && options?.singleWireAttempt === true) {
        writeBehind?.finish();
        throw new LLMStreamTruncatedError(
          this.name,
          "WebSocket closed before the response started",
        );
      }
      return undefined;
    }
    // As after an accepted HTTP request: the previous tool step is complete.
    if (!(oneShotFastModeActive() && writeBehind?.oneShotBuffering)) {
      try {
        writeBehind?.finish();
      } catch (error) {
        // Nobody will read this response: stop it, as the HTTP path cancels its body.
        turn.cancel();
        throw error;
      }
    }
    return turn;
  }

  /**
   * Every call that left the socket for HTTP is a diagnostic. The two lasting
   * changes are told once each: the session staying on HTTP, and the session
   * sending the full input after a refused continuation.
   */
  private reportWebSocketFallback(session: ResponsesWebSocketSession, reason: string): void {
    this.config.emitDiagnostic?.({
      cause: "openai_websocket_fallback",
      message: JSON.stringify({ provider: this.name, reason, ...session.stats }),
    });
    const notices: Array<[boolean, string, string]> = [
      [session.httpOnlyForSession, "openai_websocket_unavailable",
        `${this.name} WebSocket transport could not start twice in a row (${reason}); this session continues over HTTP`],
      [session.fullInputOnly, "openai_websocket_full_input",
        `${this.name} refused a continuation over the WebSocket; this session now sends the full input on every call`],
    ];
    for (const [active, cause, message] of notices) {
      if (!active || this.webSocketNotices.has(cause)) continue;
      // A default try against another host that has no WebSocket mode is not news.
      if (cause === "openai_websocket_unavailable" && this.webSocketIsProbe()) continue;
      this.webSocketNotices.add(cause);
      this.config.emitWarning?.({ cause, message });
    }
  }

  private async streamResponses(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options: LLMChatOptions | undefined,
    timeoutMs: number | undefined,
    headers: Readonly<Record<string, string>> | undefined,
  ): Promise<LLMResponse> {
    const model = options?.model?.trim() || this.config.model;
    const requestOptions = {
      model,
      messages,
      tools: options?.tools ? [...options.tools] : this.config.tools ?? [],
      options,
      store: this.config.store,
      maxOutputTokens: this.resolveRequestMaxTokens(options),
      ...(this.isChatGptBackend() ? { chatgptBackend: true as const } : {}),
      ...this.reasoningReplayOptions(model, options),
      ...this.functionCallItemIdOptions(),
      ...this.responsesContractOptions(model),
    };
    assertProviderStructuredOutputCompatibility({
      providerName: this.name,
      model,
      structuredOutput: options?.structuredOutput,
      toolsRequested: requestOptions.tools.length > 0,
      api: "responses",
    });
    const request = {
      ...buildOpenAIResponsesRequest(requestOptions),
      stream: true,
    };
    let consecutiveFallbackFailures = 0;
    responseStreamAttempts: while (true) {
      let response: ProviderHttpStreamResponse | undefined;
      let events: AsyncIterable<OpenAISseEvent>;
      try {
        const webSocketTurn = await this.beginWebSocketResponse(request, headers, timeoutMs, options);
        if (webSocketTurn !== undefined) {
          // Socket frames are the SSE events, so one loop reads both.
          events = webSocketTurn.events();
        } else {
          response = await this.requestStream({
            api: "responses",
            headers: withChatGptSessionHeader(headers, this.isChatGptBackend(), request),
            path: this.resolvePath("/responses"),
            body: request,
            timeoutMs,
            signal: options?.signal,
            providerFallback: this.providerFallbackForModel(
              model,
              options?.singleWireAttempt,
            ),
            singleWireAttempt: options?.singleWireAttempt,
          });
          events = this.readSseEvents(response);
        }
      } catch (error) {
        if (isFallbackTriggeredError(error)) throw error;
        const fallbackDecision = this.evaluateConfiguredFallback(
          error,
          consecutiveFallbackFailures,
          model,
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
          continue responseStreamAttempts;
        }
        consecutiveFallbackFailures = 0;
        throw error;
      }

      let streamedContent = "";
      const streamedToolCalls = new Map<
        string,
        { id: string; name: string; arguments: string }
      >();
      const streamedFunctionItems: Record<string, unknown>[] = [];
      const bufferedFunctionSnapshots = new Map<string, string>();
      const streamedReasoningItems: Record<string, unknown>[] = [];
      let completedResponse: Record<string, unknown> | null = null;
      let hasResponseOutput = false;
      let retryDenied = response?.headers.get("x-retry-metadata") === "NO_MORE_RETRY";
      let overloadEvent: Record<string, unknown> | undefined;

      let reportedUsage: LLMResponse["usage"] | undefined;
      let reportedModel = model;
      try {
        for await (const event of events) {
          const eventType = event.event ?? String(event.data.type ?? "");
          const responseSnapshot = event.data.response;
          if ((eventType === "response.failed" || eventType === "response.completed" ||
               eventType === "response.incomplete") && responseSnapshot && typeof responseSnapshot === "object") {
            const payload = responseSnapshot as Record<string, unknown>;
            const usage = parseOpenAIResponsesUsage(payload);
            if (usage.availability === "reported") {
              reportedUsage = usage;
              if (typeof payload.model === "string") reportedModel = payload.model;
            }
          }
          const snapshotOutput = responseSnapshot && typeof responseSnapshot === "object"
            ? (responseSnapshot as Record<string, unknown>).output : undefined;
          // Failed responses can contain output only in their snapshot, without
          // any earlier deltas. Treat every nonempty output snapshot as partial.
          hasResponseOutput ||= eventType.startsWith("response.output_") ||
            eventType.startsWith("response.function_call") || eventType.startsWith("response.reasoning") ||
            eventType.startsWith("response.custom_tool_call") ||
            (Array.isArray(snapshotOutput) && snapshotOutput.length > 0);
          if (eventType === "error" && this.name === "openai") {
            retryDenied ||= forbidsStreamRetry(event.data);
            if (["server_is_overloaded", "server_error"].includes(readNestedProviderCode(event.data) ?? "")) {
              overloadEvent = event.data;
              const status = inferErrorStatus(event.data);
              const terminalClientStatus = status !== undefined && status >= 400 && status < 500 && status !== 429;
              // Do not let a subsequent transport drop turn a forbidden retry
              // into a generic truncation/network recovery.
              if (retryDenied || hasResponseOutput || terminalClientStatus) {
                throw mapOpenAIStreamError({
                  providerName: this.name,
                  errorBody: event.data,
                  fallbackMessage: OPENAI_STREAM_FAILED_MESSAGE,
                  responsesAttempt: { hasOutput: hasResponseOutput, retryDenied },
                });
              }
            }
          }

          if (eventType === "error" && this.name === "meta") {
            throw mapMetaStreamFailure(event.data, hasResponseOutput, OPENAI_STREAM_FAILED_MESSAGE);
          }

          if (eventType === "response.output_text.delta") {
            const delta =
              typeof event.data.delta === "string" ? event.data.delta : "";
            if (delta.length > 0) {
              streamedContent += delta;
              onChunk({ content: delta, done: false });
            }
            continue;
          }

          if (eventType === "response.output_item.done") {
            // A freeform (custom) apply_patch call is read as the function call AgenC runs.
            const issuedItem =
              event.data.item && typeof event.data.item === "object"
                ? (event.data.item as Record<string, unknown>)
                : undefined;
            const item = issuedItem !== undefined
              ? functionCallFromCustomToolCall(issuedItem, requestOptions.freeformApplyPatch)
              : undefined;
            if (
              item?.type === "reasoning" &&
              requestOptions.reasoningReplayProvider !== undefined
            ) {
              streamedReasoningItems.push(item);
            }
            if (item?.type === "function_call") {
              // A done item can still belong to an output-limited response.
              // Wait for the terminal status before validating or publishing it.
              streamedFunctionItems.push(item);
              // Keep the issued item id for the call's next appearance in history.
              this.functionCallItemIds.remember(this.name, itemIdRecord(issuedItem));
              const id = String(item.call_id ?? item.id ?? "").trim();
              const name = String(item.name ?? "").trim();
              const args = String(item.arguments ?? "");
              const snapshot = JSON.stringify([name, args]);
              if ((id || name || args.trim()) && bufferedFunctionSnapshots.get(id) !== snapshot) {
                bufferedFunctionSnapshots.set(id, snapshot);
                // Only signal new buffered output. Replayed items cannot reset
                // the watchdog, and unvalidated tool text stays inside the adapter.
                onChunk({ content: "", done: false, bufferedContentProgress: true });
              }
            }
            continue;
          }

          if (
            eventType === "response.completed" ||
            eventType === "response.incomplete"
          ) {
            completedResponse =
              event.data.response && typeof event.data.response === "object"
                ? (event.data.response as Record<string, unknown>)
                : null;
            break;
          }

          if (eventType === "response.failed") {
            const failedResponse =
              event.data.response && typeof event.data.response === "object"
                ? (event.data.response as Record<string, unknown>)
                : {};
            const failedError =
              failedResponse.error && typeof failedResponse.error === "object"
                ? (failedResponse.error as Record<string, unknown>)
                : undefined;
            const eventError =
              event.data.error && typeof event.data.error === "object"
                ? (event.data.error as Record<string, unknown>)
                : undefined;
            const message =
              typeof failedError?.message === "string"
                ? String(failedError.message)
                : typeof eventError?.message === "string"
                  ? String(eventError.message)
                  : OPENAI_STREAM_FAILED_MESSAGE;
            const errorBody = failedError ?? eventError ?? failedResponse;
            const streamError = this.name === "meta"
              ? mapMetaStreamFailure(errorBody, hasResponseOutput, message)
              : mapOpenAIStreamError({
                providerName: this.name,
                errorBody,
                fallbackMessage: message,
                responsesAttempt: {
                  hasOutput: hasResponseOutput, retryDenied,
                  status: inferErrorStatus(overloadEvent),
                },
              });
            if (!(streamError instanceof LLMStreamRetryDeniedError) &&
              !isProviderFundsFailure(this.name, streamError) &&
              streamedContent.length === 0 && streamedToolCalls.size === 0) {
              const fallbackDecision = this.evaluateConfiguredFallback(
                openAIStreamFallbackCandidate(errorBody, message),
                consecutiveFallbackFailures,
                model,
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
                continue responseStreamAttempts;
              }
            }
            consecutiveFallbackFailures = 0;
            throw streamError;
          }
        }

        if (!completedResponse) {
          if (overloadEvent !== undefined) {
            throw mapOpenAIStreamError({
              providerName: this.name,
              errorBody: overloadEvent,
              fallbackMessage: OPENAI_STREAM_FAILED_MESSAGE,
              responsesAttempt: { hasOutput: hasResponseOutput, retryDenied },
            });
          }
          throw new LLMStreamTruncatedError(
            this.name,
            "Stream closed without a response.completed payload",
          );
        }

      } catch (error) {
        if (reportedUsage === undefined) throw error;
        // Accepted-stream failure is not a rejection. Retain billable reasoning
        // even if no visible text was emitted, and preserve the recovery error.
        const toolCalls = Array.from(streamedToolCalls.values());
        onChunk({ content: "", done: true, ...(toolCalls.length > 0 ? { toolCalls } : {}) });
        return {
          content: streamedContent, toolCalls,
          ...extractOpenAIReasoningReplay(streamedReasoningItems, requestOptions),
          usage: reportedUsage, model: reportedModel, finishReason: "error", partial: true,
          error: error instanceof Error ? error : new LLMProviderError(this.name, String(error)),
        };
      }

      if (completedResponse.status === "completed" || completedResponse.status === undefined) {
        for (const item of streamedFunctionItems) {
          let toolCall: LLMToolCall;
          try {
            toolCall = validateProviderToolCallOrThrow(
              this.name,
              {
                id: String(item.call_id ?? item.id ?? "").trim(),
                // Streaming-path decode (mirrors the non-streaming
                // path in `parseOpenAIResponsesResponse`). Without
                // this, mid-stream `onChunk(toolCalls)` carries the
                // wire-form `mcp__server__tool` straight into the
                // dispatcher, which keys on the dotted internal form
                // and reports a silent dispatch miss.
                name: decodeMcpToolNameFromWire(
                  String(item.name ?? "").trim(),
                  advertisedResponsesToolNames(requestOptions),
                ),
                arguments: String(item.arguments ?? "{}"),
              },
              OPENAI_RESPONSES_INVALID_FUNCTION_CALL_MESSAGE,
            );
          } catch (validationError) {
            // A single malformed function_call must not discard output
            // already forwarded to the consumer. When nothing has been
            // emitted yet, rethrow so the outer fallback/retry path can
            // act; otherwise surface a partial response (mirrors the
            // Anthropic adapter's partial-recovery and the in-stream
            // `response.failed` branch below).
            if (
              streamedContent.length === 0 &&
              streamedToolCalls.size === 0
            ) {
              throw validationError;
            }
            const partialError =
              validationError instanceof Error
                ? validationError
                : new LLMProviderError(
                  this.name,
                  OPENAI_RESPONSES_INVALID_FUNCTION_CALL_MESSAGE,
                );
            const recoveredToolCalls = Array.from(streamedToolCalls.values());
            onChunk({
              content: "",
              done: true,
              ...(recoveredToolCalls.length > 0
                ? { toolCalls: recoveredToolCalls }
                : {}),
            });
            return {
              content: streamedContent,
              toolCalls: recoveredToolCalls,
              usage: reportedUsage ?? coerceUsage({}),
              model,
              finishReason: "error",
              error: partialError,
              partial: true,
            };
          }
          streamedToolCalls.set(toolCall.id, toolCall);
          onChunk({ content: "", done: false, toolCalls: [toolCall] });
        }
      }
      const issuedOutput = Array.isArray(completedResponse.output)
        ? completedResponse.output as Record<string, unknown>[] : [];
      this.functionCallItemIds.rememberAll(this.name, issuedOutput.map(itemIdRecord));
      const terminalOutput = functionCallsFromCustomToolCalls(issuedOutput, requestOptions.freeformApplyPatch);
      // Some Responses backends omit streamed items in the terminal payload.
      // Preserve their identities for recovery as well as completed calls.
      const responseWithStreamedCalls = {
        ...completedResponse,
        output: terminalOutput.some(item => item.type === "function_call")
          ? terminalOutput : [...terminalOutput, ...streamedFunctionItems],
      };

      const parsed = withStreamingMetrics(
        parseOpenAIResponsesResponse(
          model,
          responseWithStreamedCalls,
          requestOptions,
        ),
      );
      const toolCalls =
        parsed.toolCalls.length > 0
          ? parsed.toolCalls
          : Array.from(streamedToolCalls.values());
      const finalResponse: LLMResponse = {
        ...parsed,
        // The ChatGPT backend completes with an empty `output`, so its
        // reasoning comes from the items streamed before completion.
        ...(parsed.providerReasoningContent === undefined
          ? extractOpenAIReasoningReplay(streamedReasoningItems, requestOptions)
          : {}),
        content: parsed.content.length > 0 ? parsed.content : streamedContent,
        toolCalls,
        finishReason:
          toolCalls.length > 0 && parsed.finishReason === "stop"
            ? "tool_calls"
            : parsed.finishReason,
      };
      onChunk({
        content: "",
        done: true,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      return finalResponse;
    }
  }

  private async streamChatCompletions(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options: LLMChatOptions | undefined,
    timeoutMs: number | undefined,
    headers: Readonly<Record<string, string>> | undefined,
  ): Promise<LLMResponse> {
    const requestModel = options?.model?.trim() || this.config.model;
    const streamCapabilityHints = this.chatCapabilityHints(requestModel);
    const requestOptions = {
      model: requestModel,
      messages,
      tools: options?.tools ? [...options.tools] : this.config.tools ?? [],
      options,
      maxTokens: this.resolveRequestMaxTokens(options),
      maxTokenField: this.resolveChatCompletionsMaxTokenField(requestModel),
      providerCapabilityHints: streamCapabilityHints,
      toolCallIdNamespace: headers?.["Idempotency-Key"],
    };
    assertProviderStructuredOutputCompatibility({
      providerName: this.name,
      model: requestModel,
      structuredOutput: options?.structuredOutput,
      toolsRequested: requestOptions.tools.length > 0,
      api: "chat_completions",
    });
    // Gate `stream_options.include_usage` on the same per-provider
    // capability matrix that buildChatCompletionsRequest consults.
    // Some local openai-compat servers (older Ollama versions, custom
    // proxies) reject unknown `stream_options` keys and tear down the
    // SSE stream — strip the field for those providers up-front.
    const preparedRequest = this.prepareChatCompletionsRequest(requestOptions);
    const request = {
      ...preparedRequest,
      stream: true,
      ...(streamCapabilityHints.streamsToolCalls === true &&
      Array.isArray(preparedRequest.tools) &&
      preparedRequest.tools.length > 0
        ? { tool_stream: true }
        : {}),
      ...(streamCapabilityHints.acceptsStreamUsage !== false
        ? { stream_options: { include_usage: true } }
        : {}),
    };
    if (streamCapabilityHints.imageInputContract === "kimi_global") {
      // The streaming decorations are part of Moonshot's 100 MB request
      // limit too; checking only the pre-stream body can admit an oversized
      // final payload by a few bytes at the boundary.
      assertKimiRequestPayloadSize(request);
    }
    let consecutiveFallbackFailures = 0;
    chatStreamAttempts: while (true) {
      let response: ProviderHttpStreamResponse;
      try {
        response = await this.requestStream({
          api: "chat_completions",
          headers: withPromptCacheKeyHeaders(headers, streamCapabilityHints, request),
          path: this.resolvePath("/chat/completions"),
          body: request,
          timeoutMs,
          signal: options?.signal,
          providerFallback: this.providerFallbackForModel(
            requestModel,
            options?.singleWireAttempt,
          ),
          singleWireAttempt: options?.singleWireAttempt,
        });
      } catch (error) {
        if (isFallbackTriggeredError(error)) throw error;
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
          continue chatStreamAttempts;
        }
        consecutiveFallbackFailures = 0;
        throw error;
      }

      let content = "";
      // Compatible reasoning models stream provider-owned thinking separately
      // from `delta.content`. Most use `reasoning_content`; Cerebras uses
      // `reasoning`. Preserve either as an explicit hidden thinking channel;
      // neither may become canonical assistant content.
      let reasoningContent = "";
      let discardedReasoningContent = false;
      let conflictingReasoningModel = false;
      // Others (MiniMax M3, Qwen3, Kimi K2 templates) inline the
      // chain-of-thought in `delta.content` behind think markers; the
      // filter reroutes those spans to the same hidden channel so the
      // transcript never shows literal tags.
      const thinkFilter = new ThinkTagStreamFilter();
      let model = requestModel;
      let finishReason: LLMResponse["finishReason"] = "stop";
      let sawFinishReason = false;
      let sawDone = false;
      let endedWithUnterminatedEvent = false;
      let unterminatedFragmentNamesToolCalls = false;
      const rawFinishReasons = new Set<string>();
      let usage: Record<string, unknown> = {};
      let sawTerminalUsage = false;
      let recoveredReadFailure = false;
      let servedServiceTier: unknown;
      // Gateway reasoning items (OpenRouter, Venice) and Venice's per-call charge.
      const reasoningDetails = streamCapabilityHints.replaysReasoningDetails === true
        ? new ReasoningDetailsAccumulator()
        : undefined;
      const deepSeekWeb = options?.deepSeekAppTools === true && supportsDeepSeekAppTools(this.name, requestModel)
        ? new DeepSeekWebStream() : undefined;
      let deepSeekStreamError: Error | undefined;
      let topLevelCost: unknown;
      const toolCallAccumulator = new Map<
        number,
        { id: string; name: string; arguments: string }
      >();
      const toolArgumentProgress = new Map<number, ToolArgumentProgress>();
      // Provider index -> accumulator slot. MiniMax models on Ollama Cloud
      // stream parallel calls that all carry index 0 and distinct ids; a new
      // id at an index already holding a call starts a new call.
      const toolCallSlotByIndex = new Map<number, number>();
      let nextToolCallSlot = 0;

      for await (const event of this.readSseEvents(
        response,
        () => { sawDone = true; },
        (fragment) => {
          endedWithUnterminatedEvent = true;
          unterminatedFragmentNamesToolCalls = fragment.includes('"tool_calls"');
        },
        (error) => {
          // A completed generation survives a lost connection just as it
          // survives clean EOF. Cancellation and non-transport failures still
          // win, and the normal terminal/tool validation below still runs.
          const transportFailure = transportFailureOf(error);
          const recoverableReadFailure = transportFailure?.category === "connection_lost" ||
            (transportFailure === undefined && errorCode(error) === "UND_ERR_RES_CONTENT_LENGTH_MISMATCH");
          if (!sawFinishReason || options?.signal?.aborted || isAbortLikeError(error) ||
              !recoverableReadFailure) return false;
          recoveredReadFailure = true;
          return true;
        },
      )) {
        const chunk = event.data;
        if (chunk.error && typeof chunk.error === "object") {
          const streamError = mapOpenAIStreamError({
            providerName: this.name,
            errorBody: chunk.error,
            fallbackMessage: OPENAI_STREAM_FAILED_MESSAGE,
          });
          const terminalUsage = this.name === "deepseek" && sawTerminalUsage ? deepSeekErrorUsage(usage) : undefined;
          const errorUsage = this.name === "deepseek" ? deepSeekErrorUsage(chunk.usage) : undefined;
          const billed = errorUsage !== undefined || terminalUsage !== undefined;
          const fallback = !isProviderFundsFailure(this.name, streamError) &&
            content.length === 0 && toolCallAccumulator.size === 0
            ? this.evaluateConfiguredFallback(
                openAIStreamFallbackCandidate(chunk.error, OPENAI_STREAM_FAILED_MESSAGE),
                consecutiveFallbackFailures, requestModel, billed,
              )
            : null;
          if (billed) {
            // Settle this attempt first. Only the turn loop can admit a new call.
            usage = { ...terminalUsage, ...errorUsage };
            sawTerminalUsage = true;
            sawFinishReason = true;
            rawFinishReasons.clear();
            rawFinishReasons.add("error");
            finishReason = "error";
            deepSeekStreamError = fallback?.kind === "trigger" ? fallback.error : streamError;
            break;
          }
          if (options?.singleWireAttempt !== true && fallback?.kind === "wait" &&
              await this.waitForConfiguredFallbackRetry(fallback, options?.signal)) {
            consecutiveFallbackFailures = fallback.consecutiveFailures;
            continue chatStreamAttempts;
          }
          consecutiveFallbackFailures = 0;
          throw streamError;
        }

        if (chunk.model !== undefined &&
            (typeof chunk.model !== "string" ||
              chunk.model.trim().toLowerCase() !== requestModel.trim().toLowerCase())) {
          conflictingReasoningModel = true;
        }
        if (typeof chunk.model === "string" && chunk.model.length > 0) {
          model = chunk.model;
        }
        if (chunk.usage && typeof chunk.usage === "object") {
          usage = chunk.usage as Record<string, unknown>;
        }
        if (typeof chunk.service_tier === "string") {
          servedServiceTier = chunk.service_tier;
        }
        if (streamCapabilityHints.reportsTopLevelCost === true &&
            chunk.cost !== null && typeof chunk.cost === "object") {
          topLevelCost = chunk.cost;
        }

        const choices = Array.isArray(chunk.choices)
          ? (chunk.choices as Array<Record<string, unknown>>)
          : [];
        const hasTerminalChoice = sawFinishReason ||
          choices.some(choice => typeof choice.finish_reason === "string");
        if (chunk.usage && typeof chunk.usage === "object") {
          sawTerminalUsage = hasTerminalChoice;
        }
        if (this.name === "kimi") {
          const nestedUsage = choices.find((choice) =>
            choice.usage &&
            typeof choice.usage === "object" &&
            !Array.isArray(choice.usage)
          )?.usage;
          if (nestedUsage && typeof nestedUsage === "object") {
            // Kimi's streaming contract puts authoritative usage on the
            // terminal choice. If a compatibility proxy also supplies
            // top-level usage, the provider-native nested values win.
            usage = {
              ...usage,
              ...(nestedUsage as Record<string, unknown>),
            };
            sawTerminalUsage = hasTerminalChoice;
          }
        }
        for (const choice of choices) {
          const delta =
            choice.delta && typeof choice.delta === "object"
              ? (choice.delta as Record<string, unknown>)
              : {};
          const serverProgress = deepSeekWeb?.push(choice, delta);
          if (serverProgress !== undefined) onChunk({ content: serverProgress, done: false });
          else if (deepSeekWeb !== undefined && choice.server_tool_event !== undefined) {
            onChunk({ content: "", done: false, bufferedContentProgress: true });
          }
          const contentDelta = typeof delta.content === "string" ? delta.content
            : streamCapabilityHints.usesThinkingContentBlocks === true && Array.isArray(delta.content)
              ? assistantTextFromContentBlocks(delta.content) : "";
          if (contentDelta.length > 0) {
            const split = thinkFilter.push(contentDelta);
            if (split.text.length > 0) {
              content += split.text;
              onChunk({ content: split.text, done: false });
            }
            if (split.reasoning.length > 0) {
              reasoningContent += split.reasoning;
              onChunk({
                content: "",
                done: false,
                reasoningSummaryDelta: {
                  delta: split.reasoning,
                  summaryIndex:
                    typeof choice.index === "number" ? choice.index : 0,
                },
              });
            }
            if (split.text.length === 0 && split.reasoning.length === 0) {
              // Held in the filter's marker buffer — still authoritative
              // wire progress, same as an empty well-formed delta.
              onChunk({ content: "", done: false });
            }
          }
          const primaryReasoningDelta =
            streamCapabilityHints.reasoningContentField === "reasoning"
              ? delta.reasoning
              : delta.reasoning_content;
          const fallbackReasoningField = streamCapabilityHints.reasoningContentFallbackField;
          const reasoningDelta = primaryReasoningDelta ??
            (fallbackReasoningField !== undefined ? delta[fallbackReasoningField] : undefined) ??
            (streamCapabilityHints.usesThinkingContentBlocks === true && Array.isArray(delta.content)
              ? thinkingTextFromContentBlocks(delta.content) : undefined);
          if (reasoningDelta !== undefined && reasoningDelta !== null &&
              typeof reasoningDelta !== "string") {
            discardedReasoningContent = true;
          }
          if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
            reasoningContent += reasoningDelta;
            onChunk({
              content: "",
              done: false,
              reasoningSummaryDelta: {
                delta: reasoningDelta,
                summaryIndex:
                  typeof choice.index === "number" ? choice.index : 0,
              },
            });
          }

          reasoningDetails?.push(delta.reasoning_details);

          const deltaToolCalls = Array.isArray(delta.tool_calls)
            ? (delta.tool_calls as Array<Record<string, unknown>>)
            : [];
          for (const toolCall of deltaToolCalls) {
            const incomingId =
              typeof toolCall.id === "string" && toolCall.id.length > 0
                ? toolCall.id
                : undefined;
            let index =
              typeof toolCall.index === "number"
                ? toolCallSlotByIndex.get(toolCall.index)
                : undefined;
            if (
              index !== undefined &&
              incomingId !== undefined &&
              (toolCallAccumulator.get(index)?.id ?? "") !== "" &&
              toolCallAccumulator.get(index)?.id !== incomingId
            ) {
              index = undefined;
            }
            if (index === undefined) {
              index = nextToolCallSlot;
              nextToolCallSlot += 1;
              if (typeof toolCall.index === "number") {
                toolCallSlotByIndex.set(toolCall.index, index);
              }
            }
            const fn =
              toolCall.function && typeof toolCall.function === "object"
                ? (toolCall.function as Record<string, unknown>)
                : {};
            const existing = toolCallAccumulator.get(index) ?? {
              id: "",
              name: "",
              arguments: "",
            };
            let bufferedToolProgress = false;
            if (typeof toolCall.id === "string" && toolCall.id.length > 0) {
              bufferedToolProgress ||= existing.id !== toolCall.id;
              existing.id = toolCall.id;
            }
            if (typeof fn.name === "string" && fn.name.length > 0) {
              bufferedToolProgress ||= existing.name !== fn.name;
              existing.name = fn.name;
            }
            if (fn.arguments !== undefined && fn.arguments !== null) {
              const argumentDelta = serializeProviderToolArguments(
                fn.arguments,
              );
              if (argumentDelta.length > 0) {
                const progress = toolArgumentProgress.get(index) ?? new ToolArgumentProgress();
                progress.push(argumentDelta, this.name);
                toolArgumentProgress.set(index, progress);
                existing.arguments += argumentDelta;
                bufferedToolProgress ||= argumentDelta.trim().length > 0;
              }
            }
            toolCallAccumulator.set(index, existing);
            if (bufferedToolProgress) {
              // Keep slow tool generation alive without exposing an executable
              // call before the complete stream has passed validation.
              onChunk({ content: "", done: false, bufferedContentProgress: true });
            }
          }

          if (typeof choice.finish_reason === "string") {
            if (
              streamCapabilityHints.allowedFinishReasons !== undefined &&
              !streamCapabilityHints.allowedFinishReasons.has(
                choice.finish_reason,
              )
            ) {
              throw new LLMInvalidResponseError(
                this.name,
                toolCallAccumulator.size > 0
                  ? `Streamed tool calls arrived without finish_reason=tool_calls; received unsupported finish_reason ${JSON.stringify(choice.finish_reason)}`
                  : `Unsupported finish_reason ${JSON.stringify(choice.finish_reason)}`,
              );
            }
            sawFinishReason = true;
            rawFinishReasons.add(choice.finish_reason);
            if (
              streamCapabilityHints
                .rejectsContextWindowExceededFinishReason === true &&
              choice.finish_reason === "model_context_window_exceeded"
            ) {
              throw new LLMContextWindowExceededError(
                this.name,
                "The model reported model_context_window_exceeded",
              );
            }
            finishReason = isDeepSeekInterruption(this.name, choice.finish_reason)
              ? "error" : normalizeFinishReason(choice.finish_reason);
          }
        }
      }

      const missingStrictTerminal =
        requiresStrictChatCompletionsSse(this.name) &&
        !sawFinishReason &&
        !sawDone;
      const missingCompatibleTerminal =
        !requiresStrictChatCompletionsSse(this.name) &&
        streamCapabilityHints.acceptsCleanEofAsTerminal !== true &&
        !sawFinishReason &&
        !sawDone;
      if (missingStrictTerminal || missingCompatibleTerminal) {
        // EOF before either terminal signal is a cut stream, including
        // buffered tool fragments. Chat-completions calls are not published
        // until validation below, so incomplete arguments cannot execute.
        // An explicit terminal with invalid contents still fails validation.
        throw new LLMStreamTruncatedError(
          this.name,
          missingCompatibleTerminalMessage(
            this.name,
            endedWithUnterminatedEvent,
            missingCompatibleTerminal,
          ),
        );
      }
      if (
        endedWithUnterminatedEvent &&
        (requiresStrictChatCompletionsSse(this.name) ||
          unterminatedFragmentNamesToolCalls)
      ) {
        throw new LLMInvalidResponseError(
          this.name,
          `${strictSseProviderLabel(this.name)} SSE stream ended with an unterminated event`,
        );
      }
      // A single `length` finish is the documented output-limit cutoff. Its
      // unfinished tool calls are dropped below and never dispatched; the turn
      // then takes max-output recovery. Failing the response instead ended a
      // DeepSeek subagent whose Write call ran into its 64k output cap.
      const cutOffByOutputLimit =
        rawFinishReasons.size === 1 && rawFinishReasons.has("length");
      if (
        sawDone &&
        !sawFinishReason &&
        toolCallAccumulator.size > 0 &&
        streamCapabilityHints.requiresExplicitFinishReason !== true
      ) {
        throw new LLMInvalidResponseError(
          this.name,
          "Streamed tool calls arrived without finish_reason=tool_calls",
        );
      }
      if (
        streamCapabilityHints.requiresExplicitFinishReason === true &&
        (!sawFinishReason ||
          rawFinishReasons.size > 1 ||
          (toolCallAccumulator.size > 0 &&
            !cutOffByOutputLimit &&
            deepSeekStreamError === undefined &&
            !isDeepSeekInterruption(this.name, rawFinishReasons.values().next().value) &&
            (streamCapabilityHints.rejectsPartialToolCalls === true ||
              finishReason === "stop" ||
              finishReason === "tool_calls") &&
            (rawFinishReasons.size !== 1 ||
              !rawFinishReasons.has("tool_calls"))))
      ) {
        throw new LLMInvalidResponseError(
          this.name,
          rawFinishReasons.size > 1
            ? "Stream emitted conflicting finish_reason values"
            : toolCallAccumulator.size > 0 &&
                (streamCapabilityHints.rejectsPartialToolCalls === true ||
                  finishReason === "stop" ||
                  finishReason === "tool_calls")
            ? `Streamed tool calls arrived without finish_reason=tool_calls (${
              sawFinishReason
                ? `received ${JSON.stringify([...rawFinishReasons][0])}`
                : "no finish_reason"
            })`
            : "Stream closed without an explicit finish_reason",
        );
      }

      // The stream can end while the filter still holds an unresolved
      // marker prefix (or a think block the model never closed). Drain
      // it to the channel its state says it belongs to.
      const filterTail = thinkFilter.flush();
      if (filterTail.text.length > 0) {
        content += filterTail.text;
        onChunk({ content: filterTail.text, done: false });
      }
      if (filterTail.reasoning.length > 0) {
        reasoningContent += filterTail.reasoning;
        onChunk({
          content: "",
          done: false,
          reasoningSummaryDelta: {
            delta: filterTail.reasoning,
            summaryIndex: 0,
          },
        });
      }

      const includeToolCalls =
        finishReason === "stop" || finishReason === "tool_calls";
      let toolCallRecovery: LLMResponse["toolCallRecovery"];
      const toolCalls = includeToolCalls
        ? Array.from(toolCallAccumulator.values()).flatMap((toolCall) => {
          const validation = validateToolCallDetailed(toolCall);
          // Admit correction only for a solitary, advertised native call.
          // A conversational preamble does not make its arguments valid.
          // Never expose the rejected arguments as an executable tool call.
          if (validation.failure?.code === "invalid_json" &&
              toolCallAccumulator.size === 1 && finishReason === "tool_calls" &&
              toolCall.name.length <= 256 && /^[A-Za-z0-9_.:-]+$/.test(toolCall.name) &&
              requestOptions.tools.some(tool => tool.function.name === toolCall.name)) {
            toolCallRecovery = { source: "native", reason: "invalid_arguments",
              toolName: toolCall.name, message: "Tool call arguments are not valid JSON." };
            return [];
          }
          return [validateProviderToolCallOrThrow(
            this.name,
            toolCall,
            OPENAI_CHAT_COMPLETIONS_INVALID_TOOL_CALL_MESSAGE,
          )];
        })
        // The wire parser retains only identities at length, never arguments
        // or executable calls. Recovery must know a handoff was interrupted.
        : finishReason === "length" ? Array.from(toolCallAccumulator.values()) : [];
      const parsed = withStreamingMetrics(
        parseChatCompletionsResponse(
          requestModel,
          {
            model,
            choices: [
              {
                message: {
                  role: "assistant",
                  // An explicit string, including the empty string, prevents
                  // the generic non-streaming parser from promoting
                  // `reasoning_content` into visible assistant output.
                  content,
                  ...(reasoningContent.length > 0
                    ? {
                        [streamCapabilityHints.reasoningContentField ??
                        "reasoning_content"]: reasoningContent,
                      }
                    : {}),
                  ...(deepSeekWeb?.messageFields() ?? {}),
                  ...(deepSeekWeb !== undefined && finishReason === "content_filter"
                    ? { content: "", reasoning_content: "", annotations: [] } : {}),
                  ...(reasoningDetails !== undefined && reasoningDetails.size > 0
                    ? { reasoning_details: reasoningDetails.items() }
                    : {}),
                  ...(toolCalls.length > 0
                    ? {
                      tool_calls: toolCalls.map((toolCall) => ({
                        id: toolCall.id,
                        type: "function",
                        function: {
                          name: toolCall.name,
                          arguments:
                            toolCall.arguments.length > 0
                              ? toolCall.arguments
                              : "{}",
                        },
                      })),
                    }
                    : {}),
                },
                finish_reason:
                  streamCapabilityHints.requiresExplicitFinishReason === true &&
                    rawFinishReasons.size === 1
                  ? rawFinishReasons.values().next().value
                  : finishReason === "tool_calls"
                    ? "tool_calls"
                    : finishReason === "length"
                      ? "length"
                      : finishReason === "content_filter"
                        ? "content_filter"
                        : finishReason === "error"
                          ? "error"
                          : "stop",
              },
            ],
            usage,
            ...(topLevelCost !== undefined ? { cost: topLevelCost } : {}),
            ...(servedServiceTier !== undefined
              ? { service_tier: servedServiceTier }
              : {}),
          },
          requestOptions,
          { discardedReasoningContent, conflictingReasoningModel, responseHeaders: response.headers },
        ),
      );
      onChunk({
        content: "",
        done: true,
        ...(includeToolCalls && parsed.toolCalls.length > 0
          ? { toolCalls: parsed.toolCalls }
          : {}),
      });
      const finalFields = {
        ...(deepSeekStreamError !== undefined ? { error: deepSeekStreamError } : {}),
        // Interim counters are useful observations, but a reset can lose the
        // final usage trailer. Never settle the reservation from those counts.
        ...(recoveredReadFailure && !sawTerminalUsage ? { usage: {
          ...parsed.usage, availability: "unknown" as const, provenance: "synthetic" as const,
        } } : {}),
        ...(toolCallRecovery === undefined ? {} : { toolCallRecovery }),
        ...(reasoningContent.length > 0 && !(deepSeekWeb !== undefined && finishReason === "content_filter")
          ? {
            thinking: Object.freeze([
              Object.freeze({
                text: reasoningContent,
                redacted: false,
                kind: "reasoning_summary" as const,
              }),
            ]),
          }
          : {}),
      };
      return oneShotFastModeActive() ? Object.assign(parsed, finalFields) : { ...parsed, ...finalFields };
    }
  }

  private async *readSseEvents(
    response: ProviderHttpStreamResponse,
    onDone?: () => void,
    onUnterminatedEnd?: (fragment: string) => void,
    recoverReadFailure?: (error: unknown) => boolean,
  ): AsyncGenerator<OpenAISseEvent> {
    const decoder = new TextDecoder();
    let buffer = "";
    const iterator = response[Symbol.asyncIterator]();
    let iteratorSettled = false;
    let primaryFailure = false;
    try {
      for (;;) {
        let next: IteratorResult<ProviderHttpStreamChunk>;
        try {
          next = await iterator.next();
        } catch (error) {
          // Like for-await, a rejected next() does not close the iterator.
          // The transport owns cleanup of its failed read.
          iteratorSettled = true;
          // Catch only the wire read: parser, provider-event and consumer
          // callback errors must never become successful completions.
          if (recoverReadFailure?.(error) === true) break;
          throw error;
        }
        if (next.done) {
          iteratorSettled = true;
          break;
        }
        buffer += decoder.decode(next.value.value, { stream: true });
        const parsed = parseSSEFrames(buffer, this.name);
        buffer = parsed.remaining;
        const batch = decodeOpenAISseEventBatch(
          parsed.frames,
          this.name,
        );
        for (const event of batch.events) yield event;
        if (batch.done) {
          onDone?.();
          return;
        }
      }
    } catch (error) {
      primaryFailure = true;
      throw error;
    } finally {
      if (!iteratorSettled) {
        if (primaryFailure) {
          // AsyncIteratorClose must not replace a parser failure with a
          // secondary close failure. Early successful exit still reports it.
          try { await iterator.return?.(); } catch { /* Preserve the primary error. */ }
        } else {
          await iterator.return?.();
        }
      }
    }

    buffer += decoder.decode();
    const parsed = parseSSEFrames(buffer, this.name);
    const batch = decodeOpenAISseEventBatch(parsed.frames, this.name);
    for (const event of batch.events) yield event;
    if (batch.done) {
      onDone?.();
      return;
    }
    if (parsed.remaining.trim().length === 0) return;
    if (!requiresStrictChatCompletionsSse(this.name)) {
      const flushed = flushCompatibleSseRemainder(parsed.remaining, this.name);
      switch (flushed.kind) {
        case "comment":
          return;
        case "done":
          onDone?.();
          return;
        case "event":
          yield flushed.event;
          return;
        case "unparsed":
          break;
        default: {
          const exhaustive: never = flushed;
          throw new Error(`Unhandled SSE remainder: ${JSON.stringify(exhaustive)}`);
        }
      }
    }
    if (
      requiresStrictChatCompletionsSse(this.name) ||
      parsed.remaining.includes('"tool_calls"')
    ) {
      // A cut tool_calls fragment is still a malformed stream. Strict
      // providers keep main's unterminated-event check unchanged.
      if (onUnterminatedEnd !== undefined) {
        onUnterminatedEnd(parsed.remaining);
        return;
      }
      throw new LLMStreamTruncatedError(
        this.name,
        `${strictSseProviderLabel(this.name)} SSE stream ended with an unterminated event`,
      );
    }
  }

  private initialHttpRejection(
    error: unknown,
    singleWireAttempt: boolean | undefined,
  ): unknown {
    // Managed admission has its own authenticated request-bound evidence.
    // Keep the raw transport error for existing auth/fallback classification.
    if (isInitialProviderHttpRejection(error) && !this.config.managedRequestId) {
      markLLMInitialHttpRejection(error, this.name, error.status, singleWireAttempt);
      // OpenRouter refused while routing, before it chose an endpoint (no
      // endpoint meets the data or parameter policy): nothing ran, so admission can
      // release the reservation at zero instead of holding it as unknown.
      if (singleWireAttempt === true && readOpenRouterRoutingRefusal({
        providerName: this.name,
        status: error.status,
        message: error.message,
        body: error.body,
      }) !== undefined) {
        markLLMPreGenerationRejection(error, this.name);
      }
    }
    return error;
  }

  /** Select by the effective request model, leaving other providers untouched. */
  private transportOptions(model: unknown): { readonly fetchImpl?: typeof fetch } {
    return this.name === "meta" && typeof model === "string" && isRegisteredMetaChatModel(model)
      ? { fetchImpl: transportSilenceFetch(this.config.fetchImpl) }
      : {};
  }

  private async requestStream(args: {
    readonly api: "responses" | "chat_completions";
    readonly path: string;
    readonly body: Record<string, unknown>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly providerFallback?: OpenAIProviderConfig["providerFallback"];
    readonly singleWireAttempt?: boolean;
  }): Promise<ProviderHttpStreamResponse> {
    const session = this.client.createTurnSession({
      wireApi: args.api,
      ...this.transportOptions(args.body.model),
    });
    return await session.requestStream({
      api: args.api,
      path: args.path,
      method: "POST",
      headers: { accept: "text/event-stream", ...args.headers },
      body: args.body,
      timeoutMs: normalizeTimeoutMs(args.timeoutMs),
      signal: args.signal,
      providerFallback: args.providerFallback,
      singleWireAttempt: args.singleWireAttempt,
      // Provider SSE streams do not expose resumable cursors; keep the
      // shared session contract but preserve single-attempt stream semantics.
      retryBudget: { maxRetries: 0 },
    }).catch(error => {
      throw this.initialHttpRejection(error, args.singleWireAttempt);
    });
  }

  private resolvePath(path: string): string {
    const basePath = this.config.basePath?.trim().replace(/\/+$/u, "");
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    if (!basePath || basePath === "/") {
      return normalizedPath;
    }
    return `${basePath}${normalizedPath}`;
  }
}

function chatGptModelOutputBound(model: string): { modelMaximumOutputTokens?: number } {
  const documented = resolveModelCatalogMetadata({ provider: "openai", model })?.maxOutputTokens;
  return documented !== undefined && Number.isSafeInteger(documented) && documented > 0
    ? { modelMaximumOutputTokens: documented }
    : {};
}
