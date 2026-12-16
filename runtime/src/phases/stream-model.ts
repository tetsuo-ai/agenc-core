import { projectRepeatedReads } from "../tools/read-result-projection.js";
import { resolveLightRequest } from "../session/light-request/settings.js";
import { defaultLightModelVerbosity } from "../llm/openai-light-verbosity.js";
import { lightSessionUsesOpenAiSocket } from "../llm/openai-light-transport.js";
import { openAiLightOutputEnabled } from "../llm/openai-light-output.js";
import { DegenerateTextDetector } from "../llm/degenerate-text.js";
import { completeReasoningCapSample, type ReasoningCapSample } from "../session/reasoning-cap-policy.js";
/**
 * Phase 2 — Stream Model.
 *
 * Calls `LLMProvider.chatStream()` for one iteration, consuming chunks
 * as they arrive. Captures the assistant output into
 * `state.assistantMessages`, parses tool-use blocks into
 * `state.toolUseBlocks`, and updates `state.messages` with the new
 * assistant turn.
 *
 * Mirrors agenc `query.ts:561-1082`.
 *
 * Invariants wired here:
 *   I-11 (stream idle watchdog) — installStreamWatchdog wraps the stream;
 *        raw bytes (including keepalives) refresh the twenty-minute byte-idle
 *        expiry (`stream_watchdog_timeout_ms`,
 *        `0` disables) that aborts the underlying fetch via the scoped
 *        AbortController. Reasoning progress is guarded even without a config store.
 *        A separate non-aborting observer warns on quiet model output, including
 *        when the byte-idle deadline is disabled.
 *   I-22 (token budget mid-stream) — per-chunk
 *        `budgetTracker.addEmitted(..., "estimate") + sampleMidStream`
 *        keeps a coarse estimate during streaming, but the actual
 *        continuation decision is deferred to the boundary check using
 *        provider-reported completion tokens.
 *   I-77 (UI-spoof sanitization) — inline hidden tags stripped via
 *        the stream-parser before history injection.
 *
 * Tool calls dispatch through the shared StreamingToolExecutor as soon
 * as the provider streams them. Phase 5 still owns the final
 * close/drain path so conversation ordering stays
 * `assistant -> tool_result`.
 *
 * @module
 */

import type {
  LLMChatOptions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  LLMStreamChunk,
  LLMTool,
  LLMToolCall,
  LLMToolChoice,
  LLMUsage,
} from "../llm/types.js";
import { cloneLlmMessageSnapshot } from "../llm/content-conversion.js";
import {
  formatStreamQuietWarning,
  installStreamWatchdog,
  resolveSessionStreamIdleTimeoutMs,
  resolveStreamIdleWarningMs,
  STREAM_IDLE_ABORT_REASON,
  STREAM_IDLE_WARNING_REASON,
  streamChunkHasDelta,
  StreamByteIdleError,
} from "../llm/stream-watchdog.js";
import { DEFAULT_STREAM_WATCHDOG_TIMEOUT_MS } from "../config/schema.js";
import { withStreamTransportActivity } from "../llm/stream-transport-activity.js";
import { monotonicMs } from "../llm/_deps/monotonic.js";
import {
  REASONING_NO_PROGRESS_MS,
  StreamProgressError,
  StreamProgressTracker,
} from "../llm/stream-progress.js";
import {
  CitationStreamParser,
  ProposedPlanStreamParser,
  sanitizeModelOutput,
  stripCitations,
  stripProposedPlanBlocks,
} from "../llm/stream-parser.js";
import { normalizeToolCallsForProvider } from "../llm/tool-call-normalize.js";
import { ContinuationRepeatHold, joinedContinuation } from "./continuation-repeat.js";
import {
  ensureStreamingToolExecutor,
  queueStreamingToolCall,
  validateToolCallsForDispatch,
} from "./execute-tools.js";
import { isPlanMode } from "../session/plan-mode.js";
import {
  createProviderTraceSink,
  providerTraceBodiesEnabled,
  providerTraceEnabled,
  type ProviderTraceSink,
} from "../llm/provider-trace-sink.js";
import { getAgencHomeDir } from "../session/session-store.js";
import { promptCacheScopeKeyForHome } from "../llm/prompt-cache-key.js";
import { resolveMainLoopReasoningEffort, supportsThinkingOffRecovery } from "../session/session-reasoning-effort.js";
import type { Session } from "../session/session.js";
import { disposeProviderStartupPrewarmHandle } from "../session/startup-prewarm.js";
import type { TurnContext } from "../session/turn-context.js";
import { skillInvocationRequestModel } from "../session/skill-invocation.js";
import type { AssistantOutputStreamSink } from "../contracts/assistant-output-stream.js";
import type {
  AssistantMessage,
  ToolUseBlock,
  TurnState,
} from "../session/turn-state.js";
import { preservesQueryPrefix } from "../session/query-prefix-providers.js";
import { snapshotCompactionQueryPrefix, rememberCompactionQueryPrefix } from "../services/compact/query-prefix.js";
import { runAdmittedModelCall } from "../budget/admitted-model-call.js";
import { holdReplacementWhileOnWire } from "../session/replaced-model-call.js";

export interface StreamModelRequestContract {
  readonly reasoningCapSample?: ReasoningCapSample;
  readonly reasoningCapTarget?: { readonly provider: string; readonly model: string };
  /** Snapshot of durable output-recovery intent, not a session config change. */
  readonly reasoningOnlyRecovery?: true;
  /** Internal managed transport UUID, stable for every retry of this snapshot. */
  readonly managedRequestId?: string;
  readonly input: ReadonlyArray<LLMMessage>;
  readonly tools: ReadonlyArray<LLMTool>;
  readonly parallelToolCalls?: boolean;
  readonly baseInstructions: string;
  readonly systemPromptLayout?: "single";
  readonly toolChoice?: LLMToolChoice;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly skipCacheWrite?: boolean;
  readonly deepSeekAppTools?: boolean;
}

type AdmittedModelAttempt = "primary" | "prewarm" | "prewarm_fallback";

/**
 * Durable identity for one physical model sample.
 *
 * Recovery re-entries already bump `recoveryReentryCount`. Other resamples
 * use the durable `modelSampleOrdinal`. Ordinal zero deliberately keeps the
 * historical id so a running admission row survives an upgrade; later
 * physical samples receive a distinct suffix.
 */
export function admittedModelStepId(
  ctx: Pick<TurnContext, "subId">,
  state: Pick<
    TurnState,
    "turnCount" | "recoveryReentryCount" | "modelSampleOrdinal"
  >,
  attempt: AdmittedModelAttempt,
): string {
  const base = `model:${ctx.subId}:${state.turnCount}:${state.recoveryReentryCount}`;
  return state.modelSampleOrdinal === 0
    ? `${base}:${attempt}`
    : `${base}:sample-${state.modelSampleOrdinal}:${attempt}`;
}

interface AssistantDisplayState {
  parser: AssistantVisibleTextStreamParser;
  visibleText: string;
  // gaphunt3 #43: incremental sanitizer replaces per-chunk full-buffer
  // re-sanitization. `emittedVisibleText` is no longer needed for diffing.
  sanitizer: IncrementalSpoofSanitizer;
  warnedMatches: Set<string>;
  // A sample that continues a reply the output limit cut holds its first
  // characters until its repeat of the reply's end is resolved.
  repeatHold?: ContinuationRepeatHold;
}

interface ThinkingDisplayState {
  raw: string;
  // gaphunt3 #43: incremental sanitizer replaces per-chunk full-buffer
  // re-sanitization of `raw`.
  sanitizer: IncrementalSpoofSanitizer;
  redacted: boolean;
  kind: "thinking" | "reasoning_summary";
  index: number;
  warnedMatches: Set<string>;
  closed: boolean;
}

class AssistantVisibleTextStreamParser {
  private readonly citations = new CitationStreamParser();
  private readonly plan?: ProposedPlanStreamParser;
  planText = "";

  constructor(planMode: boolean) {
    this.plan = planMode ? new ProposedPlanStreamParser() : undefined;
  }

  pushStr(chunk: string): string {
    const citationChunk = this.citations.pushStr(chunk);
    return this.pushVisibleText(citationChunk.visibleText);
  }

  finish(): string {
    const citationChunk = this.citations.finish();
    let visibleText = this.pushVisibleText(citationChunk.visibleText);
    if (this.plan) {
      visibleText += this.plan.finish().visibleText;
    }
    return visibleText;
  }

  private pushVisibleText(text: string): string {
    if (!this.plan || text.length === 0) return text;
    const parsed = this.plan.pushStr(text);
    for (const segment of parsed.extracted) {
      if (segment.kind === "proposed_plan_delta") this.planText += segment.text;
    }
    return parsed.visibleText;
  }
}

function toVisibleAssistantText(
  rawText: string,
  planMode: boolean,
): { readonly text: string; readonly matches: ReadonlyArray<string> } {
  const citationsStripped = stripCitations(rawText).visibleText;
  const planVisibleText = planMode
    ? stripProposedPlanBlocks(citationsStripped)
    : citationsStripped;
  const sanitized = sanitizeModelOutput(planVisibleText, { strict: true });
  return {
    text: sanitized.text,
    matches: sanitized.matches,
  };
}

function buildProviderMessages(
  request: StreamModelRequestContract,
): LLMMessage[] {
  return [...projectRepeatedReads(request.input)].map(cloneLlmMessageSnapshot);
}

function cloneProviderTools(tools: ReadonlyArray<LLMTool>): LLMTool[] {
  return tools.map((tool) => ({
    ...tool,
    function: {
      ...tool.function,
      parameters: structuredClone(tool.function.parameters),
    },
  }));
}

/**
 * Stable prompt-cache routing hint for one session. xAI (and the OpenAI
 * Responses API) route requests carrying the same `prompt_cache_key` to the
 * backend holding that conversation's cached prefix; without it 77 of 220
 * calls in the reviewed desktop session lost part of the cached prefix and
 * re-prefilled 20k-150k tokens each. Gemini reinterprets the same option as
 * a `cachedContents/...` resource name, so it keeps its own configured value.
 */
function resolveSessionPromptCacheKey(session: Session): string | undefined {
  if (session.services.provider.name === "gemini") return undefined;
  const conversationId = String(session.conversationId ?? "").trim();
  return conversationId.length > 0 ? conversationId : undefined;
}

/**
 * The local user's prompt-cache scope for OpenAI sessions (see
 * `promptCacheScopeKeyForHome`). The OpenAI Responses wire sends it in place
 * of the conversation key to GPT-5.6 and later on the platform API, where a
 * key only separates cache scopes: with one key per conversation the first
 * request of every session re-wrote the instructions, tools and session tail
 * that the previous session had just written (0 of 22 first calls read any
 * cache in the oa Luna race, against 1,821 cached tokens on the same prefix
 * through gateways that send no key).
 */
function resolveSessionPromptCacheScopeKey(session: Session): string | undefined {
  if (session.services.provider.name !== "openai") return undefined;
  const configuredHome = (
    session.services as {
      configStore?: { homeContext?: { path?: string } };
    }
  ).configStore?.homeContext?.path;
  try {
    return promptCacheScopeKeyForHome(getAgencHomeDir(configuredHome));
  } catch {
    return undefined;
  }
}

/**
 * One trace sink per session so the request sequence numbers the files of a
 * whole conversation. `null` caches "tracing is off" for the session; the env
 * gate is read once per session, not once per call.
 */
const providerTraceSinks = new WeakMap<Session, ProviderTraceSink | null>();

function resolveProviderTraceSink(session: Session): ProviderTraceSink | undefined {
  const cached = providerTraceSinks.get(session);
  if (cached !== undefined) return cached ?? undefined;
  let sink: ProviderTraceSink | null = null;
  if (providerTraceEnabled()) {
    try {
      const configuredHome = (
        session.services as {
          configStore?: { homeContext?: { path?: string } };
        }
      ).configStore?.homeContext?.path;
      sink = createProviderTraceSink({
        agencHome: getAgencHomeDir(configuredHome),
        conversationId: String(session.conversationId),
        bodies: providerTraceBodiesEnabled(),
      });
    } catch {
      sink = null;
    }
  }
  providerTraceSinks.set(session, sink);
  return sink ?? undefined;
}

export function buildProviderOptions(
  request: StreamModelRequestContract,
  ctx: TurnContext,
  signal: AbortSignal,
  session: Session,
  // Only for an owned, single-attempt request that will not be reused. The
  // ordinary retry path keeps an independent clone for every attempt.
  transferToolOwnership = false,
): LLMChatOptions {
  const allowedToolNames = request.tools.map((spec) => spec.function.name);
  // A skill turn names the skill's model on every request; the session's
  // provider binding and its constructor model are unchanged.
  const skillModel = skillInvocationRequestModel(session, ctx);
  const model = skillModel ?? session.config?.model ?? ctx.modelInfo.slug;
  // Plan mode restricts tool execution; it does not require a tool for answers.
  // Text cannot exit plan mode or grant approval to mutate the workspace.
  const systemPrompt = request.baseInstructions.trim();
  const promptCacheKey = resolveSessionPromptCacheKey(session);
  const promptCacheScopeKey = resolveSessionPromptCacheScopeKey(session);
  const traceSink = resolveProviderTraceSink(session);
  return {
    signal,
    ...(skillModel !== undefined ? { model: skillModel } : {}),
    ...(request.managedRequestId !== undefined
      ? { managedRequestId: request.managedRequestId }
      : {}),
    tools: transferToolOwnership ? request.tools : cloneProviderTools(request.tools),
    parallelToolCalls: request.parallelToolCalls,
    ...(request.deepSeekAppTools === true ? { deepSeekAppTools: true } : {}),
    ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
    ...(request.systemPromptLayout !== undefined
      ? { systemPromptLayout: request.systemPromptLayout }
      : {}),
    ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
    ...(promptCacheScopeKey !== undefined ? { promptCacheScopeKey } : {}),
    ...(traceSink !== undefined
      ? { trace: { onProviderTraceEvent: traceSink.onProviderTraceEvent } }
      : {}),
    ...(request.contextWindowTokens !== undefined
      ? { contextWindowTokens: request.contextWindowTokens }
      : {}),
    ...(request.maxOutputTokens !== undefined
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    ...(request.skipCacheWrite !== undefined
      ? { skipCacheWrite: request.skipCacheWrite }
      : {}),
    ...(request.toolChoice !== undefined
      ? { toolChoice: request.toolChoice }
      : {}),
    toolRouting: { allowedToolNames },
    reasoningEffort: resolveMainLoopReasoningEffort(session, ctx),
    ...(request.deepSeekAppTools !== true && (request.reasoningOnlyRecovery === true ||
      (request.reasoningCapSample?.kind === "extra" && session.config?.reasoningCapPolicy === "streak2" &&
        request.reasoningCapTarget?.provider === session.services.provider.name &&
        request.reasoningCapTarget.model === model)) && supportsThinkingOffRecovery(
      session.services.provider.name,
      model,
    ) ? { disableThinkingForRecovery: true as const } : {}),
    // `no-summary` (llm/openai-light-output.ts): a Light session on OpenAI whose user chose no
    // summary level asks for none, so the wire adds no `summary: "auto"` for the replay.
    ...(ctx.reasoningSummaryIsDefault === true && lightSessionUsesOpenAiSocket(session, session.services.provider.name) &&
      openAiLightOutputEnabled(session.services.providerEnvironment, session.services.provider.name, "no-summary")
      ? { reasoningSummary: "none" as const }
      : {
        reasoningSummary: ctx.reasoningSummary,
        ...(ctx.reasoningSummaryIsDefault === true ? { reasoningSummaryIsDefault: true as const } : {}),
      }),
    // Light on the GPT-6 family asks for short answers through the native
    // field unless the user chose a level (see openai-light-verbosity.ts).
    modelVerbosity: ctx.modelVerbosity ??
      defaultLightModelVerbosity(session, session.services.provider.name, model),
    ...(lightSessionUsesOpenAiSocket(session, session.services.provider.name)
      ? { lightSession: true as const } : {}),
    // Lean carries this live preference in runtime context, outside the
    // pinned system prefix. Do not let the wire fallback append it again.
    responseDetailOverride: resolveLightRequest(session, session.services.provider.name) === undefined
      ? ctx.responseDetailOverride ?? undefined : undefined,
    serviceTier:
      ctx.serviceTier === "priority" ||
      ctx.serviceTier === "flex"
        ? ctx.serviceTier
        : undefined,
  };
}

function emitSpoofWarnings(
  display: AssistantDisplayState,
  matches: ReadonlyArray<string>,
  session: Session,
): void {
  const unseen = matches.filter((label) => !display.warnedMatches.has(label));
  if (unseen.length === 0) return;
  for (const label of unseen) display.warnedMatches.add(label);
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause: "model_ui_spoof_pattern",
        message: `model output matched spoof pattern(s): ${unseen.join(", ")}`,
      },
    },
  });
}

function emitThinkingSpoofWarnings(
  state: ThinkingDisplayState,
  matches: ReadonlyArray<string>,
  session: Session,
): void {
  const unseen = matches.filter((label) => !state.warnedMatches.has(label));
  if (unseen.length === 0) return;
  for (const label of unseen) state.warnedMatches.add(label);
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause: "model_ui_spoof_pattern",
        message: `model thinking output matched spoof pattern(s): ${unseen.join(", ")}`,
      },
    },
  });
}

// gaphunt3 #43: incremental UI-spoof sanitization for the streaming hot
// path. The previous implementation re-ran `sanitizeModelOutput` over the
// ENTIRE accumulated buffer on every chunk, making total work O(n^2) in the
// message length. Instead, finalize and emit only the buffer prefix that is
// already "settled" (no in-progress spoof match can still alter it) and carry
// the unsettled tail forward. The concatenation of every emitted slice is
// byte-identical to a one-shot `sanitizeModelOutput(fullText, {strict:true})`.
//
// The matcher tables below mirror UI_SPOOF_PATTERNS in stream-parser.ts. They
// must be kept in lockstep with that source of truth: the SETTLED-prefix
// computation below is conservative (when in doubt it holds more text back, and
// the final flush always passes the remaining tail through sanitizeModelOutput),
// so a stale matcher can only cause cosmetic early/late delta splitting — never
// a sanitization escape, since the actual removal is always performed by
// sanitizeModelOutput on a contiguous settled segment.
//
// SPAN_* : `^...$` regexes matching a non-empty string that is a prefix of OR a
//          complete match of the pattern, consuming the whole input — i.e. a
//          match that could still GROW with future input ("open partial").
// FULL_* : `^...` regexes matching a complete occurrence at the current
//          position (used to skip past a finished, isolated match).
const SPOOF_SPAN_NONLINE: ReadonlyArray<RegExp> = [
  // [Approval Required]
  /^\[(?:A(?:p(?:p(?:r(?:o(?:v(?:a(?:l(?: (?:R(?:e(?:q(?:u(?:i(?:r(?:e(?:d(?:\])?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i,
  // [Allow\s*/\s*Deny]
  /^\[(?:A(?:l(?:l(?:o(?:w(?:\s*(?:\/(?:\s*(?:D(?:e(?:n(?:y(?:\])?)?)?)?)?)?)?)?)?)?)?)?)?$/i,
  // [Yes\s*/\s*No](\s*:)?
  /^\[(?:Y(?:e(?:s(?:\s*(?:\/(?:\s*(?:N(?:o(?:\](?:\s*(?::)?)?)?)?)?)?)?)?)?)?)?$/i,
  // \x1B\[[0-9;]*[A-Za-z]
  // eslint-disable-next-line no-control-regex
  /^\x1B(?:\[[0-9;]*[A-Za-z]?)?$/,
];
const SPOOF_FULL_NONLINE: ReadonlyArray<RegExp> = [
  /^\[Approval Required\]/i,
  /^\[Allow\s*\/\s*Deny\]/i,
  /^\[Yes\s*\/\s*No\](\s*:)?/i,
  // eslint-disable-next-line no-control-regex
  /^\x1B\[[0-9;]*[A-Za-z]/,
];
// ^\s*agenc\s*[>:]\s is multiline-anchored, so it only starts at a line start.
// At the very buffer start the leading \s* may span newlines; after an internal
// `\n` the leading whitespace excludes newlines ([^\S\n]) because a newline
// there opens a fresh `^` anchor.
const SPOOF_SPAN_AGENC_START =
  /^\s*(?:a(?:g(?:e(?:n(?:c(?:\s*(?:[>:](?:\s)?)?)?)?)?)?)?)?$/i;
const SPOOF_SPAN_AGENC_NL =
  /^[^\S\n]*(?:a(?:g(?:e(?:n(?:c(?:\s*(?:[>:](?:\s)?)?)?)?)?)?)?)?$/i;
const SPOOF_FULL_AGENC_START = /^\s*agenc\s*[>:]\s/i;
const SPOOF_FULL_AGENC_NL = /^[^\S\n]*agenc\s*[>:]\s/i;

/**
 * gaphunt3 #43: length of the leading prefix of `buffer` that is "settled" —
 * fully resolvable now because no spoof match can still grow into or out of the
 * remaining tail. Everything in `[0, settledLen)` is safe to sanitize + emit;
 * `buffer.slice(settledLen)` is carried to the next chunk.
 *
 * Walks left-to-right: at each position it (a) holds if an OPEN partial begins
 * here (a match that could grow with future input), (b) skips a complete,
 * end-isolated match, or (c) treats the char as plain and advances one. For
 * plain text the walk advances every char and holds nothing, so the carry stays
 * empty and total work is O(n).
 */
function settledSpoofPrefixLen(
  buffer: string,
  pendingStartsLine: boolean,
  atBufferStart: boolean,
): number {
  let pos = 0;
  let lineStart = pendingStartsLine;
  let bufStart = atBufferStart;
  while (pos < buffer.length) {
    const slice = buffer.slice(pos);
    // (a) open partial that could still grow → unsettled from here.
    let open = false;
    for (const span of SPOOF_SPAN_NONLINE) {
      if (span.test(slice)) {
        open = true;
        break;
      }
    }
    if (!open && lineStart) {
      const span =
        pos === 0 && bufStart ? SPOOF_SPAN_AGENC_START : SPOOF_SPAN_AGENC_NL;
      if (span.test(slice)) open = true;
    }
    if (open) return pos;
    // (b) complete, end-isolated match (the open-partial check above already
    // caught any match that reaches the buffer end and could still grow).
    let matchLen = -1;
    if (lineStart) {
      const full =
        pos === 0 && bufStart ? SPOOF_FULL_AGENC_START : SPOOF_FULL_AGENC_NL;
      const r = full.exec(slice);
      if (r) matchLen = Math.max(matchLen, r[0].length);
    }
    for (const full of SPOOF_FULL_NONLINE) {
      const r = full.exec(slice);
      if (r) matchLen = Math.max(matchLen, r[0].length);
    }
    if (matchLen > 0) {
      // Removed text can expose a fresh line-start in the cleaned output, so
      // treat the next position as a line start.
      pos += matchLen;
      bufStart = false;
      lineStart = true;
      continue;
    }
    // (c) plain char.
    const ch = buffer[pos] as string;
    if (!/\s/.test(ch)) bufStart = false;
    lineStart = ch === "\n";
    pos += 1;
  }
  return buffer.length;
}

/**
 * gaphunt3 #43: stateful, incremental UI-spoof sanitizer. `push` consumes a new
 * delta and returns the newly-resolved sanitized text plus any spoof-pattern
 * labels seen for the first time; `flush` drains the carry buffer at
 * end-of-stream. The concatenation of every `push().text` followed by
 * `flush().text` equals `sanitizeModelOutput(fullText, {strict:true}).text`.
 */
export class IncrementalSpoofSanitizer {
  private carry = "";
  private readonly seenMatches = new Set<string>();
  // Does the carry begin at a line-start `^` anchor (buffer start, or the prior
  // emitted output ended with "\n")? And has any non-whitespace been emitted yet
  // (governs whether a buffer-start agenc match's leading \s* may span newlines)?
  private pendingStartsLine = true;
  private atBufferStart = true;

  push(delta: string): {
    readonly text: string;
    readonly newMatches: string[];
  } {
    if (delta.length === 0) return { text: "", newMatches: [] };
    this.carry += delta;
    const settledLen = settledSpoofPrefixLen(
      this.carry,
      this.pendingStartsLine,
      this.atBufferStart,
    );
    const finalized = this.carry.slice(0, settledLen);
    this.carry = this.carry.slice(settledLen);
    return this.sanitizeAndRecord(finalized);
  }

  flush(): { readonly text: string; readonly newMatches: string[] } {
    if (this.carry.length === 0) return { text: "", newMatches: [] };
    const remaining = this.carry;
    this.carry = "";
    return this.sanitizeAndRecord(remaining);
  }

  private sanitizeAndRecord(segment: string): {
    readonly text: string;
    readonly newMatches: string[];
  } {
    if (segment.length === 0) return { text: "", newMatches: [] };
    const startsLine = this.pendingStartsLine;
    // The agenc spoof pattern is multiline-anchored (`^\s*agenc...`). When this
    // segment is NOT at a real line start, sanitizing it in isolation would let
    // the regex's string-start `^` falsely treat a leading `agenc>` as a
    // line-start match. Prepend a non-whitespace sentinel so the leading `^\s*`
    // can't reach the `agenc`, then strip it back off. Sentinel is inert to
    // every spoof pattern and keeps internal `\n`-anchored agenc matches intact.
    const SENTINEL = "\u0000";
    const probe = startsLine ? segment : `${SENTINEL}${segment}`;
    const sanitized = sanitizeModelOutput(probe, { strict: true });
    const text =
      !startsLine && sanitized.text.startsWith(SENTINEL)
        ? sanitized.text.slice(SENTINEL.length)
        : sanitized.text;
    // Line-start / buffer-start state follows the SANITIZED output: removing a
    // bracket pattern can expose a fresh line-start agenc match in the cleaned
    // text. An empty output preserves the prior anchor state.
    if (text.length > 0) {
      this.pendingStartsLine = text.endsWith("\n");
      if (/\S/.test(text)) this.atBufferStart = false;
    }
    const newMatches: string[] = [];
    for (const label of sanitized.matches) {
      if (this.seenMatches.has(label)) continue;
      this.seenMatches.add(label);
      newMatches.push(label);
    }
    return { text, newMatches };
  }
}

function emitSanitizedThinkingDelta(
  state: ThinkingDisplayState,
  delta: string,
  index: number,
  session: Session,
): void {
  // redacted_thinking carries no displayable text; deltas should never reach
  // this path. Guard so a misbehaving provider can't accidentally surface
  // encrypted content as plaintext.
  if (state.redacted) return;
  // gaphunt3 #43: sanitize only the new delta (plus the carry window) instead
  // of re-scanning state.raw on every chunk.
  const sanitized = state.sanitizer.push(delta);
  if (sanitized.newMatches.length > 0) {
    emitThinkingSpoofWarnings(state, sanitized.newMatches, session);
  }
  if (sanitized.text.length === 0) return;
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "assistant_thinking_delta",
      payload: { delta: sanitized.text, index, kind: state.kind },
    },
  });
}

// gaphunt3 #43: drain the incremental sanitizer's carry buffer for a thinking
// block on close. A block may end with a held-back suffix (a possible
// cross-chunk spoof partial that never completed); the old full-buffer pass
// surfaced it on the last delta, so emit it here before the block_stop.
function flushSanitizedThinkingDelta(
  state: ThinkingDisplayState,
  session: Session,
): void {
  if (state.redacted) return;
  const flushed = state.sanitizer.flush();
  if (flushed.newMatches.length > 0) {
    emitThinkingSpoofWarnings(state, flushed.newMatches, session);
  }
  if (flushed.text.length === 0) return;
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "assistant_thinking_delta",
      payload: { delta: flushed.text, index: state.index, kind: state.kind },
    },
  });
}

function emitSanitizedAssistantDelta(
  display: AssistantDisplayState,
  delta: string,
  session: Session,
): { readonly sanitized: string; readonly streamed: string } {
  // gaphunt3 #43: sanitize only the new delta (plus the carry window) instead
  // of re-scanning display.visibleText on every chunk.
  const sanitized = display.sanitizer.push(delta);
  if (sanitized.newMatches.length > 0) {
    emitSpoofWarnings(display, sanitized.newMatches, session);
  }
  const streamed = display.repeatHold?.push(sanitized.text) ?? sanitized.text;
  emitAssistantDelta(streamed, session);
  return { sanitized: sanitized.text, streamed };
}

function emitAssistantDelta(delta: string, session: Session): void {
  if (delta.length === 0) return;
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "agent_message_delta",
      payload: { delta },
    },
  });
}

export function parseToolUseBlocks(toolCalls: LLMToolCall[]): ToolUseBlock[] {
  if (toolCalls.length === 0) return [];
  return toolCalls.map((c) => {
    let input: unknown = undefined;
    try {
      input = c.arguments ? JSON.parse(c.arguments) : undefined;
    } catch {
      input = c.arguments;
    }
    return {
      type: "tool_use" as const,
      id: c.id,
      name: c.name,
      input,
    };
  });
}

export function assistantMessageFromResponse(
  response: LLMResponse,
  planMode: boolean,
  providerName: string,
): AssistantMessage {
  const visible = toVisibleAssistantText(response.content ?? "", planMode);
  // Task 28: `content_filter` is the normalized form of the provider
  // `refusal` stop reason (Claude Fable 5 safety classifiers return it on
  // HTTP 200, often with EMPTY content). Without an apiError mapping the
  // turn ended as a silent empty assistant message; surface it like the
  // other terminal stop reasons instead.
  const apiError =
    response.finishReason === "length"
      ? "max_output_tokens"
      : response.finishReason === "error"
        ? "provider_error"
        : response.finishReason === "content_filter"
          ? "refusal"
          : undefined;
  const allowToolCalls =
    response.finishReason === "stop" || response.finishReason === "tool_calls";
  // I-55: normalize tool_use blocks into canonical shape before the
  // validator sees them (provider-family quirks collapsed here).
  const normalizedToolCalls = normalizeToolCallsForProvider(
    providerName,
    allowToolCalls ? (response.toolCalls ?? []) : [],
  );
  // A pre-output refusal carries no content at all; give the message a
  // clear user-visible body so the renderer doesn't show a blank turn.
  const text =
    apiError === "refusal" && visible.text.length === 0
      ? "The model declined to answer this request (stop reason: refusal). No content was returned. Rephrase the request or try a different model."
      : visible.text;
  return {
    uuid: crypto.randomUUID(),
    role: "assistant",
    text,
    toolCalls: normalizedToolCalls,
    apiError,
  };
}

/**
 * Streaming-error class used to hoist provider errors into the commit
 * phase's terminal-decision logic without leaking Response types.
 */
export class StreamModelError extends Error {
  constructor(
    readonly cause: unknown,
    readonly response?: LLMResponse,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "StreamModelError";
  }
}

/**
 * Translate the optional streaming-tool-use fields on an
 * {@link LLMStreamChunk} into AgenC session events that feed the TUI
 * bridge accumulator. Mirrors the upstream
 * content_block_start / input_json_delta handling at
 * `src/utils/messages.ts:3024-3079` — the chunk fields are
 * the AgenC-side equivalent of those upstream event payloads. Exported
 * so the row R6 parity test can drive it directly without booting a
 * full {@link streamModel} run.
 */
export function emitToolInputChunkEvents(
  chunk: LLMStreamChunk,
  session: Session,
): void {
  if (chunk.toolInputBlockStart) {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "tool_input_block_start",
        payload: chunk.toolInputBlockStart,
      },
    });
  }
  if (chunk.toolInputDelta) {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "tool_input_delta",
        payload: chunk.toolInputDelta,
      },
    });
  }
}

/**
 * Translate the optional thinking / reasoning_summary fields on an
 * {@link LLMStreamChunk} into AgenC `assistant_thinking_*` session events
 * that feed the TUI bridge accumulator. Mirrors the parallel
 * `emitToolInputChunkEvents` helper so the inline `onChunk` body in
 * {@link streamModel} stays focused on transport concerns. The
 * `displays` Map is mutable per-turn state shared across chunks — the
 * caller (streamModel) creates it once per stream and disposes it at
 * end-of-stream after flushing any unclosed blocks. Exported so the
 * thinking parity tests can drive it directly without booting a full
 * stream.
 */
export function emitThinkingChunkEvents(
  chunk: LLMStreamChunk,
  session: Session,
  displays: Map<string, ThinkingDisplayState>,
): void {
  if (chunk.thinkingBlockStart) {
    const { index, redacted } = chunk.thinkingBlockStart;
    const key = `thinking:${index}`;
    if (!displays.has(key)) {
      displays.set(key, {
        raw: "",
        sanitizer: new IncrementalSpoofSanitizer(),
        redacted,
        kind: "thinking",
        index,
        warnedMatches: new Set<string>(),
        closed: false,
      });
    }
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "assistant_thinking_block_start",
        payload: { index, redacted, kind: "thinking" },
      },
    });
  }
  if (chunk.thinkingDelta) {
    const { delta, index } = chunk.thinkingDelta;
    const key = `thinking:${index}`;
    let state = displays.get(key);
    if (!state) {
      state = {
        raw: "",
        sanitizer: new IncrementalSpoofSanitizer(),
        redacted: false,
        kind: "thinking",
        index,
        warnedMatches: new Set<string>(),
        closed: false,
      };
      displays.set(key, state);
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "assistant_thinking_block_start",
          payload: { index, redacted: false, kind: "thinking" },
        },
      });
    }
    if (delta.length > 0 && !state.redacted) {
      state.raw += delta;
      emitSanitizedThinkingDelta(state, delta, index, session);
    }
  }
  if (chunk.thinkingBlockStop) {
    const { index } = chunk.thinkingBlockStop;
    const key = `thinking:${index}`;
    const state = displays.get(key);
    if (state && !state.closed) {
      state.closed = true;
      // gaphunt3 #43: emit any carried-back tail before the block_stop.
      flushSanitizedThinkingDelta(state, session);
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "assistant_thinking_block_stop",
          payload: { index, kind: "thinking" },
        },
      });
    }
  }
  if (chunk.reasoningSummaryDelta) {
    const { delta, summaryIndex } = chunk.reasoningSummaryDelta;
    const key = `reasoning_summary:${summaryIndex}`;
    let state = displays.get(key);
    if (!state) {
      state = {
        raw: "",
        sanitizer: new IncrementalSpoofSanitizer(),
        redacted: false,
        kind: "reasoning_summary",
        index: summaryIndex,
        warnedMatches: new Set<string>(),
        closed: false,
      };
      displays.set(key, state);
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "assistant_thinking_block_start",
          payload: {
            index: summaryIndex,
            redacted: false,
            kind: "reasoning_summary",
          },
        },
      });
    }
    if (delta.length > 0) {
      state.raw += delta;
      emitSanitizedThinkingDelta(state, delta, summaryIndex, session);
    }
  }
}

/**
 * Emit a synthetic `assistant_thinking_block_stop` for every display still
 * open, draining the sanitizer carry first (gaphunt3 #43) so a
 * reasoning_summary stream with no explicit block_stop still surfaces its
 * final held-back text. Idempotent per block.
 */
function closeOpenThinkingDisplays(
  displays: Map<string, ThinkingDisplayState>,
  session: Session,
): void {
  for (const state of displays.values()) {
    if (state.closed) continue;
    state.closed = true;
    flushSanitizedThinkingDelta(state, session);
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "assistant_thinking_block_stop",
        payload: { index: state.index, kind: state.kind },
      },
    });
  }
}

export type { ThinkingDisplayState };

/**
 * Rough tokens-per-chunk estimator. Providers don't report per-chunk
 * token counts; we approximate with char-length / 4 (GPT's typical
 * English chars-per-token ratio). Good enough for I-22's sampling
 * gate which triggers every N tokens — overshoot by a few chunks
 * is acceptable.
 */
function estimateChunkTokens(chunk: LLMStreamChunk): number {
  let chars = chunk.content?.length ?? 0;
  if (chunk.toolCalls) {
    for (const tc of chunk.toolCalls) {
      chars += (tc.arguments?.length ?? 0) + (tc.name?.length ?? 0);
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

/**
 * I-8 invariant — synthetic `tool_result` for malformed tool_use.
 *
 * When the provider streams a tool_use block that fails shape
 * validation (invalid json args, missing name, etc.) we can't
 * dispatch it, but the conversation invariant is every tool_use
 * paired to a tool_result. Emit a paired `tool_call_completed{isError}`
 * event for each dropped id so the history has a matching entry and
 * the next iteration doesn't stall.
 *
 * AgenC does the equivalent via `ensureToolResultPairing` in
 * `utils/messages.ts:5109`; AgenC's event stream is the direct
 * surface, so we emit here at the drop site.
 */
function emitMalformedToolCallSyntheticResults(
  session: Session,
  failures: ReadonlyArray<{ readonly raw: unknown; readonly cause: string }>,
  emittedCallIds: Set<string>,
): void {
  for (const failure of failures) {
    const id = extractToolUseId(failure.raw);
    if (!id) continue;
    if (emittedCallIds.has(id)) continue;
    emittedCallIds.add(id);
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "tool_call_completed",
        payload: {
          callId: id,
          result: JSON.stringify({ code: "malformed_tool_call", cause: failure.cause,
            retryable: true, executed: false,
            error: "Invalid or incomplete tool arguments. Retry a complete JSON call using the advertised schema; use spawn_agent.message_ref for large context." }),
          isError: true,
        },
      },
    });
  }
}

function extractToolUseId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const id = (raw as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Canonical config key carrying the stream-idle deadline. */
const STREAM_WATCHDOG_CONFIG_KEY = "stream_watchdog_timeout_ms";

/**
 * The slice of a config store this file reads. Duck-typed because embedders
 * (and fixtures) supply their own store shapes; `provenance` is the
 * ConfigStore surface that names the layer a key came from.
 */
type StreamWatchdogConfigStore = {
  current?: () => { stream_watchdog_timeout_ms?: number; stream_quiet_warning_ms?: number };
  provenance?: (key: string) => { scope?: string } | undefined;
};

/**
 * Did an operator choose this stream-idle deadline, or is it just the built-in
 * default?
 *
 * Only sessions that own their own deadline (the one-shot review delegate) ask.
 * They opt out of the ambient default, not out of the documented setting: an
 * operator who writes `stream_watchdog_timeout_ms` in config.toml, or sets
 * `AGENC_STREAM_IDLE_TIMEOUT_MS`, must still get that deadline inside a review
 * delegate, the way every session did before the default existed.
 *
 * A value that differs from the built-in default was necessarily chosen by
 * someone. A value that equals it is explicit only when the config store can
 * name the layer it came from and that layer is not `default` — stores without
 * provenance (fixtures, embedder-supplied stubs) read as ambient, which is the
 * conservative answer for a session that already has a deadline of its own.
 */
function isOperatorConfiguredStreamWatchdog(
  store: StreamWatchdogConfigStore | undefined,
  value: number,
): boolean {
  if (value !== DEFAULT_STREAM_WATCHDOG_TIMEOUT_MS) return true;
  try {
    const scope = store?.provenance?.(STREAM_WATCHDOG_CONFIG_KEY)?.scope;
    return scope !== undefined && scope !== "default";
  } catch {
    return false;
  }
}

export async function streamModel(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  request: StreamModelRequestContract,
  signal?: AbortSignal,
  assistantOutputSink?: AssistantOutputStreamSink,
): Promise<TurnState> {
  if (signal?.aborted) {
    throw new StreamModelError(new Error("aborted before provider call"));
  }
  state.pendingTextToolCallCorrection = undefined;
  state.textToolCallCorrectionFailure = undefined;

  // The prepared provider contract, after all model/turn filters, is the
  // authority for discovery's "advertised" state. Keep a request snapshot
  // for both mid-stream and post-stream execution of this response's calls.
  state.samplingRequestToolNames = Object.freeze(
    request.tools.map(tool => tool.function.name),
  );

  const planMode = isPlanMode(ctx);

  // Scoped AbortController: always follows the external signal. The stream
  // byte-idle watchdog (canonical config default of twenty minutes, `0` disables) may also
  // abort it.
  const scoped = new AbortController();
  const onExternalAbort = () => {
    if (!scoped.signal.aborted) {
      scoped.abort((signal as AbortSignal & { reason?: unknown }).reason);
    }
  };
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  // Byte liveness and model output are independent. Keepalives protect a quiet
  // reasoning phase; only a model delta resets the soft warning window.
  const configuredWatchdogMs = (() => {
    const services = session.services as {
      configStore?: StreamWatchdogConfigStore;
      streamIdleWatchdogDisabled?: boolean;
    };
    let value: number | undefined;
    try {
      const raw = services.configStore?.current?.()?.stream_watchdog_timeout_ms;
      value =
        typeof raw === "number" && Number.isFinite(raw) && raw > 0
          ? raw
          : undefined;
    } catch {
      return undefined;
    }
    if (value === undefined) return undefined;
    // One-shot review delegates carry their own deadline and their own
    // classification of it, so the ambient *default* must not add a second,
    // worse-typed one on top. See SessionServices.streamIdleWatchdogDisabled.
    // The opt-out stops there: a `stream_watchdog_timeout_ms` the operator
    // actually configured is documented as their idle deadline and still
    // applies inside the delegate, as it did before the opt-out existed.
    if (
      services.streamIdleWatchdogDisabled === true &&
      !isOperatorConfiguredStreamWatchdog(services.configStore, value)
    ) {
      return undefined;
    }
    return value;
  })();
  const watchdog = installStreamWatchdog({
    abortController: scoped,
    timeoutMs: resolveSessionStreamIdleTimeoutMs({
      ...(configuredWatchdogMs !== undefined
        ? { configuredMs: configuredWatchdogMs }
        : {}),
      ...(session.services.provider.suggestedStreamIdleTimeoutMs !== undefined
        ? {
            providerSuggestedMs:
              session.services.provider.suggestedStreamIdleTimeoutMs,
          }
        : {}),
    }),
    onFired: (info) => {
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "stream_error",
          payload: {
            cause: STREAM_IDLE_ABORT_REASON,
            message: `stream idle ${info.elapsedMs}ms (limit ${watchdog.timeoutMs}ms)`,
          },
        },
      });
    },
  });

  // This observer only warns and never cuts a turn.
  let quietWarningActive = false;
  let activeReasoningEffort: LLMChatOptions["reasoningEffort"];
  const quietObserver = installStreamWatchdog({
    abortController: scoped,
    timeoutMs: 0,
    warningMs: resolveStreamIdleWarningMs({
      timeoutMs: 0,
      warningMs: session.services.configStore?.current?.()?.stream_quiet_warning_ms,
    }),
    onWarning: (info) => {
      quietWarningActive = true;
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "warning",
          payload: {
            cause: STREAM_IDLE_WARNING_REASON,
            message: formatStreamQuietWarning(info.elapsedMs),
            ...(activeReasoningEffort !== undefined
              ? { details: { reasoningEffort: activeReasoningEffort } }
              : {}),
          },
        },
      });
    },
  });

  // A sample that continues a reply the output limit cut opens by repeating
  // the reply's last words, as the recovery note asks. Its start is held
  // until that repeat is resolved: the repeat never streams, and the reply
  // streams as it is committed.
  const continuedReply = state.continuedReplyText;
  const freshRepeatHold = (): ContinuationRepeatHold | undefined =>
    continuedReply !== undefined ? new ContinuationRepeatHold(continuedReply) : undefined;
  const display: AssistantDisplayState = {
    parser: new AssistantVisibleTextStreamParser(planMode),
    visibleText: "",
    sanitizer: new IncrementalSpoofSanitizer(),
    warnedMatches: new Set<string>(),
    repeatHold: freshRepeatHold(),
  };
  state.joinedReplyPart = undefined;
  const thinkingDisplays = new Map<string, ThinkingDisplayState>();
  const providerName = session.services.provider.name;
  const progressTracker = new StreamProgressTracker();
  const degenerateGuardEnabled = session.services.configStore?.current?.()?.stream_degenerate_guard !== false;
  let visibleDegeneration = degenerateGuardEnabled ? new DegenerateTextDetector() : undefined;
  const thinkingDegeneration = degenerateGuardEnabled ? new DegenerateTextDetector() : undefined;
  const summaryDegeneration = degenerateGuardEnabled ? new DegenerateTextDetector() : undefined;
  let progressError: StreamProgressError | undefined;
  let reasoningTimer: ReturnType<typeof setTimeout> | undefined;
  let lastProgressAtMs = monotonicMs();
  const stopForProgress = (reason: "stream_loop" | "stream_no_progress" | "stream_degenerate"): void => {
    if (scoped.signal.aborted) return;
    progressError = new StreamProgressError(providerName, reason);
    if (reason === "stream_degenerate") resetCanonicalAssistantOutput();
    try {
      session.emit({
        id: session.nextInternalSubId(),
        msg: { type: "stream_error", payload: { cause: reason, message: progressError.message } },
      });
    } finally {
      scoped.abort(progressError);
    }
  };
  const streamedToolCalls = new Map<string, LLMToolCall>();
  const streamedToolBlocks = new Map<string, ToolUseBlock>();
  const malformedToolCompletionIds = new Set<string>();
  const toolInputsStarted = new Map<string, string>();
  const malformedToolNames = new Set<string>();
  state.truncatedToolCallNames = undefined;
  let receivedProviderChunk = false;
  let startupLogIndexFlushed = false;
  const flushStartupLogIndex = (): void => {
    if (startupLogIndexFlushed) return;
    startupLogIndexFlushed = true;
    session.services.flushStartupLogIndex?.();
  };
  let streamedCanonicalAssistantText = "";

  const resetCanonicalAssistantOutput = (): void => {
    if (assistantOutputSink === undefined) return;
    try {
      assistantOutputSink.reset();
      streamedCanonicalAssistantText = "";
    } catch (error) {
      if (!scoped.signal.aborted) scoped.abort(error);
      throw error;
    }
  };

  const writeCanonicalAssistantDelta = (delta: string): void => {
    if (assistantOutputSink === undefined || delta.length === 0) return;
    try {
      assistantOutputSink.writeCanonicalDelta(delta);
      streamedCanonicalAssistantText += delta;
    } catch (error) {
      if (!scoped.signal.aborted) scoped.abort(error);
      throw error;
    }
  };

  // Text the repeat hold still keeps shows now (a tool call starts, or the
  // sample ended), without the repeat.
  const releaseRepeatHold = (): void => {
    const released = display.repeatHold?.flush() ?? "";
    emitAssistantDelta(released, session);
    writeCanonicalAssistantDelta(released);
  };

  const onChunk = (chunk: LLMStreamChunk): void => {
    if (scoped.signal.aborted) return;
    // Includes tool-only chunks, before the early streaming executor can run.
    flushStartupLogIndex();
    receivedProviderChunk = true;
    // Also covers embedded providers that emit chunks without an HTTP body.
    watchdog.kick("bytes");
    const hasDelta = streamChunkHasDelta(chunk);
    quietObserver.kick(hasDelta ? "delta" : "bytes");
    if (hasDelta && quietWarningActive) {
      quietWarningActive = false;
      session.emit({
        id: session.nextInternalSubId(),
        msg: { type: "warning", payload: {
          cause: "stream_idle_resumed", message: "Model output resumed.",
        } },
      });
    }
    const previousVisibleText = display.visibleText;
    const previousPlanText = display.parser.planText;
    let newVisibleText = false;

    // I-22: per-chunk token accounting + sampling gate. The sampling
    // result is estimation-only; the continuation decision stays on
    // the boundary path so the final state uses provider-reported
    // completion tokens.
    if (session.budgetTracker) {
      session.budgetTracker.addEmitted(estimateChunkTokens(chunk), "estimate");
      session.budgetTracker.sampleMidStream();
    }

    // Watch billed model text independently per channel, before rendering or
    // dispatching tools from this chunk. Tool JSON is deliberately excluded.
    // resetBuffer replaces answer text, so snapshots must not be appended.
    if (chunk.resetBuffer && degenerateGuardEnabled) visibleDegeneration = new DegenerateTextDetector();
    if (visibleDegeneration?.observe(chunk.content ?? "") ||
      thinkingDegeneration?.observe(chunk.thinkingDelta?.delta ?? "") ||
      summaryDegeneration?.observe(chunk.reasoningSummaryDelta?.delta ?? "")) {
      stopForProgress("stream_degenerate");
      return;
    }

    // Incremental assistant_message_delta emission for renderers. The
    // visible text goes through the same hidden-tag stripping + UI-spoof
    // sanitization pipeline as the final assistant message so raw tags
    // never reach the UI.
    if (chunk.resetBuffer) {
      resetCanonicalAssistantOutput();
      display.parser = new AssistantVisibleTextStreamParser(planMode);
      display.sanitizer = new IncrementalSpoofSanitizer();
      display.visibleText = "";
      display.repeatHold = freshRepeatHold();
    }
    if (chunk.content && chunk.content.length > 0) {
      let visibleDelta: string;
      if (chunk.resetBuffer) {
        // gaphunt3 #43: a reset discards the prior buffer, so the
        // incremental sanitizer must reset too — the new visible text is a
        // fresh stream, not a continuation of the old carry/partial state.
        display.parser = new AssistantVisibleTextStreamParser(planMode);
        display.sanitizer = new IncrementalSpoofSanitizer();
        visibleDelta = display.parser.pushStr(chunk.content);
        display.visibleText = visibleDelta;
      } else {
        visibleDelta = display.parser.pushStr(chunk.content);
        display.visibleText += visibleDelta;
      }
      const { sanitized, streamed } = emitSanitizedAssistantDelta(
        display,
        visibleDelta,
        session,
      );
      writeCanonicalAssistantDelta(streamed);
      // Text the repeat hold keeps back is still new output from the model.
      newVisibleText = sanitized.trim().length > 0 &&
        (!chunk.resetBuffer || display.visibleText !== previousVisibleText);
      const planDelta = display.parser.planText.slice(chunk.resetBuffer ? 0 : previousPlanText.length);
      newVisibleText ||= planDelta.trim().length > 0 && display.parser.planText !== previousPlanText;
    }

    const progress = progressTracker.observe(chunk, newVisibleText);
    if (progress.loop) {
      stopForProgress("stream_loop");
      return;
    }
    if (progress.progress) {
      lastProgressAtMs = monotonicMs();
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    }
    // Unlike the optional socket-idle timer, observed reasoning must make
    // progress even when the operator permits long silent model requests.
    // Novel reasoning re-arms this timer indefinitely; bytes alone cannot.
    // A quiet phase after novel reasoning is not evidence of a loop. Start
    // this separate guard only when reasoning actually repeats or is empty.
    if (progress.reasoning && !progress.progress && reasoningTimer === undefined) {
      reasoningTimer = setTimeout(() => stopForProgress("stream_no_progress"),
        Math.max(0, REASONING_NO_PROGRESS_MS - (monotonicMs() - lastProgressAtMs)));
      reasoningTimer.unref?.();
    }

    // Incremental thinking emission. Messages-API providers emit
    // thinkingBlockStart / thinkingDelta / thinkingBlockStop for
    // extended-thinking content; Responses-API providers (xAI Grok
    // reasoning models, etc.) arrive as reasoningSummaryDelta. The helper
    // synthesises start/stop for the latter on first/last sight per index.
    emitThinkingChunkEvents(chunk, session, thinkingDisplays);

    // Text written before a tool call shows before the call.
    if (chunk.toolInputBlockStart !== undefined || (chunk.toolCalls?.length ?? 0) > 0) {
      releaseRepeatHold();
    }
    if (chunk.toolInputBlockStart !== undefined) {
      toolInputsStarted.set(chunk.toolInputBlockStart.callId, chunk.toolInputBlockStart.contentBlock.name);
    }
    emitToolInputChunkEvents(chunk, session);

    if (chunk.toolCalls && chunk.toolCalls.length > 0) {
      const normalizedToolCalls = normalizeToolCallsForProvider(
        providerName,
        chunk.toolCalls,
      );
      const validatedToolCalls = validateToolCallsForDispatch(
        normalizedToolCalls,
        session,
      );
      // I-8: a malformed tool_use chunk still has a provider-assigned
      // `id`, and the conversation invariant is every tool_use block
      // gets a paired tool_result. Emit a synthetic
      // `tool_call_completed{isError}` event paired to the dropped
      // id so the history has a matching entry — otherwise the next
      // iteration stalls on mismatched tool_use/tool_result pairing.
      if (validatedToolCalls.failures.length > 0) {
        for (const failure of validatedToolCalls.failures) {
          const name = (failure.raw as { name?: unknown } | null)?.name;
          if (failure.cause === "invalid_json" && typeof name === "string") malformedToolNames.add(name);
        }
        emitMalformedToolCallSyntheticResults(
          session,
          validatedToolCalls.failures,
          malformedToolCompletionIds,
        );
      }
      if (validatedToolCalls.valid.length === 0) return;
      const executor = ensureStreamingToolExecutor(
        state,
        ctx,
        session,
        scoped.signal,
      );
      for (const call of validatedToolCalls.valid) {
        const block = parseToolUseBlocks([call])[0];
        if (!block) continue;
        if (
          queueStreamingToolCall(executor, block, call, session, ctx, state)
        ) {
          streamedToolCalls.set(call.id, call);
          streamedToolBlocks.set(block.id, block);
          (
            executor as {
              dispatchPending?: (opts?: {
                readonly safeOnly?: boolean;
              }) => void;
            }
          ).dispatchPending?.({ safeOnly: true });
        }
      }
      state.toolUseBlocks = [...streamedToolBlocks.values()];
      state.needsFollowUp = state.toolUseBlocks.length > 0;
    }
  };

  let response: LLMResponse;
  const callProvider = async (
    provider: Pick<LLMProvider, "chatStream">,
    attempt: "primary" | "prewarm" | "prewarm_fallback",
  ): Promise<LLMResponse> => {
    resetCanonicalAssistantOutput();
    const messages = buildProviderMessages(request);
    const options = buildProviderOptions(request, ctx, scoped.signal, session);
    if (options.disableThinkingForRecovery === true && request.reasoningOnlyRecovery === true) {
      session.emit({
        id: session.nextInternalSubId(),
        msg: { type: "warning", payload: {
          cause: "thinking_disabled_recovery",
          message: JSON.stringify({
            configuredEffort: resolveMainLoopReasoningEffort(session, ctx),
            effectiveThinking: "disabled",
            maxOutputTokens: options.maxOutputTokens,
            scope: "reasoning_only_output_recovery_sample",
          }),
        } },
      });
    }
    const recoveryFallback = state.pendingAdmissionFallback;
    const clearRecoveryFallback = (): void => {
      // Do not clear a newer recovery decision installed while this attempt
      // was pending. The captured object identifies the decision handed to
      // the admission boundary below.
      if (state.pendingAdmissionFallback === recoveryFallback) {
        state.pendingAdmissionFallback = undefined;
      }
    };
    const model =
      recoveryFallback?.toModel ?? skillInvocationRequestModel(session, ctx) ??
        session.config?.model ?? ctx.config.model;
    let successfulPrefix: ReturnType<typeof snapshotCompactionQueryPrefix> | undefined;
    // A new prompt that replaces this turn lets a call already on the wire
    // settle, so its usage is recorded instead of held as unknown
    // (replaced-model-call.ts). Every other stop still cuts the call.
    const call = holdReplacementWhileOnWire(scoped.signal, session.replacedModelCalls);
    const response = await runAdmittedModelCall({
      session,
      provider: session.services.provider,
      messages,
      options,
      stepId: admittedModelStepId(ctx, state, attempt),
      sessionId: session.conversationId,
      model,
      providerName,
      signal: call.signal,
      ...(recoveryFallback !== undefined
        ? {
            fallback: {
              fromModel: recoveryFallback.fromModel,
              ...(recoveryFallback.fromProvider !== undefined
                ? { fromProvider: recoveryFallback.fromProvider }
                : {}),
              reason: recoveryFallback.reason,
            },
            onFallbackRecorded: clearRecoveryFallback,
          }
        : attempt === "prewarm_fallback"
          ? {
              fallback: {
                fromModel: model,
                fromProvider: providerName,
                reason: "startup_prewarm_failed_before_first_chunk",
              },
            }
          : {}),
      invoke: (admittedOptions) => {
        // The active request owns this label. UI settings may belong to a
        // different session or may change while this stream is still quiet.
        activeReasoningEffort = admittedOptions.reasoningEffort;
        if (preservesQueryPrefix(providerName)) successfulPrefix = snapshotCompactionQueryPrefix({
          provider: providerName, model: admittedOptions.model ?? model ?? ctx.modelInfo.slug,
          messages, source: state.messages,
          options: { systemPrompt: admittedOptions.systemPrompt,
            systemPromptLayout: admittedOptions.systemPromptLayout,
            tools: admittedOptions.tools, promptCacheKey: admittedOptions.promptCacheKey,
            ...(admittedOptions.deepSeekAppTools === true ? { deepSeekAppTools: true } : {}) },
        });
        return call.onWire(() => withStreamTransportActivity(
          () => watchdog.kick("bytes"),
          () => provider.chatStream(messages, onChunk, admittedOptions),
        ));
      },
    }).then(async (returned) => {
      // A call that came back after its turn stopped (a replacement held it
      // on the wire until it settled, or a stop landed as it returned) spent
      // its tokens, and the ledger already counts its cost. Count its tokens
      // too, so the session's tokens and cost cover the same calls. Do it
      // before the hold ends: the replacing turn starts once it has, and the
      // count belongs to this turn. The answer is still not used (below).
      if (scoped.signal.aborted && returned.usage) {
        await addToSessionTokenUsage(session, returned.usage);
        emitTokenCount(session, returned.model, returned.usage, providerName);
      }
      return returned;
    }).finally(() => call.release());
    if (successfulPrefix && response.finishReason !== "error") rememberCompactionQueryPrefix(session, successfulPrefix);
    // Some providers return an empty/nonstreamed result without any chunks.
    flushStartupLogIndex();
    // Legacy admission-disabled providers can resolve after an abort. Never
    // accept that response as success. Admitted calls settle usage first.
    if (scoped.signal.aborted) throw scoped.signal.reason;
    // Admission can be explicitly disabled for legacy callers. In that case
    // there is no durable evidence callback, but a completed wire call still
    // consumes the one-shot recovery decision.
    if (recoveryFallback !== undefined) {
      clearRecoveryFallback();
    }
    if (providerName === "deepseek" && response.error) {
      // Admission settled this attempt. Count it before retry classification,
      // without committing unfinished output as a reply or replaying it.
      if (response.usage) {
        await addToSessionTokenUsage(session, response.usage);
        emitTokenCount(session, response.model, response.usage, providerName);
      }
      throw response.error;
    }
    return response;
  };
  const startupPrewarmHandle =
    await session.services.startupPrewarm?.consumeProviderHandle({
      signal: scoped.signal,
    });
  let shouldDisposeStartupPrewarmHandle = startupPrewarmHandle !== undefined;
  const streamFailure = (error: unknown): StreamModelError => {
    if (progressError !== undefined) return new StreamModelError(progressError);
    if (scoped.signal.reason instanceof StreamProgressError) {
      return new StreamModelError(scoped.signal.reason);
    }
    if (scoped.signal.aborted && watchdog.firedAt !== null) {
      return new StreamModelError(new StreamByteIdleError(watchdog.timeoutMs));
    }
    return new StreamModelError(error);
  };
  try {
    response =
      startupPrewarmHandle !== undefined
        ? await callProvider(startupPrewarmHandle, "prewarm")
        : await callProvider(session.services.provider, "primary");
  } catch (error) {
    // A failed attempt leaves its thinking blocks open. Close them before the
    // error propagates so a retried attempt (reconnect ladder or the prewarm
    // fallback below) streams into fresh blocks instead of appending to, or
    // duplicating, reasoning the UI already rendered.
    flushStartupLogIndex();
    closeOpenThinkingDisplays(thinkingDisplays, session);
    thinkingDisplays.clear();
    if (
      startupPrewarmHandle !== undefined &&
      !receivedProviderChunk &&
      !scoped.signal.aborted
    ) {
      try {
        await disposeProviderStartupPrewarmHandle(startupPrewarmHandle);
        shouldDisposeStartupPrewarmHandle = false;
      } catch {
        /* disposal is best-effort before direct provider fallback */
      }
      try {
        response = await callProvider(
          session.services.provider,
          "prewarm_fallback",
        );
      } catch (fallbackError) {
        closeOpenThinkingDisplays(thinkingDisplays, session);
        throw streamFailure(fallbackError);
      }
    } else {
      throw streamFailure(error);
    }
  } finally {
    clearTimeout(reasoningTimer);
    if (
      startupPrewarmHandle !== undefined &&
      shouldDisposeStartupPrewarmHandle
    ) {
      try {
        await disposeProviderStartupPrewarmHandle(startupPrewarmHandle);
      } catch {
        /* provider prewarm handle disposal is best-effort */
      }
    }
    watchdog.stop();
    quietObserver.stop();
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }

  // gaphunt3 #43: drain any carry the incremental sanitizer held back for a
  // possible cross-chunk spoof match (e.g. the buffer ended mid-`[Allow`). At
  // EOF that suffix can no longer complete into a match, so emit it now —
  // matching the old full-buffer pass which surfaced trailing text on the
  // final chunk.
  {
    const flushed = display.sanitizer.flush();
    if (flushed.newMatches.length > 0) {
      emitSpoofWarnings(display, flushed.newMatches, session);
    }
    const streamed = display.repeatHold?.push(flushed.text) ?? flushed.text;
    emitAssistantDelta(streamed, session);
    writeCanonicalAssistantDelta(streamed);
    releaseRepeatHold();
  }

  let assistant = assistantMessageFromResponse(
    response,
    planMode,
    providerName,
  );
  const maxOutputTruncated = response.finishReason === "length";
  state.continuedReplyPart = undefined;
  // This sample's text as it joins the reply it continues, without the words
  // it repeated from the reply's end: what the hold let through, so the
  // committed reply is what streamed. The same rule over the whole text only
  // where the streamed text differs from it.
  const visibleText = assistant.text ?? "";
  const joinedPart = continuedReply === undefined
    ? undefined
    : display.repeatHold !== undefined && display.repeatHold.consumed === visibleText
      ? display.repeatHold.released
      : joinedContinuation(continuedReply, visibleText);
  state.joinedReplyPart = joinedPart;
  if (!maxOutputTruncated && state.continuedReplyText !== undefined) {
    const own = assistant.text ?? "";
    if (own.trim().length > 0 || assistant.toolCalls.length > 0 || streamedToolCalls.size > 0) {
      // This sample completes a reply that reached the output limit. The
      // reply is every part in order, joined where each repeat ends, as it
      // streamed, and checked again as a whole (a spoofed prompt can span
      // the cut). The history keeps each part as sampled, and model-facing
      // copies use this sample's own text.
      assistant = {
        ...assistant,
        text: sanitizeModelOutput(state.continuedReplyText + (joinedPart ?? own), { strict: true }).text,
      };
      state.continuedReplyPart = own;
    } else {
      // Nothing came after the cut: the reply ends as far as it got, as a
      // message of its own, and the empty answer is retried as before.
      state.endedReplyText = state.continuedReplyText;
    }
    state.continuedReplyText = undefined;
  }
  // A cut continuation is a reply part as it streamed, without its repeat.
  const canonicalAssistantText = maxOutputTruncated && joinedPart !== undefined
    ? joinedPart
    : assistant.text ?? "";
  if (
    assistantOutputSink !== undefined &&
    streamedCanonicalAssistantText !== canonicalAssistantText
  ) {
    resetCanonicalAssistantOutput();
    writeCanonicalAssistantDelta(canonicalAssistantText);
  }
  const mergedToolCalls = maxOutputTruncated
    ? new Map<string, LLMToolCall>()
    : new Map(streamedToolCalls);
  for (const call of assistant.toolCalls) {
    mergedToolCalls.set(call.id, call);
  }
  if (mergedToolCalls.size > 0) {
    const validatedMergedToolCalls = validateToolCallsForDispatch(
      [...mergedToolCalls.values()],
      session,
    );
    // I-8: same synthetic-tool_result invariant for the final merged
    // pass (covers providers that only surface tool_use blocks in the
    // final response envelope rather than per-chunk).
    if (validatedMergedToolCalls.failures.length > 0) {
      for (const failure of validatedMergedToolCalls.failures) {
        const name = (failure.raw as { name?: unknown } | null)?.name;
        if (failure.cause === "invalid_json" && typeof name === "string") malformedToolNames.add(name);
      }
      emitMalformedToolCallSyntheticResults(
        session,
        validatedMergedToolCalls.failures,
        malformedToolCompletionIds,
      );
    }
    assistant = {
      ...assistant,
      toolCalls: validatedMergedToolCalls.valid,
    };
  }
  state.assistantMessages = [assistant];
  if (maxOutputTruncated) {
    // A provider can terminate inside a JSON string. Close the visible call
    // with a retryable error; never execute or silently forget that handoff.
    for (const call of [...(response.incompleteToolCalls ?? []), ...(response.toolCalls ?? [])]) {
      if (call.id && call.name) toolInputsStarted.set(call.id, call.name);
    }
    const unfinished = [...toolInputsStarted].filter(([id]) => !streamedToolCalls.has(id));
    state.truncatedToolCallNames = unfinished.map(([, name]) => name);
    // Text cut before any tool input is a part of a reply that recovery can
    // continue. Text before a tool call is not continued: renderers already
    // closed it at the call.
    const toolInput = toolInputsStarted.size > 0 || streamedToolCalls.size > 0 ||
      malformedToolCompletionIds.size > 0;
    state.cutReplyText = toolInput ? undefined : (joinedPart ?? assistant.text);
    for (const [id, name] of unfinished) {
      session.emit({ id: session.nextInternalSubId(), msg: {
        type: "tool_call_completed", payload: { callId: id, toolName: name,
          isError: true, result: JSON.stringify({ code: "tool_arguments_truncated", retryable: true,
            executed: false, error: "Output limit interrupted tool arguments. Retry a complete tool call; for spawn_agent use message_ref instead of copying context." }) },
      } });
    }
    state.toolUseBlocks = [];
    state.needsFollowUp = false;
  } else {
    state.cutReplyText = undefined;
    const mergedToolBlocks = new Map(streamedToolBlocks);
    for (const block of parseToolUseBlocks([...assistant.toolCalls])) {
      mergedToolBlocks.set(block.id, block);
    }
    state.toolUseBlocks = [...mergedToolBlocks.values()];
    state.needsFollowUp = state.toolUseBlocks.length > 0;
  }

  // Close any thinking displays the provider opened but never explicitly
  // closed (Responses-API reasoning_summary streams emit deltas without an
  // explicit block_stop event). Messages-API providers emit
  // content_block_stop so their blocks are already marked `closed: true`
  // by the chunk handler.
  closeOpenThinkingDisplays(thinkingDisplays, session);

  // Full final assistant_message event for renderers that batch on
  // completion rather than consuming per-chunk deltas.
  if (!maxOutputTruncated && assistant.text && assistant.text.length > 0) {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "agent_message",
        payload: { message: assistant.text },
      },
    });
  }

  // Final thinking persistence — emit one `agent_thinking` event per thinking
  // block on the response. The TUI bridge dedupes against `lastThinkingText`
  // so a streamed-then-flushed turn does not double-render. Skip on
  // truncated responses to match the existing `agent_message` guard.
  if (
    !maxOutputTruncated &&
    response.thinking &&
    response.thinking.length > 0
  ) {
    for (const block of response.thinking) {
      if (block.text.length === 0 && !block.redacted) continue;
      const sanitized = block.redacted
        ? { text: block.text, matches: [] as string[] }
        : sanitizeModelOutput(block.text, { strict: true });
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "agent_thinking",
          payload: {
            text: sanitized.text,
            ...(block.redacted ? { redacted: true } : {}),
            ...(block.kind !== undefined ? { kind: block.kind } : {}),
          },
        },
      });
    }
  }

  // D1 fix: stash the provider-reported usage on TurnState so
  // `tryRunSamplingRequest` can thread it through SamplingRequestResult
  // instead of returning a hardcoded {0,0,0}. Downstream auto-compact
  // and the outer runTurn usage accumulator depend on real numbers.
  // This sample completed. A new cap can re-arm recovery in Phase 3;
  // ordinary tool/final continuations return to normal thinking.
  state.reasoningOnlyRecoveryPending = undefined;
  if (response.usage) {
    const cached = response.usage.cachedInputTokens;
    const cacheCreation = response.usage.cacheCreationInputTokens;
    const cacheCreation1h = response.usage.cacheCreation1hInputTokens;
    const reasoning = response.usage.reasoningOutputTokens;
    const webSearch = response.usage.webSearchRequests;
    const availability = response.usage.availability;
    const provenance = response.usage.provenance;
    state.lastResponseUsage = {
      promptTokens: response.usage.promptTokens,
      completionTokens: response.usage.completionTokens,
      totalTokens: response.usage.totalTokens,
      ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
      ...(cacheCreation1h !== undefined ? { cacheCreation1hInputTokens: cacheCreation1h } : {}),
      ...(cacheCreation !== undefined
        ? { cacheCreationInputTokens: cacheCreation }
        : {}),
      ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
      ...(webSearch !== undefined ? { webSearchRequests: webSearch } : {}),
      ...(availability !== undefined ? { availability } : {}),
      ...(provenance !== undefined ? { provenance } : {}),
    };
    // Cross-turn token accumulator.
    await addToSessionTokenUsage(session, response.usage);
  }

  state.messages.push({
    role: "assistant",
    content: response.content,
    ...(response.providerContextHistory !== undefined ? { providerContextHistory: response.providerContextHistory } : {}),
    ...(response.providerReasoningContent !== undefined
      ? { providerReasoningContent: response.providerReasoningContent }
      : {}),
    ...(response.providerReasoningProvenance !== undefined
      ? { providerReasoningProvenance: response.providerReasoningProvenance }
      : {}),
    toolCalls:
      !maxOutputTruncated && assistant.toolCalls.length > 0
        ? [...assistant.toolCalls]
        : undefined,
  });

  // I-22: boundary check uses provider-reported completion tokens.
  // AgenC decides continuation from the finalized turn output,
  // not from an overshoot heuristic; the mid-stream sampler above is
  // only there to keep the local invariant's estimation path alive.
  if (session.budgetTracker) {
    const turnTokens = session.budgetTracker.resolveBoundaryTokens(
      response.usage?.completionTokens ?? 0,
    );
    const decision = session.budgetTracker.checkBoundary(turnTokens);
    if (decision.action === "continue") {
      // Local adaptation: `TurnState.pendingBudgetDecision` is still the
      // compatibility `kind/reason` union, so carry the upstream continuation
      // prompt in `reason` for post-sample-recovery to inject.
      state.pendingBudgetDecision = {
        kind: "stop",
        reason: decision.nudgeMessage,
      };
    } else {
      state.pendingBudgetDecision = undefined;
    }
  }

  // T6 gap #119: emit a `token_count` event with the provider-reported
  // LLMUsage so durable rollouts capture per-stream token accounting.
  // This stays AFTER the budget boundary check so any subscribed
  // CostSidecar updates do not feed the current iteration's
  // completion tokens back into the tracker before boundary truth is
  // resolved.
  if (response.usage) emitTokenCount(session, response.model, response.usage, providerName);

  if (response.error) {
    throw new StreamModelError(response.error, response);
  }
  if (!maxOutputTruncated && assistant.toolCalls.length === 0 && streamedToolCalls.size === 0) {
    const name = [...malformedToolNames].find(name => name.length <= 256 &&
      /^[A-Za-z0-9_.:-]+$/.test(name) && request.tools.some(tool => tool.function.name === name));
    if (name !== undefined) state.pendingTextToolCallCorrection = { toolName: name, reason: "invalid_arguments" };
  }
  if (response.toolCallRecovery !== undefined) {
    const marker = response.toolCallRecovery;
    const advertised = state.samplingRequestToolNames ?? [];
    const safeName = typeof marker.toolName === "string" &&
      marker.toolName.length <= 256 && /^[A-Za-z0-9_.:-]+$/.test(marker.toolName);
    const safeMessage = typeof marker.message === "string" &&
      marker.message.length > 0 && marker.message.length <= 1_024 &&
      !/[\u0000-\u001f\u007f]/.test(marker.message);
    const validTarget = marker.reason === "invalid_arguments"
      ? advertised.includes(marker.toolName)
      : marker.reason === "not_advertised" &&
        advertised.includes("system.searchTools") &&
        !advertised.includes(marker.toolName) &&
        /^mcp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/.test(marker.toolName);
    const nativeCorrection = marker.source === "native" && marker.reason === "invalid_arguments" &&
      response.finishReason === "tool_calls";
    const textCorrection = marker.source === undefined && providerName === "ollama" &&
      response.finishReason === "stop";
    // Native calls have a separate argument channel and may include prose.
    // Text-parsed corrections still require the whole response to be rejected.
    if ((!nativeCorrection && !textCorrection) || !safeName || !safeMessage || !validTarget ||
        (textCorrection && response.content !== "") || response.toolCalls.length !== 0 ||
        streamedToolCalls.size !== 0 || state.toolUseBlocks.length !== 0) {
      throw new StreamModelError(new Error("Invalid tool-call correction response; no correction was admitted."), response);
    }
    state.pendingTextToolCallCorrection = { toolName: marker.toolName, reason: marker.reason };
  }
  // A completed thinking-off recovery that yields a validated tool call or
  // final answer is productive. Do not forgive visible/truncated retries,
  // empty replies, rejected calls, caps, or transport failures.
  const productiveRecoveryOutput = state.pendingTextToolCallCorrection === undefined &&
    (response.finishReason === "stop" || response.finishReason === "tool_calls") &&
    (assistant.toolCalls.length > 0 ||
      (response.finishReason === "stop" && Boolean(assistant.text?.trim())));
  completeReasoningCapSample(state, request.reasoningCapSample, productiveRecoveryOutput, maxOutputTruncated);
  if (request.reasoningOnlyRecovery === true && supportsThinkingOffRecovery(
      providerName,
      skillInvocationRequestModel(session, ctx) ?? session.config?.model ?? ctx.modelInfo.slug,
    ) && productiveRecoveryOutput) {
    state.reasoningOnlyRecoveryCount = 0;
  }
  return state;
}

/**
 * Adds one model call's provider-reported usage to the session's cross-turn
 * token counter, `totalTokenUsage` (the tokens `session.snapshot` reports).
 * Runs under the session state lock so the mid-turn compact gate in
 * run-turn.ts sees a consistent read even when a concurrent recovery path
 * also touches state. Providers that don't surface cache/reasoning fields
 * contribute 0 to those slots, so missing breakdowns don't leak as phantom
 * tokens.
 */
async function addToSessionTokenUsage(session: Session, last: LLMUsage): Promise<void> {
  const cachedForTotal = last.cachedInputTokens ?? 0;
  const reasoningForTotal = last.reasoningOutputTokens ?? 0;
  await session.state.with((s) => {
    const current = s.totalTokenUsage;
    const prev =
      typeof current === "number"
        ? {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: current,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
          }
        : (current ?? {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
          });
    s.totalTokenUsage = {
      promptTokens: prev.promptTokens + last.promptTokens,
      completionTokens: prev.completionTokens + last.completionTokens,
      totalTokens: prev.totalTokens + last.totalTokens,
      cachedInputTokens: prev.cachedInputTokens + cachedForTotal,
      reasoningOutputTokens: prev.reasoningOutputTokens + reasoningForTotal,
    };
  });
}

/**
 * T6 gap #119: one model call's `token_count` event with its
 * provider-reported usage, so durable rollouts capture per-call token
 * accounting.
 */
function emitTokenCount(session: Session, model: string, usage: LLMUsage, providerName: string): void {
  const cached = usage.cachedInputTokens;
  const cacheCreation = usage.cacheCreationInputTokens;
  const cacheCreation1h = usage.cacheCreation1hInputTokens;
  const reasoning = usage.reasoningOutputTokens;
  const webSearch = usage.webSearchRequests;
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "token_count",
      payload: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        model,
        provider: providerName,
        ...(usage.billingMode === "plan" ? { billingMode: "plan" as const } : {}),
        ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
        ...(cacheCreation1h !== undefined ? { cacheCreation1hInputTokens: cacheCreation1h } : {}),
        ...(cacheCreation !== undefined
          ? { cacheCreationInputTokens: cacheCreation }
          : {}),
        ...(reasoning !== undefined
          ? { reasoningOutputTokens: reasoning }
          : {}),
        ...(usage.reasoningIncludedInCompletion === true
          ? { reasoningIncludedInCompletion: true as const }
          : {}),
        ...(webSearch !== undefined ? { webSearchRequests: webSearch } : {}),
        // Served speed, not requested speed: fast mode bills at its own
        // rates only when the provider says the turn ran fast.
        ...(usage.speed === "fast" ? { speed: "fast" as const } : {}),
        ...(usage.providerCostUsd !== undefined
          ? { providerCostUsd: usage.providerCostUsd }
          : {}),
      },
    },
  });
}
