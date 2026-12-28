/**
 * T11 Wave 2-A — permission evaluator (5-step decision tree).
 *
 * Implements the `hasPermissionsToUseTool` +
 * `hasPermissionsToUseToolInner` + `checkRuleBasedPermissions` flow. Every
 * step is numbered in comments to make it easy to cross-reference the source.
 *
 * 5-step flow (paraphrased from AgenC lines ~1058-1319):
 *
 *   1. Rule-based + tool-implementation checks (bypass-immune where
 *      noted):
 *        1a. tool-level deny rule
 *        1b. tool-level ask rule (Bash sandbox fallthrough)
 *        1c. tool.checkPermissions (default passthrough on errors;
 *            rethrow AbortError)
 *        1d. tool implementation deny (catches Bash subcommand
 *            denies)
 *        1e. tool.requiresUserInteraction → ask survives bypass
 *        1f. content-specific ask rule → survives bypass
 *        1g. safetyCheck ask → survives bypass (headless deny handled
 *            inside step 5)
 *   2. Mode checks (re-read getAppState() to honor I-3 race):
 *        2a. bypassPermissions mode (or plan+bypass available) → allow
 *        2b. toolAlwaysAllowedRule → allow
 *   3. Convert passthrough → ask.
 *   4. Outer wrapper transforms (dontAsk → deny, auto → classifier,
 *      shouldAvoidPermissionPrompts → hook fallback or asyncAgent deny).
 *   5. Auto-mode classifier pipeline (acceptEdits fast-path, safe-tool
 *      allowlist, classifier call, denial tracking).
 *
 * I-3 invariant: step 2a re-reads `context.getAppState()` so that a
 * concurrent mode change (Shift+Tab) is picked up even if step 1c has
 * just completed with the pre-change snapshot. See `checkModeGate` for
 * the exact re-read site.
 *
 * I-44 invariant: PendingPermissionRequest carries a `turnId` stamp so
 * the dispatcher can reject stale modal decisions after a turn swap.
 * The evaluator itself does not consume the stamp — that lives in
 * context.ts alongside the dialog plumbing.
 *
 * @module
 */

import { resolve } from "node:path";
import { isReadOnlyCoordinationName, isReadOnlyCoordinationTool, readOnlyDelegationToolRefusal, sessionReadOnlyDelegation } from "../agents/readonly-delegation.js";
import {
  freshDenialTracking,
  handleDenialLimitExceeded,
  recordDenial,
  recordSuccess,
  type DenialTrackingState,
} from "./denial-tracking.js";
import { SAFE_YOLO_ALLOWLISTED_TOOLS } from "./classifier.js";
import { commandHasAnyCd } from "../tools/BashTool/bashPermissions.js";
import { checkReadOnlyConstraints } from "../tools/BashTool/readOnlyValidation.js";
import { checkUnattendedPathConstraints } from "../tools/BashTool/pathValidation.js";
import {
  readOnlyGrantRefusalMessage,
  readOnlyGrantVerdict,
  shellCallRequestsSandboxEscalation,
  toolReachesAPerson,
  type ShellGateDeps,
} from "./read-only-grant.js";
import {
  getAskRuleForTool,
  getDenyRuleForTool,
  toolAlwaysAllowedRule,
} from "./rules.js";
import {
  resolveUnattendedPermissionDecision,
  toolPolicyDenyDecision,
  unattendedAllowDecision,
  unattendedDenyDecision,
  unattendedPauseDecision,
  unattendedPolicyForContext,
  unattendedWriteRoots,
} from "./unattended-policy.js";
import { runWithCwdOverride } from "../utils/cwd.js";
import type { Session } from "../session/session.js";
import type { SandboxMode } from "../tools/orchestrator.js";
import { isSessionPlanMutation } from "../planning/session-plan-authority.js";
import {
  classifyYoloAction,
  isAutoModeAllowlistedTool,
  isAutoModeGateEnabled,
  type LLMMessage as ClassifierLLMMessage,
  type YoloClassifierResult,
} from "./classifier.js";
import type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDenyDecision,
  PermissionMode,
  PermissionResult,
  ToolPermissionContext,
} from "./types.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ToolEvaluatorContext {
  /** Re-readable so step 2a can observe concurrent mode changes (I-3). */
  getAppState(): AppStateSnapshot;
  readonly session: Session;
  readonly signal?: AbortSignal;
  /**
   * Helper that centralises `appState.toolPermissionContext` access.
   * Default wiring comes from {@link attachContextDefaults}; tests may
   * override to inject acceptEdits-style simulated contexts.
   */
  toolPermissionContext?(appState: AppStateSnapshot): ToolPermissionContext;
  /**
   * Per-request denial tracking. When supplied (async subagent path),
   * the evaluator writes updates onto this object in place so the
   * subagent's local counters don't leak into the parent session. When
   * omitted, updates go through `getAppState().denialTracking`.
   */
  readonly denialTracking?: DenialTrackingState;
  /**
   * Toggle for AgenC's `shouldUseSandbox()` step-1b fallthrough.
   * When provided and returning true for a Bash input, the ask-rule
   * short-circuit is skipped so the sandbox auto-allow can fire inside
   * tool.checkPermissions. Defaults to "never sandboxed" — desktop
   * builds don't ship the sandbox yet.
   */
  readonly shouldUseSandbox?: (input: unknown) => boolean;
  /**
   * When true, the evaluator is being driven from the sandboxed auto-
   * allow path where Bash ask-rules should fall through to step 1c.
   * This mirrors `SandboxManager.isSandboxingEnabled()
   *   && SandboxManager.isAutoAllowBashIfSandboxedEnabled()`
   * in AgenC. Defaults to false.
   */
  readonly autoAllowBashIfSandboxed?: boolean;
  /**
   * The sandbox mode the orchestrator runs this dispatch's tool calls under.
   * exec_command reads it to tell whether a call will run inside the OS
   * sandbox. Absent, no call is taken to run sandboxed.
   */
  readonly sandboxMode?: SandboxMode;
  /**
   * Execution surface hint for denial-limit handling. Headless runs
   * hit the hard abort at `totalDenials >= 20`; CLI runs degrade to
   * a prompt. Derived from the session's `shouldAvoidPermissionPrompts`
   * flag when omitted.
   */
  readonly executionSurface?: "cli" | "headless";
  /**
   * Pluggable hook for subclasses of the evaluator context (e.g. tests
   * or the W3 tool wrapper) to attach request metadata without touching the
   * pure evaluator code. Called exactly once per completed evaluation
   * with the final result.
   */
  readonly onDecision?: (decision: PermissionResult, phase: DecisionPhase) => void;
}

export type DecisionPhase =
  | "ruleBased"
  | "modeGate"
  | "passthroughAsk"
  | "dontAsk"
  | "autoClassifier"
  | "hookFallback"
  | "asyncAgent"
  | "ask";

export interface AppStateSnapshot {
  readonly toolPermissionContext: ToolPermissionContext;
  readonly denialTracking: DenialTrackingState;
  readonly autoModeActive: boolean;
}

export interface ToolLike {
  readonly name: string;
  readonly isReadOnly?: boolean;
  readonly requiresApproval?: boolean;
  readonly metadata?: { readonly mutating?: boolean; readonly source?: string };
  checkPermissions?(
    input: unknown,
    context: ToolEvaluatorContext,
  ): PermissionResult | Promise<PermissionResult>;
  requiresUserInteraction?(): boolean;
  inputsEquivalent?(a: unknown, b: unknown): boolean;
}

export type CanUseToolFn = (
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
) => Promise<PermissionResult>;

// ---------------------------------------------------------------------------
// Message builders (tiny subset of AgenC's createPermissionRequestMessage)
// ---------------------------------------------------------------------------

function createPermissionRequestMessage(toolName: string): string {
  return `Permission required to use ${toolName}`;
}

function dontAskRejectMessage(toolName: string): string {
  return `Permission to use ${toolName} was denied (permission mode: dontAsk).`;
}

function autoRejectMessage(toolName: string): string {
  return `Permission to use ${toolName} was denied: permission prompts are not available in this context.`;
}

function buildClassifierUnavailableMessage(
  toolName: string,
  model: string,
): string {
  return `Auto-mode classifier (${model}) is unavailable: ${toolName} requires manual approval.`;
}

function buildYoloRejectionMessage(reason: string): string {
  return `Blocked by auto-mode classifier: ${reason}`;
}

function readClassifierTranscriptMessages(
  session: Session,
): readonly ClassifierLLMMessage[] {
  const history = (
    session as {
      state?: {
        unsafePeek?: () => { history?: readonly unknown[] };
      };
    }
  ).state?.unsafePeek?.().history;
  if (!Array.isArray(history) || history.length === 0) {
    return [];
  }
  const normalized: ClassifierLLMMessage[] = [];
  for (const item of history) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as {
      role?: unknown;
      content?: unknown;
      toolCalls?: unknown;
    };
    if (
      candidate.role !== "system" &&
      candidate.role !== "user" &&
      candidate.role !== "assistant" &&
      candidate.role !== "tool"
    ) {
      continue;
    }
    normalized.push({
      role: candidate.role,
      content:
        typeof candidate.content === "string" || Array.isArray(candidate.content)
          ? candidate.content
          : "",
      ...(Array.isArray(candidate.toolCalls)
        ? { toolCalls: candidate.toolCalls as ClassifierLLMMessage["toolCalls"] }
        : {}),
    });
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Step 1 — rule-based + tool implementation
// ---------------------------------------------------------------------------

/**
 * Runs `checkRuleBasedPermissions` steps 1a–1g and
 * returns the first bypass-immune rule-based decision that fires, or
 * `null` when nothing in steps 1a–1g blocks the mode gate from running.
 * Does NOT run the mode gate or the classifier. Generic tool asks from
 * `tool.checkPermissions()` deliberately do NOT return here: they must
 * continue into step 2 so `bypassPermissions` / `acceptEdits` semantics
 * remain intact.
 */
export async function checkRuleBasedPermissions(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
): Promise<
  PermissionAskDecision | PermissionDenyDecision | PermissionAllowDecision | null
> {
  if (context.signal?.aborted) {
    throw new DOMException("aborted", "AbortError");
  }

  const appState = context.getAppState();

  const delegatedRefusal = readOnlyDelegationToolRefusal(context.session, tool, input);
  if (delegatedRefusal !== undefined) {
    return Object.freeze({ behavior: "deny" as const, message: delegatedRefusal, decisionReason: { type: "other" as const, reason: delegatedRefusal } });
  }
  if (appState.toolPermissionContext.mode === "plan" && isReadOnlyCoordinationName(tool.name) && !isReadOnlyCoordinationTool(tool)) {
    return Object.freeze({ behavior: "deny" as const, message: "Plan delegation requires the canonical runtime coordinator implementation.", decisionReason: { type: "other" as const, reason: "untrusted coordinator implementation" } });
  }
  const readOnlyCoordination = isReadOnlyCoordinationTool(tool) && (
    appState.toolPermissionContext.mode === "plan" || sessionReadOnlyDelegation(context.session) !== undefined
  );

  const ruleInput = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown> : undefined;
  // 1a. Whole-tool and shell command deny rules, before any approval path.
  const denyRule = getDenyRuleForTool(
    appState.toolPermissionContext,
    tool.name,
    ruleInput,
  );
  if (denyRule) {
    return Object.freeze({
      behavior: "deny" as const,
      message: `Permission to use ${tool.name} has been denied.`,
      decisionReason: { type: "rule" as const, rule: denyRule },
    });
  }

  // 1a2. Plan mode is read, ask, plan. Any tool that changes something is
  // denied until ExitPlanMode restores the mode the session came from, and
  // the message says so. Read-only tools and the plan-mode UI tools pass, and
  // so does a shell command the read-only classifier accepts (#2205);
  // plan-with-auto keeps its classifier path below (the explicit exception).
  // Before this the mode gated nothing here, and a session in plan mode ran
  // whatever its underlying policy approved (#2169).
  if (
    appState.toolPermissionContext.mode === "plan" &&
    appState.autoModeActive !== true &&
    !toolDoesNotRequireApproval(tool) &&
    !SAFE_YOLO_ALLOWLISTED_TOOLS.has(tool.name) &&
    !readOnlyCoordination &&
    !planModeReadOnlyShellCommand(tool, input) &&
    !isSessionPlanMutation(tool, input, context.session)
  ) {
    const message = planModeDenyMessage(tool.name);
    return Object.freeze({
      behavior: "deny" as const,
      message,
      decisionReason: { type: "other" as const, reason: message },
    });
  }

  // 1c (run below, or first for 1b). Tool implementation check.
  const checkTool = async (): Promise<PermissionResult> => {
    if (typeof tool.checkPermissions !== "function") {
      return {
        behavior: "passthrough" as const,
        message: createPermissionRequestMessage(tool.name),
      };
    }
    try {
      const maybe = tool.checkPermissions(input, context);
      return maybe && typeof (maybe as Promise<PermissionResult>).then === "function"
        ? await (maybe as Promise<PermissionResult>)
        : (maybe as PermissionResult);
    } catch (e) {
      if (isAbortError(e)) throw e;
      // Any other throw → fall back to passthrough. AgenC logs
      // these; we surface them via the context's onDecision hook for
      // now. No crash: permission failures are always recoverable.
      return {
        behavior: "passthrough" as const,
        message: createPermissionRequestMessage(tool.name),
      };
    }
  };

  // 1b. Whole-tool ask rule. Bash sandbox fallthrough: when sandboxing
  // is enabled and the Bash input would run inside the sandbox, skip
  // the ask short-circuit so tool.checkPermissions can auto-allow.
  const askRule = getAskRuleForTool(
    appState.toolPermissionContext,
    tool.name,
    ruleInput,
  );
  if (askRule) {
    const canSandboxAutoAllow =
      tool.name === "system.bash" &&
      context.autoAllowBashIfSandboxed === true &&
      typeof context.shouldUseSandbox === "function" &&
      context.shouldUseSandbox(input) === true;

    if (!canSandboxAutoAllow) {
      // The rule asks about every call, but never in place of a stricter
      // answer from the tool's own check: a deny it reaches (a FileRead deny
      // on a file the tool reads) stands, and so does a safety-check ask,
      // whose reason makes a person answer each such call.
      const checked = await checkTool();
      if (checked.behavior === "deny") return checked as PermissionDenyDecision;
      if (checked.behavior === "ask" && checked.decisionReason?.type === "safetyCheck") {
        return checked as PermissionAskDecision;
      }
      return Object.freeze({
        behavior: "ask" as const,
        message: createPermissionRequestMessage(tool.name),
        decisionReason: { type: "rule" as const, rule: askRule },
      });
    }
    // Fall through: let the tool's checkPermissions decide.
  }

  // 1c. Tool implementation check.
  const toolResult: PermissionResult = await checkTool();

  // 1d. Tool implementation explicit deny.
  if (toolResult.behavior === "deny") {
    return toolResult as PermissionDenyDecision;
  }

  // 1e. Tool requires user interaction — forces prompt even in bypass.
  if (
    toolResult.behavior === "ask" &&
    tool.requiresUserInteraction?.() === true
  ) {
    return toolResult as PermissionAskDecision;
  }

  // 1f. Content-specific ask rule — survives bypass.
  if (
    toolResult.behavior === "ask" &&
    toolResult.decisionReason?.type === "rule" &&
    toolResult.decisionReason.rule.ruleBehavior === "ask"
  ) {
    return toolResult as PermissionAskDecision;
  }

  // 1g. Safety check — survives bypass. `classifierApprovable=false`
  // means even auto-mode must not auto-approve.
  if (
    toolResult.behavior === "ask" &&
    toolResult.decisionReason?.type === "safetyCheck"
  ) {
    return toolResult as PermissionAskDecision;
  }

  // Tool-level allow can still feed step 2 so the mode gate can stamp
  // the final reason / updated input. Generic ask and passthrough do not
  // return here — they must continue into step 2/3.
  if (toolResult.behavior === "allow") {
    return toolResult as PermissionAllowDecision;
  }
  if (readOnlyCoordination && toolResult.behavior !== "ask") {
    return { behavior: "allow", updatedInput: input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {}, decisionReason: { type: "other", reason: "Read-only agent coordination" } };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Step 2 — mode checks (I-3 re-read site)
// ---------------------------------------------------------------------------

/**
 * Ported from AgenC lines 1262-1297. Runs after step 1g; re-reads
 * `context.getAppState()` so a Shift+Tab mid-evaluation mutation is
 * respected.
 */
function checkModeGate(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
  toolResult: PermissionResult,
): PermissionDecision | null {
  // I-3 re-read: observe the latest appState before the mode gate.
  const appState = context.getAppState();
  const mode = appState.toolPermissionContext.mode;

  // Only pure bypassPermissions mode full-allows (todo-130). Plan mode must
  // not inherit auto-allow merely because bypass is "available".
  const shouldBypass = mode === "bypassPermissions";

  if (shouldBypass) {
    return {
      behavior: "allow" as const,
      updatedInput: getUpdatedInputOrFallback(toolResult, input),
      decisionReason: { type: "mode" as const, mode },
    } as PermissionAllowDecision;
  }

  const allowRule = toolAlwaysAllowedRule(
    appState.toolPermissionContext,
    tool.name,
  );
  if (allowRule) {
    return {
      behavior: "allow" as const,
      updatedInput: getUpdatedInputOrFallback(toolResult, input),
      decisionReason: { type: "rule" as const, rule: allowRule },
    } as PermissionAllowDecision;
  }

  return null;
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "exec_command",
  "system.bash",
  "Bash",
]);

/**
 * Planning is mostly reading, and the shell is how a model reads a
 * repository's history and layout. A shell command the read-only classifier
 * accepts (`ls`, `git log`, `grep`, `wc`) passes the plan gate and continues
 * into the normal checks; anything it cannot parse, cannot classify or that
 * writes stays denied with the plan-mode message (#2205).
 */
/**
 * The two gates the grant leans on. `checkReadOnlyConstraints` answers "does
 * this command change anything"; `checkUnattendedPathConstraints` answers "does
 * every file it opens lie inside this project". Neither is sufficient alone:
 * the first says yes to `cat ~/.ssh/id_rsa`, and the second says nothing about
 * `rm`.
 */
const READ_ONLY_GRANT_DEPS: ShellGateDeps = {
  checkReadOnly: (input) =>
    checkReadOnlyConstraints(
      input as Parameters<typeof checkReadOnlyConstraints>[0],
      commandHasAnyCd(input.command),
    ) as { behavior: string },
  checkPaths: (input, cwd, context) =>
    checkUnattendedPathConstraints(
      input as Parameters<typeof checkUnattendedPathConstraints>[0],
      cwd,
      context,
    ) as { behavior: string },
};

/**
 * The folder this run works in, or null when it cannot be named.
 *
 * This is the base every relative path argument resolves from and, via
 * `withRunFolderAsRoot`, the folder the shell path gate contains to.
 *
 * It used to read the first key of `additionalWorkingDirectories`, falling
 * back to `process.cwd()`. Neither is this run's folder. That Map holds only
 * the extra directories settings and `--add-dir` declare (permissions/
 * settings.ts), never the session's own; on the routine path it is reliably
 * empty, because the executor passes a cwd and no addDirs (routines/
 * daemon-executor.ts) so no `--add-dir` is emitted. The fallback then handed
 * the gate the daemon's process directory, and a routine in its own project
 * was refused its own folder.
 *
 * `sessionConfiguration.cwd` is the workspace root bootstrap started this
 * session with (bin/bootstrap.ts, session/configuration.ts), it is per
 * session rather than per process, and it follows the session into a
 * worktree. Absent it there is no folder to measure against, so this returns
 * null and the gate refuses rather than guessing.
 */
function readOnlyGrantWorkingDirectory(
  context: ToolEvaluatorContext,
): string | null {
  const configured: unknown = context.session?.sessionConfiguration?.cwd;
  return typeof configured === "string" && configured.length > 0
    ? resolve(configured)
    : null;
}

/**
 * The whole decision for a run with nobody attached: proceed on read-only
 * work, refuse everything else. Never returns "ask", because an ask is what
 * this policy exists to remove.
 */
async function decideReadOnlyGrant(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
  permissionContext: ToolPermissionContext,
  unattended: { readonly behavior: string; readonly toolName: string },
): Promise<PermissionDecision> {
  const appState = context.getAppState();
  // A refused call is the end of that road, and the model needs to hear that
  // it is: left to a plain refusal it re-issues the same tool until the turn
  // errors, which costs minutes and loses the report it was about to write.
  const refuse = (message: string): PermissionDecision => {
    const next = recordDenial(
      context.denialTracking ?? appState.denialTracking ?? freshDenialTracking(),
    );
    persistDenialState(context, next);
    return unattendedReadOnlyDenyDecision(
      tool.name,
      next.consecutiveDenials >= 2
        ? `${message} This run has now been refused ${next.consecutiveDenials} times. Stop calling tools and write your findings as your final answer.`
        : message,
    );
  };
  // An operator naming the tool explicitly is a decision already made; the
  // set decides everything else.
  if (unattended.behavior !== "allow") {
    const verdict = readOnlyGrantVerdict(
      tool,
      input,
      readOnlyGrantWorkingDirectory(context),
      permissionContext,
      READ_ONLY_GRANT_DEPS,
    );
    if (!verdict.granted) {
      return refuse(readOnlyGrantRefusalMessage(tool.name, verdict.refusal));
    }
  }
  // Being admitted is not authority to skip the tool's own check. Anything
  // that still wants a human is refused here too.
  const toolResult = await resolveToolPermissionResult(tool, input, context);
  if (toolResult.behavior === "ask" || toolResult.behavior === "deny") {
    return refuse(readOnlyGrantRefusalMessage(tool.name, { kind: "interactive" }));
  }
  // A granted call clears the streak, so an occasional refusal mid-report does
  // not accumulate into the escalated wording.
  persistDenialState(
    context,
    recordSuccess(context.denialTracking ?? appState.denialTracking ?? freshDenialTracking()),
  );
  return unattendedAllowDecision(unattended.toolName, input);
}

function unattendedReadOnlyDenyDecision(
  toolName: string,
  message: string,
): PermissionDenyDecision {
  return Object.freeze({
    behavior: "deny" as const,
    message,
    decisionReason: Object.freeze({
      type: "other" as const,
      reason: `unattended read-only run refused ${toolName}`,
    }),
    ruleSuggestions: null,
  });
}

function planModeReadOnlyShellCommand(tool: ToolLike, input: unknown): boolean {
  if (!SHELL_TOOL_NAMES.has(tool.name)) return false;
  if (typeof input !== "object" || input === null) return false;
  const fields = input as { readonly cmd?: unknown; readonly command?: unknown };
  const command =
    typeof fields.cmd === "string"
      ? fields.cmd
      : typeof fields.command === "string"
        ? fields.command
        : undefined;
  if (command === undefined || command.trim().length === 0) return false;
  const verdict = checkReadOnlyConstraints(
    { command } as Parameters<typeof checkReadOnlyConstraints>[0],
    commandHasAnyCd(command),
  );
  return verdict.behavior === "allow";
}

function planModeDenyMessage(toolName: string): string {
  return (
    `Plan mode: ${toolName} would change something, so it is not allowed yet. ` +
    "Explore with read-only tools, ask with AskUserQuestion if you must, then call " +
    "ExitPlanMode to present the plan; changes start after it is approved."
  );
}

function toolDoesNotRequireApproval(tool: ToolLike): boolean {
  return (
    tool.requiresApproval === false ||
    tool.isReadOnly === true ||
    tool.metadata?.mutating === false
  );
}

// ---------------------------------------------------------------------------
// Inner evaluator — returns a PermissionDecision (ask/allow/deny only)
// ---------------------------------------------------------------------------

export async function hasPermissionsToUseToolInner(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
): Promise<PermissionDecision> {
  if (context.signal?.aborted) {
    throw new DOMException("aborted", "AbortError");
  }
  const withoutApprover = noApproverRun(context);
  if (withoutApprover !== undefined) {
    return decideWithoutApprover(tool, input, context, withoutApprover);
  }
  return evaluateToolPermission(tool, input, context);
}

/**
 * A routine run in acceptEdits or bypassPermissions (unattended policy
 * `noApprover`), with the roots its file writes are confined to.
 */
function noApproverRun(
  context: ToolEvaluatorContext,
): { readonly permissionContext: ToolPermissionContext; readonly roots: readonly string[] } | undefined {
  const appState = context.getAppState();
  const permissionContext = context.toolPermissionContext
    ? context.toolPermissionContext(appState)
    : appState.toolPermissionContext;
  const roots = unattendedWriteRoots(permissionContext);
  return roots === undefined ? undefined : { permissionContext, roots };
}

/**
 * The run's own workspace as the only process-independent working root, the
 * way the read-only grant measures shell paths (`withRunFolderAsRoot`). The
 * daemon hosts every session in one process whose folder is its own home, so
 * a path check that falls back to the process folder would measure a
 * routine's writes against the daemon instead of the routine's project.
 */
function withRunWorkspace(
  context: ToolEvaluatorContext,
  roots: readonly string[],
): ToolEvaluatorContext {
  const scope = (permissionContext: ToolPermissionContext): ToolPermissionContext => {
    const directories = new Map(permissionContext.additionalWorkingDirectories);
    for (const root of roots) {
      if (!directories.has(root)) directories.set(root, { path: root, source: "session" });
    }
    return {
      ...permissionContext,
      additionalWorkingDirectories: directories,
      excludeProcessWorkingDirectory: true,
    };
  };
  return {
    ...context,
    getAppState(): AppStateSnapshot {
      const state = context.getAppState();
      return { ...state, toolPermissionContext: scope(state.toolPermissionContext) };
    },
    toolPermissionContext(appState: AppStateSnapshot): ToolPermissionContext {
      return scope(
        context.toolPermissionContext
          ? context.toolPermissionContext(appState)
          : appState.toolPermissionContext,
      );
    },
  };
}

function noApproverRefusalMessage(toolName: string): string {
  return (
    `${toolName} needs approval in this routine's permission mode, and a scheduled run has ` +
    "nobody attached to give it. Do not retry. Write what you found into your final answer instead."
  );
}

/**
 * The whole decision for a routine run that keeps acceptEdits or
 * bypassPermissions: exactly what an attended session in that mode would
 * decide, measured against the routine's own workspace, except that nothing
 * can ask. An ask becomes a refusal, unless the call is read-only work the
 * read-only grant would let a default-mode routine do, so a wider mode never
 * does less than default. Never returns "ask".
 */
async function decideWithoutApprover(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
  run: { readonly permissionContext: ToolPermissionContext; readonly roots: readonly string[] },
): Promise<PermissionDecision> {
  const appState = context.getAppState();
  const tracking = (): DenialTrackingState =>
    context.denialTracking ?? appState.denialTracking ?? freshDenialTracking();
  const refuse = (
    message: string,
    decisionReason: PermissionDenyDecision["decisionReason"] = {
      type: "other",
      reason: `unattended routine run refused ${tool.name}`,
    },
  ): PermissionDecision => {
    const next = recordDenial(tracking());
    persistDenialState(context, next);
    return Object.freeze({
      behavior: "deny" as const,
      message: next.consecutiveDenials >= 2
        ? `${message} This run has now been refused ${next.consecutiveDenials} times. Stop calling tools and write your findings as your final answer.`
        : message,
      decisionReason,
      ruleSuggestions: null,
    });
  };
  const runFolder = run.roots[0] ?? readOnlyGrantWorkingDirectory(context);
  if (runFolder === null) return refuse(noApproverRefusalMessage(tool.name));
  // Running these waits on a person whatever the mode says, so even bypass,
  // which would allow them, must not start them.
  if (toolReachesAPerson(tool)) {
    return refuse(readOnlyGrantRefusalMessage(tool.name, { kind: "interactive" }));
  }
  // bypassPermissions grants a sandbox escalation without asking, and an
  // escalated command runs outside the OS sandbox: that is exactly how a
  // routine's writes would leave its workspace. Every other mode would ask.
  if (shellCallRequestsSandboxEscalation(input)) {
    return refuse(
      `${tool.name} asked to run outside the OS sandbox. A routine runs inside it and writes only in its workspace, ` +
      "and nobody is attached to approve anything else. Do not retry. Run the command without sandbox_permissions, or report that it could not run.",
    );
  }
  const scoped = withRunWorkspace(context, run.roots);
  // Relative shell paths resolve from the routine's folder, not the daemon's.
  const decision = await runWithCwdOverride(runFolder, () =>
    evaluateToolPermission(tool, input, scoped));
  if (decision.behavior === "allow") {
    persistDenialState(context, recordSuccess(tracking()));
    return decision;
  }
  if (decision.behavior === "deny") {
    return refuse(decision.message ?? noApproverRefusalMessage(tool.name), decision.decisionReason);
  }
  const verdict = readOnlyGrantVerdict(
    tool,
    input,
    runFolder,
    run.permissionContext,
    READ_ONLY_GRANT_DEPS,
  );
  if (verdict.granted) {
    const toolResult = await runWithCwdOverride(runFolder, () =>
      resolveToolPermissionResult(tool, input, scoped));
    if (toolResult.behavior !== "ask" && toolResult.behavior !== "deny") {
      persistDenialState(context, recordSuccess(tracking()));
      return unattendedAllowDecision(tool.name, input);
    }
  }
  return refuse(noApproverRefusalMessage(tool.name));
}

async function evaluateToolPermission(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
): Promise<PermissionDecision> {
  // Run the rule-based layer. This handles steps 1a-1g. When it
  // returns a deny, or an ask with a bypass-immune reason
  // (requiresUserInteraction, content ask rule, safetyCheck), that
  // decision is final — step 2 must not have a chance to overturn it.
  const ruleBased = await checkRuleBasedPermissions(tool, input, context);

  if (ruleBased && ruleBased.behavior === "deny") {
    return ruleBased;
  }
  const unattendedResult = await checkUnattendedPolicy(
    tool,
    input,
    context,
    ruleBased,
  );
  if (unattendedResult) {
    return unattendedResult;
  }
  if (ruleBased && ruleBased.behavior === "ask") {
    // checkRuleBasedPermissions only returns ask for
    // requiresUserInteraction / content ask rule / safetyCheck — all
    // bypass-immune. Skip the mode gate entirely for these.
    return ruleBased;
  }

  // When the rule-based layer returned an explicit tool-level allow,
  // use it as the toolResult so step 2 can still observe the updated
  // input. A tool-level allow is NOT bypass-immune — AgenC runs
  // step 2 regardless (and mode=bypass will re-stamp the reason).
  let toolResult: PermissionResult;
  if (ruleBased && ruleBased.behavior === "allow") {
    toolResult = ruleBased;
  } else {
    // No bypass-immune result. Re-invoke the tool permission check so
    // step 3 can convert passthrough → ask. Keeping this as a fresh
    // call (rather than reusing the rule-based layer's internal
    // result) matches AgenC's single-source-of-truth semantics.
    toolResult = {
      behavior: "passthrough" as const,
      message: createPermissionRequestMessage(tool.name),
    };
    if (typeof tool.checkPermissions === "function") {
      try {
        const maybe = tool.checkPermissions(input, context);
        toolResult =
          maybe &&
          typeof (maybe as Promise<PermissionResult>).then === "function"
            ? await (maybe as Promise<PermissionResult>)
            : (maybe as PermissionResult);
      } catch (e) {
        if (isAbortError(e)) throw e;
        toolResult = {
          behavior: "passthrough" as const,
          message: createPermissionRequestMessage(tool.name),
        };
      }
    }
  }

  // Step 2 — mode checks. Survives-bypass ask/deny already returned.
  const gateResult = checkModeGate(tool, input, context, toolResult);
  if (gateResult) {
    return gateResult;
  }

  // Step 3 — convert passthrough → ask.
  if (toolResult.behavior === "passthrough") {
    if (
      toolDoesNotRequireApproval(tool) &&
      tool.requiresUserInteraction?.() !== true
    ) {
      return {
        behavior: "allow" as const,
        updatedInput: input as Record<string, unknown>,
        decisionReason: {
          type: "other" as const,
          reason: "tool does not require approval",
        },
      };
    }
    return {
      behavior: "ask" as const,
      message: createPermissionRequestMessage(tool.name),
      decisionReason: toolResult.decisionReason,
      suggestions: toolResult.suggestions,
      blockedPath: toolResult.blockedPath,
    } as PermissionAskDecision;
  }

  if (toolResult.behavior === "ask") {
    return toolResult as PermissionAskDecision;
  }

  if (toolResult.behavior === "deny") {
    return toolResult as PermissionDenyDecision;
  }

  // Tool allow: honor it (mirrors AgenC — tool.checkPermissions
  // can legitimately return allow for acceptEdits etc.).
  return toolResult as PermissionAllowDecision;
}

async function checkUnattendedPolicy(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
  ruleBased:
    | PermissionAskDecision
    | PermissionDenyDecision
    | PermissionAllowDecision
    | null,
): Promise<PermissionDecision | null> {
  const appState = context.getAppState();
  const permissionContext = context.toolPermissionContext
    ? context.toolPermissionContext(appState)
    : appState.toolPermissionContext;

  const unattended = resolveUnattendedPermissionDecision(
    permissionContext,
    tool.name,
  );

  // The operator denylist is a HARD, bypass-immune deny: an explicit
  // operator deny (daemon `deny: ['system.bash']`) must hold regardless of the
  // session's permission mode, exactly like a tool-level deny rule. The
  // `preserveMode` guard (unattended-policy.ts) keeps the mode at the user's
  // explicit bypassPermissions/plan/acceptEdits choice while still recording
  // the policy, so without consulting the denylist here a --dangerously-bypass-approvals-and-sandbox session
  // (bypassPermissions) would sail past the mode gate and silently waive the
  // operator's denylist. Consulting it before the mode-scoped early return
  // closes that bypass. No denylist configured ⇒ resolve never returns "deny",
  // so behavior is unchanged when no operator denylist is set.
  //
  // A session tool policy (`agent.create` toolPolicy) rides the same floor: a
  // tool outside its enabledTools is denied in every mode, even though the
  // registry already refuses to build it. This is the second of the layers.
  if (unattended.behavior === "deny") {
    return unattended.reason === "tool_policy"
      ? toolPolicyDenyDecision(unattended.toolName)
      : unattendedDenyDecision(unattended.toolName);
  }

  // A run with nobody attached cannot be asked anything, so `pause` never
  // resolves and the run parks until a person cancels it. Under this policy it
  // proceeds alone on read-only work and refuses the rest, which is how the
  // run finishes its report rather than stopping at the first tool.
  //
  // This sits ABOVE the mode gate below on purpose: a routine still carrying
  // permissionMode "plan" keeps `mode: "plan"` through `preserveMode`, so a
  // branch placed after that early return would never run for it.
  if (unattendedPolicyForContext(permissionContext).readOnly) {
    return decideReadOnlyGrant(
      tool,
      input,
      context,
      permissionContext,
      unattended,
    );
  }

  // The allowlist / pause behaviors are the additive subset semantics that
  // `preserveMode` intentionally keeps off under bypassPermissions/plan/
  // acceptEdits — only the deny floor above is bypass-immune. Outside
  // unattended mode the mode gate owns the allow/ask decision from here.
  if (permissionContext.mode !== "unattended") return null;

  if (ruleBased?.behavior === "ask") {
    return unattendedPauseDecision(unattended.toolName, ruleBased);
  }
  if (unattended.behavior === "allow") {
    // Allowlist membership must not auto-execute a tool whose own
    // checkPermissions wants a human in the loop. checkRuleBasedPermissions
    // only surfaces the narrowed ask set (requiresUserInteraction / content
    // ask rule / safetyCheck) as `ruleBased`; a tool-level ask carrying any
    // other decisionReason (e.g. Bash's `bash_parse_unavailable`, which
    // explicitly refuses to silently allow unverifiable shell constructs)
    // reaches here as ruleBased===null. Re-resolve the tool result and pause
    // on ANY ask so the allowlist can't bypass that safeguard.
    const toolResult = await resolveToolPermissionResult(tool, input, context);
    if (toolResult.behavior === "ask") {
      return unattendedPauseDecision(unattended.toolName, null);
    }
    return unattendedAllowDecision(
      unattended.toolName,
      input,
      ruleBased?.behavior === "allow"
        ? getUpdatedInputOrFallback(ruleBased, input)
        : undefined,
    );
  }
  return unattendedPauseDecision(unattended.toolName, null);
}

/**
 * Resolve a tool's own checkPermissions result, defaulting to passthrough
 * on absence or recoverable throw (AbortError rethrows). Mirrors the inline
 * step-1c invocation so the unattended allowlist can observe a tool-level
 * ask before auto-executing.
 */
async function resolveToolPermissionResult(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
): Promise<PermissionResult> {
  if (typeof tool.checkPermissions !== "function") {
    return {
      behavior: "passthrough" as const,
      message: createPermissionRequestMessage(tool.name),
    };
  }
  try {
    const maybe = tool.checkPermissions(input, context);
    return maybe &&
      typeof (maybe as Promise<PermissionResult>).then === "function"
      ? await (maybe as Promise<PermissionResult>)
      : (maybe as PermissionResult);
  } catch (e) {
    if (isAbortError(e)) throw e;
    return {
      behavior: "passthrough" as const,
      message: createPermissionRequestMessage(tool.name),
    };
  }
}

// ---------------------------------------------------------------------------
// Step 4/5 — outer wrapper
// ---------------------------------------------------------------------------

export const hasPermissionsToUseTool: CanUseToolFn = async (
  tool,
  input,
  context,
) => {
  const result = await hasPermissionsToUseToolInner(tool, input, context);

  // Step 4.allow — break a consecutive-denial streak when auto-mode
  // produced a success elsewhere.
  if (result.behavior === "allow") {
    const appState = context.getAppState();
    const state = context.denialTracking ?? appState.denialTracking;
    if (
      appState.toolPermissionContext.mode === "auto" &&
      state.consecutiveDenials > 0
    ) {
      persistDenialState(context, recordSuccess(state));
    }
    context.onDecision?.(result, "ruleBased");
    return result;
  }

  // Step 4.ask — mode-driven transforms.
  if (result.behavior === "ask") {
    const appState = context.getAppState();
    const mode = appState.toolPermissionContext.mode;

    // dontAsk: convert ask → deny.
    if (mode === "dontAsk") {
      const deny: PermissionDenyDecision = {
        behavior: "deny" as const,
        message: dontAskRejectMessage(tool.name),
        decisionReason: {
          type: "other" as const,
          reason: dontAskRejectMessage(tool.name),
        },
      };
      context.onDecision?.(deny, "dontAsk");
      return deny;
    }

    // auto (or plan with autoModeActive): run classifier pipeline.
    const inAutoLoop =
      mode === "auto" ||
      (mode === "plan" && appState.autoModeActive === true);
    if (inAutoLoop) {
      const classifierDecision = await runAutoClassifierPipeline(
        tool,
        input,
        context,
        result,
        appState,
      );
      context.onDecision?.(classifierDecision, "autoClassifier");
      return classifierDecision;
    }

    if (mode === "unattended") {
      context.onDecision?.(result, "ask");
      return result;
    }

    // shouldAvoidPermissionPrompts: no interactive path; rely on
    // permission-request hooks. W2-A does not run hooks itself; the
    // caller (W3) plugs the hook pipeline in via onDecision/ctor. To
    // keep the contract honest here we return `deny:asyncAgent` when
    // the flag is set — matching AgenC's terminal fallthrough
    // when no hook decides.
    if (appState.toolPermissionContext.shouldAvoidPermissionPrompts === true) {
      const deny: PermissionDenyDecision = {
        behavior: "deny" as const,
        message: autoRejectMessage(tool.name),
        decisionReason: {
          type: "asyncAgent" as const,
          reason: "Permission prompts are not available in this context",
        },
      };
      context.onDecision?.(deny, "asyncAgent");
      return deny;
    }

    // Interactive ask — caller (REPL / daemon bridge) shows a dialog.
    context.onDecision?.(result, "ask");
    return result;
  }

  // deny — passthrough.
  context.onDecision?.(result, "ruleBased");
  return result;
};

// ---------------------------------------------------------------------------
// Step 5 — auto-mode classifier pipeline
// ---------------------------------------------------------------------------

async function runAutoClassifierPipeline(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
  askResult: PermissionAskDecision,
  appState: AppStateSnapshot,
): Promise<PermissionDecision> {
  const toolCtx = context.toolPermissionContext
    ? context.toolPermissionContext(appState)
    : appState.toolPermissionContext;

  // Explicit content asks are user review boundaries, even for allowlisted
  // reads and writes a classifier would approve. Modes cannot waive them.
  // Non-classifier-approvable safety checks have the same requirement.
  if (
    (askResult.decisionReason?.type === "rule" &&
      askResult.decisionReason.rule.ruleBehavior === "ask" &&
      askResult.decisionReason.rule.ruleValue.ruleContent !== undefined) ||
    (askResult.decisionReason?.type === "safetyCheck" &&
      askResult.decisionReason.classifierApprovable === false)
  ) {
    if (toolCtx.shouldAvoidPermissionPrompts === true) {
      return {
        behavior: "deny" as const,
        message: askResult.message,
        decisionReason: {
          type: "asyncAgent" as const,
          reason:
            "Permission check requires interactive approval and permission prompts are not available in this context",
        },
      };
    }
    return askResult;
  }

  // 5.2 — requiresUserInteraction always ask.
  if (tool.requiresUserInteraction?.() === true) {
    return askResult;
  }

  // 5.3 — PowerShell requires explicit approval unless build flag set.
  // POWERSHELL_AUTO_MODE is not wired in AgenC; mirror AgenC's
  // default-off behavior.
  if (tool.name === "PowerShell") {
    if (toolCtx.shouldAvoidPermissionPrompts === true) {
      return {
        behavior: "deny" as const,
        message: "PowerShell tool requires interactive approval",
        decisionReason: {
          type: "asyncAgent" as const,
          reason:
            "PowerShell tool requires interactive approval and permission prompts are not available in this context",
        },
      };
    }
    return askResult;
  }

  const denialState =
    context.denialTracking ?? appState.denialTracking;

  // 5.4 — acceptEdits simulation fast-path. Skip for spawn_agent/REPL as in
  // AgenC.
  if (tool.name !== "spawn_agent" && tool.name !== "REPL") {
    const acceptEditsResult = await tryAcceptEditsSimulation(
      tool,
      input,
      context,
    );
    if (acceptEditsResult && acceptEditsResult.behavior === "allow") {
      persistDenialState(context, recordSuccess(denialState));
      return {
        behavior: "allow" as const,
        updatedInput: getUpdatedInputOrFallback(acceptEditsResult, input),
        decisionReason: { type: "mode" as const, mode: "auto" as const },
      };
    }
  }

  // 5.5 — safe-tool allowlist fast-path.
  if (isAutoModeAllowlistedTool(tool.name)) {
    persistDenialState(context, recordSuccess(denialState));
    return {
      behavior: "allow" as const,
      updatedInput: input as Record<string, unknown>,
      decisionReason: { type: "mode" as const, mode: "auto" as const },
    };
  }

  // 5.6 — classifier call.
  const classifierResult = await classifyYoloAction({
    session: context.session,
    messages: readClassifierTranscriptMessages(context.session),
    action: { toolName: tool.name, input },
    tools: [],
    permissionContext: toolCtx,
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  });

  return handleClassifierResult(
    tool,
    classifierResult,
    context,
    askResult,
    denialState,
  );
}

function handleClassifierResult(
  tool: ToolLike,
  classifierResult: YoloClassifierResult,
  context: ToolEvaluatorContext,
  askResult: PermissionAskDecision,
  denialState: DenialTrackingState,
): PermissionDecision {
  const surface = resolveExecutionSurface(context);
  const headless = surface === "headless";

  if (classifierResult.shouldBlock) {
    // Transcript-too-long: permanent in headless, soft-fallback in CLI.
    if (classifierResult.transcriptTooLong === true) {
      if (headless) {
        throw new DOMException(
          "spawn_agent aborted: auto mode classifier transcript exceeded context window in headless mode",
          "AbortError",
        );
      }
      return {
        behavior: "ask" as const,
        message: askResult.message,
        decisionReason: {
          type: "other" as const,
          reason:
            "Auto mode classifier transcript exceeded context window: falling back to manual approval",
        },
        suggestions: askResult.suggestions,
        blockedPath: askResult.blockedPath,
      } as PermissionAskDecision;
    }

    // Unavailable: fail closed iff the gate is closed, otherwise fall
    // through to an interactive ask.
    if (classifierResult.unavailable === true) {
      const gateClosed = !isAutoModeGateEnabled(
        context.session.providerService.environment(),
      );
      if (gateClosed) {
        return {
          behavior: "deny" as const,
          message: buildClassifierUnavailableMessage(
            tool.name,
            classifierResult.model,
          ),
          decisionReason: {
            type: "classifier" as const,
            classifier: "auto-mode",
            reason: "Classifier unavailable",
          },
        };
      }
      return askResult;
    }

    // Classifier blocked — record denial and check limits.
    const newState = recordDenial(denialState);
    persistDenialState(context, newState);

    const limitOutcome = handleDenialLimitExceeded(newState, surface);
    if (limitOutcome.kind === "abort") {
      throw new DOMException(limitOutcome.reason, "AbortError");
    }
    if (limitOutcome.kind === "fallback" || limitOutcome.kind === "reset") {
      if (limitOutcome.kind === "reset") {
        persistDenialState(context, limitOutcome.nextState);
      }
      return {
        behavior: "ask" as const,
        message: askResult.message,
        decisionReason: {
          type: "classifier" as const,
          classifier: "auto-mode",
          reason: `${limitOutcome.reason} Latest blocked action: ${classifierResult.reason}`,
        },
        suggestions: askResult.suggestions,
        blockedPath: askResult.blockedPath,
      } as PermissionAskDecision;
    }

    return {
      behavior: "deny" as const,
      message: buildYoloRejectionMessage(classifierResult.reason),
      decisionReason: {
        type: "classifier" as const,
        classifier: "auto-mode",
        reason: classifierResult.reason,
      },
    };
  }

  // Classifier allowed.
  persistDenialState(context, recordSuccess(denialState));
  return {
    behavior: "allow" as const,
    updatedInput: undefined,
    decisionReason: {
      type: "classifier" as const,
      classifier: "auto-mode",
      reason: classifierResult.reason,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isAbortError(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const name = (e as { name?: string }).name;
  if (name === "AbortError") return true;
  const code = (e as { code?: string }).code;
  return code === "ABORT_ERR";
}

function resolveExecutionSurface(
  context: ToolEvaluatorContext,
): "cli" | "headless" {
  if (context.executionSurface) return context.executionSurface;
  const appState = context.getAppState();
  return appState.toolPermissionContext.shouldAvoidPermissionPrompts === true
    ? "headless"
    : "cli";
}

function getUpdatedInputOrFallback(
  result: PermissionResult,
  fallback: unknown,
): Record<string, unknown> | undefined {
  if ("updatedInput" in result) {
    const updated = result.updatedInput;
    if (updated !== undefined) return updated;
  }
  // Preserve undefined when no fallback shape is record-like; allow
  // returns without an updatedInput are represented as undefined.
  if (fallback && typeof fallback === "object" && !Array.isArray(fallback)) {
    return fallback as Record<string, unknown>;
  }
  return undefined;
}

export function persistDenialState(
  context: ToolEvaluatorContext,
  next: DenialTrackingState,
): void {
  // Prefer the per-request slot; otherwise write to the app-state's
  // snapshot. The in-place mutation matches AgenC's subagent
  // semantics where setAppState is a no-op.
  if (context.denialTracking) {
    // Mutate in place to match AgenC's Object.assign contract.
    (context.denialTracking as { consecutiveDenials: number }).consecutiveDenials =
      next.consecutiveDenials;
    (context.denialTracking as { totalDenials: number }).totalDenials =
      next.totalDenials;
    return;
  }
  const appState = context.getAppState();
  (appState.denialTracking as { consecutiveDenials: number }).consecutiveDenials =
    next.consecutiveDenials;
  (appState.denialTracking as { totalDenials: number }).totalDenials =
    next.totalDenials;
}

async function tryAcceptEditsSimulation(
  tool: ToolLike,
  input: unknown,
  context: ToolEvaluatorContext,
): Promise<PermissionResult | null> {
  if (typeof tool.checkPermissions !== "function") return null;
  try {
    const simulatedContext: ToolEvaluatorContext = {
      ...context,
      getAppState(): AppStateSnapshot {
        const state = context.getAppState();
        return {
          ...state,
          toolPermissionContext: {
            ...state.toolPermissionContext,
            mode: "acceptEdits" as PermissionMode,
          } as ToolPermissionContext,
        };
      },
      toolPermissionContext(
        appState: AppStateSnapshot,
      ): ToolPermissionContext {
        return {
          ...appState.toolPermissionContext,
          mode: "acceptEdits" as PermissionMode,
        } as ToolPermissionContext;
      },
    };
    const maybe = tool.checkPermissions(input, simulatedContext);
    const result =
      maybe && typeof (maybe as Promise<PermissionResult>).then === "function"
        ? await (maybe as Promise<PermissionResult>)
        : (maybe as PermissionResult);
    return result;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Context defaults
// ---------------------------------------------------------------------------

/**
 * Attach the default `toolPermissionContext` helper to an evaluator
 * context. Callers that build their own context shape can skip this
 * and install a custom helper instead.
 */
export function attachContextDefaults(
  context: ToolEvaluatorContext,
): ToolEvaluatorContext {
  if (typeof context.toolPermissionContext !== "function") {
    return {
      ...context,
      toolPermissionContext(appState: AppStateSnapshot): ToolPermissionContext {
        return appState.toolPermissionContext;
      },
    };
  }
  return context;
}
