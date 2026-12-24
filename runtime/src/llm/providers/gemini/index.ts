/**
 * Native Google Gemini provider module.
 *
 * @module
 */

import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { ProviderHttpClient } from "../../client.js";
import {
  ProviderHttpError,
  isInitialProviderHttpRejection,
  type ProviderHttpStreamResponse,
} from "../../client-session.js";
import { parseSSEFrames } from "../../_deps/sse.js";
import {
  LLMCapabilityError,
  LLMInvalidResponseError,
  LLMProviderError,
  LLMRequestRebuiltError,
  LLMStreamTruncatedError,
  mapLLMError,
  markLLMInitialHttpRejection,
} from "../../errors.js";
import {
  geminiOutputTokenCeiling,
  resolveGeminiReasoningEffort,
} from "../../registry/gemini-thinking-models.js";
import type {
  LLMChatOptions,
  LLMMessage,
  LLMProvider,
  LLMProviderConfig,
  LLMRequestMetrics,
  LLMResponse,
  LLMStreamChunk,
  LLMTool,
  LLMToolCall,
  LLMUsage,
  StreamProgressCallback,
} from "../../types.js";
import { validateToolCallDetailed } from "../../types.js";
import { encodeMcpToolNameForWire } from "../../wire/mcp-tool-naming.js";
import { parseProviderJson } from "../../wire/parse-json.js";
import { coerceUsage, messageTextContent } from "../../wire/shared.js";
import { isFallbackTriggeredError } from "../../../recovery/api-errors.js";
import {
  geminiCredentialHeaders,
  materializeGeminiCredentialPlan,
  type GeminiCredentialPlan,
} from "../../../utils/geminiAuth.js";
import {
  createTokenAccountingConfigurationRevision,
  type ProviderNativeTokenCountResult,
  type ProviderTokenCountCapability,
  type TokenAccountingRequest,
} from "../../token-accounting.js";
import { validateAgentInvocationMessageSequence } from "../../../contracts/agent-invocation-envelope.js";
import { providerApiKeyEnvironmentLabel } from "../../registry/provider-info.js";
import {
  canonicalGeminiModelName,
  geminiEndpointFor,
  type GeminiEndpointPlan,
} from "./endpoint-plan.js";
import {
  requestUsageFromGemini,
  type GeminiUsageDiagnosticSink,
} from "./usage.js";
import { geminiTransportFetch } from "./transport.js";
import { GeminiPrefixCache } from "./prefix-cache.js";

export interface GeminiProviderConfig extends Omit<LLMProviderConfig, "baseURL"> {
  readonly credentialPlan: GeminiCredentialPlan;
  readonly endpointPlan: GeminiEndpointPlan;
  readonly contextWindowTokens?: number;
  readonly cachedContent?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_GEMINI_MAX_OUTPUT_TOKENS = 4096;
const GEMINI_INVALID_FUNCTION_CALL_MESSAGE =
  "Gemini response emitted invalid functionCall";

type GeminiPart = Record<string, unknown>;
type GeminiThinkingBlock = NonNullable<LLMResponse["thinking"]>[number];

type GeminiReasoningReplay = Pick<
  LLMResponse,
  "providerReasoningContent" | "providerReasoningProvenance"
>;

interface GeminiParsedResponse extends GeminiReasoningReplay {
  readonly content: string;
  readonly toolCalls: readonly LLMToolCall[];
  readonly usage: LLMUsage;
  readonly model: string;
  readonly thinking?: LLMResponse["thinking"];
  readonly finishReason: LLMResponse["finishReason"];
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function modelPath(
  model: string,
  operation: "generateContent" | "streamGenerateContent" | "countTokens",
): string {
  const encodedModel = encodeURIComponent(canonicalGeminiModelName(model));
  return `/models/${encodedModel}:${operation}`;
}

function geminiCountModelResource(model: string): string {
  return `models/${canonicalGeminiModelName(model)}`;
}

async function resolveGeminiAuthHeaders(
  config: GeminiProviderConfig,
): Promise<Record<string, string>> {
  const resolved = await materializeGeminiCredentialPlan(config.credentialPlan);
  const headers = geminiCredentialHeaders(resolved);
  if (headers) return headers;
  if (resolved.kind !== "none") {
    throw new Error(
      "Gemini credential materialization produced no auth headers",
    );
  }

  const expectation =
    resolved.expected === "api-key"
      ? `set ${providerApiKeyEnvironmentLabel("gemini") ?? "a Gemini API key"}`
      : resolved.expected === "access-token"
        ? "set GEMINI_ACCESS_TOKEN"
        : resolved.expected === "adc"
          ? resolved.configuredPath === undefined
            ? "configure Google Application Default Credentials"
            : `provide the configured Google ADC file at ${resolved.configuredPath}`
          : `set ${providerApiKeyEnvironmentLabel("gemini") ?? "a Gemini API key"}, GEMINI_ACCESS_TOKEN, or Google Application Default Credentials`;
  throw new LLMProviderError(
    "gemini",
    `Gemini provider requires credentials: ${expectation}`,
    401,
  );
}

function assertNoGeminiAuthDefaultHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): void {
  const conflicting = Object.keys(headers ?? {}).filter((name) => {
    const normalized = name.trim().toLowerCase();
    return (
      normalized === "authorization" ||
      normalized === "x-api-key" ||
      normalized === "api-key" ||
      normalized === "x-goog-api-key" ||
      normalized === "x-goog-user-project"
    );
  });
  if (conflicting.length > 0) {
    throw new Error(
      `Gemini defaultHeaders cannot override canonical authentication headers: ${conflicting.sort().join(", ")}`,
    );
  }
}

function finiteInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function geminiFinishReason(
  rawReason: unknown,
  toolCalls: readonly LLMToolCall[],
): LLMResponse["finishReason"] {
  if (toolCalls.length > 0) return "tool_calls";
  switch (String(rawReason ?? "").toUpperCase()) {
    case "STOP":
    case "":
      return "stop";
    case "MAX_TOKENS":
    // The response reached the per-request output cap before it finished
    // (Gemini 4 long decode). AgenC does not send continuation tokens, so it
    // is a length stop, not a failed request.
    case "CONTINUATION":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    case "MALFORMED_FUNCTION_CALL":
    case "OTHER":
    default:
      return "error";
  }
}

const GEMINI_PROMPT_CONTENT_FILTER_BLOCK_REASONS = [
  "SAFETY",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
] as const;

type GeminiPromptContentFilterBlockReason =
  (typeof GEMINI_PROMPT_CONTENT_FILTER_BLOCK_REASONS)[number];

type GeminiPromptBlock =
  | {
      readonly kind: "content_filter";
      readonly reason: GeminiPromptContentFilterBlockReason;
      readonly diagnostic: string;
    }
  | {
      readonly kind: "provider_error";
      readonly reason: string;
      readonly diagnostic: string;
    };

const GEMINI_PROMPT_CONTENT_FILTER_BLOCK_REASON_SET: ReadonlySet<string> =
  new Set(GEMINI_PROMPT_CONTENT_FILTER_BLOCK_REASONS);

function isGeminiPromptContentFilterBlockReason(
  reason: string,
): reason is GeminiPromptContentFilterBlockReason {
  return GEMINI_PROMPT_CONTENT_FILTER_BLOCK_REASON_SET.has(reason);
}

function readGeminiPromptFeedback(
  response: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const feedback = response.promptFeedback ?? response.prompt_feedback;
  return isRecord(feedback) ? feedback : undefined;
}

function geminiCandidateRecords(
  response: Record<string, unknown>,
): readonly Record<string, unknown>[] {
  return Array.isArray(response.candidates)
    ? response.candidates.filter(isRecord)
    : [];
}

function boundGeminiDiagnosticToken(
  value: unknown,
  maxLength = 64,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  if (!/^[A-Za-z0-9_.-]+$/u.test(trimmed)) return undefined;
  return trimmed;
}

function boundGeminiDiagnosticMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (compact.length === 0) return undefined;
  return compact.slice(0, 160);
}

function geminiSafetyRatingSummaries(
  feedback: Record<string, unknown>,
): readonly string[] {
  const ratings = feedback.safetyRatings ?? feedback.safety_ratings;
  if (!Array.isArray(ratings)) return [];
  const summaries: string[] = [];
  for (const rating of ratings) {
    if (!isRecord(rating) || summaries.length >= 8) continue;
    const category = boundGeminiDiagnosticToken(rating.category);
    const probability = boundGeminiDiagnosticToken(rating.probability);
    if (!category || !probability) continue;
    summaries.push(`${category}=${probability}`);
  }
  return summaries;
}

function geminiPromptBlockDiagnostic(
  blockReason: string,
  feedback: Record<string, unknown>,
): string {
  const parts = [`blockReason=${blockReason}`];
  const ratings = geminiSafetyRatingSummaries(feedback);
  if (ratings.length > 0) {
    parts.push(`safetyRatings=${ratings.join(",")}`);
  }
  const message = boundGeminiDiagnosticMessage(
    feedback.blockReasonMessage ?? feedback.block_reason_message,
  );
  if (message) {
    parts.push(`message=${message}`);
  }
  return parts.join(" ");
}

function readGeminiPromptBlock(
  response: Record<string, unknown>,
): GeminiPromptBlock | undefined {
  const feedback = readGeminiPromptFeedback(response);
  if (!feedback) return undefined;
  const reason = nonEmptyString(
    feedback.blockReason ?? feedback.block_reason,
  )?.toUpperCase();
  if (!reason || reason === "BLOCK_REASON_UNSPECIFIED") {
    return undefined;
  }
  const diagnostic = geminiPromptBlockDiagnostic(reason, feedback);
  if (isGeminiPromptContentFilterBlockReason(reason)) {
    return { kind: "content_filter", reason, diagnostic };
  }
  return { kind: "provider_error", reason, diagnostic };
}

function geminiPromptBlockError(block: GeminiPromptBlock): LLMProviderError {
  return new LLMProviderError(
    "gemini",
    `Prompt blocked (${block.diagnostic})`,
  );
}

function geminiMissingCandidatesError(stream: boolean): LLMInvalidResponseError {
  return new LLMInvalidResponseError(
    "gemini",
    stream
      ? "GenerateContent stream ended without candidates or a prompt block reason"
      : "GenerateContent response contained no candidates",
  );
}

function assertGeminiPromptBlockAllowed(
  block: GeminiPromptBlock,
): asserts block is Extract<GeminiPromptBlock, { kind: "content_filter" }> {
  switch (block.kind) {
    case "content_filter":
      return;
    case "provider_error":
      throw geminiPromptBlockError(block);
    default: {
      const _exhaustive: never = block;
      throw _exhaustive;
    }
  }
}

function parseJsonObjectText(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Light's boundary name for workspace tool results
 * (tools/untrusted-tool-result-framing.ts LIGHT_WORKSPACE_DATA_BOUNDARY; a
 * test holds the two equal).
 */
const GEMINI_WORKSPACE_DATA_KEY = "AGENC_DATA";

/**
 * A result framed as `AGENC_DATA\n<body>\nAGENC_DATA`, with the note the
 * runtime may add after the closing line (an excerpt note of the context
 * fit, an omitted-image note). In its parts form an empty result is the two
 * marker lines alone.
 *
 * The framing breaks up the boundary name inside the body, so a text with
 * another occurrence was not framed by the runtime and keeps its text form.
 */
function geminiWorkspaceData(
  content: string,
): { readonly body: string; readonly note?: string } | undefined {
  const marker = GEMINI_WORKSPACE_DATA_KEY;
  if (!content.startsWith(`${marker}\n`)) return undefined;
  const rest = content.slice(marker.length + 1);
  const closeAt = rest === marker || rest.startsWith(`${marker}\n`)
    ? 0
    : rest.indexOf(`\n${marker}`) + 1;
  if (closeAt === 0 && !(rest === marker || rest.startsWith(`${marker}\n`))) return undefined;
  const body = closeAt === 0 ? "" : rest.slice(0, closeAt - 1);
  const after = rest.slice(closeAt + marker.length);
  if (after.length > 0 && !after.startsWith("\n")) return undefined;
  const note = after.slice(1);
  if (body.includes(marker) || note.includes(marker)) return undefined;
  return note.length > 0 ? { body, note } : { body };
}

/**
 * The `response` object of a function response.
 *
 * A workspace result reaches the provider between two AGENC_DATA marker
 * lines. Gemini gets the same boundary as the key of the response object:
 * `{"AGENC_DATA": "<body>"}`. The system text names AGENC_DATA as the mark
 * of untrusted data, and a JSON key cannot be closed by the data inside it.
 *
 * The marker lines made gemini-3.8-flash answer with nothing. After a step
 * of several small parallel reads it returned an empty candidate with
 * finishReason STOP and no thinking, or one junk line that ended the turn
 * as a success. Replays of three such recorded requests and 15 neighbouring
 * states (2026-11-15): 56 of 90 answers were empty or junk with the marker
 * lines, 2 of 90 with the key. Google's guide puts tool output in the
 * response object under a key of the caller's choice
 * (ai.google.dev/gemini-api/docs/function-calling).
 */
function functionResponsePayload(content: string): Record<string, unknown> {
  const workspace = geminiWorkspaceData(content);
  if (workspace !== undefined) {
    return {
      [GEMINI_WORKSPACE_DATA_KEY]: workspace.body,
      // The runtime's own note about the result (what was left out), outside the data.
      ...(workspace.note !== undefined ? { note: workspace.note } : {}),
    };
  }
  return parseJsonObjectText(content) ?? { result: content };
}

/** Image types Google documents for media inside a function response. */
const GEMINI_FUNCTION_RESPONSE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/**
 * The images of a tool result as function-response media.
 *
 * Gemini 3 and newer read media placed inside the function response
 * (`functionResponse.parts[].inlineData`;
 * ai.google.dev/gemini-api/docs/generate-content/function-calling,
 * "Multimodal function responses": "include multimodal content inside the
 * function response, not outside it"). A live gemini-3.8-flash and
 * gemini-4-argon request described an image sent this way (2026-11-15).
 * Older models and images that are not inline PNG, JPEG or WebP data keep
 * the omission note.
 */
function geminiFunctionResponseMedia(
  content: LLMMessage["content"],
  model: string,
): GeminiPart[] {
  if (typeof content === "string" || !geminiReadsFunctionResponseMedia(model)) return [];
  const media: GeminiPart[] = [];
  for (const part of content) {
    if (part.type !== "image_url") continue;
    const inline = parseDataUrl(part.image_url.url, "image");
    if (inline === null || !GEMINI_FUNCTION_RESPONSE_IMAGE_TYPES.has(inline.mimeType)) continue;
    media.push({ inlineData: { mimeType: inline.mimeType, data: inline.data } });
  }
  return media;
}

function functionResponseText(content: LLMMessage["content"], sentImages = 0): string {
  if (typeof content === "string") return content;
  const text = content
    .filter((part) => part.type !== "image_url")
    .map((part) => messageTextContent([part]))
    .filter((part) => part.length > 0)
    .join("\n");
  const omitted = content.filter((part) => part.type === "image_url").length - sentImages;
  if (omitted <= 0) return text;
  const note = sentImages > 0
    ? `[${omitted} more image${omitted === 1 ? "" : "s"} omitted: only inline PNG, JPEG and WebP images are sent]`
    : "[image omitted: this provider cannot receive images in tool results]";
  return text.length > 0 ? `${text}\n${note}` : note;
}

function parseDataUrl(
  url: string,
  expectedPrefix: "image" | "application",
): { readonly mimeType: string; readonly data: string } | null {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/iu.exec(
    url.trim(),
  );
  if (!match) return null;
  const mimeType = (match[1] ?? "").trim().toLowerCase();
  if (!mimeType.startsWith(`${expectedPrefix}/`)) return null;
  const data = (match[2] ?? "").replace(/\s+/gu, "");
  if (!mimeType || !data) return null;
  return { mimeType, data };
}

function inferMimeTypeFromUrl(url: string): string {
  const lower = url.split("?")[0]?.toLowerCase() ?? "";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function geminiPartsFromContent(
  content: LLMMessage["content"],
): readonly GeminiPart[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ text: content }] : [];
  }

  const parts: GeminiPart[] = [];
  for (const part of content as readonly unknown[]) {
    if (!isRecord(part)) continue;
    switch (part.type) {
      case "text": {
        if (typeof part.text === "string" && part.text.length > 0) {
          parts.push({ text: part.text });
        }
        break;
      }
      case "image_url": {
        const imageUrl = isRecord(part.image_url)
          ? nonEmptyString(part.image_url.url)
          : undefined;
        if (!imageUrl) break;
        const inline = parseDataUrl(imageUrl, "image");
        if (inline) {
          parts.push({
            inlineData: {
              mimeType: inline.mimeType,
              data: inline.data,
            },
          });
        } else {
          parts.push({
            fileData: {
              mimeType: inferMimeTypeFromUrl(imageUrl),
              fileUri: imageUrl,
            },
          });
        }
        break;
      }
      case "document": {
        const source = isRecord(part.source) ? part.source : undefined;
        if (
          source?.type === "base64" &&
          typeof source.data === "string" &&
          source.data.trim().length > 0
        ) {
          parts.push({
            inlineData: {
              mimeType:
                nonEmptyString(source.media_type) ??
                nonEmptyString(source.mediaType) ??
                "application/pdf",
              data: source.data.replace(/\s+/gu, ""),
            },
          });
        } else if (typeof part.fallbackText === "string") {
          parts.push({ text: part.fallbackText });
        }
        break;
      }
      case "thinking":
      case "redacted_thinking": {
        const text =
          typeof part.thinking === "string"
            ? part.thinking
            : typeof part.data === "string"
              ? part.data
              : "";
        const signature = nonEmptyString(part.signature);
        if (text.length > 0 || signature) {
          parts.push({
            ...(text.length > 0 ? { text } : {}),
            thought: true,
            ...(signature ? { thoughtSignature: signature } : {}),
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return parts;
}

/**
 * A functionCall part rebuilt from history. It carries the call's id, so the
 * matching functionResponse can name it (Gemini 3 returns an id with every
 * call and asks for the exact id back; ai.google.dev/gemini-api/docs/
 * generate-content/function-calling, "Managing conversation history
 * manually"). An id Core made for a model that sent none stays out of the
 * request, as before.
 */
function geminiFunctionCallPart(toolCall: LLMToolCall): GeminiPart {
  const args = parseJsonObjectText(toolCall.arguments) ?? {};
  return {
    functionCall: {
      ...(toolCall.id.length > 0 && !isGeneratedGeminiCallId(toolCall.id) ? { id: toolCall.id } : {}),
      name: toolCall.name,
      args,
    },
  };
}

function geminiThoughtSignature(part: GeminiPart): string | undefined {
  const signature = part.thoughtSignature ?? part.thought_signature;
  return typeof signature === "string" && signature.length > 0
    ? signature
    : undefined;
}

function geminiFunctionCallRecord(part: GeminiPart): Record<string, unknown> | undefined {
  return isRecord(part.functionCall) ? part.functionCall : undefined;
}

/**
 * The value Google documents for a function call whose thought signature is
 * not available: history that another model produced, or calls the client
 * wrote itself. It tells the validator to skip that call
 * (ai.google.dev/gemini-api/docs/generate-content/thought-signatures, FAQ:
 * "context_engineering_is_the_way_to_go" or
 * "skip_thought_signature_validator").
 */
export const GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/**
 * Gemini 3 and newer refuse a request (HTTP 400 "Function call is missing a
 * thought_signature") when the first functionCall part of any step in the
 * current turn has no signature. Gemini 2.5 treats signatures as optional, and
 * Gemma and the other families are not documented to validate them.
 */
export function geminiValidatesCallSignatures(model: string): boolean {
  const id = canonicalGeminiModelName(model).trim().toLowerCase();
  // A Gemini 4 model whose id has no number.
  if (id === "gemini-helium") return true;
  const match = /^gemini-(\d+)(?:[.-]|$)/u.exec(id);
  return match !== null && Number(match[1]) >= 3;
}

/**
 * Gemini 3 and newer read media inside a function response. Gemini 2.5,
 * Gemma and ids of another family are not documented to.
 */
function geminiReadsFunctionResponseMedia(model: string): boolean {
  return geminiValidatesCallSignatures(model);
}

function geminiReasoningReplay(
  parts: readonly GeminiPart[],
  model: string,
): GeminiReasoningReplay {
  if (!parts.some((part) => geminiThoughtSignature(part) !== undefined)) return {};
  return {
    providerReasoningContent: JSON.stringify(parts.map((part) => {
      const { thought_signature: _signature, ...rest } = part;
      const signature = geminiThoughtSignature(part);
      return { ...rest, ...(signature !== undefined ? { thoughtSignature: signature } : {}) };
    })),
    providerReasoningProvenance: {
      provider: "gemini",
      model: canonicalGeminiModelName(model).toLowerCase(),
    },
  };
}

/** The parts this model returned for an assistant turn, when they were kept. */
function geminiStoredReplayParts(message: LLMMessage, model: string): GeminiPart[] | undefined {
  if (
    message.role !== "assistant" || !message.providerReasoningContent ||
    message.providerReasoningProvenance?.provider !== "gemini" ||
    canonicalGeminiModelName(message.providerReasoningProvenance.model).toLowerCase() !==
      canonicalGeminiModelName(model).toLowerCase()
  ) return undefined;
  try {
    const parts: unknown = JSON.parse(message.providerReasoningContent);
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every(isRecord)) return undefined;
    return parts;
  } catch {
    return undefined;
  }
}

function geminiReplayMatchesMessage(parts: readonly GeminiPart[], message: LLMMessage): boolean {
  const text = parts.filter((part) => part.thought !== true && typeof part.text === "string")
    .map((part) => part.text).join("");
  const calls = parts.flatMap((part): Record<string, unknown>[] => {
    const call = geminiFunctionCallRecord(part);
    return call === undefined ? [] : [call];
  });
  const toolCalls = message.toolCalls ?? [];
  // History edits must not resurrect removed text or tool calls from replay state.
  if (text !== messageTextContent(message.content) || calls.length !== toolCalls.length) return false;
  return calls.every((call, index) => {
    const toolCall = toolCalls[index]!;
    return call.name === toolCall.name &&
      JSON.stringify(call.args ?? {}) === JSON.stringify(parseJsonObjectText(toolCall.arguments) ?? {});
  });
}

/**
 * The model parts for an assistant turn.
 *
 * An unchanged turn of the same model goes back exactly as Google sent it.
 * When the turn changed after the model answered (a durable record whose
 * text or arguments were redacted, a call dropped by normalization, a cut
 * answer), the parts are rebuilt from the turn and each function call keeps
 * the signature of its own original part, found by call id. Signatures are
 * never moved to another call, and text signatures are kept only with their
 * unchanged text. Google validates the signature of a call, not its
 * arguments: a live Gemini 4 Argon and 3.8 Flash request with a real
 * signature on edited arguments answered 200 (2026-10-28).
 */
function geminiModelParts(message: LLMMessage, model: string): GeminiPart[] {
  const toolCalls = message.toolCalls ?? [];
  const stored = geminiStoredReplayParts(message, model);
  if (stored !== undefined && geminiReplayMatchesMessage(stored, message)) return stored;
  const textParts = [...geminiPartsFromContent(message.content)];
  const callParts = toolCalls.map((call) => geminiFunctionCallPart(call));
  if (stored === undefined) return [...textParts, ...callParts];

  const storedCalls = stored.flatMap((part) => {
    const call = geminiFunctionCallRecord(part);
    return call === undefined ? [] : [{ part, call, name: String(call.name ?? "").trim() }];
  });
  // storedCall index -> message call index
  const callForStored = new Map<number, number>();
  const signedCallParts = callParts.map((part, index) => {
    const toolCall = toolCalls[index]!;
    // Core trims the call name the model sent (tool-call-normalize.ts); the
    // rebuilt part sends the declared name, since Google refuses a call name
    // with stray whitespace (HTTP 400, live 2026-10-28).
    const name = toolCall.name.trim();
    let match = storedCalls.findIndex((stored, storedIndex) =>
      !callForStored.has(storedIndex) && nonEmptyString(stored.call.id) === toolCall.id && stored.name === name);
    // Before Gemini 3 calls carried no id: a call then matches the stored
    // call at its own position when the name agrees.
    const positional = storedCalls[index];
    if (
      match < 0 && positional !== undefined && !callForStored.has(index) &&
      nonEmptyString(positional.call.id) === undefined && positional.name === name
    ) match = index;
    if (match < 0) return part;
    callForStored.set(match, index);
    const signature = geminiThoughtSignature(storedCalls[match]!.part);
    return signature === undefined ? part : { ...part, thoughtSignature: signature };
  });
  const storedText = stored.filter((part) => part.thought !== true && typeof part.text === "string")
    .map((part) => part.text).join("");
  if (storedText !== messageTextContent(message.content)) return [...textParts, ...signedCallParts];
  // Unchanged text keeps its own parts and signatures, and every call keeps
  // the position its original part had. A call with no original part joins
  // the calls before it: Google reads a call after a text part as the start
  // of a new run that needs its own signature (HTTP 400 otherwise).
  const parts: GeminiPart[] = [];
  const placed = new Set<number>();
  let afterLastCall = -1;
  let storedCallIndex = 0;
  for (const part of stored) {
    if (geminiFunctionCallRecord(part) === undefined) {
      parts.push(part);
      continue;
    }
    const callIndex = callForStored.get(storedCallIndex);
    storedCallIndex += 1;
    if (callIndex === undefined) continue;
    parts.push(signedCallParts[callIndex]!);
    placed.add(callIndex);
    afterLastCall = parts.length;
  }
  const unplaced = signedCallParts.filter((_part, index) => !placed.has(index));
  if (afterLastCall < 0) return [...parts, ...unplaced];
  parts.splice(afterLastCall, 0, ...unplaced);
  return parts;
}

/**
 * Give every step of the current turn a signature on its first function call.
 *
 * Google finds the current turn by walking back to the newest user content
 * with standard content (anything but functionResponse parts) and validates
 * the first functionCall part of every model step after it. Live requests
 * (2026-10-28) show the rule applies to every run of adjacent calls: a call
 * that follows a text part needs its own signature. Calls this model produced
 * carry their real signature (see {@link geminiModelParts}). A run that has
 * none was produced by another model (a mid-turn model or provider fallback)
 * or its signature was lost, and Google answers HTTP 400 for it. Such a run
 * gets the documented placeholder instead. Earlier turns are not validated
 * and stay as they are.
 */
function signCurrentTurnFunctionCalls(contents: Record<string, unknown>[]): void {
  let start = 0;
  for (let index = contents.length - 1; index >= 0; index -= 1) {
    const content = contents[index]!;
    const parts = Array.isArray(content.parts) ? (content.parts as GeminiPart[]) : [];
    if (content.role === "user" && parts.some((part) => !isRecord(part.functionResponse))) {
      start = index + 1;
      break;
    }
  }
  for (let index = start; index < contents.length; index += 1) {
    const content = contents[index]!;
    if (content.role !== "model" || !Array.isArray(content.parts)) continue;
    const parts = content.parts as GeminiPart[];
    let changed = false;
    const signed = parts.map((part, partIndex) => {
      const startsRun = geminiFunctionCallRecord(part) !== undefined &&
        (partIndex === 0 || geminiFunctionCallRecord(parts[partIndex - 1]!) === undefined);
      if (!startsRun || geminiThoughtSignature(part) !== undefined) return part;
      changed = true;
      const { thought_signature: _unused, ...rest } = part;
      return { ...rest, thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE };
    });
    if (changed) content.parts = signed;
  }
}

function buildGeminiContents(messages: readonly LLMMessage[], model: string): {
  readonly contents: readonly Record<string, unknown>[];
  readonly systemInstruction?: Record<string, unknown>;
} {
  const contents: Record<string, unknown>[] = [];
  const systemParts: GeminiPart[] = [];
  const toolCallNames = new Map<string, string>();
  // Ids of the functionCall parts this request sends; a functionResponse
  // names its call by the same id.
  const sentCallIds = new Set<string>();
  // Results of one model step travel in one user content, after every call
  // of that step, as Google documents for parallel calls.
  let responses: GeminiPart[] | undefined;
  const flushResponses = () => {
    if (responses === undefined) return;
    contents.push({ role: "user", parts: responses });
    responses = undefined;
  };

  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") {
      const parts = geminiPartsFromContent(message.content);
      systemParts.push(
        ...parts.filter((part) => typeof part.text === "string"),
      );
      continue;
    }

    if (message.role === "tool") {
      const name =
        nonEmptyString(message.toolName) ??
        (message.toolCallId
          ? toolCallNames.get(message.toolCallId)
          : undefined) ??
        "tool";
      const id = message.toolCallId !== undefined && sentCallIds.has(message.toolCallId)
        ? message.toolCallId
        : undefined;
      const media = geminiFunctionResponseMedia(message.content, model);
      (responses ??= []).push({
        functionResponse: {
          ...(id !== undefined ? { id } : {}),
          name,
          response: functionResponsePayload(
            functionResponseText(message.content, media.length),
          ),
          ...(media.length > 0 ? { parts: media } : {}),
        },
      });
      continue;
    }

    flushResponses();
    const parts = message.role === "assistant"
      ? geminiModelParts(message, model)
      : [...geminiPartsFromContent(message.content)];
    if (message.role === "assistant") {
      for (const toolCall of message.toolCalls ?? []) {
        toolCallNames.set(toolCall.id, toolCall.name);
      }
      for (const part of parts) {
        const id = nonEmptyString(geminiFunctionCallRecord(part)?.id);
        if (id !== undefined) sentCallIds.add(id);
      }
    }
    if (parts.length === 0) continue;
    contents.push({
      role: message.role === "assistant" ? "model" : "user",
      parts,
    });
  }
  flushResponses();
  if (geminiValidatesCallSignatures(model)) signCurrentTurnFunctionCalls(contents);

  return {
    contents,
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: systemParts } }
      : {}),
  };
}

function geminiWireToolName(name: string): string {
  return name.startsWith("mcp.") ? encodeMcpToolNameForWire(name) : name;
}

/** Keep aliases scoped to the request that advertised them. */
function geminiToolNames(tools: readonly LLMTool[]): ReadonlyMap<string, string> {
  const lookup = new Map<string, string>();
  for (const tool of tools) {
    const canonical = tool.function.name;
    const wire = geminiWireToolName(canonical);
    const previous = lookup.get(wire);
    if (previous !== undefined && previous !== canonical) {
      throw new LLMCapabilityError("gemini", "request_features", `Tool-name collision on ${wire}`);
    }
    lookup.set(wire, canonical);
  }
  return lookup;
}

function projectGeminiHistoryToolNames(messages: readonly LLMMessage[]): LLMMessage[] {
  return messages.map((message) => ({
    ...message,
    ...(message.toolName === undefined ? {} : { toolName: geminiWireToolName(message.toolName) }),
    ...(message.toolCalls === undefined ? {} : {
      toolCalls: message.toolCalls.map((call) => ({ ...call, name: geminiWireToolName(call.name) })),
    }),
  }));
}

function geminiSchemaError(path: string, detail: string): never {
  throw new LLMCapabilityError(
    "gemini",
    "request_features",
    `Gemini cannot preserve schema at ${path}: ${detail}`,
  );
}

function geminiSchemaChildPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type GeminiResponseJsonSchemaModelFamily = "gemini" | "unknown";

interface GeminiResponseJsonSchemaCapabilities {
  readonly surface: "developer-v1beta" | "vertex-v1" | "custom-native";
  readonly modelFamily: GeminiResponseJsonSchemaModelFamily;
  readonly supportedKeywords: ReadonlySet<string>;
  readonly supportsRemoteReferences: boolean;
  readonly preservesOneOfSemantics: boolean;
  readonly supportsRequiredReferenceCycles: boolean;
}

const GEMINI_RESPONSE_JSON_SCHEMA_SUPPORTED_KEYWORDS: ReadonlySet<string> =
  new Set([
    "$id",
    "$defs",
    "$ref",
    "$anchor",
    "type",
    "format",
    "title",
    "description",
    "enum",
    "items",
    "prefixItems",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "anyOf",
    "oneOf",
    "properties",
    "additionalProperties",
    "required",
    "propertyOrdering",
  ]);

function geminiResponseJsonSchemaSurface(
  endpointPlan: GeminiEndpointPlan,
): GeminiResponseJsonSchemaCapabilities["surface"] {
  switch (endpointPlan.kind) {
    case "developer":
      return "developer-v1beta";
    case "vertex":
      return "vertex-v1";
    case "custom":
      return "custom-native";
  }
}

function geminiResponseJsonSchemaCapabilities(
  endpointPlan: GeminiEndpointPlan,
  model: string,
): GeminiResponseJsonSchemaCapabilities {
  const modelFamily = canonicalGeminiModelName(model)
    .toLowerCase()
    .startsWith("gemini-")
    ? "gemini"
    : "unknown";
  return {
    surface: geminiResponseJsonSchemaSurface(endpointPlan),
    modelFamily,
    supportedKeywords: GEMINI_RESPONSE_JSON_SCHEMA_SUPPORTED_KEYWORDS,
    supportsRemoteReferences: false,
    preservesOneOfSemantics: false,
    supportsRequiredReferenceCycles: false,
  };
}

type GeminiSchemaPropertyContext =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "required" | "optional"; name: string }>;

interface GeminiSchemaGraphEdge {
  readonly target: Record<string, unknown>;
}

interface GeminiSchemaResource {
  readonly uri: string;
  readonly root: Record<string, unknown>;
  readonly path: string;
}

interface GeminiResolvedSchemaReference {
  readonly schema: Record<string, unknown>;
  readonly resource: GeminiSchemaResource;
}

interface GeminiSchemaReference {
  readonly source: Record<string, unknown>;
  readonly path: string;
  readonly value: string;
  readonly propertyContext: GeminiSchemaPropertyContext;
  target?: Record<string, unknown>;
}

interface GeminiSchemaValidationState {
  readonly capabilities: GeminiResponseJsonSchemaCapabilities;
  readonly ancestors: Set<Record<string, unknown>>;
  readonly nodes: Set<Record<string, unknown>>;
  readonly edges: Map<Record<string, unknown>, GeminiSchemaGraphEdge[]>;
  readonly references: GeminiSchemaReference[];
  readonly nodePaths: Map<Record<string, unknown>, string>;
  readonly nodeResources: Map<Record<string, unknown>, GeminiSchemaResource>;
  readonly resources: Map<string, GeminiSchemaResource>;
  readonly anchors: Map<
    string,
    Readonly<{ schema: Record<string, unknown>; path: string }>
  >;
  analysisWork: number;
  analysisDepth: number;
}

const GEMINI_NO_PROPERTY_CONTEXT: GeminiSchemaPropertyContext = {
  kind: "none",
};
const GEMINI_INTERNAL_SCHEMA_BASE =
  "https://schema.invalid/.well-known/agenc/gemini/";
const GEMINI_JSON_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

function addGeminiSchemaEdge(
  state: GeminiSchemaValidationState,
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): void {
  const edges = state.edges.get(source) ?? [];
  edges.push({ target });
  state.edges.set(source, edges);
}

function geminiSchemaObject(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isPlainSchemaObject(value)) {
    geminiSchemaError(path, "expected a schema object");
  }
  return value;
}

const GEMINI_SCHEMA_VALIDATION_MAX_VALUES = 100_000;
const GEMINI_SCHEMA_VALIDATION_MAX_UTF8_BYTES = 1_048_576;
const GEMINI_SCHEMA_VALIDATION_MAX_DEPTH = 256;
const GEMINI_SCHEMA_ANALYSIS_MAX_WORK = 10_000;
const GEMINI_SCHEMA_ANALYSIS_MAX_DEPTH = 256;

interface GeminiSchemaCloneState {
  values: number;
  utf8Bytes: number;
  readonly ancestors: Set<object>;
}

function chargeGeminiSchemaValue(
  state: GeminiSchemaCloneState,
  path: string,
): void {
  state.values += 1;
  if (state.values > GEMINI_SCHEMA_VALIDATION_MAX_VALUES) {
    geminiSchemaError(
      path,
      `schema exceeds the ${GEMINI_SCHEMA_VALIDATION_MAX_VALUES}-value validation limit`,
    );
  }
}

function preflightGeminiSchemaChildValues(
  count: number,
  state: GeminiSchemaCloneState,
  path: string,
): void {
  if (count > GEMINI_SCHEMA_VALIDATION_MAX_VALUES - state.values) {
    geminiSchemaError(
      path,
      `schema exceeds the ${GEMINI_SCHEMA_VALIDATION_MAX_VALUES}-value validation limit`,
    );
  }
}

function chargeGeminiSchemaUtf8(
  value: string,
  state: GeminiSchemaCloneState,
  path: string,
): void {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > GEMINI_SCHEMA_VALIDATION_MAX_UTF8_BYTES - state.utf8Bytes) {
    geminiSchemaError(
      path,
      `schema exceeds the ${GEMINI_SCHEMA_VALIDATION_MAX_UTF8_BYTES}-byte UTF-8 validation limit`,
    );
  }
  state.utf8Bytes += bytes;
}

function isGeminiSchemaJsonPrimitive(
  value: unknown,
): value is null | string | number | boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function cloneGeminiSchemaValueForValidation(
  value: unknown,
  path: string,
  depth: number,
  state: GeminiSchemaCloneState,
): unknown {
  if (depth > GEMINI_SCHEMA_VALIDATION_MAX_DEPTH) {
    geminiSchemaError(
      path,
      `schema exceeds the ${GEMINI_SCHEMA_VALIDATION_MAX_DEPTH}-level validation depth limit`,
    );
  }
  chargeGeminiSchemaValue(state, path);
  if (isGeminiSchemaJsonPrimitive(value)) {
    if (typeof value === "string") {
      chargeGeminiSchemaUtf8(value, state, path);
    }
    return value;
  }
  if (typeof value !== "object") {
    geminiSchemaError(path, "expected a JSON-compatible schema value");
  }
  if (state.ancestors.has(value)) {
    geminiSchemaError(path, "the JavaScript schema value is circular");
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      preflightGeminiSchemaChildValues(value.length, state, path);
      const snapshot: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const entryPath = `${path}[${index}]`;
        if (!Object.hasOwn(value, index)) {
          geminiSchemaError(
            entryPath,
            "sparse schema arrays are not supported",
          );
        }
        const entry = value[index];
        snapshot.push(
          cloneGeminiSchemaValueForValidation(
            entry,
            entryPath,
            depth + 1,
            state,
          ),
        );
      }
      return snapshot;
    }
    const objectValue = value as Record<string, unknown>;
    const keys = Object.keys(objectValue);
    preflightGeminiSchemaChildValues(keys.length, state, path);
    for (const key of keys) {
      chargeGeminiSchemaUtf8(key, state, path);
    }
    const entries: [string, unknown][] = [];
    for (const key of keys) {
      const entry = objectValue[key];
      entries.push([
        key,
        cloneGeminiSchemaValueForValidation(
          entry,
          geminiSchemaChildPath(path, key),
          depth + 1,
          state,
        ),
      ]);
    }
    return Object.fromEntries(entries);
  } finally {
    state.ancestors.delete(value);
  }
}

function cloneGeminiSchemaForValidation(
  value: unknown,
  path: string,
): Record<string, unknown> {
  return geminiSchemaObject(
    cloneGeminiSchemaValueForValidation(value, path, 0, {
      values: 0,
      utf8Bytes: 0,
      ancestors: new Set(),
    }),
    path,
  );
}

function geminiSchemaStringArray(
  value: unknown,
  path: string,
  options: Readonly<{ nonEmpty?: boolean; unique?: boolean }> = {},
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    geminiSchemaError(path, "expected an array of strings");
  }
  const strings = value as string[];
  if (options.nonEmpty === true && strings.length === 0) {
    geminiSchemaError(path, "expected at least one string");
  }
  if (options.unique === true && new Set(strings).size !== strings.length) {
    geminiSchemaError(path, "expected unique strings");
  }
  return strings;
}

function validateGeminiSchemaType(value: unknown, path: string): void {
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || values.length === 0) {
    geminiSchemaError(
      path,
      "expected a JSON Schema type or non-empty type array",
    );
  }
  const types = values as unknown[];
  if (
    types.some(
      (entry) =>
        typeof entry !== "string" || !GEMINI_JSON_SCHEMA_TYPES.has(entry),
    )
  ) {
    geminiSchemaError(path, "contains an unsupported JSON Schema type");
  }
  if (new Set(types).size !== types.length) {
    geminiSchemaError(path, "expected unique JSON Schema types");
  }
}

function validateGeminiSchemaScalarKeyword(
  key: string,
  value: unknown,
  path: string,
): void {
  switch (key) {
    case "$id":
    case "$anchor":
      if (typeof value !== "string" || value.length === 0) {
        geminiSchemaError(path, "expected a non-empty string");
      }
      return;
    case "type":
      validateGeminiSchemaType(value, path);
      return;
    case "format":
    case "title":
    case "description":
      if (typeof value !== "string") {
        geminiSchemaError(path, "expected a string");
      }
      return;
    case "enum":
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.some(
          (entry) =>
            (typeof entry !== "string" && typeof entry !== "number") ||
            (typeof entry === "number" && !Number.isFinite(entry)),
        )
      ) {
        geminiSchemaError(path, "expected a non-empty string or number enum");
      }
      return;
    case "minItems":
    case "maxItems":
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        geminiSchemaError(path, "expected a non-negative integer");
      }
      return;
    case "minimum":
    case "maximum":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        geminiSchemaError(path, "expected a finite number");
      }
      return;
    default:
      return;
  }
}

function validateGeminiSchemaBounds(
  schema: Record<string, unknown>,
  path: string,
): void {
  if (
    typeof schema.minItems === "number" &&
    typeof schema.maxItems === "number" &&
    schema.minItems > schema.maxItems
  ) {
    geminiSchemaError(
      geminiSchemaChildPath(path, "maxItems"),
      "must be greater than or equal to minItems",
    );
  }
  if (
    typeof schema.minimum === "number" &&
    typeof schema.maximum === "number" &&
    schema.minimum > schema.maximum
  ) {
    geminiSchemaError(
      geminiSchemaChildPath(path, "maximum"),
      "must be greater than or equal to minimum",
    );
  }
}

function validateGeminiSchemaAnchorName(value: string, path: string): void {
  if (!/^[A-Za-z_][-A-Za-z0-9._]*$/u.test(value)) {
    geminiSchemaError(path, "expected a valid JSON Schema anchor name");
  }
}

function validateGeminiResponseSchemaOneOf(
  schema: Record<string, unknown>,
  path: string,
  state: GeminiSchemaValidationState,
): void {
  if (
    Object.hasOwn(schema, "oneOf") &&
    !state.capabilities.preservesOneOfSemantics
  ) {
    geminiSchemaError(
      geminiSchemaChildPath(path, "oneOf"),
      "Gemini interprets oneOf as anyOf, which would weaken validation",
    );
  }
}

function registerGeminiResponseSchemaReference(
  schema: Record<string, unknown>,
  path: string,
  propertyContext: GeminiSchemaPropertyContext,
  state: GeminiSchemaValidationState,
): void {
  if (!Object.hasOwn(schema, "$ref")) return;
  const referencePath = geminiSchemaChildPath(path, "$ref");
  if (typeof schema.$ref !== "string" || schema.$ref.trim() === "") {
    geminiSchemaError(referencePath, "expected a non-empty string");
  }
  const unsupportedSibling = Object.keys(schema).find(
    (key) => key !== "$ref" && !key.startsWith("$"),
  );
  if (unsupportedSibling !== undefined) {
    geminiSchemaError(
      geminiSchemaChildPath(path, unsupportedSibling),
      "Gemini does not allow non-$ siblings beside $ref",
    );
  }
  state.references.push({
    source: schema,
    path: referencePath,
    value: schema.$ref,
    propertyContext,
  });
}

function validateGeminiResponseSchemaKeywords(
  schema: Record<string, unknown>,
  path: string,
  state: GeminiSchemaValidationState,
): void {
  const unsupportedKeyword = Object.keys(schema).find(
    (key) => !state.capabilities.supportedKeywords.has(key),
  );
  if (unsupportedKeyword !== undefined) {
    geminiSchemaError(
      geminiSchemaChildPath(path, unsupportedKeyword),
      `keyword ${JSON.stringify(unsupportedKeyword)} is not supported by Gemini responseJsonSchema`,
    );
  }
}

function geminiResponseRequiredProperties(
  schema: Record<string, unknown>,
  path: string,
): ReadonlySet<string> {
  if (!Object.hasOwn(schema, "required")) return new Set();
  return new Set(
    geminiSchemaStringArray(
      schema.required,
      geminiSchemaChildPath(path, "required"),
      { unique: true },
    ),
  );
}

function visitGeminiResponseSchemaMap(
  schema: Record<string, unknown>,
  entry: unknown,
  key: "$defs" | "properties",
  path: string,
  required: ReadonlySet<string>,
  state: GeminiSchemaValidationState,
): void {
  const childPath = geminiSchemaChildPath(path, key);
  if (!isPlainSchemaObject(entry)) {
    geminiSchemaError(childPath, "expected a schema map");
  }
  for (const [name, child] of Object.entries(entry)) {
    const itemPath = geminiSchemaChildPath(childPath, name);
    const childSchema = geminiSchemaObject(child, itemPath);
    addGeminiSchemaEdge(state, schema, childSchema);
    const childContext =
      key === "properties"
        ? ({
            kind: required.has(name) ? "required" : "optional",
            name,
          } as const)
        : GEMINI_NO_PROPERTY_CONTEXT;
    validateGeminiJsonSchemaAt(childSchema, itemPath, childContext, state);
  }
}

function visitGeminiResponseSchemaArray(
  schema: Record<string, unknown>,
  entry: unknown,
  key: "anyOf" | "prefixItems",
  path: string,
  propertyContext: GeminiSchemaPropertyContext,
  state: GeminiSchemaValidationState,
): void {
  const childPath = geminiSchemaChildPath(path, key);
  if (!Array.isArray(entry)) {
    geminiSchemaError(childPath, "expected a schema array");
  }
  if (key === "anyOf" && entry.length === 0) {
    geminiSchemaError(childPath, "expected at least one schema");
  }
  entry.forEach((child, index) => {
    const itemPath = `${childPath}[${index}]`;
    const childSchema = geminiSchemaObject(child, itemPath);
    addGeminiSchemaEdge(state, schema, childSchema);
    validateGeminiJsonSchemaAt(childSchema, itemPath, propertyContext, state);
  });
}

function visitGeminiResponseSchemaChild(
  schema: Record<string, unknown>,
  entry: unknown,
  key: "items" | "additionalProperties",
  path: string,
  propertyContext: GeminiSchemaPropertyContext,
  state: GeminiSchemaValidationState,
): void {
  if (key === "additionalProperties" && typeof entry === "boolean") return;
  const childPath = geminiSchemaChildPath(path, key);
  const childSchema = geminiSchemaObject(entry, childPath);
  addGeminiSchemaEdge(state, schema, childSchema);
  validateGeminiJsonSchemaAt(childSchema, childPath, propertyContext, state);
}

function validateGeminiResponseSchemaEntry(
  schema: Record<string, unknown>,
  key: string,
  entry: unknown,
  path: string,
  propertyContext: GeminiSchemaPropertyContext,
  required: ReadonlySet<string>,
  state: GeminiSchemaValidationState,
): void {
  if (key === "$defs" || key === "properties") {
    visitGeminiResponseSchemaMap(schema, entry, key, path, required, state);
    return;
  }
  if (key === "anyOf" || key === "prefixItems") {
    visitGeminiResponseSchemaArray(
      schema,
      entry,
      key,
      path,
      propertyContext,
      state,
    );
    return;
  }
  if (key === "items" || key === "additionalProperties") {
    visitGeminiResponseSchemaChild(
      schema,
      entry,
      key,
      path,
      propertyContext,
      state,
    );
    return;
  }
  const childPath = geminiSchemaChildPath(path, key);
  if (key === "propertyOrdering") {
    geminiSchemaStringArray(entry, childPath, { unique: true });
    return;
  }
  if (key === "$anchor" && typeof entry === "string") {
    validateGeminiSchemaAnchorName(entry, childPath);
  }
  if (key !== "required" && key !== "$ref" && key !== "oneOf") {
    validateGeminiSchemaScalarKeyword(key, entry, childPath);
  }
}

function validateGeminiJsonSchemaAt(
  value: unknown,
  path: string,
  propertyContext: GeminiSchemaPropertyContext,
  state: GeminiSchemaValidationState,
): void {
  const schema = geminiSchemaObject(value, path);
  if (state.ancestors.has(schema)) {
    geminiSchemaError(path, "the JavaScript schema object is circular");
  }
  state.ancestors.add(schema);
  state.nodes.add(schema);
  try {
    validateGeminiResponseSchemaOneOf(schema, path, state);
    registerGeminiResponseSchemaReference(schema, path, propertyContext, state);
    validateGeminiResponseSchemaKeywords(schema, path, state);
    const required = geminiResponseRequiredProperties(schema, path);
    for (const [key, entry] of Object.entries(schema)) {
      validateGeminiResponseSchemaEntry(
        schema,
        key,
        entry,
        path,
        propertyContext,
        required,
        state,
      );
    }
    validateGeminiSchemaBounds(schema, path);
  } finally {
    state.ancestors.delete(schema);
  }
}

function decodeGeminiJsonPointerToken(token: string, path: string): string {
  if (/~(?:[^01]|$)/u.test(token)) {
    geminiSchemaError(path, "contains an invalid RFC 6901 escape");
  }
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

const GEMINI_SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);
const GEMINI_SCHEMA_ARRAY_KEYWORDS: ReadonlySet<string> = new Set([
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
]);
const GEMINI_SINGLE_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

interface GeminiSchemaChild {
  readonly schema: Record<string, unknown>;
  readonly path: string;
}

function geminiSchemaMapChildren(
  value: unknown,
  path: string,
): readonly GeminiSchemaChild[] {
  if (!isPlainSchemaObject(value)) return [];
  return Object.entries(value).flatMap(([name, child]) =>
    isPlainSchemaObject(child)
      ? [{ schema: child, path: geminiSchemaChildPath(path, name) }]
      : [],
  );
}

function geminiSchemaArrayChildren(
  value: unknown,
  path: string,
): readonly GeminiSchemaChild[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((child, index) =>
    isPlainSchemaObject(child)
      ? [{ schema: child, path: `${path}[${index}]` }]
      : [],
  );
}

function geminiSchemaChildren(
  schema: Record<string, unknown>,
  path: string,
): readonly GeminiSchemaChild[] {
  const children: GeminiSchemaChild[] = [];
  for (const [key, value] of Object.entries(schema)) {
    const childPath = geminiSchemaChildPath(path, key);
    if (GEMINI_SCHEMA_MAP_KEYWORDS.has(key)) {
      children.push(...geminiSchemaMapChildren(value, childPath));
      continue;
    }
    if (GEMINI_SCHEMA_ARRAY_KEYWORDS.has(key)) {
      children.push(...geminiSchemaArrayChildren(value, childPath));
      continue;
    }
    if (GEMINI_SINGLE_SCHEMA_KEYWORDS.has(key) && isPlainSchemaObject(value)) {
      children.push({ schema: value, path: childPath });
      continue;
    }
    if (key === "dependencies" && isPlainSchemaObject(value)) {
      children.push(...geminiSchemaMapChildren(value, childPath));
    }
  }
  return children;
}

function geminiSchemaUri(value: string, baseUri: string, path: string): URL {
  try {
    return new URL(value, baseUri);
  } catch {
    geminiSchemaError(path, "expected a valid URI-reference");
  }
}

function geminiSchemaResourceUri(url: URL): string {
  const hashIndex = url.href.indexOf("#");
  return hashIndex === -1 ? url.href : url.href.slice(0, hashIndex);
}

function geminiSchemaFragment(url: URL, path: string): string {
  const hashIndex = url.href.indexOf("#");
  if (hashIndex === -1) return "";
  try {
    return decodeURIComponent(url.href.slice(hashIndex + 1));
  } catch {
    geminiSchemaError(path, "contains invalid URI-fragment encoding");
  }
}

function geminiSchemaResourceForNode(
  schema: Record<string, unknown>,
  path: string,
  parent: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
): GeminiSchemaResource {
  if (!Object.hasOwn(schema, "$id")) return parent;
  const idPath = geminiSchemaChildPath(path, "$id");
  if (typeof schema.$id !== "string" || schema.$id.length === 0) {
    geminiSchemaError(idPath, "expected a non-empty string");
  }
  const resolved = geminiSchemaUri(schema.$id, parent.uri, idPath);
  if (geminiSchemaFragment(resolved, idPath) !== "") {
    geminiSchemaError(idPath, "must not contain a non-empty fragment");
  }
  const uri = geminiSchemaResourceUri(resolved);
  const existing = state.resources.get(uri);
  if (existing !== undefined && existing.root !== schema) {
    geminiSchemaError(
      idPath,
      `duplicates the schema resource declared at ${existing.path}`,
    );
  }
  const resource = { uri, root: schema, path };
  state.resources.set(uri, resource);
  return resource;
}

function registerGeminiSchemaResourceAnchor(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
): void {
  if (!Object.hasOwn(schema, "$anchor")) return;
  const anchorPath = geminiSchemaChildPath(path, "$anchor");
  if (typeof schema.$anchor !== "string") {
    geminiSchemaError(anchorPath, "expected a non-empty string");
  }
  validateGeminiSchemaAnchorName(schema.$anchor, anchorPath);
  const key = `${resource.uri}#${schema.$anchor}`;
  const existing = state.anchors.get(key);
  if (existing !== undefined && existing.schema !== schema) {
    geminiSchemaError(
      anchorPath,
      `duplicates the anchor declared at ${existing.path}`,
    );
  }
  state.anchors.set(key, { schema, path: anchorPath });
}

function indexGeminiSchemaResourcesAt(
  schema: Record<string, unknown>,
  path: string,
  parentResource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
): void {
  if (state.ancestors.has(schema)) {
    geminiSchemaError(path, "the JavaScript schema object is circular");
  }
  state.ancestors.add(schema);
  try {
    const resource = geminiSchemaResourceForNode(
      schema,
      path,
      parentResource,
      state,
    );
    state.nodes.add(schema);
    state.nodePaths.set(schema, path);
    state.nodeResources.set(schema, resource);
    registerGeminiSchemaResourceAnchor(schema, path, resource, state);
    for (const child of geminiSchemaChildren(schema, path)) {
      indexGeminiSchemaResourcesAt(child.schema, child.path, resource, state);
    }
  } finally {
    state.ancestors.delete(schema);
  }
}

function indexGeminiSchemaResources(
  root: Record<string, unknown>,
  path: string,
  state: GeminiSchemaValidationState,
): void {
  const initialResource = {
    uri: new URL(encodeURIComponent(path), GEMINI_INTERNAL_SCHEMA_BASE).href,
    root,
    path,
  };
  state.resources.set(initialResource.uri, initialResource);
  indexGeminiSchemaResourcesAt(root, path, initialResource, state);
}

function geminiJsonPointerArrayEntry(
  target: readonly unknown[],
  token: string,
  referencePath: string,
  referenceValue: string,
): unknown {
  if (!/^(?:0|[1-9]\d*)$/u.test(token)) {
    geminiSchemaError(
      referencePath,
      `does not resolve JSON Pointer ${referenceValue}`,
    );
  }
  const index = Number(token);
  if (!Number.isSafeInteger(index) || index >= target.length) {
    geminiSchemaError(
      referencePath,
      `does not resolve JSON Pointer ${referenceValue}`,
    );
  }
  return target[index];
}

function geminiJsonPointerObjectEntry(
  target: Record<string, unknown>,
  token: string,
  referencePath: string,
  referenceValue: string,
): unknown {
  if (!Object.hasOwn(target, token)) {
    geminiSchemaError(
      referencePath,
      `does not resolve JSON Pointer ${referenceValue}`,
    );
  }
  return target[token];
}

function geminiJsonPointerTarget(
  resource: GeminiSchemaResource,
  fragment: string,
  referencePath: string,
  referenceValue: string,
): unknown {
  let target: unknown = resource.root;
  for (const rawToken of fragment.slice(1).split("/")) {
    const token = decodeGeminiJsonPointerToken(rawToken, referencePath);
    if (Array.isArray(target)) {
      target = geminiJsonPointerArrayEntry(
        target,
        token,
        referencePath,
        referenceValue,
      );
      continue;
    }
    if (!isPlainSchemaObject(target)) {
      geminiSchemaError(
        referencePath,
        `does not resolve JSON Pointer ${referenceValue}`,
      );
    }
    target = geminiJsonPointerObjectEntry(
      target,
      token,
      referencePath,
      referenceValue,
    );
  }
  return target;
}

function geminiReferencedResource(
  resolved: URL,
  referencePath: string,
  state: GeminiSchemaValidationState,
  contract: "response" | "tool-root",
): GeminiSchemaResource | undefined {
  const resource = state.resources.get(geminiSchemaResourceUri(resolved));
  if (resource !== undefined) return resource;
  if (!state.capabilities.supportsRemoteReferences) {
    const detail =
      contract === "response"
        ? `remote references are not supported by the ${state.capabilities.surface}/${state.capabilities.modelFamily} responseJsonSchema contract`
        : "tool root references must resolve within parametersJsonSchema";
    geminiSchemaError(referencePath, detail);
  }
  return undefined;
}

function resolveGeminiSchemaReference(
  value: string,
  path: string,
  sourceResource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  contract: "response" | "tool-root" = "response",
): GeminiResolvedSchemaReference | undefined {
  const resolved = geminiSchemaUri(value, sourceResource.uri, path);
  const resource = geminiReferencedResource(resolved, path, state, contract);
  if (resource === undefined) return undefined;
  const fragment = geminiSchemaFragment(resolved, path);
  if (fragment === "") return { schema: resource.root, resource };
  if (!fragment.startsWith("/")) {
    const anchored = state.anchors.get(`${resource.uri}#${fragment}`);
    if (anchored === undefined) {
      geminiSchemaError(path, `does not resolve local anchor #${fragment}`);
    }
    return {
      schema: anchored.schema,
      resource: state.nodeResources.get(anchored.schema) ?? resource,
    };
  }
  const target = geminiJsonPointerTarget(resource, fragment, path, value);
  if (!isPlainSchemaObject(target)) {
    geminiSchemaError(
      path,
      `JSON Pointer ${value} does not identify a schema object`,
    );
  }
  if (!state.nodes.has(target)) {
    geminiSchemaError(
      path,
      `JSON Pointer ${value} identifies a schema container, not a schema object`,
    );
  }
  return {
    schema: target,
    resource: state.nodeResources.get(target) ?? resource,
  };
}

function consumeGeminiSchemaAnalysisWork(
  state: GeminiSchemaValidationState,
  path: string,
): void {
  state.analysisWork += 1;
  if (state.analysisWork > GEMINI_SCHEMA_ANALYSIS_MAX_WORK) {
    geminiSchemaError(
      path,
      `schema analysis exceeds the ${GEMINI_SCHEMA_ANALYSIS_MAX_WORK}-step work limit`,
    );
  }
}

function enterGeminiSchemaAnalysis(
  state: GeminiSchemaValidationState,
  path: string,
): () => void {
  consumeGeminiSchemaAnalysisWork(state, path);
  if (state.analysisDepth >= GEMINI_SCHEMA_ANALYSIS_MAX_DEPTH) {
    geminiSchemaError(
      path,
      `schema analysis exceeds the ${GEMINI_SCHEMA_ANALYSIS_MAX_DEPTH}-level reference and combinator depth limit`,
    );
  }
  state.analysisDepth += 1;
  return () => {
    state.analysisDepth -= 1;
  };
}

interface GeminiSchemaTraversalFrame {
  readonly node: Record<string, unknown>;
  readonly edges: readonly GeminiSchemaGraphEdge[];
  readonly parent?: Record<string, unknown>;
  nextEdge: number;
}

function geminiSchemaComponentIds(
  state: GeminiSchemaValidationState,
): Map<Record<string, unknown>, number> {
  let nextIndex = 0;
  let nextComponent = 0;
  const indexes = new Map<Record<string, unknown>, number>();
  const lowLinks = new Map<Record<string, unknown>, number>();
  const stack: Record<string, unknown>[] = [];
  const onStack = new Set<Record<string, unknown>>();
  const components = new Map<Record<string, unknown>, number>();
  const graphNodes = new Set<Record<string, unknown>>();
  for (const [source, edges] of state.edges) {
    graphNodes.add(source);
    for (const edge of edges) graphNodes.add(edge.target);
  }

  const enter = (
    node: Record<string, unknown>,
    parent?: Record<string, unknown>,
  ): GeminiSchemaTraversalFrame => {
    consumeGeminiSchemaAnalysisWork(
      state,
      state.nodePaths.get(node) ?? "schema",
    );
    const index = nextIndex++;
    indexes.set(node, index);
    lowLinks.set(node, index);
    stack.push(node);
    onStack.add(node);
    return {
      node,
      edges: state.edges.get(node) ?? [],
      ...(parent === undefined ? {} : { parent }),
      nextEdge: 0,
    };
  };

  for (const start of graphNodes) {
    if (indexes.has(start)) continue;
    const traversal: GeminiSchemaTraversalFrame[] = [enter(start)];
    while (traversal.length > 0) {
      const frame = traversal.at(-1)!;
      if (frame.nextEdge < frame.edges.length) {
        const edge = frame.edges[frame.nextEdge]!;
        frame.nextEdge += 1;
        consumeGeminiSchemaAnalysisWork(
          state,
          state.nodePaths.get(frame.node) ?? "schema",
        );
        if (!indexes.has(edge.target)) {
          traversal.push(enter(edge.target, frame.node));
          continue;
        }
        if (onStack.has(edge.target)) {
          lowLinks.set(
            frame.node,
            Math.min(
              lowLinks.get(frame.node)!,
              indexes.get(edge.target)!,
            ),
          );
        }
        continue;
      }

      traversal.pop();
      if (frame.parent !== undefined) {
        lowLinks.set(
          frame.parent,
          Math.min(
            lowLinks.get(frame.parent)!,
            lowLinks.get(frame.node)!,
          ),
        );
      }
      if (lowLinks.get(frame.node) !== indexes.get(frame.node)) continue;
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        components.set(member, nextComponent);
        if (member === frame.node) break;
      }
      nextComponent += 1;
    }
  }
  return components;
}

function validateGeminiSchemaReferences(
  state: GeminiSchemaValidationState,
): void {
  for (const reference of state.references) {
    const sourceResource = state.nodeResources.get(reference.source);
    if (sourceResource === undefined) {
      geminiSchemaError(reference.path, "has no enclosing schema resource");
    }
    const resolved = resolveGeminiSchemaReference(
      reference.value,
      reference.path,
      sourceResource,
      state,
    );
    if (resolved === undefined) continue;
    reference.target = resolved.schema;
    state.nodes.add(resolved.schema);
    addGeminiSchemaEdge(state, reference.source, resolved.schema);
  }

  if (state.capabilities.supportsRequiredReferenceCycles) return;
  const components = geminiSchemaComponentIds(state);
  for (const reference of state.references) {
    if (
      reference.target === undefined ||
      components.get(reference.source) !== components.get(reference.target) ||
      reference.propertyContext.kind === "optional"
    ) {
      continue;
    }
    const detail =
      reference.propertyContext.kind === "required"
        ? `cyclic $ref is inside required property ${JSON.stringify(reference.propertyContext.name)}`
        : "cyclic $ref is not inside a non-required property";
    geminiSchemaError(
      reference.path,
      `${detail}; Gemini allows cycles only in non-required properties`,
    );
  }
}

function createGeminiSchemaValidationState(
  capabilities: GeminiResponseJsonSchemaCapabilities,
): GeminiSchemaValidationState {
  return {
    capabilities,
    ancestors: new Set(),
    nodes: new Set(),
    edges: new Map(),
    references: [],
    nodePaths: new Map(),
    nodeResources: new Map(),
    resources: new Map(),
    anchors: new Map(),
    analysisWork: 0,
    analysisDepth: 0,
  };
}

/** Validate restrictions documented for Gemini response JSON Schema. */
function compileGeminiSchema(
  value: unknown,
  path: string,
  capabilities: GeminiResponseJsonSchemaCapabilities,
): Record<string, unknown> {
  const root = cloneGeminiSchemaForValidation(value, path);
  const state = createGeminiSchemaValidationState(capabilities);
  validateGeminiJsonSchemaAt(root, path, GEMINI_NO_PROPERTY_CONTEXT, state);
  indexGeminiSchemaResources(root, path, state);
  validateGeminiSchemaReferences(state);
  return root;
}

const GEMINI_TOOL_ROOT_TYPES: ReadonlySet<string> = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

function intersectGeminiToolRootTypes(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): Set<string> {
  return new Set([...left].filter((type) => right.has(type)));
}

function unionGeminiToolRootTypes(
  domains: readonly ReadonlySet<string>[],
): Set<string> {
  return new Set(domains.flatMap((domain) => [...domain]));
}

function geminiToolExplicitTypeDomain(value: unknown): ReadonlySet<string> {
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || values.length === 0) return new Set();
  if (
    values.some(
      (entry) =>
        typeof entry !== "string" || !GEMINI_TOOL_ROOT_TYPES.has(entry),
    )
  ) {
    return new Set();
  }
  return new Set(
    (values as string[]).flatMap((type) =>
      type === "number" ? ["integer", "number"] : [type],
    ),
  );
}

function geminiToolLiteralTypeDomain(value: unknown): ReadonlySet<string> {
  if (value === null) return new Set(["null"]);
  if (Array.isArray(value)) return new Set(["array"]);
  switch (typeof value) {
    case "boolean":
      return new Set(["boolean"]);
    case "number":
      return Number.isFinite(value)
        ? new Set([Number.isInteger(value) ? "integer" : "number"])
        : new Set();
    case "object":
      return new Set(["object"]);
    case "string":
      return new Set(["string"]);
    default:
      return new Set();
  }
}

function geminiToolSchemaLiteralDomain(
  schema: Record<string, unknown>,
): ReadonlySet<string> | undefined {
  let domain: ReadonlySet<string> | undefined;
  if (Object.hasOwn(schema, "const")) {
    domain = geminiToolLiteralTypeDomain(schema.const);
  }
  if (Object.hasOwn(schema, "enum")) {
    const enumDomain = Array.isArray(schema.enum)
      ? unionGeminiToolRootTypes(
          schema.enum.map((entry) => geminiToolLiteralTypeDomain(entry)),
        )
      : new Set<string>();
    domain =
      domain === undefined
        ? enumDomain
        : intersectGeminiToolRootTypes(domain, enumDomain);
  }
  return domain;
}

const GEMINI_TOOL_LITERAL_DOMAIN_MAX_VALUES = 256;
const GEMINI_TOOL_LITERAL_EQUALITY_MAX_NODES =
  GEMINI_SCHEMA_VALIDATION_MAX_VALUES;

type GeminiToolLiteralConstraintDomain =
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "finite"; values: readonly unknown[] }>;

type GeminiToolJsonEquality = "equal" | "different" | "unknown";

interface GeminiToolLiteralAnalysisState {
  equalityNodesRemaining: number;
  readonly visiting: Set<Record<string, unknown>>;
}

const GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN: GeminiToolLiteralConstraintDomain = {
  kind: "unknown",
};

function geminiToolJsonArraysEqual(
  left: readonly unknown[],
  right: readonly unknown[],
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolJsonEquality {
  if (left.length !== right.length) return "different";
  for (let index = 0; index < left.length; index += 1) {
    const equality = geminiToolJsonValuesEqual(
      left[index],
      right[index],
      analysis,
    );
    if (equality !== "equal") return equality;
  }
  return "equal";
}

function geminiToolJsonObjectsEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolJsonEquality {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return "different";
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key)) return "different";
    const equality = geminiToolJsonValuesEqual(left[key], right[key], analysis);
    if (equality !== "equal") return equality;
  }
  return "equal";
}

function geminiToolJsonValuesEqual(
  left: unknown,
  right: unknown,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolJsonEquality {
  if (analysis.equalityNodesRemaining === 0) return "unknown";
  analysis.equalityNodesRemaining -= 1;

  if (left === right) return "equal";
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return "different";
  }
  if (Array.isArray(left)) {
    return Array.isArray(right)
      ? geminiToolJsonArraysEqual(left, right, analysis)
      : "different";
  }
  if (Array.isArray(right)) return "different";
  return geminiToolJsonObjectsEqual(
    left as Record<string, unknown>,
    right as Record<string, unknown>,
    analysis,
  );
}

function intersectGeminiToolLiteralDomains(
  left: GeminiToolLiteralConstraintDomain,
  right: GeminiToolLiteralConstraintDomain,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  if (left.kind === "unknown") return right;
  if (right.kind === "unknown") return left;

  const values: unknown[] = [];
  for (const leftValue of left.values) {
    for (const rightValue of right.values) {
      const equality = geminiToolJsonValuesEqual(
        leftValue,
        rightValue,
        analysis,
      );
      if (equality === "unknown") return GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
      if (equality === "equal") {
        values.push(leftValue);
        break;
      }
    }
  }
  return { kind: "finite", values };
}

function geminiToolOwnLiteralDomain(
  schema: Record<string, unknown>,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  let domain = GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  if (Object.hasOwn(schema, "const")) {
    domain = { kind: "finite", values: [schema.const] };
  }
  if (Object.hasOwn(schema, "enum")) {
    let enumDomain: GeminiToolLiteralConstraintDomain;
    if (!Array.isArray(schema.enum)) {
      enumDomain = { kind: "finite", values: [] };
    } else if (schema.enum.length > GEMINI_TOOL_LITERAL_DOMAIN_MAX_VALUES) {
      enumDomain = GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
    } else {
      enumDomain = { kind: "finite", values: schema.enum };
    }
    domain = intersectGeminiToolLiteralDomains(domain, enumDomain, analysis);
  }
  return domain;
}

function geminiToolLiteralBranchDomain(
  branch: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  if (branch === true) return GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  if (branch === false || !isPlainSchemaObject(branch)) {
    return { kind: "finite", values: [] };
  }
  const resource = state.nodeResources.get(branch);
  return resource === undefined
    ? { kind: "finite", values: [] }
    : geminiToolSchemaFiniteLiteralDomain(
        branch,
        path,
        resource,
        state,
        analysis,
      );
}

function geminiToolLiteralReferenceDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  if (!Object.hasOwn(schema, "$ref")) {
    return GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  }
  const referencePath = geminiSchemaChildPath(path, "$ref");
  if (typeof schema.$ref !== "string" || schema.$ref.trim() === "") {
    geminiSchemaError(referencePath, "expected a non-empty string");
  }
  const resolved = resolveGeminiSchemaReference(
    schema.$ref,
    referencePath,
    resource,
    state,
    "tool-root",
  );
  return resolved === undefined
    ? { kind: "finite", values: [] }
    : geminiToolSchemaFiniteLiteralDomain(
        resolved.schema,
        state.nodePaths.get(resolved.schema) ?? referencePath,
        resolved.resource,
        state,
        analysis,
      );
}

function geminiToolLiteralAllOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  if (value === undefined) return GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  if (!Array.isArray(value) || value.length === 0) {
    return { kind: "finite", values: [] };
  }
  let domain = GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  for (let index = 0; index < value.length; index += 1) {
    domain = intersectGeminiToolLiteralDomains(
      domain,
      geminiToolLiteralBranchDomain(
        value[index],
        `${path}[${index}]`,
        state,
        analysis,
      ),
      analysis,
    );
  }
  return domain;
}

function geminiToolSchemaFiniteLiteralDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  analysis: GeminiToolLiteralAnalysisState,
): GeminiToolLiteralConstraintDomain {
  if (analysis.visiting.has(schema)) {
    return GEMINI_TOOL_UNKNOWN_LITERAL_DOMAIN;
  }
  const leaveAnalysis = enterGeminiSchemaAnalysis(state, path);
  analysis.visiting.add(schema);
  try {
    let domain = geminiToolOwnLiteralDomain(schema, analysis);
    domain = intersectGeminiToolLiteralDomains(
      domain,
      geminiToolLiteralReferenceDomain(schema, path, resource, state, analysis),
      analysis,
    );
    return intersectGeminiToolLiteralDomains(
      domain,
      geminiToolLiteralAllOfDomain(
        schema.allOf,
        geminiSchemaChildPath(path, "allOf"),
        state,
        analysis,
      ),
      analysis,
    );
  } finally {
    analysis.visiting.delete(schema);
    leaveAnalysis();
  }
}

const GEMINI_TOOL_NON_VALIDATING_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "$anchor",
  "$comment",
  "$defs",
  "$id",
  "$schema",
  "default",
  "deprecated",
  "description",
  "examples",
  "propertyOrdering",
  "readOnly",
  "title",
  "writeOnly",
]);

const GEMINI_TOOL_OBJECT_APPLICATOR_KEYS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "dependentRequired",
  "dependentSchemas",
  "maxProperties",
  "minProperties",
  "patternProperties",
  "properties",
  "propertyNames",
  "required",
  "unevaluatedProperties",
]);

function geminiToolObjectApplicatorDomain(
  schema: Record<string, unknown>,
): ReadonlySet<string> | undefined {
  for (const key of GEMINI_TOOL_OBJECT_APPLICATOR_KEYS) {
    if (Object.hasOwn(schema, key)) {
      return new Set(["object"]);
    }
  }
  return undefined;
}

function complementGeminiToolRootTypes(
  domain: ReadonlySet<string>,
): Set<string> {
  return new Set(
    [...GEMINI_TOOL_ROOT_TYPES].filter((type) => !domain.has(type)),
  );
}

function geminiToolSchemaAlwaysAcceptedBranchDomain(
  branch: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> {
  if (branch === true) return GEMINI_TOOL_ROOT_TYPES;
  if (branch === false || !isPlainSchemaObject(branch)) return new Set();
  const resource = state.nodeResources.get(branch);
  return resource === undefined
    ? new Set()
    : geminiToolSchemaAlwaysAcceptedDomain(
        branch,
        path,
        resource,
        state,
        visiting,
      );
}

function geminiToolSchemaAlwaysAcceptedReferenceDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (!Object.hasOwn(schema, "$ref")) return undefined;
  const referencePath = geminiSchemaChildPath(path, "$ref");
  if (typeof schema.$ref !== "string" || schema.$ref.trim() === "") {
    return new Set();
  }
  const resolved = resolveGeminiSchemaReference(
    schema.$ref,
    referencePath,
    resource,
    state,
    "tool-root",
  );
  return resolved === undefined
    ? new Set()
    : geminiToolSchemaAlwaysAcceptedDomain(
        resolved.schema,
        state.nodePaths.get(resolved.schema) ?? referencePath,
        resolved.resource,
        state,
        visiting,
      );
}

function geminiToolSchemaAlwaysAcceptedAllOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return new Set();
  return value.reduce<ReadonlySet<string>>(
    (domain, branch, index) =>
      intersectGeminiToolRootTypes(
        domain,
        geminiToolSchemaAlwaysAcceptedBranchDomain(
          branch,
          `${path}[${index}]`,
          state,
          visiting,
        ),
      ),
    GEMINI_TOOL_ROOT_TYPES,
  );
}

function geminiToolSchemaAlwaysAcceptedAnyOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return new Set();
  return unionGeminiToolRootTypes(
    value.map((branch, index) =>
      geminiToolSchemaAlwaysAcceptedBranchDomain(
        branch,
        `${path}[${index}]`,
        state,
        visiting,
      ),
    ),
  );
}

interface GeminiToolOneOfBranchDomains {
  readonly always: ReadonlySet<string>;
  readonly possible: ReadonlySet<string>;
}

function geminiToolSchemaOneOfBranchDomains(
  branch: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): GeminiToolOneOfBranchDomains {
  const always = geminiToolSchemaAlwaysAcceptedBranchDomain(
    branch,
    path,
    state,
    visiting,
  );
  if (branch === true) {
    return { always, possible: GEMINI_TOOL_ROOT_TYPES };
  }
  if (branch === false || !isPlainSchemaObject(branch)) {
    return { always, possible: new Set() };
  }
  const resource = state.nodeResources.get(branch);
  return {
    always,
    possible:
      resource === undefined
        ? new Set()
        : geminiToolSchemaRootDomain(branch, path, resource, state, visiting),
  };
}

function geminiToolOneOfAlwaysAcceptsType(
  branches: readonly GeminiToolOneOfBranchDomains[],
  type: string,
): boolean {
  const alwaysIndex = branches.findIndex((branch) => branch.always.has(type));
  if (alwaysIndex === -1) return false;
  if (
    branches.some(
      (branch, index) => index > alwaysIndex && branch.always.has(type),
    )
  ) {
    return false;
  }
  return branches.every(
    (branch, index) => index === alwaysIndex || !branch.possible.has(type),
  );
}

function geminiToolSchemaOneOfDomainMatching(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
  acceptsType: (
    branches: readonly GeminiToolOneOfBranchDomains[],
    type: string,
  ) => boolean,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return new Set();
  const branches = value.map((branch, index) =>
    geminiToolSchemaOneOfBranchDomains(
      branch,
      `${path}[${index}]`,
      state,
      visiting,
    ),
  );
  return new Set(
    [...GEMINI_TOOL_ROOT_TYPES].filter((type) => acceptsType(branches, type)),
  );
}

function geminiToolSchemaAlwaysAcceptedOneOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  return geminiToolSchemaOneOfDomainMatching(
    value,
    path,
    state,
    visiting,
    geminiToolOneOfAlwaysAcceptsType,
  );
}

function geminiToolOneOfCanAcceptType(
  branches: readonly GeminiToolOneOfBranchDomains[],
  type: string,
): boolean {
  if (!branches.some((branch) => branch.possible.has(type))) return false;
  return branches.filter((branch) => branch.always.has(type)).length < 2;
}

function geminiToolSchemaOneOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  return geminiToolSchemaOneOfDomainMatching(
    value,
    path,
    state,
    visiting,
    geminiToolOneOfCanAcceptType,
  );
}

function geminiToolSchemaAlwaysAcceptedDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> {
  if (visiting.has(schema)) return new Set();
  const leaveAnalysis = enterGeminiSchemaAnalysis(state, path);
  visiting.add(schema);
  try {
    const validatingKeys = Object.keys(schema).filter(
      (key) =>
        !GEMINI_TOOL_NON_VALIDATING_SCHEMA_KEYS.has(key) &&
        key !== "type" &&
        key !== "$ref" &&
        key !== "allOf" &&
        key !== "anyOf" &&
        key !== "oneOf",
    );
    if (validatingKeys.length > 0) return new Set();

    let domain: ReadonlySet<string> = GEMINI_TOOL_ROOT_TYPES;
    if (Object.hasOwn(schema, "type")) {
      domain = intersectGeminiToolRootTypes(
        domain,
        geminiToolExplicitTypeDomain(schema.type),
      );
    }
    domain = constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaAlwaysAcceptedReferenceDomain(
        schema,
        path,
        resource,
        state,
        visiting,
      ),
    );
    domain = constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaAlwaysAcceptedAllOfDomain(
        schema.allOf,
        geminiSchemaChildPath(path, "allOf"),
        state,
        visiting,
      ),
    );
    domain = constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaAlwaysAcceptedAnyOfDomain(
        schema.anyOf,
        geminiSchemaChildPath(path, "anyOf"),
        state,
        visiting,
      ),
    );
    return constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaAlwaysAcceptedOneOfDomain(
        schema.oneOf,
        geminiSchemaChildPath(path, "oneOf"),
        state,
        visiting,
      ),
    );
  } finally {
    visiting.delete(schema);
    leaveAnalysis();
  }
}

function geminiToolSchemaNotDomain(
  value: unknown,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (value === true) return new Set();
  if (value === false) return GEMINI_TOOL_ROOT_TYPES;
  if (!isPlainSchemaObject(value)) return new Set();
  const childResource = state.nodeResources.get(value) ?? resource;
  return complementGeminiToolRootTypes(
    geminiToolSchemaAlwaysAcceptedDomain(
      value,
      path,
      childResource,
      state,
      new Set(),
    ),
  );
}

function geminiToolSchemaReferenceDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (!Object.hasOwn(schema, "$ref")) return undefined;
  const referencePath = geminiSchemaChildPath(path, "$ref");
  if (typeof schema.$ref !== "string" || schema.$ref.trim() === "") {
    geminiSchemaError(referencePath, "expected a non-empty string");
  }
  const resolved = resolveGeminiSchemaReference(
    schema.$ref,
    referencePath,
    resource,
    state,
    "tool-root",
  );
  if (resolved === undefined) return new Set();
  return geminiToolSchemaRootDomain(
    resolved.schema,
    state.nodePaths.get(resolved.schema) ?? referencePath,
    resolved.resource,
    state,
    visiting,
  );
}

function geminiToolSchemaUnionDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return new Set();
  const domains = value.map((branch, index): ReadonlySet<string> => {
    if (branch === true) return GEMINI_TOOL_ROOT_TYPES;
    if (branch === false || !isPlainSchemaObject(branch)) return new Set();
    const resource = state.nodeResources.get(branch);
    if (resource === undefined) return new Set();
    return geminiToolSchemaRootDomain(
      branch,
      `${path}[${index}]`,
      resource,
      state,
      visiting,
    );
  });
  return unionGeminiToolRootTypes(domains);
}

function geminiToolSchemaAllOfDomain(
  value: unknown,
  path: string,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) return new Set();
  let domain = new Set(GEMINI_TOOL_ROOT_TYPES);
  value.forEach((branch, index) => {
    if (branch === true) return;
    if (branch === false || !isPlainSchemaObject(branch)) {
      domain = new Set();
      return;
    }
    const resource = state.nodeResources.get(branch);
    const branchDomain =
      resource === undefined
        ? new Set<string>()
        : geminiToolSchemaRootDomain(
            branch,
            `${path}[${index}]`,
            resource,
            state,
            visiting,
          );
    domain = intersectGeminiToolRootTypes(domain, branchDomain);
  });
  return domain;
}

function constrainGeminiToolRootDomain(
  domain: ReadonlySet<string>,
  constraint: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  return constraint === undefined
    ? domain
    : intersectGeminiToolRootTypes(domain, constraint);
}

function geminiToolSchemaRootDomain(
  schema: Record<string, unknown>,
  path: string,
  resource: GeminiSchemaResource,
  state: GeminiSchemaValidationState,
  visiting: Set<Record<string, unknown>>,
): ReadonlySet<string> {
  if (visiting.has(schema)) return GEMINI_TOOL_ROOT_TYPES;
  const leaveAnalysis = enterGeminiSchemaAnalysis(state, path);
  visiting.add(schema);
  try {
    let domain: ReadonlySet<string> = GEMINI_TOOL_ROOT_TYPES;
    if (Object.hasOwn(schema, "type")) {
      domain = intersectGeminiToolRootTypes(
        domain,
        geminiToolExplicitTypeDomain(schema.type),
      );
    }
    domain = constrainGeminiToolRootDomain(
      domain,
      geminiToolObjectApplicatorDomain(schema),
    );
    domain = constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaLiteralDomain(schema),
    );
    const reference = geminiToolSchemaReferenceDomain(
      schema,
      path,
      resource,
      state,
      visiting,
    );
    domain = constrainGeminiToolRootDomain(domain, reference);
    const allOf = geminiToolSchemaAllOfDomain(
      schema.allOf,
      geminiSchemaChildPath(path, "allOf"),
      state,
      visiting,
    );
    domain = constrainGeminiToolRootDomain(domain, allOf);
    const anyOf = geminiToolSchemaUnionDomain(
      schema.anyOf,
      geminiSchemaChildPath(path, "anyOf"),
      state,
      visiting,
    );
    domain = constrainGeminiToolRootDomain(domain, anyOf);
    const oneOf = geminiToolSchemaOneOfDomain(
      schema.oneOf,
      geminiSchemaChildPath(path, "oneOf"),
      state,
      visiting,
    );
    domain = constrainGeminiToolRootDomain(domain, oneOf);
    return constrainGeminiToolRootDomain(
      domain,
      geminiToolSchemaNotDomain(
        schema.not,
        geminiSchemaChildPath(path, "not"),
        resource,
        state,
      ),
    );
  } finally {
    visiting.delete(schema);
    leaveAnalysis();
  }
}

function validateGeminiToolSchemaRoot(
  value: unknown,
  path: string,
  capabilities: GeminiResponseJsonSchemaCapabilities,
): Record<string, unknown> {
  const root = cloneGeminiSchemaForValidation(value, path);
  const state = createGeminiSchemaValidationState(capabilities);
  indexGeminiSchemaResources(root, path, state);
  const resource = state.nodeResources.get(root);
  const literalDomain =
    resource === undefined
      ? { kind: "finite" as const, values: [] }
      : geminiToolSchemaFiniteLiteralDomain(root, path, resource, state, {
          equalityNodesRemaining: GEMINI_TOOL_LITERAL_EQUALITY_MAX_NODES,
          visiting: new Set(),
        });
  if (literalDomain.kind === "finite" && literalDomain.values.length === 0) {
    geminiSchemaError(
      path,
      "tool parametersJsonSchema has contradictory finite const/enum constraints at the root",
    );
  }
  const rootDomain =
    resource === undefined
      ? new Set<string>()
      : geminiToolSchemaRootDomain(root, path, resource, state, new Set());
  if (rootDomain.size !== 1 || !rootDomain.has("object")) {
    geminiSchemaError(
      path,
      "tool parametersJsonSchema must describe an object at the root",
    );
  }
  return root;
}

function geminiTools(
  tools: readonly LLMTool[],
  capabilities: GeminiResponseJsonSchemaCapabilities,
): readonly Record<string, unknown>[] {
  if (tools.length === 0) return [];
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: geminiWireToolName(tool.function.name),
        description: tool.function.description,
        parametersJsonSchema: validateGeminiToolSchemaRoot(
          tool.function.parameters,
          `tools[${JSON.stringify(tool.function.name)}].parameters`,
          capabilities,
        ),
      })),
    },
  ];
}

function geminiToolConfig(
  options: LLMChatOptions | undefined,
): Record<string, unknown> | undefined {
  const choice = options?.toolChoice;
  if (choice === undefined || choice === "auto") return undefined;
  if (choice === "none") {
    return { functionCallingConfig: { mode: "NONE" } };
  }
  if (choice === "required") {
    return { functionCallingConfig: { mode: "ANY" } };
  }
  return {
    functionCallingConfig: {
      mode: "ANY",
      allowedFunctionNames: [geminiWireToolName(choice.name)],
    },
  };
}

function geminiGenerationConfig(
  model: string,
  options: LLMChatOptions | undefined,
  defaultMaxTokens: number | undefined,
  schemaCapabilities: GeminiResponseJsonSchemaCapabilities,
  streaming: boolean,
): Record<string, unknown> {
  const maxOutputTokens = geminiOutputTokenCeiling(
    model,
    finiteInteger(options?.maxOutputTokens) ??
      finiteInteger(defaultMaxTokens) ??
      DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
    streaming,
  );
  const config: Record<string, unknown> = { maxOutputTokens };
  if (
    typeof options?.temperature === "number" &&
    Number.isFinite(options.temperature)
  ) {
    config.temperature = options.temperature;
  }
  if (
    options?.stopSequences !== undefined &&
    options.stopSequences.length > 0
  ) {
    config.stopSequences = [...options.stopSequences];
  }
  const level = resolveGeminiReasoningEffort(model, options?.reasoningEffort);
  if (level !== undefined) {
    config.thinkingConfig = { thinkingLevel: level };
  }
  const structuredSchema = options?.structuredOutput?.schema;
  if (options?.structuredOutput?.enabled !== false &&
      (options?.structuredOutput?.enabled || structuredSchema)) {
    config.responseMimeType = "application/json";
    if (structuredSchema) {
      config.responseJsonSchema = compileGeminiSchema(
        structuredSchema.schema,
        `structuredOutput[${JSON.stringify(structuredSchema.name)}].schema`,
        schemaCapabilities,
      );
    }
  }
  return config;
}

function cachedContentName(
  config: GeminiProviderConfig,
  options: LLMChatOptions | undefined,
): string | undefined {
  const requestKey = options?.promptCacheKey?.trim();
  if (requestKey?.startsWith("cachedContents/")) {
    return requestKey;
  }
  const configured = config.cachedContent?.trim();
  return configured?.startsWith("cachedContents/") ? configured : undefined;
}

/**
 * Ask the Gemini Developer API not to keep this request in the project's
 * AI Studio logs. Projects created on or after 2026-10-26 store
 * generateContent requests by default, and the request-level `store` field
 * overrides the project setting
 * (ai.google.dev/gemini-api/docs/logs-datasets). Google documents the field
 * for the Developer API only, so Vertex requests leave it out. A custom
 * GEMINI_BASE_URL speaks the Developer API protocol and carries it too. This
 * does not stop the abuse-monitoring logs Google keeps on every paid request.
 */
function geminiStoreField(
  endpointPlan: GeminiEndpointPlan,
): { readonly store?: false } {
  return endpointPlan.kind === "vertex" ? {} : { store: false };
}

function buildGeminiRequest(args: {
  readonly config: GeminiProviderConfig;
  readonly model: string;
  readonly messages: readonly LLMMessage[];
  readonly tools: readonly LLMTool[];
  readonly options?: LLMChatOptions;
  /** The request is a streamGenerateContent call (or counts one). */
  readonly streaming: boolean;
}): Record<string, unknown> {
  validateAgentInvocationMessageSequence(args.messages);
  geminiToolNames(args.tools);
  const contents = buildGeminiContents([
    ...(args.options?.systemPrompt
      ? [{ role: "system" as const, content: args.options.systemPrompt }]
      : []),
    ...projectGeminiHistoryToolNames(args.messages),
  ], args.model);
  const schemaCapabilities = geminiResponseJsonSchemaCapabilities(
    args.config.endpointPlan,
    args.model,
  );
  const tools = geminiTools(args.tools, schemaCapabilities);
  const toolConfig = geminiToolConfig(args.options);
  const cachedContent = cachedContentName(args.config, args.options);
  return {
    contents: contents.contents,
    ...(contents.systemInstruction
      ? { systemInstruction: contents.systemInstruction }
      : {}),
    generationConfig: geminiGenerationConfig(
      args.model,
      args.options,
      args.config.maxTokens,
      schemaCapabilities,
      args.streaming,
    ),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(cachedContent ? { cachedContent } : {}),
    ...geminiStoreField(args.config.endpointPlan),
  };
}

/**
 * Tokens the thought signatures of a request add to its prompt.
 *
 * A signature carries the thinking of its step, and Google bills that
 * thinking again as input on every later request ("Thought signatures
 * increase the input tokens billed when sent back in subsequent requests",
 * ai.google.dev/gemini-api/docs/generate-content/thinking). countTokens
 * leaves it out: in a live gemini-3.8-flash session of 33 calls it answered
 * 7,584 for a request whose promptTokenCount was 25,444, and the difference
 * was the sum of the earlier thoughtsTokenCount values on every call
 * (2026-11-15). A signature is base64 and measured 4.2 to 18 characters per
 * thought token on gemini-3.8-flash and gemini-4-argon, so a quarter of its
 * length does not undercount: over a whole request it came to 1.2 to 2.3
 * times the billed figure. The placeholder carries no thinking.
 */
function geminiReplayedThoughtTokens(contents: unknown, model: string): number {
  // Gemini 2.5 signatures are optional and were not measured.
  if (!geminiValidatesCallSignatures(model)) return 0;
  let characters = 0;
  for (const content of Array.isArray(contents) ? contents : []) {
    const parts = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
    for (const part of parts) {
      const signature = isRecord(part) ? geminiThoughtSignature(part) : undefined;
      if (signature !== undefined && signature !== GEMINI_SKIP_THOUGHT_SIGNATURE) {
        characters += signature.length;
      }
    }
  }
  return Math.ceil(characters / 4);
}

/** The largest context window of a Gemini model; a larger "window" is not a model's. */
const GEMINI_MAX_CONTEXT_WINDOW_TOKENS = 1_048_576;

/**
 * True when a model request is too small to need Google's counter.
 *
 * Text, function calls and results, inline media and signatures cost at most
 * about one token per byte of the request, so a body no larger than half the
 * context window stays far below the window. The countTokens round trip
 * (90 to 210 ms before every model call, measured 2026-11-15) then adds
 * nothing the caller's local estimate, the one every provider without a
 * counter uses, does not give. That estimate is conservative, so a session
 * with a compaction threshold set below half the window compacts on the
 * estimate instead of on Google's count.
 *
 * Google's counter stays in use where a byte count says nothing or the local
 * estimate cannot judge the content: explicit cached content (a short name
 * for a large prefix), file references, thought parts, a request that is not
 * a model call (it does not end with a user turn, as the lone assistant
 * message compaction measures), and a window larger than any Gemini model's
 * (compaction passes a byte cap there).
 */
function geminiCountIsUnneeded(
  body: Record<string, unknown>,
  contextWindowTokens: number | undefined,
): boolean {
  if (
    contextWindowTokens === undefined || !(contextWindowTokens > 0) ||
    contextWindowTokens > GEMINI_MAX_CONTEXT_WINDOW_TOKENS ||
    body.cachedContent !== undefined
  ) return false;
  const contents = Array.isArray(body.contents) ? body.contents.filter(isRecord) : [];
  if (contents.at(-1)?.role !== "user") return false;
  for (const content of contents) {
    for (const part of Array.isArray(content.parts) ? content.parts : []) {
      if (!isRecord(part) || part.fileData !== undefined || part.thought === true) return false;
    }
  }
  return Buffer.byteLength(JSON.stringify(body), "utf8") * 2 <= contextWindowTokens;
}

function validateGeminiToolCall(raw: unknown): LLMToolCall {
  const result = validateToolCallDetailed(raw);
  if (result.toolCall) return result.toolCall;
  throw new LLMProviderError(
    "gemini",
    `${GEMINI_INVALID_FUNCTION_CALL_MESSAGE}: ${
      result.failure?.message ?? "invalid payload"
    }`,
  );
}

// Gemini 3 names each functionCall part with its own id ("call_1081714");
// older models send none. A position-based id restarts at 0 in every
// response, so the second tool round of a turn repeated the first round's id
// and the session's tool-pair check rejected the turn.
const GENERATED_GEMINI_CALL_ID_PREFIX = "gemini_call_";

function geminiToolCallId(wireId: unknown): string {
  return nonEmptyString(wireId) ?? `${GENERATED_GEMINI_CALL_ID_PREFIX}${randomUUID()}`;
}

/** True for an id Core made because the model sent none (see geminiToolCallId). */
function isGeneratedGeminiCallId(id: string): boolean {
  return /^gemini_call_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id);
}

function toolCallFromGeminiFunctionCall(
  functionCall: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
): LLMToolCall {
  const wireName = String(functionCall.name ?? "");
  return validateGeminiToolCall({
    id: geminiToolCallId(functionCall.id),
    name: names.get(wireName) ?? wireName,
    arguments: JSON.stringify(
      isRecord(functionCall.args) ? functionCall.args : {},
    ),
  });
}

function readCandidateParts(
  response: Record<string, unknown>,
): readonly GeminiPart[] {
  const firstCandidate = readFirstCandidate(response);
  const content = isRecord(firstCandidate.content)
    ? firstCandidate.content
    : {};
  return Array.isArray(content.parts)
    ? (content.parts.filter(isRecord) as readonly GeminiPart[])
    : [];
}

function readFirstCandidate(
  response: Record<string, unknown>,
): Record<string, unknown> {
  return geminiCandidateRecords(response)[0] ?? {};
}

function parseGeminiResponse(
  model: string,
  response: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
  emitDiagnostic?: GeminiUsageDiagnosticSink,
): GeminiParsedResponse {
  const usage = requestUsageFromGemini(response.usageMetadata, emitDiagnostic);
  const promptBlock = readGeminiPromptBlock(response);
  if (promptBlock) {
    assertGeminiPromptBlockAllowed(promptBlock);
    return {
      content: "",
      toolCalls: [],
      usage,
      model,
      finishReason: "content_filter",
    };
  }
  if (geminiCandidateRecords(response).length === 0) {
    throw geminiMissingCandidatesError(false);
  }

  const parts = readCandidateParts(response);
  let content = "";
  const toolCalls: LLMToolCall[] = [];
  const thinking: GeminiThinkingBlock[] = [];

  for (const part of parts) {
    if (part.thought === true) {
      const text = typeof part.text === "string" ? part.text : "";
      const signature =
        nonEmptyString(part.thoughtSignature) ??
        nonEmptyString(part.thought_signature);
      if (text.length > 0 || signature) {
        thinking.push({
          text,
          redacted: text.length === 0,
          ...(signature ? { signature } : {}),
          kind: "thinking",
        });
      }
      continue;
    }
    if (typeof part.text === "string") {
      content += part.text;
      continue;
    }
    if (isRecord(part.functionCall)) {
      toolCalls.push(toolCallFromGeminiFunctionCall(part.functionCall, names));
    }
  }

  const candidate = readFirstCandidate(response);
  return {
    content,
    toolCalls,
    usage,
    model,
    ...geminiReasoningReplay(parts, model),
    ...(thinking.length > 0 ? { thinking } : {}),
    finishReason: geminiFinishReason(candidate.finishReason, toolCalls),
  };
}

function requestMetrics(args: {
  readonly messages: readonly LLMMessage[];
  readonly tools: readonly LLMTool[];
  readonly body: Record<string, unknown>;
  readonly stream: boolean;
}): LLMRequestMetrics {
  const contentLengths = args.messages.map((message) =>
    typeof message.content === "string"
      ? message.content.length
      : JSON.stringify(message.content).length,
  );
  const totalContentChars = contentLengths.reduce(
    (sum, value) => sum + value,
    0,
  );
  return {
    messageCount: args.messages.length,
    systemMessages: args.messages.filter((message) => message.role === "system")
      .length,
    userMessages: args.messages.filter((message) => message.role === "user")
      .length,
    assistantMessages: args.messages.filter(
      (message) => message.role === "assistant",
    ).length,
    toolMessages: args.messages.filter((message) => message.role === "tool")
      .length,
    totalContentChars,
    maxMessageChars:
      contentLengths.length > 0 ? Math.max(...contentLengths) : 0,
    textParts: 0,
    imageParts: 0,
    toolCount: args.tools.length,
    toolNames: args.tools.map((tool) => tool.function.name),
    toolSchemaChars: JSON.stringify(args.body.tools ?? []).length,
    serializedChars: JSON.stringify(args.body).length,
    toolsAttached: args.tools.length > 0,
    stream: args.stream,
  };
}

function withMetrics(
  parsed: GeminiParsedResponse,
  metrics: LLMRequestMetrics,
): LLMResponse {
  return {
    content: parsed.content,
    toolCalls: [...parsed.toolCalls],
    usage: parsed.usage,
    model: parsed.model,
    requestMetrics: metrics,
    ...(parsed.providerReasoningContent !== undefined ? {
      providerReasoningContent: parsed.providerReasoningContent,
      providerReasoningProvenance: parsed.providerReasoningProvenance,
    } : {}),
    ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
    finishReason: parsed.finishReason,
  };
}

function mapProviderError(error: unknown, singleAttemptPending = false): never {
  if (isFallbackTriggeredError(error)) {
    throw error;
  }
  if (error instanceof ProviderHttpError) {
    const mapped = mapLLMError("gemini", error, 0);
    // Only an initial HTTP refusal proves no generation occurred.
    // A network/5xx failure or a status raised after accepting a response can
    // hide billed work. Without singleWireAttempt an earlier retry can too.
    markLLMInitialHttpRejection(mapped, "gemini", error.status,
      singleAttemptPending && isInitialProviderHttpRejection(error));
    throw mapped;
  }
  if (error instanceof LLMProviderError) {
    throw error;
  }
  // The transport error stays underneath, as in mapLLMError: it says whether a connection came about.
  throw Object.assign(new LLMProviderError(
    "gemini",
    error instanceof Error ? error.message : String(error),
  ), { cause: error });
}

interface GeminiSseEvent {
  readonly data: Record<string, unknown>;
}

function parseGeminiSseData(raw: string): Record<string, unknown> {
  const parsed = parseProviderJson("gemini", raw, "Gemini SSE event");
  if (!isRecord(parsed)) {
    throw new LLMInvalidResponseError(
      "gemini",
      "Malformed JSON in Gemini SSE event: expected an object",
    );
  }
  return parsed;
}

function geminiRemainderIsCommentOnly(remainder: string): boolean {
  const lines = remainder.replaceAll("\r", "").split("\n");
  const nonempty = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return nonempty.length > 0 && nonempty.every((line) => line.startsWith(":"));
}

function geminiEventsFromEofRemainder(remainder: string): {
  readonly events: readonly GeminiSseEvent[];
  readonly done: boolean;
} {
  if (geminiRemainderIsCommentOnly(remainder)) {
    return { events: [], done: false };
  }
  const flushed = parseSSEFrames(`${remainder}\n\n`, "gemini");
  const events: GeminiSseEvent[] = [];
  for (const frame of flushed.frames) {
    if (!frame.data) continue;
    if (frame.data === "[DONE]") return { events, done: true };
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.data) as unknown;
    } catch {
      throw new LLMStreamTruncatedError(
        "gemini",
        "Gemini SSE stream ended with an unterminated event",
      );
    }
    if (!isRecord(parsed)) {
      throw new LLMInvalidResponseError(
        "gemini",
        "Malformed JSON in Gemini SSE event: expected an object",
      );
    }
    events.push({ data: parsed });
  }
  if (events.length === 0) {
    throw new LLMStreamTruncatedError(
      "gemini",
      "Gemini SSE stream ended with an unterminated event",
    );
  }
  return { events, done: false };
}

function geminiSseEventsFromFrames(
  frames: readonly { readonly data?: string }[],
): { readonly events: readonly GeminiSseEvent[]; readonly done: boolean } {
  const events: GeminiSseEvent[] = [];
  for (const frame of frames) {
    if (!frame.data) continue;
    // `[DONE]` is a proxy terminal. Returning here lets the reader stop
    // even when the socket stays open after the marker.
    if (frame.data === "[DONE]") return { events, done: true };
    events.push({ data: parseGeminiSseData(frame.data) });
  }
  return { events, done: false };
}

async function* readGeminiSseEvents(
  response: ProviderHttpStreamResponse,
): AsyncGenerator<GeminiSseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response) {
    buffer += decoder.decode(chunk.value, { stream: true });
    const parsed = parseSSEFrames(buffer, "gemini");
    buffer = parsed.remaining;
    const batch = geminiSseEventsFromFrames(parsed.frames);
    for (const event of batch.events) yield event;
    if (batch.done) return;
  }
  buffer += decoder.decode();
  const parsed = parseSSEFrames(buffer, "gemini");
  const batch = geminiSseEventsFromFrames(parsed.frames);
  for (const event of batch.events) yield event;
  if (batch.done) return;
  if (parsed.remaining.trim().length > 0) {
    const tail = geminiEventsFromEofRemainder(parsed.remaining);
    for (const event of tail.events) yield event;
  }
}

class GeminiStreamState {
  content = "";
  usage: LLMUsage = coerceUsage({});
  model: string;
  finishReason: LLMResponse["finishReason"] | undefined;
  sawTerminal = false;
  readonly toolCalls: LLMToolCall[] = [];
  readonly thinking: GeminiThinkingBlock[] = [];
  private readonly parts: GeminiPart[] = [];
  private thinkingOpen = new Set<number>();
  private readonly emitDiagnostic?: GeminiUsageDiagnosticSink;
  private promptBlocked = false;
  private sawCandidate = false;

  constructor(
    model: string,
    private readonly names: ReadonlyMap<string, string>,
    emitDiagnostic?: GeminiUsageDiagnosticSink,
  ) {
    this.model = model;
    this.emitDiagnostic = emitDiagnostic;
  }

  consumeResponse(
    response: Record<string, unknown>,
    onChunk: StreamProgressCallback,
  ): void {
    if (response.usageMetadata) {
      this.usage = requestUsageFromGemini(
        response.usageMetadata,
        this.emitDiagnostic,
      );
    }
    const promptBlock = readGeminiPromptBlock(response);
    if (promptBlock) {
      assertGeminiPromptBlockAllowed(promptBlock);
      this.promptBlocked = true;
      this.sawTerminal = true;
      this.finishReason = "content_filter";
      return;
    }
    if (this.promptBlocked) return;
    if (geminiCandidateRecords(response).length > 0) {
      this.sawCandidate = true;
    }
    const candidate = readFirstCandidate(response);
    const parts = readCandidateParts(response);
    this.parts.push(...parts);
    for (const [index, part] of parts.entries()) {
      this.consumePart(part, index, onChunk);
    }
    const rawFinishReason = nonEmptyString(candidate.finishReason);
    if (rawFinishReason !== undefined) {
      this.sawTerminal = true;
    }
    if (this.sawTerminal) {
      this.finishReason = geminiFinishReason(
        rawFinishReason,
        this.toolCalls,
      );
    }
  }

  finalize(onChunk: StreamProgressCallback): LLMResponse {
    if (!this.promptBlocked && !this.sawCandidate) {
      throw geminiMissingCandidatesError(true);
    }
    for (const index of Array.from(this.thinkingOpen)) {
      onChunk({ content: "", done: false, thinkingBlockStop: { index } });
      this.thinkingOpen.delete(index);
    }
    if (!this.sawTerminal) {
      throw new LLMStreamTruncatedError(
        "gemini",
        "Gemini SSE stream closed before a candidate finishReason",
      );
    }
    onChunk({
      content: "",
      done: true,
      ...(this.toolCalls.length > 0 ? { toolCalls: this.toolCalls } : {}),
    });
    return {
      content: this.content,
      toolCalls: this.toolCalls,
      usage: this.usage,
      model: this.model,
      ...geminiReasoningReplay(this.parts, this.model),
      ...(this.thinking.length > 0 ? { thinking: this.thinking } : {}),
      finishReason: this.finishReason ?? "stop",
    };
  }

  private consumePart(
    part: GeminiPart,
    index: number,
    onChunk: StreamProgressCallback,
  ): void {
    if (part.thought === true) {
      const delta = typeof part.text === "string" ? part.text : "";
      const signature =
        nonEmptyString(part.thoughtSignature) ??
        nonEmptyString(part.thought_signature);
      if (!this.thinkingOpen.has(index)) {
        this.thinkingOpen.add(index);
        onChunk({
          content: "",
          done: false,
          thinkingBlockStart: { index, redacted: delta.length === 0 },
        });
      }
      if (delta.length > 0) {
        onChunk({
          content: "",
          done: false,
          thinkingDelta: { index, delta },
        });
      }
      if (delta.length > 0 || signature) {
        this.thinking.push({
          text: delta,
          redacted: delta.length === 0,
          ...(signature ? { signature } : {}),
          kind: "thinking",
        });
      }
      return;
    }
    if (typeof part.text === "string" && part.text.length > 0) {
      this.content += part.text;
      onChunk({ content: part.text, done: false });
      return;
    }
    if (isRecord(part.functionCall)) {
      const toolCall = toolCallFromGeminiFunctionCall(
        part.functionCall,
        this.names,
      );
      this.toolCalls.push(toolCall);
      const startChunk: LLMStreamChunk = {
        content: "",
        done: false,
        toolInputBlockStart: {
          callId: toolCall.id,
          index: this.toolCalls.length - 1,
          contentBlock: {
            type: "tool_use",
            id: toolCall.id,
            name: toolCall.name,
            input: parseJsonObjectText(toolCall.arguments) ?? {},
          },
        },
      };
      onChunk(startChunk);
      onChunk({
        content: "",
        done: false,
        toolInputDelta: {
          callId: toolCall.id,
          index: this.toolCalls.length - 1,
          partialJson: toolCall.arguments,
        },
      });
    }
  }
}

/**
 * Models whose small requests miss Google's implicit cache and that accept
 * an explicit one (prefix-cache.ts). gemini-3.8-flash is left out: its
 * implicit cache starts near 2,700 prompt tokens and then covers the whole
 * history but the last 2,000 tokens, which an explicit cache would turn off.
 */
function geminiUsesPrefixCache(model: string): boolean {
  const name = canonicalGeminiModelName(model);
  return name === "gemini-3.1-pro-preview" || name === "gemini-3.1-pro-preview-customtools";
}

/**
 * The largest request that names the prefix cache. A request with an
 * explicit cache gets no implicit caching, and gemini-3.1-pro-preview's
 * implicit cache covered requests from about 10,700 tokens (smallest cached
 * part seen: 8,555 tokens). A Light request measured 4.7 bytes per prompt
 * token, so larger requests carry their head and leave the history to the
 * implicit cache.
 */
export const GEMINI_PREFIX_CACHE_MAX_REQUEST_BYTES = 40_000;

/** One prefix cache per endpoint and credential, shared by rebuilt providers. */
const geminiPrefixCaches = new Map<string, GeminiPrefixCache>();

export class GeminiProvider implements LLMProvider {
  readonly name = "gemini";
  readonly tokenCountCapability: ProviderTokenCountCapability;

  private readonly config: GeminiProviderConfig;
  private readonly client: ProviderHttpClient;
  private readonly prefixCacheScope: string;

  constructor(config: GeminiProviderConfig) {
    assertNoGeminiAuthDefaultHeaders(config.defaultHeaders);
    this.config = { ...config };
    // The scope never leaves the process: a cache belongs to one credential.
    this.prefixCacheScope = createHash("sha256")
      .update(JSON.stringify([geminiEndpointFor(this.config.endpointPlan), this.config.credentialPlan ?? null]))
      .digest("hex");
    this.client = new ProviderHttpClient({
      providerName: this.name,
      baseURL: geminiEndpointFor(this.config.endpointPlan),
      model: this.config.model,
      defaultHeaders: this.config.defaultHeaders,
      resolveAuthHeaders: () => resolveGeminiAuthHeaders(this.config),
      timeoutMs: this.config.timeoutMs,
      fetchImpl: this.config.fetchImpl,
      providerFallback: this.config.providerFallback,
      emitWarning: this.config.emitWarning,
      onCapabilityDrift: this.config.onCapabilityDrift,
      supportsStreaming: true,
    });
    this.tokenCountCapability = Object.freeze({
      capabilityVersion: "gemini-generate-content-count-tokens-v1",
      adapterRevision: "gemini-generate-content-wire-v1",
      configurationRevision: createTokenAccountingConfigurationRevision({
        cachedContent: this.config.cachedContent ?? null,
        defaultHeaders: this.config.defaultHeaders ?? {},
        systemPrompt: this.config.systemPrompt ?? "",
        tools: this.config.tools ?? [],
      }),
      countTokens: (request: TokenAccountingRequest, signal: AbortSignal) =>
        this.countRequestTokens(request, signal),
    });
  }

  validateRequest(_messages: readonly LLMMessage[], options: LLMChatOptions): void {
    const model = options.model?.trim() || this.config.model;
    const tools = options.tools ?? this.config.tools ?? [];
    const capabilities = geminiResponseJsonSchemaCapabilities(this.config.endpointPlan, model);
    geminiToolNames(tools);
    geminiTools(tools, capabilities);
    geminiGenerationConfig(model, options, this.config.maxTokens, capabilities, true);
  }

  private async countRequestTokens(
    accountingRequest: TokenAccountingRequest,
    signal: AbortSignal,
  ): Promise<ProviderNativeTokenCountResult> {
    const model =
      accountingRequest.options.model?.trim() ||
      accountingRequest.model ||
      this.config.model;
    const tools = accountingRequest.options.tools
      ? [...accountingRequest.options.tools]
      : (this.config.tools ?? []);
    const generateContentRequest = buildGeminiRequest({
      config: this.config,
      model,
      messages: accountingRequest.messages,
      tools,
      options: accountingRequest.options,
      // Counts the request the agent loop streams.
      streaming: true,
    });
    if (geminiCountIsUnneeded(generateContentRequest, accountingRequest.contextWindowTokens)) {
      // Rejecting hands the count to the token accounting service's local
      // estimate without a request on the wire.
      throw new Error(
        "Gemini token counting skipped: the request is far below the context window",
      );
    }
    const vertexCount = this.config.endpointPlan.kind === "vertex";
    if (
      vertexCount &&
      (generateContentRequest.toolConfig !== undefined ||
        generateContentRequest.cachedContent !== undefined)
    ) {
      // Vertex's documented CountTokens request mirrors the prompt, tools,
      // system instruction, and generation config, but has no toolConfig or
      // cachedContent fields. Falling back preserves the fail-closed coverage
      // contract instead of claiming that an incomplete request was counted.
      throw new Error(
        "Vertex Gemini token counting cannot represent tool choice or cached content",
      );
    }
    const session = this.client.createTurnSession({
      wireApi: "custom",
      fetchImpl: geminiTransportFetch(model, this.config.fetchImpl),
    });
    const response = await session.requestJson<Record<string, unknown>>({
      path: modelPath(model, "countTokens"),
      method: "POST",
      body: vertexCount
        ? generateContentRequest
        : {
            generateContentRequest: {
              model: geminiCountModelResource(model),
              ...generateContentRequest,
            },
          },
      signal,
      retryBudget: { maxRetries: 0 },
      singleWireAttempt: true,
    });
    const countedTokens = response.data.totalTokens;
    if (
      typeof countedTokens !== "number" ||
      !Number.isSafeInteger(countedTokens) ||
      countedTokens < 0
    ) {
      throw new Error("Gemini token counter returned invalid totalTokens");
    }
    const inputTokens = countedTokens === 0
      ? 0
      : countedTokens + geminiReplayedThoughtTokens(generateContentRequest.contents, model);
    return {
      inputTokens,
      complete: true,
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

  /**
   * The request as it goes on the wire: with the explicit prefix cache in
   * place of the system instruction and tools when one is ready and pays
   * (prefix-cache.ts). `GEMINI_CACHED_CONTENT=off`, or a cache of the
   * user's own, turns this off.
   */
  private withPrefixCache(
    model: string,
    body: Record<string, unknown>,
  ): { readonly body: Record<string, unknown>; readonly cacheName?: string } {
    if (
      // Google's own endpoint only: Vertex has other rules, and a custom
      // GEMINI_BASE_URL may not serve cachedContents at all.
      this.config.endpointPlan.kind !== "developer" ||
      this.config.cachedContent !== undefined ||
      !geminiUsesPrefixCache(model) ||
      body.cachedContent !== undefined || body.toolConfig !== undefined ||
      body.systemInstruction === undefined || body.tools === undefined ||
      Buffer.byteLength(JSON.stringify(body), "utf8") > GEMINI_PREFIX_CACHE_MAX_REQUEST_BYTES
    ) return { body };
    let cache = geminiPrefixCaches.get(this.prefixCacheScope);
    if (cache === undefined) {
      cache = new GeminiPrefixCache();
      geminiPrefixCaches.set(this.prefixCacheScope, cache);
    }
    const cacheName = cache.lookup(
      canonicalGeminiModelName(model), body.systemInstruction, body.tools,
      (request) => this.createPrefixCache(request),
    );
    if (cacheName === undefined) return { body };
    const { systemInstruction: _systemInstruction, tools: _tools, ...rest } = body;
    return { body: { ...rest, cachedContent: cacheName }, cacheName };
  }

  private async createPrefixCache(body: Record<string, unknown>): Promise<string> {
    // A client of its own, without the warning, capability-drift and
    // fallback hooks: a refused creation is not a failure of the session's
    // model and must not be shown or counted as one.
    const client = new ProviderHttpClient({
      providerName: this.name,
      baseURL: geminiEndpointFor(this.config.endpointPlan),
      model: this.config.model,
      defaultHeaders: this.config.defaultHeaders,
      resolveAuthHeaders: () => resolveGeminiAuthHeaders(this.config),
      timeoutMs: 30_000,
      fetchImpl: this.config.fetchImpl,
      supportsStreaming: false,
    });
    const response = await client.createTurnSession({ wireApi: "custom" })
      .requestJson<Record<string, unknown>>({
        path: "/cachedContents",
        method: "POST",
        body,
        timeoutMs: 30_000,
        retryBudget: { maxRetries: 0 },
        singleWireAttempt: true,
      });
    const name = response.data.name;
    if (typeof name !== "string") throw new Error("Gemini cachedContents returned no name");
    return name;
  }

  async chat(
    messages: LLMMessage[],
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const model = options?.model?.trim() || this.config.model;
    const tools = options?.tools
      ? [...options.tools]
      : (this.config.tools ?? []);
    const toolNames = geminiToolNames(tools);
    const body = buildGeminiRequest({
      config: this.config,
      model,
      messages,
      tools,
      options,
      streaming: false,
    });
    const metrics = requestMetrics({ messages, tools, body, stream: false });

    let singleAttemptPending = options?.singleWireAttempt === true;
    try {
      const session = this.client.createTurnSession({
        wireApi: "custom",
        fetchImpl: geminiTransportFetch(model, this.config.fetchImpl),
      });
      const response = await session.requestJson<Record<string, unknown>>({
        path: modelPath(model, "generateContent"),
        method: "POST",
        body,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
        providerFallback: this.config.providerFallback
          ? {
              ...this.config.providerFallback,
              ...(options?.singleWireAttempt ? { maxFailures: 1 } : {}),
            }
          : undefined,
        singleWireAttempt: options?.singleWireAttempt,
      });
      singleAttemptPending = false;
      return withMetrics(
        parseGeminiResponse(
          model,
          response.data,
          toolNames,
          this.config.emitDiagnostic,
        ),
        metrics,
      );
    } catch (error) {
      mapProviderError(error, singleAttemptPending);
    }
  }

  async chatStream(
    messages: LLMMessage[],
    onChunk: StreamProgressCallback,
    options?: LLMChatOptions,
  ): Promise<LLMResponse> {
    const model = options?.model?.trim() || this.config.model;
    const tools = options?.tools
      ? [...options.tools]
      : (this.config.tools ?? []);
    const toolNames = geminiToolNames(tools);
    const body = buildGeminiRequest({
      config: this.config,
      model,
      messages,
      tools,
      options,
      streaming: true,
    });
    const metrics = requestMetrics({ messages, tools, body, stream: true });
    const wire = this.withPrefixCache(model, body);

    let singleAttemptPending = options?.singleWireAttempt === true;
    try {
      const session = this.client.createTurnSession({
        wireApi: "custom",
        fetchImpl: geminiTransportFetch(model, this.config.fetchImpl),
      });
      const response = await session.requestStream({
        path: modelPath(model, "streamGenerateContent"),
        method: "POST",
        headers: { accept: "text/event-stream" },
        query: { alt: "sse" },
        body: wire.body,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
        providerFallback: this.config.providerFallback
          ? {
              ...this.config.providerFallback,
              ...(options?.singleWireAttempt ? { maxFailures: 1 } : {}),
            }
          : undefined,
        singleWireAttempt: options?.singleWireAttempt,
        retryBudget: { maxRetries: 0 },
      });
      singleAttemptPending = false;
      const state = new GeminiStreamState(
        model,
        toolNames,
        this.config.emitDiagnostic,
      );
      for await (const event of readGeminiSseEvents(response)) {
        state.consumeResponse(event.data, onChunk);
      }
      return {
        ...state.finalize(onChunk),
        requestMetrics: metrics,
      };
    } catch (error) {
      if (
        wire.cacheName !== undefined && error instanceof ProviderHttpError &&
        [400, 403, 404].includes(error.status) && isInitialProviderHttpRejection(error)
      ) {
        // The API refused the request that named the cache before sampling
        // anything. The head is not cached again, and the turn's reconnect
        // policy sends the request once more, this time with its head: no
        // retry happens beneath the budget lease. A refusal that had another
        // cause comes back on that attempt and is reported then.
        geminiPrefixCaches.get(this.prefixCacheScope)?.refuse(wire.cacheName);
        throw new LLMRequestRebuiltError(
          this.name,
          "Gemini refused the request that named the prefix cache; the next attempt carries the system instruction and tools",
        );
      }
      mapProviderError(error, singleAttemptPending);
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const session = this.client.createTurnSession({ wireApi: "custom" });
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
    return {
      provider: this.name,
      model: this.config.model,
      usageReporting: "authoritative" as const,
      supportsMaxOutputTokens: true,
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
}
