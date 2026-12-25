/**
 * LLM-specific error types for @tetsuo-ai/runtime
 *
 * @module
 */

import { RuntimeError, RuntimeErrorCodes } from "./_deps/runtime-errors.js";
import type { LLMFailureClass, LLMPipelineStopReason } from "./policy.js";
import { isProviderFundsFailure, providerFundsMessage } from "./funds.js";

const preGenerationRejections = new WeakMap<Error, string>();

/**
 * Adapter evidence that this single wire attempt was rejected before generation.
 * Mark only at the initial HTTP rejection boundary, never from an error's name,
 * message, missing usage, or an in-stream status. Preserve the mapped error's
 * identity so recovery still sees its rate-limit/auth/etc. classification.
 */
export function markLLMPreGenerationRejection<T extends Error>(
  error: T,
  provider: string,
): T {
  preGenerationRejections.set(error, provider);
  return error;
}

export function isLLMPreGenerationRejection(
  error: unknown,
  provider: string,
): boolean {
  return error instanceof Error && preGenerationRejections.get(error) === provider;
}

/**
 * Mark an initial, single-wire HTTP refusal; never use for accepted-body errors.
 * 529 is Claude's "overloaded": the API took no call. Other 5xx stay unknown.
 */
export function markLLMInitialHttpRejection<T extends Error>(
  error: T,
  provider: string,
  status: unknown,
  singleWireAttempt: boolean | undefined,
): T {
  if (singleWireAttempt === true && typeof status === "number" &&
      [400, 401, 402, 403, 429, 529].includes(status)) {
    markLLMPreGenerationRejection(error, provider);
  }
  return error;
}

export interface TlsValidationDetails {
  readonly code: string;
  readonly message: string;
  readonly issuer?: string;
  readonly subject?: string;
  readonly validFrom?: string;
  readonly validTo?: string;
}

const TLS_VALIDATION_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_SIGNATURE_FAILURE",
  "CERT_NOT_YET_VALID",
  "CERT_HAS_EXPIRED",
  "CERT_REVOKED",
  "CERT_REJECTED",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
]);

const TLS_VALIDATION_MESSAGE_RE =
  /\b(?:unable to verify (?:the )?(?:first certificate|leaf signature)|unable to get local issuer certificate|certificate has expired|certificate is not yet valid|certificate revoked|self[- ]signed certificate|hostname\/ip does not match certificate(?:'s)? altnames|tls certificate|ssl certificate)\b/i;

function normalizeMetadataString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readTlsMetadata(
  source: Record<string, unknown>,
): Omit<TlsValidationDetails, "code" | "message"> {
  const certificate =
    source.cert && typeof source.cert === "object"
      ? (source.cert as Record<string, unknown>)
      : source.certificate && typeof source.certificate === "object"
        ? (source.certificate as Record<string, unknown>)
        : undefined;
  return {
    issuer:
      normalizeMetadataString(source.issuer) ??
      normalizeMetadataString(certificate?.issuer),
    subject:
      normalizeMetadataString(source.subject) ??
      normalizeMetadataString(certificate?.subject),
    validFrom:
      normalizeMetadataString(source.valid_from) ??
      normalizeMetadataString(source.validFrom) ??
      normalizeMetadataString(certificate?.valid_from) ??
      normalizeMetadataString(certificate?.validFrom),
    validTo:
      normalizeMetadataString(source.valid_to) ??
      normalizeMetadataString(source.validTo) ??
      normalizeMetadataString(certificate?.valid_to) ??
      normalizeMetadataString(certificate?.validTo),
  };
}

function formatTlsDetails(details: TlsValidationDetails): string {
  const metadata = [
    details.issuer ? `issuer=${details.issuer}` : undefined,
    details.subject ? `subject=${details.subject}` : undefined,
    details.validFrom ? `valid_from=${details.validFrom}` : undefined,
    details.validTo ? `valid_to=${details.validTo}` : undefined,
  ].filter((value): value is string => value !== undefined);
  return metadata.length > 0 ? ` (${metadata.join(", ")})` : "";
}

export function extractTlsValidationDetails(
  error: unknown,
): TlsValidationDetails | null {
  if (!error || typeof error !== "object") return null;

  let current: unknown = error;
  let depth = 0;
  while (current && depth < 6) {
    if (typeof current === "object" && current !== null) {
      const record = current as Record<string, unknown>;
      const code = normalizeMetadataString(record.code);
      const message =
        normalizeMetadataString(record.message) ?? String(current);
      if (
        (code && TLS_VALIDATION_ERROR_CODES.has(code)) ||
        TLS_VALIDATION_MESSAGE_RE.test(message)
      ) {
        return {
          code: code ?? "TLS_VALIDATION_FAILED",
          message,
          ...readTlsMetadata(record),
        };
      }
      current = record.cause;
      depth += 1;
      continue;
    }
    break;
  }

  return null;
}

/**
 * Error thrown when an LLM provider returns an error response.
 */
export class LLMProviderError extends RuntimeError {
  public readonly providerName: string;
  public readonly statusCode?: number;

  constructor(providerName: string, message: string, statusCode?: number) {
    super(
      `${providerName} error: ${message}`,
      RuntimeErrorCodes.LLM_PROVIDER_ERROR,
    );
    this.name = "LLMProviderError";
    this.providerName = providerName;
    this.statusCode = statusCode;
  }
}

/** A deterministic request feature rejection by a local adapter capability gate.
 * This type alone is not proof of zero usage. Admission must observe it before
 * invoking the provider, never infer a refund from an exception after dispatch.
 */
export class LLMCapabilityError extends LLMProviderError {
  constructor(
    providerName: string,
    public readonly capability:
      | "structured_output"
      | "structured_output_with_tools"
      | "reasoning_effort"
      | "request_features",
    message: string,
  ) {
    super(providerName, message, 400);
    this.name = "LLMCapabilityError";
  }
}

/**
 * The provider could not load the model at all (not enough memory, a runner
 * that exits while loading). Asking again gets the same answer, so the turn
 * fails at once with the provider's own message instead of waiting out an
 * outage.
 */
export class LLMModelLoadError extends LLMProviderError {
  constructor(providerName: string, message: string, statusCode?: number) {
    super(providerName, message, statusCode);
    this.name = "LLMModelLoadError";
  }
}

/** An in-stream failure explicitly forbids resampling this attempt. */
export class LLMStreamRetryDeniedError extends LLMProviderError {
  constructor(
    providerName: string,
    message: string,
    public readonly reason: "provider_directive" | "partial_output" | "provider_status",
    statusCode?: number,
  ) {
    super(providerName, message, statusCode);
    this.name = "LLMStreamRetryDeniedError";
  }
}

/** Billing/quota exhaustion is terminal for this child and provider. */
export class LLMFundsError extends LLMProviderError {
  constructor(providerName: string, statusCode?: number, message = "provider credits or billing quota exhausted") {
    super(providerName, message, statusCode);
    this.name = "LLMFundsError";
  }
}

/** A successful sign-in model list did not include the requested child model. */
export class LLMModelUnavailableError extends LLMProviderError {
  constructor(providerName: string, model: string) {
    super(providerName, `Model ${providerName}/${model} is not served by this sign-in`);
    this.name = "LLMModelUnavailableError";
  }
}

/**
 * The provider has retired this model by the bundled catalog's date
 * (llm/retired-model-guard.ts), or AgenC no longer has the provider
 * (llm/removed-provider.ts), so the request was refused before anything was
 * sent. The message is the notice selection gives, nothing added.
 */
export class LLMModelRetiredError extends LLMProviderError {
  constructor(providerName: string, readonly model: string, notice: string) {
    super(providerName, notice);
    this.name = "LLMModelRetiredError";
    this.message = notice;
  }
}

/** An authenticated AgenC response bound to this attempt proves no dispatch. */
export class LLMManagedAdmissionError extends LLMProviderError {
  constructor(readonly reason: "capacity" | "insufficient_credits" | "credits_unavailable" = "capacity") {
    const message = reason === "insufficient_credits"
      ? "Not enough available AgenC model credits for this request. Check your available credits and pending usage in Profile. No new model request was started."
      : reason === "credits_unavailable"
        ? "AgenC model credits are unavailable for this account. Check your credit status in Profile. No new model request was started."
        : "Too many model requests are active. Try again after one finishes. No new model request was started.";
    super("agenc", message, reason === "capacity" ? 429 : 402);
    this.name = "LLMManagedAdmissionError";
  }
}

/** A recorded managed attempt must be reconciled, not automatically dispatched again. */
export class LLMManagedUsagePendingError extends LLMProviderError {
  constructor() {
    super("agenc", "The model request was recorded, but no usable response was received. Credit usage is pending reconciliation. Retry to start a new request.", 502);
    this.name = "LLMManagedUsagePendingError";
  }
}

/**
 * Error thrown when local tool-turn/message protocol validation fails before
 * sending a request to an external provider.
 */
export class LLMMessageValidationError extends LLMProviderError {
  public readonly validationCode: string;
  public readonly messageIndex: number | null;
  public readonly failureClass: LLMFailureClass = "validation_error";
  public readonly stopReason: LLMPipelineStopReason = "validation_error";

  constructor(
    providerName: string,
    details: {
      validationCode: string;
      messageIndex: number | null;
      reason: string;
    },
  ) {
    const location =
      details.messageIndex === null
        ? "conversation"
        : `message[${details.messageIndex}]`;
    super(
      providerName,
      `Invalid tool-turn sequence (${details.validationCode}) at ${location}: ${details.reason}`,
      400,
    );
    this.name = "LLMMessageValidationError";
    this.validationCode = details.validationCode;
    this.messageIndex = details.messageIndex;
  }
}

/**
 * Error thrown when an LLM provider rate limits the request.
 */
export class LLMRateLimitError extends RuntimeError {
  public readonly providerName: string;
  public readonly retryAfterMs?: number;

  constructor(providerName: string, retryAfterMs?: number, message?: string) {
    const msg =
      message ??
      (retryAfterMs
        ? `${providerName} rate limited, retry after ${retryAfterMs}ms`
        : `${providerName} rate limited`);
    super(msg, RuntimeErrorCodes.LLM_RATE_LIMIT);
    this.name = "LLMRateLimitError";
    this.providerName = providerName;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Error thrown when converting an LLM response to the 4-bigint output format fails.
 */
export class LLMResponseConversionError extends RuntimeError {
  public readonly response: string;

  constructor(message: string, response: string) {
    super(
      `Response conversion failed: ${message}`,
      RuntimeErrorCodes.LLM_RESPONSE_CONVERSION,
    );
    this.name = "LLMResponseConversionError";
    this.response = response;
  }
}

/**
 * Error thrown when an LLM tool call fails.
 */
export class LLMToolCallError extends RuntimeError {
  public readonly toolName: string;
  public readonly toolCallId: string;

  constructor(toolName: string, toolCallId: string, message: string) {
    super(
      `Tool call "${toolName}" (${toolCallId}) failed: ${message}`,
      RuntimeErrorCodes.LLM_TOOL_CALL_ERROR,
    );
    this.name = "LLMToolCallError";
    this.toolName = toolName;
    this.toolCallId = toolCallId;
  }
}

/**
 * Error thrown when an LLM request times out.
 */
export class LLMTimeoutError extends RuntimeError {
  public readonly providerName: string;
  public readonly timeoutMs: number;

  constructor(providerName: string, timeoutMs: number) {
    super(
      `${providerName} request timed out after ${timeoutMs}ms`,
      RuntimeErrorCodes.LLM_TIMEOUT,
    );
    this.name = "LLMTimeoutError";
    this.providerName = providerName;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Error thrown when an LLM provider rejects authentication.
 */
export class LLMAuthenticationError extends RuntimeError {
  public readonly providerName: string;
  public readonly statusCode: number;

  constructor(providerName: string, statusCode: number, message?: string) {
    super(
      message
        ? `${providerName} authentication failed (HTTP ${statusCode}): ${message}`
        : `${providerName} authentication failed (HTTP ${statusCode})`,
      RuntimeErrorCodes.LLM_PROVIDER_ERROR,
    );
    this.name = "LLMAuthenticationError";
    this.providerName = providerName;
    this.statusCode = statusCode;
  }
}

/** A required credential was absent before any provider request was sent. */
export class LLMMissingCredentialsError extends LLMAuthenticationError {
  constructor(providerName: string, message: string) {
    super(providerName, 401, message);
    this.name = "LLMMissingCredentialsError";
  }
}

/**
 * Error thrown when TLS certificate validation fails before any authenticated
 * provider response is received.
 */
export class LLMCertificateError extends RuntimeError {
  public readonly providerName: string;
  public readonly tlsCode: string;
  public readonly causeCode = "tls_validation_failed";
  public readonly issuer?: string;
  public readonly subject?: string;
  public readonly validFrom?: string;
  public readonly validTo?: string;

  constructor(providerName: string, details: TlsValidationDetails) {
    super(
      `${providerName} TLS certificate validation failed (${details.code}): ${details.message}${formatTlsDetails(details)}`,
      RuntimeErrorCodes.LLM_PROVIDER_ERROR,
    );
    this.name = "LLMCertificateError";
    this.providerName = providerName;
    this.tlsCode = details.code;
    this.issuer = details.issuer;
    this.subject = details.subject;
    this.validFrom = details.validFrom;
    this.validTo = details.validTo;
  }
}

/**
 * Error thrown when a provider endpoint returns HTML instead of the expected
 * JSON or SSE envelope, typically due to a captive portal or proxy intercept.
 */
export class LLMCaptivePortalError extends RuntimeError {
  public readonly providerName: string;
  public readonly causeCode = "captive_portal_or_proxy_intercept";
  public readonly contentType?: string;
  public readonly statusCode?: number;
  public readonly url?: string;

  constructor(
    providerName: string,
    options: {
      contentType?: string;
      statusCode?: number;
      url?: string;
      expected: "json" | "sse";
    },
  ) {
    const expectedLabel = options.expected === "sse" ? "SSE" : "JSON";
    const contentType = options.contentType
      ? ` Content-Type=${options.contentType}.`
      : "";
    const location = options.url ? ` URL=${options.url}.` : "";
    super(
      `${providerName} returned HTML where ${expectedLabel} was expected.${contentType}${location} Network requires authentication or proxy is misconfigured.`,
      RuntimeErrorCodes.LLM_PROVIDER_ERROR,
    );
    this.name = "LLMCaptivePortalError";
    this.providerName = providerName;
    this.contentType = options.contentType;
    this.statusCode = options.statusCode;
    this.url = options.url;
  }
}

/**
 * Error thrown when an LLM provider returns a 5xx response.
 */
export class LLMServerError extends RuntimeError {
  public readonly providerName: string;
  public readonly statusCode: number;

  constructor(providerName: string, statusCode: number, message: string) {
    super(
      `${providerName} server error (HTTP ${statusCode}): ${message}`,
      RuntimeErrorCodes.LLM_PROVIDER_ERROR,
    );
    this.name = "LLMServerError";
    this.providerName = providerName;
    this.statusCode = statusCode;
  }
}

/**
 * Error thrown when a provider stream ends before its terminal event
 * (`response.completed` / `response.failed`). The transport delivered a clean
 * end, so no HTTP status or socket code marks the failure, yet nothing
 * definitive came from the provider: the request is safe to send again, and
 * the turn's reconnect policy treats it as transient, like `stream_idle`.
 */
export class LLMStreamTruncatedError extends LLMProviderError {
  constructor(providerName: string, message: string) {
    super(providerName, message);
    this.name = "LLMStreamTruncatedError";
  }
}

/**
 * Error thrown when the provider refused the shape of a request and the
 * adapter has already changed its plan for the next attempt (for example
 * xAI refusing to store a response, after which the conversation is resent
 * with `store: false`). Nothing was sampled, so the turn's reconnect policy
 * treats it as transient and the next admitted attempt carries the new plan.
 */
export class LLMRequestRebuiltError extends LLMProviderError {
  constructor(providerName: string, message: string) {
    super(providerName, message);
    this.name = "LLMRequestRebuiltError";
  }
}

/**
 * Error thrown when a provider transport succeeds but the returned response
 * envelope is malformed or contradicts the requested capability contract.
 */
export class LLMInvalidResponseError extends LLMProviderError {
  constructor(providerName: string, message: string) {
    super(providerName, message, 502);
    this.name = "LLMInvalidResponseError";
  }
}

/**
 * Error thrown when an LLM provider rejects a request because the
 * combined prompt + expected completion exceeds the model's context
 * window. Surfaced as an HTTP 413 or as a provider-specific
 * "prompt too long" / "context_length_exceeded" error.
 */
export class LLMContextWindowExceededError extends LLMProviderError {
  public readonly effectiveTokens?: number;
  public readonly maxTokens?: number;

  constructor(
    providerName: string,
    message: string,
    options: { effectiveTokens?: number; maxTokens?: number } = {},
  ) {
    super(providerName, message, 413);
    this.name = "LLMContextWindowExceededError";
    this.effectiveTokens = options.effectiveTokens;
    this.maxTokens = options.maxTokens;
  }
}

function parseRetryAfterMs(headers: unknown): number | undefined {
  if (!headers) return undefined;

  let raw: string | undefined;
  if (typeof (headers as any).get === "function") {
    const value = (headers as { get(name: string): string | null }).get(
      "retry-after",
    );
    raw = value ?? undefined;
  } else if (typeof headers === "object" && headers !== null) {
    const record = headers as Record<string, unknown>;
    const value = record["retry-after"] ?? record["Retry-After"];
    if (typeof value === "string" || typeof value === "number") {
      raw = String(value);
    }
  }

  if (!raw) return undefined;
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

const TRANSIENT_PROVIDER_SERVER_MESSAGE_RE =
  /\b(?:service\s+temporarily\s+unavailable|temporarily\s+unavailable|server\s+temporarily\s+unavailable|upstream\s+connect\s+error|bad\s+gateway|gateway\s+timeout|server\s+overloaded|temporarily\s+overloaded|temporarily\s+down|backend\s+unavailable)\b/i;

// NOTE: no bare `413` alternative here — it matched any incidental "413"
// substring (a request/trace id) and misrouted transient 5xx into the
// non-retryable context-window branch. The real 413 case is handled by the
// numeric `status === 413` check in mapLLMError, and the textual
// `payload too large` form is covered below.
const CONTEXT_WINDOW_EXCEEDED_MESSAGE_RE =
  /(?:context[_\s-]?length[_\s-]?exceeded|prompt[_\s-]?too[_\s-]?long|maximum\s+context\s+length|context\s+length\s+is|input\s+too\s+long|request\s+too\s+large|tokens?\s+exceeds?\s+(?:the\s+)?(?:model|maximum)|payload\s+too\s+large)/i;

/**
 * Map an unknown error from an LLM SDK call into a typed LLM error.
 *
 * Handles typed errors, auth/rate-limit/server status codes, timeout/abort
 * semantics, and generic provider errors.
 */
export function mapLLMError(
  providerName: string,
  err: unknown,
  timeoutMs: number,
): Error {
  if (err instanceof LLMFundsError) return err;
  if (isProviderFundsFailure(providerName, err)) {
    const rawStatus = (err as { status?: unknown; statusCode?: unknown } | null)?.status ??
      (err as { statusCode?: unknown } | null)?.statusCode;
    return new LLMFundsError(providerName, typeof rawStatus === "number" ? rawStatus : undefined,
      providerFundsMessage(providerName, err));
  }
  if (
    err instanceof LLMMessageValidationError ||
    err instanceof LLMContextWindowExceededError ||
    err instanceof LLMProviderError ||
    err instanceof LLMRateLimitError ||
    err instanceof LLMTimeoutError ||
    err instanceof LLMAuthenticationError ||
    err instanceof LLMCertificateError ||
    err instanceof LLMCaptivePortalError ||
    err instanceof LLMServerError
  ) {
    return err;
  }

  const e = err as any;
  const rawStatus = e?.status ?? e?.statusCode;
  const parsedStatus =
    typeof rawStatus === "number"
      ? rawStatus
      : Number.parseInt(String(rawStatus ?? ""), 10);
  const status = Number.isFinite(parsedStatus) ? parsedStatus : undefined;
  const message = e?.message ?? String(err);
  const tlsDetails = extractTlsValidationDetails(err);

  if (tlsDetails) {
    return new LLMCertificateError(providerName, tlsDetails);
  }

  if (e?.name === "AbortError" || e?.code === "ABORT_ERR") {
    return new LLMTimeoutError(providerName, timeoutMs);
  }

  if (status === 401 || status === 403) {
    return new LLMAuthenticationError(providerName, status);
  }

  if (status === 429) {
    return new LLMRateLimitError(providerName, parseRetryAfterMs(e?.headers));
  }

  // Phase I: detect context window overflow by HTTP 413 or by
  // a provider message pattern. Must come BEFORE the generic 5xx
  // branch so the reactive compact layer gets a chance to trim.
  if (
    status === 413 ||
    CONTEXT_WINDOW_EXCEEDED_MESSAGE_RE.test(message)
  ) {
    return new LLMContextWindowExceededError(providerName, message);
  }

  if (
    e?.code === "ETIMEDOUT" ||
    e?.code === "ECONNABORTED" ||
    /timeout/i.test(message)
  ) {
    return new LLMTimeoutError(providerName, timeoutMs);
  }

  if (status !== undefined && status >= 500) {
    return new LLMServerError(providerName, status, message);
  }

  if (TRANSIENT_PROVIDER_SERVER_MESSAGE_RE.test(message)) {
    return new LLMServerError(providerName, 503, message);
  }

  const mapped = new LLMProviderError(providerName, message, status);
  // Keep the transport error underneath: SDK connection failures carry the
  // socket-level code (ECONNRESET, UND_ERR_SOCKET, ...) on their own cause,
  // and the recovery ladder's transient classifier walks the cause chain.
  // Without it a dropped connection became a bare "Connection error." that
  // nothing retried, and one blip ended the turn.
  if (err !== null && typeof err === "object") {
    (mapped as { cause?: unknown }).cause = err;
  }
  return mapped;
}

/**
 * Classify an LLM-layer error into the shared pipeline failure taxonomy.
 */
export function classifyLLMFailure(error: unknown): LLMFailureClass {
  if (error instanceof LLMMessageValidationError) return "validation_error";
  if (error instanceof LLMAuthenticationError) return "authentication_error";
  if (error instanceof LLMRateLimitError) return "rate_limited";
  if (error instanceof LLMTimeoutError) return "timeout";
  if (error instanceof LLMToolCallError) return "tool_error";
  if (
    error instanceof LLMCertificateError ||
    error instanceof LLMCaptivePortalError
  ) {
    return "provider_error";
  }
  // Phase I: context-window overflow classifies as a provider error
  // for the fallback cooldown path, but callers above the fallback
  // layer (chat-executor-tool-loop.ts) branch on the concrete type
  // to invoke reactive compaction before giving up.
  if (error instanceof LLMContextWindowExceededError) return "provider_error";
  if (error instanceof LLMServerError || error instanceof LLMProviderError) {
    return "provider_error";
  }

  if (error instanceof RuntimeError) {
    if (error.code === RuntimeErrorCodes.CHAT_BUDGET_EXCEEDED) {
      return "budget_exceeded";
    }
    if (error.code === RuntimeErrorCodes.LLM_TOOL_CALL_ERROR) {
      return "tool_error";
    }
    if (error.code === RuntimeErrorCodes.LLM_TIMEOUT) {
      return "timeout";
    }
    if (error.code === RuntimeErrorCodes.LLM_RATE_LIMIT) {
      return "rate_limited";
    }
    if (error.code === RuntimeErrorCodes.LLM_PROVIDER_ERROR) {
      return "provider_error";
    }
  }

  const rawMessage =
    error instanceof Error ? error.message : String(error ?? "");
  const message = rawMessage.toLowerCase();
  if (message.includes("cancel") || message.includes("abort")) {
    return "cancelled";
  }
  return "unknown";
}
