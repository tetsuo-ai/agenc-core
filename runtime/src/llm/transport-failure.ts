import { LLMInvalidResponseError, LLMServerError, LLMStreamTruncatedError, LLMTimeoutError } from "./errors.js";

import type { TransportFailure } from "../contracts/turn-terminal.js";
export type { TransportFailure } from "../contracts/turn-terminal.js";

export function transportFailureOf(error: unknown): TransportFailure | undefined {
  const seen = new Set<object>();
  for (let depth = 0; depth < 12 && error !== null && typeof error === "object"; depth++) {
    if (seen.has(error)) break;
    seen.add(error);
    // A malformed response is not an upstream transport failure, even when
    // the adapter assigns it a synthetic 502 status.
    if (error instanceof LLMInvalidResponseError) return undefined;
    if (error instanceof LLMStreamTruncatedError) return { category: "stream_truncated" };
    if (error instanceof LLMTimeoutError) return { category: "timeout" };
    const value = error as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: unknown };
    const status = value.statusCode ?? value.status;
    if (error instanceof LLMServerError || (typeof status === "number" && status >= 500 && status <= 599)) {
      return { category: "http_5xx", ...(typeof status === "number" ? { status } : {}) };
    }
    if (typeof value.code === "string" && ["ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(value.code)) {
      return { category: "connection_lost" };
    }
    if (value.code === "ETIMEDOUT") return { category: "timeout" };
    error = value.cause;
  }
  return undefined;
}

/** A connection that never came about: no such name, no way there, nobody listening. */
const NO_CONNECTION_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * True when no connection to the provider came about, so it never saw the request. This speaks for one wire attempt only:
 * a retry beneath the same call would hide what became of the request before it.
 */
export function neverConnected(error: unknown): boolean {
  const seen = new Set<object>();
  for (let depth = 0; depth < 12 && error !== null && typeof error === "object" && !seen.has(error); depth++) {
    seen.add(error);
    const value = error as { code?: unknown; syscall?: unknown; message?: unknown; errors?: unknown; cause?: unknown };
    // A name with several addresses fails once for each of them.
    if (Array.isArray(value.errors) && value.errors.length > 0) return value.errors.every(neverConnected);
    if (value.syscall === "getaddrinfo" || value.syscall === "connect") return true;
    if (value.syscall === undefined && typeof value.code === "string" && NO_CONNECTION_CODES.has(value.code)) return true;
    // Node's words for a connection that ended while its encryption was being set up.
    if (typeof value.message === "string" && value.message.includes("before secure TLS connection was established")) return true;
    error = value.cause;
  }
  return false;
}
