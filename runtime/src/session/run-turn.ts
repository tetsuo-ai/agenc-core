import { withLiveShellProgress } from "./live-shell-progress.js";
import { beginWorkspaceChanges, type WorkspaceChangeCheckpoint } from "./workspace-changes.js";
import { beginToolBarrier, clientToolHolds } from "./tool-barrier.js";
import { TurnUsageCollector } from "./turn-usage.js";
import { leanEditMode, resolveLightRequest } from "./light-request/settings.js";
import { announceLightRequest } from "./light-request/notice.js";
import { editThenRunCommand, editThenRunEnabled } from "../tools/edit-then-run.js";
import { applyWebSearchInstruction, resolveWebSearchMode } from "../tools/web-search-mode.js";
import { validateAgentInvocationMessageSequence } from "../contracts/agent-invocation-envelope.js";
import { assistantMessageFromResponse, parseToolUseBlocks, admittedModelStepId } from "../phases/stream-model.js";
import { cumulativeUsage } from "./cumulative-usage.js";
import { backgroundSessionEndReminder } from "./background-session-reminder.js";
import { runMinimalTurn } from "./minimal-turn.js";
import { oneShotFastModeActive, bypassFastModeEnabled, withOneShotFastMode } from "../one-shot-fast-mode.js";
import { CompactionTransactionError, CompactionReconstructionRequiredError } from "../services/compact/transaction-types.js";
import { recordPreparedContextPressure } from "./prepared-context-pressure.js";
import { getAutoCompactPolicyForEnvironment } from "../services/compact/thresholds.js";
import { getSelectedProviderEnvironment } from "../utils/model/providers.js";
import { resolveMainLoopReasoningEffort } from "./session-reasoning-effort.js";
import { admitReasoningCapSample, clearReasoningCapPolicyForTransition } from "./reasoning-cap-policy.js";
/**
 * run-turn — orchestration for one user turn.
 *
 * The outer orchestration (pre-sampling compact, the sampling-request
 * loop, mid-turn compaction, drain on abort) lives in this module; the
 * per-iteration body delegates to AgenC's 6-phase machine
 * (`runtime/src/phases/`).
 *
 * Main entry points:
 *
 *   runTurn()
 *   runPreSamplingCompact()
 *   maybeRunPreviousModelInlineCompact()
 *   runAutoCompact()
 *   buildPrompt()
 *   runSamplingRequest()
 *   tryRunSamplingRequest()
 *   drainInFlight()
 *   builtTools()
 *   getLastAssistantMessageFromTurn()
 *
 * Forward-dep subsystems that these methods call into route
 * through `SessionServices` placeholder interfaces (session.ts:327).
 * Placeholders return sensible defaults today; T6/T7/T8/T9/T10/T11/T13
 * land the real subsystems and the call sites upgrade without
 * touching this file.
 *
 * Invariants honored here:
 *   I-7  (terminal abort) — merged AbortController observed at top of
 *        loop + propagated to phase calls.
 *   I-13 (pending provider/model switch) — checked between turns;
 *        triggers maybeRunPreviousModelInlineCompact before next turn.
 *   I-22 (token budget) — pending decision stashed on TurnState is
 *        acted on at commit; mid-turn overshoot aborts cleanly.
 *   I-30 (config snapshot per-turn-immutable) — TurnContext is built
 *        once and passed by reference throughout.
 *   I-42 (recovery re-entry cap) — transition field consulted between
 *        iterations; cap lives on TurnState (T8 wires the logic).
 *
 * @module
 */

import { isWorkflowApprovalSession, workflowApprovalFailureFromMetadata } from "../permissions/approval-failure.js";
import { isLightPrintRun } from "../prompts/light-print.js";
import { getClientRenderingSection } from "../prompts/client-rendering.js";
import { lightUsesDeepSeekWorkRules } from "../tools/light-profile.js";
import type {
  LLMContentPart,
  LLMMessage,
  LLMToolCall,
  LLMUsage,
  LLMResponse,
} from "../llm/types.js";
import { transportFailureOf } from "../llm/transport-failure.js";
import {
  classifyUntrustedToolResult,
  frameUntrustedToolResultContent,
} from "../tools/untrusted-tool-result-framing.js";
import {
  hasExactLedgerMention,
  LEDGER_ROOT_TURN_ROUTING_GUIDANCE,
} from "../elicitation/request-ledger-transfer.js";
import {
  hasLedgerWalletCliMention,
  LEDGER_WALLET_CLI_ROUTING_GUIDANCE,
} from "../elicitation/ledger-wallet-cli.js";
import { startCodeModeTurnWorker } from "../tools/code-mode/turn-host.js";
import {
  hasCodeModeNestedStop,
  takeCodeModeNestedStop,
} from "../tools/code-mode/nested-stop.js";
import {
  APPROVAL_DENIED_ABORT_REASON,
  createTurnFailedEvent,
} from "../contracts/turn-terminal.js";
import {
  assertTokenAccountingRequestWithinByteLimit,
  createTokenAccountingConfigurationRevision,
  createTokenAccountingRequest,
  tokenAccountingService,
  TokenAccountingError,
  MAX_TOKEN_ACCOUNTING_REQUEST_BYTES,
} from "../llm/token-accounting.js";
import { readProviderFactoryOptions } from "../llm/provider.js";
import { promptInputTokenByteBound } from "./prompt-input-byte-bound.js";
import {
  runAdmittedModelCall,
  accountingOptionsForProvider,
  fitOutputReservationToContext,
  MIN_ADMISSIBLE_OUTPUT_TOKENS,
  projectProviderAccountingRequest,
  providerLocalModelSlug,
  providerNativeToolsForAccounting,
} from "../budget/admitted-model-call.js";
import { buildProviderOptions } from "../phases/stream-model.js";
import { discardExecutorForMaxOutputTokens } from "../recovery/max-output-tokens.js";
import { clearTextToolCallCorrectionPrompt, currentTextToolCallCorrectionPrompt, injectTextToolCallCorrection } from "../recovery/rejected-text-tool-call.js";
import { commit } from "../phases/commit.js";
import {
  continuationNudge,
  injectNudgeMessage,
} from "../phases/continuation-nudge.js";
import {
  CONTEXT_IMAGE_BUDGET_ENV,
  boundContextImagesForProvider,
  contextImageShownBefore,
  rememberPreparedContextImages,
  rememberSentContextImages,
  resolveContextImageBudgetBytes,
} from "./query-image-budget.js";
import { preservesQueryPrefix } from "./query-prefix-providers.js";
import {
  imageRoute,
  pruneRejectedImages,
  rejectedImagesFor,
  rememberRequestImageRoute,
  withholdImagesForModel,
  withholdUndecodableToolImages,
  type ModelImagePolicy,
} from "./query-image-safety.js";
import { resolveImageInputSupport } from "../llm/capabilities.js";
import { readProviderConfig } from "../config/resolve-provider.js";
import type { AgenCConfig } from "../config/schema.js";
import {
  completionGate,
  COMPLETION_GATE_MAX_SAMPLES,
  planCompletionGateForTurn,
} from "../phases/completion-gate.js";
import { goalGate, goalGateApplies } from "../phases/goal-gate.js";
import { buildGoalKickoffMessage } from "../goal/goal.js";
import { getSessionGoal } from "../goal/session-goal.js";
import type { PhaseEvent } from "../phases/events.js";
import { executeTools, hasConfiguredToolHooks } from "../phases/execute-tools.js";
import { runMagicDocsPostSamplingHook } from "../services/MagicDocs/magicDocs.js";
import { runSessionMemoryPostSamplingHook } from "../memory/session/sessionMemory.js";
import { createAdmittedMemorySelector } from "../memory/admitted-selector.js";
import {
  applyPendingBudgetContinuation,
  postSampleRecovery,
} from "../phases/post-sample-recovery.js";
import { getAttachments } from "../prompts/attachments/orchestrator.js";
import { getAttachmentTrackingState } from "./attachment-state.js";
import { interruptedTurnNote } from "../prompts/interrupted-turn-note.js";
import {
  functionCallItemIdsDeltaItem,
  promptCacheProvider,
  retainedAttachmentsDeltaItem,
} from "./prompt-cache-deltas.js";
import {
  frameWorkspaceAgentRoleGuidance,
  LIGHT_LOADED_INSTRUCTIONS_NOTE,
  resolveLiveInstructionEnvelope,
  type LiveInstructionPolicy,
} from "../prompts/live-instructions.js";
import { attachmentsToMessages } from "../prompts/attachments/messages.js";
import {
  appendVolatileInstructions,
  sessionTailCacheEnabled,
} from "./session-tail-cache.js";
import { projectRetainedAttachments } from "./attachment-retention.js";
import { extractMentionAllowedRoots } from "../prompts/file-mentions.js";
import { seedFileMentionAttachmentSessionReads } from "./file-mention-session-reads.js";
import {
  streamModel,
  StreamModelError,
  type StreamModelRequestContract,
} from "../phases/stream-model.js";
import {
  isPartialProviderResponseError,
  isTransientProviderError,
  isWithheldMaxOutputTokens,
} from "../recovery/api-errors.js";
import { waitForProviderRetry } from "../recovery/provider-wait.js";
import { abortableSleep, rateLimitRetryNotice, reconnectWithBackoff } from "../recovery/reconnection.js";
import {
  STREAM_RETRY_WINDOW_MS,
  STREAM_STALL_RETRY_BUDGET_MS,
  StreamProgressError,
} from "../llm/stream-progress.js";
import {
  DEFAULT_PROVIDER_OUTAGE_RETRY_MS,
  DEFAULT_PROVIDER_OUTAGE_WAIT_MS,
} from "../config/schema.js";
import {
  MAX_RECOVERY_REENTRIES,
  reserveRecoveryReentry,
  resetRecoveryReentriesAfterProgress,
} from "../recovery/fallback-ladder.js";
import * as planModeHelpers from "./plan-mode.js";
import type { Session } from "./session.js";
import {
  captureDurableResponseItem,
  llmMessageToDurableResponseItem,
} from "./message-history-conversion.js";
import { checkpointPrefixTrackerFor } from "./checkpoint-prefix-tracker.js";
import {
  toTurnContextItem,
  modelContextWindow,
  type TurnContext,
  type TurnContextItem,
} from "./turn-context.js";
import type {
  SessionTask,
  SessionTaskAbortContext,
  SessionTaskRunContext,
  RunningTask,
  TurnAbortReason,
} from "./tasks.js";
import { emitError, emitWarning, type EventMsg } from "./event-log.js";
import {
  DEADLINE_REACHED_CAUSE,
  DEADLINE_REACHED_MESSAGE,
  RunDeadlineReachedError,
  armRunDeadline,
  claimDeadlineReserveAnnouncement,
  deadlineRemainingMs,
  deadlineReserveReminder,
  deadlineTurnReminder,
  formatRemainingDuration,
  isDeadlineAbort,
  projectToolResultTimeRemaining,
  runDeadlineOf,
} from "./run-deadline.js";
import { SLEEP_TOOL_NAME } from "../tools/SleepTool/prompt.js";
import {
  advanceModelSampleOrdinal,
  buildInitialTurnState,
  resetIterationFields,
  restoreFromCheckpoint,
  toCheckpointSlice,
  type Continue,
  type Terminal,
  type TurnState,
} from "./turn-state.js";
import {
  currentBuildId,
  resolveDurableTurnsConfig,
  sideEffectHaltMessage,
} from "./durable-turns.js";
import { resumedToolCallResultContent } from "./recovery-tool-result.js";
import { DURABLE_CHECKPOINT_WRITE_VERSION } from "./durable-checkpoint-reader.js";
import {
  createToolResultIntegrity,
  verifyToolResultIntegrity,
} from "./tool-result-integrity.js";
import {
  evaluateBehavioralBackstop,
  recordBehavioralStep,
  resolveBehavioralConfig,
  type BehavioralConfig,
} from "./behavioral-backstop.js";
import type { AssistantOutputStreamSink } from "../contracts/assistant-output-stream.js";
import {
  buildPersonalitySpecUpdateMessage,
  buildRealtimeInstructionUpdateMessage,
  buildSeedMessages,
  excludeFromDurableHistory,
  mergePendingInputIntoUserContent,
  messageText,
  readRealtimeUpdateBaseline,
  resolveModelInstructionsForTurn,
  resolveTurnPersonality,
  userContentDisplayText,
  userContentHasInput,
} from "./run-turn-messages.js";
import {
  drainQueuedCommandsAfterTools,
  isMainThreadQueueSource,
  isSubagentSessionSource,
  pendingInputOwnershipForTurn,
  sessionQuerySourceForTurn,
} from "./run-turn-queued-commands.js";
import {
  cancelQueuedInterruptedTools,
  cleanupInterruptedStreamAttempt,
  interruptedStreamRetryBlockReason,
  isRetryableStreamError,
  streamRetryErrorStatus,
  streamRetryNoticeMessage,
  isStreamProgressStop,
  suppressInterruptedStreamToolHistory,
  type InterruptedStreamHistoryState,
} from "./run-turn-stream-retry.js";
import {
  boundInMemoryToolResultContent,
  getAgenCPreparedTerminal,
  prepareAgenCTurnContext,
} from "./run-turn-query-messages.js";
import {
  catalogIncludesTool,
  extractLastUserText,
  placeRetainedAttachments,
} from "./run-turn-attachments.js";
import {
  buildSamplingRequestContract,
  builtTools,
  discoverComposerModeTools,
  discoverDirectMcpToolMentions,
  snapshotSamplingRequestContract,
} from "./run-turn-sampling-request.js";
import {
  emitStructuralCompactionDecline,
  getAutoCompactTokenLimit,
  getPreSamplingAutoCompactTokenLimit,
  runAutoCompact,
  runPreSamplingCompact,
  type StructuralCompactionDecline,
} from "./run-turn-compaction.js";
import { fitToolResultsToBudget, type ContextFitResult } from "./request-context-fit.js";
import { skillInvocationRequestModel } from "./skill-invocation.js";
import { permissionInstructionsStateAutonomy } from "./permission-instructions.js";
import { LIGHT_MEMORY_RULES_MARKER, MEMORY_RULES_MARKER } from "../memory/memdir.js";
import { resolveMemoryOnRequest } from "../prompts/system-prompt.js";
import { usesLocalToolProfile } from "../llm/wire/capability-gating.js";
import { logForDebugging } from "../utils/debug.js";

// Declarations that moved to the run-turn-* sibling modules. Re-exported so
// every importer of run-turn.js keeps its surface.
export {
  streamRetryNoticeMessage,
  isRetryableStreamError,
} from "./run-turn-stream-retry.js";
export {
  insertContextMessagesAfterLeadingSystem,
  insertContextMessagesBeforeCurrentUser,
} from "./run-turn-attachments.js";
export { buildPrompt, builtTools } from "./run-turn-sampling-request.js";
export type { BuiltPrompt } from "./run-turn-sampling-request.js";
export {
  projectTurnCompactionReplacementHistoryForTests,
  setAutoCompactImplForTests,
  maybeRunPreviousModelInlineCompact,
} from "./run-turn-compaction.js";
export type {
  CompactionReason,
  CompactionPhase,
  InitialContextInjection,
  AutoCompactResult,
  AutoCompactImpl,
} from "./run-turn-compaction.js";

import { taskBudgetOf, continueInteractiveTaskBudget, interactiveTaskBudget } from "./task-budget.js";
import { contextFullAdvice, turnAdviceReader, type TurnAdviceReader } from "./turn-advice.js";
import { StepLimitTrail, stepLimitReminder, stepLimitWrapup, STEP_LIMIT_WRAPUP_INSTRUCTION } from "./step-limit-wrapup.js";

export interface RunTurnOptions {
  readonly includeToolProgress?: boolean;
  readonly turnChanges?: { readonly includeDiff?: boolean };
  /**
   * The message id of a client hold (`message.send` `holdToolsUntilReleased`):
   * the turn's first tool call waits until `session.releaseTools` names it
   * (session/tool-barrier.ts). The model request does not wait.
   */
  readonly toolHoldId?: string;
  /**
   * Read at each provider failure, with that failure. True while a live child
   * routing supervisor could still restart this task on another provider for
   * it: the failure then ends the turn without the retry ladder, stall retry
   * or outage wait. Otherwise the ordinary retries apply.
   */
  readonly childRoutingOwnsRetries?: (error: unknown) => boolean;
  /** Explicit output contract; never inferred from user prose. */
  readonly exactOutput?: boolean;
  /** Only unattended child tasks opt in; interactive turns retain their lifecycle. */
  readonly stepLimitWrapup?: { readonly maxModelCalls?: number };
  readonly systemPrompt?: string;
  /** Classifies a supplemental prompt without allowing it to replace core instructions. */
  readonly systemPromptTrust?: "trusted_internal" | "workspace_role";
  /** Compatibility-only escape hatch for a caller that already assembled the full base. */
  readonly systemPromptReplacesBase?: boolean;
  readonly history?: readonly LLMMessage[];
  /** Whether caller-supplied history already exists in this rollout store. */
  readonly initialHistoryPersistence?:
    "already_persisted" | "persist_before_turn";
  /** Authenticated durable metadata for the current seed user message. */
  readonly seedUserMessageRuntimeOnly?: LLMMessage["runtimeOnly"];
  readonly signal?: AbortSignal;
  /** Optional synchronous sink for bounded provider assistant-text deltas. */
  readonly assistantOutputSink?: AssistantOutputStreamSink;
  readonly querySource?: string;
  readonly skipCacheWrite?: boolean;
  /** Workspace instruction policy. Agentic turns default to workspace_agent. */
  readonly instructionPolicy?: LiveInstructionPolicy;
  /**
   * Optional transcript-facing text when the model-visible prompt was
   * expanded. `null` suppresses the user-message transcript event for
   * internal meta turns such as autonomous keepalive ticks.
   */
  readonly displayUserMessage?: string | null;
  /**
   * Trusted root-human text for runtimes that render the transcript outside
   * runTurn and therefore pass displayUserMessage:null to suppress duplicates.
   * Never model-supplied; daemon turn drivers derive it from Session.submit.
   */
  readonly rootHumanTurnText?: string;
  readonly userStopGenerationToRelease?: number;
  /**
   * GOAL #4b Stage 1 — durable-turn resume. When set, the kernel re-enters
   * the drain loop CONTINUING an interrupted turn from the last completed
   * iteration instead of starting fresh: it restores the TurnState slice,
   * seeds the iteration/checkpoint counters, suppresses the seed
   * user-message re-emit, and emits a durable `turn_resumed` marker. Only
   * supplied by `thread-manager`'s safe-policy resume path AFTER the
   * build-pin + prefix-hash + lease gates pass.
   */
  readonly resume?: TurnResumeOptions;
}

/**
 * GOAL #4b Stage 1 — the rehydrated state handed to a resumed kernel.
 * Construction + all safety gating live in `thread-manager.ts`; the kernel
 * trusts that the caller already validated build pin, prefix hash, lease,
 * and the safe-by-default side-effect policy.
 */
export interface TurnResumeOptions {
  readonly turnId: string;
  readonly fromIteration: number;
  readonly fromCheckpointSeq: number;
  readonly persistedMessageCount: number;
  /** Applied onto the fresh TurnState via `restoreFromCheckpoint`. */
  readonly restoreSlice: import("./turn-state.js").TurnCheckpointSlice;
  /** Tool names that triggered a safe-policy halt (surfaced, not retried). */
  readonly haltedSideEffectingTools?: ReadonlyArray<string>;
  /**
   * Dangling `tool_use` blocks (in the resumed prefix, no persisted result)
   * to PAIR with a synthetic `tool` result so the message thread stays valid
   * for the first sampling request — WITHOUT re-dispatching the tool.
   * `halt:true` ⇒ side-effecting/interactive ⇒ surfaced "not retried"; else
   * read-only ⇒ note that re-invoking is safe.
   */
  readonly danglingPairings?: ReadonlyArray<{
    readonly callId: string;
    readonly toolName: string;
    readonly halt: boolean;
  }>;
}

class RegularTurnTask implements SessionTask {
  kind(): "regular" {
    return "regular";
  }

  spanName(): string {
    return "session_task.regular";
  }

  async run(_ctx: SessionTaskRunContext): Promise<null> {
    // The current AgenC run-turn surface is an AsyncGenerator so the
    // task body is driven by `runTurnKernelInner` below. The task
    // object still owns the lifecycle metadata and abort hook so
    // `Session.handleTaskAbort` can dispatch through the same concrete
    // task interface as every other task kind.
    return null;
  }

  async abort(_ctx: SessionTaskAbortContext): Promise<void> {
    // Regular turns observe cancellation via the merged AbortSignal in
    // the phase loop. No extra teardown is needed at the task object
    // boundary today.
  }
}

// ─────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────

/**
 * The transcript text for a turn the user ended by denying approval. It
 * says what was denied and, for a denied run without the sandbox, what the
 * sandbox did first: refused the call before it ran (the runtime gate), or
 * blocked it after it had started inside the sandbox.
 */
function approvalDeniedExplanation(
  denied: readonly { readonly toolName: string; readonly metadata?: Record<string, unknown> }[],
): string {
  type Outcome = "before_execution" | "refused_before_running" | "blocked_while_running";
  const outcome = (metadata: Record<string, unknown> | undefined): Outcome =>
    metadata?.approvalDeniedStage !== "sandbox_escalation"
      ? "before_execution"
      : metadata.approvalDeniedSandboxRefusal === "before_running"
        ? "refused_before_running"
        : "blocked_while_running";
  const names = (wanted: Outcome) => [
    ...new Set(
      denied
        .filter((result) => outcome(result.metadata) === wanted)
        .map((result) => result.toolName),
    ),
  ];
  const sentences: string[] = [];
  const beforeExecution = names("before_execution");
  if (beforeExecution.length > 0) {
    sentences.push(
      `Approval was denied for ${beforeExecution.join(", ")}. The turn stopped without running the denied action.`,
    );
  }
  const refused = names("refused_before_running");
  if (refused.length > 0) {
    const [subject, object] = refused.length === 1 ? ["it", "it"] : ["they", "them"];
    sentences.push(
      `Approval was denied to run ${refused.join(", ")} without the sandbox. ` +
        `The sandbox refused ${refused.join(", ")} before ${subject} ran, so ${subject} changed nothing, ` +
        `and the turn stopped without running ${object} outside the sandbox.`,
    );
  }
  const blocked = names("blocked_while_running");
  if (blocked.length > 0) {
    sentences.push(
      `Approval was denied to run ${blocked.join(", ")} again without the sandbox. ` +
        `${blocked.join(", ")} already ran once inside the sandbox, which blocked it; ` +
        "anything that attempt changed before the block remains, and the turn stopped without the unsandboxed retry.",
    );
  }
  return sentences.join(" ");
}

function mergeSignals(
  a: AbortSignal | undefined,
  b: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  if (!a) return { signal: b, dispose: () => {} };
  if (a.aborted) return { signal: a, dispose: () => {} };
  if (b.aborted) return { signal: b, dispose: () => {} };
  const merged = new AbortController();
  // Cross-remove both listeners when either fires so the listener left on
  // a long-lived signal (e.g. the session-level abort, which is a single
  // readonly AbortController for the whole session) is dropped on abort.
  const dispose = (): void => {
    a.removeEventListener("abort", onA);
    b.removeEventListener("abort", onB);
  };
  const onA = (): void => {
    dispose();
    merged.abort((a as AbortSignal & { reason?: unknown }).reason);
  };
  const onB = (): void => {
    dispose();
    merged.abort((b as AbortSignal & { reason?: unknown }).reason);
  };
  a.addEventListener("abort", onA);
  b.addEventListener("abort", onB);
  // The returned `dispose` is invoked by the turn kernel's finally block so
  // the happy path (turn completes without abort) also removes the listener
  // left on the long-lived session signal, preventing an unbounded
  // per-turn listener/memory leak.
  return { signal: merged.signal, dispose };
}


function sealToolResultMessage(message: LLMMessage, runId: string): LLMMessage {
  if (message.role !== "tool") {
    if (message.runtimeOnly?.toolResultIntegrity !== undefined) {
      throw new Error(
        "tool-result integrity metadata is attached to a non-tool message",
      );
    }
    return message;
  }
  const toolCallId = message.toolCallId;
  if (toolCallId === undefined || toolCallId.trim().length === 0) {
    throw new Error("durable tool result is missing its tool-call identity");
  }
  const existing = message.runtimeOnly?.toolResultIntegrity;
  if (existing !== undefined) {
    const verification = verifyToolResultIntegrity({
      integrity: existing,
      expectedRunId: runId,
      toolCallId,
      content: message.content,
    });
    if (verification.status !== "valid") {
      throw new Error(
        `durable tool-result integrity refused: ${verification.failure.reason}`,
      );
    }
    return message;
  }
  return {
    ...message,
    runtimeOnly: {
      ...message.runtimeOnly,
      toolResultIntegrity: createToolResultIntegrity({
        runId,
        toolCallId,
        content: message.content,
      }),
    },
  };
}

/** A bounded stop's explanation becomes the turn's last words and a warning. */
function recordBoundedStopExplanation(
  state: TurnState,
  session: Session,
  cause: string,
  explanation: string,
): void {
  state.messages.push({ role: "assistant", content: explanation });
  session.emit({
    id: session.nextInternalSubId(),
    msg: { type: "warning", payload: { cause, message: explanation } },
  });
}

function terminalToStopReason(
  reason: Terminal["reason"],
): Extract<PhaseEvent, { type: "turn_complete" }>["stopReason"] {
  switch (reason) {
    case "completed":
    case "max_turns":
    case "task_budget":
    case "max_budget_usd":
    case "cancelled":
    case "no_progress": // honest mapping, NOT default→"error" (would mask it as a crash)
    case "effect_review_required":
    case "exec_unavailable":
    case "deadline_reached":
      return reason;
    default:
      return "error";
  }
}

const PRE_SAMPLING_COMPACT_FAILED_CAUSE = "pre_sampling_compact_failed";
const MID_TURN_COMPACT_FAILED_CAUSE = "mid_turn_compact_failed";

const EMPTY_SYNTHETIC_USAGE: LLMUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  availability: "unknown",
  provenance: "synthetic",
};

function compactFailureError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function emitTurnWarning(
  session: Session,
  cause:
    | typeof PRE_SAMPLING_COMPACT_FAILED_CAUSE
    | typeof MID_TURN_COMPACT_FAILED_CAUSE,
  message: string,
): void {
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause,
        message,
      },
    },
  });
}

function compactFailedTurnComplete(
  content: string,
  usage: LLMUsage,
  error: Error,
): Extract<PhaseEvent, { type: "turn_complete" }> {
  return {
    type: "turn_complete",
    content,
    usage,
    stopReason: "compact_failed",
    error,
  };
}

function launchMagicDocsPostSampling(
  state: TurnState,
  session: Session,
  querySource: string,
  signal?: AbortSignal,
): void {
  void runMagicDocsPostSamplingHook({
    messages: state.messages,
    querySource,
    session,
    ...(signal !== undefined ? { signal } : {}),
  }).catch((error) => {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "warning",
        payload: {
          cause: "magic_docs_update_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    });
  });
}

function launchSessionMemoryPostSampling(
  state: TurnState,
  session: Session,
  ctx: TurnContext,
  querySource: string,
  signal?: AbortSignal,
): void {
  const baseInstructions =
    typeof (ctx as TurnContext & { baseInstructions?: unknown })
      .baseInstructions === "string"
      ? (ctx as TurnContext & { baseInstructions: string }).baseInstructions
      : undefined;
  const messages =
    state.messagesForQuery.length > 0 ? state.messagesForQuery : state.messages;
  void runSessionMemoryPostSamplingHook({
    messages,
    ...(baseInstructions !== undefined ? { baseInstructions } : {}),
    querySource,
    session,
    ...(signal !== undefined ? { signal } : {}),
  }).catch((error) => {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "warning",
        payload: {
          cause: "session_memory_update_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    });
  });
}

function launchTerminalPostSampling(
  state: TurnState,
  session: Session,
  ctx: TurnContext,
  querySource: string,
  signal?: AbortSignal,
): void {
  launchMagicDocsPostSampling(state, session, querySource, signal);
  launchSessionMemoryPostSampling(state, session, ctx, querySource, signal);
}

// ─────────────────────────────────────────────────────────────────────
// Sampling request orchestration
// ─────────────────────────────────────────────────────────────────────

export interface SamplingRequestResult {
  readonly needsFollowUp: boolean;
  readonly lastAgentMessage?: string;
  readonly assistantText: string;
  readonly usage: LLMUsage;
  readonly terminal?: Terminal;
}

type PreparedSamplingRequestBoundary =
  | {
      readonly kind: "request";
      readonly request: StreamModelRequestContract;
      readonly samplingContext: TurnContext;
    }
  | {
      readonly kind: "terminal";
      readonly result: SamplingRequestResult;
    };

/**
 * What the registry knows about image input for the model this request goes
 * to: the same provider and model the stream phase dispatches to, including
 * a pending fallback model, with any configured capability override.
 */
function modelImagePolicy(
  session: Session,
  ctx: TurnContext,
  state: TurnState,
  config: AgenCConfig,
): ModelImagePolicy {
  const provider = session.services.provider.name;
  const requested =
    state.pendingAdmissionFallback?.toModel ??
    skillInvocationRequestModel(session, ctx) ??
    session.config?.model ??
    ctx.config.model ??
    ctx.modelInfo.slug;
  const model = providerLocalModelSlug(requested ?? "", provider);
  let overrides: Parameters<typeof resolveImageInputSupport>[0]["overrides"];
  try {
    overrides = readProviderConfig(config, provider)?.capability_overrides;
  } catch {
    overrides = undefined;
  }
  return {
    imageInput: resolveImageInputSupport({ provider, model, overrides }),
    modelLabel: `${provider}/${model}`,
    route: imageRoute(provider, model),
  };
}

/** One warning per distinct outcome within a turn, like the image budget's. */
function reportWithheldImages(
  session: Session,
  state: TurnState,
  counts: {
    readonly unsupported: number;
    readonly rejected: number;
    readonly undecodable: number;
  },
): void {
  const total = counts.unsupported + counts.rejected + counts.undecodable;
  const tracked = state as TurnState & { contextImagesWithheld?: string };
  if (total === 0) {
    tracked.contextImagesWithheld = undefined;
    return;
  }
  const signature = `${counts.unsupported}:${counts.rejected}:${counts.undecodable}`;
  if (tracked.contextImagesWithheld === signature) return;
  tracked.contextImagesWithheld = signature;
  const reasons = [
    counts.unsupported > 0
      ? `${counts.unsupported} the model cannot view`
      : undefined,
    counts.undecodable > 0
      ? `${counts.undecodable} not a valid image`
      : undefined,
    counts.rejected > 0
      ? `${counts.rejected} refused earlier by the provider`
      : undefined,
  ].filter((reason): reason is string => reason !== undefined);
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause: "context_images_withheld",
        message:
          `${total} image(s) replaced by a text note in the request: ` +
          reasons.join(", "),
      },
    },
  });
}

function projectSamplingImages(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  currentConfig: AgenCConfig,
): void {
  // Leave out every image the selected model must not receive: all of them
  // when the registry knows the model is text-only, and any image this
  // provider and model refused earlier in this session. Before the byte
  // budget, so the budget counts only images that are sent.
  const imagePolicy = modelImagePolicy(
    session,
    ctx,
    state,
    currentConfig,
  );
  rememberRequestImageRoute(state, imagePolicy.route);
  // A refusal matters only while its image can be sent again.
  pruneRejectedImages(session, [state.messages, state.messagesForQuery]);
  const withheldForModel = withholdImagesForModel(
    state.messagesForQuery,
    imagePolicy,
    rejectedImagesFor(session, imagePolicy.route),
  );
  state.messagesForQuery = withheldForModel.messages;

  // Bound the fully assembled query, including fresh image mentions from
  // attachment producers. Durable history and retained attachments keep
  // every image; only this request projection changes.
  const imageProvider = ctx.modelProviderId ?? session.services.provider.name;
  const imageBudgetBytes = resolveContextImageBudgetBytes(
    session.services.userShell?.childEnvironment ?? process.env,
    imageProvider,
  );
  const offeredImages = state.messagesForQuery;
  const boundedImages = boundContextImagesForProvider(
    offeredImages,
    imageBudgetBytes,
    imageProvider,
    contextImageShownBefore(session),
  );
  if (boundedImages.omitted > 0) {
    state.messagesForQuery = boundedImages.messages;
    const tracked = state as TurnState & { contextImagesOmitted?: number };
    if (tracked.contextImagesOmitted !== boundedImages.omitted) {
      tracked.contextImagesOmitted = boundedImages.omitted;
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "warning",
          payload: {
            cause: "context_images_omitted",
            message:
              `${boundedImages.omitted} inline image(s) left out of the request: ` +
              `${Math.round(boundedImages.totalBytes / 1024)} KB of images exceeded the ` +
              `${Math.round(imageBudgetBytes / 1024)} KB budget (${CONTEXT_IMAGE_BUDGET_ENV}); ` +
              `${Math.round(boundedImages.retainedBytes / 1024)} KB ` +
              (preservesQueryPrefix(imageProvider) ? "kept, the current turn's images first" : "of the newest kept"),
          },
        },
      });
    }
  }

  // A tool-result image whose bytes are not a complete image is refused by
  // every provider, and because tool results are replayed, by every request
  // after it. After the budget, so only images still on the wire are decoded.
  const boundedForQuery = state.messagesForQuery;
  const withheldUndecodable = withholdUndecodableToolImages(
    state.messagesForQuery,
  );
  state.messagesForQuery = withheldUndecodable.messages;
  // Evidence for a later compaction notice: which images this request would
  // show the model or name in a budget notice.
  rememberPreparedContextImages(session, offeredImages, boundedForQuery, state.messagesForQuery);
  reportWithheldImages(session, state, {
    unsupported: withheldForModel.unsupported,
    rejected: withheldForModel.rejected,
    undecodable: withheldUndecodable.undecodable,
  });
}

async function prepareSamplingRequestBoundary(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  signal: AbortSignal,
  events: PhaseEvent[],
  querySource: string,
): Promise<PreparedSamplingRequestBoundary> {
  await prepareAgenCTurnContext(state, ctx, session, querySource, signal);
  const prepareTerminal = getAgenCPreparedTerminal(state);
  if (prepareTerminal) {
    const assistantText = prepareTerminal.assistantMessage.text ?? "";
    if (assistantText.length > 0) {
      state.assistantMessages = [prepareTerminal.assistantMessage];
      state.messages.push({
        role: "assistant",
        content: assistantText,
      });
      events.push({ type: "assistant_text", content: assistantText });
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "agent_message",
          payload: { message: assistantText },
        },
      });
    }
    return {
      kind: "terminal",
      result: {
        needsFollowUp: false,
        lastAgentMessage: assistantText,
        assistantText,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          availability: "unknown",
          provenance: "synthetic",
        },
        terminal: prepareTerminal.terminal,
      },
    };
  }

  // Per-turn attachments run once, immediately before the retry-stable
  // request snapshot is captured. A reconnect must never consume one-shot
  // attachment state or observe a different prompt than the first attempt.
  const attachmentConfigStore = session.services.configStore;
  if (attachmentConfigStore === undefined) {
    throw new Error(
      "Cannot build session attachments without canonical ConfigStore home authority",
    );
  }
  const agencHome = attachmentConfigStore.homeContext.path;
  const currentConfig = attachmentConfigStore.current();
  const permissionContext = session.permissionModeRegistry.current();
  const samplingContext: TurnContext = Object.freeze({
    ...ctx,
    permissionMode: permissionContext.mode,
  });
  const fileMentionAllowedRoots = extractMentionAllowedRoots(currentConfig);
  // Retained attachments first: producers see what the model already has in
  // front of it, and the bytes sent on earlier requests keep their place.
  state.messagesForQuery = projectRetainedAttachments(
    state.messagesForQuery,
    getAttachmentTrackingState(session).retainedAttachments,
    permissionContext.mode,
  ).messages;
  const userInput = extractLastUserText(state.messagesForQuery);
  const rootHumanTurn = session.currentRootHumanTurn();
  discoverDirectMcpToolMentions(session, userInput);
  discoverComposerModeTools(session, ctx, userInput);
  const attachments = await getAttachments({
    sessionKey: session,
    lightMode: session.services.runtimeOptions?.lightMode === true,
    lightPrint: isLightPrintRun(session.services.runtimeOptions, session.services.providerEnvironment),
    ...(getClientRenderingSection(session.services.providerEnvironment) !== null ? { desktopRenderer: true } : {}),
    autonomyStatedInPermissions: permissionInstructionsStateAutonomy(
      session,
      samplingContext,
      permissionContext,
      state.modelInstructions,
    ),
    // An interactive Light or standard session whose prompt was assembled with
    // empty memory has no memory rules in its fixed prefix (memory/memdir.ts).
    // The compact and coordinator heads carry no memory rules at all.
    ...(session.services.runtimeOptions?.nonInteractive !== true &&
      (session.services.runtimeOptions?.lightMode === true ||
        (ctx.config.coordinatorMode !== true && !usesLocalToolProfile(ctx.modelProviderId))) &&
      !state.modelInstructions.includes(LIGHT_MEMORY_RULES_MARKER) &&
      !state.modelInstructions.includes(MEMORY_RULES_MARKER)
      ? { memoryOnRequest: () => resolveMemoryOnRequest(session, ctx.cwd) }
      : {}),
    lightInstructionFilesLoaded: state.modelInstructions.includes(LIGHT_LOADED_INSTRUCTIONS_NOTE),
    ...(lightWorkspaceFilesFor(session, ctx) ? { lightWorkspaceFiles: true } : {}),
    admittedMemorySelector: createAdmittedMemorySelector(session),
    // Producers hold only an opaque session key, so what they decide is
    // invisible to an operator unless they can report it. Routed to the
    // session log, not to the chat: these causes are outside the TUI's
    // user-visible allow-list.
    emitDiagnostic: ({ cause, message }) => {
      session.emit({
        id: session.nextInternalSubId(),
        msg: { type: "warning", payload: { cause, message } },
      });
    },
    turnProvenance: {
      turnId: ctx.subId,
      rootHumanTurn,
    },
    userInput,
    loadedTools: builtTools(session, ctx),
    catalogIncludes: (toolName) => catalogIncludesTool(session.services.registry, toolName),
    discoveredToolNames:
      session.services.registry.getLoadedDeferredToolNames?.() ??
      session.services.registry.getDiscoveredToolNames?.() ?? new Set(),
    messages: state.messagesForQuery,
    permissionContext,
    cwd: ctx.cwd,
    ...(session.services.sandboxExecutionBroker !== undefined
      ? {
          sandboxExecutionBroker: session.services.sandboxExecutionBroker,
        }
      : {}),
    subagentDepth: ctx.depth,
    signal,
    agencHome,
    ...(fileMentionAllowedRoots !== undefined
      ? { fileMentionAllowedRoots }
      : {}),
    skillsManager: session.services.skillsManager,
    ensureSkillTool: () => {
      session.services.registry.discoverToolNames?.(["Skill"]);
      return builtTools(session, ctx).some(tool => tool.function.name === "Skill");
    },
    ...(session.services.registry.toolPolicy !== undefined
      ? { toolPolicy: session.services.registry.toolPolicy }
      : {}),
    config: currentConfig,
    contextWindowTokens: ctx.modelInfo.contextWindow,
  });
  if (attachments.length > 0) {
    await seedFileMentionAttachmentSessionReads(
      session.conversationId,
      attachments,
    );
    const attachmentMessages = attachmentsToMessages(attachments,
      resolveLightRequest(session, session.services.provider.name) !== undefined);
    if (attachmentMessages.length > 0) {
      const ledger = getAttachmentTrackingState(session).retainedAttachments;
      const recorded = ledger.blocks.length;
      state.messagesForQuery = placeRetainedAttachments(
        state,
        ledger,
        attachmentMessages,
      );
      // The blocks go to the rollout before the request does, so a process
      // that dies with the request in flight still resumes with them.
      const delta = retainedAttachmentsDeltaItem(ledger.blocks.slice(recorded));
      if (delta !== undefined && session.isRolloutPersistenceSuspended?.() !== true) {
        session.rolloutStore?.appendRollout(delta);
      }
    }
  }
  state.attachmentsAnchoredForTurn = true;

  projectSamplingImages(state, samplingContext, session, currentConfig);

  // Remaining run budget on each tool result (#2503), fixed when the result
  // completed so its bytes never change between requests. Projection only.
  if (runDeadlineOf(session) !== undefined) {
    state.messagesForQuery = projectToolResultTimeRemaining(
      state.messagesForQuery,
      session,
    );
  }

  const request = buildSamplingRequestContract(state, session, samplingContext, permissionContext, true);
  state.samplingRequestMaxOutputTokens = request.maxOutputTokens;

  return {
    kind: "request",
    samplingContext,
    request: snapshotSamplingRequestContract(request),
  };
}

/**
 * Single-attempt sampling request: streams the already-snapshotted
 * request, dispatches tool calls, and returns a SamplingRequestResult
 * when the stream completes or throws on retryable failure.
 *
 * This runs ONE phase-machine iteration. The phase
 * machine handles the stream (stream-model phase), tool dispatch
 * (execute-tools phase), nudging (continuation-nudge phase), and
 * history commit (commit phase). The resulting TurnState tells us
 * whether a follow-up iteration is needed.
 *
 * On retry-worthy errors (stream idle, transient provider error),
 * throw so `runSamplingRequest` can apply the retry policy. Fatal
 * errors throw too; the caller routes them as terminal.
 */
async function tryRunSamplingRequest(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  request: StreamModelRequestContract,
  signal: AbortSignal,
  events: PhaseEvent[],
  assistantOutputSink?: AssistantOutputStreamSink,
  stallRetryStarted = false,
): Promise<SamplingRequestResult> {
  // Plan-mode stream state (T11). When the turn's collaboration mode is
  // `plan`, stash per-turn plan-mode bookkeeping on turn-state so the
  // post-stream finalize hook below (and future delta callbacks) share
  // one `PlanModeStreamState` instance.
  if (planModeHelpers.isPlanMode(ctx)) {
    const withPlan = state as TurnState & {
      planModeStream?: planModeHelpers.PlanModeStreamState;
    };
    if (withPlan.planModeStream === undefined) {
      withPlan.planModeStream = planModeHelpers.createPlanModeStreamState(
        ctx.subId,
      );
    }
  }

  // Phase 2: stream model.
  let streamModelError: StreamModelError | null = null;
  try {
    await streamModel(
      state,
      ctx,
      session,
      request,
      signal,
      assistantOutputSink,
    );
  } catch (error) {
    if (error instanceof StreamModelError) {
      streamModelError = error;
    } else {
      streamModelError = new StreamModelError(error);
    }
  }

  // Plan-mode: after the stream finishes, let the helper finalize any
  // plan item embedded in the final assistant message. No-op when not
  // in plan mode or when no `<plan>` block was found.
  if (planModeHelpers.isPlanMode(ctx)) {
    const withPlan = state as TurnState & {
      planModeStream?: planModeHelpers.PlanModeStreamState;
    };
    const planStream = withPlan.planModeStream;
    if (planStream) {
      const last = state.messages.at(-1);
      if (
        last?.role === "assistant" &&
        typeof last.content === "string" &&
        last.content.length > 0
      ) {
        planModeHelpers.maybeCompletePlanItemFromMessage(
          session,
          ctx,
          planStream,
          {
            role: "assistant",
            content: [{ type: "output_text", text: last.content }],
          },
        );
      }
    }
  }

  return finishSamplingRequest(state, ctx, session, signal, events, streamModelError, stallRetryStarted);
}

/**
 * A reply that ended without completing (at a tool call the output limit cut,
 * with a sample that only reasoned, or with an empty continuation) is
 * committed once, as a message of its own. Its text is already in the
 * model's history. Returns the committed text.
 */
function commitEndedReply(state: TurnState, session: Session): string | undefined {
  const ended = state.endedReplyText;
  state.endedReplyText = undefined;
  if (ended === undefined || ended.length === 0) return undefined;
  session.emit({
    id: session.nextInternalSubId(),
    msg: { type: "agent_message", payload: { message: ended } },
  });
  return ended;
}

async function finishSamplingRequest(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  signal: AbortSignal,
  events: PhaseEvent[],
  streamModelError: StreamModelError | null = null,
  stallRetryStarted = false,
): Promise<SamplingRequestResult> {
  // T8: stash any wire-layer error on state for the recovery ladder
  // to consume. FallbackTriggeredError + stream_idle + provider 5xx
  // all become stream errors here; the ladder classifies them via
  // `state.lastStreamError` + ordered trigger evaluation (I-10).
  if (streamModelError) {
    (state as TurnState & { lastStreamError?: unknown }).lastStreamError =
      isPartialProviderResponseError(streamModelError)
        ? streamModelError
        : (streamModelError.cause ?? streamModelError);
  } else {
    (state as TurnState & { lastStreamError?: unknown }).lastStreamError =
      undefined;
  }

  const endedBefore = commitEndedReply(state, session);
  if (endedBefore !== undefined) events.push({ type: "assistant_text", content: endedBefore });
  const sample = state.assistantMessages.at(-1);
  let assistantText = sample?.text ?? "";
  // A sample cut by the output limit is not a message of its own: recovery
  // samples it again, carries its text into the message that completes the
  // reply, or commits it on its own where the reply stops. Only an exhausted
  // recovery ends the reply with it (below).
  const cutByOutputLimit = sample !== undefined && isWithheldMaxOutputTokens(sample);
  if (assistantText.length > 0 && !cutByOutputLimit) {
    events.push({ type: "assistant_text", content: assistantText });
  }

  // Phase 3: post-sample recovery. Always runs — even on stream
  // error — so the ladder can decide between recovery vs terminal.
  // Progress stops have their own one-retry bound. No fallback trigger may
  // swallow them or errors from their retry and restart the recovery ladder.
  if (streamModelError && (stallRetryStarted || isStreamProgressStop(streamModelError))) {
    throw streamModelError;
  }
  if (streamModelError && taskBudgetOf(session)?.reached) throw streamModelError;
  await postSampleRecovery(state, ctx, session, signal);
  const endedAfter = commitEndedReply(state, session);
  if (endedAfter !== undefined) events.push({ type: "assistant_text", content: endedAfter });

  // If recovery applied a transition (any of I-10's triggers fired),
  // swallow the stream error and let the outer loop re-enter
  // PrepareContext.
  if (state.transition !== undefined) {
    (state as TurnState & { lastStreamError?: unknown }).lastStreamError =
      undefined;
    streamModelError = null;
  }

  // Still-unrecovered stream error → bubble for runSamplingRequest's
  // retry policy to decide (stream_idle + transient).
  if (streamModelError) {
    throw streamModelError;
  }

  const lastAssistant = state.assistantMessages.at(-1);
  const unrecoveredMaxOutputTokens =
    state.transition === undefined &&
    lastAssistant !== undefined &&
    isWithheldMaxOutputTokens(lastAssistant);
  if (unrecoveredMaxOutputTokens) {
    discardExecutorForMaxOutputTokens(session, state, { appendCompletedHistory: true });
    // The reply ends cut: its earlier parts, then this one where it joins.
    assistantText = (state.continuedReplyText ?? "") + (state.joinedReplyPart ?? assistantText);
    state.continuedReplyText = undefined;
    if (assistantText.length > 0) {
      events.push({ type: "assistant_text", content: assistantText });
    }
  }

  // Phase 4: continuation nudge.
  if (!unrecoveredMaxOutputTokens &&
      state.textToolCallCorrectionFailure === undefined &&
      state.transition?.reason !== "text_tool_call_correction") {
    await continuationNudge(state, ctx, session, signal);
    // Phase 4b: the non-interactive completion gate judges a tool-free final
    // answer only when the nudge left the sample alone.
    if (state.transition === undefined) {
      // Phase 4c: an active `/goal` governs the answer instead. The two
      // never both act, so the model gets one request, not two.
      const governedByGoal = await goalGate(state, ctx, session, signal);
      if (!governedByGoal) {
        await completionGate(state, ctx, session, signal);
      }
    }
  }

  return {
    needsFollowUp: state.needsFollowUp,
    lastAgentMessage: assistantText,
    assistantText,
    // D1 fix: thread the real provider-reported usage stashed by
    // streamModel. Falling back to zeros only when the provider
    // genuinely reported nothing (e.g. aborted before first chunk).
    usage: state.lastResponseUsage ?? {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      availability: "unknown",
      provenance: "synthetic",
    },
    ...(unrecoveredMaxOutputTokens ? {
      terminal: {
        reason: "model_error" as const,
        error: new Error("The model repeatedly reached its output limit. Output recovery is exhausted; the task did not complete."),
      },
    } : {}),
    ...(state.textToolCallCorrectionFailure !== undefined ? {
      terminal: {
        reason: "model_error" as const,
        error: new Error(state.textToolCallCorrectionFailure),
      },
    } : {}),
  };
}

/**
 * Applies the per-provider retry policy around `tryRunSamplingRequest`.
 *
 * T8: retries route through `reconnectWithBackoff` from
 * `recovery/reconnection.ts` so every attempt shares the suspend-aware
 * jittered exponential backoff used by the rest of the recovery ladder.
 * Transient classification fans through two predicates in order:
 *
 *   1. `isRetryableStreamError` — typed discrimination on
 *      `StreamModelError.cause`. Covers `LLMServerError`,
 *      `LLMRateLimitError`, `LLMTimeoutError`, and the `stream_idle`
 *      watchdog path. Also fails closed on
 *      `LLMContextWindowExceededError` / auth failures.
 *   2. `isTransientProviderError` — substring + `status` classifier
 *      over the raw underlying error. Catches socket hangups /
 *      `5xx`-tagged errors that bubbled up without a typed wrapper.
 *
 * Non-transient errors bubble out of `reconnectWithBackoff` immediately
 * (`throw err`) so `runTurn` can route them to terminal.
 */
async function runSamplingRequest(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
  signal: AbortSignal,
  events: PhaseEvent[],
  querySource: string,
  assistantOutputSink?: AssistantOutputStreamSink,
  beforeDispatch?: (request: StreamModelRequestContract) => Promise<boolean | StreamModelRequestContract>,
  beforeOutageRetry?: () => void,
  childRoutingOwnsRetries?: (error: unknown) => boolean,
  checkpointPolicyIntent?: () => void,
  recordTransportFailure?: (failure: ReturnType<typeof transportFailureOf>) => void,
): Promise<SamplingRequestResult> {
  let prepared = await prepareSamplingRequestBoundary(
    state,
    ctx,
    session,
    signal,
    events,
    querySource,
  );
  if (prepared.kind === "terminal") return prepared.result;
  if (beforeDispatch !== undefined) {
    // `false`: history changed, prepare again. A request object: dispatch
    // this fitted projection (tool results shortened) instead.
    let admitted = await beforeDispatch(prepared.request);
    if (admitted === false) {
      prepared = await prepareSamplingRequestBoundary(
        state, ctx, session, signal, events, querySource,
      );
      if (prepared.kind === "terminal") return prepared.result;
      admitted = await beforeDispatch(prepared.request);
      if (admitted === false) {
        throw new DeferredCompactionError("Compaction could not produce an admissible request.");
      }
    }
    if (admitted !== true) prepared = { ...prepared, request: admitted };
  }
  state.samplingRequestMaxOutputTokens = prepared.request.maxOutputTokens;
  rememberSentContextImages(session, prepared.request.input, state.messages);
  const samplingContext = prepared.samplingContext;
  const previousSample = state.reasoningCapPolicy?.sample;
  const samplingModel = skillInvocationRequestModel(session, samplingContext) ??
    session.config?.model ?? samplingContext.modelInfo.slug;
  const reasoningCapSample = admitReasoningCapSample(state, {
    policy: session.config?.reasoningCapPolicy,
    provider: session.services.provider.name,
    model: samplingModel,
  });
  const request = reasoningCapSample
    ? { ...prepared.request, reasoningCapSample, reasoningCapTarget: {
        provider: session.services.provider.name, model: samplingModel,
      } }
    : prepared.request;
  if (reasoningCapSample) {
    // Commit the independent logical identity and consumed intent before any I/O.
    // Rollout-less/ephemeral sessions retain in-memory retry stability only.
    checkpointPolicyIntent?.();
    if (reasoningCapSample.kind === "extra" && previousSample?.id !== reasoningCapSample.id) {
      session.emit({ id: session.nextInternalSubId(), msg: { type: "warning", payload: {
        cause: "reasoning_cap_policy",
        message: "Reasoning hit the limit twice. Continuing for one step without extended thinking.",
        details: { policy: "streak2", provider: session.services.provider.name,
          model: samplingModel,
          sampleId: reasoningCapSample.id, remainingExtension: 1,
          configuredEffort: resolveMainLoopReasoningEffort(session, samplingContext) ?? "default" },
      } } });
    }
  }

  const outage = providerOutagePolicy(session);
  const supervisorOwnsRetry = (error: unknown): boolean => {
    try { return childRoutingOwnsRetries?.(error) === true; } catch { return false; }
  };
  let waitedMs = 0;
  let outageRetries = 0;
  let transportAttempts = 0;
  let lastTransportFailure: ReturnType<typeof transportFailureOf>;
  const recoveryStartedAt = Date.now();
  const recoveryReceipt = (outcome: string, error?: unknown): void => {
    const failure = transportFailureOf(error) ?? lastTransportFailure;
    if (failure === undefined) return;
    lastTransportFailure = failure;
    recordTransportFailure?.(failure);
    const deadline = runDeadlineOf(session);
    session.emit({ id: session.nextInternalSubId(), msg: { type: "warning", payload: {
      cause: "transport_recovery", turnId: ctx.subId,
      message: `Model transport recovery: ${outcome}.`,
      details: { outcome, category: failure.category, status: failure.status ?? null,
        attempts: transportAttempts, elapsedMs: Math.max(0, Date.now() - recoveryStartedAt),
        remainingDeadlineMs: deadline ? Math.max(0, deadlineRemainingMs(deadline)) : null,
        completedToolCallIds: state.completedToolResults.map(result => result.callId).join(","),
        toolReplay: false },
    } } }, { durable: true });
  };
  let stallRetryStarted = false;
  const stallRetryController = new AbortController();
  signal = AbortSignal.any([signal, stallRetryController.signal]);
  let stallRetryTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const retryDeadline = runDeadlineOf(session);
      let retryBlocked = false;
      let retryBlockMessage: string | undefined;
      const blockInterruptedRetry = (error: unknown): boolean => {
        if (retryBlocked) return true;
        // Freeze undispatched work before the safety snapshot and any await.
        cancelQueuedInterruptedTools(state);
        const blockedReason = interruptedStreamRetryBlockReason(state, error);
        if (blockedReason === null) return false;
        retryBlocked = true;
        recoveryReceipt("blocked_by_dispatched_tool", error);
        retryBlockMessage = `The model stream disconnected; automatic retry stopped because ${blockedReason}. Type continue and press Enter to resume from the recorded tool results.`;
        suppressInterruptedStreamToolHistory(state);
        emitError(session, session.nextInternalSubId(), {
          cause: "stream_disconnected",
          message: retryBlockMessage,
          provider: session.services.provider.name,
          status: streamRetryErrorStatus(error),
          streamError: true,
        });
        return true;
      };
      const outcome = await reconnectWithBackoff<SamplingRequestResult>({
        session,
        signal,
        // One initial provider call plus the five recovery-ladder reservations.
        // The reservation hook remains authoritative when another recovery path
        // has already consumed part of the shared A1 ladder.
        maxAttempts: MAX_RECOVERY_REENTRIES + 1,
        giveUpMs: Math.max(1, Math.min(STREAM_RETRY_WINDOW_MS,
          retryDeadline ? deadlineRemainingMs(retryDeadline) : STREAM_RETRY_WINDOW_MS)),
        attempt: () => {
          if (retryDeadline && deadlineRemainingMs(retryDeadline) <= 0) {
            throw new StreamModelError(new RunDeadlineReachedError(retryDeadline.at));
          }
          transportAttempts += 1;
          return tryRunSamplingRequest(
            state,
            samplingContext,
            session,
            request,
            signal,
            events,
            assistantOutputSink,
            stallRetryStarted,
          );
        },
        isTransient: isTransientSamplingError,
        onTransientRetry: async (attempt, err) => {
          recoveryReceipt("interrupted", err);
          // The routing supervisor retries this task on another provider.
          if (supervisorOwnsRetry(err)) return false;
          // A stopped stream gets at most one new physical request, including
          // when that retry fails for a different transient reason.
          if (stallRetryStarted) return false;
          const progressStop = isStreamProgressStop(err);
          if (blockInterruptedRetry(err)) return false;
          const reservation = await reserveRecoveryReentry(session, state, {
            triggerName: "reconnect",
          });
          if (reservation.kind !== "reserved") {
            // The fast ladder is spent. Whether the turn now waits for the
            // provider or ends is decided below, once the outcome is known.
            return false;
          }
          cleanupInterruptedStreamAttempt(state, session, err);
          if (progressStop) {
            stallRetryStarted = true;
            session.resetProviderIncrementalState();
            stallRetryTimer = setTimeout(() => {
              stallRetryController.abort(new StreamProgressError(
                session.services.provider.name, "stream_retry_budget",
              ));
            }, STREAM_STALL_RETRY_BUDGET_MS);
            stallRetryTimer.unref?.();
          }
          emitError(session, session.nextInternalSubId(), {
            cause: "stream_disconnected",
            message: streamRetryNoticeMessage(
              err,
              progressStop ? 1 : attempt,
              progressStop ? 2 : MAX_RECOVERY_REENTRIES + 1,
            ),
            provider: session.services.provider.name,
            status: streamRetryErrorStatus(err),
            streamError: true,
          });
          return true;
        },
      });

      if (outcome.kind === "ok") {
        recoveryReceipt("recovered");
        recordTransportFailure?.(undefined);
        return outcome.value;
      }
      if (outcome.kind === "aborted") {
        recoveryReceipt("aborted");
        throw samplingAbortError(signal, outcome.reason);
      }
      // The fast ladder is exhausted. A provider that is down for minutes is
      // not the turn's fault (#2212): wait with a slow backoff and try again,
      // within the operator's patience, unless retrying is unsafe.
      const lastError = outcome.lastError;
      // A bounded progress retry or routing supervisor may skip the retry
      // hook. Apply the dispatch guard before a possible slow outage retry.
      if (isTransientSamplingError(lastError)) blockInterruptedRetry(lastError);
      const delayMs = providerOutageDelayMs(outage.retryMs, outageRetries);
      const canWait =
        !supervisorOwnsRetry(lastError) &&
        !retryBlocked &&
        !stallRetryStarted &&
        !isStreamProgressStop(lastError) &&
        outage.waitMs > 0 &&
        outageRetries < MAX_RECOVERY_REENTRIES &&
        waitedMs + delayMs <= outage.waitMs &&
        (retryDeadline === undefined || delayMs < deadlineRemainingMs(retryDeadline)) &&
        isTransientSamplingError(lastError);
      if (!canWait) {
        recoveryReceipt("exhausted", lastError);
        if (!retryBlocked) {
          suppressInterruptedStreamToolHistory(state);
          cancelQueuedInterruptedTools(state);
          if (!supervisorOwnsRetry(lastError) && isRetryableStreamError(lastError)) {
            emitError(session, session.nextInternalSubId(), {
              cause: "stream_disconnected",
              message: "The model stream was interrupted and automatic retries stopped. Type continue and press Enter to resume.",
              provider: session.services.provider.name,
              streamError: true,
            });
          }
        }
        if (retryBlockMessage !== undefined) {
          throw new Error(retryBlockMessage, { cause: lastError });
        }
        if (lastError instanceof Error) throw lastError;
        throw new Error(`stream_retries_exhausted: ${String(lastError)}`);
      }
      outageRetries += 1;
      waitedMs += delayMs;
      cleanupInterruptedStreamAttempt(state, session, lastError);
      const rateLimitNotice = rateLimitRetryNotice(lastError, delayMs);
      await waitForProviderRetry({
        session,
        cause: rateLimitNotice !== undefined ? "provider_rate_limited" : "provider_outage_wait",
        message: rateLimitNotice ??
          (`${session.services.provider.name} is unavailable. ` +
            `Retrying in ${Math.max(1, Math.ceil(delayMs / 1000))} s; ` +
            `${Math.max(0, Math.round((outage.waitMs - waitedMs) / 60_000))} min of waiting left.`),
        delayMs,
        wait: () => abortableSleep(delayMs, signal),
      });
      if (signal.aborted) throw samplingAbortError(signal, "aborted");
      // The fast recovery counter remains spent. This is a new physical sample,
      // so persist a distinct identity without reusing its unknown reservation.
      beforeOutageRetry?.();
    }
  } finally {
    clearTimeout(stallRetryTimer);
  }
}

class DeferredCompactionError extends Error {}

class PreparedCompactionFailure extends DeferredCompactionError {
  constructor(readonly original: Error) {
    super(original.message, { cause: original });
  }
}

interface PreparedRequestContextPressure {
  readonly fits: boolean;
  readonly inputTokens: number;
  readonly inputTokenLimit: number;
  /** Input that still leaves the reply its working reserve (request fit target). */
  readonly fitInputTokenLimit: number;
  readonly windowTokens: number;
}

/** Bounded re-measurements while shortening one prepared request. */
const CONTEXT_FIT_MAX_ATTEMPTS = 4;

type PreparedRequestFit =
  | {
      readonly kind: "fitted";
      readonly request: StreamModelRequestContract;
      readonly pressure: PreparedRequestContextPressure;
      readonly fit: ContextFitResult;
    }
  | { readonly kind: "too_small"; readonly pressure: PreparedRequestContextPressure };

/**
 * The last reduction before a prepared request is refused for its size (see
 * request-context-fit.ts): shorten tool-result bodies of this outgoing
 * request only, earlier results first, then the newest ones, until it fits
 * with the reply's working reserve. When even the shortest form cannot keep
 * that reserve, the minimum admissible reply room is accepted; below that the
 * window is too small for the next reply. Durable history is never changed.
 */
async function fitPreparedRequestToContext(params: {
  readonly request: StreamModelRequestContract;
  readonly pressure: PreparedRequestContextPressure;
  readonly session: Session;
  readonly ctx: TurnContext;
  readonly signal: AbortSignal;
  readonly requestedModel: string;
}): Promise<PreparedRequestFit> {
  const original = params.pressure;
  if (!Number.isFinite(original.inputTokens) || original.windowTokens <= 0 || original.inputTokens <= 0) {
    return { kind: "too_small", pressure: original };
  }
  const historyPath = params.session.rolloutStore?.rolloutPath;
  // Tokens to bytes at this request's own measured ratio, so the cut follows
  // whichever counter (native or conservative fallback) admission uses.
  const requestBytes = Buffer.byteLength(JSON.stringify(params.request.input), "utf8") +
    Buffer.byteLength(params.request.baseInstructions, "utf8") +
    Buffer.byteLength(JSON.stringify(params.request.tools), "utf8");
  const bytesPerToken = Math.max(1, requestBytes / original.inputTokens);
  const options = historyPath !== undefined ? { historyPath } : {};
  const measure = async (bytes: number): Promise<Extract<PreparedRequestFit, { kind: "fitted" }> | undefined> => {
    const fit = fitToolResultsToBudget(params.request.input, bytes, options);
    if (fit.shortenedEarlier + fit.shortenedUnresolved === 0) return undefined;
    const request: StreamModelRequestContract = { ...params.request, input: fit.messages };
    const pressure = await preparedRequestContextPressure(
      request, params.session, params.ctx, params.signal, params.requestedModel,
    );
    return { kind: "fitted", request, pressure, fit };
  };
  let pressure = original;
  let bytesToFree = 0;
  let last: Extract<PreparedRequestFit, { kind: "fitted" }> | undefined;
  for (let attempt = 1; attempt <= CONTEXT_FIT_MAX_ATTEMPTS; attempt += 1) {
    // Cut what the measured overflow needs, at most a few re-measurements.
    // A request the counter cannot admit at all goes straight to the
    // shortest form below.
    if (!Number.isFinite(pressure.inputTokens)) break;
    const overflowTokens = Math.max(1, pressure.inputTokens - pressure.fitInputTokenLimit);
    bytesToFree = Math.min(Number.MAX_SAFE_INTEGER,
      bytesToFree + Math.ceil(overflowTokens * bytesPerToken * 1.05) + 256);
    const measured = await measure(bytesToFree);
    if (measured === undefined) break;
    last = measured;
    pressure = measured.pressure;
    if (pressure.inputTokens <= pressure.fitInputTokenLimit) return last;
    if (measured.fit.exhausted) break;
  }
  // The reply's working reserve could not be kept: accept the minimum reply
  // room before cutting more, then measure the shortest form, so the turn
  // only fails when even that cannot fit.
  if (last?.pressure.fits === true) return last;
  if (last?.fit.exhausted !== true) {
    const shortest = await measure(Number.MAX_SAFE_INTEGER);
    if (shortest !== undefined) {
      last = shortest;
      if (shortest.pressure.fits) return shortest;
    }
  }
  return { kind: "too_small", pressure: last?.pressure ?? original };
}

/** Tell the user, once per shortened dispatch, why tool output was cut. */
function emitContextFitNotice(
  session: Session,
  fitted: Extract<PreparedRequestFit, { kind: "fitted" }>,
  before: PreparedRequestContextPressure,
): void {
  const shortened = fitted.fit.shortenedEarlier + fitted.fit.shortenedUnresolved;
  logForDebugging(
    `context_fit_shortened results=${shortened} earlier=${fitted.fit.shortenedEarlier} ` +
      `newest=${fitted.fit.shortenedUnresolved} freedBytes=${fitted.fit.freedBytes} ` +
      `inputTokens=${before.inputTokens}->${fitted.pressure.inputTokens} window=${fitted.pressure.windowTokens}`,
  );
  session.emit({
    id: session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause: "context_fit_shortened",
        message: `Shortened ${shortened} tool ${shortened === 1 ? "result" : "results"} to fit the context window. ` +
          "The exact output is kept in the session history.",
      },
    },
  });
}

function contextTooSmallMessage(pressure: PreparedRequestContextPressure, reader: TurnAdviceReader | "none"): string {
  const needed = Number.isFinite(pressure.inputTokens)
    ? `about ${Math.round(pressure.inputTokens).toLocaleString("en-US")} tokens`
    : "more tokens than can be counted";
  const window = pressure.windowTokens > 0
    ? `the ${pressure.windowTokens.toLocaleString("en-US")}-token context window`
    : "the context window";
  return `The conversation is too large for the next reply: it needs ${needed}, more than ${window} ` +
    "allows with room for a reply, even with every tool result shortened." +
    contextFullAdvice(reader, "full");
}

async function preparedRequestContextPressure(
  request: StreamModelRequestContract,
  session: Session,
  ctx: TurnContext,
  signal: AbortSignal,
  requestedModel: string,
  purpose: "dispatch" | "prompt_preflight" | "prompt_baseline" = "dispatch",
): Promise<PreparedRequestContextPressure> {
  signal.throwIfAborted();
  const configuredWindow = request.contextWindowTokens;
  if (configuredWindow === undefined || !Number.isFinite(configuredWindow) || configuredWindow <= 0) {
    return { fits: false, inputTokens: Number.POSITIVE_INFINITY, inputTokenLimit: 0, fitInputTokenLimit: 0, windowTokens: 0 };
  }
  const window = Math.floor(configuredWindow);
  const provider = session.services.provider;
  const options = buildProviderOptions(request, ctx, signal, session);
  const profile = await provider.getExecutionProfile?.(options);
  signal.throwIfAborted();
  const providerName = profile?.provider?.trim() || provider.name;
  const model = providerName !== provider.name
    ? providerLocalModelSlug(profile?.model?.trim() || requestedModel, providerName)
    : providerLocalModelSlug(requestedModel, providerName);
  const configuredMaxOutputTokens = [options.maxOutputTokens, profile?.maxOutputTokens]
    .find((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  const maxOutputTokens = configuredMaxOutputTokens === undefined
    ? 0
    : Math.floor(configuredMaxOutputTokens);
  const factoryOptions = readProviderFactoryOptions(provider);
  const accountingOptions = accountingOptionsForProvider(provider, factoryOptions, {
    ...options,
    model,
    ...(configuredMaxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(profile?.providerExecutionHandle !== undefined
      ? { providerExecutionHandle: profile.providerExecutionHandle }
      : {}),
  }, window);
  const accountingProjection = projectProviderAccountingRequest(provider, request.input, accountingOptions);
  const providerNativeTools = accountingProjection.providerNativeTools ?? providerNativeToolsForAccounting(
    provider, providerName, model, factoryOptions.extra ?? {}, accountingProjection.options,
  );
  const safetyBufferTokens = Math.max(0, Math.floor(profile?.contextSafetyBufferTokens ?? 0));
  const inputTokenLimit = Math.max(0, window - Math.min(maxOutputTokens, MIN_ADMISSIBLE_OUTPUT_TOKENS) -
    safetyBufferTokens);
  // A shortened request keeps an eighth of the window (at least the minimum,
  // at most the configured ceiling) for the reply, reasoning included.
  const replyReserveTokens = Math.min(
    maxOutputTokens > 0 ? maxOutputTokens : Number.POSITIVE_INFINITY,
    Math.max(MIN_ADMISSIBLE_OUTPUT_TOKENS, Math.floor(window / 8)),
  );
  const fitInputTokenLimit = Math.max(0, window - replyReserveTokens - safetyBufferTokens);
  if (purpose === "prompt_preflight") {
    const bound = promptInputTokenByteBound(createTokenAccountingRequest({
      provider: providerName, model,
      messages: accountingProjection.messages,
      options: accountingProjection.options,
      providerNativeTools,
      contextWindowTokens: window,
      reservedOutputTokens: maxOutputTokens,
    }));
    if (bound !== undefined && bound <= inputTokenLimit) {
      return { fits: true, inputTokens: bound, inputTokenLimit, fitInputTokenLimit, windowTokens: window };
    }
  }
  const accountingRequest = createTokenAccountingRequest({
    provider: providerName,
    model,
    // Same scope as admission, so the compaction preflight and the admitted request see one calibrated estimate.
    ...(session.conversationId ? { calibrationScope: session.conversationId } : {}),
    messages: accountingProjection.messages,
    options: accountingProjection.options,
    ...(providerNativeTools.length > 0 ? { providerNativeTools } : {}),
    endpointIdentity: factoryOptions.baseURL,
    configurationRevision: createTokenAccountingConfigurationRevision({
      systemPrompt: accountingOptions.systemPrompt ?? "",
      tools: accountingOptions.tools ?? [],
      temperature: accountingOptions.temperature ?? null,
      providerNativeTools,
      contextWindowTokens: window,
      maxOutputTokens,
    }),
    contextWindowTokens: window,
    reservedOutputTokens: maxOutputTokens,
  });
  // Deferring a remote counter must retain the locally provable byte cap.
  // Both the input and empty-input baseline use the same canonical envelope,
  // so an oversized fixed envelope is still left to final admission.
  if (purpose !== "dispatch" && provider.tokenCountCapability !== undefined &&
    provider.tokenCountCapability.runsLocally !== true) {
    assertTokenAccountingRequestWithinByteLimit(accountingRequest, provider.tokenCountCapability);
    return { fits: false, inputTokens: Number.POSITIVE_INFINITY, inputTokenLimit, fitInputTokenLimit, windowTokens: window };
  }
  const accounting = await tokenAccountingService.count(accountingRequest, {
    ...(provider.tokenCountCapability !== undefined &&
      (purpose === "dispatch" || provider.tokenCountCapability.runsLocally === true)
      ? { capability: provider.tokenCountCapability }
      : {}),
    signal,
  });
  const compactionPolicy = getAutoCompactPolicyForEnvironment({ options: {
    mainLoopModel: ctx.modelInfo.slug, contextWindowTokens: window,
  } }, getSelectedProviderEnvironment());
  if (purpose === "dispatch") recordPreparedContextPressure(session, {
    provider: providerName, model,
    inputTokens: accounting.inputTokens,
    effectiveWindowTokens: compactionPolicy.effectiveWindowTokens,
    autoCompactThresholdTokens: getPreSamplingAutoCompactTokenLimit(ctx) ?? compactionPolicy.compactionThresholdTokens,
    reservedOutputTokens: accounting.reservedOutputTokens,
    source: accounting.source,
    measuredAtMs: Date.now(),
  });
  // Admission may lower the output ceiling while retaining every input token.
  // Checking the nominal ceiling here would force compaction on requests the
  // actual provider boundary can safely admit, notably small Ollama windows.
  return {
    fits: fitOutputReservationToContext(
      accounting, window, maxOutputTokens,
      profile?.contextSafetyBufferTokens ?? 0,
    ) !== undefined,
    inputTokens: accounting.admissible ? accounting.inputTokens : Number.POSITIVE_INFINITY,
    inputTokenLimit,
    fitInputTokenLimit,
    windowTokens: window,
  };
}

function isTransientSamplingError(err: unknown): boolean {
  if (isPartialProviderResponseError(err)) return false;
  if (isRetryableStreamError(err)) return true;
  // Fall-through: the raw-error classifier covers bare
  // ECONNRESET / 5xx / socket-hang-up failures that never got
  // wrapped in StreamModelError.
  if (err instanceof StreamModelError) {
    return isTransientProviderError(err.cause);
  }
  return isTransientProviderError(err);
}

function samplingAbortError(signal: AbortSignal, fallback: unknown): StreamModelError {
  const abortReason =
    (signal as AbortSignal & { reason?: unknown }).reason ?? fallback;
  return new StreamModelError(
    abortReason instanceof Error ? abortReason : new Error(String(abortReason)),
  );
}

function turnSignalAbortReason(reason: unknown): TurnAbortReason {
  switch (reason) {
    case "daemon_shutdown":
    case "interrupted":
    case "replaced":
    case "review_ended":
      return reason;
    default:
      return "interrupted";
  }
}

/**
 * How long a turn keeps waiting for a provider outage to end, and the first
 * slow-retry delay, from the live config (`provider_outage_wait_ms`,
 * `provider_outage_retry_ms`) with the documented defaults.
 */
function providerOutagePolicy(session: Session): {
  readonly waitMs: number;
  readonly retryMs: number;
} {
  let current: { provider_outage_wait_ms?: unknown; provider_outage_retry_ms?: unknown } | undefined;
  try {
    current = (
      session.services as {
        configStore?: { current?: () => typeof current };
      }
    ).configStore?.current?.();
  } catch {
    current = undefined;
  }
  const wait = current?.provider_outage_wait_ms;
  const retry = current?.provider_outage_retry_ms;
  return {
    waitMs:
      typeof wait === "number" && Number.isFinite(wait) && wait >= 0
        ? wait
        : DEFAULT_PROVIDER_OUTAGE_WAIT_MS,
    retryMs:
      typeof retry === "number" && Number.isFinite(retry) && retry > 0
        ? retry
        : DEFAULT_PROVIDER_OUTAGE_RETRY_MS,
  };
}

/** Slow backoff: the base delay doubling per retry, capped at ten times it. */
export function providerOutageDelayMs(retryMs: number, outageRetries: number): number {
  return Math.min(retryMs * 2 ** outageRetries, retryMs * 10);
}

/**
 * Outer model↔tool loop iteration cap. Default is **no cap** — the turn ends
 * when the model stops tool-calling (or cancel / budget / behavioral
 * backstop fires). The canonical repository maps `max_turns` (including its
 * environment override) to the internal `maxTurns` snapshot once at startup.
 */
function resolveMaxTurns(ctx: TurnContext): number {
  const explicit = ctx.config.maxTurns;
  if (
    typeof explicit === "number" &&
    Number.isFinite(explicit) &&
    explicit > 0
  ) {
    return explicit;
  }
  // Unbounded: model stop-signal / cancel / budget owns termination.
  return Number.POSITIVE_INFINITY;
}

function appendInterruptedAssistantToolCalls(
  state: TurnState,
  toolCalls: ReadonlyMap<string, LLMToolCall>,
): void {
  const missing: LLMToolCall[] = [];
  for (const [id, toolCall] of toolCalls) {
    const alreadyPresent = state.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls?.some((call) => call.id === id) === true,
    );
    if (!alreadyPresent) {
      missing.push({ ...toolCall });
    }
  }
  if (missing.length === 0) return;
  state.messages.push({
    role: "assistant",
    content: "",
    toolCalls: missing,
  });
}

/**
 * On abort/error,
 * drain any still-in-flight tool futures so their side effects record
 * into conversation state.
 *
 * AgenC behavior (`query.ts:1046-1060`): each synthetic tool_result
 * yielded from the executor MUST be surfaced back into the output
 * stream and appended to `state.messages` / `state.toolResults` so
 * every orphan `tool_use` block sent by the model during the
 * abort/error window has a paired `tool_result`. Without this, the
 * next turn's provider request would fail the tool-use-id pairing
 * contract enforced by chat-completion providers.
 *
 * The executor's internal abort + discard logic is responsible for
 * generating the synthetic terminal results themselves. This helper
 * only closes the queue, iterates the result stream, records each
 * pair, and emits the `tool_call_completed` event the same way
 * `execute-tools` does so observers and rollouts see the turn close
 * cleanly.
 */
/** @internal — exported for drainInFlight unit tests only. */
export async function drainInFlight(
  state: TurnState,
  ctx: TurnContext,
  session: Session,
): Promise<void> {
  const interruptedState = state as InterruptedStreamHistoryState;
  const suppressToolHistory =
    interruptedState.suppressInterruptedStreamToolHistory === true;
  const startedToolCalls = interruptedState.interruptedStartedStreamToolCalls;
  const exec = state.streamingToolExecutor as {
    close?: () => void;
    getRemainingResults?: () => AsyncIterable<{
      toolCall: LLMToolCall;
      result: {
        content: string;
        isError?: boolean;
        metadata?: Record<string, unknown>;
      };
      status: "completed" | "synthetic_error";
      durationMs?: number;
    }>;
  } | null;
  if (!exec || typeof exec.close !== "function") {
    delete interruptedState.suppressInterruptedStreamToolHistory;
    delete interruptedState.interruptedStartedStreamToolCalls;
    return;
  }
  try {
    exec.close();
    if (typeof exec.getRemainingResults === "function") {
      let appendedInterruptedAssistantToolCalls = false;
      for await (const drained of exec.getRemainingResults()) {
        const callId = drained.toolCall.id;
        const toolName = drained.toolCall.name;
        const result = drained.result;
        const registryTool = session.services.registry.tools.find(
          (tool) => tool.name === toolName,
        );
        const modelFacingContent = frameUntrustedToolResultContent(
          toolName,
          result.content,
          classifyUntrustedToolResult(toolName, registryTool),
          session.services.runtimeOptions?.lightMode === true,
        );
        // Emit the tool_call_completed event so rollouts + observers
        // close the turn boundary with the synthetic result (I-8).
        const toolResultBytes = Buffer.byteLength(result.content, "utf8");
        session.emit(
          {
            id: session.nextInternalSubId(),
            msg: {
              type: "tool_call_completed",
              payload: {
                callId,
                result: result.content,
                isError: result.isError === true,
                ...(result.metadata !== undefined
                  ? { metadata: result.metadata }
                  : {}),
                ...(drained.durationMs !== undefined
                  ? { durationMs: drained.durationMs }
                  : {}),
              },
            },
          },
          {
            turnId: ctx.subId,
            toolResultBytes,
          },
        );
        const preserveInterruptedStartedResult =
          suppressToolHistory && startedToolCalls?.has(callId) === true;
        if (!suppressToolHistory || preserveInterruptedStartedResult) {
          if (!suppressToolHistory) {
            appendInterruptedAssistantToolCalls(
              state,
              new Map([[callId, drained.toolCall]]),
            );
          } else if (
            suppressToolHistory &&
            preserveInterruptedStartedResult &&
            !appendedInterruptedAssistantToolCalls &&
            startedToolCalls !== undefined
          ) {
            appendInterruptedAssistantToolCalls(state, startedToolCalls);
            appendedInterruptedAssistantToolCalls = true;
          }
          // Append both the LLM-facing tool message and the user-facing
          // tool_result record so the pair shows up in the next
          // request and in session history.
          state.toolResults.push({
            uuid: crypto.randomUUID(),
            role: "user",
            toolCallId: callId,
            toolName,
            content: modelFacingContent,
          });
          state.messages.push({
            role: "tool",
            toolCallId: callId,
            toolName,
            content: modelFacingContent,
            ...(result.isError === true
              ? { runtimeOnly: { toolResultIsError: true as const } }
              : {}),
          });
        }
      }
    }
    // Clear the executor so a fresh one is created on the next
    // iteration, mirroring the per-iteration lifecycle in
    // executeTools().
    state.streamingToolExecutor = null;
  } catch (error) {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "warning",
        payload: {
          cause: "drain_in_flight_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    });
  } finally {
    delete interruptedState.suppressInterruptedStreamToolHistory;
    delete interruptedState.interruptedStartedStreamToolCalls;
  }
}

const EMPTY_RESPONSE_RETRY_TEXT =
  "Your previous response contained no visible final answer. " +
  "Continue the user's task from the current state. If work remains, use the " +
  "appropriate tools within existing permissions; otherwise return the final " +
  "answer in the assistant output channel.";

/**
 * Backoff before each empty-response retry of an unattended run (`agenc -p`),
 * one entry per retry (#2502). A reasoning provider that answers with an
 * empty sample twice in a row is usually a transient hiccup: Terminal-Bench
 * `vf2-speedup-networkx__Kama2MQ` lost 3.4 hours of work to one. Nobody
 * attached can press enter again, so the runtime waits and re-samples, and
 * from the second retry rebinds the provider conversation so a stuck
 * server-side continuation is not reused (as the reconnect ladder does).
 */
export const EMPTY_RESPONSE_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 30_000];
/** An attended session keeps one immediate retry; the user can prompt again. */
const EMPTY_RESPONSE_INTERACTIVE_RETRIES = 1;
export const EMPTY_RESPONSE_RETRY_CAUSE = "empty_response_retry";

type EmptyResponseRetryDelaysGlobal = typeof globalThis & {
  __agencRunTurnEmptyResponseRetryDelays?: readonly number[] | null;
};

/** Test seam: override the unattended backoff ladder (null restores it). */
export function setEmptyResponseRetryDelaysForTests(
  delays: readonly number[] | null,
): void {
  (globalThis as EmptyResponseRetryDelaysGlobal).__agencRunTurnEmptyResponseRetryDelays =
    delays;
}

function emptyResponseRetryDelays(): readonly number[] {
  return (
    (globalThis as EmptyResponseRetryDelaysGlobal).__agencRunTurnEmptyResponseRetryDelays ??
    EMPTY_RESPONSE_RETRY_DELAYS_MS
  );
}

function sessionIsUnattended(session: Session): boolean {
  return session.services?.runtimeOptions?.nonInteractive === true;
}

function emptyResponseRetryLimit(session: Session): number {
  return sessionIsUnattended(session)
    ? emptyResponseRetryDelays().length
    : EMPTY_RESPONSE_INTERACTIVE_RETRIES;
}

function emptyResponseExhaustedMessage(retries: number): string {
  return retries === 1
    ? "The model returned no assistant output after a retry."
    : `The model returned no assistant output after ${retries} retries.`;
}

function injectEmptyResponseRetryMessage(state: TurnState): void {
  state.messages.push({
    role: "user",
    content: EMPTY_RESPONSE_RETRY_TEXT,
    runtimeOnly: { excludeFromDurableHistory: true },
  });
}

function restoreModelSampleResumePrompt(state: TurnState): void {
  if (state.modelSampleResumePrompt === "continuation_nudge") {
    injectNudgeMessage(state);
  } else if (state.modelSampleResumePrompt === "empty_response") {
    injectEmptyResponseRetryMessage(state);
  } else if (state.modelSampleResumePrompt === "text_tool_call_correction") {
    injectTextToolCallCorrection(state);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Top-level runTurn kernel.
// Session owns the live entrypoint; the exported free function below is
// a compatibility path that delegates back into Session.
// ─────────────────────────────────────────────────────────────────────

/**
 * Drives one user turn from
 * pre-sampling compact through N sampling-request iterations until
 * the turn terminates (no tool calls, no transition, stop-gate
 * allowed) or maxTurns is exceeded.
 *
 * Yields `PhaseEvent` values (same shape as the retired QueryEvent)
 * so bin/agenc.ts renders without a rewrite. Returns the terminal
 * reason as the generator return value.
 */
export function runTurnKernel(
  session: Session, ctx: TurnContext, userMessage: string | readonly LLMContentPart[], opts: RunTurnOptions = {},
): AsyncGenerator<PhaseEvent, Terminal> {
  const iterator = runTurnKernelScoped(session, ctx, userMessage, opts);
  const run = <T>(task: () => T): T => withLiveShellProgress(opts.includeToolProgress === true, task);
  return {
    next: (...args) => run(() => iterator.next(...args)),
    return: value => run(() => iterator.return(value)),
    throw: error => run(() => iterator.throw(error)),
    [Symbol.asyncIterator]() { return this; },
    [Symbol.asyncDispose]: () => run(() => iterator[Symbol.asyncDispose]()),
  };
}

async function* runTurnKernelScoped(
  session: Session,
  ctx: TurnContext,
  userMessage: string | readonly LLMContentPart[],
  opts: RunTurnOptions = {},
): AsyncGenerator<PhaseEvent, Terminal> {
  session.rolloutStore?.assertModelExecutionAllowed?.();
  announceLightRequest(session);
  // T6 gap #119: canonical turn-lifecycle emits. Each `runTurn`
  // invocation must flank its work with a `turn_started` +
  // `turn_context` pair and either a matching `turn_complete` (happy
  // path), `turn_aborted` (cancel), or `turn_failed` so durable rollouts
  // see closed turn boundaries. Without these, I-48 orphan-TurnStarted
  // recovery in rollout-reconstruction would treat every clean turn
  // as a `process_killed` abort.
  const turnStartedAt = Date.now();
  let checkpoint: WorkspaceChangeCheckpoint | undefined;
  let pendingTerminal: (() => void) | undefined;
  const emitTerminal = (emit: () => void): void => {
    if (checkpoint) pendingTerminal = emit;
    else emit();
  };
  const flushChanges = async (): Promise<void> => {
    if (!checkpoint || !pendingTerminal) return;
    const current = checkpoint;
    checkpoint = undefined;
    const emit = pendingTerminal;
    pendingTerminal = undefined;
    try {
      const changes = await current.finish(ctx.subId, String(session.conversationId));
      session.emit({ id: session.nextInternalSubId(), msg: { type: "turn_changes", payload: changes } });
    } finally { current.dispose(); emit(); }
  };
  let turnUsage: TurnUsageCollector | undefined;
  let turnStarted = false;
  let terminalAttempted = false;
  let usableFinalAnswer = false;
  let lastTurnTransportFailure: ReturnType<typeof transportFailureOf>;
  const emitTurnStarted = (turnContextItem: TurnContextItem): void => {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "turn_started",
        payload: {
          turnId: ctx.subId,
          startedAt: turnStartedAt,
          ...(ctx.modelInfo.contextWindow !== undefined
            ? { modelContextWindow: ctx.modelInfo.contextWindow }
            : {}),
          collaborationModeKind: ctx.collaborationMode.model,
          // GOAL #4b Stage 1: stamp the build pin in turn_started (not the
          // checkpoint) so resume can refuse cross-build replay BEFORE
          // loading any checkpoint (§3.6).
          buildId: currentBuildId(),
        },
      },
    });
    turnStarted = true;
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "turn_context",
        payload: turnContextItem,
      },
    });
  };
  const emitTurnComplete = (
    content: string,
    stopReason: Extract<
      PhaseEvent,
      { type: "turn_complete" }
    >["stopReason"] = "completed",
    error?: unknown,
  ): void => {
    if (terminalAttempted) return;
    if (stopReason === "cancelled") {
      emitTurnAborted(error instanceof Error ? error.message : "cancelled");
      return;
    }
    if (stopReason !== "completed") {
      const messages = {
        max_turns:
          "Turn stopped at the iteration limit before completing the task. Send a new prompt to continue.",
        task_budget: content || "Task budget reached; work may be incomplete.",
        max_budget_usd:
          "Turn stopped at the cost limit before completing the task. Send a new prompt to continue.",
        no_progress:
          content || "Turn stopped because no further progress was being made.",
        effect_review_required:
          content ||
          "Turn stopped: a tool effect has an unknown outcome and needs operator review (/resolve). Side-effecting tools stay blocked until it is resolved.",
        exec_unavailable:
          content ||
          "Turn stopped: shell commands are paused because AgenC could not confirm that an earlier command's processes exited.",
        deadline_reached: DEADLINE_REACHED_MESSAGE,
        compact_failed:
          "Turn stopped because compaction could not shrink the context.",
        empty_response:
          content || "The model returned no assistant output after a retry.",
        error: "The turn failed before completing the task.",
      };
      emitTurnFailed(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : messages[stopReason],
        stopReason,
        error,
      );
      return;
    }
    terminalAttempted = true;
    emitTerminal(() => session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "turn_complete",
        payload: {
          turnId: ctx.subId,
          lastAgentMessage: content,
          usage: opts.resume === undefined ? turnUsage?.snapshot() : {},
          completedAt: Date.now(),
          durationMs: Date.now() - turnStartedAt,
          usableFinalAnswer: content.trim().length > 0,
        },
      },
    }));
  };
  const emitTurnAborted = (reason: string): void => {
    if (terminalAttempted) return;
    terminalAttempted = true;
    emitTerminal(() => session.emitTurnAbortedOnce(ctx.subId, reason));
  };
  const emitTurnFailed = (
    message: string,
    code = "turn_execution_failed",
    error?: unknown,
  ): void => {
    if (terminalAttempted) return;
    terminalAttempted = true;
    const completedAt = Date.now();
    const transportFailure = transportFailureOf(error) ?? (code === "deadline_reached" ? lastTurnTransportFailure : undefined);
    const deadline = runDeadlineOf(session);
    emitTerminal(() => session.emit({
      id: session.nextInternalSubId(),
      msg: createTurnFailedEvent({
        turnId: ctx.subId,
        code: transportFailure && code === "turn_execution_failed" ? "transport_error" : code,
        message,
        completedAt,
        durationMs: completedAt - turnStartedAt,
        usableFinalAnswer,
        ...(transportFailure ? { transportFailure } : {}),
        ...(deadline ? { remainingDeadlineMs: Math.max(0, deadlineRemainingMs(deadline)) } : {}),
      }),
    }));
  };
  const referenceContextItem = toTurnContextItem(ctx);

  // Session.runTurn consumes a staged operator switch before constructing
  // this immutable context. Do not consume another switch here: one staged
  // after context construction belongs to the next turn, and committing it
  // now would mix that provider with this turn's model metadata and options.
  const sessionOwner = session as Session & {
    consumePendingProviderSwitch?: () => Promise<void>;
  };
  session.bindProviderConversation();

  const pendingInputOwnership = pendingInputOwnershipForTurn();
  const pendingInputMessages =
    typeof session.drainPendingInputMessages === "function"
      ? session.drainPendingInputMessages(pendingInputOwnership)
      : [];
  const userContent = mergePendingInputIntoUserContent(
    userMessage,
    pendingInputMessages,
  );
  const authorizationQuerySource = sessionQuerySourceForTurn(
    session,
    opts.querySource,
  );
  // Some compatibility adapters used by compaction/tests provide only the
  // session-owned runTurn surface. A missing source is the legacy root-session
  // shape; only an explicitly subagent source must lose root-human authority.
  const configuredSessionSource = session.sessionConfiguration?.sessionSource;
  const isRootHumanTurn =
    isMainThreadQueueSource(authorizationQuerySource) &&
    (configuredSessionSource === undefined ||
      !isSubagentSessionSource(configuredSessionSource)) &&
    (opts.rootHumanTurnText !== undefined || opts.displayUserMessage !== null);
  const rootHumanTurnText = isRootHumanTurn
    ? (opts.rootHumanTurnText ??
      opts.displayUserMessage ??
      userContentDisplayText(
        typeof userMessage === "string" ? userMessage : [...userMessage],
      ))
    : undefined;
  const ledgerRootTurnGuidance =
    rootHumanTurnText !== undefined && hasExactLedgerMention(rootHumanTurnText)
      ? LEDGER_ROOT_TURN_ROUTING_GUIDANCE
      : rootHumanTurnText !== undefined &&
          hasLedgerWalletCliMention(rootHumanTurnText)
        ? LEDGER_WALLET_CLI_ROUTING_GUIDANCE
        : undefined;

  // Empty input with no pending input is a no-op turn, not a synthetic completed
  // turn. Callers that want to force work must enqueue pending input or
  // pass a non-empty user message.
  //
  // GOAL #4b Stage 1 — a durable resume legitimately carries an empty
  // `userMessage` (the real user message is already inside the reconstructed
  // prefix): the work to do is CONTINUING the interrupted turn from its
  // checkpoint, so the empty-input no-op guard must not short-circuit it.
  if (
    opts.resume === undefined &&
    !userContentHasInput(userContent) &&
    !(
      pendingInputMessages.length > 0 ||
      session.hasPendingInput(pendingInputOwnership)
    )
  ) {
    return { reason: "completed" };
  }

  // Register this turn with
  // the session's task dispatcher BEFORE any state-mutation work runs.
  // This takes the `activeTurn` lock and aborts any prior in-flight
  // turn with reason `replaced`, then installs the new
  // `ActiveTurn` keyed on `ctx.subId`. `onTaskFinished` in the finally
  // block below clears the registry on every exit path (normal, abort,
  // error). The returned task's `abortController` is merged into the
  // kernel's signal so `abortAllTasks` propagates to in-flight phases.
  const runningTask = await session.spawnTask({
    subId: ctx.subId,
    kind: "regular",
    task: new RegularTurnTask(),
    turnContext: ctx,
    autoStart: false,
    startedAtMs: turnStartedAt,
    ...(rootHumanTurnText !== undefined ? { rootHumanTurnText } : {}),
  });
  // Nested calls remain bound to this turn. Their permission contexts do
  // not inherit a skill's allowed-tools grants.
  const codeModeTurnWorker = startCodeModeTurnWorker(session, ctx);
  const signalCleanups: Array<() => void> = [];
  // Turn-scoped durability: between this turn's steps, records are written
  // in order but not fsynced; its end (complete, aborted, failed) and the
  // release below flush them.
  const releaseTurnDurability = session.rolloutStore?.deferSyncsForTurn?.();

  const admissionUsage = session.services.executionAdmission;
  turnUsage = new TurnUsageCollector(admissionUsage?.getDirectUsageSummary?.bind(admissionUsage));
  const unsubscribeTurnUsage = session.eventLog.subscribe(event => turnUsage?.observe(event));
  signalCleanups.push(unsubscribeTurnUsage);
  // Work the first tool call waits for, while the model request goes out at once.
  const toolBarrier = beginToolBarrier(session);
  signalCleanups.push(() => toolBarrier.end());
  if (opts.toolHoldId !== undefined) toolBarrier.barrier.add(clientToolHolds.hold(opts.toolHoldId));
  try {
    if (opts.turnChanges !== undefined) {
      // The snapshot only reads the workspace; a tool call is what can change it.
      const started = beginWorkspaceChanges(ctx.cwd, opts.turnChanges.includeDiff === true);
      toolBarrier.barrier.add(started);
      checkpoint = deferredWorkspaceChanges(started);
    }
    const inner = runTurnKernelInner(
      session,
      ctx,
      userContent,
      opts,
      runningTask,
      {
        turnStartedAt,
        recordFinalAnswer: () => { usableFinalAnswer = true; },
        recordTransportFailure: failure => { lastTurnTransportFailure = failure; },
        emitTurnStarted,
        emitTurnComplete,
        emitTurnAborted,
        emitTurnFailed,
        referenceContextItem,
        sessionOwner,
        ...(ledgerRootTurnGuidance !== undefined
          ? { ledgerRootTurnGuidance }
          : {}),
        ...(rootHumanTurnText !== undefined ? { rootHumanTurnText } : {}),
        signalCleanups,
      },
    );
    if (!checkpoint) return yield* inner;
    try {
      while (true) {
        const next = await inner.next();
        await flushChanges();
        if (next.done) return next.value;
        yield next.value;
      }
    } finally { await inner.return({ reason: "cancelled" }); }

  } catch (error) {
    session.writeBehind?.finish();
    if (turnStarted) {
      emitTurnFailed(error instanceof Error ? error.message : String(error), undefined, error);
    }
    throw error;
  } finally {
    try { await flushChanges(); }
    finally {
      checkpoint?.dispose();
      try { session.writeBehind?.finish(); }
      finally {
        try {
          for (const cleanup of signalCleanups) cleanup();
          codeModeTurnWorker.dispose();
        } finally {
          try {
            // Flush the turn before releasing the task's done signal.
            releaseTurnDurability?.("sync");
          } finally {
            await session.onTaskFinished(ctx.subId);
          }
        }
      }
    }
  }
}

/**
 * Inner body of `runTurnKernel` extracted so the outer generator can
 * wrap it in a try/finally that funnels every exit path through
 * `session.onTaskFinished`. The outer wrapper also owns the
 * `session.spawnTask` call (the spawnTask → startTask → task body →
 * onTaskFinished sequence).
 */
interface RunTurnKernelCommons {
  readonly turnStartedAt: number;
  readonly emitTurnStarted: (turnContextItem: TurnContextItem) => void;
  readonly emitTurnComplete: (
    content: string,
    stopReason?: Extract<PhaseEvent, { type: "turn_complete" }>["stopReason"],
    error?: unknown,
  ) => void;
  readonly emitTurnAborted: (reason: string) => void;
  readonly emitTurnFailed: (message: string, code?: string, error?: unknown) => void;
  readonly recordFinalAnswer: () => void;
  readonly recordTransportFailure: (failure: ReturnType<typeof transportFailureOf>) => void;
  readonly referenceContextItem: TurnContextItem;
  readonly sessionOwner: Session & {
    consumePendingProviderSwitch?: () => Promise<void>;
  };
  /** Trusted, non-durable system guidance scoped to an exact root @ledger turn. */
  readonly ledgerRootTurnGuidance?: string;
  /** Display text of the root human turn; undefined for every other turn kind. */
  readonly rootHumanTurnText?: string;
  // Disposers for the merged abort signals built inside the kernel. The
  // outer `runTurnKernel` finally invokes these so listeners on long-lived
  // signals (the session-level abort) are removed on every turn exit.
  readonly signalCleanups: Array<() => void>;
}

type TurnStopReason = Extract<PhaseEvent, { type: "turn_complete" }>["stopReason"];
/** How an exit ends the turn: the kernel's terminal and the last phase event. */
interface TurnEnding {
  readonly terminal: Terminal;
  readonly event: PhaseEvent;
}

async function resolveInitialTurnInstructions(
  session: Session,
  ctx: TurnContext,
  opts: RunTurnOptions,
  ledgerRootTurnGuidance?: string,
) {
  const ctxBaseInstructions =
    typeof (ctx as TurnContext & { baseInstructions?: unknown })
      .baseInstructions === "string"
      ? (ctx as TurnContext & { baseInstructions: string }).baseInstructions
      : undefined;
  const supplementalPrompt = opts.systemPrompt?.trim() ?? "";
  const framedSupplementalPrompt =
    supplementalPrompt.length === 0
      ? ""
      : opts.systemPromptTrust === "workspace_role"
        ? frameWorkspaceAgentRoleGuidance(supplementalPrompt)
        : supplementalPrompt;
  const rawSystemPrompt = opts.systemPromptReplacesBase
    ? framedSupplementalPrompt
    : [framedSupplementalPrompt, ctxBaseInstructions ?? ""]
        .filter((part) => part.length > 0)
        .join("\n\n");
  const instructionEnvelope = await resolveLiveInstructionEnvelope({
    session,
    ctx,
    baseInstructions: applyWebSearchInstruction(rawSystemPrompt ?? "", resolveWebSearchMode(
      session.services.providerEnvironment ?? {}, session.services.configStore?.current().web_search,
    )),
    ...(opts.instructionPolicy !== undefined
      ? { policy: opts.instructionPolicy }
      : {}),
  });
  const resolvedReferenceContextItem: TurnContextItem = {
    ...toTurnContextItem(ctx),
    instructionEvidence: instructionEnvelope.evidence,
  };
  // With session-tail caching on, per-turn guidance rides after the volatile
  // marker so the session-fixed part of the prompt stays byte-identical
  // across turns and remains in the provider's cached prefix.
  const volatileTurnGuidance =
    ledgerRootTurnGuidance !== undefined &&
    sessionTailCacheEnabled(
      session.services.userShell?.childEnvironment ??
        session.services.providerEnvironment,
      ctx.modelProviderId,
    );
  const systemPromptWithTrustedTurnGuidance =
    ledgerRootTurnGuidance === undefined || volatileTurnGuidance
      ? instructionEnvelope.text
      : [instructionEnvelope.text, ledgerRootTurnGuidance]
          .filter(
            (value): value is string =>
              typeof value === "string" && value.length > 0,
          )
          .join("\n\n");
  const resolvedSystemPrompt =
    systemPromptWithTrustedTurnGuidance.length > 0
      ? resolveModelInstructionsForTurn(
          ctx,
          systemPromptWithTrustedTurnGuidance,
        )
      : "";
  const effectiveSystemPrompt = volatileTurnGuidance
    ? appendVolatileInstructions(resolvedSystemPrompt, [ledgerRootTurnGuidance!])
    : resolvedSystemPrompt;
  return { effectiveSystemPrompt, resolvedReferenceContextItem };
}

/** Refuse only an indivisible incoming unit, never compactable conversation history. */
async function assertSeedUserPromptFits(
  session: Session,
  ctx: TurnContext,
  user: LLMMessage,
  modelInstructions: string,
  signal: AbortSignal,
  priorMessages: readonly LLMMessage[] = [],
): Promise<void> {
  const window = modelContextWindow(ctx) ?? ctx.modelInfo.contextWindow;
  if (window === undefined || !Number.isFinite(window) || window <= 0) return;
  // Invocation channels are one authenticated input unit. The last user
  // channel alone cannot be canonicalized or sized without its policy and
  // task channels. Ordinary conversation history stays on the compaction path.
  const invocation = user.runtimeOnly?.agentInvocation;
  const seedMessages = invocation === undefined
    ? [user]
    : [...priorMessages.slice(Math.max(0, priorMessages.length - invocation.channelIndex)), user];
  validateAgentInvocationMessageSequence(seedMessages);
  const state = buildInitialTurnState(ctx, user, {
    modelInstructions,
    priorMessages: seedMessages.slice(0, -1),
  });
  // Mirror the final image projection without consuming attachments, pruning
  // retained history, or emitting notices. Large images already replaced by
  // placeholders must retain that path rather than causing a false refusal.
  const imagePolicy = modelImagePolicy(session, ctx, state,
    session.services.configStore?.current() ?? ctx.config as AgenCConfig);
  const visible = withholdImagesForModel(seedMessages, imagePolicy, rejectedImagesFor(session, imagePolicy.route));
  const imageProvider = ctx.modelProviderId ?? session.services.provider.name;
  const bounded = boundContextImagesForProvider(visible.messages, resolveContextImageBudgetBytes(
    session.services.userShell?.childEnvironment ?? process.env,
    imageProvider,
  ), imageProvider, contextImageShownBefore(session));
  state.messagesForQuery = withholdUndecodableToolImages(bounded.messages).messages;
  const request = buildSamplingRequestContract(state, session, ctx);
  const model = skillInvocationRequestModel(session, ctx) ??
    session.config?.model ?? ctx.config.model ?? ctx.modelInfo.slug;
  let pressure: PreparedRequestContextPressure;
  let baseline: PreparedRequestContextPressure;
  try {
    pressure = await preparedRequestContextPressure(request, session, ctx, signal, model, "prompt_preflight");
    if (pressure.fits || !Number.isFinite(pressure.inputTokens)) return;
    baseline = await preparedRequestContextPressure(
      { ...request, input: [{ role: "user", content: "" }] }, session, ctx, signal, model, "prompt_baseline",
    );
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    // This early size check is advisory. The normal dispatch boundary still
    // owns admission when a counter or its provider projection is unavailable.
    // A proven byte-cap violation remains an immediate input refusal.
    if (!(error instanceof TokenAccountingError) || error.code !== "request_too_large") return;
    // The cap includes fixed instructions and tools. Prove that envelope
    // fits without the incoming unit before attributing the excess to it.
    // Otherwise final admission must report the configuration failure.
    try {
      await preparedRequestContextPressure(
        { ...request, input: [{ role: "user", content: "" }] }, session, ctx, signal, model, "prompt_baseline",
      );
    } catch (baselineError) {
      if (signal.aborted) throw signal.reason ?? baselineError;
      return;
    }
    const bytes = Buffer.byteLength(JSON.stringify(invocation === undefined ? user.content : seedMessages), "utf8");
    throw new Error(
      `This prompt is too large to process: ${bytes.toLocaleString("en-US")} bytes; ` +
      `the input-size limit is ${MAX_TOKEN_ACCOUNTING_REQUEST_BYTES.toLocaleString("en-US")} bytes. ` +
      "Trim the text or save it to a file and reference the file instead of pasting it.",
    );
  }
  // An oversized fixed envelope is a configuration problem, not a user-prompt
  // size error. Let normal admission report it without mislabelling the input.
  if (!baseline.fits || !Number.isFinite(baseline.inputTokens)) return;
  const promptTokens = Math.max(0, pressure.inputTokens - baseline.inputTokens);
  const promptLimit = Math.max(0, pressure.inputTokenLimit - baseline.inputTokens);
  throw new Error(
    `This prompt is too large: about ${promptTokens.toLocaleString("en-US")} tokens; ` +
    `the limit is ${promptLimit.toLocaleString("en-US")} after instructions, tools and room for a reply. ` +
    "Trim the text or save it to a file and reference the file instead of pasting it.",
  );
}

/** Daemon ingress uses the same check before publishing the visible user message. */
export async function assertUserPromptFits(
  session: Session,
  ctx: TurnContext,
  input: string | readonly LLMContentPart[],
): Promise<void> {
  const displayText = userContentDisplayText(typeof input === "string" ? input : [...input]);
  const guidance = hasExactLedgerMention(displayText) ? LEDGER_ROOT_TURN_ROUTING_GUIDANCE
    : hasLedgerWalletCliMention(displayText) ? LEDGER_WALLET_CLI_ROUTING_GUIDANCE : undefined;
  const { effectiveSystemPrompt } = await resolveInitialTurnInstructions(session, ctx, {}, guidance);
  await assertSeedUserPromptFits(session, ctx, { role: "user", content: typeof input === "string" ? input : [...input] },
    effectiveSystemPrompt, session.abortController.signal);
}

async function* runTurnKernelInner(
  session: Session,
  ctx: TurnContext,
  userContent: string | LLMContentPart[],
  opts: RunTurnOptions,
  runningTask: RunningTask,
  commons: RunTurnKernelCommons,
): AsyncGenerator<PhaseEvent, Terminal> {
  const {
    emitTurnStarted,
    emitTurnComplete,
    emitTurnAborted,
    emitTurnFailed,
    sessionOwner,
    turnStartedAt,
  } = commons;

  // Seed the initial TurnState BEFORE pre-sampling compact so the
  // dispatcher can splice post-compact messages back into state and the
  // first `prepareContext` call reads the compacted view. The phase
  // machine reads `state.messages`, so the compact result has to land
  // there.
  const { effectiveSystemPrompt, resolvedReferenceContextItem } = await resolveInitialTurnInstructions(
    session, ctx, opts, commons.ledgerRootTurnGuidance,
  );
  const { system, prior, user } = buildSeedMessages(
    effectiveSystemPrompt.length > 0
      ? { ...opts, systemPrompt: effectiveSystemPrompt }
      : opts,
    userContent,
  );
  const instructionParts: string[] = [];
  if (system !== undefined) instructionParts.push(messageText(system));
  const modelInstructions = instructionParts
    .map((part) => part.trim())
    .filter(
      (part, index, all) => part.length > 0 && all.indexOf(part) === index,
    )
    .join("\n\n");
  if (opts.resume === undefined) {
    await assertSeedUserPromptFits(session, ctx, user, modelInstructions,
      opts.signal ?? runningTask.abortController.signal, prior);
  }
  const priorExisting = prior;
  const realtimeBaseline = readRealtimeUpdateBaseline(session);
  const realtimeInstructionUpdate = buildRealtimeInstructionUpdateMessage(
    realtimeBaseline.previousContextItem,
    realtimeBaseline.previousTurnSettings,
    ctx,
  );
  const personalityInstructionUpdate = buildPersonalitySpecUpdateMessage(
    realtimeBaseline.previousContextItem,
    realtimeBaseline.previousTurnSettings,
    ctx,
  );
  const contextualInstructionUpdates = [
    realtimeInstructionUpdate,
    personalityInstructionUpdate,
  ].filter((message): message is LLMMessage => message !== undefined);
  const priorFull =
    contextualInstructionUpdates.length > 0
      ? [...priorExisting, ...contextualInstructionUpdates]
      : priorExisting;
  // The model instruction envelope never enters conversation history. Any
  // current-turn system prompt is held in modelInstructions above. Keep this
  // seam explicit because prior/compact history may itself start with a system
  // summary; that summary is real durable content even though provider dispatch
  // folds it into the native system field.
  const durableHistoryStartIndex = (_messages: readonly LLMMessage[]): number =>
    0;

  // File-history join: give the seed user message a durable id shared
  // with the `user_message` event emitted below, so the file-history
  // sidecar's barrier snapshot (keyed by that event id) can be found
  // again from the history message during conversation rewind. A
  // standalone uuid-based id keeps the internal sub-id sequence
  // untouched.
  const seedUserMessageId =
    opts.displayUserMessage !== null ? `user-msg-${crypto.randomUUID()}` : null;
  if (seedUserMessageId !== null) {
    user.runtimeOnly = {
      ...user.runtimeOnly,
      userMessageId: seedUserMessageId,
      responseItemId: seedUserMessageId,
    };
  }
  const liveSeedRequestId = seedUserMessageId ?? user.runtimeOnly?.responseItemId ?? (opts.resume === undefined
    ? `user-request-${crypto.randomUUID()}` : undefined);
  if (liveSeedRequestId !== undefined) {
    user.runtimeOnly = { ...user.runtimeOnly, responseItemId: liveSeedRequestId };
  }
  let state: TurnState = buildInitialTurnState(ctx, user, {
    priorMessages: priorFull,
    modelInstructions,
    ...(opts.skipCacheWrite !== undefined
      ? { initialSkipCacheWrite: opts.skipCacheWrite }
      : {}),
  });
  state.liveUserMessageId = opts.resume !== undefined
    ? priorFull.findLast((message) => message.role === "user" &&
        message.runtimeOnly?.compactionHistory === undefined &&
        message.runtimeOnly?.responseItemId !== undefined)?.runtimeOnly?.responseItemId
    : liveSeedRequestId;
  // Phase 4c: restate an active goal at the top of every root human turn. The
  // goal is session state, not conversation, so a compacted history or a
  // fresh user prompt still starts from the objective verbatim (goal drift
  // grows with context length, arXiv:2505.02709).
  if (commons.rootHumanTurnText !== undefined) {
    const liveGoal = getSessionGoal(session);
    if (goalGateApplies(ctx, session, liveGoal)) {
      const tracking = getAttachmentTrackingState(session);
      tracking.pendingCriticalReminder ??= buildGoalKickoffMessage(liveGoal);
    }
  }
  let continuedFromFastMode = false;
  let fastUsage: LLMUsage | undefined;
  let fastCanonicalResponse: LLMResponse | undefined;
  let fastTransportFailure: { readonly error: unknown } | undefined;
  if (opts.resume === undefined && bypassFastModeEnabled(session, ctx)) {
    session.rolloutStore?.store.enableOneShotFastMode();
    emitTurnStarted(resolvedReferenceContextItem);
    const signal = AbortSignal.any([session.abortController.signal, runningTask.abortController.signal,
      ...(opts.signal ? [opts.signal] : [])]);
    // Pay empty broker startup once before model latency begins. No shell is
    // launched here; each command still crosses the manager's live admission.
    await withOneShotFastMode(() => session.services.unifiedExecManager?.prepareOneShotCommandBoundary?.(
      String(session.conversationId), session.unifiedExecOwnerBinding, signal,
    ), String(session.conversationId));
    let content = "";
    const fastMessages = state.messages;
    const loop = runMinimalTurn(session, ctx, fastMessages, modelInstructions, signal, async (modelCalls, lastResponseUsage) => {
      state.turnCount = modelCalls;
      state.lastResponseUsage = lastResponseUsage;
      state.messages = fastMessages;
      const prepared = await prepareSamplingRequestBoundary(state, ctx, session, signal, [],
        sessionQuerySourceForTurn(session, opts.querySource));
      if (state.messages !== fastMessages) {
        fastMessages.splice(0, fastMessages.length, ...state.messages);
        state.messages = fastMessages;
      }
      return prepared.kind === "request" ? prepared : null;
    }, {
      callProvider: (messages, options, samplingContext) => {
        rememberSentContextImages(session, messages, state.messages);
        return runAdmittedModelCall({
          session, provider: session.services.provider, messages, options,
          stepId: admittedModelStepId(ctx, state, "primary"),
          sessionId: session.conversationId,
          model: skillInvocationRequestModel(session, samplingContext) ??
            session.config?.model ?? samplingContext.config.model,
          providerName: session.services.provider.name, signal,
          invoke: admittedOptions => session.services.provider.chatStream(messages, () => {}, admittedOptions),
        });
      },
      requiresResponse: response => {
        return response.toolCalls.length === 0 || hasConfiguredToolHooks(session) ||
          (editThenRunEnabled(session.services.runtimeOptions?.lightMode, session.services.providerEnvironment,
            leanEditMode(session, session.services.provider.name)) &&
            response.toolCalls.some(call => editThenRunCommand(call, session.services.registry) !== undefined));
      },
      completedTool: result => { state.completedToolResults.push(result); },
    });
    try {
      for (;;) {
        const next = await withOneShotFastMode(() => loop.next(), String(session.conversationId));
        if (next.done) {
          if (next.value.reason === "continue_normal") {
            continuedFromFastMode = true;
            state.turnCount = next.value.modelCalls;
            fastUsage = next.value.usage;
            state.lastResponseUsage = next.value.lastResponseUsage;
            session.rolloutStore?.store.finishOneShotFastMode();
            fastCanonicalResponse = next.value.canonicalResponse;
            fastTransportFailure = next.value.transportFailure;
            const response = next.value.recoveryResponse;
            if (response) {
              state.assistantMessages = [assistantMessageFromResponse(response, false, session.services.provider.name)];
              state.toolUseBlocks = [];
              state.needsFollowUp = false;
              state.truncatedToolCallNames = response.finishReason === "length"
                ? [...(response.incompleteToolCalls ?? []), ...response.toolCalls].map(call => call.name)
                : undefined;
              state.cutReplyText = response.finishReason === "length" &&
                response.toolCalls.length === 0 && (response.incompleteToolCalls ?? []).length === 0
                ? state.assistantMessages[0]!.text : undefined;
              state.messages.push({ role: "assistant", content: response.content,
                ...(response.providerContextHistory !== undefined ? { providerContextHistory: response.providerContextHistory } : {}),
                ...(response.providerReasoningContent !== undefined ? { providerReasoningContent: response.providerReasoningContent } : {}),
                ...(response.providerReasoningProvenance !== undefined ? { providerReasoningProvenance: response.providerReasoningProvenance } : {}),
              });
              const carriedBefore = state.continuedReplyText ?? "";
              await postSampleRecovery(state, ctx, session, signal);
              if (state.transition === undefined) {
                throw new Error(response.finishReason === "length"
                  ? "The model repeatedly reached its output limit. Output recovery is exhausted; the task did not complete."
                  : state.assistantMessages.at(-1)?.text || `Model stopped with ${response.finishReason}`);
              }
              // Fast mode streamed nothing. Show the part recovery keeps for
              // the reply before its continuation streams after it, or the
              // reply that stopped here as a message of its own.
              const carried = (state.continuedReplyText ?? "").slice(carriedBefore.length);
              if (carried.length > 0) {
                session.emit({ id: session.nextInternalSubId(), msg: {
                  type: "agent_message_delta", payload: { delta: carried },
                } });
              }
              const ended = commitEndedReply(state, session);
              if (ended !== undefined) yield { type: "assistant_text", content: ended };
              // Recovery has already prepared the next input. Consume this
              // transition before entering the ordinary sampling loop.
              state.transition = undefined;
            }
            break;
          }
          emitTurnComplete(content);
          return next.value;
        }
        if (next.value.type === "turn_complete") content = next.value.content;
        yield next.value;
      }
    } finally { await withOneShotFastMode(() => loop.return({ reason: "cancelled" }), String(session.conversationId)); }
  }
  const turnQuerySource = sessionQuerySourceForTurn(session, opts.querySource);
  let persistedMessageCount =
    opts.initialHistoryPersistence === "persist_before_turn"
      ? 0
      : priorExisting.length;
  // GOAL #4b Stage 1 — resume-continuation. On resume the reconstructed
  // prefix arrives via `opts.history` (→ `priorFull`); we drop the synthetic
  // seed `user` that `buildInitialTurnState` appended (the real user message
  // is already inside the reconstructed prefix), anchor the persist cursor at
  // the checkpoint's count, and restore the resumable TurnState slice so
  // recovery caps / nudge counts / the derived budget hold their pre-crash
  // values instead of resetting. A checkpoint reserved for a model resample
  // restores its exact admission identity and any runtime-only retry prompt,
  // allowing an in-flight admission row to reattach after restart.
  if (opts.resume !== undefined) {
    state.messages = [...priorFull];
    const lastUserIndex = state.messages.findLastIndex((message) => message.role === "user");
    const completedToolResults = state.messages.slice(lastUserIndex + 1)
      .filter((message) => message.role === "tool").length;
    // The reconstructed prefix is already on disk → anchor the persist
    // cursor at its length so it is not re-persisted.
    persistedMessageCount = state.messages.length;
    // Pair any dangling tool_use (no persisted result) with a SYNTHETIC
    // tool result so the message thread is valid for the first resumed
    // sampling request — without ever re-dispatching the tool. Side-
    // effecting/interactive blocks get the conservative "may have already
    // executed; not retried" result (the on-chain-safety property);
    // read-only blocks get a note that re-invoking is safe. These synthetic
    // results ARE new content → persisted on the next syncSessionState so
    // reconstruction sees a fully-paired thread.
    for (const pairing of opts.resume.danglingPairings ?? []) {
      const content = resumedToolCallResultContent(pairing.toolName, pairing.halt);
      // The rollout must not receive a second result for one id. A durable
      // continuation never gets here with a closed call: resumeTurnFromCheckpoint
      // refuses it, because a pairing kept out of durable history would make
      // every later checkpoint hash a different history (#2603).
      const alreadyPersisted =
        session.rolloutStore?.liveToolCallResolved(pairing.callId) === true;
      state.messages.push({
        role: "tool",
        content,
        toolCallId: pairing.callId,
        toolName: pairing.toolName,
        ...(alreadyPersisted
          ? { runtimeOnly: { excludeFromDurableHistory: true } }
          : {}),
      });
    }
    state.messages.push({
      role: "developer",
      content: interruptedTurnNote(completedToolResults),
      runtimeOnly: { excludeFromDurableHistory: true },
    });
    restoreFromCheckpoint(state, opts.resume.restoreSlice);
    // The interrupted turn already placed its first request's reminders
    // before its prompt (the resumed ledger holds them). New ones follow the
    // newest history item, as the live turn's next request would have put
    // them, instead of moving into the history the provider has cached.
    state.attachmentsAnchoredForTurn = true;
    restoreModelSampleResumePrompt(state);
    // The request in flight at shutdown owns its original admission row.
    // A continuation is a new physical request, even when the old row is
    // held_unknown, so reserve its next identity before dispatch.
    advanceModelSampleOrdinal(state);
  }
  // Phase 4b eligibility is a per-turn decision; the checkpointed round
  // counter restored above keeps a resumed turn's verification loop bounded.
  state.completionGate = planCompletionGateForTurn({
    ctx,
    session,
    isRootHumanTurn: commons.rootHumanTurnText !== undefined,
    taskText: commons.rootHumanTurnText,
    exactOutput: opts.exactOutput,
    turnStartedAt: commons.turnStartedAt,
  });
  const rolloutPersistenceSuspended = (): boolean =>
    session.isRolloutPersistenceSuspended?.() === true;
  const rolloutPersistenceActive = (): boolean =>
    session.rolloutStore !== null &&
    session.rolloutStore !== undefined &&
    !rolloutPersistenceSuspended();
  /**
   * How much of `state.messages` an in-turn compaction may offer to the
   * durable transaction. With a live rollout that is the persist cursor:
   * exactly the messages canonical history already holds. Without one
   * (none mounted, or persistence suspended for a fork) nothing is canonical
   * and the cursor never moves, so the whole history is offered as before.
   */
  const compactionDurableCount = (): number =>
    rolloutPersistenceActive()
      ? Math.min(persistedMessageCount, state.messages.length)
      : state.messages.length;
  const onCompactionReplacedHistory = (durableCount: number): void => {
    state.reasoningCapPolicy = undefined;
    if (rolloutPersistenceActive()) persistedMessageCount = durableCount;
    // The replacement is already durable. Seal any unsent image turn carried
    // across a pre-request compact, then fsync a checkpoint for this exact
    // prefix before the compaction ladder can await its next tier.
    persistNewResponseItems();
    emitTurnCheckpoint("iteration", { force: true });
  };
  // The boundary of an automatic compaction is reported once: checkpoint the
  // turn after it, so a turn resumed after a crash does not report it again.
  const onCompactionReported = (): void => {
    emitTurnCheckpoint("iteration", { force: true });
  };
  const persistTurnRolloutBaseline = (): void => {
    if (rolloutPersistenceSuspended()) return;
    session.rolloutStore?.appendRollout({
      type: "turn_context",
      payload: resolvedReferenceContextItem,
    });
  };
  const pendingPersistedIdentities = new WeakSet<object>();
  const persistNewResponseItems = (): void => {
    if (rolloutPersistenceSuspended()) return;
    if (!session.rolloutStore) return;
    if (state.messages.length < persistedMessageCount) {
      persistedMessageCount = state.messages.length;
    }
    for (
      let messageIndex = persistedMessageCount;
      messageIndex < state.messages.length;
      messageIndex += 1
    ) {
      const sourceMessage = state.messages[messageIndex];
      if (sourceMessage === undefined) continue;
      const message = sealToolResultMessage(
        sourceMessage,
        session.conversationId,
      );
      state.messages[messageIndex] = message;
      if (excludeFromDurableHistory(message)) continue;
      // Own the integrity object so the queued durable projection can fill its
      // persisted-body identity without mutating the source message. Session
      // history and checkpoint captures retain this same identity object.
      const integrity = message.runtimeOnly?.toolResultIntegrity;
      const persistedIntegrity = integrity === undefined ? undefined : {
        ...integrity, original: { ...integrity.original }, persisted: { ...integrity.persisted },
      };
      const liveMessage = persistedIntegrity === undefined ? message : {
        ...message, runtimeOnly: { ...message.runtimeOnly, toolResultIntegrity: persistedIntegrity },
      };
      state.messages[messageIndex] = liveMessage;
      const store = session.rolloutStore;
      const queue = session.writeBehind;
      // The item ids issued for a response's calls precede the response in
      // the rollout: a resume that has the calls also sends their ids.
      const issuedIds = message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0
        ? functionCallItemIdsDeltaItem(promptCacheProvider(session), message.toolCalls!.map((call) => call.id))
        : undefined;
      if (queue?.deferring) {
        const resolve = captureDurableResponseItem(liveMessage);
        if (persistedIntegrity !== undefined) pendingPersistedIdentities.add(persistedIntegrity);
        queue.defer("response-item-redaction", () => {
          const durableItem = resolve();
          if (persistedIntegrity !== undefined && durableItem.toolResultIntegrity !== undefined) {
            persistedIntegrity.persisted = durableItem.toolResultIntegrity.persisted;
          }
          if (issuedIds !== undefined) store.appendRollout(issuedIds);
          store.appendRollout({ type: "response_item", payload: durableItem });
          if (persistedIntegrity !== undefined) pendingPersistedIdentities.delete(persistedIntegrity);
        });
      } else {
        const durableItem = llmMessageToDurableResponseItem(liveMessage);
        if (persistedIntegrity !== undefined && durableItem.toolResultIntegrity !== undefined) {
          persistedIntegrity.persisted = durableItem.toolResultIntegrity.persisted;
        }
        if (issuedIds !== undefined) store.appendRollout(issuedIds);
        store.appendRollout({ type: "response_item", payload: durableItem });
      }
    }
    persistedMessageCount = state.messages.length;
  };
  const syncSessionState = async (): Promise<void> => {
    persistNewResponseItems();
    // Bound in-memory tool-result retention AFTER full content has been
    // persisted to the durable rollout (above), and only across messages
    // that have already been persisted (`persistedMessageCount`). This keeps
    // the live `state.messages` — and the `sessionState.history` derived from
    // it below — from growing ~linearly with turn count, while leaving the
    // most-recent-N tool results full and the disk rollout untouched.
    // See session-history-memory fix above.
    boundInMemoryToolResultContent(
      state.messages,
      persistedMessageCount,
      state.messagesForQuery,
    );
    const durableHistory = state.messages
      .slice(durableHistoryStartIndex(state.messages))
      .filter((message) => !excludeFromDurableHistory(message));
    const autoCompactTokenLimit = getAutoCompactTokenLimit(ctx);
    const resolvedPersonality = resolveTurnPersonality(ctx);
    await session.state.with((sessionState) => {
      sessionState.history = durableHistory.map((message) => ({
        ...message,
        ...(Array.isArray(message.content)
          ? { content: message.content.map((part) => ({ ...part })) }
          : {}),
        ...(message.toolCalls !== undefined
          ? {
              toolCalls: message.toolCalls.map((toolCall) => ({ ...toolCall })),
            }
          : {}),
      }));
      sessionState.previousTurnSettings = {
        model: ctx.modelInfo.slug,
        ...(ctx.realtimeActive !== undefined
          ? { realtimeActive: ctx.realtimeActive }
          : {}),
        ...(resolvedPersonality !== undefined
          ? { personality: resolvedPersonality }
          : {}),
        ...(autoCompactTokenLimit !== undefined
          ? { autoCompactTokenLimit }
          : {}),
        ...(ctx.modelInfo.contextWindow !== undefined
          ? {
              contextWindow: ctx.modelInfo.contextWindow,
              modelInfo: {
                contextWindow: ctx.modelInfo.contextWindow,
                effectiveContextWindowPercent:
                  ctx.modelInfo.effectiveContextWindowPercent,
                ...(autoCompactTokenLimit !== undefined
                  ? { autoCompactTokenLimit }
                  : {}),
              },
            }
          : {}),
      };
      sessionState.referenceContextItem = resolvedReferenceContextItem;
    });
  };

  const syncAbortedSessionState = async (reason: TurnAbortReason | undefined): Promise<void> => {
    if (reason === "interrupted") {
      // A cancelled stream need not return an assistant message. Persist a
      // nonempty assistant boundary so the next prompt does not leave two
      // unanswered user requests, including after resume or in a child session.
      // Do this after draining tools, without replaying incomplete tool calls
      // or provider-specific reasoning from the cancelled sample.
      state.messages.push({
        role: "assistant",
        content: "[The user stopped this response before it finished. Do not continue the previous request unless the user asks you to.]",
      });
    }
    await syncSessionState();
  };

  // ── GOAL #4b Stage 1 — durable iteration checkpoint emit ──────────────
  // The checkpoint promotes the already-consistent CB-Iteration boundary
  // (assistant + all its tool results appended; message threading valid) to
  // a durable fsync. Emitting it via `session.emit` AFTER
  // persistNewResponseItems means the durable flush (turn_checkpoint ∈
  // DURABLE_EVENT_TYPES → flushBatch(true) → fsync) also flushes the
  // just-appended response_item batch, so the whole iteration becomes
  // durable atomically. NEVER snapshots history (reconstructed from the
  // rollout) — only the cursor + content hash + the resumable TurnState
  // slice (incl. the DERIVED taskBudgetRemaining, never a raw clock).
  const durableTurnsCfg = resolveDurableTurnsConfig(ctx.config);
  // Session-scoped: each message is projected and encoded once, and every
  // later checkpoint (in this turn or a later one) replays its record.
  const checkpointPrefix = checkpointPrefixTrackerFor(session);
  let checkpointSeq = opts.resume?.fromCheckpointSeq ?? 0;
  let iterationIndex = opts.resume?.fromIteration ?? 0;
  let lastCheckpointAtMs = 0;
  let checkpointedModelSampleOrdinal =
    opts.resume === undefined ? state.modelSampleOrdinal : state.modelSampleOrdinal - 1;
  const emitTurnCheckpoint = (
    boundary: "iteration" | "postAssistant",
    options: { readonly force?: boolean } = {},
  ): void => {
    if (oneShotFastModeActive(String(session.conversationId)) || !durableTurnsCfg.checkpointEnabled) return;
    if (rolloutPersistenceSuspended()) return;
    if (!session.rolloutStore) return;
    if (options.force !== true && durableTurnsCfg.checkpointMinIntervalMs > 0) {
      const now = Date.now();
      if (
        lastCheckpointAtMs !== 0 &&
        now - lastCheckpointAtMs < durableTurnsCfg.checkpointMinIntervalMs
      ) {
        return;
      }
      lastCheckpointAtMs = now;
    }
    checkpointSeq += 1;
    // Hash the DURABLE-HISTORY PROJECTION of the prefix — exactly the
    // `response_item` sequence reconstruction rebuilds — so the write-side
    // and read-side hashes align by construction. This drops the leading
    // seed `system` message (re-derived from instructions, never replayed)
    // and any runtime-only messages, mirroring `syncSessionState`'s
    // `durableHistory`. `persistedMessageCount` is the LENGTH of that
    // projection (== reconstructed history length), NOT a `state.messages`
    // index. Tool-result entries contribute their authenticated persisted-body
    // identity, so the hash still represents the exact durable body even after
    // the corresponding in-memory content has been bounded.
    // A deferred build captures live content before future compaction or
    // retention can change it. The private integrity identity is shared with
    // the earlier response-item job, which fills its persisted seal before
    // this FIFO checkpoint job.
    const deferring = session.writeBehind?.deferring === true && session.emitDeferred !== undefined;
    const prefix = checkpointPrefix.capture(
      state.messages
        .slice(durableHistoryStartIndex(state.messages))
        .filter((message) => !excludeFromDurableHistory(message)),
      { deferring, pendingIntegrity: (integrity) => pendingPersistedIdentities.has(integrity) },
    );
    const capturedIteration = iterationIndex;
    const capturedCheckpoint = checkpointSeq;
    const slice = toCheckpointSlice(state);
    const resumableState = deferring ? structuredClone(slice) : slice;
    const buildMsg = (): Extract<EventMsg, { type: "turn_checkpoint" }> => {
      const { prefixHash, persistedMessageCount } = prefix.build();
      return {
        type: "turn_checkpoint",
        payload: {
          turnId: ctx.subId,
          iterationIndex: capturedIteration,
          boundary,
          checkpointSeq: capturedCheckpoint,
          persistedMessageCount,
          prefixHash,
          checkpointVersion: DURABLE_CHECKPOINT_WRITE_VERSION,
          toolResultIntegrityVersion: 1,
          prefixHashVersion: 4,
          resumableState,
        },
      };
    };
    const envelope = { id: session.nextInternalSubId() };
    if (session.emitDeferred !== undefined) session.emitDeferred(envelope, buildMsg);
    else session.emit({ ...envelope, msg: buildMsg() });
  };

  // Per-turn guardian-denial counters reset at the top of every new
  // turn. We run it here, after `spawnTask` installed the new `ActiveTurn`
  // for `ctx.subId` and before any phase work that could record a
  // denial — so a previous turn's leftover counters or interrupt flag
  // cannot bleed into this turn's `isOpen(ctx.subId)` check below.
  session.services.guardianRejectionCircuitBreaker?.clearTurn(ctx.subId);

  if (!continuedFromFastMode) emitTurnStarted(resolvedReferenceContextItem);
  persistTurnRolloutBaseline();
  session.budgetTracker?.resetForTurn();

  // GOAL #4b Stage 1 — durable turn re-opened. Emit a fsync-durable
  // `turn_resumed` marker recording which checkpoint/iteration the drain
  // loop is re-entering at, plus any side-effecting dangling tools the
  // safe-by-default policy halted on (surfaced, NOT retried). This re-opens
  // the turn lifecycle so reconstruction sees an active turn again.
  if (opts.resume !== undefined) {
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "turn_resumed",
        payload: {
          turnId: ctx.subId,
          fromCheckpointSeq: opts.resume.fromCheckpointSeq,
          fromIteration: opts.resume.fromIteration,
          ...(opts.resume.haltedSideEffectingTools !== undefined &&
          opts.resume.haltedSideEffectingTools.length > 0
            ? {
                haltedSideEffectingTools: [
                  ...opts.resume.haltedSideEffectingTools,
                ],
              }
            : {}),
        },
      },
    });
    if (
      opts.resume.haltedSideEffectingTools !== undefined &&
      opts.resume.haltedSideEffectingTools.length > 0
    ) {
      for (const toolName of opts.resume.haltedSideEffectingTools) {
        session.emit({
          id: session.nextInternalSubId(),
          msg: {
            type: "warning",
            payload: {
              cause: "durable_resume_side_effect_halt",
              message: sideEffectHaltMessage(toolName),
            },
          },
        });
      }
    }
  }

  // T6 gap #119: emit the seed user message exactly once per runTurn
  // invocation. Continuation turns (needsFollowUp=true) stay inside the
  // same generator so this fires once per user-initiated turn, not per
  // phase iteration.
  if (opts.displayUserMessage !== null) {
    session.emit({
      id: seedUserMessageId ?? session.nextInternalSubId(),
      msg: {
        type: "user_message",
        payload: {
          message: opts.displayUserMessage ?? userContent,
          displayText:
            opts.displayUserMessage ?? userContentDisplayText(userContent),
          ...(Array.isArray(userContent)
            ? {
                images: userContent
                  .filter((part) => part.type === "image_url")
                  .map((part) => part.image_url.url),
              }
            : {}),
        },
      },
    });
  }
  persistNewResponseItems();
  if (
    opts.resume === undefined &&
    opts.userStopGenerationToRelease !== undefined &&
    opts.userStopGenerationToRelease === session.userStopGeneration &&
    session.stoppedByUserSinceLastPrompt
  ) {
    if (rolloutPersistenceSuspended() || session.rolloutStore === null) {
      throw new Error("Releasing a user stop requires a durable human instruction");
    }
    session.rolloutStore.flushDurable();
    session.clearUserStop();
  }
  if (opts.initialHistoryPersistence === "persist_before_turn") {
    if (rolloutPersistenceSuspended() || session.rolloutStore === null) {
      throw new Error(
        "initial invocation history requires an available durable rollout",
      );
    }
    // A managed child may execute tools immediately after its first provider
    // response.  Its authenticated policy/task/data seed therefore has to be
    // physically committed before compaction or provider dispatch can produce
    // any effect.  appendRollout alone only reaches the recorder's write
    // buffer; flushDurable is the fsync barrier that makes crash recovery safe.
    session.rolloutStore.flushDurable();
  }

  let usage: LLMUsage = fastUsage ?? {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    availability: "unknown",
    provenance: "synthetic",
  };
  let lastContent = "";
  const stepTrail = new StepLimitTrail();
  const taskBudget = taskBudgetOf(session);

  // Run pre-sampling compact before any phase runs. Returns
  // whether compaction happened. (No prewarmed client session exists
  // today, so there is nothing to reset on compaction.)
  // The fast loop can hand over an oversized request before any canonical
  // sample has established compaction pressure. Check that request before send.
  let handoverFitPending = continuedFromFastMode;
  let compactionRefusals = 0;
  let dispatchCalls = 0;
  let retryCompactionAt = 0;
  let requiredCompactionAttempted = false;
  // One proactive attempt per prepared dispatch. The re-prepared request is
  // admitted when it fits; it is not compacted a second time in that retry.
  let proactiveDispatchCompactionAttempted = false;
  const deferCompactionRefusal = (): void => {
    const compactionBackoffCalls = Math.min(20, 5 * 2 ** Math.min(compactionRefusals++, 2));
    retryCompactionAt = dispatchCalls + compactionBackoffCalls;
    // A fresh dispatch after backoff starts a new bounded ladder episode.
    state.compactionLadder = undefined;
    if (state.autoCompactTracking) state.autoCompactTracking = { ...state.autoCompactTracking, consecutiveFailures: 0 };
    session.emit({
      id: session.nextInternalSubId(),
      msg: {
        type: "warning",
        payload: {
          cause: "auto_compact_deferred",
          message: `Compaction could not safely reduce history. Retrying after ${compactionBackoffCalls} model calls while the next full request fits the context window.`,
        },
      },
    });
  };
  // Merge external opts.signal, the session-level abort, and the
  // task-local abort from `spawnTask`. `startTask` gives the running
  // task its own abort controller, which `abortAllTasks` trips; the
  // merged signal here is the child token every phase observes.
  const mergedSession = mergeSignals(
    opts.signal,
    session.abortController.signal,
  );
  const mergedTask = mergeSignals(
    mergedSession.signal,
    runningTask.abortController.signal,
  );
  const signal = mergedTask.signal;
  // Both merges register `abort` listeners on their input signals; the
  // first merge can leave a listener on the long-lived session signal.
  // Hand the disposers to the outer kernel's finally so they run on every
  // exit path (completed, aborted, error, abandoned generator).
  commons.signalCleanups.push(
    mergedSession.dispose,
    mergedTask.dispose,
  );
  // The deadline stop (#2503): a bounded failure, not a cancellation, so the
  // turn reports `turn_failed deadline_reached` and the print-mode CLI exits
  // with its own code instead of the one for an operator interrupt.
  const finishDeadlineReached = (error?: Error): {
    readonly terminal: Terminal;
    readonly event: PhaseEvent;
  } => {
    emitWarning(
      session.eventLog,
      session.nextInternalSubId(),
      DEADLINE_REACHED_CAUSE,
      DEADLINE_REACHED_MESSAGE,
    );
    emitTurnComplete(DEADLINE_REACHED_MESSAGE, "deadline_reached", error);
    return {
      terminal: { reason: "deadline_reached" },
      event: {
        type: "turn_complete",
        content: lastContent,
        usage,
        stopReason: "deadline_reached",
        ...(error !== undefined ? { error } : {}),
      },
    };
  };
  // A user stop or an expired deadline ends the turn once in-flight work is
  // drained and saved. Nothing outranks it, so it publishes right after those
  // waits.
  const finishStopped = async (
    error?: Error,
    abortReason?: TurnAbortReason,
  ): Promise<TurnEnding> => {
    state.reasoningCapPolicy = undefined;
    await drainInFlight(state, ctx, session);
    await syncAbortedSessionState(abortReason ?? (isDeadlineAbort(signal) ? undefined : turnSignalAbortReason(signal.reason)));
    if (abortReason === undefined && isDeadlineAbort(signal)) return finishDeadlineReached();
    emitTurnAborted(abortReason ?? turnSignalAbortReason(signal.reason));
    return {
      terminal: { reason: "cancelled" },
      event: {
        type: "turn_complete",
        content: lastContent,
        usage,
        stopReason: "cancelled",
        ...(error !== undefined ? { error } : {}),
      },
    };
  };
  const finishCancelledIfAborted = async (
    error?: Error,
    abortReason?: TurnAbortReason,
  ): Promise<TurnEnding | null> => (signal.aborted ? finishStopped(error, abortReason) : null);
  // A shell refusal that a yielded code-mode script met (see nested-stop.ts)
  // ends the turn as the bounded `exec_unavailable` stop, with the reason as
  // its last words, or the next turn would drop it. This saves the reason.
  const saveExecStopReason = async (explanation: string): Promise<void> => {
    await drainInFlight(state, ctx, session);
    recordBoundedStopExplanation(state, session, "exec_unavailable", explanation);
    lastContent = explanation;
    await syncSessionState();
  };
  const publishExecUnavailable = (): TurnEnding => {
    emitTurnComplete(lastContent, "exec_unavailable");
    return {
      terminal: { reason: "exec_unavailable" },
      event: { type: "turn_complete", content: lastContent, usage, stopReason: "exec_unavailable" },
    };
  };
  // The turn's terminal gate. Every exit calls it after its own finalization
  // waits, with the function that publishes its own terminal: a user stop or
  // an expired run deadline wins, then a pending refusal ends the turn as the
  // bounded `exec_unavailable` stop, then the exit's own terminal. The
  // effect-review stop keeps the rank #2501 gave it above the refusal. With no
  // refusal involved the exit ends exactly as it would without the gate.
  // An ending that outranks the one found so far does its waits (the stop's
  // drain and save, the refusal's reason) before the gate looks again; the
  // last look and the publication are one synchronous step, so a refusal or a
  // stop that comes later finds the terminal already published.
  const terminalGate = async (
    own: TurnStopReason,
    publishOwn: () => TurnEnding,
  ): Promise<TurnEnding> => {
    if (own === "cancelled" || own === "deadline_reached" || own === "effect_review_required") {
      return publishOwn();
    }
    let publish = publishOwn;
    // The refusal is this exit's own terminal: its reason is saved already.
    let refusalSaved = own === "exec_unavailable";
    for (;;) {
      if ((refusalSaved || hasCodeModeNestedStop(session)) && signal.aborted) return finishStopped();
      const explanation = refusalSaved ? undefined : takeCodeModeNestedStop(session);
      if (explanation === undefined) return publish();
      await saveExecStopReason(explanation);
      refusalSaved = true;
      publish = publishExecUnavailable;
    }
  };
  // A pending refusal ends the turn here, through the gate. Null when there is
  // none, or when a user stop or an expired deadline came first: nothing is
  // taken then, and the caller ends the turn as it would have.
  const finishPendingExecStop = async (): Promise<TurnEnding | null> => {
    const explanation = signal.aborted ? undefined : takeCodeModeNestedStop(session);
    if (explanation === undefined) return null;
    await saveExecStopReason(explanation);
    return terminalGate("exec_unavailable", publishExecUnavailable);
  };
  // The partial-result summary, published through the terminal gate after its
  // own waits, so a refusal that lands while it is saved is not lost.
  const finishTaskBudget = async (): Promise<TurnEnding> => {
    await drainInFlight(state, ctx, session);
    const partialText = state.assistantMessages.at(-1)?.text;
    if (partialText) lastContent = partialText;
    // The history already holds the earlier parts of a continued reply: its
    // copy of the summary restates only the last sample, as before.
    const keptContent = state.continuedReplyPart !== undefined && partialText
      ? taskBudget!.summary(state.continuedReplyPart) : undefined;
    lastContent = taskBudget!.summary(lastContent);
    state.messages.push({ role: "assistant", content: keptContent ?? lastContent });
    opts.assistantOutputSink?.reset();
    opts.assistantOutputSink?.writeCanonicalDelta(lastContent);
    session.emit({ id: session.nextInternalSubId(), msg: {
      type: "agent_message", payload: { message: lastContent },
    } });
    await syncSessionState();
    return terminalGate("task_budget", () => {
      emitTurnComplete(lastContent, "task_budget");
      return {
        terminal: { reason: "task_budget" },
        event: { type: "turn_complete", content: lastContent, usage, stopReason: "task_budget" },
      };
    });
  };
  // An exit found the task budget reached. A pending refusal ends the turn
  // first, before the checkpoint asks whether to go on (moot when the turn
  // ends anyway), as at the top of the loop where the stop precedes the budget
  // check; one that lands while the checkpoint waits ends it too. Null when the
  // checkpoint lets the turn go on.
  const finishReachedTaskBudget = async (): Promise<TurnEnding | null> => {
    const execStop = await finishPendingExecStop();
    if (execStop !== null) return execStop;
    if (await continueInteractiveTaskBudget(session, 0, signal)) return null;
    const lateExecStop = await finishPendingExecStop();
    if (lateExecStop !== null) return lateExecStop;
    return finishTaskBudget();
  };

  try {
    // A fast sample already consumed this prefix. Finish its response before
    // any compaction can replace the history its tool calls belong to.
    if (fastCanonicalResponse === undefined) {
      await runPreSamplingCompact(session, ctx, turnQuerySource, state, {
        onAdvisoryRefusal: deferCompactionRefusal,
        onDurableHistoryReplaced: onCompactionReplacedHistory,
        onCompactionReported: onCompactionReported,
      });
    }
  } catch (error) {
    const underlying = compactFailureError(error);
    if (signal.aborted) {
      await drainInFlight(state, ctx, session);
      await syncAbortedSessionState(turnSignalAbortReason(signal.reason));
      emitTurnAborted(turnSignalAbortReason(signal.reason));
      const terminal: Terminal = { reason: "cancelled" };
      yield {
        type: "turn_complete",
        content: "",
        usage: EMPTY_SYNTHETIC_USAGE,
        stopReason: "cancelled",
        error: underlying,
      };
      return terminal;
    }
    if (taskBudget?.reached) {
      const budgetStop = await finishReachedTaskBudget();
      if (budgetStop !== null) {
        yield budgetStop.event;
        return budgetStop.terminal;
      }
    }
    emitTurnWarning(
      session,
      PRE_SAMPLING_COMPACT_FAILED_CAUSE,
      underlying.message,
    );
    // Pre-compact failure ends the turn; the daemon session must stay
    // promptable.
    await syncSessionState();
    const endedCompactFailure = await terminalGate("compact_failed", () => {
      emitTurnComplete("", "compact_failed", underlying);
      return {
        terminal: { reason: "completed", error: underlying },
        event: compactFailedTurnComplete("", EMPTY_SYNTHETIC_USAGE, underlying),
      };
    });
    yield endedCompactFailure.event;
    return endedCompactFailure.terminal;
  }
  // Keep the deadline's existing start point after pre-request compaction.
  commons.signalCleanups.push(armRunDeadline(session, runningTask.abortController));
  let deadlineTurnReminderInjected = false;
  let backgroundEndReminderChecked = false;

  const stepReminders = new Set<number>();
  let emptyResponseRetryCount =
    state.modelSampleResumePrompt === "empty_response" ? 1 : 0;
  yield { type: "turn_start", turnIndex: 0 };

  // Behavioral backstop (goal #3): resolve the no-progress config once
  // per turn so the top-of-loop evaluate site and the post-tool record
  // site share an identical config object. Pure synchronous resolution.
  const behavioralCfg: BehavioralConfig = resolveBehavioralConfig();

  // The fast loop handed over a model call that failed in transport. That
  // attempt keeps its admission row (held unknown once dispatched) and its
  // task-budget charge, and it added nothing to history, so the resample
  // replays no tool. Like a standard-loop reconnect it spends one re-entry of
  // the shared recovery ladder, and as a new physical request it takes the
  // next sample identity, checkpointed before admission by the loop below:
  // admission refuses the failed attempt's terminal row, which ended such
  // runs as `execution admission deny: provider_call_failed_after_dispatch`.
  // The run deadline and the standard retry ladder apply from here on.
  if (fastTransportFailure !== undefined) {
    const reservation = await reserveRecoveryReentry(session, state, { triggerName: "reconnect" });
    if (reservation.kind !== "reserved") throw fastTransportFailure.error;
    advanceModelSampleOrdinal(state);
  }

  // The phase loop: the "while streaming & tools" outer loop.
  while (true) {
    const cancelledAtLoopStart = await finishCancelledIfAborted();
    if (cancelledAtLoopStart !== null) {
      yield cancelledAtLoopStart.event;
      return cancelledAtLoopStart.terminal;
    }

    // A shell refusal that a yielded code-mode script met after the last
    // check (once a Stop hook's request was written, or during a recovery or
    // a tool continuation) ends the turn here. The guards below would end it
    // another way (the iteration limit, a budget, a step-limit summary) and
    // the next turn would start without it. A user stop or an expired
    // deadline above still comes first.
    const reenteredExecStop = await finishPendingExecStop();
    if (reenteredExecStop !== null) {
      yield reenteredExecStop.event;
      return reenteredExecStop.terminal;
    }

    // Bound all verification samples, including tool continuations and recovery.
    // The old round counter advanced only on tool-free answers, so a single
    // gate prompt could launch an arbitrarily long investigation. An
    // exact-output request for the final answer itself counts too.
    if (state.completionGate !== undefined && state.completionGateRound > 0 &&
        (!state.completionGateSettled || state.completionGateFinalAnswerRequested)) {
      // Older checkpoints have only the round counter. Start conservatively
      // from the ordinal available there; new checkpoints preserve the allowance.
      state.completionGateSampleStart ??= Math.max(0, state.modelSampleOrdinal - COMPLETION_GATE_MAX_SAMPLES + 1);
      if (state.modelSampleOrdinal - state.completionGateSampleStart > COMPLETION_GATE_MAX_SAMPLES) {
        await drainInFlight(state, ctx, session);
        await syncSessionState();
        emitWarning(session.eventLog, session.nextInternalSubId(), "completion_gate_exhausted",
          "Completion verification reached its sample limit; the final result remains unverified.");
        // Exact output: the answer that existed before verification began is
        // still the caller's answer; an internal check that ran out of samples
        // does not turn the run into a failure.
        const held = state.completionGate.exactOutput === true
          ? state.completionGateHeldAnswer : undefined;
        if (held !== undefined) lastContent = held;
        const endedGate = await terminalGate(held !== undefined ? "completed" : "max_turns", () => {
          if (held !== undefined) {
            emitTurnComplete(lastContent);
            return { terminal: { reason: "completed" }, event: { type: "turn_complete", content: lastContent, usage, stopReason: "completed" } };
          }
          emitTurnComplete(lastContent, "max_turns");
          return { terminal: { reason: "max_turns" }, event: { type: "turn_complete", content: lastContent, usage, stopReason: "max_turns" } };
        });
        yield endedGate.event;
        return endedGate.terminal;
      }
    }

    taskBudgetOf(session); // Include durable usage from delegated work.
    if (taskBudget?.reached) {
      const budgetStop = await finishReachedTaskBudget();
      if (budgetStop !== null) {
        yield budgetStop.event;
        return budgetStop.terminal;
      }
    }
    const taskReminder = interactiveTaskBudget(session) && taskBudget?.maxCalls === undefined ? undefined : taskBudget?.reminder();
    if (taskReminder) state.messages.push(taskReminder);

    // Guardian-rejection circuit-breaker interrupt.
    // Detection-site writers call `recordDenial(turnId)` on the breaker
    // when a guardian review rejects an approval; the first crossing of
    // the consecutive-or-total threshold flips `interruptTriggered=true`
    // for that turn. We re-check here at the top of every phase
    // iteration so an interrupt raised during the just-finished
    // iteration's tool dispatch aborts the next iteration cleanly
    // instead of issuing another sampling request. The live writer is
    // `permissions/guardian/reviewer.ts`, reached from the tool approval
    // orchestrator when `approvalsReviewer` is `auto_review`.
    const breaker = session.services.guardianRejectionCircuitBreaker;
    if (breaker?.isOpen(ctx.subId) === true) {
      await drainInFlight(state, ctx, session);
      await syncSessionState();
      emitTurnAborted("guardian_breaker_open");
      // Propagate the interrupt through the task dispatcher so in-flight
      // tasks see their cancellation signal trip and pending approvals
      // clear under the active-turn lock.
      await session.abortTurnIfActive(ctx.subId, "interrupted");
      const terminal: Terminal = { reason: "cancelled" };
      yield {
        type: "turn_complete",
        content: lastContent,
        usage,
        stopReason: "cancelled",
      };
      return terminal;
    }

    const maxBudgetUsd = ctx.config.maxBudgetUsd;
    const totalCostUsd = session.services.costSidecar?.getTotalAccountingCostUsd?.() ?? session.services.costSidecar?.getTotalCostUsd();
    if (
      typeof maxBudgetUsd === "number" &&
      Number.isFinite(maxBudgetUsd) &&
      maxBudgetUsd > 0 &&
      typeof totalCostUsd === "number" &&
      Number.isFinite(totalCostUsd) &&
      totalCostUsd >= maxBudgetUsd
    ) {
      await drainInFlight(state, ctx, session);
      await syncSessionState();
      const endedCost = await terminalGate("max_budget_usd", () => {
        emitTurnComplete(lastContent, "max_budget_usd");
        return {
          terminal: { reason: "max_budget_usd" },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "max_budget_usd" },
        };
      });
      yield endedCost.event;
      return endedCost.terminal;
    }

    // A cross-provider allocation covers the final sample too. Reserve one
    // of its calls without widening the consented allocation.
    const maxTurns = Math.min(resolveMaxTurns(ctx),
      opts.stepLimitWrapup?.maxModelCalls !== undefined
        ? Math.max(0, opts.stepLimitWrapup.maxModelCalls - 1) : Infinity);
    if (state.turnCount > maxTurns) {
      await drainInFlight(state, ctx, session);
      if (opts.stepLimitWrapup !== undefined) {
        state.messages.push({ role: "user", content: STEP_LIMIT_WRAPUP_INSTRUCTION,
          runtimeOnly: { excludeFromDurableHistory: true } });
        await prepareAgenCTurnContext(state, ctx, session, turnQuerySource, signal);
        state.messagesForQuery = projectRetainedAttachments(
          state.messagesForQuery,
          getAttachmentTrackingState(session).retainedAttachments,
          session.permissionModeRegistry.current().mode,
        ).messages;
        projectSamplingImages(state, ctx, session, session.services.configStore!.current());
        const wrapupRequest = buildSamplingRequestContract(state, session, ctx, undefined, true);
        rememberSentContextImages(session, wrapupRequest.input, state.messages);
        const wrapped = await stepLimitWrapup({ session, ctx,
          request: wrapupRequest, signal,
          fallback: stepTrail.fallback(lastContent) });
        const cancelled = await finishCancelledIfAborted();
        if (cancelled !== null) {
          yield cancelled.event;
          return cancelled.terminal;
        }
        opts.assistantOutputSink?.reset();
        opts.assistantOutputSink?.writeCanonicalDelta(wrapped.text);
        lastContent = wrapped.text;
        if (wrapped.usage) usage = cumulativeUsage(usage, wrapped.usage);
        state.messages.push({ role: "assistant", content: lastContent });
        session.emit({ id: session.nextInternalSubId(), msg: {
          type: "agent_message", payload: { message: lastContent },
        } });
        yield { type: "assistant_text", content: lastContent };
      }
      await syncSessionState();
      // A refusal that lands after the top check, while the step-limit
      // summary is written or this exit waits, ends the turn as that stop: as
      // max_turns, a subagent's receipt would say it completed and the next
      // turn would drop the refusal. A summary already written stays in the
      // transcript, before the reason.
      const endedLimit = await terminalGate("max_turns", () => {
        emitTurnComplete(lastContent, "max_turns");
        return {
          terminal: { reason: "max_turns" },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "max_turns" },
        };
      });
      yield endedLimit.event;
      return endedLimit.terminal;
    }
    if (opts.stepLimitWrapup !== undefined && !stepReminders.has(state.turnCount)) {
      const reminder = stepLimitReminder(state.turnCount - 1, maxTurns);
      if (reminder) {
        state.messages.push(reminder);
        stepReminders.add(state.turnCount);
      }
    }

    // Background sessions that ended while no exec-family result followed
    // (the last turn ended first, or the model kept to other tools): one line
    // each at the start of the turn, runtime-only like the deadline reminder.
    if (!backgroundEndReminderChecked) {
      backgroundEndReminderChecked = true;
      const backgroundEnds = backgroundSessionEndReminder(session);
      if (backgroundEnds !== undefined) state.messages.push(backgroundEnds);
    }

    // Run deadline (#2503): tell the model its remaining budget once per
    // turn, and once per run when the reserve begins. Runtime-only messages:
    // they never reach durable history, and a resumed turn gets fresh ones.
    const runDeadline = runDeadlineOf(session);
    if (runDeadline !== undefined) {
      const remainingMs = deadlineRemainingMs(runDeadline);
      if (!deadlineTurnReminderInjected) {
        state.messages.push(deadlineTurnReminder(remainingMs, runDeadline.reserveMs));
        deadlineTurnReminderInjected = true;
      }
      if (
        remainingMs <= runDeadline.reserveMs &&
        claimDeadlineReserveAnnouncement(session)
      ) {
        state.messages.push(deadlineReserveReminder(remainingMs));
        emitWarning(
          session.eventLog,
          session.nextInternalSubId(),
          "deadline_reserve",
          `Deadline reserve entered: ${formatRemainingDuration(remainingMs)} remain; ` +
            "the model was told to restore its best verified state and finish.",
        );
      }
    }

    // Behavioral backstop (goal #3): the SECOND whole-turn backstop —
    // a result-aware, NON-BLOCKING watchdog for semantic non-termination
    // (every tool settles fine but the loop spins making no progress).
    // This evaluate is a synchronous read of already-collected state; it
    // shares the identical clean-finalize path as the `max_turns` arm two
    // arms above. The Tier-2 observer inbox is polled here (never
    // awaited). A `warn` injects a one-shot nudge and continues; a
    // `terminate` finalizes the turn with the honest `no_progress`
    // terminal — never a fabricated success.
    const observerTrip = state.behavioralObserverTrip;
    const decision =
      behavioralCfg.enabled && observerTrip !== undefined
        ? ({ kind: "terminate", trip: observerTrip } as const)
        : evaluateBehavioralBackstop(
            state,
            usage,
            turnStartedAt,
            behavioralCfg,
          );

    if (decision.kind === "warn") {
      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "warning",
          payload: {
            cause: "no_progress_warning",
            message: decision.detail,
          },
        },
      });
      if (
        decision.injectNudge &&
        !state.behavioralNudgeIssued &&
        decision.nudgeText !== undefined
      ) {
        state.messages.push({
          role: "user",
          content: `<system-reminder>${decision.nudgeText}</system-reminder>`,
        });
        state.behavioralNudgeIssued = true;
      }
      // fall through — loop continues (Wink course-correction)
    } else if (decision.kind === "terminate") {
      const explanation = decision.trip.userMessage; // honest, specific cause
      state.messages.push({ role: "assistant", content: explanation });
      lastContent = explanation;

      session.emit({
        id: session.nextInternalSubId(),
        msg: {
          type: "warning",
          payload: {
            cause: "no_progress_detected",
            message: decision.trip.detail,
          },
        },
      });

      await drainInFlight(state, ctx, session); // pair orphan tool_use → tool_result
      await syncSessionState(); // persist history + rollout
      const endedBackstop = await terminalGate("no_progress", () => {
        emitTurnComplete(lastContent, "no_progress");
        return {
          terminal: { reason: "no_progress" },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "no_progress" },
        };
      });
      yield endedBackstop.event;
      return endedBackstop.terminal;
    }

    // I-13: pending provider switch — complete this turn cleanly so
    // the next turn's pre-sampling compact considers the new model.
    if (session.pendingProviderSwitch) {
      await drainInFlight(state, ctx, session);
      await syncSessionState();
      const endedSwitch = await terminalGate("completed", () => {
        emitTurnComplete(lastContent);
        return {
          terminal: { reason: "completed" },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "completed" },
        };
      });
      yield endedSwitch.event;
      return endedSwitch.terminal;
    }

    resetIterationFields(state);

    // A deliberate re-sample needs a durable identity before admission is
    // acquired. The checkpoint event is the fsync barrier for both the
    // response prefix and the next ordinal; interval throttling cannot defer
    // this correctness boundary.
    if (state.modelSampleOrdinal !== checkpointedModelSampleOrdinal) {
      persistNewResponseItems();
      emitTurnCheckpoint("iteration", { force: true });
      checkpointedModelSampleOrdinal = state.modelSampleOrdinal;
    }

    // Sampling request: phases 1-4.
    const pending: PhaseEvent[] = [];
    // Hoisted so the mid-turn compaction check after the try/catch can
    // read the just-returned model_needs_follow_up signal from
    // `SamplingRequestResult` right before the
    // `token_limit_reached && needs_follow_up` check.
    try {
      const consumedCorrection = currentTextToolCallCorrectionPrompt(state);
      const consumeFastResponse = async (): Promise<SamplingRequestResult> => {
        const response = fastCanonicalResponse!;
        fastCanonicalResponse = undefined;
        const assistant = assistantMessageFromResponse(response, false, session.services.provider.name);
        state.assistantMessages = [assistant];
        state.toolUseBlocks = parseToolUseBlocks([...assistant.toolCalls]);
        state.needsFollowUp = state.toolUseBlocks.length > 0;
        state.lastResponseUsage = response.usage;
        state.reasoningOnlyRecoveryPending = undefined;
        state.messages.push({ role: "assistant", content: response.content,
          ...(assistant.toolCalls.length ? { toolCalls: [...assistant.toolCalls] } : {}),
          ...(response.providerContextHistory !== undefined ? { providerContextHistory: response.providerContextHistory } : {}),
          ...(response.providerReasoningContent !== undefined ? { providerReasoningContent: response.providerReasoningContent } : {}),
          ...(response.providerReasoningProvenance !== undefined ? { providerReasoningProvenance: response.providerReasoningProvenance } : {}),
        });
        if (assistant.text) session.emit({ id: session.nextInternalSubId(), msg: {
          type: "agent_message", payload: { message: assistant.text },
        } });
        return finishSamplingRequest(state, ctx, session, signal, pending);
      };
      const result = fastCanonicalResponse ? await consumeFastResponse() : await runSamplingRequest(
        state,
        ctx,
        session,
        signal,
        pending,
        turnQuerySource,
        opts.assistantOutputSink,
        async (request) => {
          const requestedModel = state.pendingAdmissionFallback?.toModel ??
            skillInvocationRequestModel(session, ctx) ??
            session.config?.model ?? ctx.config.model ?? ctx.modelInfo.slug;
          // A final refusal no compaction tier can overcome: the candidate
          // cannot fit, or only the live request and newest results remain.
          let structuralDecline: StructuralCompactionDecline | undefined;
          const compactPreparedRequest = async (mandatory: boolean): Promise<boolean> => {
            try {
              return await runAutoCompact(
                session, ctx, "before_last_user_message", "context_limit", "in_turn", state,
                {
                  querySource: turnQuerySource,
                  durableMessageCount: compactionDurableCount(),
                  onDurableHistoryReplaced: onCompactionReplacedHistory,
                  onCompactionReported: onCompactionReported,
                  ...(mandatory ? {} : { onAdvisoryRefusal: deferCompactionRefusal }),
                  onStructuralDecline: (decline) => { structuralDecline = decline; },
                  propagateErrors: true,
                },
              );
            } catch (error) {
              throw new PreparedCompactionFailure(compactFailureError(error));
            }
          };
          let pressure: Promise<PreparedRequestContextPressure> | undefined;
          const requestPressure = () => pressure ??= preparedRequestContextPressure(
            request, session, ctx, signal, requestedModel,
          );
          /*
           * The last reduction, after compaction did what it could: shorten
           * this request's tool results (earlier ones first, then the newest)
           * so it fits with room for the reply. The turn ends only when even
           * the shortest form cannot fit; history keeps every exact result.
           */
          const fitOrFail = async (current: PreparedRequestContextPressure): Promise<StreamModelRequestContract> => {
            const fitted = await fitPreparedRequestToContext({
              request, pressure: current, session, ctx, signal, requestedModel,
            });
            if (structuralDecline !== undefined) {
              emitStructuralCompactionDecline(session, structuralDecline, fitted.kind === "fitted");
            }
            if (fitted.kind === "too_small") {
              throw new DeferredCompactionError(contextTooSmallMessage(
                fitted.pressure, turnAdviceReader(session),
              ));
            }
            // The shortened request is dispatched as is; the next sample makes
            // a fresh compaction decision over the history it then holds.
            handoverFitPending = false;
            retryCompactionAt = 0;
            requiredCompactionAttempted = false;
            proactiveDispatchCompactionAttempted = false;
            emitContextFitNotice(session, fitted, current);
            dispatchCalls += 1;
            return fitted.request;
          };
          // Every physical model dispatch measures the assembled request,
          // including the first sample, native counts, images and fresh tools.
          const measuredPressure = await requestPressure();
          const handoverFitOnly = handoverFitPending;
          handoverFitPending = false;
          const backingOff = dispatchCalls < retryCompactionAt;
          const admitUnchanged = (): true => { dispatchCalls += 1; return true; };
          if (proactiveDispatchCompactionAttempted || requiredCompactionAttempted) {
            // A successful shrink may fall below the proactive threshold
            // while admission's calibrated or native count still cannot fit.
            // Every re-prepared request must pass the same hard fit check.
            proactiveDispatchCompactionAttempted = false;
            requiredCompactionAttempted = false;
            retryCompactionAt = 0;
            compactionRefusals = 0;
            const current = await requestPressure();
            return current.fits ? admitUnchanged() : fitOrFail(current);
          }
          const autoCompactLimit = getPreSamplingAutoCompactTokenLimit(ctx);
          /*
           * The post-tool gate measures the query that was just sent. Tool
           * results appended after that snapshot can push the next prepared
           * request past the proactive threshold — and past the window —
           * before that gate runs again. On a provider without a native
           * tokenizer the conservative-fallback estimate is already the
           * number admission will refuse on, so compact from it while the
           * request is still unsent (#2520). Check the first sample and every
           * later physical dispatch, including provider-native token counts.
           */
          const preparedOverThreshold =
            !backingOff && !handoverFitOnly &&
            autoCompactLimit !== undefined &&
            // Admission learns conservative fallback calibration from prior
            // provider usage. Keep that scoped factor on the proactive path
            // too; the synchronous estimate omits it.
            measuredPressure.inputTokens >= autoCompactLimit;
          if (preparedOverThreshold) {
            proactiveDispatchCompactionAttempted = true;
            persistNewResponseItems();
            const compacted = await compactPreparedRequest(false);
            // A rejected summary can still have reported provider usage and
            // raised this conversation's calibration. Recount before deciding
            // whether the unchanged request fits after a refusal.
            pressure = undefined;
            if (compacted) {
              retryCompactionAt = 0;
              compactionRefusals = 0;
              session.bindProviderConversation();
              return false;
            }
            proactiveDispatchCompactionAttempted = false;
            if (structuralDecline === undefined && dispatchCalls >= retryCompactionAt) {
              // A disabled gate or missing owner is not an exhausted attempt.
              throw new DeferredCompactionError(
                "The conversation is too large for the next reply. " +
                  contextFullAdvice(turnAdviceReader(session), "short"),
              );
            }
            const current = await requestPressure();
            if (current.fits) {
              if (structuralDecline !== undefined) {
                emitStructuralCompactionDecline(session, structuralDecline, true);
                if (dispatchCalls >= retryCompactionAt) deferCompactionRefusal();
              }
              return admitUnchanged();
            }
            if (structuralDecline !== undefined) return fitOrFail(current);
          }
          // Backoff and handover never bypass the hard window, even below
          // the threshold. Recount after refusals can include new calibration.
          if ((await requestPressure()).fits) {
            requiredCompactionAttempted = false;
            proactiveDispatchCompactionAttempted = false;
            return admitUnchanged();
          }
          requiredCompactionAttempted = true;
          persistNewResponseItems();
          const compacted = await compactPreparedRequest(true);
          if (!compacted) {
            if (structuralDecline === undefined) {
              throw new DeferredCompactionError(
                "The conversation is too large for the next reply. " +
                  contextFullAdvice(turnAdviceReader(session), "short"),
              );
            }
            // The fit re-measures every shortened request; this count only
            // sizes the first cut.
            return fitOrFail(await requestPressure());
          }
          session.bindProviderConversation();
          return false;
        },
        () => {
          advanceModelSampleOrdinal(state);
          persistNewResponseItems();
          emitTurnCheckpoint("iteration", { force: true });
          checkpointedModelSampleOrdinal = state.modelSampleOrdinal;
        },
        opts.childRoutingOwnsRetries,
        () => {
          persistNewResponseItems();
          emitTurnCheckpoint("iteration", { force: true });
        },
        commons.recordTransportFailure,
      );
      for (const ev of pending) {
        yield ev;
      }
      // D1 fix: accumulate real provider usage returned from the
      // sampling request so the terminal turn_complete event carries
      // cumulative token consumption across continuation iterations.
      usage = cumulativeUsage(usage, result.usage);
      // Preserve visible text before a recovery transition resets sample state.
      if (result.assistantText.length > 0) lastContent = result.assistantText;
      if (result.assistantText.trim().length > 0 && state.toolUseBlocks.length === 0 &&
          state.transition === undefined && result.terminal === undefined) commons.recordFinalAnswer();
      const removedCorrectionIndex = clearTextToolCallCorrectionPrompt(state, consumedCorrection);
      if (removedCorrectionIndex !== undefined && removedCorrectionIndex < persistedMessageCount) {
        persistedMessageCount -= 1;
      }
      // A sample that came back is forward progress. The recovery re-entry
      // cap exists to stop a turn that keeps failing without getting
      // anywhere; it was never brought back down, so five transient
      // reconnects spread over a long turn ended it as if it had looped.
      resetRecoveryReentriesAfterProgress(state);
      if (result.terminal) {
        // The last admitted response may contain useful partial work even when
        // its output recovery cannot fit another call in the task allocation.
        if (result.assistantText.length > 0) {
          lastContent = result.assistantText;
        }
        if (taskBudget?.reached) {
          const budgetStop = await finishReachedTaskBudget();
          if (budgetStop !== null) {
            yield budgetStop.event;
            return budgetStop.terminal;
          }
        }
        await syncSessionState();
        // A refusal that a yielded script met while this response was written
        // or saved ends the turn as that stop instead of the response's own
        // terminal.
        const sampledTerminal = result.terminal;
        const endedTerminal = await terminalGate(terminalToStopReason(sampledTerminal.reason), () => {
          emitTurnComplete(
            lastContent,
            terminalToStopReason(sampledTerminal.reason),
            sampledTerminal.error,
          );
          return {
            terminal: sampledTerminal,
            event: {
              type: "turn_complete",
              content: lastContent,
              usage,
              stopReason: terminalToStopReason(sampledTerminal.reason),
            },
          };
        });
        yield endedTerminal.event;
        return endedTerminal.terminal;
      }
      clearReasoningCapPolicyForTransition(state);
      state.modelSampleResumePrompt = undefined;
      advanceModelSampleOrdinal(state);
      if (state.transition?.reason === "continuation_nudge") {
        state.modelSampleResumePrompt = "continuation_nudge";
      } else if (state.transition?.reason === "text_tool_call_correction") {
        state.modelSampleResumePrompt = "text_tool_call_correction";
      }
    } catch (error) {
      state.reasoningCapPolicy = undefined;
      await drainInFlight(state, ctx, session);
      for (const ev of pending) {
        yield ev;
      }
      const sme = error instanceof StreamModelError ? error : undefined;
      const underlying =
        (sme?.cause instanceof Error ? sme.cause : undefined) ??
        (error instanceof Error ? error : new Error(String(error)));
      if (signal.aborted || underlying instanceof RunDeadlineReachedError) {
        // T6 gap #119: cancelled-with-error still gets `turn_aborted`
        // so rollout reconstruction sees a closed turn boundary.
        await syncAbortedSessionState(isDeadlineAbort(signal) || underlying instanceof RunDeadlineReachedError
          ? undefined : turnSignalAbortReason(signal.reason));
        if (isDeadlineAbort(signal) || underlying instanceof RunDeadlineReachedError) {
          const stopped = finishDeadlineReached(underlying);
          yield stopped.event;
          return stopped.terminal;
        }
        emitTurnAborted(turnSignalAbortReason(signal.reason));
        const terminal: Terminal = { reason: "cancelled" };
        yield {
          type: "turn_complete",
          content: lastContent,
          usage,
          stopReason: "cancelled",
          error: underlying,
        };
        return terminal;
      }
      if (taskBudget?.reached) {
        const budgetStop = await finishReachedTaskBudget();
        if (budgetStop !== null) {
          yield budgetStop.event;
          return budgetStop.terminal;
        }
      }
      // A refusal that a yielded script met before or while this failure is
      // saved ends the turn as that stop instead. A compaction failure that
      // leaves history needing reconstruction is still raised below; that
      // outcome is not replaced.
      const unrecoverableCompaction = underlying instanceof PreparedCompactionFailure &&
        (underlying.original instanceof CompactionTransactionError ||
          underlying.original instanceof CompactionReconstructionRequiredError);
      if (underlying instanceof DeferredCompactionError) {
        const compactionError = underlying instanceof PreparedCompactionFailure
          ? underlying.original : underlying;
        emitTurnWarning(session, MID_TURN_COMPACT_FAILED_CAUSE,
          `mid_turn_compact_skipped: ${compactionError.message}`);
        await syncSessionState();
        const publishCompactFailed = (): TurnEnding => {
          emitTurnComplete(lastContent, "compact_failed", compactionError);
          return {
            terminal: { reason: "completed", error: compactionError },
            event: compactFailedTurnComplete(lastContent, usage, compactionError),
          };
        };
        const endedCompaction = unrecoverableCompaction
          ? publishCompactFailed()
          : await terminalGate("compact_failed", publishCompactFailed);
        yield endedCompaction.event;
        if (unrecoverableCompaction) throw compactionError;
        return endedCompaction.terminal;
      }
      await syncSessionState();
      const endedFailure = await terminalGate("error", () => {
        emitTurnFailed(
          underlying instanceof Error && underlying.message.trim().length > 0
            ? underlying.message
            : "turn failed",
          underlying instanceof StreamProgressError ? underlying.reason : undefined,
          underlying,
        );
        return {
          terminal: { reason: "model_error", error: underlying },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "error", error: underlying },
        };
      });
      yield endedFailure.event;
      return endedFailure.terminal;
    }

    const cancelledAfterSampling = await finishCancelledIfAborted();
    if (cancelledAfterSampling !== null) {
      yield cancelledAfterSampling.event;
      return cancelledAfterSampling.terminal;
    }

    // Finish only after tool blocks from the admitted response are dispatched.
    // Pending blocks are handled below, before the post-tool budget check.
    // A refusal that a yielded script met while this answer was written ends
    // the turn as that stop; the budget's ending would drop it.
    if (taskBudget?.reached && state.toolUseBlocks.length === 0) {
      const budgetStop = await finishReachedTaskBudget();
      if (budgetStop !== null) {
        yield budgetStop.event;
        return budgetStop.terminal;
      }
    }

    // Recovery re-entry? postSampleRecovery or continuationNudge may
    // have set state.transition — all 8 reasons route to PrepareContext
    // per PhaseTransition table.
    if (state.transition !== undefined) {
      if (
        state.transition.reason === "model_fallback" &&
        session.pendingProviderSwitch !== null &&
        typeof sessionOwner.consumePendingProviderSwitch === "function"
      ) {
        await sessionOwner.consumePendingProviderSwitch();
      }
      clearReasoningCapPolicyForTransition(state);
      state.transition = undefined;
      continue;
    }

    // Proactive compaction is owned by the next fully prepared request.
    // History and the previous sample omit fresh tools and provider image/
    // output projection, so they cannot supply the authoritative gate tuple.

    const lastAssistant = state.assistantMessages.at(-1);
    const assistantText = lastAssistant?.text ?? "";
    const hasAssistantText = assistantText.trim().length > 0;
    if (hasAssistantText) lastContent = assistantText;
    // No tool calls + no transition → commit + terminate.
    if (!state.needsFollowUp && state.toolUseBlocks.length === 0) {
      // Reasoning providers can occasionally complete a response after
      // emitting only a reasoning-summary block and no assistant output. A
      // successful empty turn is indistinguishable from a hung terminal to a
      // user. Retry under normal admission/cost accounting with an ephemeral
      // nudge: once, immediately, when a user is attached; through the
      // bounded backoff ladder when nobody is (#2502). The bound keeps a
      // broken provider from creating an unbounded sampling loop. The retry
      // happens before commit(), so it never consumes a maxTurns iteration.
      if (
        !hasAssistantText &&
        emptyResponseRetryCount < emptyResponseRetryLimit(session)
      ) {
        emptyResponseRetryCount += 1;
        const unattended = sessionIsUnattended(session);
        const delayMs = unattended
          ? (emptyResponseRetryDelays()[emptyResponseRetryCount - 1] ?? 0)
          : 0;
        const rebind = emptyResponseRetryCount >= 2;
        emitWarning(
          session.eventLog,
          session.nextInternalSubId(),
          EMPTY_RESPONSE_RETRY_CAUSE,
          `The model returned no assistant output; retry ${emptyResponseRetryCount}/` +
            `${emptyResponseRetryLimit(session)}` +
            (delayMs > 0 ? ` in ${Math.round(delayMs / 1000)} s` : "") +
            (rebind ? " with a fresh provider conversation" : ""),
        );
        // Rebinding the same conversation id alone keeps the stale continuation
        // (last request, response id and output); reset it so the retry does
        // not resume a stuck server-side continuation.
        if (rebind) session.resetProviderIncrementalState();
        // An abort during the wait is picked up at the loop head, which ends
        // the turn as cancelled rather than sampling again.
        if (delayMs > 0) await abortableSleep(delayMs, signal);
        if (!signal.aborted) {
          injectEmptyResponseRetryMessage(state);
          state.modelSampleResumePrompt = "empty_response";
        }
        continue;
      }
      // Exact output: the completion gate settled on the answer it held while
      // its checklist rounds ran, so the turn ends with those exact bytes. A
      // reply to its request for the final answer is that answer as sampled.
      if (state.completionGateFinalAnswer !== undefined) {
        lastContent = state.completionGateFinalAnswer;
        state.completionGateFinalAnswer = undefined;
      }
      state.completionGateFinalAnswerRequested = false;
      // A shell refusal inside a code-mode script that yielded earlier can
      // arrive while this answer was sampled or while a Stop hook runs, with
      // no tool batch left to take it. The turn ends as that stop rather than
      // as a completed answer (the next turn would otherwise start without
      // it). commit looks for it once the hooks have answered, so a hook
      // cannot send the turn back to work and its request stays out of the
      // history.
      await commit(state, ctx, session, signal, {
        querySource: turnQuerySource,
        boundedStop: () => hasCodeModeNestedStop(session),
      });
      await syncSessionState();
      // commit may set a stop-hook transition (I-17). If so, re-enter: the
      // hook answered before any refusal. A refusal that came after it is
      // taken at the top of the loop, before anything else can end the turn.
      if (state.transition !== undefined) {
        clearReasoningCapPolicyForTransition(state);
        state.transition = undefined;
        continue;
      }
      const stopReason =
        hasAssistantText ? "completed" : "empty_response";
      launchTerminalPostSampling(state, session, ctx, turnQuerySource, signal);
      const endedAnswer = await terminalGate(stopReason, () => {
        if (stopReason === "empty_response") {
          lastContent = emptyResponseExhaustedMessage(emptyResponseRetryCount);
        }
        emitTurnComplete(lastContent, stopReason);
        return {
          terminal: { reason: "completed" },
          event: { type: "turn_complete", content: lastContent, usage, stopReason },
        };
      });
      yield endedAnswer.event;
      return endedAnswer.terminal;
    }

    // GOAL #4b Stage 1 — CB-PostAssistant durable checkpoint. The assistant
    // message (with pending tool_use blocks) is consistent and nothing has
    // dispatched yet. Persisting the assistant message here + fsyncing the
    // checkpoint means a crash DURING tool dispatch resumes from a prefix
    // where the pending tool_use blocks are DANGLING — at which point the
    // safe-by-default side-effect policy halts on any side-effecting tool
    // (never silently re-firing it) and re-runs only read-only ones. This is
    // the boundary that makes the no-double-side-effect invariant
    // load-bearing. It does NOT advance `iterationIndex` (the iteration
    // hasn't completed); on resume the loop re-issues a fresh request after
    // resolving the dangling blocks.
    if (
      lastAssistant &&
      state.toolUseBlocks.length > 0 &&
      durableTurnsCfg.checkpointEnabled
    ) {
      persistNewResponseItems();
      emitTurnCheckpoint("postAssistant");
    }

    // Phase 5 — execute tools. Emit tool_call / tool_result events
    // around the dispatch.
    if (lastAssistant && lastAssistant.toolCalls.length > 0) {
      for (const toolCall of lastAssistant.toolCalls) {
        stepTrail.record(toolCall);
        const event: PhaseEvent = { type: "tool_call", toolCall };
        yield event;
      }
    }
    const sleepRan = state.toolUseBlocks.some(
      (block) => block.name === SLEEP_TOOL_NAME,
    );
    session.writeBehind?.finish();
    await executeTools(state, ctx, session, signal);
    const cancelledAfterTools = await finishCancelledIfAborted();
    if (cancelledAfterTools !== null) {
      yield cancelledAfterTools.event;
      return cancelledAfterTools.terminal;
    }
    if (lastAssistant) {
      const completedByCallId = new Map(
        state.completedToolResults.map((record) => [record.callId, record]),
      );
      // Behavioral backstop (goal #3): record this real model-action step
      // where the action and its result are co-resident. This site is
      // PAST every recovery/compaction `continue` arm above, so recovery
      // re-entries and compaction iterations are never recorded — a
      // structural false-positive guard for free. Synchronous mutation
      // of TurnState fields; no await, no I/O.
      recordBehavioralStep(
        state,
        lastAssistant,
        completedByCallId,
        behavioralCfg,
      );
      // Index user records by their tool-call id rather than by position:
      // results return in completion order (not toolCalls order), attachment
      // records (no toolCallId) are appended onto `toolResults` after the tool
      // results, and synthetic-recovery skips can make `toolResults` shorter
      // than `toolCalls`. Positional lookup therefore mis-pairs calls and
      // drops the tail, even though the content lives in `completedByCallId`.
      const userRecByCallId = new Map(
        state.toolResults
          .filter(
            (record): record is typeof record & { toolCallId: string } =>
              "toolCallId" in record && typeof record.toolCallId === "string",
          )
          .map((record) => [record.toolCallId, record] as const),
      );
      for (let i = 0; i < lastAssistant.toolCalls.length; i += 1) {
        const call = lastAssistant.toolCalls[i];
        if (!call) continue;
        const completed = completedByCallId.get(call.id);
        const userRec = userRecByCallId.get(call.id);
        if (!completed && !userRec) continue;
        yield {
          type: "tool_result",
          toolCall: call,
          result: {
            content:
              completed?.content ??
              (typeof userRec?.content === "string" ? userRec.content : ""),
            isError: completed?.isError ?? false,
            ...(completed?.metadata !== undefined
              ? { metadata: completed.metadata }
              : {}),
          },
        };
      }
    }
    const mcpFilesystemApprovalFailure = state.completedToolResults.find(
      (result) => result.isError === true && typeof result.metadata?.mcpFilesystemApprovalRequired === "string",
    );
    if (mcpFilesystemApprovalFailure !== undefined) {
      // This is missing trusted configuration, not a model-repairable tool
      // error. Stop before completion gates or equivalent calls can retry it.
      lastContent = mcpFilesystemApprovalFailure.metadata!.mcpFilesystemApprovalRequired as string;
      const error = new Error(lastContent);
      state.messages.push({ role: "assistant", content: lastContent });
      await syncSessionState();
      const endedApproval = await terminalGate("error", () => {
        emitTurnComplete(lastContent, "error", error);
        return {
          terminal: { reason: "aborted_tools", error },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "error", error },
        };
      });
      yield endedApproval.event;
      return endedApproval.terminal;
    }
    const workflowApprovalFailure = isWorkflowApprovalSession(session)
      ? state.completedToolResults
          // A person's denial ends the turn as their stop, below, in a
          // workflow too. Only an automatic refusal is a workflow failure.
          .filter((result) => result.isError === true && result.metadata?.approvalDenied !== true)
          .map((result) => workflowApprovalFailureFromMetadata(result.metadata?.approvalFailure))
          .find((failure) => failure !== undefined)
      : undefined;
    if (workflowApprovalFailure !== undefined) {
      lastContent = workflowApprovalFailure.message;
      state.messages.push({ role: "assistant", content: lastContent });
      await syncSessionState();
      const endedWorkflow = await terminalGate("error", () => {
        emitTurnComplete(lastContent, "error", workflowApprovalFailure);
        return {
          terminal: { reason: "aborted_tools", error: workflowApprovalFailure },
          event: { type: "turn_complete", content: lastContent, usage, stopReason: "error", error: workflowApprovalFailure },
        };
      });
      yield endedWorkflow.event;
      return endedWorkflow.terminal;
    }
    if (state.preventContinuation) {
      state.toolUseBlocks = [];
      const approvalDeniedTools = state.completedToolResults.filter(
        (result) => result.isError === true && result.metadata?.approvalDenied === true,
      );
      if (approvalDeniedTools.length > 0) {
        session.markStoppedByUser();
        lastContent = approvalDeniedExplanation(approvalDeniedTools);
        const reasons = [...new Set(approvalDeniedTools.flatMap((result) => {
          const failure = result.metadata?.approvalFailure;
          if (typeof failure !== "object" || failure === null || !("reason" in failure)) return [];
          return typeof failure.reason === "string" && failure.reason.trim().length > 0 ? [failure.reason] : [];
        }))];
        if (reasons.length > 0) lastContent += ` ${reasons.join("\n")}`;
        // A denial the user made is their decision, not a failure: the turn
        // stops the way a user Stop does (the session already holds as
        // stopped by the user) and waits for the next prompt. A call denied
        // before execution never ran, nor did one the sandbox refused before
        // it ran; a denied unsandboxed retry of a call that started inside
        // the sandbox keeps that attempt's effect records. The stable reason
        // lets clients say what was denied instead of "errored".
        const error = new Error(lastContent);
        state.messages.push({ role: "assistant", content: lastContent });
        await syncSessionState();
        emitTurnAborted(APPROVAL_DENIED_ABORT_REASON);
        yield { type: "turn_complete", content: lastContent, usage, stopReason: "cancelled", error };
        return { reason: "aborted_tools", error };
      }
      await commit(state, ctx, session, signal, {
        querySource: turnQuerySource,
        // A refused shell call ends the turn: a Stop hook asking for more
        // work cannot send it back, since every shell call would be refused.
        // commit reads this once the hooks have answered, so a refusal that a
        // yielded code-mode script meets while they run counts too.
        boundedStop: () =>
          state.execUnavailableStop !== undefined || hasCodeModeNestedStop(session),
      });
      // Such a refusal ends this turn here, unless a hook that answered
      // before it sent the turn back to work; the top of the loop takes it
      // then.
      if (state.transition === undefined) {
        const lateExecStop = takeCodeModeNestedStop(session);
        if (lateExecStop !== undefined) state.execUnavailableStop ??= { explanation: lateExecStop };
      }
      // Nor does any other continuation outrank that stop.
      if (state.execUnavailableStop !== undefined) state.transition = undefined;
      // A tool-phase guard that found the turn going nowhere (one call
      // failing the same way over and over) ends it as the behavioral
      // backstop would: the explanation goes into the transcript and the
      // terminal is the bounded `no_progress`, so hooks and subagents do
      // not mistake the halt for a completed turn.
      // The live-effect gate refusing a call nobody can review now is the
      // other bounded tool-phase stop (`effect_review_required`, #2501); it
      // is reported the same way and never as a completed answer. So is a
      // shell tool refused while unified exec is paused after an unproven
      // process cleanup (`exec_unavailable`).
      const boundedStop =
        state.transition !== undefined
          ? undefined
          : state.effectReviewStop !== undefined
            ? {
                stopReason: "effect_review_required" as const,
                cause: "effect_review_required",
                explanation: state.effectReviewStop.explanation,
              }
            : state.execUnavailableStop !== undefined
              ? {
                  stopReason: "exec_unavailable" as const,
                  cause: "exec_unavailable",
                  explanation: state.execUnavailableStop.explanation,
                }
              : state.noProgressStop !== undefined
                ? {
                    stopReason: "no_progress" as const,
                    cause: "no_progress_detected",
                    explanation: state.noProgressStop.explanation,
                  }
                : undefined;
      if (boundedStop !== undefined) {
        recordBoundedStopExplanation(state, session, boundedStop.cause, boundedStop.explanation);
        lastContent = boundedStop.explanation;
      }
      await syncSessionState();
      if (state.transition !== undefined) {
        clearReasoningCapPolicyForTransition(state);
        state.transition = undefined;
        continue;
      }
      launchTerminalPostSampling(state, session, ctx, turnQuerySource, signal);
      const stopReason = boundedStop?.stopReason ?? "completed";
      const endedBatch = await terminalGate(stopReason, () => {
        emitTurnComplete(lastContent, stopReason);
        return {
          terminal: { reason: stopReason },
          event: { type: "turn_complete", content: lastContent, usage, stopReason },
        };
      });
      yield endedBatch.event;
      return endedBatch.terminal;
    }
    const drainedQueuedCommandEvents = drainQueuedCommandsAfterTools({
      state,
      session,
      ctx,
      querySource: turnQuerySource,
      sleepRan,
    });
    for (const event of drainedQueuedCommandEvents) {
      yield event;
    }

    // Actual usage may have crossed the cap. Tool results are now available;
    // persist them with the partial summary instead of attempting compaction.
    // A refusal that a yielded script met after the batch took its stops (while
    // the results above were delivered) ends the turn as that stop instead.
    if (taskBudget?.reached) {
      const budgetStop = await finishReachedTaskBudget();
      if (budgetStop !== null) {
        yield budgetStop.event;
        return budgetStop.terminal;
      }
    }

    // Commit the newest tool exchange before the next prepared request's
    // gate can start compaction. Never race streamed tool effects or count
    // raw resident tool bodies instead of the provider request projection.

    // Phase 6 — commit iteration. Stop-hook may request re-entry.
    await commit(state, ctx, session, signal, { querySource: turnQuerySource });
    await syncSessionState();

    // GOAL #4b Stage 1 — CB-Iteration durable checkpoint. The strongest
    // already-reached, already-consistent boundary: assistant + all its
    // tool results are appended and message threading is valid. Emitting
    // here fsyncs the whole iteration's batch so a crash before the next
    // sampling request resumes-CONTINUES from this iteration instead of
    // discarding it.
    iterationIndex += 1;
    emitTurnCheckpoint("iteration");

    if (state.pendingBudgetDecision?.kind === "stop") {
      await applyPendingBudgetContinuation(state, ctx, session, signal);
      if (state.transition !== undefined) {
        clearReasoningCapPolicyForTransition(state);
        state.transition = undefined;
        continue;
      }
    }

    // D1 fix: usage is accumulated immediately after runSamplingRequest
    // returns (above). No-op dummy accumulation removed.
    // loop back for another sampling request
  }
}

export function runTurn(
  session: Session,
  ctx: TurnContext,
  userMessage: string | readonly LLMContentPart[],
  opts: RunTurnOptions = {},
): AsyncGenerator<PhaseEvent, Terminal> {
  const sessionOwner = session as Session & {
    runTurn?: (
      userMessage: string | readonly LLMContentPart[],
      opts?: {
        ctx?: TurnContext;
        turnChanges?: RunTurnOptions["turnChanges"];
        toolHoldId?: string;
        includeToolProgress?: boolean;
        exactOutput?: boolean;
        stepLimitWrapup?: RunTurnOptions["stepLimitWrapup"];
        childRoutingOwnsRetries?: (error: unknown) => boolean;
        systemPrompt?: string;
        history?: readonly LLMMessage[];
        initialHistoryPersistence?: RunTurnOptions["initialHistoryPersistence"];
        seedUserMessageRuntimeOnly?: LLMMessage["runtimeOnly"];
        signal?: AbortSignal;
        assistantOutputSink?: AssistantOutputStreamSink;
        querySource?: string;
        skipCacheWrite?: boolean;
        displayUserMessage?: string | null;
        rootHumanTurnText?: string;
        userStopGenerationToRelease?: number;
        instructionPolicy?: LiveInstructionPolicy;
        systemPromptTrust?: "trusted_internal" | "workspace_role";
        systemPromptReplacesBase?: boolean;
        resume?: TurnResumeOptions;
      },
    ) => AsyncGenerator<PhaseEvent, Terminal>;
  };
  if (typeof sessionOwner.runTurn === "function") {
    return sessionOwner.runTurn(userMessage, {
      ctx,
      ...(opts.includeToolProgress === true ? { includeToolProgress: true } : {}),
      ...(opts.turnChanges !== undefined ? { turnChanges: opts.turnChanges } : {}),
      ...(opts.toolHoldId !== undefined ? { toolHoldId: opts.toolHoldId } : {}),
      exactOutput: opts.exactOutput,
      stepLimitWrapup: opts.stepLimitWrapup,
      childRoutingOwnsRetries: opts.childRoutingOwnsRetries,
      systemPrompt: opts.systemPrompt,
      history: opts.history,
      initialHistoryPersistence: opts.initialHistoryPersistence,
      seedUserMessageRuntimeOnly: opts.seedUserMessageRuntimeOnly,
      signal: opts.signal,
      assistantOutputSink: opts.assistantOutputSink,
      querySource: opts.querySource,
      skipCacheWrite: opts.skipCacheWrite,
      displayUserMessage: opts.displayUserMessage,
      rootHumanTurnText: opts.rootHumanTurnText,
      userStopGenerationToRelease: opts.userStopGenerationToRelease,
      instructionPolicy: opts.instructionPolicy,
      systemPromptTrust: opts.systemPromptTrust,
      systemPromptReplacesBase: opts.systemPromptReplacesBase,
      resume: opts.resume,
    });
  }
  return runTurnKernel(session, ctx, userMessage, opts);
}

export type { Continue, Terminal };

// ─────────────────────────────────────────────────────────────────────
// Plan-mode helpers. Exported from
// run-turn.ts so existing call sites can tree-shake them. The
// implementations live in `./plan-mode.ts` because they're pure helpers
// with no dependency on the outer turn loop.
// ─────────────────────────────────────────────────────────────────────

export {
  createPlanModeStreamState,
  emitAgentMessageInPlanMode,
  emitStreamedAssistantTextDelta,
  flushAssistantTextSegmentsAll,
  flushAssistantTextSegmentsForItem,
  handleAssistantItemDoneInPlanMode,
  handlePlanSegments,
  isPlanMode,
  maybeCompletePlanItemFromMessage,
  realtimeTextForEvent,
} from "./plan-mode.js";

export type {
  AssistantMessageStreamParsersLike,
  ParsedAssistantTextDelta,
  PlanItem,
  PlanItemState,
  PlanModeStreamState,
  PlanResponseItem,
  PlanSegment,
  PlanTurnItem,
} from "./plan-mode.js";

/**
 * Interactive Light on a DeepSeek model (tools/light-profile.ts lightUsesDeepSeekWorkRules), by the session's own model binding (a delegated child's turn
 * config can name the root model): the first message carries the workspace's file names
 * (prompts/attachments/workspace-files.ts).
 */
function lightWorkspaceFilesFor(session: Session, ctx: TurnContext): boolean {
  const options = session.services.runtimeOptions;
  if (options?.lightMode !== true || options.nonInteractive === true) return false;
  const binding = session.providerService?.current();
  return lightUsesDeepSeekWorkRules(
    binding?.provider ?? session.services.provider.name,
    binding?.model ?? ctx.modelInfo.slug ?? ctx.config.model,
  );
}

/** A workspace snapshot still being read: the turn reports from it once it is ready. */
function deferredWorkspaceChanges(started: Promise<WorkspaceChangeCheckpoint>): WorkspaceChangeCheckpoint {
  return {
    async finish(turnId, runId) { return (await started).finish(turnId, runId); },
    dispose() { void started.then(checkpoint => checkpoint.dispose(), () => undefined); },
  };
}
