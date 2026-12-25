import { inPipeSession } from "../../utils/pipe-session.js";
import { leanForegroundLimit, LEAN_PROCESS_REFUSAL } from "../../session/light-request/processes.js";
import { resolveLightRequest } from "../../session/light-request/settings.js";
import { sessionDurableMemoryDirectoriesOf } from "../../services/extractMemories/memory-paths.js";
import { canonicalAuthorityPath, protectDesktopAuthority } from "../../sandbox/desktop-authority-protection.js";
import { observationCapableShell } from "../side-effect-free-shell.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { Tool, ToolExecutionInjectedArgs, ToolPreflightFailure, ToolResult } from "../types.js";
import { safeStringify } from "../types.js";
import { notifyExecEscalationDiscovery, notifyExecSessionDiscovery } from "../exec-session-discovery.js";
import { classifyShellWorkspaceWritePolicy } from "../../llm/shell-write-policy.js";
import { oneShotFastModeActive } from "../../one-shot-fast-mode.js";
import {
  deferredShellWorkspaceMutationPermission,
  shellAdditionalWriteRoots,
  shellBypassesApprovalsAndSandbox,
  shellWorkspaceMutationPermission,
} from "./shell-mutation-permission.js";
import { preflightSelfTermination, preflightShellWorkspaceWritePolicy } from "./shell-preflight.js";
import { foldDefaultSandboxPermission } from "./sandbox-permission-values.js";
import { recordSessionRead, resolveSessionId } from "./filesystem.js";
import { rememberShellSession, trackOwnShellChanges, type ShellCommandScope } from "./own-shell-changes.js";
import { isCompletePrintedOutput, rememberPrintedOutput, stableWorkspaceText } from "./printed-read-proof.js";
import type { BashToolConfig } from "./types.js";
import { UnifiedExecError, UnifiedExecUnavailableError } from "../../unified-exec/types.js";
import { UnifiedExecProcessManager } from "../../unified-exec/process-manager.js";
import {
  execUnavailableToolResult,
  withAdmissionResumedNotice,
} from "./exec-unavailable.js";
import { execCommandRunsConcurrently } from "../read-only-shell-concurrency.js";
import type {
  BusyWaitWake,
  ExecCommandToolOutput,
  UnifiedExecProcessManagerLike,
  UnifiedExecRuntimeSandbox,
} from "../../unified-exec/types.js";
import { processOwnerIdFromToolArgs, execOwnerBindingFromToolArgs } from "../../unified-exec/process-ownership.js";
import type {
  NetworkSandboxPolicy,
  WindowsSandboxLevel,
} from "../../sandbox/engine/index.js";
import type {
  BlockedRequestObserver,
  NetworkPolicyDecider,
} from "../../sandbox/network-policy.js";
import {
  missingSandboxExecutionBoundary,
  readSandboxExecutionBroker,
  readSandboxExecutionSurface,
  SandboxExecutionError,
  type SandboxExecutionSurface,
} from "../../sandbox/execution-broker.js";
import { isSearchOrReadBashCommand } from "../../utils/bash/commands.js";
import {
  backgroundStartedNoteOncePerSession,
  formatUnifiedExecToolContent,
  residualNoteOncePerSession,
  serverCheckNoteOncePerSession,
  unifiedExecCodeModeResult,
  withSessionEndNotices,
} from "./exec-result-format.js";
import {
  findUnwaitedBackgroundJob,
  isPosixShell,
  unwaitedBackgroundJobMessage,
} from "./background-job-refusal.js";
import { buildRecoverableToolFailureMetadata } from "../result-metadata.js";
import { nonEmptyString as asString } from "../../utils/stringUtils.js";
import { createToolEffectDispositionEvidence } from "../effect-boundary.js";
import { readInvokingSession, readToolRuntimeContext } from "../runtimes/context.js";
import { deepSeekSubshellBackgroundGuardEnabled } from "./subshell-background-mode.js";
import { busyWaitWakeFor } from "./exec-wait-wake.js";
import { localServerGuidance } from "./local-server-guidance.js";
import { execProcessNamespaceNotice } from "./exec-process-namespace.js";
import { execNetworkFailureNotice } from "./exec-network-failure.js";
import {
  execSandboxDenialNotice,
  sandboxEscalationGrant,
  worktreeWriteDenialNotice,
  type SandboxEscalationGrant,
} from "./exec-sandbox-denial.js";
import { parseSandboxPermissionsArgs } from "../../sandbox/escalation/sandboxing.js";
import { readReadOnlyInspectionInvocation, readReadOnlyShellInvocation } from "../../permissions/readonly-inspection.js";
import { readOnlyCommandNotice } from "./exec-read-only-notice.js";
import { isDangerousCommand } from "../../permissions/bash.js";
import { shellCallRequestsSandboxEscalation } from "../../permissions/read-only-grant.js";
import { getRuleByContentsForTool } from "../../permissions/rules.js";
import type { PermissionResult } from "../../permissions/types.js";
import {
  permissionProfileForRuntimeContext,
  runtimeChildTempRoot,
  runtimePlatformSandboxStatus,
  sandboxModeRequiresPlatformIsolation,
} from "../runtimes/sandboxing.js";
import { routineRunOptions } from "../../session/runtime-options.js";
import {
  confineProfileToWorktree,
  type WorktreeWriteConfinement,
} from "../../sandbox/worktree-confinement.js";

export interface ExecCommandToolConfig extends BashToolConfig {
  readonly lightMode?: boolean;
  /** Provider-scoped opt-in for smaller model-facing footers; structured results stay intact. */
  readonly compactResults?: () => boolean;
  readonly allowedPaths?: readonly string[];
  readonly unifiedExecManager?: UnifiedExecProcessManagerLike;
  /** Advertise the continuation tool before a yielded handle reaches the model. */
  readonly onSessionYielded?: () => void;
  /**
   * Whether the exec_command description this session sees already says how
   * to check a server (tools/light-presentation.ts LIGHT_GLM_SERVER_CHECKS).
   * Every request carries it then, so the result notes leave it out.
   */
  readonly serverChecksDescribed?: () => boolean;
  /**
   * A sandbox notice on this result tells the model to retry with
   * sandbox_permissions: present exec_command's full schema on the next
   * request, so the field is there to use (a lean schema hides it).
   */
  readonly onEscalationAdvised?: () => void;
  /**
   * The session restored the hard timeout (config.toml `exec_hard_timeout`
   * or `AGENC_EXEC_HARD_TIMEOUT`, tools/system/exec-timeout-mode.ts): a
   * command that reaches timeoutMs is stopped instead of continuing as a
   * session.
   */
  readonly hardTimeout?: () => boolean;
  /** Lean without process tools must not yield a session the model cannot poll. */
  readonly foregroundOnly?: () => boolean;
  /**
   * Whether a Light command still using CPU at the end of its yield keeps
   * the call waiting (`AGENC_EXEC_WAIT_WHILE_BUSY`, tools/system/exec-wait-mode.ts).
   */
  readonly waitWhileBusy?: () => boolean;
  /** Opt-in DeepSeek guard for a literal subshell whose background job would be lost. */
  readonly subshellBackgroundGuard?: () => boolean;
}

/**
 * How this call's session answers a retry outside the sandbox. A
 * permission-mode allow runs an attempt under `never`, but an escalation
 * request still meets the session's own policy: read that one. `fallback`
 * covers a call without a runtime context (direct tool use).
 */
export function execEscalationGrant(
  args: Record<string, unknown>,
  fallback: SandboxEscalationGrant,
): SandboxEscalationGrant {
  const runtimeContext = readToolRuntimeContext(args);
  if (runtimeContext === undefined) return fallback;
  return sandboxEscalationGrant(
    runtimeContext.requestedApprovalPolicy ?? runtimeContext.approvalPolicy,
    {
      sandboxMode: runtimeContext.requestedSandboxMode,
      session: runtimeContext.invocation.session,
    },
  );
}

const PLAIN_INTERACTIVE_SHELL_RE =
  /^\s*(?:(?:\/[\w.-]+)+\/)?(?:bash|dash|ksh|sh|zsh)(?:\s+-[A-Za-z]*[il][A-Za-z]*)*\s*$/u;
/**
 * Light waits up to the yield ceiling for a command without an explicit yield, so builds and test
 * runs that pass the 10 s default return their result instead of a session_id the model must poll
 * with another model call. Explicit yields, tty and detached processes keep their own windows.
 */
export const LIGHT_DEFAULT_EXEC_YIELD_TIME_MS = 30_000;

/**
 * What ends this call's busy wait early, with the command still running: a
 * prompt queued for its session, which the turn delivers after the tool
 * phase, or the start of its run's deadline reserve
 * (tools/system/exec-wait-wake.ts). Nothing without an invoking session.
 */
export function busyWaitWakeArg(
  args: Readonly<Record<string, unknown>>,
): { readonly busyWaitWake?: () => BusyWaitWake } {
  const wake = busyWaitWakeFor(readInvokingSession(args));
  return wake === undefined ? {} : { busyWaitWake: wake };
}

/**
 * Whether a Light command still using CPU when its yield passes keeps this
 * call waiting until it exits or stops using CPU, bounded (process manager
 * `waitWhileBusy`), instead of returning a session_id the model polls with
 * another model call. Only a foreground, non-tty command whose yield is the
 * default or longer: `background: true`, tty, detach and a shorter explicit
 * yield ask for control back early. Off with `AGENC_EXEC_WAIT_WHILE_BUSY=0`
 * and in Standard sessions.
 */
function waitsWhileBusy(
  config: ExecCommandToolConfig | undefined,
  args: Readonly<Record<string, unknown>>,
  launch: { readonly background: boolean; readonly tty: boolean | undefined },
): boolean {
  if (config?.lightMode !== true || config.waitWhileBusy?.() !== true) return false;
  if (launch.background || launch.tty === true || args.detach === true) return false;
  const requestedYield = asNumber(args.yield_time_ms);
  return requestedYield === undefined || requestedYield >= LIGHT_DEFAULT_EXEC_YIELD_TIME_MS;
}

/**
 * How long `background: true` waits before returning the session: long
 * enough that a command which fails at once (not found, bad flag) reports its
 * error, short enough that the call returns while the job starts.
 */
export const BACKGROUND_START_YIELD_TIME_MS = 1_000;

/**
 * Refuse a command whose `nohup`/`setsid`/`disown` or trailing `&` job would
 * be stopped a moment after it starts (background-job-refusal.ts). Only for
 * POSIX shells and only where exec_command contains the command: a detached
 * service and an interactive PTY keep their own semantics.
 */
function unwaitedBackgroundJobFailure(
  args: Readonly<Record<string, unknown>>,
  defaultShell: string,
  config?: ExecCommandToolConfig,
): ToolPreflightFailure | null {
  if (args.detach === true || args.tty === true) return null;
  const cmd = asString(args.cmd);
  if (cmd === undefined) return null;
  const shell = asString(args.shell)?.trim() || defaultShell;
  if (!isPosixShell(shell)) return null;
  const invokingSession = readInvokingSession(args);
  const includeSubshell = invokingSession === undefined
    ? config?.subshellBackgroundGuard?.() === true
    : deepSeekSubshellBackgroundGuardEnabled(
        invokingSession.services?.provider?.name,
        invokingSession.services?.providerEnvironment ?? {},
      );
  const job = findUnwaitedBackgroundJob(cmd, { includeSubshell });
  return job === undefined ? null : { code: "background-job", message: unwaitedBackgroundJobMessage(job) };
}

const PATH_ARG = /^[A-Za-z0-9_./@+-]+$/u;

/**
 * One read step of a `;`/`&&` chain: cat of named files or an explicit line window of one file.
 */
type ShellReadStep =
  | { readonly kind: "full"; readonly paths: readonly string[] }
  | { readonly kind: "lines"; readonly path: string; readonly start: number; readonly end: number };

/**
 * Simple commands of a command line as the shell would see them: `;`-separated lists of `&&`-joined
 * steps, where a step is a `|` pipeline of commands and a list may end in `|| true`. Single and
 * double quotes and backslash escapes are honored, so quoted text never separates anything. Any
 * other shell syntax (redirection other than a literal 2>/dev/null, substitution, expansion,
 * subshells, groups, background jobs, `|&`, other `||` forms, newlines) fails closed, and so does
 * any empty command bash would reject as a syntax error (only a single trailing `;` may end a line).
 *
 * `all` holds every command. `ran` holds the single-command steps that certainly ran when the shell
 * exited on its own and whose standard output is the line's own: the first step of every list (made
 * only of chain-safe commands, the shell reaches every `;`) and, when the line exited 0, every step
 * of a final list without `|| true` (exit 0 means none failed). A later step of another list may have
 * been skipped by a failed `&&`; a final `|| true` makes exit 0 say nothing about the steps before
 * it; a pipeline element writes into the next one.
 */
function shellSteps(cmd: string, exitedZero: boolean): { readonly all: string[][]; readonly ran: string[][] } | undefined {
  const lists: { readonly steps: string[][][]; readonly orTrue: boolean }[] = [];
  let steps: string[][][] = [];
  let pipeline: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  // After `||`: the rest of the list must be exactly `true`.
  let orTrue = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    pipeline.push(words);
    words = [];
  };
  const endStep = (): boolean => {
    endCommand();
    const step = pipeline;
    pipeline = [];
    if (step.some(command => command.length === 0)) return false;
    if (orTrue) return step.length === 1 && step[0]!.length === 1 && step[0]![0] === "true";
    steps.push(step);
    return true;
  };
  const endList = (): boolean => {
    if (!endStep()) return false;
    lists.push({ steps, orTrue });
    steps = [];
    orTrue = false;
    return true;
  };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (ch === "'") {
      const close = cmd.indexOf("'", i + 1);
      if (close < 0) return undefined;
      word += cmd.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (ch === "\"") {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== "\""; j += 1) {
        if (cmd[j] === "$" || cmd[j] === "`") return undefined;
        if (cmd[j] === "\\") {
          // POSIX: inside double quotes a backslash escapes only $ ` " \ and newline; before any
          // other character it stays part of the word.
          if (j + 1 >= cmd.length) return undefined;
          if ("$`\"\\\n".includes(cmd[j + 1]!)) j += 1;
          else word += "\\";
        }
        word += cmd[j]!;
      }
      if (j >= cmd.length) return undefined;
      inWord = true;
      i = j;
    } else if (ch === "\\") {
      if (i + 1 >= cmd.length || cmd[i + 1] === "\n") return undefined;
      word += cmd[i + 1]!;
      inWord = true;
      i += 1;
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if (ch === ";") {
      if (!endList()) return undefined;
    } else if (ch === "&" && cmd[i + 1] === "&") {
      if (orTrue || !endStep()) return undefined;
      i += 1;
    } else if (ch === "|" && cmd[i + 1] === "|") {
      if (orTrue || !endStep()) return undefined;
      orTrue = true;
      i += 1;
    } else if (ch === "|" && cmd[i + 1] !== "&") {
      if (orTrue) return undefined;
      endCommand();
    } else if (ch === ">" && !inWord) {
      return undefined;
    } else if (ch === ">" && word === "2" && cmd.startsWith(">/dev/null", i) && /^(?:[ \t;&|]|$)/u.test(cmd.slice(i + 10, i + 11))) {
      word = "";
      inWord = false;
      i += 9;
    } else if ("|<>`$(){}&\n\r#*?[]~!".includes(ch)) {
      return undefined;
    } else {
      word += ch;
      inWord = true;
    }
  }
  const trailingSemicolon = /;[ \t]*$/u.test(cmd) && lists.length > 0 && steps.length === 0 &&
    pipeline.length === 0 && words.length === 0 && !inWord && !orTrue;
  if (!trailingSemicolon && !endList()) return undefined;
  const all: string[][] = [];
  const ran: string[][] = [];
  lists.forEach((list, index) => {
    for (const step of list.steps) all.push(...step);
    if (list.orTrue) all.push(["true"]);
    const certain = exitedZero && index === lists.length - 1 && !list.orTrue ? list.steps : list.steps.slice(0, 1);
    for (const step of certain) if (step.length === 1) ran.push(step[0]!);
  });
  return { all, ran };
}

/**
 * Commands that cannot end, replace or redirect the shell's own execution, so when the shell exits
 * on its own every `;` step of a chain made only of them ran. Anything else (exit, exec, eval, source, set,
 * trap, return, functions, variable assignments, unknown commands) fails the whole chain closed.
 */
/** Shells whose parsing of quotes, `;`, `&&`, `|` and `|| true` matches shellSteps. */
const POSIX_SH_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash"]);

const CHAIN_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  "cat", "sed", "head", "tail", "printf", "echo", "ls", "pwd", "git", "rg", "grep", "find", "wc", "nl", "true",
]);

/** Interpreter version probes models append to read chains; each prints a version and exits. */
const VERSION_PROBES: ReadonlyMap<string, readonly string[]> = new Map([
  ["node", ["--version", "-v"]],
  ["python3", ["--version", "-V"]],
  ["python", ["--version", "-V"]],
]);

/** An allowlisted command, an exact version probe, or `cd` to the absolute path it already runs in. */
function chainSafe(words: readonly string[], cwd: string): boolean {
  const [name, ...rest] = words;
  if (name === undefined) return false;
  if (CHAIN_SAFE_COMMANDS.has(name)) return true;
  if (name === "cd") return rest.length === 1 && isAbsolute(rest[0]!) && resolve(rest[0]!) === resolve(cwd);
  return rest.length === 1 && VERSION_PROBES.get(name)?.includes(rest[0]!) === true;
}

function shellReadSteps(cmd: string, cwd: string, exitedZero: boolean): ShellReadStep[] {
  const steps: ShellReadStep[] = [];
  const parsed = shellSteps(cmd, exitedZero);
  // Every command must be safe, including steps a short-circuit may have skipped:
  // "printf x && exit 0; cat a" ends the shell before the cat.
  if (parsed === undefined || parsed.all.some(words => !chainSafe(words, cwd))) return steps;
  for (const words of parsed.ran) {
    const [name, ...rest] = words;
    if (name === "cat" && rest.length > 0 && rest.every(word => PATH_ARG.test(word) && !word.startsWith("-"))) {
      steps.push({ kind: "full", paths: rest });
      continue;
    }
    const range = name === "sed" && rest.length === 3 && rest[0] === "-n" ? /^(\d+),(\d+)p$/u.exec(rest[1]!) : null;
    if (range !== null && PATH_ARG.test(rest[2]!) && !rest[2]!.startsWith("-")) {
      steps.push({ kind: "lines", path: rest[2]!, start: Number(range[1]), end: Number(range[2]) });
      continue;
    }
    if (name !== "head") continue;
    const count = rest.length === 3 && rest[0] === "-n" ? rest[1]!
      : rest.length === 2 && /^-n?\d+$/u.test(rest[0]!) ? rest[0]!.replace(/^-n?/u, "") : undefined;
    const path = rest[rest.length - 1];
    if (count !== undefined && /^\d+$/u.test(count) && path !== undefined && PATH_ARG.test(path) && !path.startsWith("-")) {
      steps.push({ kind: "lines", path, start: 1, end: Number(count) });
    }
  }
  return steps;
}

/**
 * Light records the reads a model makes through the shell for the read-before-write gate: a `cat`
 * step of a `;`/`&&` chain is a full read of each named file whose exact current content appears in
 * the output. A `sed -n 'A,Bp' file` or `head -n N file` step counts only if it shows the whole file.
 * Partial shell views do not authorize edits. The shell must have exited on its own, untruncated with no live
 * session; after a nonzero exit only the first step of each `;` list counts. The
 * model has then seen the current text, which is what the gate asks for (GPT models read this way:
 * 0.2 to 0.3 gate refusals per benchmark task, each costing a FileRead and a retry).
 */
export async function recordShellReads(params: {
  readonly cmd: string;
  readonly output: ExecCommandToolOutput;
  readonly cwd: string;
  readonly allowedPaths: readonly string[];
  readonly args: Record<string, unknown>;
}): Promise<void> {
  const { output } = params;
  // A null exit code means the shell did not exit on its own (a signal, or still running).
  const visible = formatUnifiedExecToolContent(output, true);
  if (!isCompletePrintedOutput(output, visible)) return;
  const sessionId = resolveSessionId(params.args);
  if (sessionId === undefined) return;
  const steps = shellReadSteps(params.cmd, params.cwd, output.exitCode === 0);
  if (steps.length === 0 || steps.length > 16) return;
  for (const step of steps) {
    for (const rawPath of step.kind === "full" ? step.paths : [step.path]) {
      const file = await stableWorkspaceText(resolve(params.cwd, rawPath), params.allowedPaths, params.args);
      if (file === undefined) continue;
      if (step.kind === "full") {
        if (!visible.includes(file.text)) continue;
        recordSessionRead(sessionId, file.canonical, {
          content: file.text.split(/\r?\n/u).join("\n"),
          timestamp: file.mtimeMs,
          viewKind: "full",
          rawContent: file.text,
        });
        continue;
      }
      const lines = file.text.split(/\r?\n/u);
      if (step.start < 1 || step.end < step.start || step.start > lines.length) continue;
      const window = lines.slice(step.start - 1, Math.min(step.end, lines.length));
      const shown = window.join("\n");
      if (shown.length === 0 || !visible.replace(/\r\n/gu, "\n").includes(shown)) continue;
      const whole = step.start === 1 && step.end >= lines.length;
      if (!whole) continue;
      recordSessionRead(sessionId, file.canonical, {
        content: lines.join("\n"), timestamp: file.mtimeMs, viewKind: "full", rawContent: file.text,
      });
    }
  }
}
const MCP_TOOL_NAME_RE = /\bmcp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+\b/u;
const DIRECT_MCP_TOOL_COMMAND_RE =
  /^\s*mcp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+(?:\s|$|\()/u;

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isPlainInteractiveShellCommand(command: string): boolean {
  return PLAIN_INTERACTIVE_SHELL_RE.test(command);
}

function isMcpShellPlaceholderCommand(command: string): boolean {
  // Every refusal below contains either MCP or the MCP-free simulation
  // phrase. Ordinary commands need only this scan; possible matches still
  // receive the complete routing checks, including case and word boundaries.
  if (!/mcp|\bdirect\s+call\s+simulation\b/iu.test(command)) return false;
  const trimmed = command.trim();
  if (DIRECT_MCP_TOOL_COMMAND_RE.test(trimmed)) return true;
  if (/\battempting\s+direct\s+mcp\s+call\b/iu.test(trimmed)) return true;
  if (/\bdirect\s+(?:mcp\s+)?call\s+simulation\b/iu.test(trimmed)) {
    return true;
  }
  if (
    /\bmcp\b/iu.test(trimmed) &&
    /\b(simulat(?:e|ed|ion)|fake|placeholder|stand[- ]?in|actual\s+mcp\s+tool|need\s+to\s+call)\b/iu.test(trimmed)
  ) {
    return true;
  }
  return (
    MCP_TOOL_NAME_RE.test(trimmed) &&
    /\b(simulat(?:e|ed|ion)|fake|placeholder|stand[- ]?in|direct)\b/iu.test(trimmed)
  );
}

/**
 * The sandbox permission fields a tool takes when it may need a wider sandbox
 * than the turn's default: exec_command for the command it starts, write_stdin
 * for a session exec_command started that way. The orchestrator reads them
 * from any tool's arguments.
 */
export const SANDBOX_PERMISSION_INPUT_PROPERTIES = {
  sandbox_permissions: {
    // Only the three documented modes. The former `{type:"object"}`
    // alternative invited a shape no parser accepted, so a model could
    // send an escalation request that was discarded without a word.
    type: "string",
    enum: ["default", "require_escalated", "with_additional_permissions"],
    description:
      "Sandbox escalation mode. Scoped permissions go in additional_permissions.",
  },
  additional_permissions: {
    type: "object",
    properties: {
      network: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        additionalProperties: false,
      },
      file_system: {
        type: "object",
        properties: {
          read: { type: "array", items: { type: "string" } },
          write: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
    description:
      'Scoped permissions to request alongside sandbox_permissions "with_additional_permissions".',
  },
  justification: {
    type: "string",
    description: "Why elevated execution is needed, when applicable.",
  },
} as const;

export function runtimeSandboxForExec(
  args: Record<string, unknown>,
  fallbackCwd: string,
  surface?: SandboxExecutionSurface,
): UnifiedExecRuntimeSandbox | undefined {
  const executionSurface = surface ??
    readSandboxExecutionSurface(args) ??
    "tool";
  const context = readToolRuntimeContext(args);
  const broker = readSandboxExecutionBroker(args);
  if (context === undefined) {
    if (broker === undefined) {
      throw missingSandboxExecutionBoundary(executionSurface);
    }
    return broker.runtimeSandbox(executionSurface);
  }
  const worktreeConfinement = broker?.worktreeConfinement;
  const attempt = sandboxedAttempt(context, worktreeConfinement);
  if (attempt === undefined) return undefined;
  const platformSandbox = runtimePlatformSandboxStatus(context);
  if (!platformSandbox.available) {
    throw new SandboxExecutionError({
      code: "sandbox_required_unavailable",
      surface: executionSurface,
      status: {
        kind: "unavailable",
        mode: attempt.context.sandboxMode,
        platform: process.platform,
        reason: platformSandbox.reason ?? "platform sandbox is unavailable",
        remediation:
          "Run `agenc doctor`; configure a trusted sandbox helper or select danger-full-access explicitly.",
        ...(platformSandbox.agencLinuxSandboxExe !== undefined
          ? { helperPath: platformSandbox.agencLinuxSandboxExe }
          : {}),
      },
    });
  }
  const turn = context.invocation.turn as {
    readonly agencLinuxSandboxExe?: unknown;
    readonly config?: {
      readonly agencLinuxSandboxExe?: unknown;
      readonly features?: unknown;
      readonly permissions?: {
        readonly windowsSandboxPrivateDesktop?: unknown;
      };
      readonly sandboxAllowGpu?: unknown;
      readonly sandboxPersistentSession?: unknown;
    };
    readonly features?: unknown;
    readonly sandboxAllowLocalBinding?: unknown;
    readonly sandboxPersistentSession?: unknown;
    readonly network?: unknown;
    readonly networkSandboxPolicy?: unknown;
    readonly cwd?: unknown;
    readonly windowsSandboxLevel?: unknown;
    readonly windowsSandboxPrivateDesktop?: unknown;
  };
  const sandboxPolicyCwd = resolve(
    stringValue(turn.cwd) ?? fallbackCwd,
  );
  const sessionTempRoot =
    context.invocation.session.services.runtimeOptions.sessionTempRoot;
  if (sessionTempRoot === undefined) {
    throw new SandboxExecutionError({
      code: "sandbox_surface_uncovered",
      surface: executionSurface,
      status: {
        kind: "unavailable",
        mode: context.sandboxMode,
        platform: process.platform,
        reason:
          "authenticated runtime session has no captured temp-root authority",
        remediation: "Create the session through the canonical runtime ingress.",
      },
    });
  }
  const network = networkPolicy(turn.networkSandboxPolicy);
  const networkInterfaces = networkPolicyInterfaces(turn.network);
  const routineRun = routineRunOptions(context.invocation.session) !== undefined;
  const childTempRoot = runtimeChildTempRoot(context, sessionTempRoot, sandboxPolicyCwd);
  let profile = permissionProfileForRuntimeContext(attempt.context, {
    cwd: sandboxPolicyCwd,
    ...(network !== undefined ? { network } : {}),
  });
  // Tool attempts build their own per-call profile instead of using the
  // broker profile. Carry the same trusted memory reservations to this path;
  // file tools continue to use the ordinary runtime profile and carve-outs.
  for (const memoryRoot of sessionDurableMemoryDirectoriesOf(context.invocation.session, sandboxPolicyCwd)?.roots ?? []) {
    profile = protectDesktopAuthority(profile, canonicalAuthorityPath(memoryRoot));
  }
  return {
    permissionProfile: worktreeChildProfile(profile, worktreeConfinement, {
      escalated: attempt.escalated,
      cwd: sandboxPolicyCwd,
      tempRoot: childTempRoot,
    }),
    // A routine run and a worktree child never widen their sandbox: the
    // profile above already folded in (and confined) anything granted.
    ...(context.additionalPermissions !== undefined && !routineRun &&
        worktreeConfinement === undefined
      ? { additionalPermissions: context.additionalPermissions }
      : {}),
    sandboxPolicyCwd,
    sessionTempRoot: childTempRoot,
    preference: "require",
    ...(booleanValue(turn.sandboxAllowLocalBinding) === true ? { network: { allowLocalBinding: true } } : {}),
    ...(booleanValue(turn.sandboxPersistentSession ?? turn.config?.sandboxPersistentSession) === false ? { persistentSession: false } : {}),
    ...(booleanValue(turn.config?.sandboxAllowGpu) === true
      ? { allowGpu: true }
      : {}),
    windowsSandboxLevel: windowsSandboxLevel(turn.windowsSandboxLevel),
    windowsSandboxPrivateDesktop: booleanValue(
      turn.windowsSandboxPrivateDesktop,
    ) ?? booleanValue(turn.config?.permissions?.windowsSandboxPrivateDesktop) ?? false,
    ...(platformSandbox.agencLinuxSandboxExe !== undefined
      ? { agencLinuxSandboxExe: platformSandbox.agencLinuxSandboxExe }
      : {}),
    ...(networkInterfaces.policyDecider !== undefined
      ? { networkPolicyDecider: networkInterfaces.policyDecider }
      : {}),
    ...(networkInterfaces.blockedRequestObserver !== undefined
      ? { blockedRequestObserver: networkInterfaces.blockedRequestObserver }
      : {}),
  };
}

type RuntimeAttemptContext = NonNullable<ReturnType<typeof readToolRuntimeContext>>;

/**
 * The context an attempt's sandbox is built from, or undefined when the
 * attempt runs without one. A worktree child's commands write inside its
 * worktree only: in a session that runs under the OS sandbox, an attempt the
 * orchestrator runs without it (require_escalated, an exec-policy rule) keeps
 * that confinement, over the workspace-write profile. Otherwise a
 * bypassPermissions session, which grants escalation without asking, would
 * undo it on the model's first request.
 */
function sandboxedAttempt(
  context: RuntimeAttemptContext,
  confinement: WorktreeWriteConfinement | undefined,
): { readonly context: RuntimeAttemptContext; readonly escalated: boolean } | undefined {
  if (sandboxModeRequiresPlatformIsolation(context.sandboxMode)) {
    return { context, escalated: false };
  }
  if (
    confinement === undefined ||
    !sandboxModeRequiresPlatformIsolation(context.requestedSandboxMode)
  ) {
    return undefined;
  }
  return { context: { ...context, sandboxMode: "workspace_write" }, escalated: true };
}

/**
 * A worktree child's profile writes inside its worktree only. An escalation
 * still gives it the network; it never gives the rest of the disk.
 */
function worktreeChildProfile(
  profile: UnifiedExecRuntimeSandbox["permissionProfile"],
  confinement: WorktreeWriteConfinement | undefined,
  attempt: { readonly escalated: boolean; readonly cwd: string; readonly tempRoot: string },
): UnifiedExecRuntimeSandbox["permissionProfile"] {
  if (confinement === undefined) return profile;
  const confined = confineProfileToWorktree(profile, confinement, attempt.cwd, attempt.tempRoot);
  return attempt.escalated ? { ...confined, network: "enabled" } : confined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function networkPolicy(value: unknown): NetworkSandboxPolicy | undefined {
  return value === "enabled" || value === "disabled" || value === "restricted"
    ? value
    : undefined;
}

function networkPolicyInterfaces(value: unknown): {
  readonly policyDecider?: NetworkPolicyDecider;
  readonly blockedRequestObserver?: BlockedRequestObserver;
} {
  if (typeof value !== "object" || value === null) return {};
  const candidate = value as {
    readonly policyDecider?: unknown;
    readonly blockedRequestObserver?: unknown;
  };
  return {
    ...(isNetworkPolicyDecider(candidate.policyDecider)
      ? { policyDecider: candidate.policyDecider }
      : {}),
    ...(isBlockedRequestObserver(candidate.blockedRequestObserver)
      ? { blockedRequestObserver: candidate.blockedRequestObserver }
      : {}),
  };
}

function isNetworkPolicyDecider(value: unknown): value is NetworkPolicyDecider {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly decide?: unknown }).decide === "function"
  );
}

function isBlockedRequestObserver(
  value: unknown,
): value is BlockedRequestObserver {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly onBlockedRequest?: unknown }).onBlockedRequest ===
      "function"
  );
}

function windowsSandboxLevel(value: unknown): WindowsSandboxLevel {
  switch (value) {
    case "low":
    case "medium":
    case "high":
      return value;
    case "permissive":
      return "low";
    case "strict":
      return "high";
    case "none":
    case "disabled":
    default:
      return "disabled";
  }
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof UnifiedExecUnavailableError) {
    return execUnavailableToolResult(error, "tool:system.exec-command:exec-unavailable");
  }
  const message = error instanceof Error ? error.message : String(error);
  const ttyUnavailable = error instanceof UnifiedExecError &&
    error.code === "tty_unavailable_in_contained_operation";
  return {
    content: safeStringify({
      error: message,
      ...(error instanceof UnifiedExecError ? { code: error.code } : {}),
      ...(ttyUnavailable ? { retryable: false } : {}),
    }),
    isError: true,
    ...(ttyUnavailable ? { metadata: { retryable: false } } : {}),
    ...(error instanceof UnifiedExecError || error instanceof SandboxExecutionError
      ? {
          effectDisposition: confirmedNoEffectDisposition(
            "tool:system.exec-command:pre-spawn-error",
            message,
          ),
        }
      : {}),
  };
}

export function confirmedNoEffectDisposition(
  evidenceRef: string,
  evidenceMaterial: string,
) {
  return createToolEffectDispositionEvidence({
    disposition: "confirmed_no_effect",
    evidenceKind: "boundary_not_crossed",
    evidenceRef,
    evidenceMaterial,
  });
}

/** A detached service that was still running when its yield window closed. */
function isDetachedAndRunning(output: ExecCommandToolOutput): boolean {
  return output.detached === true && output.exitCode === null && output.pid !== undefined;
}

/**
 * Whether the command's process is alive after the tool returned: yielded to
 * the caller with a session_id, or started detached and still running.
 */
function processStillAlive(output: ExecCommandToolOutput): boolean {
  return (
    isDetachedAndRunning(output) ||
    (output.exitCode === null && output.process_id !== undefined)
  );
}

function processObservationDisposition(
  cmd: string,
  cwd: string,
  output: ExecCommandToolOutput,
) {
  const evidenceRef = isDetachedAndRunning(output)
    ? "tool:system.exec-command:process-detached"
    : processStillAlive(output)
      ? "tool:system.exec-command:process-yield"
      : "tool:system.exec-command:process-exit";
  return createToolEffectDispositionEvidence({
    disposition: output.command_outcome === undefined ? "confirmed_committed" : "remains_unknown",
    evidenceKind: "provider_receipt",
    evidenceRef,
    evidenceMaterial: JSON.stringify({
      cmd,
      cwd,
      exitCode: output.exitCode,
      commandOutcome: output.command_outcome ?? "reported",
      processId: output.process_id ?? null,
      ...(output.detached === true
        ? { detached: true, pid: output.pid ?? null }
        : {}),
      timedOut: output.timedOut,
      durationMs: output.durationMs,
    }),
  });
}

/**
 * Why `detach: true` cannot run here, or null when it can. A detached process
 * escapes every containment the sandbox lease relies on, so it exists only
 * where no sandbox applies; name the single-command launch outside the
 * sandbox in the words that fit how this session grants it, and the
 * sandboxed alternative.
 */
function detachRefusal(
  runtimeSandbox: UnifiedExecRuntimeSandbox | undefined,
  manager: UnifiedExecProcessManagerLike,
  escalation: SandboxEscalationGrant,
): ToolResult | null {
  const message = inPipeSession()
    ? "A command cannot stay detached over pipes. Run it within this session."
    : runtimeSandbox !== undefined
      ? "This command has not started: detach=true is unavailable inside the sandbox. " + localServerGuidance(escalation) + " You do not need to disable the sandbox for the whole session."
      : manager.startDetachedProcess === undefined
        ? "detach: true is not supported by this exec manager."
        : null;
  if (message === null) return null;
  return {
    content: safeStringify({ error: message }),
    isError: true,
    metadata: buildRecoverableToolFailureMetadata("exec_detach_unavailable"),
    effectDisposition: confirmedNoEffectDisposition(
      "tool:system.exec-command:detach-unavailable",
      message,
    ),
  };
}

const REMOVED_ALIAS_HINTS = {
  command: "the command line goes in `cmd`",
  cwd: "the working directory goes in `workdir`",
} as const;

function validateExecCommandInput(
  args: Readonly<Record<string, unknown>>,
  config: ExecCommandToolConfig | undefined,
): ToolPreflightFailure | null {
  for (const removedAlias of ["command", "cwd"] as const) {
    if (Object.prototype.hasOwnProperty.call(args, removedAlias)) {
      return { code: "invalid-input", message: `unknown field \`${removedAlias}\`; ${REMOVED_ALIAS_HINTS[removedAlias]}` };
    }
  }
  const permissions = parseSandboxPermissionsArgs(args);
  if (permissions.kind === "invalid") return { code: "invalid-input", message: permissions.reason };
  const cmd = asString(args.cmd);
  if (cmd === undefined) return { code: "invalid-input", message: "cmd must be a non-empty string" };
  if (args.detach !== undefined && typeof args.detach !== "boolean") {
    return { code: "invalid-input", message: "detach must be a boolean" };
  }
  if (args.detach === true && args.tty === true) {
    return { code: "invalid-input", message: "detach cannot be combined with tty; a detached service has no terminal" };
  }
  if (args.background !== undefined && typeof args.background !== "boolean") {
    return { code: "invalid-input", message: "background must be a boolean" };
  }
  if (args.background === true && args.detach === true) {
    return {
      code: "invalid-input",
      message: "background cannot be combined with detach: background keeps the job as a session AgenC tracks and stops at session end; detach starts a service AgenC never stops. Pass one.",
    };
  }
  const workdir = asString(args.workdir);
  // The working directory may be the workspace, a directory the user added
  // with --add-dir, or anywhere when approvals are bypassed and no sandbox
  // applies (the command could `cd` there anyway; refusing only cost the
  // model a turn: `workdir: /tmp` was refused in every Terminal-Bench run).
  const context = readToolRuntimeContext(args as Record<string, unknown>);
  if (
    workdir !== undefined &&
    workdir.trim().length > 0 &&
    !shellBypassesApprovalsAndSandbox(context)
  ) {
    const canonicalPath = (candidate: string): string => {
      try {
        return existsSync(candidate) ? realpathSync(candidate) : candidate;
      } catch {
        return candidate;
      }
    };
    const resolvedWorkdir = canonicalPath(resolve(config?.cwd ?? process.cwd(), workdir));
    const roots = [
      ...(config?.allowedPaths ?? (config?.cwd !== undefined ? [config.cwd] : [])),
      ...shellAdditionalWriteRoots(context),
    ].map(canonicalPath);
    if (roots.length > 0 && !roots.some((root) =>
      resolvedWorkdir === root ||
      resolvedWorkdir.startsWith(root.endsWith("/") || root.endsWith("\\") ? root : `${root}/`) ||
      resolvedWorkdir.startsWith(root.endsWith("/") || root.endsWith("\\") ? root : `${root}\\`),
    )) {
      return { code: "workdir-validation", message: `workdir is outside allowed workspace paths: ${workdir}` };
    }
  }
  if (isMcpShellPlaceholderCommand(cmd)) {
    return {
      code: "mcp-routing",
      message: "MCP tools are not shell commands. Load the tool with system.searchTools if needed, then call the mcp.<server>.<tool> tool directly with JSON arguments. Do not simulate MCP results with exec_command.",
    };
  }
  return null;
}

/** Modes in which a command the OS sandbox contains runs without a prompt. */
const SANDBOX_AUTO_ALLOW_MODES: ReadonlySet<string> = new Set([
  "default",
  "acceptEdits",
  "auto",
  "dontAsk",
]);

/**
 * `sandbox.autoAllowBashIfSandboxed` (on unless set to false) for
 * exec_command: a command that will run inside the OS sandbox proceeds without
 * asking, because the sandbox is its boundary. Without this every command
 * asked, so a run with nobody to answer (`agenc -p`) had every one refused.
 *
 * Anything else keeps the normal flow, which asks: no sandbox for this
 * dispatch, an escalation request, a workdir outside the workspace, a command
 * the safety floor flags, a deny or ask rule on the shell tools, plan mode,
 * and a run with nobody attached, which keeps its own policy (evaluator.ts,
 * decideReadOnlyGrant and decideWithoutApprover).
 */
function sandboxAutoAllow(
  args: Record<string, unknown>,
  context: Parameters<NonNullable<Tool["checkPermissions"]>>[1],
  config: ExecCommandToolConfig | undefined,
): PermissionResult {
  const keepAsking: PermissionResult = {
    behavior: "passthrough",
    message: "Permission required to use exec_command",
  };
  if (
    context.sandboxMode === undefined ||
    !sandboxModeRequiresPlatformIsolation(context.sandboxMode)
  ) {
    return keepAsking;
  }
  const settings = context.session?.services?.configStore?.current();
  if (settings === undefined || settings.sandbox?.autoAllowBashIfSandboxed === false) {
    return keepAsking;
  }
  const appState = context.getAppState();
  const permissions = context.toolPermissionContext?.(appState) ??
    appState.toolPermissionContext;
  // The sandbox's auto-allow must not skip the user's approval of a
  // workspace edit in default mode. Preflight reserves hard refusals for
  // protected targets; an ordinary content write goes through this card.
  if (permissions.mode === "default" && classifyShellWorkspaceWritePolicy({
    toolName: "exec_command",
    args: { command: args.cmd, cwd: args.workdir },
    workspaceRoot: config?.cwd ?? config?.allowedPaths?.[0],
  }).blocked) {
    return { behavior: "ask", message: "Allow this shell command to change workspace files?" };
  }
  // The auto-mode classifier re-runs tool checks with the mode set to
  // acceptEdits (evaluator.ts, tryAcceptEditsSimulation). autoModeActive
  // outside auto mode means plan with auto, which keeps its classifier.
  if (
    !SANDBOX_AUTO_ALLOW_MODES.has(permissions.mode) ||
    (appState.autoModeActive === true && permissions.mode !== "auto") ||
    permissions.unattendedPolicy?.noApprover === true ||
    permissions.unattendedPolicy?.readOnly === true
  ) {
    return keepAsking;
  }
  // Whole-tool deny and ask rules already decided the call (evaluator.ts steps
  // 1a and 1b). The permission flow has no matcher for content rules such as
  // `exec_command(npm:*)`, so any such deny or ask rule on the shell tools
  // keeps the prompt rather than being guessed at here.
  if (
    getRuleByContentsForTool(permissions, "exec_command", "deny").size > 0 ||
    getRuleByContentsForTool(permissions, "exec_command", "ask").size > 0
  ) {
    return keepAsking;
  }
  // A detached service needs danger-full-access and a contained TTY is refused
  // by the process manager, so neither runs inside the sandbox this allows for.
  if (
    args.detach === true ||
    args.tty === true ||
    shellCallRequestsSandboxEscalation(args) ||
    validateExecCommandInput(args, config) !== null ||
    isDangerousCommand(asString(args.cmd)!)
  ) {
    return keepAsking;
  }
  return {
    behavior: "allow",
    updatedInput: args,
    decisionReason: {
      type: "other",
      reason: "Auto-allowed with sandbox (autoAllowBashIfSandboxed enabled)",
    },
  };
}

const EXEC_COMMAND_DESCRIPTION =
  "Run a shell command in the workspace and return its stdout and stderr: inspection, tests, builds and other terminal work. Change source files with Edit, MultiEdit or Write; rm and mv are fine here for deleting or renaming. Call tools directly; never run a command just to print notes or placeholders.\n\nA command still running after yield_time_ms or timeoutMs returns a session_id and keeps running in the background: write_stdin polls it (chars='') or sends input, kill_process stops it, and a later result reports when it ends. Linux sandbox: run servers and clients in one command; background jobs have private loopback. Start other long jobs with background: true, not trailing & or nohup (refused); every other process a command leaves behind is stopped when it returns. A server or other service that must outlive the command and the session needs detach: true (outside the sandbox, including an approved require_escalated launch); the result carries its pid and log file.";

/**
 * exec_command's description. With the hard timeout restored
 * (tools/system/exec-timeout-mode.ts) a command still running at timeoutMs is
 * stopped, so only yield_time_ms leaves it running as a session; the default
 * text is unchanged.
 */
export function execCommandDescription(hardTimeout: boolean): string {
  return hardTimeout
    ? EXEC_COMMAND_DESCRIPTION.replace("after yield_time_ms or timeoutMs", "after yield_time_ms")
    : EXEC_COMMAND_DESCRIPTION;
}

export function createExecCommandTool(config?: ExecCommandToolConfig): Tool {
  const manager =
    config?.unifiedExecManager ??
    new UnifiedExecProcessManager({
      cwd: config?.cwd,
      env: config?.env,
      maxTimeoutMs: config?.maxTimeoutMs,
    });
  const defaultShell = manager.shellPath ?? (process.platform === "win32" ? "cmd.exe" : "/bin/bash");
  return observationCapableShell({
    name: "exec_command",
    // Read wherever the description is shown (the schema, code mode's exec
    // description and ALL_TOOLS, system.searchTools), so each follows the
    // session's hard-timeout switch.
    get description(): string {
      return execCommandDescription(config?.hardTimeout?.() === true);
    },
    metadata: {
      family: "terminal",
      source: "builtin",
      keywords: ["exec", "command", "shell", "terminal", "bash", "agenc"],
      preferredProfiles: ["coding", "validation", "operator"],
      hiddenByDefault: false,
      mutating: true,
      deferred: false,
    },
    requiresApproval: true,
    concurrencyClass: { kind: "background_terminal" },
    isReadOnly: false,
    // Unified exec owns explicit command timeouts and foreground yields.
    // The generic executor must not invent a second deadline.
    timeoutBehavior: "tool",
    recoveryCategory: "side-effecting",
    // Transcript collapsing keys off this. BashTool has declared it since
    // forever; exec_command never did, so every `ls`, `cat`, `which` and `id`
    // the agent ran was rendered in full instead of folding into a one-line
    // "Read N files" summary. On a hardware-debugging session that is most of
    // the transcript — and most of the context budget. Same classifier as
    // Bash, so a build or an upload still renders in full: those are the ones
    // worth looking at.
    isSearchOrReadCommand: (input: { cmd?: string }) =>
      isSearchOrReadBashCommand(input?.cmd ?? ""),
    supportsParallelToolCalls: false,
    // Read-only inspections from one response run side by side; everything
    // else is exclusive and keeps submission order.
    isConcurrencySafe: (input: Record<string, unknown>) =>
      execCommandRunsConcurrently(input, config?.cwd ?? process.cwd()),
    interruptBehavior: () => "cancel",
    checkPermissions(input, context) {
      return sandboxAutoAllow(input as Record<string, unknown>, context, config);
    },
    preflight(args) {
      const failure = validateExecCommandInput(args, config) ??
        unwaitedBackgroundJobFailure(args, defaultShell, config);
      if (failure !== null) return failure;
      const cmd = asString(args.cmd)!;
      if (args.tty === true && isPlainInteractiveShellCommand(cmd)) return null;
      const workdir = asString(args.workdir);
      return preflightShellWorkspaceWritePolicy({
        toolName: "exec_command",
        args: { command: cmd, ...(workdir !== undefined ? { cwd: workdir } : {}) },
        workspaceRoot: config?.cwd ?? config?.allowedPaths?.[0],
        ...shellWorkspaceMutationPermission(args),
      });
    },
    // A sandbox_permissions value that can only mean the default sandbox
    // ("use_default", "none", "", null) runs as "default"; nothing is ever
    // read as an escalation.
    reshapeModelArgs: foldDefaultSandboxPermission,
    inputSchema: {
      type: "object",
      properties: {
        cmd: {
          type: "string",
          description:
            "Shell command. MCP tools (mcp.<server>.<tool>) are tool calls, not commands.",
        },
        workdir: {
          type: "string",
          description: "Working directory; defaults to the workspace root.",
        },
        timeoutMs: {
          type: "number",
          get description(): string {
            return config?.hardTimeout?.() === true
              ? "Hard timeout in ms: a command still running then is stopped."
              : "Wait limit in ms. A command still running then is not stopped: it keeps running as a session (session_id).";
          },
        },
        background: {
          type: "boolean",
          description:
            "Start a long job as a tracked session: returns after about 1 s with its session_id; write_stdin polls it, kill_process stops it, its end is reported. Use instead of & or nohup; not with detach.",
        },
        yield_time_ms: {
          type: "number",
          description:
            "How long to wait for output before returning; a process still running then returns a session_id.",
        },
        max_output_tokens: {
          type: "number",
          description:
            "Output token cap; longer output keeps its head and tail.",
        },
        login: {
          type: "boolean",
          description:
            "Run through a login shell where supported.",
        },
        tty: {
          type: "boolean",
          description:
            "Allocate a PTY, needed for interactive programs and write_stdin input. Unavailable inside a contained tool operation: use non-interactive flags, or ask the user to run it with the app's Run button.",
        },
        shell: {
          type: "string",
          description:
            "Shell executable; defaults to the user's shell.",
        },
        detach: {
          type: "boolean",
          description:
            "Start a detached service with its own session and a log file; AgenC never stops it, so it outlives the command and the session. Waits yield_time_ms (default 2000) for an early exit, then returns the pid and log path. Only outside the sandbox (danger-full-access or an approved require_escalated launch); not with tty.",
        },
        ...SANDBOX_PERMISSION_INPUT_PROPERTIES,
        prefix_rule: {
          type: "array",
          items: { type: "string" },
          description: "Command prefix to cache the approval for.",
        },
      },
      required: ["cmd"],
      additionalProperties: false,
    },
    async execute(rawArgs: Record<string, unknown>): Promise<ToolResult> {
      const args = rawArgs as Record<string, unknown> & ToolExecutionInjectedArgs;
      const failure = validateExecCommandInput(args, config) ??
        unwaitedBackgroundJobFailure(args, defaultShell, config) ?? preflightSelfTermination(args);
      if (failure !== null) {
        return {
          content: safeStringify({ error: failure.message }),
          isError: true,
          ...(failure.code === "mcp-routing" ? { metadata: buildRecoverableToolFailureMetadata("mcp_tool_not_shell_command") } : {}),
          ...(failure.code === "background-job" ? { metadata: buildRecoverableToolFailureMetadata("input_validation") } : {}),
          effectDisposition: confirmedNoEffectDisposition(
            `tool:system.exec-command:${failure.code}`,
            failure.message,
          ),
        };
      }
      const cmd = asString(args.cmd)!;
      const requestedWorkdir = asString(args.workdir);
      // One absolute directory for the existence check, the write policy and
      // the launch. Validation resolves a relative workdir against the
      // workspace, but the process manager would resolve the raw string
      // against the daemon's own cwd.
      const workdir =
        requestedWorkdir !== undefined && requestedWorkdir.trim().length > 0
          ? resolve(config?.cwd ?? process.cwd(), requestedWorkdir)
          : undefined;
      // A delegated child runs its parent's tool object. The runtime's
      // invoking session owns the request profile, not that tool's closure.
      const invokingSession = readInvokingSession(args);
      const foregroundOnly = invokingSession === undefined
        ? config?.foregroundOnly?.() === true
        : resolveLightRequest(invokingSession, invokingSession.services.provider?.name)?.process_tools === false;
      const timeoutMs = foregroundOnly ? leanForegroundLimit(asNumber(args.timeoutMs)) : asNumber(args.timeoutMs);
      const tty = asBoolean(args.tty);
      const detach = asBoolean(args.detach) === true;
      const background = asBoolean(args.background) === true;
      if (foregroundOnly && (background || detach || tty === true)) {
        return { content: LEAN_PROCESS_REFUSAL, isError: true,
          effectDisposition: confirmedNoEffectDisposition("tool:system.exec-command:foreground-only", LEAN_PROCESS_REFUSAL),
        };
      }
      // A read-only child launches in the cwd its trusted inspection resolved
      // against the child session, not the registry's workspace. Check, gate
      // and record that same directory.
      let inspection: ReturnType<typeof readReadOnlyInspectionInvocation>;
      let readOnlyShell: ReturnType<typeof readReadOnlyShellInvocation>;
      try {
        inspection = readReadOnlyInspectionInvocation(args);
        readOnlyShell = readReadOnlyShellInvocation(args);
      } catch (error) {
        // The trusted executable changed after inspection. Nothing has started.
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: safeStringify({ error: message }),
          isError: true,
          effectDisposition: confirmedNoEffectDisposition(
            "tool:system.exec-command:inspection-authority",
            message,
          ),
        };
      }
      const effectiveWorkdir = inspection?.cwd ?? readOnlyShell?.cwd ?? workdir;

      // Checked here, not in preflight: an earlier call in the same turn may
      // create the directory. Nothing has started, so the refusal is no effect.
      if (effectiveWorkdir !== undefined) {
        let isDirectory = false;
        try {
          isDirectory = statSync(effectiveWorkdir).isDirectory();
        } catch {
          isDirectory = false;
        }
        if (!isDirectory) {
          const message = `workdir does not exist: ${requestedWorkdir ?? effectiveWorkdir}. It must exist before the command starts; create it in an earlier command, or run from an existing directory and cd inside the command.`;
          return {
            content: safeStringify({ error: message }),
            isError: true,
            effectDisposition: confirmedNoEffectDisposition(
              "tool:system.exec-command:workdir-missing",
              message,
            ),
          };
        }
      }

      if (!(tty === true && isPlainInteractiveShellCommand(cmd))) {
        const workspaceWriteDecision = classifyShellWorkspaceWritePolicy({
          toolName: "exec_command",
          args: {
            command: cmd,
            ...(effectiveWorkdir !== undefined ? { cwd: effectiveWorkdir } : {}),
          },
          workspaceRoot: config?.cwd ?? config?.allowedPaths?.[0],
          ...(oneShotFastModeActive()
            ? deferredShellWorkspaceMutationPermission(args)
            : shellWorkspaceMutationPermission(args)),
        });
        if (workspaceWriteDecision.blocked) {
          const message =
            workspaceWriteDecision.message ??
            "Shell workspace write policy blocked the command.";
          return {
            content: safeStringify({ error: message }),
            isError: true,
            metadata: buildRecoverableToolFailureMetadata(
              "shell_workspace_write_policy",
            ),
            effectDisposition: confirmedNoEffectDisposition(
              "tool:system.exec-command:workspace-write-policy",
              message,
            ),
          };
        }
      }

      try {
        const runtimeSandbox = inspection?.runtimeSandbox ?? readOnlyShell?.runtimeSandbox ?? runtimeSandboxForExec(
          args,
          config?.cwd ?? process.cwd(),
        );
        if (detach) {
          const escalation = execEscalationGrant(args, "with_approval");
          const refusal = detachRefusal(runtimeSandbox, manager, escalation);
          if (refusal !== null) {
            if (runtimeSandbox !== undefined && escalation !== "unavailable") {
              notifyExecEscalationDiscovery(args, config?.onEscalationAdvised);
            }
            return refusal;
          }
        }
        const ownerId = processOwnerIdFromToolArgs(
          args as Record<string, unknown>,
        );
        const ownerBinding = execOwnerBindingFromToolArgs(args as Record<string, unknown>);
        const shellRequest = {
          ...(workdir !== undefined ? { workdir } : {}),
          ...(asString(args.shell) !== undefined ? { shell: asString(args.shell) } : {}),
          ...(asBoolean(args.login) !== undefined ? { login: asBoolean(args.login) } : {}),
        };
        const commonRequest = {
          ...(ownerId !== undefined ? { ownerId } : {}),
          ...(ownerBinding !== undefined ? { ownerBinding } : {}),
          cmd,
          callId: asString(args.__callId),
          ...(foregroundOnly ? { yield_time_ms: 30_000 } : asNumber(args.yield_time_ms) !== undefined
            ? { yield_time_ms: asNumber(args.yield_time_ms) }
            : background
              ? { yield_time_ms: BACKGROUND_START_YIELD_TIME_MS }
              : config?.lightMode === true && !detach && tty !== true
                ? { yield_time_ms: LIGHT_DEFAULT_EXEC_YIELD_TIME_MS }
                : {}),
          ...(asNumber(args.max_output_tokens) !== undefined
            ? { max_output_tokens: asNumber(args.max_output_tokens) }
            : {}),
          ...(args.__abortSignal !== undefined
            ? { __abortSignal: args.__abortSignal }
            : {}),
          ...(config?.execObserver !== undefined
            ? { observer: config.execObserver }
            : {}),
        };
        // A read-only inspection or read-only shell runs in a sandbox without write
        // access, which the scope carries like any other sandbox.
        const shellScope: ShellCommandScope = {
          command: cmd,
          cwd: effectiveWorkdir ?? config?.cwd ?? process.cwd(),
          runtimeSandbox,
        };
        const startedAtMs = Date.now();
        const output = await trackOwnShellChanges(args, shellScope, () => detach
          ? manager.startDetachedProcess!({ ...commonRequest, ...shellRequest })
          : manager.execCommand({
              ...commonRequest,
              ...(inspection !== undefined
                ? { directInvocation: inspection, workdir: inspection.cwd }
                : readOnlyShell !== undefined
                  ? { readOnlyShell, workdir: readOnlyShell.cwd }
                  : { ...shellRequest, ...(tty !== undefined ? { tty } : {}) }),
              ...(timeoutMs !== undefined
                ? { timeoutMs, onTimeout: foregroundOnly || config?.hardTimeout?.() === true ? "kill" as const : "background" as const }
                : {}),
              ...(background ? { startInBackground: true } : {}),
              ...(waitsWhileBusy(config, args, { background, tty })
                ? { waitWhileBusy: true, ...busyWaitWakeArg(args) }
                : {}),
              ...(args.__onProgress !== undefined
                ? { __onProgress: args.__onProgress }
                : {}),
              ...(runtimeSandbox !== undefined ? { runtimeSandbox } : {}),
              ...(ownerId !== undefined ? { ownerId } : {}),
            }));
        if (output.exitCode === null) {
          rememberShellSession(args, output.session_id ?? output.process_id, shellScope);
        }
        // Commands were paused after an unproven cleanup and this call found
        // that cleanup proven: say so once, with the output.
        const admissionResumed = manager.takeAdmissionResumedNotice?.();
        // Only a non-login POSIX sh-family shell parses the command the way shellSteps does; a login
        // shell may also load profiles that redefine commands.
        const effectiveShell = asString(args.shell)?.trim() || manager.shellPath || "/bin/bash";
        if (
          config?.lightMode === true && !detach && tty !== true && asBoolean(args.login) !== true &&
          // Startup hooks can redefine allowlisted commands; a manager that cannot tell counts as hooked.
          manager.shellStartupHooksPresent?.() === false &&
          POSIX_SH_SHELLS.has(effectiveShell.replaceAll("\\", "/").split("/").pop()!)
        ) {
          await recordShellReads({
            cmd,
            output,
            cwd: effectiveWorkdir ?? config.cwd ?? process.cwd(),
            allowedPaths: config.allowedPaths ?? (config.cwd !== undefined ? [config.cwd] : []),
            args: args as Record<string, unknown>,
          });
        }
        // exitCode === null has these sub-cases. The reliable discriminator
        // is `process_id !== undefined` (or `detached` with a pid):
        //   - process_id set    → process is still alive (YIELDED to
        //                         caller; can resume via write_stdin).
        //                         `timedOut` is NOT a kill marker here —
        //                         it just means the yield window
        //                         elapsed. Not an error.
        //   - detached + pid    → a detached service still running when
        //                         its yield window closed. Not an error.
        //   - process_id absent + timedOut    → configured timeout
        //                                       fired AND process was
        //                                       killed. Error.
        //   - process_id absent + !timedOut   → terminated by external
        //                                       signal (SIGKILL/OOM/
        //                                       sandbox kill). Error.
        // Previously isError was `exitCode !== null && exitCode !== 0`,
        // which evaluated to false for ALL null-exitCode cases and
        // produced a silent success on signal kill.
        const stillAlive = processStillAlive(output);
        const isError =
          output.command_outcome !== undefined ||
          (output.exitCode !== null && output.exitCode !== 0) ||
          (output.exitCode === null && !stillAlive);
        // An OS-level sandbox refusal reaches us only as the child's own
        // errno text. Say plainly that the sandbox did it and whether
        // escalation can change the answer, so a denial reads as a verdict
        // instead of an invitation to retry with a longer timeout.
        if ((output.process_id ?? output.session_id) !== undefined && output.detached !== true) {
          notifyExecSessionDiscovery(args, config?.onSessionYielded);
        }
        const noteSessionId = resolveSessionId(args as Record<string, unknown>);
        const serverChecksDescribed = config?.serverChecksDescribed?.() === true;
        const execContent = residualNoteOncePerSession(
          formatUnifiedExecToolContent(output, config?.lightMode === true, config?.compactResults?.() === true),
          noteSessionId,
          serverChecksDescribed,
        );
        if (!detach && tty !== true) {
          rememberPrintedOutput({
            cmd,
            output,
            visible: execContent,
            cwd: effectiveWorkdir ?? config?.cwd ?? process.cwd(),
            startedAtMs,
            args: args as Record<string, unknown>,
          });
        }
        const runtimeContext = readToolRuntimeContext(args);
        const denial = execSandboxDenialNotice({
          output: execContent,
          exitCode: output.exitCode,
          command: cmd,
          sandboxApplied: runtimeSandbox !== undefined,
          session: runtimeContext?.invocation.session,
          escalation: execEscalationGrant(args, "with_approval"),
        });
        const confinedWorktree = runtimeSandbox === undefined
          ? undefined
          : readSandboxExecutionBroker(args)?.worktreeConfinement?.worktree;
        // A read-only command line ran without write or network authority only
        // because it looked like an inspection, so a refused write or lookup is
        // that choice, not the session sandbox: escalation advice would mislead.
        const ordinaryNotice = (): string | null => {
          const networkEscalation = execEscalationGrant(args, "unavailable");
          const networkNotice = denial === null
            ? execNetworkFailureNotice({
                output: execContent,
                exitCode: output.exitCode,
                command: cmd,
                runtimeSandbox,
                escalation: networkEscalation,
              })
            : null;
          // The notice tells the model to retry with sandbox_permissions: the
          // next request must present that field.
          if (denial?.advisesEscalation === true || (networkNotice !== null && networkEscalation !== "unavailable")) {
            notifyExecEscalationDiscovery(args, config?.onEscalationAdvised);
          }
          return denial?.notice ?? networkNotice ?? (confinedWorktree === undefined
            ? null
            : worktreeWriteDenialNotice({
                output: execContent,
                exitCode: output.exitCode,
                worktree: confinedWorktree,
              }));
        };
        const primaryNotice = readOnlyShell !== undefined
          ? readOnlyCommandNotice(execContent, output.exitCode)
          : ordinaryNotice();
        const namespaceNotice = execProcessNamespaceNotice({ command: cmd, runtimeSandbox });
        const notice = [primaryNotice, namespaceNotice].filter(Boolean).join("\n\n") || null;
        // How to check a server after one that waited a fixed time, unless a
        // sandbox or process notice already says what to do next or the
        // description already says it on every request. A check still running
        // gets the guidance without the claim that nothing needs a later kill:
        // its session needs kill_process or a poll.
        // A background start is not a server check that waited a fixed time;
        // its own note says how the session is polled and reported.
        const serverNote = notice === null && !serverChecksDescribed && !background
          ? serverCheckNoteOncePerSession(noteSessionId, cmd, stillAlive)
          : undefined;
        const content = serverNote === undefined ? execContent : `${execContent}\n${serverNote}`;
        // A background start says once per conversation how its session is
        // reported; other background sessions that ended since the last
        // exec-family result are reported here, one line each.
        const backgroundNote = background && stillAlive && output.session_id !== undefined
          ? backgroundStartedNoteOncePerSession(noteSessionId, output.session_id)
          : undefined;
        const endNotices = manager.takeSessionEndNotices?.({ ...(ownerId !== undefined ? { ownerId } : {}) });
        const noted = backgroundNote === undefined ? content : `${content}\n${backgroundNote}`;
        return {
          content: withAdmissionResumedNotice(
            withSessionEndNotices(
              notice === null ? noted : `${noted}\n\n${notice}`,
              endNotices,
            ),
            admissionResumed,
            args as Record<string, unknown>,
          ),
          isError: isError || undefined,
          codeModeResult: {
            ...unifiedExecCodeModeResult(output, notice),
            ...(endNotices !== undefined && endNotices.length > 0 ? { ended_sessions: endNotices } : {}),
          },
          effectDisposition: processObservationDisposition(
            cmd,
            effectiveWorkdir ?? config?.cwd ?? process.cwd(),
            output,
          ),
          metadata: {
            command: cmd,
            cwd: effectiveWorkdir ?? config?.cwd ?? process.cwd(),
            tty: tty ?? false,
            exitCode: output.exitCode,
            stdout: output.stdout,
            stderr: output.stderr,
            timedOut: output.timedOut,
            truncated: output.truncated,
            durationMs: output.durationMs,
            ...(output.process_id !== undefined
              ? { processId: output.process_id, sessionId: output.process_id }
              : {}),
            ...(output.detached === true
              ? {
                  detached: true,
                  ...(output.pid !== undefined ? { pid: output.pid } : {}),
                  ...(output.log_path !== undefined ? { logPath: output.log_path } : {}),
                }
              : {}),
            ...(output.command_outcome === undefined ? {} : { commandOutcome: output.command_outcome }),
            ...(output.residual_processes_observed === true ? { residualProcessesObserved: true } : {}),
            ...(output.residual_processes_terminated === true
              ? { residualProcessesTerminated: true }
              : {}),
            ...(admissionResumed !== undefined ? { execAdmissionResumed: admissionResumed } : {}),
            ...(background ? { background: true } : {}),
            ...(output.timeout_backgrounded_ms !== undefined
              ? { timeoutBackgroundedMs: output.timeout_backgrounded_ms }
              : {}),
            ...(endNotices !== undefined && endNotices.length > 0
              ? { endedSessions: endNotices.map((ended) => ended.sessionId) }
              : {}),
          },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  }, { readOnlyShellAvailable: () => manager.readOnlyShellAvailable?.() === true });
}
