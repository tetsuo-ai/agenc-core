import { escalationStaysConfined } from "../sandbox/escalation/confinement.js";
/**
 * Tool orchestrator — approval → sandbox → attempt → retry decision
 * pipeline.
 *
 * The core lifecycle:
 *
 *   1. `defaultExecApprovalRequirement(policy, fs_policy)` — the
 *      decision table: read current
 *      approval policy + filesystem sandbox kind to decide
 *      skip / needs_approval / forbidden.
 *   2. **Two-pass sandbox escalation** — first attempt under the
 *      selected sandbox; on a `SandboxDeniedError`, ask a separate
 *      approval to run it without the sandbox (never reusing an earlier
 *      approval of the sandboxed call) and only then retry with the
 *      sandbox disabled.
 *   3. **`requestApproval()`** — consult the registered
 *      `permission-request` hooks first, route auto-reviewed
 *      approvals through the guardian reviewer when configured, then
 *      fall back to the session's approval resolver. If neither is
 *      wired, default deny with `cause: "no_approval_resolver"`.
 *   4. **`defaultToolRetryPolicy`** — classify errors into
 *      transient-retryable (one retry after 500ms), sandbox-denied
 *      (escalate via approval), hard (bubble).
 *
 * Invariants:
 *   I-21 (approval modal ⊥ abort race) — `requestApproval` accepts an
 *        optional `AbortSignal` so the caller can race with the turn
 *        abort controller.
 *   I-44 (stale modal decision) — `ApprovalDecision.decisionAtTurnId`
 *        is the turn stamp callers validate against the current turn.
 *
 * Out of scope here:
 *   - Deferred network approval workflow (`DeferredNetworkApproval`)
 *     is covered by the network-approval tranche.
 *
 * @module
 */

import type { Tool } from "./types.js";
import type { ToolInvocation, ToolPayload } from "./context.js";
import type { PermissionDefaultMode } from "../config/schema.js";
import type { PermissionDecisionHook } from "./hooks.js";
import {
  type ApprovalPolicy as PermissionsApprovalPolicy,
  type ExecApprovalRequirement as PermissionsExecApprovalRequirement,
  type GranularApprovalConfig,
} from "../permissions/approval-policy.js";

export type { GranularApprovalConfig };
import {
  reviewDecisionIsAllow,
  type ReviewDecision as PermissionsReviewDecision,
} from "../permissions/review-decision.js";
import {
  recordPermissionAuditEvent,
  type PermissionAuditDecision,
  type PermissionAuditErrorHandler,
  type PermissionAuditLogger,
} from "../permissions/permission-audit-log.js";
import { SandboxDeniedError } from "../permissions/sandbox.js";
import {
  classifyToolApproval as guardianClassifyToolApproval,
  defaultExecApprovalRequirement as guardianDefaultExecApprovalRequirement,
  requestApproval,
  sandboxKindFromMode as guardianSandboxKindFromMode,
  type ApprovalCtx,
  type ApprovalDecision,
  type ApprovalResolver,
  type GuardianClassifyToolOptions,
  type PermissionRequestHook,
  type RequestApprovalOpts,
  type RequestApprovalResult,
} from "../permissions/guardian/arbiter.js";
import {
  type GuardianApprovalReviewer,
} from "../permissions/guardian/reviewer.js";
import {
  hasAdditionalSandboxPermissions,
  normalizeSandboxPermissionsRequest,
  runtimeAdditionalPermissionsForSandboxRequest,
  runWithoutSandboxApprovalInput,
  runWithoutSandboxQuestion,
  sandboxOverrideForFirstAttempt,
  sandboxPermissionsFromArgs,
  selectFirstAttemptSandbox,
  toolEscalatesOnFailure,
  toolWantsNoSandboxApproval,
  unsandboxedRetryUnavailable,
  type SandboxPermissionsInput,
  type SandboxPermissionsRequest,
  type UnsandboxedRetryUnavailable,
} from "../sandbox/escalation/sandboxing.js";
import type { AdditionalPermissionProfile } from "../sandbox/engine/index.js";
import type { Policy } from "../sandbox/execpolicy/policy.js";
import {
  determineInterceptedExecAction,
  evaluateInterceptedExecPolicy,
  type InterceptedExecAction,
} from "../sandbox/escalation/unix-escalation.js";
import {
  defaultAvailableApprovalDecisions,
} from "../sandbox/escalation/approvals.js";
import { asRecord } from "../utils/record.js";
import { routineRunOptions } from "../session/runtime-options.js";
import { readPendingPhysicalSettlement } from "./physical-settlement.js";
import { indeterminateMcpWriteScope, sandboxRefusedBeforeRunning } from "./runtimes/sandboxing.js";
import { McpFilesystemApprovalRequiredError, mcpFilesystemApprovalReason } from "./runtimes/mcp-filesystem-approval.js";

export { requestApproval };
export type {
  ApprovalCtx,
  ApprovalDecision,
  ApprovalResolver,
  PermissionRequestHook,
  RequestApprovalOpts,
  RequestApprovalResult,
};

export { SandboxDeniedError };

// ─────────────────────────────────────────────────────────────────────
// Policy + mode enums — re-exported from `permissions/` so this file
// remains the stable orchestrator surface while the canonical types
// live in the permissions layer (T11 Wave 1 Agent C).
// ─────────────────────────────────────────────────────────────────────

/** Approval policy selector. */
export type ApprovalPolicy = PermissionsApprovalPolicy;

/**
 * Sandbox mode. Includes `external_sandbox` as a fourth
 * value — the orchestrator receives this from `TurnContext`, but the
 * permissions `SandboxMode` enum is the 3-variant selector. The two
 * keep the overlapping names in sync.
 */
export type SandboxMode =
  | "danger_full_access"
  | "read_only"
  | "workspace_write"
  | "external_sandbox";

/**
 * Filesystem sandbox kind. The permissions layer uses
 * the 2-variant form (`full_access` / `restricted`). The orchestrator
 * keeps a compatibility layer that distinguishes `external_sandbox`
 * as a third kind for the older call sites. Callers that only need
 * the permission decision should import from `permissions/`.
 */
export type FileSystemSandboxKind =
  | "restricted"
  | "unrestricted"
  | "external_sandbox";

/** Per-tool-call approval requirement. */
export type ExecApprovalRequirement = PermissionsExecApprovalRequirement;

/** Review decision returned by the approval pipeline. */
export type ReviewDecision = PermissionsReviewDecision;

// ─────────────────────────────────────────────────────────────────────
// Sandbox-denied error.
// ─────────────────────────────────────────────────────────────────────

/** Classifier used by the retry policy. */
function isSandboxDeniedError(err: unknown): err is SandboxDeniedError {
  return (
    err instanceof SandboxDeniedError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { kind?: string }).kind === "sandbox_denied")
  );
}

// ─────────────────────────────────────────────────────────────────────
// Classifier: does this tool call need approval?
// ─────────────────────────────────────────────────────────────────────

export type ClassifyToolOptions = GuardianClassifyToolOptions;

/**
 * Decide whether a tool call needs approval:
 *
 *   - `never`        → always skip (no approval requested)
 *   - `on_failure`   → skip unless the last attempt failed
 *   - `on_request`   → approve only when the tool explicitly
 *                       marks `requiresApproval=true`
 *   - `granular`     → approve always except read-only tools
 *   - `untrusted`    → approve always
 *
 * Per-tool denylist/allowlist wins. Bash in sandbox `danger_full_access`
 * with `approvalPolicy: 'never'` still skips — user explicitly opted
 * into yolo mode.
 */
export function classifyToolApproval(
  tool: Tool,
  opts: ClassifyToolOptions,
): ExecApprovalRequirement {
  return guardianClassifyToolApproval(tool, opts);
}

// ─────────────────────────────────────────────────────────────────────
// Default approval requirement table
// ─────────────────────────────────────────────────────────────────────

/**
 * Map `SandboxMode` → `FileSystemSandboxKind` (restricted =
 * `workspace_write` / `read_only`, unrestricted = `danger_full_access`,
 * external_sandbox = `external_sandbox`).
 */
export function sandboxKindFromMode(mode: SandboxMode): FileSystemSandboxKind {
  return guardianSandboxKindFromMode(mode);
}

/**
 * Given the current approval policy + the
 * filesystem sandbox kind, return the skip/needs-approval/forbidden
 * decision the orchestrator will apply when a tool did not override
 * the requirement itself.
 *
 * Decision table:
 *
 *   | policy          | fs kind       | decision       |
 *   |-----------------|---------------|----------------|
 *   | never           | any           | skip           |
 *   | on_failure      | any           | skip           |
 *   | on_request      | restricted    | needs_approval |
 *   | on_request      | !restricted   | skip           |
 *   | granular        | restricted    | needs_approval |
 *   | granular        | !restricted   | skip           |
 *   | untrusted       | any           | needs_approval |
 */
export function defaultExecApprovalRequirement(
  policy: ApprovalPolicy,
  fsKind: FileSystemSandboxKind,
  granular?: GranularApprovalConfig,
): ExecApprovalRequirement {
  return guardianDefaultExecApprovalRequirement(policy, fsKind, granular);
}

/**
 * Translate a `ReviewDecision` into the control-flow intent the
 * orchestrator needs: proceed vs reject vs timeout.
 */
export function isApprovalAccepted(decision: ReviewDecision): boolean {
  return reviewDecisionIsAllow(decision);
}

// ─────────────────────────────────────────────────────────────────────
// Retry decision + default policy
// ─────────────────────────────────────────────────────────────────────

export type RetryDecision =
  | { readonly kind: "bubble" }
  | { readonly kind: "retry"; readonly args?: Record<string, unknown>; readonly reason: string; readonly delayMs?: number }
  | { readonly kind: "escalate_sandbox"; readonly reason: string };

/** Heuristic: transient errors we retry once after a short backoff. */
function isTransientError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  return (
    lower.includes("timeout") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("eai_again") ||
    lower.includes("transient")
  );
}

/**
 * Default retry policy. Replaces the
 * previous `{kind: "bubble"}` stub with a real classifier:
 *
 *   - `SandboxDeniedError` → `escalate_sandbox` (the lifecycle
 *     promotes this to an approval prompt + retry with sandbox off).
 *   - transient markers (timeout / econnreset / etimedout) → `retry`
 *     with a 500ms backoff, max one extra attempt.
 *   - anything else → `bubble` (no retry).
 */
export function defaultToolRetryPolicy(err: unknown): RetryDecision {
  if (isSandboxDeniedError(err)) {
    return { kind: "escalate_sandbox", reason: "sandbox denied operation" };
  }
  if (isTransientError(err)) {
    return { kind: "retry", reason: "transient error", delayMs: 500 };
  }
  return { kind: "bubble" };
}

/**
 * Retry only when the operation contract proves replay safe. Caller-stop
 * errors always retain their original physical settlement observer, so a
 * second physical dispatch must never race that observer.
 */
export function retryPolicyForTool(
  tool: Tool,
  error: unknown,
): RetryDecision {
  const decision = defaultToolRetryPolicy(error);
  if (decision.kind !== "retry") return decision;
  if (readPendingPhysicalSettlement(error) !== undefined) {
    return { kind: "bubble" };
  }
  return (tool.recoveryCategory ?? "side-effecting") === "idempotent"
    ? decision
    : { kind: "bubble" };
}

/** Back-compat wrapper (old signature took no args, always bubbled). */
export function defaultRetryPolicy(): RetryDecision {
  return { kind: "bubble" };
}

// ─────────────────────────────────────────────────────────────────────
// Attempt loop
// ─────────────────────────────────────────────────────────────────────

export interface AttemptOpts<T> {
  readonly dispatch: () => Promise<T>;
  readonly onFailure?: (err: unknown) => RetryDecision | Promise<RetryDecision>;
  readonly maxAttempts?: number;
  /** Optional: override the backoff timer hook (tests wire a fast path). */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Run a tool call with bounded retry: attempt once; on
 * failure consult `onFailure`; if it returns `retry` sleep optionally
 * then dispatch again; `escalate_sandbox` bubbles to the caller (the
 * orchestrate-tool-call lifecycle catches it); else bubble the error.
 * Capped at `maxAttempts` (default 2 — one initial + one retry).
 */
export async function attemptWithRetry<T>(opts: AttemptOpts<T>): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 2;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let attempts = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempts += 1;
    try {
      return await opts.dispatch();
    } catch (err) {
      if (attempts >= maxAttempts) throw err;
      const decision = await (opts.onFailure?.(err) ?? defaultRetryPolicy());
      if (decision.kind === "bubble") throw err;
      if (decision.kind === "escalate_sandbox") throw err;
      if (decision.kind === "retry" && decision.delayMs && decision.delayMs > 0) {
        await sleep(decision.delayMs);
      }
      // retry continues the loop
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// Lifecycle — approval → sandbox → attempt → retry-after-approval
// ─────────────────────────────────────────────────────────────────────

export interface OrchestrateToolCallOpts<T> {
  readonly tool: Tool;
  readonly approvalCtx: ApprovalCtx;
  readonly signal?: AbortSignal;
  readonly approvalPolicy: ApprovalPolicy;
  readonly requestedApprovalPolicy?: ApprovalPolicy;
  readonly sandboxMode: SandboxMode;
  readonly sandboxPermissions?: SandboxPermissionsInput;
  readonly execPolicy?: Policy;
  readonly payload?: ToolPayload;
  readonly mcpServerTrusted?: (server: string) => boolean;
  /** Per-tool overrides (denylist/allowlist). */
  readonly toolAllowlist?: ReadonlySet<string>;
  readonly toolDenylist?: ReadonlySet<string>;
  /**
   * Optional `GranularApprovalConfig` accompanying `"granular"` policy —
   * AgenC behavior (`AskForApproval::Granular(GranularConfig)`). Piped
   * into `classifyToolApproval` and the fs-policy fallback so
   * `allows_sandbox_approval == false` yields `forbidden` instead of
   * `needs_approval`, and into `wantsNoSandboxApproval` gating on
   * sandbox-denied escalation.
   */
  readonly granular?: GranularApprovalConfig;
  readonly approvalArgs?: Record<string, unknown>;
  /** Attempt executor — receives the selected sandbox mode. The caller
   *  may gate the actual FS/network constraints internally. Should
   *  throw `SandboxDeniedError` on sandbox denial. */
  readonly dispatch: (
    sandbox: SandboxMode,
    context: {
      readonly approvalResolved: boolean;
      readonly mcpNoFsWritesApproved?: boolean;
      readonly additionalPermissions?: AdditionalPermissionProfile;
    },
  ) => Promise<T>;
  /** Approval pipeline plumbing. */
  readonly permissionHooks?: ReadonlyArray<PermissionRequestHook>;
  readonly permissionDecisionHooks?: ReadonlyArray<PermissionDecisionHook>;
  readonly guardianApprovalReviewer?: GuardianApprovalReviewer;
  readonly approvalResolver?: ApprovalResolver;
  readonly getActiveTurnId?: () => string | null;
  readonly permissionAuditLogger?: PermissionAuditLogger;
  readonly onPermissionAuditError?: PermissionAuditErrorHandler;
  /** Emitted when approval falls through to default-deny. */
  readonly onNoApprovalResolver?: (ctx: ApprovalCtx) => void;
  /** Transient retry budget (defaults to 2 = one retry). */
  readonly maxAttempts?: number;
  /** Testing hook. */
  readonly sleep?: (ms: number) => Promise<void>;
}

// ─────────────────────────────────────────────────────────────────────
// Tool capability readers for sandbox-denial retry behavior. The live
// implementation lives in sandbox/escalation so the security-sensitive
// policy is testable at the sandbox destination and the orchestrator
// stays a thin lifecycle consumer.
// ─────────────────────────────────────────────────────────────────────

/**
 * Default `true`. A tool that returns `false` bails with the original
 * `SandboxDeniedError` instead of prompting for approval. Read-only
 * tools can opt out so a sandbox denial does not propose running them
 * unsandboxed.
 */
export function escalateOnFailure(tool: Tool): boolean {
  return toolEscalatesOnFailure(tool);
}

/**
 * Decides whether the runtime should ASK for approval to retry without
 * the sandbox after a `SandboxDeniedError`.
 *
 * Policy table:
 *   - `OnFailure`                         → true
 *   - `UnlessTrusted` (= "untrusted")     → true
 *   - `Never`                             → false
 *   - `OnRequest`                         → false
 *   - `Granular(config)`                  → `config.sandbox_approval`
 *
 * A tool may override by exposing a `wantsNoSandboxApproval` field on
 * its object. When absent, the default table above applies.
 */
export function wantsNoSandboxApproval(
  tool: Tool,
  policy: ApprovalPolicy,
  granular?: GranularApprovalConfig,
): boolean {
  return toolWantsNoSandboxApproval(tool, policy, granular);
}

function mapDefaultPermissionMode(mode: PermissionDefaultMode): ApprovalPolicy {
  switch (mode) {
    case "never":
      return "never";
    case "on-failure":
      return "on_failure";
    case "on-request":
      return "on_request";
    case "untrusted":
      return "untrusted";
    default: {
      const _exhaustive: never = mode;
      void _exhaustive;
      return "on_request";
    }
  }
}

function effectiveApprovalPolicyForTool(
  tool: Tool,
  fallback: ApprovalPolicy,
): ApprovalPolicy {
  return tool.defaultPermissionMode !== undefined
    ? mapDefaultPermissionMode(tool.defaultPermissionMode)
    : fallback;
}

/**
 * When an approval was refused. `before_execution`: the call never ran.
 * `sandbox_escalation`: the call already ran once inside the sandbox, the
 * sandbox blocked it, and the refused approval was for running it again
 * without the sandbox.
 */
export type ApprovalRejectionStage = "before_execution" | "sandbox_escalation";
/**
 * For a refused `sandbox_escalation`: whether the sandbox refused the call
 * before it ran (`before_running`, the runtime gate) or from inside the
 * running call (`while_running`).
 */
export type SandboxRefusalTiming = "before_running" | "while_running";
const ROUTINE_SANDBOX_ONLY_REASON =
  "routine commands run only inside the OS sandbox";
const ROUTINE_SANDBOX_ONLY_MESSAGE =
  "This routine's commands run only inside the OS sandbox and write only in its workspace, " +
  "and this one would have run outside it or with wider access. Nobody is attached to approve that. " +
  "Do not retry; use a command the sandbox allows, or report that it could not run.";
const ROUTINE_NO_APPROVER_REASON =
  "routine run has no approver";
function routineNoApproverMessage(toolName: string): string {
  return (
    `${toolName} needs approval in this routine's permission mode, and a scheduled run has ` +
    "nobody attached to give it. Do not retry. Write what you found into your final answer instead."
  );
}

export class ApprovalRejectedError extends Error {
  readonly kind = "approval_rejected" as const;
  readonly decision: ReviewDecision;
  /** Where the decision came from; absent for callers that predate it. */
  readonly source?: RequestApprovalResult["source"];
  readonly stage: ApprovalRejectionStage;
  /** Set with stage `sandbox_escalation`: when the sandbox refused the call. */
  readonly sandboxRefusal?: SandboxRefusalTiming;
  constructor(
    message: string,
    decision: ReviewDecision,
    source?: RequestApprovalResult["source"],
    stage: ApprovalRejectionStage = "before_execution",
    sandboxRefusal?: SandboxRefusalTiming,
  ) {
    super(message);
    this.name = "ApprovalRejectedError";
    this.decision = decision;
    if (source !== undefined) this.source = source;
    this.stage = stage;
    if (sandboxRefusal !== undefined) this.sandboxRefusal = sandboxRefusal;
  }
}

/**
 * True for a denial a person made on the session's approval prompt. Such
 * results end the turn after the batch so the model cannot loop on the same
 * call, the way a user rejection does in the reference harness. A resolver
 * denial without user provenance (the live broker refusing a request itself,
 * a non-interactive client's auto-denial) is a policy answer: the model keeps
 * the turn and can say what was not permitted.
 *
 * A default denial (no resolver exists at all) is deliberately excluded:
 * nobody could ever approve, so ending the turn would only cut off the
 * model's text answer. A resolver-less subagent must still be able to
 * report that the tool is not permitted and finish; its message already
 * says not to retry, and the identical-failing-call guard stops any loop.
 */
export function approvalDenialEndsTurn(err: ApprovalRejectedError): boolean {
  return (
    err.decision.kind === "denied" &&
    err.decision.decidedBy === "user" &&
    err.source === "resolver"
  );
}

function resolveApprovalSignal(
  opts: OrchestrateToolCallOpts<unknown>,
): AbortSignal | undefined {
  if (opts.signal) return opts.signal;
  if (opts.approvalCtx.signal) return opts.approvalCtx.signal;
  const sessionSignal =
    opts.approvalCtx.invocation.session?.abortController?.signal;
  if (sessionSignal) return sessionSignal;
  return undefined;
}

function approvalRejectionMessage(
  result: RequestApprovalResult,
  toolName: string,
): string {
  if (result.source === "resolver" && result.decision.kind === "denied" && result.reason?.trim()) {
    return `Permission denied: ${toolName}. ${result.reason}`;
  }
  if (result.reason !== undefined && result.reason.trim().length > 0) {
    return result.reason;
  }
  if (result.source === "default_deny") {
    return (
      `Not permitted: ${toolName} cannot run in this session because no ` +
      "approval resolver is available to allow it. Do not retry this call; " +
      "use a different tool or ask the user."
    );
  }
  if (result.decision.kind === "timed_out") {
    return "approval timed out";
  }
  if (result.decision.kind === "abort") {
    return "approval aborted";
  }
  if (result.source === "resolver") {
    // The resolver may be a live prompt or an automated policy; the text
    // stays true for both. "Permission denied:" is the prefix the TUI
    // denial renderer recognizes.
    return (
      `Permission denied: ${toolName} was denied by this session's approval ` +
      "resolver. Do not retry the same call; choose a different approach or " +
      "ask the user how to proceed."
    );
  }
  return "rejected by user";
}

/**
 * What the model reads when running a refused call without the sandbox was
 * not approved: the refusal, that the unsandboxed run did not happen, and
 * not to retry it unchanged. A person's denial keeps the "Permission
 * denied:" prefix the TUI denial renderer recognizes.
 */
function runWithoutSandboxRejectionMessage(
  result: RequestApprovalResult,
  toolName: string,
  refusal: string,
): string {
  const refused =
    `The sandbox refused ${toolName}${refusal.length > 0 ? ` (${refusal})` : ""}, ` +
    "and running it without the sandbox was not approved.";
  const advice = "Do not retry the same call; choose a different approach or ask the user how to proceed.";
  if (result.source === "resolver" && result.decision.kind === "denied") {
    // Clients that send the decision's own name as its reason add nothing.
    const reason = result.reason?.trim();
    const extra = reason && reason !== result.decision.kind ? ` ${reason}` : "";
    return `Permission denied: ${refused}${extra} ${advice}`;
  }
  if (result.source === "default_deny") {
    return `${refused} No approval resolver is available in this session to allow it. ${advice}`;
  }
  return `${refused} ${approvalRejectionMessage(result, toolName)}`;
}

type SandboxPermissionApprovalAction =
  | { readonly kind: "none" }
  | { readonly kind: "granted"; readonly reason: string }
  | { readonly kind: "prompt"; readonly reason: string }
  | { readonly kind: "deny"; readonly reason: string };

function sandboxApprovalExplanation(scope: string, justification: string | undefined): string {
  const reason = justification?.trim();
  return reason ? `${scope} ${reason}` : `${scope} This permission is separate from approval to run the command with sandbox limits.`;
}

function sandboxPermissionApprovalAction(opts: {
  readonly request: SandboxPermissionsRequest;
  readonly approvalPolicy: ApprovalPolicy;
  readonly granular?: GranularApprovalConfig;
  /**
   * The session runs in the `bypassPermissions` mode. Bypass suppresses the
   * approval a sandbox request would otherwise prompt for, so the request is
   * granted the way an approval would grant it. The `never` approval policy
   * outside bypass still denies: there nobody chose to skip the question.
   */
  readonly bypassPermissions?: boolean;
  readonly justification?: string;
  readonly escalationConfined?: boolean;
}): SandboxPermissionApprovalAction {
  switch (opts.request.kind) {
    case "default":
      return { kind: "none" };
    case "require_escalated":
      if (opts.bypassPermissions === true) {
        return {
          kind: "granted",
          reason: "sandbox escalation granted by the bypass permission mode",
        };
      }
      if (opts.approvalPolicy === "never") {
        return {
          kind: "deny",
          reason:
            "sandbox escalation requires approval, but approval policy is never",
        };
      }
      if (
        opts.approvalPolicy === "granular" &&
        opts.granular?.sandbox_approval === false
      ) {
        return {
          kind: "deny",
          reason: "sandbox escalation is disabled by granular policy",
        };
      }
      return {
        kind: "prompt",
        reason: sandboxApprovalExplanation(opts.escalationConfined === true
          ? "Allow network access for this command; workspace limits remain."
          : "Run outside the sandbox for this command.", opts.justification),
      };
    case "with_additional_permissions":
      if (!hasAdditionalSandboxPermissions(opts.request.additionalPermissions)) {
        return { kind: "none" };
      }
      if (opts.bypassPermissions === true) {
        return {
          kind: "granted",
          reason:
            "additional sandbox permissions granted by the bypass permission mode",
        };
      }
      if (opts.approvalPolicy === "never") {
        return {
          kind: "deny",
          reason:
            "additional sandbox permissions require approval, but approval policy is never",
        };
      }
      if (
        opts.approvalPolicy === "granular" &&
        opts.granular?.request_permissions === false
      ) {
        return {
          kind: "deny",
          reason:
            "additional sandbox permissions are disabled by granular policy",
        };
      }
      return {
        kind: "prompt",
        reason: sandboxApprovalExplanation("Allow extra sandbox permissions for this command.", opts.justification),
      };
    default: {
      const _exhaustive: never = opts.request;
      return _exhaustive;
    }
  }
}

function approvalContextForSandboxPermissions(
  request: SandboxPermissionsRequest,
): Partial<ApprovalCtx> {
  switch (request.kind) {
    case "default":
      return {};
    case "require_escalated":
      return {
        availableDecisions: defaultAvailableApprovalDecisions({}),
      };
    case "with_additional_permissions":
      if (!hasAdditionalSandboxPermissions(request.additionalPermissions)) {
        return {};
      }
      return {
        additionalPermissions: request.additionalPermissions,
        availableDecisions: defaultAvailableApprovalDecisions({
          additionalPermissions: request.additionalPermissions,
        }),
      };
    default: {
      const _exhaustive: never = request;
      return _exhaustive;
    }
  }
}

/**
 * Orchestrate a single tool call.
 *
 * Flow:
 *
 *   1. Compute the `ExecApprovalRequirement`. A tool may override via
 *      `requiresApproval` / `isReadOnly`; if not, we fall back to
 *      `defaultExecApprovalRequirement(policy, fs_kind)`.
 *   2. If `forbidden` → throw `ApprovalRejectedError("forbidden")`.
 *      If `needs_approval` → run the approval pipeline; non-accept
 *      answers throw `ApprovalRejectedError`.
 *   3. Select the initial sandbox (`bypass` from `skip.bypassSandbox`
 *      or the session mode). Dispatch inside `attemptWithRetry` so
 *      transient errors get one bounded retry.
 *   4. If the first attempt (or its retry) throws
 *      `SandboxDeniedError`: ask a separate approval to run it without
 *      the sandbox, then retry the tool with
 *      `sandbox = "danger_full_access"` (sandbox disabled). An approval of
 *      the sandboxed call never covers that retry.
 */
export async function orchestrateToolCall<T>(
  opts: OrchestrateToolCallOpts<T>,
): Promise<T> {
  const approvalSignal = resolveApprovalSignal(opts);
  const effectiveApprovalPolicy = effectiveApprovalPolicyForTool(
    opts.tool,
    opts.approvalPolicy,
  );
  // Step 1 — approval classification.
  //
  // The tool-side classifier is the FALLBACK shape. When it returns a
  // concrete `Skip` or `Forbidden`, the orchestrator never upgrades that into
  // `NeedsApproval` by re-running the default table. AgenC previously
  // did exactly that upgrade for `skip` with `bypassSandbox=false`,
  // which could promote a read-only tool under `granular + restricted`
  // to `needs_approval` even though `classifyToolApproval` had already
  // decided to skip. That upgrade is removed — `skip` is now final.
  const resolvedSandboxPermissions =
    opts.sandboxPermissions ??
    (opts.approvalArgs !== undefined
      ? sandboxPermissionsFromArgs(opts.approvalArgs)
      : { kind: "default" as const });
  const normalizedSandboxPermissions =
    normalizeSandboxPermissionsRequest(resolvedSandboxPermissions);
  // Extract the session-wide permission mode so the arbiter can short-
  // circuit under --dangerously-bypass-approvals-and-sandbox (mode === bypassPermissions). Without this the
  // arbiter ran a separate approvalPolicy gate that ignored mode and
  // surfaced "approve every call" overlays even after the user opted
  // out at the mode level. See GAP-PE-GUARDIAN-YOLO-LEAK.
  const sessionMode = (opts.approvalCtx.invocation as {
    session?: { permissionModeRegistry?: { current?: () => unknown } };
  }).session?.permissionModeRegistry?.current?.();
  const isBypassPermissionsMode =
    asRecord(sessionMode)?.mode === "bypassPermissions";
  // A scheduled routine run: nobody is attached, and its commands never run
  // outside the OS sandbox, whatever an exec-policy rule, an escalation
  // request or a sandbox denial would otherwise select.
  const routineRun =
    routineRunOptions(opts.approvalCtx.invocation.session) !== undefined;
  const routineWithoutApprover =
    routineRun &&
    asRecord(asRecord(sessionMode)?.unattendedPolicy)?.noApprover === true;
  const toolRequirement = classifyToolApproval(opts.tool, {
    approvalPolicy: effectiveApprovalPolicy,
    sandboxMode: opts.sandboxMode,
    ...(isBypassPermissionsMode ? { bypassPermissions: true } : {}),
    ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
    ...(opts.mcpServerTrusted !== undefined
      ? { mcpServerTrusted: opts.mcpServerTrusted }
      : {}),
    ...(opts.toolAllowlist !== undefined ? { toolAllowlist: opts.toolAllowlist } : {}),
    ...(opts.toolDenylist !== undefined ? { toolDenylist: opts.toolDenylist } : {}),
    ...(opts.granular !== undefined ? { granular: opts.granular } : {}),
  });

  let requirement = toolRequirement;
  const sandboxPermissionApproval = sandboxPermissionApprovalAction({
    request: normalizedSandboxPermissions,
    escalationConfined: escalationStaysConfined(opts.approvalCtx.invocation.session),
    justification: (normalizedSandboxPermissions.kind !== "default" ? normalizedSandboxPermissions.justification : undefined)
      ?? (typeof opts.approvalArgs?.justification === "string" ? opts.approvalArgs.justification : undefined),
    approvalPolicy: effectiveApprovalPolicy,
    granular: opts.granular,
    // A host-required prompt for running outside the sandbox needs its own decision.
    bypassPermissions: isBypassPermissionsMode && opts.approvalCtx.runsWithoutSandbox !== true,
  });
  const execPolicyAction = evaluateLocalShellExecPolicyAction({
    policy: opts.execPolicy,
    payload: opts.payload,
    approvalPolicy: effectiveApprovalPolicy,
    sandboxMode: opts.sandboxMode,
    sandboxPermissions: resolvedSandboxPermissions,
    granular: opts.granular,
  });
  if (execPolicyAction?.kind === "deny") {
    await recordApprovalRequirementOutcome(
      opts,
      { kind: "forbidden", reason: execPolicyAction.reason },
      effectiveApprovalPolicy,
    );
    throw new ApprovalRejectedError(execPolicyAction.reason, { kind: "denied" });
  }
  if (sandboxPermissionApproval.kind === "deny") {
    await recordApprovalRequirementOutcome(
      opts,
      { kind: "forbidden", reason: sandboxPermissionApproval.reason },
      effectiveApprovalPolicy,
    );
    throw new ApprovalRejectedError(sandboxPermissionApproval.reason, {
      kind: "denied",
    });
  }
  if (
    execPolicyAction?.kind === "prompt" &&
    toolRequirement.kind !== "forbidden"
  ) {
    requirement = {
      kind: "needs_approval",
      reason: execPolicyAction.reason,
    };
  }
  if (
    sandboxPermissionApproval.kind === "prompt" &&
    toolRequirement.kind !== "forbidden"
  ) {
    requirement = {
      kind: "needs_approval",
      reason: sandboxPermissionApproval.reason,
    };
  }
  if (
    execPolicyAction?.kind === "run" &&
    toolRequirement.kind !== "forbidden" &&
    sandboxPermissionApproval.kind !== "prompt"
  ) {
    requirement = {
      kind: "skip",
      bypassSandbox: execPolicyAction.execution.kind === "unsandboxed",
    };
  }

  if (requirement.kind === "forbidden") {
    await recordApprovalRequirementOutcome(opts, requirement, effectiveApprovalPolicy);
    throw new ApprovalRejectedError(requirement.reason, { kind: "denied" });
  }

  let alreadyApproved = false;
  const policyBypass =
    (execPolicyAction?.kind === "run" ||
      execPolicyAction?.kind === "prompt") &&
    execPolicyAction.execution.kind === "unsandboxed";
  const sandboxOverride = policyBypass
    ? { kind: "bypass_sandbox" as const, reason: "approval_requirement" as const }
    : sandboxOverrideForFirstAttempt(resolvedSandboxPermissions, toolRequirement);
  const requestedAdditionalPermissions =
    runtimeAdditionalPermissionsForSandboxRequest(normalizedSandboxPermissions);

  if (
    routineRun &&
    (
      (sandboxOverride.kind === "bypass_sandbox" &&
        opts.sandboxMode !== "danger_full_access") ||
      requestedAdditionalPermissions !== undefined
    )
  ) {
    await recordApprovalRequirementOutcome(
      opts,
      { kind: "forbidden", reason: ROUTINE_SANDBOX_ONLY_REASON },
      effectiveApprovalPolicy,
    );
    throw new ApprovalRejectedError(ROUTINE_SANDBOX_ONLY_MESSAGE, { kind: "denied" });
  }
  const firstSandbox = selectFirstAttemptSandbox(opts.sandboxMode, sandboxOverride) as SandboxMode;
  const mcpFilesystemApproval =
    (firstSandbox === "workspace_write" || firstSandbox === "read_only") &&
      opts.tool.mcpInfo !== undefined && opts.approvalArgs !== undefined
      ? indeterminateMcpWriteScope(
          opts.tool, opts.approvalArgs, opts.approvalCtx.invocation.turn?.cwd ?? process.cwd(),
        )
      : undefined;
  if (mcpFilesystemApproval !== undefined) {
    const services = opts.approvalCtx.invocation.session.services;
    const runtimeOptions = services.runtimeOptions;
    if (routineRun || runtimeOptions?.nonInteractive === true ||
        services.deferInteractiveApprovals !== undefined ||
        (opts.requestedApprovalPolicy ?? opts.approvalPolicy) === "never" ||
        opts.approvalResolver === undefined ||
        (opts.approvalPolicy === "granular" && opts.granular?.sandbox_approval === false)) {
      throw new McpFilesystemApprovalRequiredError(mcpFilesystemApproval);
    }
    requirement = { kind: "needs_approval", reason: mcpFilesystemApprovalReason(mcpFilesystemApproval) };
  }
  if (routineWithoutApprover && requirement.kind === "needs_approval") {
    // Nobody can answer: refuse now instead of waiting for a person.
    await recordApprovalRequirementOutcome(
      opts,
      { kind: "forbidden", reason: ROUTINE_NO_APPROVER_REASON },
      effectiveApprovalPolicy,
    );
    throw new ApprovalRejectedError(
      routineNoApproverMessage(opts.approvalCtx.toolName),
      { kind: "denied" },
    );
  }

  if (requirement.kind === "skip") {
    await recordApprovalRequirementOutcome(opts, requirement, effectiveApprovalPolicy);
  }

  if (requirement.kind === "needs_approval") {
    const approvalReason = requirement === toolRequirement
      ? opts.approvalCtx.retryReason ?? requirement.reason
      : requirement.reason;
    const approvalCtx: ApprovalCtx = {
      ...opts.approvalCtx,
      ...(mcpFilesystemApproval !== undefined ? { mcpFilesystemApproval } : {}),
      ...(opts.tool.requiresUserInteraction?.() === true
        ? { requiresUserInteraction: true }
        : {}),
      ...(approvalReason !== undefined
        ? { retryReason: approvalReason }
        : {}),
      ...approvalContextForSandboxPermissions(normalizedSandboxPermissions),
    };
    const approval = await requestApproval({
      ctx: approvalCtx,
      ...(approvalSignal !== undefined ? { signal: approvalSignal } : {}),
      ...(opts.permissionHooks !== undefined ? { hooks: opts.permissionHooks } : {}),
      ...(opts.permissionDecisionHooks !== undefined
        ? { permissionDecisionHooks: opts.permissionDecisionHooks }
        : {}),
      ...(opts.approvalArgs !== undefined ? { args: opts.approvalArgs } : {}),
      ...(opts.guardianApprovalReviewer !== undefined
        ? { guardianApprovalReviewer: opts.guardianApprovalReviewer }
        : {}),
      ...(opts.approvalResolver !== undefined ? { resolver: opts.approvalResolver } : {}),
      ...(opts.getActiveTurnId !== undefined ? { getActiveTurnId: opts.getActiveTurnId } : {}),
      ...(opts.onNoApprovalResolver !== undefined
        ? { onNoResolver: opts.onNoApprovalResolver }
        : {}),
    });
    await recordApprovalPolicyOutcome(opts, approvalCtx, approval, {
      stage: "initial_approval",
    });
    if (!isApprovalAccepted(approval.decision)) {
      throw new ApprovalRejectedError(
        approvalRejectionMessage(approval, approvalCtx.toolName),
        approval.decision,
        approval.source,
      );
    }
    alreadyApproved = true;
  }
  const additionalPermissions =
    (alreadyApproved && sandboxPermissionApproval.kind === "prompt") ||
    sandboxPermissionApproval.kind === "granted"
      ? requestedAdditionalPermissions
      : undefined;

  // Step 2 — first attempt with bounded transient retry.
  try {
    return await attemptWithRetry({
      dispatch: () =>
        opts.dispatch(firstSandbox, {
          approvalResolved: alreadyApproved,
          ...(mcpFilesystemApproval !== undefined && alreadyApproved ? { mcpNoFsWritesApproved: true } : {}),
          ...(additionalPermissions !== undefined
            ? { additionalPermissions }
            : {}),
        }),
      onFailure: (error) => retryPolicyForTool(opts.tool, error),
      ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
      ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
    });
  } catch (err) {
    if (!isSandboxDeniedError(err)) throw err;

    // A routine run never reruns a command outside the OS sandbox, and never
    // asks anyone whether it may: the original denial stands.
    if (routineRun) {
      await recordSandboxPolicyOutcome(opts, "sandbox_escalation_not_allowed");
      throw err;
    }

    // Read-only or otherwise-opting-out tools bail with the original
    // sandbox denial instead of requesting approval to rerun unsandboxed.
    if (!escalateOnFailure(opts.tool)) {
      await recordSandboxPolicyOutcome(opts, "sandbox_escalation_disabled");
      throw err;
    }

    // For approval policy `never` / `on_request` (without
    // network-approval context, which is not plumbed yet), the orchestrator
    // surfaces the original sandbox denial and never prompts. Only
    // policies that want the approval path continue into the escalation
    // pipeline below.
    if (!wantsNoSandboxApproval(opts.tool, effectiveApprovalPolicy, opts.granular)) {
      await recordSandboxPolicyOutcome(opts, "sandbox_escalation_not_allowed");
      throw err;
    }

    // Nothing to ask about: the refused attempt already ran without the OS
    // sandbox (its refusal names a path that stays protected even then), the
    // tool's own card collects its input, or the session never leaves its
    // sandbox. The original denial stands.
    const unavailable = unsandboxedRetryUnavailable({
      refusedSandbox: firstSandbox,
      tool: opts.tool,
      confinedSession: escalationStaysConfined(opts.approvalCtx.invocation.session),
    });
    if (unavailable !== undefined) {
      await recordSandboxPolicyOutcome(opts, `sandbox_escalation_${unavailable}`);
      throw err;
    }

    // Step 3: a separate approval to run without the sandbox, every time.
    // Approving the call (its permission card, a session grant, extra
    // sandbox permissions) only ever let it run inside the sandbox, so that
    // approval never covers this retry. The request names the tool, the
    // refusal and what approving changes; its input carries the same mark as
    // an explicit require_escalated request, which keeps hooks, the guardian
    // and session grants from taking it for the sandboxed call.
    const refusal = typeof err.message === "string" ? err.message : "";
    const escalationCtx: ApprovalCtx = {
      ...opts.approvalCtx,
      retryReason: runWithoutSandboxQuestion({
        toolName: opts.approvalCtx.toolName,
        refusal,
        approvedSandboxedRun: alreadyApproved,
      }),
      runsWithoutSandbox: true,
      availableDecisions: defaultAvailableApprovalDecisions({}),
    };
    const approval = await requestApproval({
      ctx: escalationCtx,
      ...(approvalSignal !== undefined ? { signal: approvalSignal } : {}),
      ...(opts.permissionHooks !== undefined ? { hooks: opts.permissionHooks } : {}),
      ...(opts.permissionDecisionHooks !== undefined
        ? { permissionDecisionHooks: opts.permissionDecisionHooks }
        : {}),
      ...(opts.approvalArgs !== undefined
        ? { args: runWithoutSandboxApprovalInput(opts.approvalArgs) }
        : {}),
      ...(opts.guardianApprovalReviewer !== undefined
        ? { guardianApprovalReviewer: opts.guardianApprovalReviewer }
        : {}),
      ...(opts.approvalResolver !== undefined ? { resolver: opts.approvalResolver } : {}),
      ...(opts.getActiveTurnId !== undefined ? { getActiveTurnId: opts.getActiveTurnId } : {}),
      ...(opts.onNoApprovalResolver !== undefined
        ? { onNoResolver: opts.onNoApprovalResolver }
        : {}),
    });
    await recordApprovalPolicyOutcome(opts, escalationCtx, approval, {
      stage: "sandbox_escalation",
    });
    if (!isApprovalAccepted(approval.decision)) {
      // Only the unsandboxed retry is refused. An attempt that ran inside
      // the sandbox before its refusal keeps its effect records; one the
      // runtime gate refused never ran. The turn-stop text says which.
      throw new ApprovalRejectedError(
        runWithoutSandboxRejectionMessage(approval, escalationCtx.toolName, refusal),
        approval.decision,
        approval.source,
        "sandbox_escalation",
        sandboxRefusedBeforeRunning(err) ? "before_running" : "while_running",
      );
    }

    // Retry with sandbox disabled.
    return await opts.dispatch("danger_full_access", {
      approvalResolved: true,
      ...(additionalPermissions !== undefined
        ? { additionalPermissions }
        : {}),
    });
  }
}

type TerminalApprovalRequirement =
  | Extract<ExecApprovalRequirement, { readonly kind: "skip" }>
  | Extract<ExecApprovalRequirement, { readonly kind: "forbidden" }>;

async function recordApprovalRequirementOutcome(
  opts: OrchestrateToolCallOpts<unknown>,
  requirement: TerminalApprovalRequirement,
  effectiveApprovalPolicy: ApprovalPolicy,
): Promise<void> {
  await recordPermissionAuditEvent(
    opts.permissionAuditLogger,
    {
      eventKind: "policy_outcome",
      decision: requirement.kind === "skip" ? "approved" : "denied",
      source: "approval-classifier",
      subjectType: "tool_execution",
      toolName: opts.approvalCtx.toolName,
      callId: opts.approvalCtx.callId,
      sessionId: readAuditSessionId(opts.approvalCtx.invocation),
      reasonCode: approvalRequirementReasonCode(
        opts,
        requirement,
        effectiveApprovalPolicy,
      ),
      metadata: {
        approvalSource: "classifier",
        approvalStage: "approval_classification",
        policySource: effectiveApprovalPolicy,
      },
    },
    opts.onPermissionAuditError,
  );
}

async function recordSandboxPolicyOutcome(
  opts: OrchestrateToolCallOpts<unknown>,
  reasonCode:
    | "sandbox_escalation_disabled"
    | "sandbox_escalation_not_allowed"
    | `sandbox_escalation_${UnsandboxedRetryUnavailable}`,
): Promise<void> {
  await recordPermissionAuditEvent(
    opts.permissionAuditLogger,
    {
      eventKind: "policy_outcome",
      decision: "denied",
      source: "sandbox-policy",
      subjectType: "tool_execution",
      toolName: opts.approvalCtx.toolName,
      callId: opts.approvalCtx.callId,
      sessionId: readAuditSessionId(opts.approvalCtx.invocation),
      reasonCode,
      metadata: {
        approvalSource: "classifier",
        approvalStage: "sandbox_escalation",
      },
    },
    opts.onPermissionAuditError,
  );
}

function approvalRequirementReasonCode(
  opts: OrchestrateToolCallOpts<unknown>,
  requirement: TerminalApprovalRequirement,
  effectiveApprovalPolicy: ApprovalPolicy,
): string {
  if (requirement.kind === "forbidden") {
    if (opts.toolDenylist?.has(opts.tool.name)) return "tool_denylisted";
    if (
      effectiveApprovalPolicy === "granular" &&
      opts.granular !== undefined &&
      !opts.granular.sandbox_approval
    ) {
      return "sandbox_approval_forbidden";
    }
    return "approval_forbidden";
  }

  if (opts.toolAllowlist?.has(opts.tool.name)) return "tool_allowlisted";
  if (opts.tool.defaultPermissionMode !== undefined) {
    return `default_permission_${opts.tool.defaultPermissionMode.replace(/-/g, "_")}_skipped`;
  }
  if (opts.payload?.kind === "tool_search") return "tool_search_skipped";
  if (
    opts.payload?.kind === "mcp" &&
    opts.mcpServerTrusted?.(opts.payload.server) === true
  ) {
    return "trusted_mcp_skipped";
  }
  if (requirement.bypassSandbox) return "policy_never_sandbox_bypass";
  switch (effectiveApprovalPolicy) {
    case "never":
      return "policy_never_skipped";
    case "on_failure":
      return "policy_on_failure_first_attempt";
    case "on_request":
      return "policy_on_request_skipped";
    case "granular":
      return "granular_read_only_or_unrestricted_skipped";
    case "untrusted":
      return "approval_skipped";
    default: {
      const _exhaustive: never = effectiveApprovalPolicy;
      void _exhaustive;
      return "approval_skipped";
    }
  }
}

async function recordApprovalPolicyOutcome(
  opts: OrchestrateToolCallOpts<unknown>,
  ctx: ApprovalCtx,
  result: RequestApprovalResult,
  metadata: { readonly stage: "initial_approval" | "sandbox_escalation" },
): Promise<void> {
  await recordPermissionAuditEvent(
    opts.permissionAuditLogger,
    {
      eventKind: "policy_outcome",
      decision: auditDecisionFromReviewDecision(result.decision),
      source: `approval-${result.source}`,
      subjectType: "tool_execution",
      toolName: ctx.toolName,
      callId: ctx.callId,
      sessionId: readAuditSessionId(ctx.invocation),
      reasonCode: approvalReasonCode(result),
      metadata: {
        approvalSource: result.source,
        approvalStage: metadata.stage,
      },
    },
    opts.onPermissionAuditError,
  );
}

function auditDecisionFromReviewDecision(
  decision: ReviewDecision,
): PermissionAuditDecision {
  return reviewDecisionIsAllow(decision) ? "approved" : "denied";
}

function approvalReasonCode(result: RequestApprovalResult): string {
  if (reviewDecisionIsAllow(result.decision)) {
    return `approved_${result.source}`;
  }
  if (result.source === "default_deny") return "default_deny";
  if (result.source === "aborted") return "aborted";
  if (result.decision.kind === "timed_out") return "timed_out";
  if (result.decision.kind === "abort") return "aborted";
  return `denied_${result.source}`;
}

function readAuditSessionId(
  invocation: ToolInvocation,
): string | undefined {
  if (
    typeof invocation !== "object" ||
    invocation === null ||
    !("session" in invocation)
  ) {
    return undefined;
  }
  const value = (
    (invocation as { readonly session?: unknown }).session as
      | { readonly conversationId?: unknown }
      | undefined
  )?.conversationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function evaluateLocalShellExecPolicyAction(opts: {
  readonly policy?: Policy;
  readonly payload?: ToolPayload;
  readonly approvalPolicy: ApprovalPolicy;
  readonly sandboxMode: SandboxMode;
  readonly sandboxPermissions: SandboxPermissionsInput;
  readonly granular?: GranularApprovalConfig;
}): InterceptedExecAction | null {
  if (opts.policy === undefined || opts.payload?.kind !== "local_shell") {
    return null;
  }
  const command = opts.payload.params.command;
  const program = command[0];
  if (program === undefined || program.length === 0) {
    return null;
  }
  const evaluated = evaluateInterceptedExecPolicy({
    policy: opts.policy,
    program,
    argv: command,
    unmatchedCommandContext: {
      approvalPolicy: opts.approvalPolicy,
      fileSystemSandboxKind: sandboxModeToEscalationFsKind(opts.sandboxMode),
      sandboxPermissions: opts.sandboxPermissions,
    },
    parseShellWrapper: true,
  });
  return determineInterceptedExecAction({
    evaluation: evaluated.evaluation,
    approvalPolicy: opts.approvalPolicy,
    sandboxPermissions: opts.sandboxPermissions,
    ...(opts.granular !== undefined ? { granular: opts.granular } : {}),
  });
}

function sandboxModeToEscalationFsKind(
  mode: SandboxMode,
): FileSystemSandboxKind {
  switch (mode) {
    case "danger_full_access":
      return "unrestricted";
    case "external_sandbox":
      return "external_sandbox";
    case "read_only":
    case "workspace_write":
      return "restricted";
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}
