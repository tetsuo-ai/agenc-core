/**
 * Messages API wire shim.
 *
 * @module
 */

import { resolveReasoningEffort } from "../reasoning-effort.js";
import { LLMCapabilityError } from "../errors.js";
import { withResponseDetailSystemPrompt } from "../../prompts/response-detail.js";
import {
  anthropicFastModeRequested,
  anthropicSupportsFastMode,
} from "../providers/anthropic/fast-mode.js";
import type {
  LLMChatOptions,
  LLMMessage,
  LLMResponse,
  LLMTool,
  LLMToolCall,
  LLMUsage,
} from "../types.js";
import {
  ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
  parseStructuredOutputValue,
} from "../structured-output.js";
import {
  coerceUsage,
  collectRequestMetrics,
  normalizeToolCalls,
  requireMappedFinishReason,
  parseAnthropicToolChoice,
  prepareMessagesForWire,
  splitSystemPromptOnDynamicBoundary,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY_MARKER,
  SYSTEM_PROMPT_VOLATILE_BOUNDARY_MARKER,
  toAnthropicMessageContent,
  toAnthropicToolResultContent,
  withEndpointMarkers,
  withSerializedMetrics,
} from "./shared.js";
import { toAnthropicTools } from "./tools.js";
import {
  anthropicPreservesThinking,
  anthropicReplayOf,
  replayAnthropicTurns,
  type AnthropicSentRequest,
} from "./anthropic-thinking-replay.js";
import {
  decodeMcpToolNameFromWire,
  encodeMcpToolNameForWire,
} from "./mcp-tool-naming.js";
import {
  isHaiku55,
  anthropicAcceptsSamplingParameters,
  anthropicAsksForThinkingSummaries,
  anthropicEffort,
  anthropicManualBudgetTokens,
  anthropicRejectsPrefill,
  anthropicSupportsBetweenToolsThinking,
  anthropicThinkingControl,
} from "../../utils/model/anthropicThinkingControl.js";

export interface AnthropicMessagesRequestOptions {
  readonly model: string;
  readonly messages: readonly LLMMessage[];
  readonly tools: readonly LLMTool[];
  readonly options?: LLMChatOptions;
  readonly maxTokens?: number;
  readonly contextManagement?: Record<string, unknown>;
  /** False once the API has refused a thinking block of this conversation. */
  readonly replayThinking?: boolean;
}

function hasEphemeralCacheControl(message: LLMMessage): boolean {
  return (message as { cacheControl?: unknown }).cacheControl === "ephemeral";
}

function withEphemeralCacheControl(
  blocks: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  if (blocks.length === 0) {
    return [
      {
        type: "text",
        text: "",
        cache_control: { type: "ephemeral" },
      },
    ];
  }
  return blocks.map((block, index) =>
    index === blocks.length - 1
      ? {
        ...block,
        cache_control: { type: "ephemeral" },
      }
      : block,
  );
}

function normalizeAnthropicMessageContent(
  message: LLMMessage,
): string | Array<Record<string, unknown>> {
  const anthropicContent = toAnthropicMessageContent(message.content);
  if (!hasEphemeralCacheControl(message)) {
    return anthropicContent;
  }
  if (typeof anthropicContent === "string") {
    return withEphemeralCacheControl([
      {
        type: "text",
        text: anthropicContent,
      },
    ]);
  }
  return withEphemeralCacheControl(anthropicContent);
}

function isAnthropicStructuredOutputRequested(
  options: LLMChatOptions | undefined,
): boolean {
  return options?.structuredOutput?.enabled !== false &&
    options?.structuredOutput?.schema !== undefined;
}

function buildAnthropicStructuredOutputTool(
  options: LLMChatOptions | undefined,
): LLMTool | undefined {
  const schema = options?.structuredOutput?.schema;
  if (!isAnthropicStructuredOutputRequested(options) || !schema) {
    return undefined;
  }
  return {
    type: "function",
    function: {
      name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
      description: "Return the final response in the requested structured format.",
      parameters: schema.schema,
    },
  };
}

/**
 * gaphunt3 #5/#33: the system-prompt static/dynamic boundary marker.
 * Single-sourced in `wire/shared.ts` (task 5 extended the split to the
 * OpenAI/xAI wires); re-exported here for existing importers. The
 * gaphunt3 regression test still asserts it never diverges from
 * `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` in `src/prompts/system-prompt.ts`.
 */
export { SYSTEM_PROMPT_DYNAMIC_BOUNDARY_MARKER };

interface SplitOptionSystemPrompt {
  readonly staticHead: string;
  /** The session-fixed part of the tail (session-tail caching on). */
  readonly sessionTail?: string;
  readonly dynamicTail?: string;
}

/**
 * gaphunt3 #5/#33: the assembled system prompt embeds
 * {@link SYSTEM_PROMPT_DYNAMIC_BOUNDARY_MARKER} between its static
 * (cross-turn-stable) head and its volatile tail (env timestamp, git branch,
 * MCP servers, …). When the marker is absent (most callers), the whole prompt
 * is the static head.
 */
function splitOptionSystemPrompt(
  optionSystemPrompt: string,
): SplitOptionSystemPrompt {
  if (optionSystemPrompt.includes(SYSTEM_PROMPT_VOLATILE_BOUNDARY_MARKER)) {
    const split = splitSystemPromptOnDynamicBoundary(optionSystemPrompt);
    return {
      staticHead: split.staticPrefix ?? "",
      ...(split.sessionSuffix !== undefined ? { sessionTail: split.sessionSuffix } : {}),
      ...(split.dynamicSuffix !== undefined ? { dynamicTail: split.dynamicSuffix } : {}),
    };
  }
  const markerIndex = optionSystemPrompt.indexOf(
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY_MARKER,
  );
  if (markerIndex === -1) return { staticHead: optionSystemPrompt };
  const staticHead = optionSystemPrompt.slice(0, markerIndex).trimEnd();
  const dynamicTail = optionSystemPrompt
    .slice(markerIndex + SYSTEM_PROMPT_DYNAMIC_BOUNDARY_MARKER.length)
    .trimStart();
  return {
    staticHead,
    ...(dynamicTail.length > 0 ? { dynamicTail } : {}),
  };
}

/**
 * Build the Anthropic `system` block(s) for the option-supplied system prompt.
 *
 * The cache breakpoint sits on the static head ONLY. Prompt caching matches
 * byte prefixes, so the volatile tail must not sit anywhere before the
 * conversation: as a second `system` block it invalidated every
 * message-level breakpoint on each new turn, and the whole history was
 * re-written to the cache instead of read from it. The tail therefore rides
 * at the end of the request (see {@link buildAnthropicMessagesRequest}) and
 * is emitted here, uncached, only when the request has no final user
 * message to carry it (an assistant prefill), the placement the OpenAI and
 * xAI wires already use.
 */
function buildOptionSystemBlocks(
  split: SplitOptionSystemPrompt,
  applyCacheControl: boolean,
  tailInSystem: boolean,
): Array<Record<string, unknown>> {
  const cacheControl = applyCacheControl
    ? { cache_control: { type: "ephemeral" } }
    : {};
  const blocks: Array<Record<string, unknown>> = [];
  if (split.staticHead.length > 0) {
    blocks.push({ type: "text", text: split.staticHead, ...cacheControl });
  }
  // Fixed for the session: no breakpoint of its own (the message-level
  // breakpoints after it cover it), and the static head's breakpoint still
  // serves other sessions.
  if (split.sessionTail !== undefined) {
    blocks.push({ type: "text", text: split.sessionTail });
  }
  if (tailInSystem && split.dynamicTail !== undefined) {
    blocks.push({ type: "text", text: split.dynamicTail });
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "", ...cacheControl });
  }
  return blocks;
}

/**
 * Append the volatile system-prompt tail to the final user message as a
 * trailing `<system-reminder>` text block. The message's own blocks (and
 * any cache breakpoint on its last one) stay where they are, so the tail
 * lands after every breakpoint and never enters a cached prefix. Tool
 * results keep their leading position, which the Messages API requires.
 * On models with preserved thinking it stays where it was first sent instead
 * (anthropic-thinking-replay.ts).
 */
function contentBlocksOf(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  if (Array.isArray(content)) {
    return [...(content as Array<Record<string, unknown>>)];
  }
  return [];
}

function appendDynamicTailBlock(
  message: Record<string, unknown>,
  dynamicTail: string,
): void {
  const blocks = contentBlocksOf(message.content);
  blocks.push({
    type: "text",
    text: `<system-reminder>\n${dynamicTail}\n</system-reminder>`,
  });
  message.content = blocks;
}

/** Serialize a user or assistant message as one Messages API turn. */
function toAnthropicTurn(message: LLMMessage): Record<string, unknown> {
  if (message.role === "assistant" && message.toolCalls?.length) {
    const assistantContent = contentBlocksOf(
      normalizeAnthropicMessageContent(message),
    );
    const toolUseBlocks = message.toolCalls.map((toolCall) => {
      // History tool-call arguments are not re-validated, so a
      // malformed JSON string must not throw here — that would
      // also break parseAnthropicMessagesResponse, which rebuilds
      // this request purely for metrics after a successful call.
      let parsedInput: unknown = {};
      try {
        parsedInput = JSON.parse(toolCall.arguments || "{}");
      } catch {
        parsedInput = {};
      }
      return {
        type: "tool_use",
        id: toolCall.id,
        // The messages API enforces the strict
        // `^[a-zA-Z0-9_-]{1,64}$` function-name regex; encode the
        // dotted MCP form before sending. The response parser
        // decodes back to the internal-registry form.
        name: encodeMcpToolNameForWire(toolCall.name),
        input: parsedInput,
      };
    });
    const content =
      hasEphemeralCacheControl(message)
        ? withEphemeralCacheControl([
          ...assistantContent,
          ...toolUseBlocks,
        ])
        : [
          ...assistantContent,
          ...toolUseBlocks,
        ];
    return {
      role: "assistant",
      content,
    };
  }
  return {
    role: message.role,
    content: normalizeAnthropicMessageContent(message),
  };
}

function toAnthropicToolResultBlock(
  message: LLMMessage,
): Record<string, unknown> {
  const block = {
    type: "tool_result",
    tool_use_id: message.toolCallId,
    content: toAnthropicToolResultContent(message.content),
  };
  return hasEphemeralCacheControl(message)
    ? { ...block, cache_control: { type: "ephemeral" } }
    : block;
}

/**
 * Serialize the conversation as Messages API turns. The results of one
 * parallel tool turn go back as the ordered `tool_result` blocks of a single
 * user message, the format the API documents for parallel tool use: a
 * separate user message per result teaches Claude to stop calling tools in
 * parallel. Each block keeps its own message's cache breakpoint, so a marker
 * stays on the result normalization placed it on (a fork's skipCacheWrite
 * marker can sit on a result before the last).
 */
function toAnthropicTurns(
  conversation: readonly LLMMessage[],
): Array<Record<string, unknown>> {
  const turns: Array<Record<string, unknown>> = [];
  let toolResults: Array<Record<string, unknown>> | undefined;
  for (const message of conversation) {
    if (message.role !== "tool") {
      toolResults = undefined;
      turns.push(toAnthropicTurn(message));
      continue;
    }
    if (toolResults === undefined) {
      toolResults = [];
      turns.push({ role: "user", content: toolResults });
    }
    toolResults.push(toAnthropicToolResultBlock(message));
  }
  return turns;
}

export function buildAnthropicMessagesRequest(
  input: AnthropicMessagesRequestOptions,
): Record<string, unknown> {
  return shapeAnthropicMessagesRequest(input).body;
}

/** The request body and, on models with preserved thinking, what its answer has to keep. */
function shapeAnthropicMessagesRequest(
  input: AnthropicMessagesRequestOptions,
): { readonly body: Record<string, unknown>; readonly sent?: AnthropicSentRequest } {
  const messages = [...prepareMessagesForWire(input.messages, input.options)];
  // Side queries and continuations can end with assistant text. Claude 4.6
  // and later answer 400 to such a prefill, with thinking off too; retain the
  // context and ask for continuation in a user turn instead.
  if (anthropicRejectsPrefill(input.model) && messages.at(-1)?.role === "assistant") {
    messages.push({ role: "user", content: "Continue the previous response, following the requested format." });
  }
  const systemMessages = messages.filter((message) =>
    message.role === "system" || message.role === "developer"
  );
  const optionSystemPrompt = withResponseDetailSystemPrompt(
    input.options?.systemPrompt?.trim(), input.options?.responseDetailOverride,
  );
  const optionSplit = optionSystemPrompt
    ? splitOptionSystemPrompt(optionSystemPrompt)
    : undefined;
  const systemMessageHasCacheControl = systemMessages.some((message) =>
    hasEphemeralCacheControl(message)
  );
  const maxTokens = input.maxTokens ?? 4096;
  const conversation = messages.filter((message) =>
    message.role !== "system" && message.role !== "developer"
  );
  const preservesThinking = anthropicPreservesThinking(input.model);

  const body: Record<string, unknown> = {
    model: input.model,
    messages: toAnthropicTurns(conversation),
    max_tokens: maxTokens,
  };

  const wireMessages = body.messages as Array<Record<string, unknown>>;
  const lastWireMessage = wireMessages.at(-1);
  const dynamicTail = optionSplit?.dynamicTail;
  const tailOnLastUserMessage =
    dynamicTail !== undefined && lastWireMessage?.role === "user";
  if (tailOnLastUserMessage && !preservesThinking) {
    appendDynamicTailBlock(lastWireMessage, dynamicTail);
  }

  const systemBlocks = [
    ...(optionSplit
      ? buildOptionSystemBlocks(
        optionSplit,
        !systemMessageHasCacheControl,
        !tailOnLastUserMessage,
      )
      : []),
    ...systemMessages.flatMap((message) => {
      const normalized = normalizeAnthropicMessageContent(message);
      if (typeof normalized === "string") {
        return normalized.length > 0
          ? [{
            type: "text",
            text: normalized,
          }]
          : [];
      }
      return normalized.filter((block) => block.type === "text");
    }),
  ];
  const systemHasCacheControl = systemBlocks.some((block) =>
    Object.prototype.hasOwnProperty.call(block, "cache_control")
  );
  let system: string | Array<Record<string, unknown>> = "";
  if (systemHasCacheControl) {
    system = systemBlocks;
  } else if (systemBlocks.length > 0) {
    system = systemBlocks
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("\n\n");
  }
  if (system.length > 0) body.system = system;
  // Task 28: the Fable/Mythos 5 family removed sampling parameters —
  // sending `temperature` returns a 400 (provider docs, verified
  // 2026-07-08). Opus-family behavior is unchanged.
  const thinkingControl = anthropicThinkingControl(input.model);
  const alwaysOnThinking = thinkingControl === "always_on";
  const betweenToolsThinking = anthropicSupportsBetweenToolsThinking(input.model);
  // `temperature` is "deprecated for this model" (400) on Opus 5, Sonnet 5,
  // Opus 4.8 and Opus 4.7 as well (probed 2026-09-11); the 4.6 generation
  // and older still take it.
  if (
    input.options?.temperature !== undefined &&
    anthropicAcceptsSamplingParameters(input.model)
  ) {
    body.temperature = input.options.temperature;
  }
  if (
    input.options?.stopSequences !== undefined &&
    input.options.stopSequences.length > 0
  ) {
    body.stop_sequences = [...input.options.stopSequences];
  }
  const structuredOutputTool = buildAnthropicStructuredOutputTool(input.options);
  const tools = structuredOutputTool
    ? [...input.tools, structuredOutputTool]
    : [...input.tools];
  if (
    structuredOutputTool &&
    input.tools.some(
      (tool) =>
        tool.function.name === ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
    )
  ) {
    throw new LLMCapabilityError(
      "anthropic",
      "structured_output_with_tools",
      `tool name ${ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME} is reserved for structured output`,
    );
  }
  if (tools.length > 0) body.tools = toAnthropicTools(tools);
  // gaphunt3 #1: the Messages API rejects a forced tool_choice
  // ({type:'any'}/{type:'tool'}) when extended thinking is enabled (it only
  // permits 'auto'/'none', returning a 400 otherwise). Mirror that constraint
  // by omitting any forced tool_choice (falling back to auto) whenever
  // thinking will be enabled on this request.
  //
  // Task 28: on the always-on family (Fable/Mythos 5, Opus 5.5, Opus 5.6,
  // Sonnet 5.6) thinking is ALWAYS on server-side regardless of
  // `reasoningEffort`, so the forced-tool_choice constraint applies
  // unconditionally there. Fable 5.1 and later, Opus 5.5, Opus 5.6 and
  // Sonnet 5.6 reject forced tool use outright ("tool_choice: type "tool"
  // and "any" are not supported for this model", Opus 5.5 and Opus 5.6
  // migration guides); falling back to auto never 400s.
  const thinkingEnabled =
    alwaysOnThinking || betweenToolsThinking || input.options?.reasoningEffort !== undefined;
  if (input.options?.toolChoice !== undefined) {
    const toolChoice = parseAnthropicToolChoice(input.options.toolChoice);
    if (toolChoice !== undefined && (isHaiku55(input.model) || !thinkingEnabled || input.options.toolChoice === "none")) {
      body.tool_choice = toolChoice;
    }
  }
  if (structuredOutputTool && input.tools.length === 0 && (isHaiku55(input.model) || !thinkingEnabled)) {
    body.tool_choice = {
      type: "tool",
      name: ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
    };
  }
  // Task 28: never attach another `thinking` config than `adaptive` for the
  // always-on family (Fable/Mythos 5, Opus 5.5, Opus 5.6, Sonnet 5.6):
  // `disabled` and `enabled`/budget_tokens return a 400, and omitting the
  // param runs adaptive thinking. Depth is the effort parameter's job on that
  // family. Fable 5.2, Opus 5.6 and Sonnet 5.6 are asked for summaries: what
  // they say between two tool calls comes in thinking blocks, which are empty
  // without `display`.
  //
  // Opus 5, Sonnet 5, Opus 4.8 and Opus 4.7 return the same 400 for
  // `enabled` + `budget_tokens` ("Use thinking.type.adaptive and
  // output_config.effort"); they and the 4.6 generation take adaptive
  // thinking, with depth steered by effort. Only Opus 4.5, Sonnet 4.5,
  // Haiku 4.5 and older still budget their thinking. Probed live
  // 2026-09-11; see anthropicThinkingControl.ts.
  const effortLevels = resolveReasoningEffort({ provider: "anthropic", model: input.model }).levels;
  const requestedEffort = input.options?.reasoningEffort;
  const normalizedEffort = (requestedEffort === "max" || requestedEffort === "xhigh") &&
    !effortLevels.includes(requestedEffort) ? "high" : requestedEffort;
  if (isHaiku55(input.model)) {
    body.thinking = requestedEffort === "none"
      ? { type: "disabled" }
      : { type: "adaptive", display: "summarized" };
  } else if (betweenToolsThinking) {
    // `none` turns off up-front reasoning, but Sonnet 5.5 still produces
    // progress-update thinking between tools. It accepts no additional
    // fields in this mode. All actual effort tiers retain adaptive thinking.
    body.thinking = requestedEffort === "none"
      ? { type: "between_tools" }
      : { type: "adaptive", display: "summarized" };
  } else if (alwaysOnThinking) {
    if (anthropicAsksForThinkingSummaries(input.model)) {
      body.thinking = { type: "adaptive", display: "summarized" };
    }
  } else if (thinkingEnabled) {
    body.thinking = thinkingControl === "adaptive"
      ? { type: "adaptive" }
      : {
          type: "enabled",
          budget_tokens: anthropicManualBudgetTokens(
            normalizedEffort,
            maxTokens,
          ),
        };
  }
  // The effort dial only means something on the wire as output_config.effort;
  // Sonnet 4.5 and Haiku 4.5 reject the field, so it stays off for them.
  const effort = anthropicEffort(normalizedEffort);
  if (
    effort !== undefined &&
    effortLevels.includes(effort)
  ) {
    body.output_config = { effort };
  }
  // Fast mode rides the session's "priority" service tier. It is sent only
  // to the models that accept it; the adapter adds the matching beta header.
  if (
    anthropicFastModeRequested(input.options) &&
    anthropicSupportsFastMode(input.model)
  ) {
    body.speed = "fast";
  }
  if (input.contextManagement) {
    body.context_management = input.contextManagement;
  }
  if (!preservesThinking) return { body };
  return {
    body,
    sent: replayAnthropicTurns({
      system: body.system,
      tools: body.tools,
      turns: wireMessages,
      assistants: conversation.filter((message) => message.role === "assistant"),
      tail: tailOnLastUserMessage ? dynamicTail : undefined,
      thinking: input.replayThinking !== false,
    }),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Preserve an explicitly present nested count, even when malformed, so chat
 * and streaming both suppress flat fallback for an invalid nested value.
 * In streams the latest explicit count replaces the previous one, including
 * invalid updates; an omitted count leaves the previous value unchanged.
 */
export function readAnthropicThinkingTokenDetails(
  usageRecord: Record<string, unknown>,
): { readonly thinking_tokens: unknown } | undefined {
  const details = asRecord(usageRecord.output_tokens_details);
  return details && Object.hasOwn(details, "thinking_tokens")
    ? { thinking_tokens: details.thinking_tokens }
    : undefined;
}

/**
 * Anthropic reports thinking as a subset of inclusive `output_tokens` at
 * `usage.output_tokens_details.thinking_tokens`. Older payloads may still
 * emit a flat `reasoning_output_tokens` field.
 *
 * A malformed nested count is dropped rather than replaced by the legacy
 * field. A count above `output_tokens` is clamped to that inclusive total.
 */
export function readAnthropicReasoningOutputTokens(
  usageRecord: Record<string, unknown>,
): number | undefined {
  const details = readAnthropicThinkingTokenDetails(usageRecord);
  let raw: number | undefined;
  if (details) {
    if (!isFiniteNumber(details.thinking_tokens) || details.thinking_tokens < 0) {
      return undefined;
    }
    raw = details.thinking_tokens;
  } else if (
    isFiniteNumber(usageRecord.reasoning_output_tokens) &&
    usageRecord.reasoning_output_tokens >= 0
  ) {
    raw = usageRecord.reasoning_output_tokens;
  } else {
    return undefined;
  }

  const outputTokens = usageRecord.output_tokens;
  if (isFiniteNumber(outputTokens) && outputTokens >= 0 && raw > outputTokens) {
    return outputTokens;
  }
  return raw;
}

/**
 * Anthropic thinking counts are a subset of inclusive `output_tokens`, which
 * is stored as `completionTokens`. Mark that subset so the session budget
 * adds completion once. A reasoning count above completion stays unmarked
 * and is still added on top.
 * Also mark Anthropic's exclusive input counter. Cache reads and writes are
 * billed in addition to input_tokens, unlike OpenAI-compatible input counters.
 */
export function markAnthropicReasoningIncludedInCompletion(
  usage: LLMUsage,
): LLMUsage {
  usage = { ...usage, cacheInputExcludedFromPrompt: true };
  const reasoning = usage.reasoningOutputTokens;
  if (reasoning === undefined || reasoning > usage.completionTokens) {
    return usage;
  }
  return { ...usage, reasoningIncludedInCompletion: true };
}

/**
 * Anthropic reports cache reads and cache writes separately from
 * `input_tokens`. Processed tokens are ordinary input plus those cache
 * tokens plus output.
 *
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance
 */
export function withAnthropicProcessedTokenTotal(usage: LLMUsage): LLMUsage {
  // Malformed negative cache counters must never credit previously spent tokens.
  const cachedInputTokens = usage.cachedInputTokens === undefined
    ? undefined
    : Math.max(0, usage.cachedInputTokens);
  const cacheCreationInputTokens = usage.cacheCreationInputTokens === undefined
    ? undefined
    : Math.max(0, usage.cacheCreationInputTokens);
  const totalTokens =
    usage.promptTokens +
    usage.completionTokens +
    (cachedInputTokens ?? 0) +
    (cacheCreationInputTokens ?? 0);
  if (totalTokens === usage.totalTokens &&
    cachedInputTokens === usage.cachedInputTokens &&
    cacheCreationInputTokens === usage.cacheCreationInputTokens) return usage;
  return {
    ...usage,
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
  };
}

export function parseAnthropicMessagesResponse(
  model: string,
  response: Record<string, unknown>,
  request: AnthropicMessagesRequestOptions,
): LLMResponse {
  const contentBlocks = Array.isArray(response.content)
    ? (response.content as Array<Record<string, unknown>>)
    : [];
  const structuredSchema = request.options?.structuredOutput?.schema;
  const structuredOutputBlock =
    request.options?.structuredOutput?.enabled === false || !structuredSchema
      ? undefined
      : contentBlocks.find(
        (block) =>
          block.type === "tool_use" &&
          block.name === ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
      );
  const structuredOutput =
    structuredSchema &&
      structuredOutputBlock &&
      "input" in structuredOutputBlock
      ? parseStructuredOutputValue(
        structuredOutputBlock.input,
        structuredSchema.name,
        structuredSchema.schema,
      )
      : undefined;
  const toolCalls = normalizeToolCalls(
    contentBlocks
      .filter(
        (block) =>
          block.type === "tool_use" &&
          block.name !== ANTHROPIC_STRUCTURED_OUTPUT_TOOL_NAME,
      )
      .map(
        (block): LLMToolCall => ({
          id: String(block.id ?? ""),
          // Decode the encoded `mcp__server__tool` form back to the
          // internal-registry `mcp.server.tool` form before dispatch.
          // Non-MCP names (e.g. `FileEdit`) pass through unchanged.
          name: decodeMcpToolNameFromWire(
            String(block.name ?? ""),
            request.tools.map((tool) => tool.function.name),
          ),
          arguments: JSON.stringify(block.input ?? {}),
        }),
      ),
  );
  const content = contentBlocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("");
  const thinking = contentBlocks.flatMap((block) => {
    if (block.type === "thinking" && typeof block.thinking === "string") {
      return [{
        text: String(block.thinking),
        ...(typeof block.signature === "string"
          ? { signature: String(block.signature) }
          : {}),
        redacted: false,
        kind: "thinking" as const,
      }];
    }
    if (block.type === "redacted_thinking") {
      return [{
        text: typeof block.data === "string" ? String(block.data) : "",
        redacted: true,
        kind: "thinking" as const,
      }];
    }
    return [];
  });
  const usageRecord =
    response.usage && typeof response.usage === "object"
      ? (response.usage as Record<string, unknown>)
      : {};
  const serverToolUse =
    usageRecord.server_tool_use &&
      typeof usageRecord.server_tool_use === "object" &&
      !Array.isArray(usageRecord.server_tool_use)
      ? (usageRecord.server_tool_use as Record<string, unknown>)
      : {};
  const preparedMessages = prepareMessagesForWire(
    request.messages,
    request.options,
  );
  const shaped = shapeAnthropicMessagesRequest(request);
  const requestMetrics = withSerializedMetrics(
    collectRequestMetrics(preparedMessages, request.tools),
    shaped.body,
    request.options,
  );

  // `usage.speed` is the speed the turn was actually served at. Fast mode
  // bills at its own rates, and a request that asked for fast can still be
  // served (and billed) at standard speed, so cost follows this field.
  const servedSpeed =
    usageRecord.speed === "fast" || usageRecord.speed === "standard"
      ? usageRecord.speed
      : undefined;

  const normalizedUsage = withAnthropicProcessedTokenTotal(
    markAnthropicReasoningIncludedInCompletion(
      coerceUsage({
        promptTokens: usageRecord.input_tokens,
        completionTokens: usageRecord.output_tokens,
        totalTokens: undefined,
        cachedInputTokens: usageRecord.cache_read_input_tokens,
        cacheCreationInputTokens: usageRecord.cache_creation_input_tokens,
        cacheCreation1hInputTokens: (usageRecord.cache_creation as Record<string, unknown> | undefined)?.ephemeral_1h_input_tokens,
        reasoningOutputTokens: readAnthropicReasoningOutputTokens(usageRecord),
        webSearchRequests: serverToolUse.web_search_requests,
      }),
    ),
  );

  return {
    content,
    toolCalls,
    usage: {
      ...normalizedUsage,
      ...(servedSpeed !== undefined ? { speed: servedSpeed } : {}),
    },
    model:
      typeof response.model === "string" ? response.model : model,
    finishReason:
      response.stop_reason === "tool_use" &&
        toolCalls.length === 0 &&
        structuredOutput
        ? "stop"
        : requireMappedFinishReason("anthropic", response.stop_reason),
    requestMetrics: withEndpointMarkers(requestMetrics, "/messages", response),
    ...(structuredOutput ? { structuredOutput } : {}),
    ...(thinking.length > 0 ? { thinking } : {}),
    ...(shaped.sent !== undefined
      ? anthropicReplayOf(request.model, contentBlocks, shaped.sent)
      : {}),
  };
}
