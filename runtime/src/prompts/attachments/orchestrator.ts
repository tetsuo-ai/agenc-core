/**
 * Per-turn attachments orchestrator.
 *
 * Hand-port of the upstream attachment orchestrator
 * (`src/utils/attachments.ts:744-1004`, `getAttachments()`). Runs every
 * registered producer in parallel each turn, collects their outputs, and
 * returns a flat `Attachment[]`. Producers
 * are pure functions of `(opts, trackingState)` and are responsible for
 * their own gating (turn-counting, hash diffing, mode checks).
 *
 * Call site: `runtime/src/session/run-turn.ts:prepareSamplingRequestBoundary`
 * between `prepareContext()` and `buildSamplingRequestContract()`. The
 * orchestrator's `Attachment[]` output is converted to `LLMMessage[]` via
 * `./messages.ts:attachmentsToMessages` and inserted after the leading
 * system-prompt prefix in `state.messagesForQuery`.
 *
 * Producers are registered statically in `PRODUCERS` below — adding a new
 * producer means: (1) declare its variant in `./types.ts`, (2) implement
 * the producer file, (3) add it to `PRODUCERS`, (4) extend
 * `attachmentsToMessages` to render it.
 *
 * @module
 */

import type { LLMMessage, LLMTool } from "../../llm/types.js";
import type { SessionToolPolicy } from "../../permissions/session-tool-policy.js";
import type { ToolPermissionContext } from "../../permissions/types.js";
import type { AttachmentTrackingState } from "../../session/attachment-state.js";
import { getAttachmentTrackingState } from "../../session/attachment-state.js";
import { agentListingDeltaProducer } from "./agent-listing-delta.js";
import { autoModeProducer } from "./auto-mode.js";
import { swarmModeProducer } from "./swarm-mode.js";
import { criticalReminderProducer } from "./critical-reminder.js";
import { dateChangeProducer } from "./date-change.js";
import { instructionUpdateProducer } from "./instruction-update.js";
import { deferredToolsDeltaProducer } from "./deferred-tools-delta.js";
import { mcpInstructionsDeltaProducer } from "./mcp-delta.js";
import { outputStyleProducer } from "./output-style.js";
import { productHelpProducer } from "./product-help.js";
import { memoryOnRequestProducer } from "./memory-on-request.js";
import { planModeProducer } from "./plan-mode.js";
import { verifyPlanReminderProducer } from "./verify-plan-reminder.js";
import { changedFilesProducer } from "./changed-files.js";
import { agentMentionsProducer } from "./agent-mentions.js";
import { fileMentionsProducer } from "./file-mentions.js";
import { lspDiagnosticsProducer } from "./lsp-diagnostics.js";
import { mcpResourcesProducer } from "./mcp-resources.js";
import { relevantMemoriesProducer } from "./relevant-memories.js";
import { skillListingProducer } from "./skill-listing.js";
import { delegationRequestProducer } from "./delegation-request.js";
import { workspaceFilesProducer } from "./workspace-files.js";
import type { Attachment } from "./types.js";
import type { SandboxExecutionBrokerLike } from "../../sandbox/execution-broker.js";
import type { AdmittedMemorySelector } from "../../memory/recall-contract.js";
import { isMemoryRecallAbort } from "../../memory/recall-contract.js";

/**
 * Inputs every producer receives. Mirrors the upstream donor's
 * `getAttachments(input, toolUseContext, ...)` parameter set, adapted to
 * AgenC types.
 */
export interface GetAttachmentsOptions {
  /**
   * Narrow, admission-aware memory selection dependency. Producers never
   * receive ambient Session authority and fall back lexically when absent.
   */
  readonly admittedMemorySelector?: AdmittedMemorySelector;
  /**
   * Bounds producer-side effects for authority-scoped turns. Editor
   * interactions use `local_read_only`: the main model request still runs,
   * but attachment collection cannot contact MCP servers, launch a side
   * model, or spawn document-extraction helpers.
   */
  readonly effectsPolicy?: "ordinary" | "local_read_only";
  /**
   * Opaque session identity for cross-turn state isolation. Anything
   * stable per-session works (the `Session` instance itself is the
   * canonical choice).
   */
  readonly sessionKey: object;
  /** Defer optional catalogs until their callable capability is visible. */
  readonly lightMode?: boolean;
  /** Captured print-session presentation; never changes approval policy. */
  readonly lightPrint?: boolean;
  /** The client draws charts and diagrams (prompts/client-rendering.ts). */
  readonly desktopRenderer?: boolean;
  /**
   * The permission instructions sent with this request already carry the
   * head's bypass autonomy note (prompts/permissions-prompt.ts
   * LIGHT_BYPASS_AUTONOMY_NOTE or COMPACT_BYPASS_AUTONOMY_NOTE), which says
   * what the auto-mode pulse says. The session tail that holds it rides on
   * every request, so the pulse would only repeat it.
   */
  readonly autonomyStatedInPermissions?: boolean;
  /**
   * Present for an interactive session whose fixed prefix carries no memory
   * rules (its memory was empty when the prompt was assembled): resolves the
   * rules and directories for the memory-on-request reminder.
   */
  readonly memoryOnRequest?: () => Promise<string | undefined>;
  /**
   * The instructions sent with this request carry loaded instruction files,
   * framed with prompts/live-instructions.ts LIGHT_LOADED_INSTRUCTIONS_NOTE,
   * which says they are AgenC's and already in the prompt.
   */
  readonly lightInstructionFilesLoaded?: boolean;
  /**
   * Interactive DeepSeek Light: the first message of the conversation carries the workspace's file
   * names (prompts/attachments/workspace-files.ts, tools/light-profile.ts lightUsesDeepSeekWorkRules).
   */
  readonly lightWorkspaceFiles?: boolean;
  /**
   * Exact turn identity plus the authoritative root-human turn currently
   * bound to the session. The root turn can be absent or belong to another
   * turn during synthetic/internal follow-ups; provenance-sensitive
   * producers must require an exact ID match before consuming its text.
   */
  readonly turnProvenance?: {
    readonly turnId: string;
    readonly rootHumanTurn: {
      readonly turnId: string;
      readonly text: string;
    } | null;
  };
  /**
   * Optional sink for a producer's diagnostics. Producers are pure functions
   * of their options and hold only an opaque `sessionKey`, so a producer that
   * has something an operator needs to see — what it decided and on what —
   * reports it here and the caller routes it to the session's event log.
   * Absent in tests and in callers that do not care.
   */
  readonly emitDiagnostic?: (diagnostic: {
    readonly cause: string;
    readonly message: string;
  }) => void;
  /** Most recent user-channel message text, if any. */
  readonly userInput: string | null;
  /**
   * Provider-shaped tool catalog the model will see this turn. Drives the
   * deferred-tools delta hash.
   */
  readonly loadedTools: readonly LLMTool[];
  /**
   * Whether the session's tool catalog holds a tool, loaded or not: a tool
   * this request does not carry that system.searchTools can load. Lazy, so
   * a producer asks only on the turns that need it. Absent: unknown.
   */
  readonly catalogIncludes?: (toolName: string) => boolean;
  /**
   * Names of discovered tools (through `system.searchTools`, an exec yield
   * or an escalation) that this request carries only because they were
   * discovered. The deferred-tools delta producer announces these as added;
   * it reports a tool as removed only when `loadedTools` no longer carries
   * it. Optional: when omitted, the producer treats the set as empty
   * (matches AgenC bootstraps with no discovery tool registered).
   *
   * Sourced at the call site from
   * `session.services.registry.getLoadedDeferredToolNames?.()`, then
   * `getDiscoveredToolNames?.()`, then an empty set.
   */
  readonly discoveredToolNames?: ReadonlySet<string>;
  /**
   * Conversation history projected for the next model request, post-
   * compaction. Producers scan this for prior `<system-reminder>` markers
   * to throttle re-emission.
   */
  readonly messages: readonly LLMMessage[];
  /** Active permission mode + sandbox context. */
  readonly permissionContext: ToolPermissionContext;
  /** Workspace cwd; used for AGENC.md walk + file-mention resolution. */
  readonly cwd: string;
  /** Authenticated process boundary for attachment helpers such as Poppler. */
  readonly sandboxExecutionBroker?: SandboxExecutionBrokerLike;
  /**
   * Additional roots allowed for `@path` file mention rendering. When
   * omitted, file mentions are limited to `cwd`.
   */
  readonly fileMentionAllowedRoots?: readonly string[];
  /** Subagent depth (0 for the main thread). Some producers are main-only. */
  readonly subagentDepth: number;
  /** Cancellation signal threaded from the turn loop. */
  readonly signal: AbortSignal;
  /** Canonical home captured from this session's ConfigStore. */
  readonly agencHome: string;
  /** Runtime skill manager used to announce Skill-tool candidates. */
  readonly skillsManager?: {
    skillsForConfig(
      input: unknown,
      fs: unknown,
    ): Promise<{
      readonly availableSkills?: ReadonlyArray<{
        readonly name: string;
        readonly description?: string;
        readonly whenToUse?: string;
        readonly disableModelInvocation?: boolean;
        readonly loadedFrom?: string;
        readonly scope?: string;
        readonly root?: string;
        readonly pluginId?: string;
      }>;
      /** Roots holding more skills than the per-root cap loaded. */
      readonly truncatedSkillRoots?: ReadonlyArray<{
        readonly root: string;
        readonly droppedCount: number;
      }>;
    }>;
  };
  /** Load the Skill schema through the registry's policy-filtered discovery
   * path when installed skills exist. Returns whether it is now callable. */
  readonly ensureSkillTool?: () => boolean;
  /**
   * The session's fixed tool policy, when it has one (`agent.create`
   * `toolPolicy`). Decides which bundled skills the skill listing may name.
   */
  readonly toolPolicy?: SessionToolPolicy;
  /** Current loaded config snapshot for config-gated skill/plugin discovery. */
  readonly config?: unknown;
  /** Current model context window, if known, for listing budget sizing. */
  readonly contextWindowTokens?: number;
}

/**
 * A producer is an async function that may emit zero or more attachments
 * for the current turn. Producers MUST honor the abort signal and MUST be
 * safe to call concurrently with other producers.
 */
export type AttachmentProducer = (
  opts: GetAttachmentsOptions,
  trackingState: AttachmentTrackingState,
) => Promise<readonly Attachment[]>;

/**
 * Static registry of every producer. Order is not significant — outputs
 * are flattened in registration order, but callers should not depend on
 * inter-attachment ordering for correctness. Most attachments are
 * idempotent within a turn.
 *
 * Producers land in this list as their files are added in subsequent
 * commits. Empty during the foundation commit; the orchestrator and
 * call-site wiring are otherwise complete.
 */
const PRODUCERS: readonly AttachmentProducer[] = [
  // Phase 2 — Mode pulses:
  planModeProducer,
  verifyPlanReminderProducer,
  autoModeProducer,
  swarmModeProducer,
  //
  // Phase 3 — Mid-session deltas:
  deferredToolsDeltaProducer,
  agentListingDeltaProducer,
  mcpInstructionsDeltaProducer,
  //
  // Phase 4 — System reminders:
  dateChangeProducer,
  instructionUpdateProducer,
  criticalReminderProducer,
  productHelpProducer,
  workspaceFilesProducer,
  memoryOnRequestProducer,
  outputStyleProducer,
  //
  // Phase 5 — Memory + file injections:
  relevantMemoriesProducer,
  changedFilesProducer,
  lspDiagnosticsProducer,
  agentMentionsProducer,
  mcpResourcesProducer,
  fileMentionsProducer,
  skillListingProducer,
  // Last, so on a session's first turn it follows the setup reminders that
  // sessions share in the provider's prompt cache.
  delegationRequestProducer,
];

/**
 * Fail-closed allowlist for Editor attachment collection. A newly registered
 * ordinary producer is not Editor-authorized until it is deliberately
 * classified and added here.
 */
const LOCAL_READ_ONLY_PRODUCERS: readonly AttachmentProducer[] = [];

export const __INTERNAL = {
  ordinaryProducerNames: PRODUCERS.map((producer) => producer.name),
  localReadOnlyProducerNames: LOCAL_READ_ONLY_PRODUCERS.map(
    (producer) => producer.name,
  ),
} as const;

/**
 * Run every producer in parallel and return the flattened attachment
 * list.
 *
 * Non-cancellation producer failures are logged (per producer) and treated as
 * empty outputs so one failing producer does not block the others. Caller
 * cancellation retains its exact reason and is propagated after settlement.
 */
export async function getAttachments(
  opts: GetAttachmentsOptions,
): Promise<readonly Attachment[]> {
  if (opts.effectsPolicy === "local_read_only") return [];
  const trackingState = getAttachmentTrackingState(opts.sessionKey);
  const settled = await Promise.allSettled(
    PRODUCERS.map((producer) => producer(opts, trackingState)),
  );
  const all: Attachment[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") {
      all.push(...result.value);
      continue;
    }
    if (isMemoryRecallAbort(result.reason, opts.signal)) {
      throw opts.signal.reason ?? result.reason;
    }
    // Producer threw. Producer authors are responsible for not throwing,
    // but we never let one failure block the others. Surface to console
    // for the daemon log; do not propagate.
    // eslint-disable-next-line no-console
    console.error("[attachments] producer failed:", result.reason);
  }
  return all;
}
