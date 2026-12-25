import { isDeepSeekInterruption } from "../providers/deepseek/finish-reason.js";
import { supportsDeepSeekAppTools } from "../providers/deepseek/app-tools.js";
import {
  decodeDeepSeekWebReplay, encodeDeepSeekWebReplay, deepSeekWebUsage,
  deepSeekWebEvidence, renderDeepSeekWebResponse,
} from "./deepseek-web-tools.js";
import { oneShotFastModeActive } from "../../one-shot-fast-mode.js";
/**
 * Chat Completions wire shim.
 *
 * @module
 */

import { createHash, randomUUID } from "node:crypto";
import { isKnownEmptyProviderReasoning } from "../types.js";
import { withResponseDetailSystemPrompt } from "../../prompts/response-detail.js";
import type {
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMTool,
  LLMToolCall,
  ProviderReasoningProvenance,
} from "../types.js";
import { estimateUtf8TokenUnits } from "../token-accounting.js";
import {
  buildStructuredOutputTextFormat,
  parseStructuredOutputText,
} from "../structured-output.js";
import { openAiAcceptsSamplingTemperature } from "../registry/openai-reasoning-models.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../openai-compatible-token-limits.js";
import {
  assistantTextFromContentBlocks,
  thinkingTextFromContentBlocks,
  applyToolResultImagePolicyForWire,
  coerceUsage,
  collectRequestMetrics,
  messageTextContent,
  normalizeFinishReason,
  normalizeToolCallsStrict,
  openAiServedSpeed,
  parseOpenAIToolChoice,
  prepareMessagesForWire,
  serializeProviderToolArguments,
  splitSystemPromptOnDynamicBoundary,
  toOpenAIMessageContent,
  toOpenAIToolMessageContent,
  withEndpointMarkers,
  withSerializedMetrics,
  withoutVolatileBoundary,
} from "./shared.js";
import { toChatCompletionsTools } from "./tools.js";
import {
  afterLeadingSetupReminders,
  sessionTailReminder,
} from "./shared-prefix-tail.js";
import {
  decodeMcpToolNameFromWire,
  encodeMcpToolNameForWire,
} from "./mcp-tool-naming.js";
import type { ChatCompletionsCapabilityHints } from "./capability-gating.js";
import {
  applyCerebrasImageInputContract,
  assertCerebrasRequestPayloadSize,
  buildCerebrasStructuredOutputTextFormat,
} from "./cerebras-contract.js";
import { splitLeadingThinkBlock } from "./think-tags.js";
import {
  decodeReasoningDetailsReplay,
  encodeReasoningDetailsReplay,
} from "./reasoning-details.js";
import { normalizePromptCacheKey } from "../prompt-cache-key.js";
import { applyZaiImageInputContract } from "./zai-contract.js";
import { applyQwenKimiImageInputContract } from "./qwen-contract.js";
import {
  applyKimiImageInputContract,
  assertKimiRequestPayloadSize,
  kimiCacheWriteUsage,
} from "./kimi-contract.js";
import {
  LLMContextWindowExceededError,
  LLMInvalidResponseError,
  LLMStreamTruncatedError,
} from "../errors.js";

export interface ChatCompletionsRequestOptions {
  readonly model: string;
  readonly messages: readonly LLMMessage[];
  readonly tools: readonly LLMTool[];
  readonly options?: LLMChatOptions;
  readonly maxTokens?: number;
  readonly maxTokenField?: ChatCompletionsMaxTokenField;
  /** Trusted managed attempt identity; never serialized into the request body. */
  readonly toolCallIdNamespace?: string;
  /**
   * Per-provider capability hints. Adapters populate this so the
   * wire builder can strip fields the destination provider rejects.
   * For example `service_tier` is recognized only by explicit
   * provider contracts, and `reasoning_effort` only applies to a
   * handful of model families. Backward-compatible: when undefined,
   * current behavior is preserved (all caller-supplied fields are
   * sent).
   */
  readonly providerCapabilityHints?: ChatCompletionsCapabilityHints;
  /**
   * The session's shared-prefix switch (`AGENC_SHARED_PREFIX_TAIL`), read by
   * the adapter from the session environment. Only a provider whose hints set
   * `sharesPromptPrefixAcrossSessions` uses the layout; `false` turns it off
   * and `undefined` leaves it on.
   */
  readonly sharedPrefixTail?: boolean;
}

export type ChatCompletionsMaxTokenField =
  | "max_tokens"
  | "max_completion_tokens";

export interface ChatCompletionsRequestMetadata {
  readonly model: string;
  readonly messageCount: number;
  readonly roleSequence: readonly string[];
  readonly estimatedPromptTokens: number;
  readonly maxTokens?: number;
  readonly maxTokenField?: ChatCompletionsMaxTokenField;
  readonly toolsAttached: boolean;
  readonly toolCount: number;
}

const DEFAULT_CHAT_COMPLETIONS_MAX_TOKENS = DEFAULT_MAX_OUTPUT_TOKENS;

function positiveInteger(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : undefined;
}

function assertToolDefinitionLimit(
  count: number,
  limit: number | undefined,
): void {
  if (limit === undefined || count <= limit) return;
  throw new RangeError(
    `Chat-completions provider accepts at most ${limit} tools; received ${count}. ` +
      "Reduce the active tool set or use deferred tool discovery.",
  );
}

function systemPromptParts(
  messages: readonly LLMMessage[],
  options: LLMChatOptions | undefined,
  optionPromptOverride?: string,
): readonly string[] {
  const parts: string[] = [];
  const optionPrompt = (optionPromptOverride ?? options?.systemPrompt)?.trim();
  if (optionPrompt) parts.push(options?.systemPromptLayout === "single"
    ? optionPrompt : withoutVolatileBoundary(optionPrompt));
  for (const message of messages) {
    if (message.role !== "system" && message.role !== "developer") continue;
    const text = messageTextContent(message.content).trim();
    if (text.length > 0) parts.push(text);
  }
  return parts;
}

interface ReasoningToolContinuationGroup {
  readonly assistant: LLMMessage;
  readonly reasoningContent: string;
  readonly toolCallIds: readonly string[];
}

interface ReasoningToolContinuation {
  readonly groups: readonly ReasoningToolContinuationGroup[];
}

function reasoningToolContinuation(
  messages: readonly LLMMessage[],
  provenance: ProviderReasoningProvenance | undefined,
): ReasoningToolContinuation | undefined {
  if (provenance === undefined || messages.length < 2) return undefined;
  let userIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      userIndex = index;
      break;
    }
  }
  if (userIndex < 0 || userIndex === messages.length - 1) return undefined;

  const groups: ReasoningToolContinuationGroup[] = [];
  const seenToolCallIds = new Set<string>();
  let index = userIndex + 1;
  while (index < messages.length) {
    const assistant = messages[index];
    if (
      assistant?.role !== "assistant" ||
      !assistant.toolCalls?.length ||
      typeof assistant.providerReasoningContent !== "string" ||
      (assistant.providerReasoningContent.length === 0 && !isKnownEmptyProviderReasoning(
        assistant.providerReasoningContent, assistant.providerReasoningProvenance,
      )) ||
      assistant.providerReasoningProvenance === undefined
    ) {
      return undefined;
    }
    const source = assistant.providerReasoningProvenance;
    if (
      source.provider.trim().toLowerCase() !==
        provenance.provider.trim().toLowerCase() ||
      source.model.trim().toLowerCase() !==
        provenance.model.trim().toLowerCase()
    ) {
      return undefined;
    }

    const toolCallIds = assistant.toolCalls.map((call) => call.id.trim());
    if (
      toolCallIds.some((id) => id.length === 0 || seenToolCallIds.has(id)) ||
      new Set(toolCallIds).size !== toolCallIds.length
    ) {
      return undefined;
    }
    index += 1;
    // Parallel tools may finish in a different order from the assistant's
    // calls. Match this contiguous batch by ID without reordering messages or
    // reasoning blocks; every call must still have exactly one result.
    const pendingToolCallIds = new Set(toolCallIds);
    while (pendingToolCallIds.size > 0) {
      const result = messages[index];
      const resultId = result?.toolCallId?.trim();
      if (
        result?.role !== "tool" ||
        resultId === undefined ||
        !pendingToolCallIds.delete(resultId)
      ) {
        return undefined;
      }
      seenToolCallIds.add(resultId);
      index += 1;
    }
    groups.push({
      assistant,
      reasoningContent: assistant.providerReasoningContent,
      toolCallIds,
    });
  }
  return groups.length > 0 ? { groups } : undefined;
}

function sameReasoningToolContinuation(
  left: ReasoningToolContinuation | undefined,
  right: ReasoningToolContinuation | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  return left.groups.length === right.groups.length &&
    left.groups.every((group, index) => {
      const other = right.groups[index];
      return other !== undefined &&
        group.reasoningContent === other.reasoningContent &&
        group.toolCallIds.length === other.toolCallIds.length &&
        group.toolCallIds.every((id, toolIndex) =>
          id === other.toolCallIds[toolIndex]
        );
    });
}

function reasoningHistoryFingerprint(
  messages: readonly LLMMessage[],
  mergeConsecutiveUserText = false,
): string {
  const comparable: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const tail = comparable.at(-1);
    if (
      mergeConsecutiveUserText &&
      tail?.role === "user" &&
      message.role === "user" &&
      tail.mergeBoundary !== true &&
      message.runtimeOnly?.mergeBoundary === undefined &&
      typeof tail.content === "string" &&
      typeof message.content === "string"
    ) {
      tail.content = `${tail.content}\n\n${message.content}`;
      continue;
    }
    comparable.push({
      role: message.role,
      content: message.content,
      toolCalls: message.toolCalls?.map((call) => ({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      })),
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      providerReasoningContent: message.providerReasoningContent,
      providerReasoningProvenance: message.providerReasoningProvenance,
      mergeBoundary: message.runtimeOnly?.mergeBoundary !== undefined,
    });
  }
  return JSON.stringify(comparable);
}

/** Efforts that turn MiniMax-M3's two-position thinking switch off. */
const MINIMAX_THINKING_OFF_EFFORTS: ReadonlySet<string> = new Set([
  "minimal",
  "low",
]);

function toChatCompletionsMessages(
  messages: readonly LLMMessage[],
  options: LLMChatOptions | undefined,
  systemSuffix?: string,
  toolResultImagePolicy?: "relay_as_user" | "strip",
  replaysReasoningContent = false,
  reasoningContentField: "reasoning_content" | "reasoning" =
    "reasoning_content",
  reasoningContentProvenance?: ProviderReasoningProvenance,
  replayOnlyAdjacentToolContinuation = false,
  reasoningContinuation?: ReasoningToolContinuation,
  allowsFullReasoningHistoryReplay = true,
  requiresStrictToolResultSequence = false,
  imageInputContract?: "cerebras_v2" | "zai_flash" | "kimi_global" | "qwen_kimi",
  acceptsDirectImageInput?: boolean,
  sessionTailAfterSetup = false,
  usesThinkingContentBlocks = false,
  replaysReasoningDetails = false,
): Array<Record<string, unknown>> {
  // The caller passes the exact normalized sequence used to derive the
  // reasoning replay plan. Keeping a single projection prevents boundary or
  // orphan-message normalization from disagreeing with `clear_thinking`.
  const normalized = messages;
  if (requiresStrictToolResultSequence) {
    assertStrictToolResultSequence(normalized);
  }
  let imageSafeMessages: readonly LLMMessage[] = normalized;
  if (imageInputContract === "cerebras_v2") {
    imageSafeMessages = applyCerebrasImageInputContract(
      normalized,
      acceptsDirectImageInput === true,
    );
  } else if (imageInputContract === "zai_flash") {
    imageSafeMessages = applyZaiImageInputContract(normalized);
  } else if (imageInputContract === "kimi_global") {
    imageSafeMessages = applyKimiImageInputContract(normalized);
  } else if (imageInputContract === "qwen_kimi") {
    imageSafeMessages = applyQwenKimiImageInputContract(normalized);
  } else if (acceptsDirectImageInput === false) {
    imageSafeMessages = assertNoDirectImageInput(normalized);
  }
  // Kimi's global wire accepts image arrays in tool results. Keep those
  // intact; other unspecified Chat Completions wires strip unsupported images.
  const defaultToolResultImagePolicy =
    imageInputContract === "kimi_global" ? undefined : "strip";
  const prepared = applyToolResultImagePolicyForWire(
    imageSafeMessages,
    toolResultImagePolicy ?? defaultToolResultImagePolicy,
  );
  // Shared-prefix placement: the static head leads and the session tail
  // follows the setup reminders (see shared-prefix-tail.ts).
  const split = sessionTailAfterSetup
    ? splitSystemPromptOnDynamicBoundary(options?.systemPrompt)
    : undefined;
  // With session-tail caching on, the split returns the session-fixed part
  // and the per-request part separately; both follow the setup reminders.
  const tailParts = [split?.sessionSuffix, split?.dynamicSuffix].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  const sessionTail = tailParts.length > 0 ? tailParts.join("\n\n") : undefined;
  let systemPrompt = systemPromptParts(
    prepared,
    options,
    sessionTail !== undefined ? split?.staticPrefix ?? "" : undefined,
  ).join("\n\n");
  if (systemSuffix !== undefined && systemSuffix.length > 0) {
    systemPrompt =
      systemPrompt.length > 0 ? `${systemPrompt}\n${systemSuffix}` : systemSuffix;
  }
  const wireMessages: Array<Record<string, unknown>> = [];
  if (systemPrompt.length > 0) {
    wireMessages.push({ role: "system", content: systemPrompt });
  }
  const replayReasoningContent = (
    message: LLMMessage,
  ): string | undefined => {
    if (
      !replaysReasoningContent ||
      !allowsFullReasoningHistoryReplay ||
      (!message.providerReasoningContent && !(message.toolCalls?.length &&
        isKnownEmptyProviderReasoning(
          message.providerReasoningContent, message.providerReasoningProvenance,
        ))) ||
      reasoningContentProvenance === undefined ||
      message.providerReasoningProvenance === undefined
    ) {
      return undefined;
    }
    if (replayOnlyAdjacentToolContinuation) {
      // `prepared` retains assistant object identity through image/tool-result
      // projection. Match the exact normalized chain position rather than a
      // content fingerprint, which could collide with an older turn.
      const matchesIntactGroup = reasoningContinuation?.groups.some(
        (group) => group.assistant === message,
      ) === true;
      if (!matchesIntactGroup) {
        return undefined;
      }
    }
    const source = message.providerReasoningProvenance;
    return typeof source.provider === "string" &&
      typeof source.model === "string" &&
      source.provider.trim().toLowerCase() ===
        reasoningContentProvenance.provider.trim().toLowerCase() &&
      source.model.trim().toLowerCase() ===
        reasoningContentProvenance.model.trim().toLowerCase()
      ? message.providerReasoningContent
      : undefined;
  };
  // Structured reasoning items go back as `reasoning_details`, unchanged;
  // anything else as the provider's reasoning text field.
  const replayedReasoningFields = (
    reasoning: string | undefined,
  ): Record<string, unknown> => {
    if (reasoning === undefined) return {};
    const webReplay = reasoningContentProvenance?.provider === "deepseek"
      ? decodeDeepSeekWebReplay(reasoning) : undefined;
    if (webReplay !== undefined) return { ...webReplay };
    const details = replaysReasoningDetails ? decodeReasoningDetailsReplay(reasoning) : undefined;
    if (details !== undefined) return { reasoning_details: details };
    return usesThinkingContentBlocks ? {} : { [reasoningContentField]: reasoning };
  };
  const assistantContent = (content: unknown, reasoning: string | undefined): unknown =>
    usesThinkingContentBlocks && reasoning !== undefined
      ? [
          { type: "thinking", thinking: [{ type: "text", text: reasoning }] },
          ...(typeof content === "string" && content.length > 0
            ? [{ type: "text", text: content }]
            : Array.isArray(content) ? content : []),
        ]
      : content;
  for (const message of prepared) {
    if (message.role === "system" || message.role === "developer") continue;
    if (message.role === "tool") {
      wireMessages.push({
        role: "tool",
        content: toOpenAIToolMessageContent(message.content),
        tool_call_id: message.toolCallId,
      });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      const providerReasoningContent = replayReasoningContent(message);
      wireMessages.push({
        role: "assistant",
        content: assistantContent(messageTextContent(message.content), providerReasoningContent),
        ...replayedReasoningFields(providerReasoningContent),
        tool_calls: message.toolCalls.map((toolCall) => ({
          id: toolCall.id,
          type: "function",
          function: {
            // The internal registry uses `mcp.<server>.<tool>`; the
            // wire format requires a strict-regex-safe name. Encode
            // here so the model sees a name it can echo back without
            // hitting the provider's name-validator.
            name: encodeMcpToolNameForWire(toolCall.name),
            arguments: toolCall.arguments,
          },
        })),
      });
      continue;
    }
    const providerReasoningContent = replayReasoningContent(message);
    wireMessages.push({
      role: message.role,
      content: message.role === "assistant"
        ? assistantContent(toOpenAIMessageContent(message.content), providerReasoningContent)
        : toOpenAIMessageContent(message.content),
      ...(message.role === "assistant" ? replayedReasoningFields(providerReasoningContent) : {}),
    });
  }
  if (sessionTail !== undefined) {
    wireMessages.splice(
      afterLeadingSetupReminders(wireMessages),
      0,
      sessionTailReminder(sessionTail),
    );
  }
  return wireMessages;
}

function assertNoDirectImageInput(
  messages: readonly LLMMessage[],
): readonly LLMMessage[] {
  for (const message of messages) {
    if (message.role === "tool" || !Array.isArray(message.content)) continue;
    if (message.content.some((part) => part.type === "image_url")) {
      throw new TypeError(
        "The selected provider model does not support image input",
      );
    }
  }
  return messages;
}

function assertStrictToolResultSequence(
  messages: readonly LLMMessage[],
): void {
  const seenToolCallIds = new Set<string>();
  let pendingToolCallIds = new Set<string>();

  for (const message of messages) {
    if (pendingToolCallIds.size > 0) {
      if (message.role !== "tool") {
        throw new TypeError(
          "Cerebras API v2 requires each assistant tool call to be followed immediately by its tool result",
        );
      }
      const resultId = message.toolCallId?.trim() ?? "";
      if (!pendingToolCallIds.delete(resultId)) {
        throw new TypeError(
          "Cerebras API v2 received a duplicate or mismatched tool result id",
        );
      }
      continue;
    }

    if (message.role === "tool") {
      throw new TypeError(
        "Cerebras API v2 does not accept orphan tool result messages",
      );
    }

    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    pendingToolCallIds = new Set<string>();
    for (const toolCall of message.toolCalls) {
      const toolCallId = toolCall.id.trim();
      if (toolCallId.length === 0 || seenToolCallIds.has(toolCallId)) {
        throw new TypeError(
          "Cerebras API v2 requires every tool call id to be non-empty and unique",
        );
      }
      seenToolCallIds.add(toolCallId);
      pendingToolCallIds.add(toolCallId);
    }
  }

  if (pendingToolCallIds.size > 0) {
    throw new TypeError(
      "Cerebras API v2 requires a tool result for every assistant tool call",
    );
  }
}

/**
 * A user-role reminder after a tool result starts a new turn on some hosted
 * DeepSeek templates. Keep runtime-generated context in the tool continuation
 * instead. Only runtime metadata authorizes this projection: text resembling a
 * reminder in an actual user message must remain a user message. Context stays
 * below system authority, and neither canonical history nor tool evidence is
 * mutated.
 */
function projectRuntimeContextIntoToolResults(
  messages: readonly LLMMessage[],
): readonly LLMMessage[] {
  const projected: LLMMessage[] = [];
  for (const message of messages) {
    const previous = projected.at(-1);
    if (
      previous?.role === "tool" &&
      message.role === "user" &&
      message.runtimeOnly?.mergeBoundary === "user_context" &&
      typeof message.content === "string"
    ) {
      const context = `\n\n<runtime-context>\n${message.content}\n</runtime-context>`;
      projected[projected.length - 1] = {
        ...previous,
        content: typeof previous.content === "string"
          ? previous.content + context
          : [...previous.content, { type: "text", text: context }],
      };
    } else {
      projected.push(message);
    }
  }
  return projected;
}

/**
 * A cache key shared by every request that starts with the same model and
 * leading system message (`promptCacheKeyScope: "prefix"`). No session or
 * user identity enters it.
 */
function prefixCacheKey(
  model: string,
  messages: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  const head = messages[0]?.role === "system" ? messages[0].content : undefined;
  if (typeof head !== "string" || head.length === 0) return undefined;
  return "agenc-" + createHash("sha256").update(model).update("\0").update(head).digest("hex").slice(0, 40);
}

export function buildChatCompletionsRequest(
  input: ChatCompletionsRequestOptions,
): Record<string, unknown> {
  const promptOptions = input.options?.responseDetailOverride === undefined
    ? input.options
    : {
        ...input.options,
        systemPrompt: withResponseDetailSystemPrompt(input.options.systemPrompt, input.options.responseDetailOverride),
      };
  const maxTokenField = input.maxTokenField ?? "max_tokens";
  const requestedMaxTokens =
    positiveInteger(input.maxTokens) ??
    positiveInteger(input.options?.maxOutputTokens) ??
    DEFAULT_CHAT_COMPLETIONS_MAX_TOKENS;
  const ceiling = positiveInteger(
    input.providerCapabilityHints?.outputTokensCeiling,
  );
  const maxTokens =
    ceiling !== undefined ? Math.min(requestedMaxTokens, ceiling) : requestedMaxTokens;
  const structuredOutput = input.options?.structuredOutput;
  const usesZaiJsonObject =
    input.providerCapabilityHints?.structuredOutputContract ===
      "zai_json_object" &&
    structuredOutput?.enabled !== false &&
    structuredOutput?.schema !== undefined;
  const zaiJsonSchemaInstruction =
    usesZaiJsonObject && structuredOutput?.schema !== undefined
    ? "Return only one JSON object matching this JSON Schema:\n" +
      JSON.stringify(structuredOutput.schema.schema)
    : undefined;
  const systemSuffix = [
    input.providerCapabilityHints?.reasoningSoftSwitchSuffix,
    zaiJsonSchemaInstruction,
    ...(input.providerCapabilityHints?.includeToolNameAliases === true && input.tools.length > 0
      ? [
          "Tool names in instructions, skills and discovery results are runtime names. " +
          "Call the corresponding function name from your tool definitions. " +
          "An encoded function name does not mean the tool is unavailable. " +
          "Mapping (runtime name -> callable function name):\n" +
          input.tools.map(tool => {
            const name = tool.function.name;
            return `${JSON.stringify(name)} -> ${JSON.stringify(encodeMcpToolNameForWire(name))}`;
          }).join("\n"),
        ]
      : []),
  ].filter((value): value is string => value !== undefined).join("\n");
  // A recovery toggle changes the next generation, not the historical
  // reasoning. Dropping and then restoring it rewrites the cached prefix.
  const preparedMessages = prepareMessagesForWire(
    input.messages,
    input.options,
    input.tools.length > 0 &&
      input.providerCapabilityHints?.replaysReasoningContent === true &&
      input.providerCapabilityHints.preservesReasoningOnlyMessages === true
      ? { preserveReasoningOnlyFor: input.providerCapabilityHints.reasoningContentProvenance }
      : undefined,
  );
  const normalizedMessages = input.providerCapabilityHints?.runtimeContextInToolResults
    ? projectRuntimeContextIntoToolResults(preparedMessages)
    : preparedMessages;
  const replayOnlyAdjacentToolContinuation =
    input.providerCapabilityHints
      ?.replaysReasoningContentOnlyForAdjacentToolContinuation === true;
  const rawReasoningContinuation = replayOnlyAdjacentToolContinuation
    ? reasoningToolContinuation(
        input.messages,
        input.providerCapabilityHints?.reasoningContentProvenance,
      )
    : undefined;
  const normalizedReasoningContinuation = replayOnlyAdjacentToolContinuation
    ? reasoningToolContinuation(
        normalizedMessages,
        input.providerCapabilityHints?.reasoningContentProvenance,
      )
    : undefined;
  // A normalization boundary or orphan result invalidates provider-owned
  // reasoning as a unit. Durable compaction markers are runtime scaffolding:
  // the projected post-compaction history is already authoritative, and the
  // marker must not disable fresh reasoning replay for the rest of a session.
  const reasoningContinuation = sameReasoningToolContinuation(
      rawReasoningContinuation,
      normalizedReasoningContinuation,
    )
    ? normalizedReasoningContinuation
    : undefined;
  const requiresIntactReasoningHistory =
    input.providerCapabilityHints
      ?.replaysReasoningContentOnlyForIntactHistory === true;
  const allowsFullReasoningHistoryReplay =
    !requiresIntactReasoningHistory ||
    reasoningHistoryFingerprint(input.messages, true) ===
      reasoningHistoryFingerprint(normalizedMessages);
  const body: Record<string, unknown> = {
    model: input.model,
    stream: false,
    messages: toChatCompletionsMessages(
      normalizedMessages,
      promptOptions,
      systemSuffix,
      input.providerCapabilityHints?.toolResultImagePolicy,
      input.providerCapabilityHints?.replaysReasoningContent === true,
      input.providerCapabilityHints?.reasoningContentField,
      input.providerCapabilityHints?.reasoningContentProvenance,
      replayOnlyAdjacentToolContinuation,
      reasoningContinuation,
      allowsFullReasoningHistoryReplay,
      input.providerCapabilityHints?.requiresStrictToolResultSequence === true,
      input.providerCapabilityHints?.imageInputContract,
      input.providerCapabilityHints?.acceptsDirectImageInput,
      input.providerCapabilityHints?.sharesPromptPrefixAcrossSessions === true &&
        input.sharedPrefixTail !== false && promptOptions?.systemPromptLayout !== "single",
      input.providerCapabilityHints?.usesThinkingContentBlocks === true,
      input.providerCapabilityHints?.replaysReasoningDetails === true,
    ),
    [maxTokenField]: maxTokens,
  };
  const cacheKeyFields = input.providerCapabilityHints?.promptCacheKeyFields ?? [];
  const promptCacheKey = cacheKeyFields.length === 0
    ? undefined
    : input.providerCapabilityHints?.promptCacheKeyScope === "prefix"
      ? prefixCacheKey(input.model, body.messages as Array<Record<string, unknown>>) ??
        input.options?.promptCacheKey?.trim()
      : input.options?.promptCacheKey?.trim();
  if (promptCacheKey) {
    for (const field of cacheKeyFields) {
      body[field] = normalizePromptCacheKey(promptCacheKey);
    }
  }

  const requestedToolChoice = input.options?.toolChoice;
  if (input.providerCapabilityHints?.acceptsImplicitCacheTtl && input.options?.promptCacheTtl) {
    if (!["5m", "1h"].includes(input.options.promptCacheTtl)) {
      throw new RangeError("Kimi prompt cache TTL must be 5m or 1h");
    }
    body.prompt_cache_options = { mode: "implicit", ttl: input.options.promptCacheTtl };
  }
  const disablesThinkingForForcedToolChoice =
    input.providerCapabilityHints?.disablesThinkingForForcedToolChoice === true &&
    requestedToolChoice !== undefined &&
    requestedToolChoice !== "auto" &&
    requestedToolChoice !== "none";
  const toolChoicePolicy = input.providerCapabilityHints?.toolChoicePolicy;
  const autoOnlyToolChoice = toolChoicePolicy === "auto_only";
  const disallowsRequiredToolChoice = toolChoicePolicy === "no_required";
  const disallowsNamedToolChoice = toolChoicePolicy === "no_named";
  const omitToolsForChoice =
    autoOnlyToolChoice && requestedToolChoice === "none";
  const maxToolDefinitions = positiveInteger(
    input.providerCapabilityHints?.maxToolDefinitions,
  );
  assertToolDefinitionLimit(
    omitToolsForChoice ? 0 : input.tools.length,
    maxToolDefinitions,
  );
  const requestedTools = omitToolsForChoice
    ? []
    : input.tools;
  const tools = toChatCompletionsTools(requestedTools, {
    grammarSafe:
      input.providerCapabilityHints?.requiresGrammarSafeToolSchemas === true,
  });
  if (tools.length > 0) body.tools = tools;
  const omitToolControlsWithoutTools =
    input.providerCapabilityHints?.omitsToolControlsWithoutTools === true &&
    tools.length === 0;
  if (
    requestedToolChoice !== undefined &&
    input.providerCapabilityHints?.acceptsToolChoice !== false &&
    !omitToolsForChoice &&
    !omitToolControlsWithoutTools
  ) {
    body.tool_choice = autoOnlyToolChoice ||
        (disallowsRequiredToolChoice && requestedToolChoice === "required") ||
        (disallowsNamedToolChoice && typeof requestedToolChoice === "object")
      ? "auto"
      : parseOpenAIToolChoice(requestedToolChoice);
  }
  if (disablesThinkingForForcedToolChoice) {
    if (input.providerCapabilityHints?.usesVllmThinkingTemplate === true) {
      body.chat_template_kwargs = { enable_thinking: false, preserve_thinking: true };
    } else {
      body.enable_thinking = false;
    }
  } else if (input.providerCapabilityHints?.usesVllmThinkingTemplate === true) {
    body.chat_template_kwargs = { preserve_thinking: true };
  } else if (
    input.providerCapabilityHints?.preservesThinkingHistory === true
  ) {
    // Qwen 3.6/3.7 ignore replayed reasoning_content by default. Explicitly
    // preserve it so a thinking-mode tool call can continue after its tool
    // result. Forced choices take the branch above because Qwen rejects them
    // while thinking is enabled.
    body.preserve_thinking = true;
  }
  if (input.providerCapabilityHints?.thinkingConfig !== undefined) {
    const thinkingConfig = input.providerCapabilityHints.thinkingConfig;
    const keepsAdjacentToolReasoning = reasoningContinuation !== undefined;
    body.thinking = {
      // MiniMax-M3's switch has two positions: a low effort answers without
      // thinking, every other effort keeps the provider's adaptive default.
      type: thinkingConfig.allowsRecoveryDisable === true && input.options?.disableThinkingForRecovery === true
        ? "disabled"
        : thinkingConfig.type === "adaptive"
          ? MINIMAX_THINKING_OFF_EFFORTS.has(input.options?.reasoningEffort ?? "")
            ? "disabled"
            : "adaptive"
          : thinkingConfig.type,
      ...(thinkingConfig.keep !== undefined
        ? { keep: thinkingConfig.keep }
        : {}),
      ...(thinkingConfig.clearThinking !== undefined
        ? {
            clear_thinking:
              keepsAdjacentToolReasoning
                ? false
                : thinkingConfig.clearThinking || !allowsFullReasoningHistoryReplay,
          }
        : {}),
    };
  }
  if (input.providerCapabilityHints?.reasoningSplit === true) {
    body.reasoning_split = true;
  }
  if (tools.length > 0 && input.providerCapabilityHints?.enablesToolStreaming === true) {
    body.tool_stream = true;
  }
  if (input.providerCapabilityHints?.clearsThinkingAfterHistoryChange === true) {
    body.clear_thinking = !allowsFullReasoningHistoryReplay;
  }
  if (
    input.options?.parallelToolCalls !== undefined &&
    !(autoOnlyToolChoice && tools.length === 0) &&
    !omitToolControlsWithoutTools &&
    input.providerCapabilityHints?.acceptsParallelToolCalls !== false
  ) {
    body.parallel_tool_calls = input.options.parallelToolCalls;
  }
  if (
    input.options?.temperature !== undefined &&
    input.providerCapabilityHints?.acceptsTemperature !== false &&
    !(
      input.providerCapabilityHints?.gatesTemperatureOnOpenAiReasoning === true &&
      !openAiAcceptsSamplingTemperature(
        input.model,
        input.options.reasoningEffort,
      )
    )
  ) {
    body.temperature = input.options.temperature;
  }
  if (
    input.options?.stopSequences !== undefined &&
    input.options.stopSequences.length > 0 &&
    input.providerCapabilityHints?.acceptsStopSequences !== false
  ) {
    const maxStopSequences = positiveInteger(
      input.providerCapabilityHints?.maxStopSequences,
    );
    body.stop = maxStopSequences === undefined
      ? [...input.options.stopSequences]
      : input.options.stopSequences.slice(0, maxStopSequences);
  }
  // Strip fields the destination provider rejects. Hints are
  // adapter-populated; an undefined `acceptsX` flag preserves the
  // pre-hint behavior of "include if caller supplied a value", so
  // unmigrated callers don't regress.
  const requestedReasoningEffort = input.options?.reasoningEffort ??
    (input.options?.disableThinkingForRecovery === true
      ? undefined
      : input.providerCapabilityHints?.defaultReasoningEffort);
  const reasoningEffort = requestedReasoningEffort === undefined
    ? undefined
    : input.providerCapabilityHints?.reasoningEffortAliases?.[requestedReasoningEffort] ?? requestedReasoningEffort;
  if (
    reasoningEffort !== undefined &&
    !disablesThinkingForForcedToolChoice &&
    input.providerCapabilityHints?.acceptsReasoningEffort !== false &&
    // Providers with per-model effort enums (NVIDIA NIM) reject or
    // silently ignore out-of-enum values; stripping lets the model run
    // at its documented default instead of guessing a translation.
    (input.providerCapabilityHints?.reasoningEffortAllowedValues ===
      undefined ||
      input.providerCapabilityHints.reasoningEffortAllowedValues.has(
        reasoningEffort,
      ))
  ) {
    if (input.providerCapabilityHints?.reasoningEffortEnvelope === "openrouter") {
      body.reasoning = { effort: reasoningEffort };
    } else {
      body.reasoning_effort = reasoningEffort;
    }
  }
  if (
    input.options?.serviceTier !== undefined &&
    input.providerCapabilityHints?.acceptsServiceTier !== false
  ) {
    const tierMap = input.providerCapabilityHints?.serviceTierMap;
    const tier = tierMap === undefined
      ? input.options.serviceTier
      : tierMap[input.options.serviceTier];
    if (tier !== undefined) body.service_tier = tier;
  }
  if (usesZaiJsonObject) {
    body.response_format = { type: "json_object" };
  } else {
    const structuredFormat =
      input.providerCapabilityHints?.structuredOutputContract === "cerebras_v2"
        ? buildCerebrasStructuredOutputTextFormat(structuredOutput)
        : buildStructuredOutputTextFormat(structuredOutput);
    if (structuredFormat) {
      const { type: _formatType, ...jsonSchema } = structuredFormat;
      body.response_format = {
        type: "json_schema",
        json_schema: jsonSchema,
      };
    }
  }
  if (input.options?.deepSeekAppTools === true && supportsDeepSeekAppTools(
    input.providerCapabilityHints?.reasoningContentProvenance?.provider, input.model,
  )) {
    if (body.response_format !== undefined) throw new TypeError("DeepSeek App tools require text output; disable structured output or App tools.");
    if (tools.length > 0 && (body.thinking as { type?: string } | undefined)?.type === "disabled") {
      throw new TypeError("DeepSeek App tools with local function tools require thinking mode.");
    }
    if (typeof requestedToolChoice === "object" &&
        ["deepseek_web_search", "deepseek_read_url"].includes(requestedToolChoice.name)) {
      throw new TypeError("DeepSeek server web tools cannot be forced by name.");
    }
    body.tools = [...tools, { type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
    if (requestedToolChoice !== undefined) body.tool_choice = requestedToolChoice === "required"
      ? "auto" : parseOpenAIToolChoice(requestedToolChoice);
    // The App service owns these controls. Do not imply they still apply.
    for (const key of ["preserve_thinking", "parallel_tool_calls", "temperature", "top_p",
      "frequency_penalty", "presence_penalty", "stop", "seed", "n"]) delete body[key];
  }
  applyPromptCacheControl(body, input.providerCapabilityHints?.promptCacheControl);
  if (input.providerCapabilityHints?.imageInputContract === "cerebras_v2") {
    assertCerebrasRequestPayloadSize(body);
  } else if (
    input.providerCapabilityHints?.imageInputContract === "kimi_global"
  ) {
    assertKimiRequestPayloadSize(body);
  }
  return body;
}

/**
 * Mark the request for prompt caching where the provider caches only on
 * request. A top-level marker follows the conversation on its own; otherwise
 * the leading system prompt gets the one marker. `rolling` also marks the
 * newest message, so the next call reads this call's whole prefix.
 */
function applyPromptCacheControl(
  body: Record<string, unknown>,
  mode: ChatCompletionsCapabilityHints["promptCacheControl"],
): void {
  if (mode === "top_level") {
    body.cache_control = { type: "ephemeral" };
    return;
  }
  if ((mode !== "system_prompt" && mode !== "rolling") || !Array.isArray(body.messages)) return;
  const messages = body.messages as Array<Record<string, unknown>>;
  const first = messages[0];
  if (first?.role === "system") markLastTextPartForCache(first);
  const last = messages[messages.length - 1];
  if (mode === "rolling" && last !== undefined && last !== first) markLastTextPartForCache(last);
}

function markLastTextPartForCache(message: Record<string, unknown>): void {
  const marker = { type: "ephemeral" };
  if (typeof message.content === "string") {
    if (message.content.length > 0) {
      message.content = [{ type: "text", text: message.content, cache_control: marker }];
    }
    return;
  }
  if (!Array.isArray(message.content)) return;
  const parts = message.content as unknown[];
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      parts[index] = { ...(part as Record<string, unknown>), cache_control: marker };
      return;
    }
  }
}

/**
 * Request metadata for diagnostics and the context-window fit. A caller that
 * already holds the admission-grade input count passes it as
 * `accountedPromptTokens`; the whole-request wire estimate, which that count
 * replaces, is then not serialized at all.
 */
export function collectChatCompletionsRequestMetadata(
  request: Record<string, unknown>,
  accountedPromptTokens?: number,
): ChatCompletionsRequestMetadata {
  const messages = Array.isArray(request.messages)
    ? (request.messages as Array<Record<string, unknown>>)
    : [];
  const tools = Array.isArray(request.tools)
    ? (request.tools as Array<Record<string, unknown>>)
    : [];
  const roleSequence = messages.map((message) =>
    typeof message.role === "string" ? message.role : "unknown",
  );
  const estimatedPromptTokens = accountedPromptTokens ?? estimateUtf8TokenUnits(
    JSON.stringify({
      messages: request.messages ?? [],
      tools: request.tools ?? [],
    }),
    1,
  );
  const maxTokens =
    positiveInteger(request.max_tokens as number | undefined) ??
    positiveInteger(request.max_completion_tokens as number | undefined);
  const maxTokenField =
    positiveInteger(request.max_tokens as number | undefined) !== undefined
      ? "max_tokens"
      : positiveInteger(request.max_completion_tokens as number | undefined) !== undefined
        ? "max_completion_tokens"
        : undefined;
  return {
    model: typeof request.model === "string" ? request.model : "",
    messageCount: messages.length,
    roleSequence,
    // Admission-grade calls replace this diagnostic wire estimate with the
    // complete TokenAccountingService result. Direct adapter callers still
    // get a UTF-8-aware conservative byte ceiling rather than UTF-16 chars/4.
    estimatedPromptTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokenField !== undefined ? { maxTokenField } : {}),
    toolsAttached: tools.length > 0,
    toolCount: tools.length,
  };
}

/** Native hits are part of the prompt. Zero is a reported cache miss. */
function deepSeekCacheHits(usage: Record<string, unknown>, nested: unknown): number | undefined {
  const input = usage.prompt_tokens;
  const misses = usage.prompt_cache_miss_tokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) return undefined;
  for (const hits of [usage.prompt_cache_hit_tokens, nested]) {
    if (typeof hits === "number" && Number.isSafeInteger(hits) && hits >= 0 && hits <= input &&
        (misses === undefined || misses === input - hits)) return hits;
  }
  return undefined;
}

/**
 * What the provider charged for one call: `usage.cost`, in USD. With the
 * user's own provider key (`is_byok`) it is only OpenRouter's fee, and the
 * provider bills the key `cost_details.upstream_inference_cost` on top.
 * Without both parts the charge is unknown.
 * https://openrouter.ai/docs/use-cases/usage-accounting
 */
function chargedUsd(usage: Record<string, unknown>): number | undefined {
  const cost = usage.cost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return undefined;
  if (usage.is_byok !== true) return cost;
  const details = usage.cost_details;
  const upstream = details !== null && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>).upstream_inference_cost
    : undefined;
  return typeof upstream === "number" && Number.isFinite(upstream) && upstream > 0
    ? cost + upstream
    : undefined;
}

/**
 * Venice's per-call charge: the top-level `cost` object, split by billing
 * currency. DIEM credit is priced 1:1 with USD (every model_spec.pricing row
 * lists the same usd and diem rates), so the charge is their sum.
 */
function topLevelChargedUsd(cost: unknown): number | undefined {
  if (cost === null || typeof cost !== "object" || Array.isArray(cost)) return undefined;
  const parts = [(cost as Record<string, unknown>).usd, (cost as Record<string, unknown>).diem]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  return parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : undefined;
}

/**
 * Tool-call ids the conversation already holds. Some providers number calls
 * per response (Venice's Kimi returns "FileRead:0", "FileRead:1" every time),
 * so a later response repeats an id that is already in history.
 */
function historyToolCallIds(messages: readonly LLMMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) ids.add(call.id);
    if (message.toolCallId !== undefined) ids.add(message.toolCallId);
  }
  return ids;
}

/** Kimi-style ids that count calls within one response ("FileRead:0", "functions.FileRead:1"). */
const PER_RESPONSE_TOOL_CALL_ID = /^(?:functions\.)?[A-Za-z0-9_.-]+:\d+$/u;

/**
 * Give a call an id of its own when its id is one the conversation may already
 * hold: an id the request history contains, or a per-response counter, which
 * repeats on every later response (compaction can drop the earlier one from the
 * request while the session still remembers it). The durable tool-pair store
 * refuses a repeated id, and a session that hits it can take no more turns.
 * Every other id is kept as the provider sent it.
 */
function renameRepeatedToolCallId(
  id: string,
  used: ReadonlySet<string>,
  responseNonce: () => string,
): string {
  if (!used.has(id) && !PER_RESPONSE_TOOL_CALL_ID.test(id)) return id;
  return "call_" + createHash("sha256")
    .update(responseNonce()).update("\0").update(id)
    .digest("hex").slice(0, 32);
}

export function parseChatCompletionsResponse(
  model: string,
  response: Record<string, unknown>,
  request: ChatCompletionsRequestOptions,
  reconstruction?: {
    readonly discardedReasoningContent?: boolean;
    readonly conflictingReasoningModel?: boolean;
    readonly responseHeaders?: Headers;
    readonly mapDeepSeekError?: (errorBody: object) => Error;
  },
): LLMResponse {
  let historyIds: ReadonlySet<string> | undefined;
  const usedToolCallIds = (): ReadonlySet<string> =>
    (historyIds ??= historyToolCallIds(request.messages));
  let nonce: string | undefined;
  const responseNonce = (): string => (nonce ??= randomUUID());
  // Keep hashed aliases request-scoped. Meta's auto-only compatibility
  // contract strips the complete tool catalog when callers select `none`;
  // using the unfiltered input catalog here would let an unadvertised hashed
  // name resolve anyway if a malformed or hostile response echoed one.
  const requestedAdvertisedToolNames =
    request.providerCapabilityHints?.toolChoicePolicy === "auto_only" &&
      request.options?.toolChoice === "none"
      ? []
      : request.tools.map((tool) => tool.function.name);
  const maxToolDefinitions = positiveInteger(
    request.providerCapabilityHints?.maxToolDefinitions,
  );
  assertToolDefinitionLimit(
    requestedAdvertisedToolNames.length,
    maxToolDefinitions,
  );
  const advertisedToolNames = requestedAdvertisedToolNames;
  const enforcesAdvertisedToolCatalog = maxToolDefinitions !== undefined;
  const choices = Array.isArray(response.choices)
    ? (response.choices as Array<Record<string, unknown>>)
    : [];
  const choice = choices[0] ?? {};
  const message =
    choice.message && typeof choice.message === "object"
      ? (choice.message as Record<string, unknown>)
      : {};
  const allowedFinishReasons =
    request.providerCapabilityHints?.allowedFinishReasons;
  if (
    request.providerCapabilityHints
      ?.rejectsContextWindowExceededFinishReason === true &&
    choice.finish_reason === "model_context_window_exceeded"
  ) {
    throw new LLMContextWindowExceededError(
      request.providerCapabilityHints?.reasoningContentProvenance?.provider ??
        "zai",
      "The model reported model_context_window_exceeded",
    );
  }
  const provider = request.providerCapabilityHints?.reasoningContentProvenance?.provider;
  const deepSeekError = isDeepSeekInterruption(provider, choice.finish_reason)
    ? new LLMStreamTruncatedError("deepseek", `DeepSeek interrupted generation (${choice.finish_reason}).`)
    : provider === "deepseek" && response.error !== null && typeof response.error === "object"
      ? reconstruction?.mapDeepSeekError?.(response.error) ?? new Error("DeepSeek failed to generate a complete response.")
      : undefined;
  const finishReason = deepSeekError !== undefined ? "error" : normalizeFinishReason(choice.finish_reason);
  if (
    deepSeekError === undefined &&
    request.providerCapabilityHints?.requiresToolCallsFinishReason === true &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 0 &&
    (request.providerCapabilityHints.rejectsPartialToolCalls === true ||
      finishReason === "stop" ||
      finishReason === "tool_calls") &&
    choice.finish_reason !== "tool_calls" &&
    // An output-limit cutoff is a known truncation: its tool calls are dropped
    // below and the turn takes max-output recovery.
    choice.finish_reason !== "length"
  ) {
    throw new LLMInvalidResponseError(
      request.providerCapabilityHints?.reasoningContentProvenance?.provider ??
        "zai",
      `Tool calls arrived without finish_reason=tool_calls (received ${JSON.stringify(choice.finish_reason ?? null)})`,
    );
  }
  if (
    allowedFinishReasons !== undefined &&
    (typeof choice.finish_reason !== "string" ||
      !allowedFinishReasons.has(choice.finish_reason))
  ) {
    throw new LLMInvalidResponseError(
      request.providerCapabilityHints?.reasoningContentProvenance?.provider ??
        "zai",
      `Missing or unsupported finish_reason ${JSON.stringify(choice.finish_reason)}`,
    );
  }
  const incompleteToolCalls = finishReason === "length" && Array.isArray(message.tool_calls)
    ? message.tool_calls.flatMap((raw: unknown, index: number) => {
      if (raw === null || typeof raw !== "object") return [];
      const call = raw as { id?: unknown; function?: { name?: unknown } };
      const name = typeof call.function?.name === "string"
        ? decodeMcpToolNameFromWire(call.function.name, advertisedToolNames) : "";
      if (!name || name.length > 256) return [];
      const rawId = typeof call.id === "string" && call.id.length > 0 ? call.id : `incomplete-${index}`;
      const id = request.toolCallIdNamespace === undefined ? renameRepeatedToolCallId(rawId, usedToolCallIds(), responseNonce)
        : "call_" + createHash("sha256").update(request.toolCallIdNamespace).update("\0").update(rawId).digest("hex").slice(0, 32);
      return [{ id, name }];
    }) : [];
  const acceptsToolCalls =
    finishReason === "stop" || finishReason === "tool_calls";
  const wireToolCalls = acceptsToolCalls && Array.isArray(message.tool_calls)
    ? normalizeToolCallsStrict(
      (message.tool_calls as Array<Record<string, unknown>>).map(
        (toolCall): LLMToolCall => {
          // Decode the strict-regex wire name back to the
          // internal-registry form (`mcp.<server>.<tool>`) before
          // the dispatcher tries to look up the tool. Non-MCP names
          // pass through unchanged.
          const name = decodeMcpToolNameFromWire(
            String(
              (
                (toolCall.function as Record<string, unknown> | undefined) ?? {}
              ).name ?? "",
            ),
            advertisedToolNames,
          );
          if (
            enforcesAdvertisedToolCatalog &&
            !advertisedToolNames.includes(name)
          ) {
            throw new Error(
              `Provider returned unadvertised tool name ${JSON.stringify(name)}`,
            );
          }
          return {
            id: String(toolCall.id ?? ""),
            name,
            arguments: serializeProviderToolArguments(
              (
                (toolCall.function as Record<string, unknown> | undefined) ?? {}
              ).arguments,
            ),
          };
        },
      ),
      "OpenAI chat-completions response emitted invalid tool_call",
    )
    : [];
  // Some routed providers restart at call_0 for every response. Keep canonical
  // history globally unique while preserving IDs across retries of one attempt.
  // Validate the original response first so duplicate IDs within it still fail.
  // Other providers keep their ids unless one repeats an id the history holds.
  const toolCalls = request.toolCallIdNamespace === undefined
    ? wireToolCalls.map(call => {
      const id = renameRepeatedToolCallId(call.id, usedToolCallIds(), responseNonce);
      return id === call.id ? call : { ...call, id };
    })
    : wireToolCalls.map(call => ({...call,id:"call_" + createHash("sha256")
      .update(request.toolCallIdNamespace!).update("\0").update(call.id)
      .digest("hex").slice(0,32)}));
  const reasoningContentField =
    request.providerCapabilityHints?.reasoningContentField ??
    "reasoning_content";
  const fallbackReasoningField = request.providerCapabilityHints?.reasoningContentFallbackField;
  const rawProviderReasoningContent = message[reasoningContentField] ??
    (fallbackReasoningField !== undefined ? message[fallbackReasoningField] : undefined) ??
    (request.providerCapabilityHints?.usesThinkingContentBlocks === true && Array.isArray(message.content)
      ? thinkingTextFromContentBlocks(message.content)
      : undefined);
  const providerReasoningContent =
    typeof rawProviderReasoningContent === "string" &&
      rawProviderReasoningContent.length > 0
      ? rawProviderReasoningContent
      // Establish known-empty only at the successful provider-response boundary.
      // A missing history field, truncated call or discarded stream fragment
      // must never acquire this representation during replay or recovery.
      : request.providerCapabilityHints
          ?.replaysReasoningContent === true &&
          reconstruction?.discardedReasoningContent !== true &&
          reconstruction?.conflictingReasoningModel !== true &&
          finishReason === "tool_calls" && toolCalls.length > 0 &&
          (rawProviderReasoningContent === undefined || rawProviderReasoningContent === "") &&
          (response.model === undefined ||
            (typeof response.model === "string" &&
              response.model.trim().toLowerCase() === model.trim().toLowerCase())) &&
          isKnownEmptyProviderReasoning("", request.providerCapabilityHints.reasoningContentProvenance)
        ? ""
        : undefined;
  // Gateways that return structured reasoning items get those back on the
  // next request (reasoning-details.ts); the text stays the thinking display.
  const reasoningDetailsReplay =
    request.providerCapabilityHints?.replaysReasoningDetails === true
      ? encodeReasoningDetailsReplay(message.reasoning_details)
      : undefined;
  const nativeAppResponse = supportsDeepSeekAppTools(
    request.providerCapabilityHints?.reasoningContentProvenance?.provider, model,
  ) && (request.options?.deepSeekAppTools === true || Array.isArray(message.server_tool_calls));
  const webReplay = nativeAppResponse ? encodeDeepSeekWebReplay({ ...message,
    ...(providerReasoningContent !== undefined ? { reasoning_content: providerReasoningContent } : {}),
    ...(finishReason === "content_filter" ? { content: "", reasoning_content: "", annotations: [] } : {}),
  }) : undefined;
  const replayedProviderReasoning = webReplay ?? reasoningDetailsReplay ?? providerReasoningContent;
  const rawContent =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? assistantTextFromContentBlocks(message.content)
        // DeepSeek's non-streaming compatibility contract historically uses
        // reasoning_content as its last-resort answer. Other providers (most
        // notably Qwen) treat that field as opaque replay state, not UI text.
        : deepSeekError === undefined && /(?:^|[/:])deepseek(?:$|[-_.:])/iu.test(model)
          ? providerReasoningContent ?? ""
          : "";
  // Models whose template inlines chain-of-thought in `content`
  // (MiniMax M3, Qwen3, R1 distills, Kimi K2) would otherwise print
  // literal think markers in the transcript. A leading block moves to
  // the thinking channel; `content` stays visible text only.
  const { text: content, reasoning: inlineThinking } =
    splitLeadingThinkBlock(rawContent);
  const usageRecord =
    response.usage && typeof response.usage === "object"
      ? (response.usage as Record<string, unknown>)
      : {};
  const promptDetails =
    usageRecord.prompt_tokens_details &&
      typeof usageRecord.prompt_tokens_details === "object" &&
      !Array.isArray(usageRecord.prompt_tokens_details)
      ? (usageRecord.prompt_tokens_details as Record<string, unknown>)
      : {};
  const completionDetails =
    usageRecord.completion_tokens_details &&
      typeof usageRecord.completion_tokens_details === "object" &&
      !Array.isArray(usageRecord.completion_tokens_details)
      ? (usageRecord.completion_tokens_details as Record<string, unknown>)
      : {};
  const isKimiResponse =
    request.providerCapabilityHints?.reasoningContentProvenance?.provider ===
      "kimi";
  const cacheWrites = isKimiResponse
    ? kimiCacheWriteUsage(promptDetails.cache_write_tokens, reconstruction?.responseHeaders)
    : {};
  // Diagnostics rebuild and serialize the request. The short loop consumes
  // them at its terminal boundary; keep an immutable message-list snapshot.
  const metricsRequest = oneShotFastModeActive()
    ? { ...request, messages: [...request.messages] } : request;
  let metrics: LLMResponse["requestMetrics"];
  const requestMetrics = (): NonNullable<LLMResponse["requestMetrics"]> => metrics ??= withEndpointMarkers(
    withSerializedMetrics(collectRequestMetrics(prepareMessagesForWire(metricsRequest.messages, metricsRequest.options,
      metricsRequest.tools.length > 0 &&
        metricsRequest.providerCapabilityHints?.preservesReasoningOnlyMessages === true &&
        metricsRequest.providerCapabilityHints.replaysReasoningContent === true
        ? { preserveReasoningOnlyFor: metricsRequest.providerCapabilityHints.reasoningContentProvenance }
        : undefined), metricsRequest.tools),
      buildChatCompletionsRequest(metricsRequest), metricsRequest.options), "/chat/completions", response);
  if (!oneShotFastModeActive()) requestMetrics();

  // gaphunt3 #20: a truncated/incomplete generation (finishReason 'length',
  // 'error', or 'content_filter') leaves partial JSON in `content`, which
  // parseStructuredOutputText would JSON.parse and throw on, failing the
  // whole turn instead of surfacing the recoverable truncation. Only attempt
  // structured-output parsing when the generation completed normally.
  const generationCompleted = finishReason === "stop";

  const webMessage = decodeDeepSeekWebReplay(webReplay);
  // The tariff comment on deepSeekWebUsage predates 2026-11-18. Treat the
  // returned values as operation counts. Server tools cost tokens only.
  // https://api-docs.deepseek.com/quick_start/pricing/
  const webUsage = nativeAppResponse ? deepSeekWebUsage(usageRecord) : undefined;
  return {
    content: webMessage !== undefined
      ? [renderDeepSeekWebResponse(webMessage), ...(finishReason === "content_filter"
        ? ["The model declined to answer this request (stop reason: refusal)."] : [])].filter(Boolean).join("\n\n")
      : content,
    ...(deepSeekError !== undefined ? { error: deepSeekError } : {}),
    ...(webMessage !== undefined ? { providerEvidence: deepSeekWebEvidence(webMessage, usageRecord) } : {}),
    ...(!(nativeAppResponse && finishReason === "content_filter") &&
      ((providerReasoningContent?.length ?? 0) > 0 || inlineThinking.length > 0)
      ? {
          thinking: Object.freeze([
            Object.freeze({
              text: [providerReasoningContent, inlineThinking]
                .filter((value): value is string => Boolean(value))
                .join("\n"),
              redacted: false,
              kind: "reasoning_summary" as const,
            }),
          ]),
        }
      : {}),
    ...(replayedProviderReasoning !== undefined
      ? {
          providerReasoningContent: replayedProviderReasoning,
          ...(request.providerCapabilityHints?.reasoningContentProvenance !==
          undefined
            ? {
                providerReasoningProvenance:
                  request.providerCapabilityHints.reasoningContentProvenance,
              }
            : {}),
        }
      : {}),
    toolCalls,
    ...(incompleteToolCalls.length > 0 ? { incompleteToolCalls } : {}),
    usage: coerceUsage({
      promptTokens: usageRecord.prompt_tokens,
      completionTokens: usageRecord.completion_tokens,
      totalTokens: usageRecord.total_tokens,
      cachedInputTokens: provider === "deepseek"
        ? deepSeekCacheHits(usageRecord, promptDetails.cached_tokens)
        : promptDetails.cached_tokens ?? (isKimiResponse ? usageRecord.cached_tokens : undefined),
      reasoningOutputTokens: completionDetails.reasoning_tokens,
      ...(webUsage !== undefined ? { webSearchRequests: webUsage.count } : {}),
      // Moonshot reports writes separately inside total prompt tokens. Older
      // responses and other Chat endpoints may still omit this breakdown.
      ...cacheWrites,
      cacheWritesUnreported: cacheWrites.cacheCreationInputTokens === undefined,
      // Only providers documented to take service_tier report the tier that
      // served the request; Fast mode bills at its own rates.
      ...(request.providerCapabilityHints?.acceptsServiceTier === true
        ? { speed: openAiServedSpeed(response.service_tier) }
        : {}),
      ...(request.providerCapabilityHints?.reportsUsageCost === true
        ? { providerCostUsd: chargedUsd(usageRecord) }
        : request.providerCapabilityHints?.reportsTopLevelCost === true
          ? { providerCostUsd: topLevelChargedUsd(response.cost) }
          : {}),
    }),
    model:
      typeof response.model === "string" ? response.model : model,
    finishReason,
    get requestMetrics() { return requestMetrics(); },
    structuredOutput:
      !generationCompleted ||
        request.options?.structuredOutput?.enabled === false ||
        !request.options?.structuredOutput?.schema ||
        content.trim().length === 0
        ? undefined
        : parseStructuredOutputText(
          content,
          request.options.structuredOutput.schema.name,
          request.options.structuredOutput.schema.schema,
        ),
  };
}
