import "../bootstrap/node-env.js";
import { readLocalByokCredential } from "../auth/native-credentials.js";
import { readCompactionProgressEvent } from "../services/compact/progress.js";
import type { CompactionProgressEvent } from "../services/compact/types.js";
import type { OneShotContinueSession } from "./route.js";
import { reproveResumeDescriptor, type ResumeCwdProof, openResumeCwdProof, assertResumeCwdProof, assertLiveAgentMatchesResumeDescriptor, isCanonicalSessionAlreadyActiveError } from "./daemon-one-shot-continue.js";
import { requireWindowsSandboxChoiceBeforeTui, runDefaultCliRoute } from "./default-cli-route.js";
import { readProcessCwdSafely, resolveCliCwdForStartup, writeUnavailableCliCwd } from "./cli-cwd.js";
import { requireProjectTrustForTui } from "./project-trust-preflight.js";
import { prepareCliRuntime } from "./cli-runtime.js";
import { runCliProcessMain } from "./cli-process-main.js";
import { isDirectInvocation, shouldRunDaemonStartupSecurityAudit } from "./daemon-entry-policy.js";
import { selectAgenCCliEntry } from "./cli-entry-policy.js";
import { setCoreOnlyEnvironmentVariable } from "../utils/runtimeEnvironment.js";
import { closeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { VERSION } from "../version.js";
import { type BootTUIArgs, type ContinueTUIArgs, type ResumeTUIArgs } from "./route.js";
import { startupShortCircuitFlag } from "./startup-preflight.js";
import type { LLMContentPart, LLMMessage } from "../llm/types.js";
import type { PhaseEvent } from "../phases/events.js";
import { type Session, type IdleInputAdmission, type IdleInputOwnership, type McpSurfaceSnapshot } from "../session/session.js";
import { AUTONOMOUS_SUBMIT_SOURCE, AutonomousKeepaliveScheduler, isAutonomousModeEnabled, type SessionSubmitOptions } from "../session/autonomous-mode.js";
import { resolveAgentRuntimeOptions, runWithAgentRuntimeOptions, validateAgentRuntimeOptions, type AgentRuntimeOptions } from "../session/runtime-options.js";
import { withDefaultLightMode } from "../session/light-mode-default.js";
import type { Terminal } from "../session/turn-state.js";
import { SchemaMismatchError, SessionLockedError } from "../session/session-store.js";
import type { SlashCommandAppStateBridge } from "../commands/types.js";
import type { ResolveDaemonToolCallParams } from "../commands/resolve.js";
import type { ProviderModelSelectionOutcome } from "../contracts/provider-model-selection.js";
import { ConfigStore } from "../config/store.js";
import { resolveAgencHome, resolveWorkspace as resolveWorkspaceFromEnv } from "../config/env.js";
import { canonicalProviderApiKeyEnvVar } from "../llm/registry/provider-ingress.js";
import { snapshotProviderEnvironment } from "../llm/provider-options.js";
import { captureSecureStorageIngress } from "../utils/secureStorage/home.js";
import { logForDebugging } from "../utils/debug.js";
import { recentOomSnapshotNotice, startHeapWatchdog } from "../services/heapWatchdog/heapWatchdog.js";
import type { AgenCConfig } from "../config/schema.js";
import { providerQualifiedModel } from "../config/provider-model-authority.js";
import type { PreparedTurnRuntimeInputs, RunSingleTurnOpts } from "./local-turn-runtime.js";
import { clearSystemPromptSections } from "../prompts/sections.js";
import { resolveInitialResumeSession, resolveLatestSessionId, resolveResumeSessionId, reproveResumeSessionAfterDaemonReady, reproveResumeSessionAllowingAppend, type ResolvedResumeSession } from "./resume-session.js";
import { formatAgenCDaemonCliHelpText, parseAgenCDaemonCliArgs, runAgenCDaemonCli } from "../app-server/daemon-control.js";
import { retiredCommandNotice } from "./retired-commands.js";
import { parseAgenCDaemonProxyCliArgs, runAgenCDaemonProxyCli } from "./daemon-proxy-cli.js";
import { createConnectedAgenCJsonLineDaemonTuiClient, defaultEnsureDaemonReady, formatAgenCAgentCliHelpText, parseAgenCAgentCliArgs, resolveAgenCAgentAttachCwd, resolveAgenCAgentAttachRoleWorkspace, runAgenCAgentCli } from "../app-server/agent-cli.js";
import { applyDaemonTuiRuntimeSettingsAuthority, createAgenCDaemonOnlyTuiContext, findAgenCDaemonAgentBySessionId, listAgenCDaemonAgents, resumeAgenCDaemonPromptAgent, startAgenCDaemonPromptAgent, stopAgenCDaemonPromptAgent, type AgenCDaemonOnlyTuiSession } from "../app-server-client/index.js";
import { emitLocalTuiEvent, emitLocalTuiPhaseEvent, emitLocalTuiSlashResult } from "./tui-local-events.js";
import type { AgentCreateParams, AgentSummary, AgenCDaemonKnownMethod, AgenCDaemonKnownResultByMethod, JsonObject, MessageContentBlock } from "../app-server/protocol/index.js";
import { formatOpenAiAuthCliHelpText, parseOpenAiAuthCliArgs, runOpenAiAuthCli } from "./openai-auth-cli.js";
import { formatGrokAuthCliHelpText, parseGrokAuthCliArgs, runGrokAuthCli } from "./grok-auth-cli.js";
import { formatOpenAiModelsCliHelpText, parseOpenAiModelsCliArgs, runOpenAiModelsCli } from "./openai-models-cli.js";
import { formatKimiModelsCliHelpText, parseKimiModelsCliArgs, runKimiModelsCli } from "./kimi-models-cli.js";
import { formatAgenCMcpCliHelpText, parseAgenCMcpCliArgs } from "./mcp-cli-args.js";
import { formatAgenCDoctorCliHelpText, parseAgenCDoctorCliArgs } from "./doctor-cli-args.js";
import { formatAgenCOnboardCliHelpText, parseAgenCOnboardCliArgs, readOnboardDaemonStatus, runAgenCOnboardCli } from "./onboard-cli.js";
import { buildSecurityAuditReport, formatAgenCSecurityCliHelpText, formatSecurityAuditSummaryLine, parseAgenCSecurityCliArgs, runAgenCSecurityCli } from "./security-cli.js";
import { formatAgenCUpdateCliHelpText, parseAgenCUpdateCliArgs, registerUpdateDaemonHooks, restartDaemonThroughActivatedWrapper, runAgenCUpdateCli } from "./update-cli.js";
import { runUpdateRelaunch } from "./update-relaunch.js";
import { userRuntimeEnvironment } from "../utils/runtimeEnvironment.js";
import { formatAgenCGatewayCliHelpText, parseAgenCGatewayCliArgs, runAgenCGatewayCli } from "./gateway-cli.js";
import { formatAgenCBudgetCliHelpText, parseAgenCBudgetCliArgs, runAgenCBudgetCli } from "./budget-cli.js";
import { formatAgenCRunCliHelpText, parseAgenCRunCliArgs, runAgenCRunCli } from "./run-cli.js";
import { formatAgenCInitCliHelpText, parseAgenCInitCliArgs, runAgenCInitCli } from "./init-cli.js";
import { formatAgenCProvidersCliHelpText, parseAgenCProvidersCliArgs, runAgenCProvidersCli } from "./providers-cli.js";
import { formatAgenCConfigCliHelpText, parseAgenCConfigCliArgs, runAgenCConfigCli } from "./config-cli.js";
import { formatAgenCPluginCliHelpText, parseAgenCPluginCliArgs, runAgenCPluginCli } from "../plugins/cli/pluginCliCommands.js";
import { formatAgenCSkillsCliHelpText, parseAgenCSkillsCliArgs } from "../skills/skills-cli-args.js";
import { formatAgenCPermissionsCliHelpText, parseAgenCPermissionsCliArgs, runAgenCPermissionsCli } from "../permissions/permission-cli.js";
import { USER_ADDRESSABLE_PERMISSION_MODES } from "../permissions/types.js";
import { formatAgenCStateCliHelpText, parseAgenCStateCliArgs, runAgenCStateCli } from "./state-cli.js";
import { createRecoveryMutationAdapter } from "../state/recovery-mutations.js";
import { formatAgenCTrajectoriesCliHelpText, parseAgenCTrajectoriesCliArgs } from "./trajectories-cli-args.js";
import { prepareUserPromptForTurn } from "../hooks/user-prompt-ingress.js";
import { readStartupCliFlags, resolveCanonicalStartupSelection, resolvedStartupProfileName, startupConfigLayerOptions, type StartupCliFlags, type StartupSelection } from "./startup-selection.js";
import { isRemovedProviderNotice, removedProviderSlug } from "../provider-identity.js";
import {
  resolveStartupSandboxBypass,
  writeStartupSandboxBypassNotice,
  type StartupSandboxBypass,
} from "./bypass-approvals.js";
import { setIsRemoteMode } from "../bootstrap/state.js";
import { isRecord } from "../utils/record.js";
import { withoutTrailingPeriod } from "../utils/stringUtils.js";
import type { AgenCTuiBridgeSession } from "../tui/daemon-session.js";
import { createWorkflowApprovalControls, type WorkflowApprovalControls } from "../tui/workflow-approval-controls.js";
import { queueTuiStartupNotice } from "../tui/startup-notices.js";
import { UNUSED_TUI_PREWARM_STOP_REASON } from "../app-server/agent-stop-reasons.js";
import { oneShotCLI as runDaemonOneShotCLI, type AgenCDaemonCliDeps, startupImageMessagesFromInputs, startupContentFromInputs, validateAgencHome, stopDaemonAgentBestEffort, type OneShotDeadlineBackstopGlobal, startupPermissionMode } from "./daemon-one-shot-cli.js";

// `agenc update` (and the TUI's /update in this process) runs these daemon
// steps here; update-cli itself never imports the daemon code.
registerUpdateDaemonHooks({
  restartStaleDaemon: async (request) => {
    const { restartAgenCDaemonWhenIdle } = await import("../app-server/daemon-restart-when-idle.js");
    const { createNodeDaemonCliHost } = await import("../app-server/daemon-control.js");
    return restartAgenCDaemonWhenIdle(createNodeDaemonCliHost(), {}, {
      // `--pin` of this version moves a newer daemon down to it; otherwise
      // only a daemon older than this runtime moves.
      ...(request?.pinned === true ? { downgrade: true } : { onlyOlderDaemon: true }),
      ...(request?.onProgress === undefined ? {} : { onProgress: request.onProgress }),
    });
  },
  cancelPendingRestartAbove: async (request) => {
    const { cancelAgenCDaemonPendingRestartAbove } = await import("../app-server/daemon-restart-when-idle.js");
    const { homedir } = await import("node:os");
    await cancelAgenCDaemonPendingRestartAbove(
      { env: { ...request.env, AGENC_HOME: request.agencHome }, userHome: homedir() },
      request.targetVersion,
    );
  },
});
export { parseStreamJsonPrompt, validateAgencHome, oneShotFinalMessageRemainder, type PrintModeGoal, parsePrintModeGoal } from "./daemon-one-shot-cli.js";

export { resolveCliCwdForStartup } from "./cli-cwd.js";

export { runProjectTrustPreflightForTui } from "./project-trust-preflight.js";

export type { ProjectTrustPreflightOptions, ProjectTrustPreflightResult } from "./project-trust-preflight.js";

export { initializeCliRuntime } from "./cli-runtime.js";

export { formatUnavailableCliCwdMessage, isUnavailableCliCwdError } from "./cli-process-main.js";

export { shouldRunDaemonStartupSecurityAudit } from "./daemon-entry-policy.js";


const DEFAULT_DAEMON_CLI_DEPS: AgenCDaemonCliDeps = {
  startPromptAgent: startAgenCDaemonPromptAgent,
  resumePromptAgent: resumeAgenCDaemonPromptAgent,
  stopPromptAgent: stopAgenCDaemonPromptAgent,
  createConnectedTuiClient: createConnectedAgenCJsonLineDaemonTuiClient,
  findAgentBySessionId: findAgenCDaemonAgentBySessionId,
  createTuiContext: createAgenCDaemonOnlyTuiContext,
  ensureDaemonReady: defaultEnsureDaemonReady,
  resumeTui: (args, startupCliFlags, options) =>
    resumeTUIEntry(args, startupCliFlags, options),
};


let daemonCliDepsForTest: Partial<AgenCDaemonCliDeps> | null = null;


function daemonCliDeps(): AgenCDaemonCliDeps {
  return {
    ...DEFAULT_DAEMON_CLI_DEPS,
    ...(daemonCliDepsForTest ?? {}),
  };
}


/** Test-only helper for daemon-backed CLI entry tests. */
export function __setDaemonCliDepsForTest(
  deps: Partial<AgenCDaemonCliDeps> | null,
): void {
  daemonCliDepsForTest = deps;
}


export { sessionConfigurationFromAgenCConfig } from "../session/configuration.js";


export function formatCliHelpText(): string {
  return [
    "Usage: agenc [options] [PROMPT]",
    "       agenc -p|--print [options] [PROMPT]",
    "       agenc help [command]",
    "       agenc onboard [--status [--json] | --reset]",
    "       agenc update [--check] [--json]",
    "       agenc security audit [--json] [--fix]",
    "       agenc gateway <status|pairing> [args]",
    "       agenc budget <status|reset> [args]",
    "       agenc run <start|status|result|replay|evidence|cancel> [<run-id>] [options]",
    "       agenc init [--force]",
    "       agenc <openai-login|openai-logout|openai-auth-status> [--json]",
    "       agenc <grok-login|grok-logout|grok-auth-status> [--json]",
    "       agenc openai-models [--json]",
    "       agenc kimi-models [--json]",
    "       agenc providers [--json] [--no-local-check]",
    "       agenc config <command> [args]",
    "       agenc plugin <command> [options]",
    "       agenc permissions <command>",
    "       agenc state export <agent-id>",
    "       agenc state import",
    "       agenc trajectories export [--format sft|dpo] [--dir <path>] [--out <file>]",
    "       agenc daemon start [--foreground [--stdio]]",
    "       agenc daemon <stop|status|reload|restart>",
    "       agenc doctor [--json | --apparmor-profile]",
    "       agenc agent start <objective>",
    "       agenc agent list",
    "       agenc agent attach <id>",
    "       agenc agent stop <id>",
    "       agenc agent logs <id>",
    "       agenc mcp <serve|add|list|get|remove|add-json|add-from-agenc-desktop|approve-project|reset-project-choices|doctor|xaa>",
    "",
    "Commands:",
    "  onboard                                 Set up AgenC: provider, key, theme, first chat",
    "  update                                  Update the runtime to the latest release",
    "  security                                Audit local exposure; --fix applies safe fixes",
    "  gateway                                 Inspect/operate the channel gateway (pairing)",
    "  budget                                  Inspect/operate cost-bounded autonomy",
    "  run                                     Start, inspect, replay, export, or cancel a durable run",
    "  init                                    Create .agenc/config.toml and AGENC.md",
    "  openai-login | openai-logout              Manage OpenAI ChatGPT sign-in",
    "  openai-auth-status                        Inspect OpenAI ChatGPT sign-in",
    "  grok-login | grok-logout                  Manage X / xAI subscription sign-in",
    "  grok-auth-status                          Inspect X / xAI sign-in",
    "  openai-models                             List models the OpenAI credential can reach",
    "  kimi-models                               List native Kimi models the credential can reach",
    "  providers                               Check provider readiness and local health",
    "  config                                  Show, mutate, validate, or edit config.toml",
    "  plugin                                  Manage local plugins and marketplaces",
    "  permissions                             List/update rules or resolve live requests",
    "  state                                   Export or import project state",
    "  trajectories                            Curate exported trajectories into training JSONL",
    "  daemon                                  Manage the local AgenC daemon",
    "  doctor                                  Diagnose installation and runtime readiness",
    "  agent                                   Start, attach, inspect, or stop background agents",
    "  mcp                                     Manage MCP servers or serve read-only AgenC tools over MCP",
    "  help [command]                          Show top-level or command help",
    "",
    "Options:",
    "  -h, --help                              Show this help text",
    `  --version                                Show version (${VERSION})`,
    "  -p, --print                             Run in headless one-shot print mode",
    "  --full-durability                       Sync every print-run commit (safe continuation after a crash)",
    "  --output-format <format>                 Print mode output: text, json, or stream-json",
    "  --input-format <format>                  Print mode input: stream-json",
    "  --budget <eco|balanced|max>              Task token budget: 1M, 2.4M, or unlimited",
    "  --task-token-budget <tokens>            Override the default task allocation (0 disables)",
    "  --task-max-calls <calls>                Optional per-task model call cap (0 disables)",
    "  --deadline <+seconds|ISO-8601>           Print mode: stop the run by this time (exit 5)",
    "  --deadline-reserve <seconds>             Print mode: time before the deadline to wrap up",
    "  --no-tui                                 Force one-shot CLI mode",
    "  --bare                                   Run reduced startup and suppress all session hook extensions",
    "  --light                                  Start with core tools and discover more (default)",
    "  --standard                               Start with the standard tool set instead of Light",
    "  -c, --continue                           Continue the latest project session",
    "  -r, --resume <session-id>                Resume a prior project session in the TUI",
    "  --profile <name>                         Use a named config profile",
    "  --config <path>                          Load an explicit config.toml layer",
    "  --provider <name>                        Override provider for this session",
    "  --model <id|provider:id>                 Override model for this session",
    "  --permission-mode <mode>                 Override the startup permission mode",
    "  --autonomous                             Enable autonomous tick mode",
    "  --bypass-approvals                       Skip approval prompts, sandbox escalation requests",
    "                                           included; commands start in the OS sandbox",
    "  --dangerously-bypass-approvals-and-sandbox",
    "                                           Bypass approvals and sandbox checks",
    "  --image <file|url|data-url>              Attach a startup image",
    "",
    "Examples:",
    "  agenc",
    "  agenc init",
    '  agenc "summarize this repository"',
    '  agenc --no-tui "run the tests and report failures"',
    "  agenc --resume <session-id>",
    '  agenc agent start "fix the failing parser test"',
    "  agenc config validate",
    "  agenc mcp serve --transport stdio",
    "  agenc mcp list",
    "  agenc help permissions",
  ].join("\n");
}


function normalizeCliHelpTopic(topic: string): string {
  return topic.trim().toLowerCase();
}


export function formatCliHelpTopicText(topic: string): string | null {
  switch (normalizeCliHelpTopic(topic)) {
    case "":
      return formatCliHelpText();
    case "agent":
      return formatAgenCAgentCliHelpText();
    case "help":
      return formatCliHelpText();
    case "init":
      return formatAgenCInitCliHelpText();
    case "auth":
      return retiredCommandNotice("login");
    case "login":
    case "logout":
    case "whoami":
    case "account-access":
    case "remote":
      return retiredCommandNotice(normalizeCliHelpTopic(topic));
    case "openai-login":
    case "openai-logout":
    case "openai-auth-status":
    case "chatgpt-login":
    case "chatgpt-logout":
    case "chatgpt-auth-status":
      return formatOpenAiAuthCliHelpText();
    case "grok-login":
    case "grok-logout":
    case "grok-auth-status":
    case "xai-login":
    case "xai-logout":
    case "xai-auth-status":
      return formatGrokAuthCliHelpText();
    case "openai-models":
      return formatOpenAiModelsCliHelpText();
    case "kimi-models":
      return formatKimiModelsCliHelpText();
    case "daemon":
      return formatAgenCDaemonCliHelpText();
    case "mcp":
      return formatAgenCMcpCliHelpText();
    case "doctor":
      return formatAgenCDoctorCliHelpText();
    case "onboard":
      return formatAgenCOnboardCliHelpText();
    case "security":
      return formatAgenCSecurityCliHelpText();
    case "update":
      return formatAgenCUpdateCliHelpText();
    case "gateway":
      return formatAgenCGatewayCliHelpText();
    case "budget":
      return formatAgenCBudgetCliHelpText();
    case "run":
      return formatAgenCRunCliHelpText();
    case "permissions":
      return formatAgenCPermissionsCliHelpText();
    case "plugin":
    case "plugins":
      return formatAgenCPluginCliHelpText();
    case "skills":
      return formatAgenCSkillsCliHelpText();
    case "providers":
      return formatAgenCProvidersCliHelpText();
    case "config":
      return formatAgenCConfigCliHelpText();
    case "state":
      return formatAgenCStateCliHelpText();
    case "trajectories":
      return formatAgenCTrajectoriesCliHelpText();
    default:
      return null;
  }
}


type StartupShortCircuit =
  | { readonly kind: "help"; readonly text: string }
  | { readonly kind: "version"; readonly text: string }
  | { readonly kind: "error"; readonly message: string };


export function detectStartupShortCircuit(
  argv: readonly string[],
): StartupShortCircuit | null {
  if (argv[0] === "help") {
    if (argv.length > 2) {
      return {
        kind: "error",
        message: "help accepts at most one command topic",
      };
    }
    const topic = argv[1] ?? "";
    if (topic === "--help" || topic === "-h") {
      return { kind: "help", text: formatCliHelpText() };
    }
    const text = formatCliHelpTopicText(topic);
    if (text === null) {
      return {
        kind: "error",
        message: `unknown help topic: ${topic}\nRun 'agenc help' to see available topics.`,
      };
    }
    return { kind: "help", text };
  }
  const shortCircuitFlag = startupShortCircuitFlag(argv);
  if (shortCircuitFlag === "help") {
    return { kind: "help", text: formatCliHelpText() };
  }
  if (shortCircuitFlag === "version") {
    return { kind: "version", text: `agenc ${VERSION}` };
  }
  return null;
}


export function envForAttachBootstrap(
  env: NodeJS.ProcessEnv,
  workspace: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    AGENC_WORKSPACE: workspace,
  };
}


// ─────────────────────────────────────────────────────────────────────
// Signal handlers (I-45 / I-46 / I-47)
// ─────────────────────────────────────────────────────────────────────

/**
 * Mutable latch SIGUSR1 flips when the operator requests a config
 * reload. I-47: the handler never reloads mid-turn; the between-turn
 * check in `maybeReloadConfigBetweenTurns` drains the latch before
 * the next `runTurn`.
 */
export interface ConfigReloadLatch {
  requested: boolean;
}


export function installSignalHandlers(
  getSession: () => Session | null,
  configReloadLatch: ConfigReloadLatch,
  proc: Pick<NodeJS.Process, "once" | "on"> = process,
): void {
  // Wave 5-B: tear the Ink tree down before we abort the session so a
  // lingering renderer can't paint into a terminal that's about to be
  // reset by `signal-exit`. No-op when no TUI is active.
  const unmountActiveInk = (): void => {
    try {
      activeInkUnmount?.();
    } catch {
      // Ink may have torn itself down already.
    }
  };
  // I-45: SIGTERM — orderly shutdown, exit 0.
  proc.once("SIGTERM", () => {
    unmountActiveInk();
    getSession()?.abortTerminal("signal_received");
  });
  // I-46: SIGHUP — same path as stdin loss (T12 wires the stdin handler).
  proc.once("SIGHUP", () => {
    unmountActiveInk();
    getSession()?.abortTerminal("stdin_lost");
  });
  // I-47: SIGUSR1 — config reload requested (takes effect next turn per I-30).
  //       SIGUSR2 — state dump to ~/.agenc/diag-<pid>-<ts>.json (T-future).
  proc.on("SIGUSR1", () => {
    // T10 Group I: latch only. The between-turn drain runs the real
    // ConfigStore.reload() + clearSystemPromptSections() + emits a
    // warning event once the current turn (if any) completes.
    configReloadLatch.requested = true;
    getSession()?.emit({
      id: "startup",
      msg: {
        type: "warning",
        payload: {
          cause: "config_reload_requested",
          message: "config reload will take effect at next turn (I-30)",
        },
      },
    });
  });
  proc.on("SIGUSR2", () => {
    // T-future: dump session state. Logged as a warning so we can audit.
    getSession()?.emit({
      id: "startup",
      msg: {
        type: "warning",
        payload: {
          cause: "state_dump_requested",
          message: "state dump requested (T-future)",
        },
      },
    });
  });
}


// ─────────────────────────────────────────────────────────────────────
// T10 Group I — I-47 between-turn config reload
// ─────────────────────────────────────────────────────────────────────

/**
 * Drain the SIGUSR1 latch if set. Reloads the ConfigStore, wipes the
 * system-prompt section cache so a stale static head can't leak into
 * the next turn, and emits a session warning documenting the change.
 *
 * MUST be called between turns, never mid-turn. I-47 + I-30.
 *
 * Returns `{ reloaded, previous, next }` so callers/tests can inspect
 * the transition.
 */
export async function maybeReloadConfigBetweenTurns(params: {
  readonly latch: ConfigReloadLatch;
  readonly store: ConfigStore;
  readonly session: Session | null;
  readonly clearCache?: () => void;
}): Promise<
  | { readonly reloaded: false }
  | {
      readonly reloaded: true;
      readonly previous: AgenCConfig;
      readonly next: AgenCConfig;
    }
> {
  if (!params.latch.requested) return { reloaded: false };
  const previous = params.store.current();
  const next = await params.store.reload();
  params.latch.requested = false;
  // Wipe the prompt-section cache so the refresh picks up any new
  // static-head inputs (env info, model, MCP, etc.) on the next turn.
  (params.clearCache ?? clearSystemPromptSections)();
  let mcpRefreshSuffix = "";
  const refreshMcp = (
    params.session?.services as
      { mcpManager?: Session["services"]["mcpManager"] } | undefined
  )?.mcpManager?.refreshFromAuthority;
  if (params.session && typeof refreshMcp === "function") {
    try {
      const result = await refreshMcp.call(params.session.services.mcpManager);
      mcpRefreshSuffix = `; MCP refreshed (${result.configuredServers.length} configured, ${result.requiredServers.length} required)`;
    } catch (error) {
      params.session.emit({
        id: params.session.nextInternalSubId(),
        msg: {
          type: "error",
          payload: {
            cause: "mcp_config_refresh_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        },
      });
      throw error;
    }
  }
  params.session?.emit({
    id: params.session.nextInternalSubId(),
    msg: {
      type: "warning",
      payload: {
        cause: "config_reloaded",
        message: `config reloaded (model: ${previous.model ?? "default"} → ${next.model ?? "default"})${mcpRefreshSuffix}`,
      },
    },
  });
  return { reloaded: true, previous, next };
}


// ─────────────────────────────────────────────────────────────────────
// System prompt + rendering
// ─────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────
// T10 Group I — runSingleTurn seam (R1: multi-turn future-proofing)
// ─────────────────────────────────────────────────────────────────────

/**
 * Inputs the single-turn helper needs per invocation. Kept narrow so a
 * future multi-turn REPL loop can call `runSingleTurn` repeatedly with
 * the same shared state and a fresh `input` each pass.
 */
export type { RunSingleTurnOpts, PreparedTurnRuntimeInputs } from "./local-turn-runtime.js";


/** Compatibility seam: ordinary daemon-backed startup does not load local execution. */
export async function* runSingleTurn(
  opts: RunSingleTurnOpts,
): AsyncGenerator<PhaseEvent, Terminal | undefined> {
  const runtime = await import("./local-turn-runtime.js");
  return yield* runtime.runSingleTurn(opts, maybeReloadConfigBetweenTurns);
}


export async function prepareTurnRuntimeInputs(
  params: Parameters<typeof import("./local-turn-runtime.js").prepareTurnRuntimeInputs>[0],
): Promise<PreparedTurnRuntimeInputs> {
  const runtime = await import("./local-turn-runtime.js");
  return runtime.prepareTurnRuntimeInputs(params);
}


function resolveUserHome(
  env: NodeJS.ProcessEnv = process.env,
  fallback: string = readProcessCwdSafely() ?? ".",
): string {
  return env.HOME ?? env.USERPROFILE ?? fallback;
}



function installTuiSessionContract(params: {
  readonly session: Session;
  readonly configStore: ConfigStore;
  readonly agencHome: string;
  readonly resolvedProvider: string;
  readonly autonomousModeEnabled: boolean;
  readonly loadTurnInputsFn: () => Promise<PreparedTurnRuntimeInputs>;
  readonly runSingleTurnFn?: typeof runSingleTurn;
}): () => void {
  const configReloadLatch: ConfigReloadLatch = { requested: false };
  let sessionRef: Session | null = params.session;
  installSignalHandlers(() => sessionRef, configReloadLatch);
  const autonomousKeepalive = new AutonomousKeepaliveScheduler({
    isActive: () =>
      isAutonomousModeEnabled({
        enabled: params.autonomousModeEnabled,
        permissionContext: params.session.permissionModeRegistry.current(),
      }),
    submitTick: (tick) =>
      params.session.submit(tick, { source: AUTONOMOUS_SUBMIT_SOURCE }),
    onError: (error) => {
      params.session.emit({
        id: params.session.nextInternalSubId(),
        msg: {
          type: "warning",
          payload: {
            cause: "autonomous_keepalive_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        },
      });
    },
  });

  params.session.installTurnDriverHooks({
    submit: async (
      message: string | readonly LLMContentPart[],
      submitOpts?: SessionSubmitOptions,
    ) => {
      const isAutonomousTick = submitOpts?.source === AUTONOMOUS_SUBMIT_SOURCE;
      const userStopGenerationToRelease = submitOpts?.source === "user"
        ? params.session.userStopGeneration
        : undefined;
      if (!isAutonomousTick) autonomousKeepalive.cancel();
      if (
        isAutonomousTick &&
        !isAutonomousModeEnabled({
          enabled: params.autonomousModeEnabled,
          permissionContext: params.session.permissionModeRegistry.current(),
        })
      ) {
        return;
      }

      let completedPromptTurn = false;
      let lastTurnToolNames = new Set<string>();
      let lastTurnStopReason:
        Extract<PhaseEvent, { type: "turn_complete" }>["stopReason"] | null =
        null;
      const runPromptTurn = async (
        prompt: string | readonly LLMContentPart[],
        opts: {
          readonly displayInput?: string | null;
        } = {},
      ): Promise<void> => {
        const preparedPrompt = await prepareUserPromptForTurn({
          session: params.session,
          configStore: params.configStore,
          input: prompt,
        });
        if (preparedPrompt.blocked) return;
        const ctx = params.session.newDefaultTurn();
        // The task-dispatch subsystem (see session/tasks.ts) owns the
        // activeTurn lifecycle now. `runTurnKernel` calls
        // `session.spawnTask` at entry (which aborts any prior turn
        // with `TurnAbortReason::Replaced`) and `session.onTaskFinished`
        // in a finally. The earlier ad-hoc `activeTurn.swap` pattern
        // here was redundant AND incorrect under the new semantics: it
        // would populate the slot before the kernel tried to spawn,
        // and the kernel would then abort it as a "replaced" prior
        // turn.
        const toolNames = new Set<string>();
        const driveSingleTurn = params.runSingleTurnFn ?? runSingleTurn;
        for await (const event of driveSingleTurn({
          session: params.session,
          ctx,
          input: preparedPrompt.input,
          userStopGenerationToRelease,
          displayInput:
            opts.displayInput !== undefined
              ? opts.displayInput
              : preparedPrompt.displayInput,
          agencHome: params.agencHome,
          configStore: params.configStore,
          configReloadLatch,
          loadTurnInputsFn: params.loadTurnInputsFn,
          provider: params.resolvedProvider,
        })) {
          if (event.type === "tool_call") {
            toolNames.add(event.toolCall.name);
          }
          if (event.type === "turn_complete") {
            lastTurnStopReason = event.stopReason;
          }
          params.session.emitPhaseEvent(event);
        }
        lastTurnToolNames = toolNames;
        completedPromptTurn = true;
        autonomousKeepalive.setContextBlocked(
          lastTurnStopReason === "error" ||
            lastTurnStopReason === "compact_failed",
        );
      };

      const shouldScheduleNextAutonomousTick = (): boolean => {
        if (!completedPromptTurn) return false;
        if (lastTurnStopReason !== "completed") return false;
        if (!autonomousKeepalive.isActive()) return false;
        if (!isAutonomousTick) return true;
        if (lastTurnToolNames.has("Sleep")) return true;
        const activeToolNames = [...lastTurnToolNames].filter(
          (name) => name !== "SendUserMessage",
        );
        return activeToolNames.length > 0;
      };

      const emitSlashResult = (
        input: string,
        result:
          | { readonly kind: "text"; readonly text: string }
          | { readonly kind: "compact"; readonly text: string }
          | { readonly kind: "prompt"; readonly content: string }
          | { readonly kind: "skip" }
          | { readonly kind: "exit"; readonly code: number }
          | { readonly kind: "error"; readonly message: string },
      ): void => {
        params.session.emitPhaseEvent({
          type: "slash_result",
          input,
          result,
          timestamp: Date.now(),
          turnId: params.session.activeTurn.unsafePeek()?.turnId,
        } as unknown as PhaseEvent);
      };

      const trimmed = typeof message === "string" ? message.trimStart() : "";
      if (typeof message === "string" && trimmed.startsWith("/")) {
        // The TUI publishes `session.appStateBridge` from
        // AgenCAppStateProvider so slash commands can refresh React-side
        // state synchronously (e.g., `/model` updates the status bar
        // immediately without waiting for the next turn boundary).
        const appStateBridge = (
          params.session as Session & {
            appStateBridge?: SlashCommandAppStateBridge;
          }
        ).appStateBridge;
        const { runSlashCommand } = await import("./slash.js");
        const slash = await runSlashCommand(message, {
          session: params.session,
          cwd: params.session.sessionConfiguration.cwd ?? process.cwd(),
          home: resolveUserHome(
            process.env,
            params.session.sessionConfiguration.cwd ?? process.cwd(),
          ),
          agencHome: params.agencHome,
          configStore: params.configStore,
          ...(appStateBridge ? { appState: appStateBridge } : {}),
        });
        switch (slash.kind) {
          case "skip":
            emitSlashResult(message, {
              kind: "error",
              message: /[\r\n]/.test(message)
                ? "slash command rejected (multi-line input not allowed)"
                : "slash command rejected (invalid syntax)",
            });
            return;
          case "passthrough":
            await runPromptTurn(slash.input);
            if (shouldScheduleNextAutonomousTick()) {
              autonomousKeepalive.scheduleNext();
            }
            return;
          case "unknown":
          case "blocked_by_bridge":
            emitSlashResult(message, {
              kind: "error",
              message: slash.message,
            });
            return;
          case "dispatched":
            emitSlashResult(message, slash.result);
            if (slash.result.kind === "compact") {
              autonomousKeepalive.setContextBlocked(false);
            }
            if (slash.result.kind === "prompt") {
              await runPromptTurn(slash.result.content);
              if (shouldScheduleNextAutonomousTick()) {
                autonomousKeepalive.scheduleNext();
              }
              return;
            }
            if (slash.result.kind === "exit") {
              autonomousKeepalive.dispose();
              activeInkUnmount?.();
            }
            return;
        }
      }

      await runPromptTurn(message, {
        displayInput:
          submitOpts?.displayUserMessage !== undefined
            ? submitOpts.displayUserMessage
            : isAutonomousTick
              ? null
              : undefined,
      });
      if (shouldScheduleNextAutonomousTick()) {
        autonomousKeepalive.scheduleNext();
      }
    },
    flushEventLog: () => {
      params.session.rolloutStore?.flushDurable();
    },
  });

  return () => {
    sessionRef = null;
    autonomousKeepalive.dispose();
    params.session.installTurnDriverHooks(null);
  };
}


export const __installTuiSessionContractForTest = installTuiSessionContract;


// ─────────────────────────────────────────────────────────────────────
// Wave 5-B: shared module-level unmount ref. Signal handlers call this
// before `session.abortTerminal(...)` so the Ink tree tears down cleanly
// when a TUI is active. The wrapper is `null` while only the one-shot
// path is running.
// ─────────────────────────────────────────────────────────────────────

let activeInkUnmount: (() => void) | null = null;


/** Test-only helper — reset the module-level unmount ref between tests. */
export function __resetActiveInkUnmountForTest(): void {
  activeInkUnmount = null;
}


/** Test-only helper — install an unmount hook from unit tests. */
export function __setActiveInkUnmountForTest(fn: (() => void) | null): void {
  activeInkUnmount = fn;
}


/** Test seam: shorten the one-shot deadline backstop (null restores it). */
export function setOneShotDeadlineBackstopForTests(
  timing: { afterDeadlineMs: number; settleMs: number } | null,
): void {
  (globalThis as OneShotDeadlineBackstopGlobal).__agencOneShotDeadlineBackstop = timing;
}


// ─────────────────────────────────────────────────────────────────────
// TUI entry adapters
// ─────────────────────────────────────────────────────────────────────

/**
 * Load `tui/main.js` via dynamic import so the main `tsconfig.json`
 * (which excludes `src/tui/**`) can still typecheck `bin/agenc.ts`.
 * The TUI module itself is compiled through `tsconfig.tui.json`.
 */
async function loadBootTUI(): Promise<
  (opts: {
    session: unknown;
    model?: string;
    initialPrompt?: string;
    initialComposerText?: string;
    initialUserMessages?: readonly LLMMessage[];
    stdinMode?: "readable" | "data";
    beforeTerminalLossExit?: () => Promise<void>;
  }) => Promise<{ unmount: () => void; waitUntilExit: () => Promise<void> }>
> {
  // The path is relative to the *compiled* output layout (both
  // `src/bin/agenc.ts` and `src/tui/main.tsx` emit into sibling
  // directories under `dist/`). We dodge static resolution by passing
  // the specifier through a variable — the main `tsconfig.json`
  // excludes `src/tui/**` so a direct `import("../tui/main.js")`
  // would fail to typecheck for lack of JSX configuration. The TUI
  // module is compiled through `tsconfig.tui.json` + tsup; runtime
  // resolution works unchanged because `dist/tui/main.js` sits next
  // to `dist/bin/agenc.js`.
  const specifier = "../tui/main.js";
  const mod = (await import(specifier)) as {
    readonly bootTUI: (opts: {
      session: unknown;
      model?: string;
      initialPrompt?: string;
      initialComposerText?: string;
      initialUserMessages?: readonly LLMMessage[];
      stdinMode?: "readable" | "data";
      beforeTerminalLossExit?: () => Promise<void>;
    }) => Promise<{
      unmount: () => void;
      waitUntilExit: () => Promise<void>;
    }>;
  };
  return mod.bootTUI;
}


/**
 * Read and clear the session id the in-session `/resume` picker asked to
 * relaunch into. Loaded through a variable specifier for the same reason
 * as `loadBootTUI`: `src/tui/**` is excluded from the main tsconfig and
 * compiled separately, so a static `import("../tui/pending-resume.js")`
 * would not typecheck here. Returns `null` when no resume was requested
 * (the common case — the user just exited normally).
 */
async function consumePendingResumeSessionId(): Promise<string | null> {
  const specifier = "../tui/pending-resume.js";
  const mod = (await import(specifier)) as {
    readonly consumePendingResumeSessionId: () => string | null;
  };
  return mod.consumePendingResumeSessionId();
}


/**
 * After a live TUI exits, check whether the `/resume` picker requested a
 * relaunch. If so, re-enter the proven `resumeTUIEntry` attach path for
 * the chosen session (rehydrates cold rollouts + rebuilds the daemon
 * bridge). Runs only after `waitUntilExit()` + teardown, so the prior
 * session is cleanly detached first. Returns the exit code to surface.
 */
export async function exitOrResumeAfterTui(
  exitCode: number,
  startupCliFlags?: StartupCliFlags,
): Promise<number> {
  const state = await loadUpdateRelaunchState();
  const relaunch = state.consumePendingUpdateRelaunch();
  if (relaunch !== null) return relaunchAfterUpdate(relaunch, state, startupCliFlags);
  const resumeId = await consumePendingResumeSessionId();
  if (resumeId === null) return exitCode;
  try {
    return await daemonCliDeps().resumeTui({ resumeId }, startupCliFlags, {
      throwOnOpenFailure: true,
    });
  } catch (error) {
    if (!(error instanceof ResumeTuiOpenError)) throw error;
    process.stderr.write(`agenc: unable to resume session: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  // The previous renderer has already detached. Keep an idle TUI available
  // so a failed picker selection can be corrected without restarting the CLI.
  return bootTUIEntry({
    resumeFailureMessage: "Could not open that conversation. Choose another with /resume.",
  }, startupCliFlags);
}


type UpdateRelaunchStateModule = typeof import("../tui/update-relaunch-state.js");

/** Loaded like pending-resume: one copy shared with the TUI. */
async function loadUpdateRelaunchState(): Promise<UpdateRelaunchStateModule> {
  const specifier = "../tui/update-relaunch-state.js";
  return (await import(specifier)) as UpdateRelaunchStateModule;
}

/**
 * The update menu installed a new version and the TUI has exited: move the
 * daemon, then replace this process with the new version in the same
 * conversation, or reopen this version with the reason.
 */
async function relaunchAfterUpdate(
  request: import("../tui/update-relaunch-state.js").UpdateRelaunchRequest,
  state: UpdateRelaunchStateModule,
  startupCliFlags?: StartupCliFlags,
): Promise<number> {
  const agencHome = resolveAgencHome(process.env);
  const execve = (process as unknown as {
    execve?: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never;
  }).execve;
  return runUpdateRelaunch(request, {
    agencHome,
    pid: process.pid,
    platform: process.platform,
    env: userRuntimeEnvironment(process.env),
    runDaemonStep: (current, extraArgs) => restartDaemonThroughActivatedWrapper({
      wrapperPath: current.command,
      agencHome,
      env: process.env,
      targetVersion: current.targetVersion,
    }, {
      extraArgs,
      onProgress: (line) => process.stderr.write(`agenc: ${line}\n`),
    }),
    execve: (file, args, env) => {
      if (execve === undefined) throw new Error("this Node cannot replace its process");
      execve(file, args, env);
    },
    chdir: (cwd) => process.chdir(cwd),
    reopen: async (current, notice, follow) => {
      state.setPendingUpdateNotice(notice);
      state.setPendingUpdateFollow(follow);
      if (current.conversationId !== undefined) {
        try {
          return await daemonCliDeps().resumeTui({ resumeId: current.conversationId }, startupCliFlags, {
            throwOnOpenFailure: true,
          });
        } catch (error) {
          if (!(error instanceof ResumeTuiOpenError)) throw error;
        }
      }
      return bootTUIEntry(current.conversationId === undefined ? {} : {
        resumeFailureMessage: `${notice.text} Reopen the conversation with /resume.`,
      }, startupCliFlags);
    },
    markerName: state.AGENC_UPDATE_RELAUNCH_ENV,
    encodeMarker: state.encodeUpdateRelaunchMarker,
    write: (line) => process.stderr.write(`${line}\n`),
  });
}

/**
 * A process the update relaunched reopens its conversation; if that fails it
 * starts a fresh TUI with the reason instead of exiting to the shell.
 */
async function resumeTuiAfterUpdate(
  args: ResumeTUIArgs,
  startupCliFlags: StartupCliFlags,
  version: string,
): Promise<number> {
  try {
    return await resumeTUIEntry(args, startupCliFlags, { throwOnOpenFailure: true });
  } catch (error) {
    if (!(error instanceof ResumeTuiOpenError)) throw error;
    return bootTUIEntry({
      resumeFailureMessage: `Updated to AgenC ${version}, but the conversation could not be reopened (${error.message}). Reopen it with /resume.`,
    }, startupCliFlags);
  }
}

export async function resolveAttachTargetTrustRoot(
  client: Awaited<
    ReturnType<typeof createConnectedAgenCJsonLineDaemonTuiClient>
  >,
  agentId: string,
): Promise<string> {
  const matches = (await listAgenCDaemonAgents(client)).filter(
    (agent) => agent.agentId === agentId,
  );

  if (matches.length !== 1) {
    throw new Error(`daemon agent not found for attach: ${agentId}`);
  }
  const cwd = matches[0]?.cwd?.trim();
  if (cwd === undefined || cwd.length === 0) {
    throw new Error(`daemon agent has no workspace metadata: ${agentId}`);
  }
  return cwd;
}


async function loadCreateDaemonTuiSession(): Promise<
  (opts: {
    baseSession: unknown;
    client: unknown;
    sessionId: string;
    agentId?: string;
    conversationId?: string;
    transcriptSnapshot?: import("../app-server/protocol/index.js").SessionTranscriptV2Result;
    clientId: string;
    runtimeSettingsCursor: { readonly eventId: string; readonly cwd: string };
  }) => Promise<unknown>
> {
  const mod = (await import("../tui/daemon-session.js")) as {
    readonly createDaemonTuiSession: (opts: {
      baseSession: unknown;
      client: unknown;
      sessionId: string;
      agentId?: string;
      conversationId?: string;
      transcriptSnapshot?: import("../app-server/protocol/index.js").SessionTranscriptV2Result;
      clientId: string;
      runtimeSettingsCursor: {
        readonly eventId: string;
        readonly cwd: string;
      };
    }) => unknown;
  };
  return (opts) => Promise.resolve(mod.createDaemonTuiSession(opts));
}


type EarlyInputCapture = {
  readonly startCapturingEarlyInput?: () => void;
  readonly consumeEarlyInput?: (options?: {
    readonly restoreRawMode?: boolean;
    readonly preserveWhitespace?: boolean;
  }) => string;
  readonly stopCapturingEarlyInput?: (options?: {
    readonly restoreRawMode?: boolean;
  }) => void;
  readonly waitForTerminalReports?: (timeoutMs?: number) => Promise<void>;
};


async function startTuiEarlyInputCapture(preserveWhitespace = false): Promise<() => string> {
  try {
    const mod = (await import("../utils/earlyInput.js")) as EarlyInputCapture;
    mod.startCapturingEarlyInput?.();
    // Keep raw mode until the terminal answers the startup background query
    // (one round trip), so the 'auto' theme is known before the first frame
    // and the reply is never echoed.
    await mod.waitForTerminalReports?.();
    return () => mod.consumeEarlyInput?.({ restoreRawMode: true, preserveWhitespace }) ?? "";
  } catch {
    return () => "";
  }
}


function messageContentBlocksFromUnknown(
  input: unknown,
): MessageContentBlock[] {
  if (typeof input === "string") return [{ type: "text", text: input }];
  if (typeof input !== "object" || input === null) return [];
  const content = (input as { readonly content?: unknown }).content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part): MessageContentBlock[] => {
    if (typeof part !== "object" || part === null) return [];
    const record = part as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly image_url?: unknown;
    };
    if (record.type === "text" && typeof record.text === "string") {
      return [{ type: "text", text: record.text }];
    }
    if (record.type === "image_url") {
      const image = record.image_url;
      if (
        typeof image === "object" &&
        image !== null &&
        typeof (image as { readonly url?: unknown }).url === "string"
      ) {
        return [
          {
            type: "image_url",
            image_url: { url: (image as { readonly url: string }).url },
          },
        ];
      }
    }
    return [];
  });
}


type TuiSessionShape = Pick<
  AgenCTuiBridgeSession,
  "listDaemonSessionProcesses" | "stopDaemonSessionProcess" | "updateDaemonSessionGoal"
> & {
  readonly workflowApprovalControls?: WorkflowApprovalControls;
  executeShellCommand?: AgenCTuiBridgeSession["executeShellCommand"];
  executeDaemonStatusLine?: AgenCTuiBridgeSession["executeDaemonStatusLine"];
  readonly services?: {
    readonly mcpManager?: NonNullable<Session["services"]["mcpManager"]>;
    readonly [key: string]: unknown;
  };
  submit?: (message: string, opts?: SessionSubmitOptions) => Promise<void>;
  enqueueIdleInput?: (input: unknown, ownership?: IdleInputOwnership) => number;
  enqueueIdleInputBatch?: (
    inputs: readonly unknown[],
    ownership?: IdleInputOwnership,
  ) => number;
  enqueueIdleInputBatchOwned?: (
    inputs: readonly unknown[],
    ownership?: IdleInputOwnership,
  ) => IdleInputAdmission;
  rollbackIdleInputAdmission?: (token: string) => boolean;
  commitIdleInputAdmission?: (token: string) => boolean;
  subscribeToEvents?: (cb: (event: unknown) => void) => () => void;
  subscribeToCompactProgress?: (cb: (event: CompactionProgressEvent) => void) => () => void;
  emit?: (event: unknown) => void;
  emitPhaseEvent?: (event: PhaseEvent) => void;
  cancelActiveTurn?: (reason?: string) => Promise<void>;
  clearDaemonSession?: () => Promise<void>;
  resolveDaemonToolCall?: (
    params: ResolveDaemonToolCallParams,
  ) => Promise<unknown>;
  getDaemonSessionSnapshot?: () => Promise<unknown>;
  partialCompactFromMessage?: (params: {
    readonly messageOrdinal: number;
    readonly direction: "from" | "up_to";
    readonly feedback?: string;
    readonly signal?: AbortSignal;
  }) => Promise<unknown>;
  rollbackCompaction?: (params: {
    readonly attemptId: string;
    readonly reviewedBranchTargetSessionId?: string;
  }) => Promise<unknown>;
  extendCompactionRollbackRetention?: (params: {
    readonly attemptId: string;
    readonly extendedUntilMs: number;
  }) => Promise<unknown>;
  rewindConversationToMessage?: (params: { readonly messageOrdinal: number }) => Promise<unknown>;
  previewFileRewind?: (params: { readonly messageOrdinal: number }) => Promise<unknown>;
  rewindFilesToMessage?: (params: { readonly messageOrdinal: number }) => Promise<unknown>;
  setPendingProviderSwitch?: (
    pending: { provider: string; model: string; profile?: string } | null,
  ) => void;
  useSessionProviderKey?: (provider: string, apiKey: string) => Promise<void>;
  applyProviderModelSelection?: (selection: {
    readonly provider: string;
    readonly model: string;
  }) => Promise<ProviderModelSelectionOutcome>;
  setDaemonPermissionMode?: (mode: string) => Promise<unknown>;
  mutateDaemonPermissionRule?: AgenCTuiBridgeSession["mutateDaemonPermissionRule"];
  getDaemonHooksStatus?: () => Promise<unknown>;
  setDaemonHooksDisabled?: (disabled: boolean) => Promise<unknown>;
  applyDaemonConfig?: (params: {
    taskBudgetLevel?: "eco" | "balanced" | "max";
    readonly taskTokenBudget?: number;
    profile?: string;
    reload?: boolean;
  }) => Promise<unknown>;
  getInitialTranscriptEvents?: () => readonly unknown[];
  listMcpClients?: () => readonly unknown[];
  listMcpTools?: () => readonly unknown[];
  mcpSurfaceSnapshot?: () => McpSurfaceSnapshot;
  refreshMcpSurface?: () => Promise<McpSurfaceSnapshot>;
  subscribeToMcpSurface?: (
    cb: (snapshot: McpSurfaceSnapshot) => void,
  ) => () => void;
  activeTurn?: {
    unsafePeek?: () => { readonly turnId: string } | null;
  } | null;
};


function requireTuiSessionConfigStore(session: unknown): ConfigStore {
  if (!isRecord(session) || !isRecord(session.services)) {
    throw new Error("TUI session is missing its canonical ConfigStore");
  }
  const configStore = session.services.configStore;
  if (!(configStore instanceof ConfigStore)) {
    throw new Error("TUI session is missing its canonical ConfigStore");
  }
  return configStore;
}


type LocalTuiSlashOutcome =
  | { readonly kind: "handled" }
  | { readonly kind: "prompt"; readonly content: string };


async function handleLocalTuiSlashCommand(params: {
  readonly message: string;
  readonly session: TuiSessionShape & Record<string, unknown>;
  readonly subscribers: Iterable<(event: unknown) => void>;
  readonly configStore: Pick<ConfigStore, "current">;
  readonly agencHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<LocalTuiSlashOutcome> {
  const appStateBridge = (
    params.session as TuiSessionShape & {
      appStateBridge?: SlashCommandAppStateBridge;
    }
  ).appStateBridge;
  const { runSlashCommand } = await import("./slash.js");
  const slash = await runSlashCommand(params.message, {
    session: params.session as unknown as Session,
    cwd: params.cwd,
    home: resolveUserHome(params.env, params.cwd),
    agencHome: params.agencHome,
    configStore: params.configStore as ConfigStore,
    ...(appStateBridge ? { appState: appStateBridge } : {}),
  });
  switch (slash.kind) {
    case "skip":
      emitLocalTuiSlashResult(params.subscribers, params.message, {
        kind: "error",
        message: /[\r\n]/.test(params.message)
          ? "slash command rejected (multi-line input not allowed)"
          : "slash command rejected (invalid syntax)",
      });
      return { kind: "handled" };
    case "passthrough":
      return { kind: "prompt", content: slash.input };
    case "unknown":
    case "blocked_by_bridge":
      emitLocalTuiSlashResult(params.subscribers, params.message, {
        kind: "error",
        message: slash.message,
      });
      return { kind: "handled" };
    case "dispatched":
      emitLocalTuiSlashResult(params.subscribers, params.message, slash.result);
      if (slash.result.kind === "prompt") {
        return { kind: "prompt", content: slash.result.content };
      }
      if (slash.result.kind === "exit") {
        activeInkUnmount?.();
      }
      return { kind: "handled" };
  }
}


/**
 * The objective a speculatively provisioned TUI session carries until its
 * first prompt: the daemon's label for an interactive session that has not
 * been messaged yet (the desktop app creates its sessions the same way). The
 * rollout's canonical objective is still whatever the user types first.
 */
const SPECULATIVE_TUI_SESSION_LABEL = "Interactive session";

async function createDeferredDaemonPromptTuiSession(params: {
  readonly baseSession: unknown;
  readonly deps: AgenCDaemonCliDeps;
  readonly agencHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly runtimeOptions: AgentRuntimeOptions;
  readonly cwd: string;
  readonly clientId: string;
  readonly model?: string;
  readonly provider?: string;
  readonly profile?: string;
  readonly configPath?: string;
  readonly taskTokenBudget?: number;
  readonly taskMaxCalls?: number;
  readonly addDirs?: readonly string[];
  readonly preparePrompt?: typeof prepareDaemonTuiPrompt;
  readonly permissionMode?: AgentCreateParams["permissionMode"];
  readonly initialNotice?: string;
}): Promise<{
  readonly session: unknown;
  /**
   * Create the turn-deferred daemon session in the background while the user
   * types, so the first prompt starts its turn at once. Safe to skip.
   */
  readonly prewarm: () => void;
  /**
   * The terminal went away: retire the speculative session if no prompt used
   * it. A used session keeps running in the daemon and is not waited for.
   */
  readonly retireUnusedOnTerminalLoss: () => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const configStore = requireTuiSessionConfigStore(params.baseSession);
  // Mutable bootstrap config for the not-yet-created daemon session. Pre-first-
  // turn slash commands (`/model`, `/provider`, `/permissions mode`, `/plan`)
  // stage their choice HERE so the FIRST daemon turn (created lazily in
  // `ensureLiveSession`) consumes it. Seeded from the startup CLI flags; the
  // forwarders below overwrite these when `liveSession === null`. See the
  // pre-first-turn caveat fix.
  let pendingModel = params.model;
  let pendingProvider = params.provider;
  let pendingProfile = params.profile;
  let pendingPermissionMode = params.permissionMode;
  const sessionProviderKeys: Record<string, string> = {};
  let liveSession: TuiSessionShape | null = null;
  let liveSessionPromise: Promise<TuiSessionShape | null> | null = null;
  let liveAgentId: string | null = null;
  // Awaiting-first-turn tracks whether a turn-free prediction startup still
  // needs its first submission. Startup-deferred lasts longer: Editor turns
  // consume that first-submission slot without activating ordinary Agent
  // lifecycle hooks, so the TUI must continue owning daemon teardown.
  let liveSessionAwaitingFirstTurn = false;
  let liveSessionStartupDeferred = false;
  // Speculative provisioning (`prewarm`): while the user types the first
  // prompt, create the turn-deferred daemon session that prompt would
  // otherwise create after Enter. Every other entry point waits for it
  // first, so it is either the session they would have used or, when it
  // fails or a staged change outdates it, invisible.
  let speculativeStartup: Promise<void> | null = null;
  let speculativeSession: TuiSessionShape | null = null;
  let speculativeStale = false;
  const speculativeDiscards = new Set<Promise<void>>();
  // Unused speculative agents whose stop no daemon has taken yet (the daemon
  // was restarting). Retried on the next daemon session and at close.
  const pendingRetirements = new Set<string>();
  let daemonClient: Awaited<
    ReturnType<typeof createConnectedAgenCJsonLineDaemonTuiClient>
  > | null = null;
  type ConnectedDaemonTuiClient = Awaited<
    ReturnType<typeof createConnectedAgenCJsonLineDaemonTuiClient>
  >;
  type DaemonControlClient = Omit<
    ConnectedDaemonTuiClient,
    "request"
  > & {
    request<Method extends AgenCDaemonKnownMethod>(
      method: Method,
      params?: JsonObject,
      options?: { readonly signal?: AbortSignal },
    ): Promise<AgenCDaemonKnownResultByMethod[Method]>;
  };
  let daemonControlClient: DaemonControlClient | null = null;
  let daemonControlClientPromise: Promise<DaemonControlClient> | null =
    null;
  let deferredSessionClosed = false;
  const MAX_DEFERRED_QUEUED_INPUTS = 512;
  const MAX_DEFERRED_QUEUED_INPUT_BYTES = 16 * 1_024 * 1_024;
  type DeferredQueuedInput = {
    readonly blocks: readonly MessageContentBlock[];
    readonly bytes: number;
    readonly ownership?: IdleInputOwnership;
  };
  const queuedInputs: DeferredQueuedInput[] = [];
  let queuedInputCount = 0;
  let queuedInputBytes = 0;
  let nextQueuedInputSequence = 0;
  let inFlightQueuedInputs: ReadonlySet<DeferredQueuedInput> | null = null;
  const idleInputAdmissions = new Map<
    string,
    {
      readonly entries: readonly DeferredQueuedInput[];
      readonly inputCount: number;
      readonly bytes: number;
    }
  >();
  const liveInputAdmissions = new Map<
    string,
    | {
        readonly state: "pending";
        readonly origin: TuiSessionShape;
        readonly originToken: string;
      }
    | {
        readonly state: "settled";
        readonly rollbackResult: boolean;
      }
  >();
  const subscribers = new Set<(event: unknown) => void>();
  const liveUnsubscribers = new Map<(event: unknown) => void, () => void>();
  const mcpSurfaceSubscribers = new Set<
    (snapshot: McpSurfaceSnapshot) => void
  >();
  const liveMcpSurfaceUnsubscribers = new Map<
    (snapshot: McpSurfaceSnapshot) => void,
    () => void
  >();
  const lastMcpSurfaceSignatures = new Map<
    (snapshot: McpSurfaceSnapshot) => void,
    string
  >();
  const emptyMcpSurface: McpSurfaceSnapshot = Object.freeze({
    revision: 0,
    servers: Object.freeze([]),
    tools: Object.freeze([]),
  });

  type DeferredMcpManager = NonNullable<Session["services"]["mcpManager"]>;

  const currentLiveMcpManager = (): DeferredMcpManager | undefined =>
    liveSession?.services?.mcpManager;

  const noLiveMcpSession = (action: string): Error =>
    new Error(
      `Cannot ${action}: no live daemon session. Send a message first.`,
    );

  const requireLiveMcpManager = (action: string): DeferredMcpManager => {
    if (liveSession === null) throw noLiveMcpSession(action);
    const manager = currentLiveMcpManager();
    if (manager === undefined) {
      throw new Error(
        `Cannot ${action}: the live daemon session has no MCP authority.`,
      );
    }
    return manager;
  };

  const currentMcpSurfaceSnapshot = (): McpSurfaceSnapshot =>
    liveSession?.mcpSurfaceSnapshot?.() ?? emptyMcpSurface;

  const deliverMcpSurfaceSnapshot = (
    subscriber: (snapshot: McpSurfaceSnapshot) => void,
    snapshot: McpSurfaceSnapshot,
  ): void => {
    const signature = JSON.stringify([
      snapshot.revision,
      snapshot.servers,
      snapshot.tools,
    ]);
    if (lastMcpSurfaceSignatures.get(subscriber) === signature) return;
    lastMcpSurfaceSignatures.set(subscriber, signature);
    try {
      subscriber(snapshot);
    } catch {
      // A passive observer cannot interfere with daemon event delivery.
    }
  };

  const refreshCurrentMcpSurface = async (): Promise<McpSurfaceSnapshot> => {
    const live = liveSession;
    if (live === null) return emptyMcpSurface;
    const snapshot =
      (await live.refreshMcpSurface?.()) ??
      live.mcpSurfaceSnapshot?.() ??
      emptyMcpSurface;
    return liveSession === live ? snapshot : currentMcpSurfaceSnapshot();
  };

  const clearLiveMcpSurfaceSubscriptions = (): void => {
    for (const unsubscribe of liveMcpSurfaceUnsubscribers.values()) {
      try {
        unsubscribe();
      } catch {
        // Subscription cleanup is observational and must stay fail-soft.
      }
    }
    liveMcpSurfaceUnsubscribers.clear();
    lastMcpSurfaceSignatures.clear();
  };

  const attachLiveMcpSurfaceSubscriber = (
    live: TuiSessionShape,
    subscriber: (snapshot: McpSurfaceSnapshot) => void,
    emitCurrent: boolean,
  ): void => {
    try {
      const unsubscribe = live.subscribeToMcpSurface?.((snapshot) => {
        if (liveSession !== live || !mcpSurfaceSubscribers.has(subscriber)) {
          return;
        }
        deliverMcpSurfaceSnapshot(subscriber, snapshot);
      });
      if (unsubscribe !== undefined) {
        liveMcpSurfaceUnsubscribers.set(subscriber, unsubscribe);
      }
    } catch {
      // A passive subscription cannot make an otherwise healthy attach fail.
    }
    if (!emitCurrent || liveSession !== live) return;
    deliverMcpSurfaceSnapshot(
      subscriber,
      live.mcpSurfaceSnapshot?.() ?? emptyMcpSurface,
    );
  };

  const attachLiveMcpSurfaceSubscribers = (live: TuiSessionShape): void => {
    clearLiveMcpSurfaceSubscriptions();
    for (const subscriber of mcpSurfaceSubscribers) {
      attachLiveMcpSurfaceSubscriber(live, subscriber, true);
    }
    void (async () => {
      const refreshed =
        (await live.refreshMcpSurface?.()) ??
        live.mcpSurfaceSnapshot?.() ??
        emptyMcpSurface;
      if (liveSession !== live) return;
      for (const subscriber of mcpSurfaceSubscribers) {
        deliverMcpSurfaceSnapshot(subscriber, refreshed);
      }
    })().catch((error: unknown) => {
      logForDebugging(
        `Deferred daemon MCP status refresh failed after attach: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { level: "warn" },
      );
    });
  };

  const coldMcpManager: DeferredMcpManager = {
    effectiveServers: async () => {
      throw noLiveMcpSession("read MCP server status");
    },
    toolPluginProvenance: async () => undefined,
    refreshFromAuthority: async () => {
      const manager = requireLiveMcpManager("refresh MCP authority");
      if (manager.refreshFromAuthority === undefined) {
        throw new Error(
          "Cannot refresh MCP authority: the live daemon session does not support it.",
        );
      }
      return manager.refreshFromAuthority();
    },
    reconnectServer: async (name) => {
      const manager = requireLiveMcpManager(`reconnect MCP server "${name}"`);
      if (manager.reconnectServer === undefined) {
        throw new Error("MCP reconnect is not supported by this session.");
      }
      return manager.reconnectServer(name);
    },
    enableServer: async (name) => {
      const manager = requireLiveMcpManager(`enable MCP server "${name}"`);
      if (manager.enableServer === undefined) {
        throw new Error("MCP enable is not supported by this session.");
      }
      return manager.enableServer(name);
    },
    disableServer: async (name) => {
      const manager = requireLiveMcpManager(`disable MCP server "${name}"`);
      if (manager.disableServer === undefined) {
        throw new Error("MCP disable is not supported by this session.");
      }
      return manager.disableServer(name);
    },
    addServer: async (config) => {
      const manager = requireLiveMcpManager(`add MCP server "${config.name}"`);
      if (manager.addServer === undefined) {
        throw new Error("MCP add is not supported by this session.");
      }
      return manager.addServer(config);
    },
    getTools: () => [],
    getToolsByServer: () => [],
    getConfiguredServers: () => [],
    getConnectionState: () => undefined,
    getConnectedConnection: () => undefined,
    getResources: async () => [],
    getResourcesByServer: async () => [],
    readResource: async () => null,
    isConnected: () => false,
    getConnectedServers: () => [],
    mcpSurfaceSnapshot: currentMcpSurfaceSnapshot,
    subscribeMcpSurfaceInvalidations: (listener) => {
      const subscriber = (snapshot: McpSurfaceSnapshot): void =>
        listener(snapshot.revision);
      mcpSurfaceSubscribers.add(subscriber);
      const live = liveSession;
      if (live !== null) {
        attachLiveMcpSurfaceSubscriber(live, subscriber, false);
      }
      return () => {
        mcpSurfaceSubscribers.delete(subscriber);
        lastMcpSurfaceSignatures.delete(subscriber);
        try {
          liveMcpSurfaceUnsubscribers.get(subscriber)?.();
        } catch {
          // Subscription cleanup is observational and must stay fail-soft.
        }
        liveMcpSurfaceUnsubscribers.delete(subscriber);
      };
    },
  };
  const deferredMcpManager = new Proxy(coldMcpManager, {
    get: (target, property, receiver) => {
      // These two seams belong to the outer wrapper because their listeners
      // must survive live-session replacement. Every other manager member is
      // resolved dynamically from the current daemon-backed facade, which
      // prevents this wrapper from mirroring the MCP API as it evolves.
      if (
        property === "mcpSurfaceSnapshot" ||
        property === "subscribeMcpSurfaceInvalidations"
      ) {
        return Reflect.get(target, property, receiver);
      }
      const manager = currentLiveMcpManager();
      if (manager !== undefined) {
        const value = Reflect.get(manager, property, manager);
        if (value !== undefined) {
          return typeof value === "function" ? value.bind(manager) : value;
        }
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const base = params.baseSession as Record<string, unknown>;
  const daemonSessionBase = { ...base };
  delete daemonSessionBase.listMcpClients;
  delete daemonSessionBase.listMcpTools;
  const baseServices = isRecord(base.services) ? base.services : {};
  const deferredServices = {
    ...baseServices,
    // The options this session is created with, its settled Light or
    // standard mode included, so the TUI shows what the daemon runs.
    runtimeOptions: params.runtimeOptions,
    get providerEnvironment() {
      return liveSession?.services?.providerEnvironment ?? snapshotProviderEnvironment({
        ...params.env, ...sessionProviderKeys,
      });
    },
    mcpManager: deferredMcpManager,
  };
  const liveBridgeBaseSession = {
    ...base,
    services: deferredServices,
  };

  const queuedBlocksBytes = (
    blocks: readonly MessageContentBlock[],
  ): number => {
    try {
      return Buffer.byteLength(JSON.stringify(blocks), "utf8");
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };

  const admitQueuedInputs = (
    inputs: readonly unknown[],
    owned: boolean,
    ownership?: IdleInputOwnership,
  ): IdleInputAdmission => {
    if (inFlightQueuedInputs !== null) {
      throw new Error(
        "Deferred session startup is in progress; queued input was not accepted.",
      );
    }
    const entries = inputs
      .map((input) => messageContentBlocksFromUnknown(input))
      .filter((blocks) => blocks.length > 0)
      .map((blocks): DeferredQueuedInput => ({
        blocks,
        bytes: queuedBlocksBytes(blocks),
        ...(ownership !== undefined
          ? {
              ownership: { workspaceView: ownership.workspaceView },
            }
          : {}),
      }));
    const inputCount = entries.length;
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (
      queuedInputCount + inputCount > MAX_DEFERRED_QUEUED_INPUTS ||
      queuedInputBytes + bytes > MAX_DEFERRED_QUEUED_INPUT_BYTES ||
      (owned &&
        inputCount > 0 &&
        idleInputAdmissions.size >= MAX_DEFERRED_QUEUED_INPUTS)
    ) {
      throw new Error(
        "Session mailbox is full; queued input was not accepted.",
      );
    }
    const firstSequence = inputCount === 0 ? 0 : nextQueuedInputSequence + 1;
    nextQueuedInputSequence += inputCount;
    const lastSequence = inputCount === 0 ? 0 : nextQueuedInputSequence;
    queuedInputs.push(...entries);
    queuedInputCount += inputCount;
    queuedInputBytes += bytes;
    const token =
      inputCount === 0
        ? "deferred-idle:empty"
        : `deferred-idle:${randomUUID()}`;
    if (owned && inputCount > 0) {
      idleInputAdmissions.set(token, {
        entries,
        inputCount,
        bytes,
      });
    }
    return {
      token,
      firstSequence,
      lastSequence,
      count: inputCount,
    };
  };

  const rollbackQueuedInputAdmission = (token: string): boolean => {
    if (token === "deferred-idle:empty") return true;
    const admission = idleInputAdmissions.get(token);
    if (admission === undefined) return false;
    if (
      inFlightQueuedInputs !== null &&
      admission.entries.some((entry) => inFlightQueuedInputs?.has(entry))
    ) {
      return false;
    }
    const indexes = admission.entries.map((entry) =>
      queuedInputs.indexOf(entry),
    );
    if (
      indexes.some((index) => index < 0) ||
      new Set(indexes).size !== indexes.length
    ) {
      idleInputAdmissions.delete(token);
      return false;
    }
    for (const index of [...indexes].sort((left, right) => right - left)) {
      queuedInputs.splice(index, 1);
    }
    queuedInputCount -= admission.inputCount;
    queuedInputBytes -= admission.bytes;
    idleInputAdmissions.delete(token);
    return true;
  };

  const commitQueuedInputAdmission = (token: string): boolean => {
    if (token === "deferred-idle:empty") return true;
    const admission = idleInputAdmissions.get(token);
    if (admission === undefined) return false;
    if (
      inFlightQueuedInputs !== null &&
      admission.entries.some((entry) => inFlightQueuedInputs?.has(entry))
    ) {
      return false;
    }
    idleInputAdmissions.delete(token);
    return true;
  };

  const queuedInputsForSubmission = (): DeferredQueuedInput[] => [
    ...queuedInputs,
  ];

  const ensureDaemonControlClient =
    (): Promise<DaemonControlClient> => {
      if (deferredSessionClosed) {
        return Promise.reject(
          new Error("Deferred TUI session is already closed."),
        );
      }
      if (daemonControlClient !== null) {
        return Promise.resolve(daemonControlClient);
      }
      if (daemonControlClientPromise !== null) {
        return daemonControlClientPromise;
      }
      const pending = (async () => {
        const client = (await params.deps.createConnectedTuiClient({
          env: params.env,
        })) as unknown as DaemonControlClient;
        if (deferredSessionClosed) {
          await client.close().catch(() => {
            /* best effort */
          });
          throw new Error("Deferred TUI session is already closed.");
        }
        daemonControlClient = client;
        return client;
      })();
      daemonControlClientPromise = pending;
      void pending.catch(() => {
        if (daemonControlClientPromise === pending) {
          daemonControlClientPromise = null;
        }
      });
      return pending;
    };

  const detachLiveSession = async (): Promise<void> => {
    for (const unsubscribe of liveUnsubscribers.values()) unsubscribe();
    liveUnsubscribers.clear();
    const hadLiveSession = liveSession !== null;
    clearLiveMcpSurfaceSubscriptions();
    liveSession = null;
    liveAgentId = null;
    liveSessionAwaitingFirstTurn = false;
    liveSessionStartupDeferred = false;
    if (hadLiveSession && !deferredSessionClosed) {
      for (const subscriber of mcpSurfaceSubscribers) {
        try {
          subscriber(emptyMcpSurface);
        } catch {
          // A passive status observer cannot interfere with detach/recovery.
        }
      }
    }
    const client = daemonClient;
    daemonClient = null;
    await client?.close().catch(() => {
      /* best effort */
    });
  };

  const ensureLiveSession = async (
    firstMessage: string,
    firstSubmitOptions?: SessionSubmitOptions,
    deferInitialTurn = false,
    speculative = false,
  ): Promise<TuiSessionShape | null> => {
    if (!speculative) await awaitSpeculativeStartup();
    if (deferredSessionClosed) {
      throw new Error("Deferred TUI session is already closed.");
    }
    if (liveSession !== null) return liveSession;
    if (liveSessionPromise !== null) return liveSessionPromise;
    const startupPromise = (async () => {
      const submittedQueuedInputs = deferInitialTurn
        ? []
        : queuedInputsForSubmission();
      const submittedInputCount = submittedQueuedInputs.length;
      const submittedInputBytes = submittedQueuedInputs.reduce(
        (sum, entry) => sum + entry.bytes,
        0,
      );
      inFlightQueuedInputs =
        submittedQueuedInputs.length > 0
          ? new Set(submittedQueuedInputs)
          : null;
      let preparedFirstMessage: string | null;
      try {
        preparedFirstMessage = deferInitialTurn
          ? ""
          : firstMessage.length > 0
            ? await (params.preparePrompt ?? prepareDaemonTuiPrompt)({
                  message: firstMessage,
                  configStore,
                  agencHome: params.agencHome,
                  cwd: params.cwd,
                  env: params.env,
                  stderr: process.stderr,
                })
            : firstMessage;
      } catch (error) {
        inFlightQueuedInputs = null;
        throw error;
      }
      if (deferredSessionClosed) {
        inFlightQueuedInputs = null;
        throw new Error("Deferred TUI session is already closed.");
      }
      if (preparedFirstMessage === null) {
        inFlightQueuedInputs = null;
        throw new Error(
          "Prompt preparation did not produce a model submission; pending input was not consumed.",
        );
      }
      const content: MessageContentBlock[] = [
        ...submittedQueuedInputs.flatMap((entry) => entry.blocks),
        ...(preparedFirstMessage.length > 0
          ? [{ type: "text" as const, text: preparedFirstMessage }]
          : []),
      ];
      if (!deferInitialTurn && content.length === 0) {
        inFlightQueuedInputs = null;
        return null;
      }
      const prompt = deferInitialTurn
        ? (speculative ? SPECULATIVE_TUI_SESSION_LABEL : "AgenC Editor workspace")
        : preparedFirstMessage.trim().length > 0
          ? preparedFirstMessage
          : "Multimodal AgenC startup";
      let startedAgentId: string | null = null;
      let startupClient: ConnectedDaemonTuiClient | null = null;
      try {
        const started = await params.deps.startPromptAgent({
          prompt,
          env: { ...params.env, ...sessionProviderKeys },
          runtimeOptions: params.runtimeOptions,
          cwd: params.cwd,
          ...(pendingModel !== undefined ? { model: pendingModel } : {}),
          ...(pendingProvider !== undefined
            ? { provider: pendingProvider }
            : {}),
          ...(pendingProfile !== undefined ? { profile: pendingProfile } : {}),
          ...(params.taskTokenBudget !== undefined
            ? { taskTokenBudget: params.taskTokenBudget }
            : {}),
          ...(params.taskMaxCalls !== undefined
            ? { taskMaxCalls: params.taskMaxCalls }
            : {}),
          ...(params.configPath !== undefined
            ? { configPath: params.configPath }
            : {}),
          ...(params.addDirs !== undefined
            ? { addDirs: params.addDirs }
            : {}),
          ...(deferInitialTurn
            ? { deferInitialTurn: true }
            : {
                initialContent:
                  content.length === 1 && content[0]?.type === "text"
                    ? content[0].text
                    : content,
              }),
          ...(!deferInitialTurn && firstSubmitOptions?.userPromptText !== undefined
            ? { initialUserPromptText: firstSubmitOptions.userPromptText }
            : {}),
          ...(firstSubmitOptions?.displayUserMessage !== undefined
            ? {
                initialDisplayUserMessage:
                  firstSubmitOptions.displayUserMessage,
              }
            : {}),
          // Startup flags seed this value. A later explicit TUI choice is the
          // mode the first task must enforce, including when leaving bypass.
          ...(pendingPermissionMode !== undefined
            ? { permissionMode: pendingPermissionMode }
            : {}),
          metadata: { mode: "tui" },
        }).catch((error: unknown) => {
          // Restarting the daemon would not help: a provider has to be chosen.
          if (error instanceof Error && isRemovedProviderNotice(error.message)) throw error;
          const reason = withoutTrailingPeriod(error instanceof Error ? error.message : String(error));
          throw new Error(
            `Cannot start daemon session: ${reason}. Fix the cause, run agenc daemon start in another shell, then press Enter to retry.`,
            { cause: error },
          );
        });
        startedAgentId = started.agentId;
        if (deferredSessionClosed) {
          throw new Error("Deferred TUI session is already closed.");
        }
        startupClient = await params.deps.createConnectedTuiClient({
          env: params.env,
        });
        daemonClient = startupClient;
        if (speculative) {
          // Subscribed before the session's own listeners, so a dropped
          // connection retires the unused session before it can report.
          const client = startupClient;
          client.subscribeToConnectionState?.((state) => {
            if (state.status !== "connected") {
              retireSpeculativeSessionAfterGap(client);
            }
          });
        }
        if (deferredSessionClosed) {
          throw new Error("Deferred TUI session is already closed.");
        }
        const attachment = await startupClient.request("agent.attach", {
          agentId: started.agentId,
          clientId: params.clientId,
        });
        if (deferredSessionClosed) {
          throw new Error("Deferred TUI session is already closed.");
        }
        const sessionId = attachment.sessionIds[0];
        if (sessionId === undefined) {
          throw new Error(
            `daemon agent has no attached session: ${started.agentId}`,
          );
        }
        const createDaemonTuiSession = await loadCreateDaemonTuiSession();
        if (deferredSessionClosed) {
          throw new Error("Deferred TUI session is already closed.");
        }
        await applyDaemonTuiRuntimeSettingsAuthority(
          liveBridgeBaseSession as unknown as AgenCDaemonOnlyTuiSession,
          params.cwd,
          attachment.runtimeSettings,
        );
        liveSession = wrapDaemonTuiSessionWithPromptPreparation(
          (await createDaemonTuiSession({
            baseSession: liveBridgeBaseSession,
            client: startupClient,
            sessionId,
            agentId: started.agentId,
            conversationId:
              attachment.runtimeSessionId ?? attachment.agentId ?? sessionId,
            clientId: params.clientId,
            runtimeSettingsCursor: {
              eventId: attachment.runtimeSettingsEventId,
              cwd: params.cwd,
            },
          })) as TuiSessionShape,
          {
            agencHome: params.agencHome,
            cwd: params.cwd,
            env: params.env,
            stderr: process.stderr,
          },
        );
        liveAgentId = started.agentId;
        liveSessionAwaitingFirstTurn = deferInitialTurn;
        liveSessionStartupDeferred = deferInitialTurn;
        if (speculative) speculativeSession = liveSession;
        if (deferredSessionClosed) {
          throw new Error("Deferred TUI session is already closed.");
        }
        const submittedIndexes = submittedQueuedInputs.map((entry) =>
          queuedInputs.indexOf(entry),
        );
        if (
          submittedIndexes.some((index) => index < 0) ||
          new Set(submittedIndexes).size !== submittedIndexes.length
        ) {
          throw new Error(
            "Deferred queued-input ownership changed during session startup.",
          );
        }
        for (const index of [...submittedIndexes].sort(
          (left, right) => right - left,
        )) {
          queuedInputs.splice(index, 1);
        }
        queuedInputCount -= submittedInputCount;
        queuedInputBytes -= submittedInputBytes;
        inFlightQueuedInputs = null;
        for (const subscriber of subscribers) {
          const unsubscribe = subscribeLiveEvents(liveSession, subscriber);
          if (unsubscribe !== undefined) {
            liveUnsubscribers.set(subscriber, unsubscribe);
          }
        }
        attachLiveMcpSurfaceSubscribers(liveSession);
        // Unused speculative agents a restarting daemon could not take yet.
        if (pendingRetirements.size > 0) {
          void flushPendingRetirements(startupClient);
        }
        return liveSession;
      } catch (error) {
        inFlightQueuedInputs = null;
        for (const unsubscribe of liveUnsubscribers.values()) unsubscribe();
        liveUnsubscribers.clear();
        clearLiveMcpSurfaceSubscriptions();
        if (speculative && speculativeSession === liveSession) {
          speculativeSession = null;
        }
        liveSession = null;
        liveAgentId = null;
        liveSessionAwaitingFirstTurn = false;
        liveSessionStartupDeferred = false;
        if (daemonClient === startupClient) daemonClient = null;
        if (startedAgentId !== null && speculative) {
          // Nobody waits on a speculative startup's cleanup: the first prompt
          // must not, and close() collects it.
          trackSpeculativeCleanup(retireUnusedAgent(startedAgentId, startupClient));
        } else if (startedAgentId !== null) {
          await stopDaemonAgentBestEffort({
            deps: params.deps,
            daemonClient: startupClient,
            env: params.env,
            agentId: startedAgentId,
            reason: "tui_startup_failed",
          });
        }
        await startupClient?.close().catch(() => {
          /* best effort */
        });
        throw error;
      }
    })();
    liveSessionPromise = startupPromise;
    try {
      return await startupPromise;
    } finally {
      if (liveSessionPromise === startupPromise) liveSessionPromise = null;
    }
  };

  /** The barrier every entry point passes before it reads the live session. */
  const awaitSpeculativeStartup = async (): Promise<void> => {
    const pending = speculativeStartup;
    if (pending !== null) await pending;
  };

  /** Speculative cleanup runs in the background; close() still waits for it. */
  const trackSpeculativeCleanup = (cleanup: Promise<void>): void => {
    speculativeDiscards.add(cleanup);
    void cleanup.finally(() => speculativeDiscards.delete(cleanup));
  };

  /**
   * Stop an unused speculative agent with the reason that also archives its
   * untouched thread. A daemon that cannot take the stop now (it is
   * restarting) gets it again on the next daemon session or at close.
   */
  const retireUnusedAgent = async (
    agentId: string,
    client?: ConnectedDaemonTuiClient | null,
  ): Promise<void> => {
    pendingRetirements.add(agentId);
    const stop = { agentId, reason: UNUSED_TUI_PREWARM_STOP_REASON };
    try {
      if (client !== undefined && client !== null) {
        try {
          await client.request("agent.stop", stop);
          pendingRetirements.delete(agentId);
          return;
        } catch (error) {
          if (isDaemonSessionGoneError(error)) {
            pendingRetirements.delete(agentId);
            return;
          }
          /* fall through to a fresh connection */
        }
      }
      await params.deps.stopPromptAgent({ ...stop, env: params.env });
      pendingRetirements.delete(agentId);
    } catch (error) {
      // Nothing is left to retire once the daemon no longer knows the agent
      // or its thread; any other failure keeps it pending.
      if (isDaemonSessionGoneError(error)) pendingRetirements.delete(agentId);
    }
  };

  const flushPendingRetirements = async (
    client?: ConnectedDaemonTuiClient | null,
  ): Promise<void> => {
    await Promise.all(
      [...pendingRetirements].map((agentId) => retireUnusedAgent(agentId, client)),
    );
  };

  /**
   * Forward a live session's events to a TUI subscriber. An unused
   * speculative session's daemon-connection notices stay hidden: before the
   * first prompt a daemon restart is as invisible as it is without one.
   */
  const subscribeLiveEvents = (
    live: TuiSessionShape,
    subscriber: (event: unknown) => void,
  ): (() => void) | undefined =>
    live.subscribeToEvents?.((event) => {
      if (
        live === speculativeSession &&
        speculativeSessionUnused() &&
        isDaemonConnectionNotice(event)
      ) {
        return;
      }
      subscriber(event);
    });

  /**
   * The daemon connection under the unused speculative session dropped (a
   * daemon restart, for one). Detach at once, so the TUI hears nothing from
   * this session and its client stops reconnecting, then retire the agent and
   * its untouched thread. The first prompt creates its session on demand, as
   * it would have without the speculative one.
   */
  const retireSpeculativeSessionAfterGap = (
    client: ConnectedDaemonTuiClient,
  ): void => {
    if (
      deferredSessionClosed ||
      daemonClient !== client ||
      !speculativeSessionUnused()
    ) {
      return;
    }
    const agentId = liveAgentId;
    speculativeSession = null;
    void detachLiveSession();
    if (agentId !== null) trackSpeculativeCleanup(retireUnusedAgent(agentId));
  };

  /**
   * Any other use (a shell command, rule edit or goal) makes the speculative
   * session the ordinary turn-deferred session that use would have created.
   */
  const claimLiveSession = (
    live: TuiSessionShape | null,
  ): TuiSessionShape | null => {
    if (live !== null && live === speculativeSession) speculativeSession = null;
    return live;
  };

  /** The speculative session exists and no first prompt has used it. */
  const speculativeSessionUnused = (): boolean =>
    speculativeSession !== null &&
    liveSession === speculativeSession &&
    liveSessionAwaitingFirstTurn &&
    liveSessionStartupDeferred;

  /**
   * Return to the cold state a staged startup change expects: detach now,
   * then stop the unused agent with the reason a TUI closed before its first
   * prompt uses. The next prompt creates its session as it would have.
   */
  const discardSpeculativeSession = (): void => {
    const agentId = liveAgentId;
    const client = daemonClient;
    daemonClient = null;
    speculativeSession = null;
    const detached = detachLiveSession();
    trackSpeculativeCleanup((async () => {
      await detached;
      if (agentId !== null) await retireUnusedAgent(agentId, client);
      await client?.close().catch(() => {
        /* best effort */
      });
    })());
  };

  const prewarm = (): void => {
    if (
      deferredSessionClosed ||
      liveSession !== null ||
      liveSessionPromise !== null ||
      speculativeStartup !== null
    ) {
      return;
    }
    speculativeStale = false;
    const startup = (async () => {
      let created: TuiSessionShape | null;
      try {
        created = await ensureLiveSession("", undefined, true, true);
      } catch {
        // Invisible: the first prompt starts its session as before.
        return;
      }
      if (
        created !== null &&
        speculativeStale &&
        created === speculativeSession &&
        speculativeSessionUnused()
      ) {
        discardSpeculativeSession();
      }
    })();
    speculativeStartup = startup;
    void startup.finally(() => {
      if (speculativeStartup === startup) speculativeStartup = null;
    });
  };

  const submitToDeferredFirstTurn = async (
    message: string,
    opts?: SessionSubmitOptions,
    activatesAgentStartup = false,
  ): Promise<void> => {
    const submissionSession = liveSession;
    if (
      submissionSession === null ||
      typeof submissionSession.submit !== "function"
    ) {
      throw new Error("Deferred daemon session is not ready for submission.");
    }
    const completesDeferredFirstTurn = liveSessionAwaitingFirstTurn;
    const submittedQueuedInputs = queuedInputsForSubmission();
    const submittedInputCount = submittedQueuedInputs.length;
    const submittedInputBytes = submittedQueuedInputs.reduce(
      (sum, entry) => sum + entry.bytes,
      0,
    );
    const migratedAdmissionTokens: string[] = [];
    if (submittedQueuedInputs.length > 0) {
      const admit = submissionSession.enqueueIdleInputBatchOwned;
      if (typeof admit !== "function") {
        throw new Error(
          "The live daemon session cannot safely accept deferred input.",
        );
      }
      inFlightQueuedInputs = new Set(submittedQueuedInputs);
      try {
        for (const entry of submittedQueuedInputs) {
          const admission = admit.call(
            submissionSession,
            [
              {
                role: "user",
                content: entry.blocks,
              },
            ],
            entry.ownership,
          );
          migratedAdmissionTokens.push(admission.token);
        }
      } catch (error) {
        for (const token of migratedAdmissionTokens.reverse()) {
          submissionSession.rollbackIdleInputAdmission?.(token);
        }
        inFlightQueuedInputs = null;
        throw error;
      }
    }
    try {
      await submissionSession.submit(message, opts);
      const submittedIndexes = submittedQueuedInputs.map((entry) =>
        queuedInputs.indexOf(entry),
      );
      if (
        submittedIndexes.some((index) => index < 0) ||
        new Set(submittedIndexes).size !== submittedIndexes.length
      ) {
        throw new Error(
          "Deferred queued-input ownership changed during first submission.",
        );
      }
      for (const index of [...submittedIndexes].sort(
        (left, right) => right - left,
      )) {
        queuedInputs.splice(index, 1);
      }
      queuedInputCount -= submittedInputCount;
      queuedInputBytes -= submittedInputBytes;
      if (completesDeferredFirstTurn) {
        liveSessionAwaitingFirstTurn = false;
      }
      if (activatesAgentStartup && liveSession === submissionSession) {
        liveSessionStartupDeferred = false;
      }
    } catch (error) {
      for (const token of migratedAdmissionTokens.reverse()) {
        submissionSession.rollbackIdleInputAdmission?.(token);
      }
      throw error;
    } finally {
      inFlightQueuedInputs = null;
    }
  };

  const originalEmit =
    typeof base.emit === "function"
      ? (base.emit as (event: unknown) => void).bind(base)
      : undefined;
  const stageDeferredProviderModel = (selection: {
    readonly provider: string;
    readonly model: string;
    readonly profile?: string;
  }): void => {
    pendingProvider = selection.provider;
    pendingModel = selection.model;
    if (selection.profile !== undefined) pendingProfile = selection.profile;
    const sessionConfiguration = (
      base as {
        sessionConfiguration?: {
          provider?: { slug?: string };
          collaborationMode?: { model?: string };
        };
      }
    ).sessionConfiguration;
    if (sessionConfiguration === undefined) return;
    sessionConfiguration.provider = {
      ...(sessionConfiguration.provider ?? {}),
      slug: selection.provider,
    };
    sessionConfiguration.collaborationMode = {
      ...(sessionConfiguration.collaborationMode ?? {}),
      model: selection.model,
    };
  };
  const session: TuiSessionShape & Record<string, unknown> = {
    ...daemonSessionBase,
    // The base carries the synthetic `agenc-tui-idle-<pid>` id until the
    // first turn; the daemon then vends the real `conv-*` id to the live
    // session. `/status` and anything else reading the outer wrapper must see
    // that id, not the placeholder the spread copied at construction.
    get conversationId(): string {
      const live = liveSession as { conversationId?: unknown } | null;
      return live !== null && typeof live.conversationId === "string"
        ? live.conversationId
        : (base.conversationId as string);
    },
    workflowApprovalControls: createWorkflowApprovalControls({
      async request(method, requestParams, options) {
        options.signal.throwIfAborted();
        const client = await ensureDaemonControlClient();
        options.signal.throwIfAborted();
        if (deferredSessionClosed) throw new Error("Deferred TUI session is already closed.");
        return client.request(method, requestParams, options);
      },
    }),
    // The deferred TUI never owns an MCP runtime. This stable facade forwards
    // to the daemon-backed session after attach and exposes only empty passive
    // state before then; it intentionally replaces any bootstrap manager.
    services: deferredServices,
    useSessionProviderKey: async (provider, apiKey) => {
      await awaitSpeculativeStartup();
      if (deferredSessionClosed || liveSessionPromise !== null) {
        throw new Error("Wait for session startup to finish, then try again.");
      }
      const envVar = canonicalProviderApiKeyEnvVar(provider);
      if (envVar === undefined || !apiKey.trim() || /\s/u.test(apiKey)) {
        throw new Error("A provider API key must be a single non-empty token.");
      }
      if (liveSession !== null) {
        if (liveSession.useSessionProviderKey === undefined) {
          throw new Error("This daemon cannot replace session credentials.");
        }
        await liveSession.useSessionProviderKey(provider, apiKey);
      }
      // Before the first prompt, no daemon agent exists. Stage only the
      // provider ingress snapshot for agent.create; hooks and process.env
      // keep their original environment. Nothing persists this secret.
      sessionProviderKeys[envVar] = apiKey;
    },
    mcpSurfaceSnapshot: currentMcpSurfaceSnapshot,
    refreshMcpSurface: refreshCurrentMcpSurface,
    // Process polling is observational: opening /tasks must not provision an
    // agent or consume the first model-turn slot in an idle deferred TUI.
    listDaemonSessionProcesses: async () =>
      deferredSessionClosed ? undefined : liveSession?.listDaemonSessionProcesses?.(),
    // `/goal`: reading or dropping a goal never provisions a session (a cold
    // TUI simply has none). Setting one does, turn-deferred like a composer
    // shell command, because the goal must exist before its first turn runs.
    updateDaemonSessionGoal: async (goalParams) => {
      if (deferredSessionClosed) throw new Error("Deferred TUI session is already closed.");
      const live =
        liveSession ??
        (goalParams.action === "set"
          ? await ensureLiveSession("", undefined, true)
          : null);
      if (goalParams.action === "set") claimLiveSession(live);
      if (live === null) return { ok: false, message: "No goal is set." };
      if (typeof live.updateDaemonSessionGoal !== "function") {
        throw new Error("This daemon session does not support /goal.");
      }
      return live.updateDaemonSessionGoal(goalParams);
    },
    stopDaemonSessionProcess: async (taskId) => {
      const live = liveSession;
      if (deferredSessionClosed || typeof live?.stopDaemonSessionProcess !== "function") {
        throw new Error("No live daemon session is available to stop this process.");
      }
      return live.stopDaemonSessionProcess(taskId);
    },
    subscribeToMcpSurface: (cb) => {
      mcpSurfaceSubscribers.add(cb);
      const live = liveSession;
      if (live !== null) {
        attachLiveMcpSurfaceSubscriber(live, cb, false);
      }
      return () => {
        mcpSurfaceSubscribers.delete(cb);
        lastMcpSurfaceSignatures.delete(cb);
        try {
          liveMcpSurfaceUnsubscribers.get(cb)?.();
        } catch {
          // Subscription cleanup is observational and must stay fail-soft.
        }
        liveMcpSurfaceUnsubscribers.delete(cb);
      };
    },
    // Workspace-scoped controls (workflow approvals, daemon reload) use one
    // auxiliary daemon connection that survives live agent replacement.
    // Direct composer shell commands are session-scoped side effects. A cold
    // TUI provisions one turn-deferred live session, then forwards exactly
    // once. The command does not consume the first model-turn slot, and an
    // ambiguous transport failure is never replayed against a new session.
    executeShellCommand: async (shellParams) => {
      shellParams.signal?.throwIfAborted();
      const live = claimLiveSession(
        liveSession ?? (await ensureLiveSession("", undefined, true)),
      );
      const execute = live?.executeShellCommand;
      if (live === null || typeof execute !== "function") {
        throw new Error(
          "Shell execution is not supported by this daemon session.",
        );
      }
      return execute.call(live, shellParams);
    },
    // The Ink TUI's slash dispatcher in `App.tsx` calls `dispatchSlashCommand`
    // directly against `props.session` (this outer deferred wrapper) instead
    // of routing through `session.submit`, which means daemon-only methods
    // like `clearDaemonSession` must be reachable on this object. Without
    // this forwarder, `/clear` runs the local "Session cleared." render path
    // but never sends `session.clear` to the daemon — the model on the next
    // turn still sees the cleared history server-side. See round-2 finding
    // B-NEW1 (power-chainer-screen.log:117).
    clearDaemonSession: async () => {
      if (liveSession !== null) {
        await (liveSession as TuiSessionShape).clearDaemonSession?.();
      }
    },
    // Same forwarder for /resolve: the command must reach the live daemon's
    // session.resolveToolCall RPC. The deferred session attaches LAZILY on
    // the first real turn, so before that there is nothing to resolve —
    // report a clean empty result instead of throwing.
    resolveDaemonToolCall: async (params: ResolveDaemonToolCallParams) => {
      if (liveSession === null) {
        return {
          sessionId: "pending",
          resolved: [],
          remaining: 0,
        };
      }
      const target = liveSession as TuiSessionShape;
      if (typeof target.resolveDaemonToolCall !== "function") {
        throw new Error("daemon session does not support tool-call resolution");
      }
      return target.resolveDaemonToolCall(params);
    },
    cancelActiveTurn: async (reason) => {
      if (liveSession !== null) {
        await liveSession.cancelActiveTurn?.(reason);
        return;
      }
      const abortAllTasks = (
        base as {
          abortAllTasks?: (reason: "interrupted") => Promise<void> | void;
        }
      ).abortAllTasks;
      if (abortAllTasks !== undefined) {
        await abortAllTasks.call(base, "interrupted");
      }
    },
    // Same forwarder pattern as clearDaemonSession: /status and /usage
    // call `session.getDaemonSessionSnapshot()`
    // via App.tsx's slash dispatcher, which routes through this
    // outer deferred wrapper. Without forwarding to liveSession, the
    // snapshot is undefined and bridge-session counters stay at zero
    // even after real turns complete.
    getDaemonSessionSnapshot: async () => {
      if (liveSession === null) return undefined;
      const live = liveSession as TuiSessionShape & {
        getDaemonSessionSnapshot?: () => Promise<unknown>;
      };
      if (typeof live.getDaemonSessionSnapshot !== "function") {
        return undefined;
      }
      return live.getDaemonSessionSnapshot();
    },
    // Same forwarder pattern as clearDaemonSession/getDaemonSessionSnapshot:
    // `/compact` reaches the daemon's already-wired
    // `session.partialCompactFromMessage` RPC only through liveSession. The
    // deferred wrapper is the outer `props.session` App.tsx dispatches
    // against, so without forwarding, /compact silently no-ops on the
    // daemon path.
    partialCompactFromMessage: async (compactParams) => {
      if (liveSession === null) {
        // Honest pre-first-turn signal: there is genuinely no conversation to
        // compact, so we surface a clear message instead of faking success.
        throw new Error(
          "Nothing to compact yet. No conversation has started. Send a message first.",
        );
      }
      const live = liveSession as TuiSessionShape;
      if (typeof live.partialCompactFromMessage !== "function") {
        throw new Error(
          "Conversation compaction is not supported by this session.",
        );
      }
      return live.partialCompactFromMessage(compactParams);
    },
    rewindConversationToMessage: async (rewindParams) => {
      const live = liveSession;
      if (live === null || typeof live.rewindConversationToMessage !== "function") {
        throw new Error("No live conversation is available to rewind.");
      }
      return live.rewindConversationToMessage(rewindParams);
    },
    previewFileRewind: async (rewindParams) => {
      const live = liveSession;
      if (live === null || typeof live.previewFileRewind !== "function") {
        throw new Error("No live conversation is available to preview a file rewind.");
      }
      return live.previewFileRewind(rewindParams);
    },
    rewindFilesToMessage: async (rewindParams) => {
      const live = liveSession;
      if (live === null || typeof live.rewindFilesToMessage !== "function") {
        throw new Error("No live conversation is available to restore files.");
      }
      return live.rewindFilesToMessage(rewindParams);
    },
    rollbackCompaction: async (rollbackParams) => {
      const live = liveSession;
      if (live === null) {
        throw new Error("No conversation has started. There is no compaction to roll back.");
      }
      if (typeof live.rollbackCompaction !== "function") {
        throw new Error("Compaction rollback is not supported by this daemon session.");
      }
      return live.rollbackCompaction(rollbackParams);
    },
    extendCompactionRollbackRetention: async (retentionParams) => {
      const live = liveSession;
      if (live === null) {
        throw new Error("No conversation has started. There is no compaction to retain.");
      }
      if (typeof live.extendCompactionRollbackRetention !== "function") {
        throw new Error("Compaction retention is not supported by this daemon session.");
      }
      return live.extendCompactionRollbackRetention(retentionParams);
    },
    applyProviderModelSelection: async (selection) => {
      await awaitSpeculativeStartup();
      const live = liveSession as TuiSessionShape | null;
      if (live !== null) {
        if (typeof live.applyProviderModelSelection !== "function") {
          throw new Error(
            "Provider/model switching is not supported by this daemon session.",
          );
        }
        return live.applyProviderModelSelection(selection);
      }
      stageDeferredProviderModel(selection);
      return {
        applied: true,
        provider: selection.provider,
        model: selection.model,
        summary:
          `Provider/model selection staged: ${selection.provider}/${selection.model}; ` +
          "the first conversation will use it.",
      };
    },
    // The synchronous mutator exists only for pre-session bootstrap staging.
    // Once a live daemon session exists every caller must use the awaited
    // authority above so rejection and disconnects cannot be hidden.
    setPendingProviderSwitch: (pending) => {
      // A synchronous staging site cannot wait for speculative startup. The
      // staged choice is for a session that does not exist yet, so retire
      // the unused speculative one (now, or when its startup lands).
      if (pending !== null) {
        if (speculativeStartup !== null) speculativeStale = true;
        else if (speculativeSessionUnused()) discardSpeculativeSession();
      }
      const live = liveSession as TuiSessionShape | null;
      if (live !== null) {
        throw new Error(
          "Live daemon provider/model changes require applyProviderModelSelection().",
        );
      }
      if (pending === null) return;
      stageDeferredProviderModel(pending);
    },
    // `/permissions mode` and `/plan` route their mode change to the
    // daemon's real registry through liveSession.setDaemonPermissionMode.
    // Pre-first-turn (no live session yet) persist the mode into the
    // deferred-session bootstrap config so the FIRST created turn starts in
    // that mode, keep the client-local registry consistent, and return a
    // synthetic SessionSetPermissionModeResult so `/permissions mode` and
    // `/plan` report honest success instead of throwing / silently faking.
    setDaemonPermissionMode: async (mode) => {
      await awaitSpeculativeStartup();
      // A cold rule edit or shell command may already have dispatched startup
      // with the old mode. Wait for that session and commit through its live
      // authority; staging now would be overwritten by the attach snapshot.
      const pendingStartup = liveSessionPromise;
      if (liveSession === null && pendingStartup !== null) {
        await pendingStartup;
      }
      if (liveSession === null) {
        if (
          !(USER_ADDRESSABLE_PERMISSION_MODES as readonly string[]).includes(
            mode,
          )
        ) {
          throw new Error(
            `Unknown permission mode: "${mode}". Expected one of: ${USER_ADDRESSABLE_PERMISSION_MODES.join(", ")}`,
          );
        }
        const registry = (
          base as {
            services?: {
              permissionModeRegistry?: {
                current?: () => { readonly mode: string };
                update?: (next: {
                  readonly mode: string;
                  readonly [key: string]: unknown;
                }) => unknown;
              };
            };
          }
        ).services?.permissionModeRegistry;
        const previousMode = registry?.current?.().mode ?? "default";
        if (registry?.update !== undefined && registry.current !== undefined) {
          await registry.update({ ...registry.current(), mode });
        }
        // Stage only a successfully published choice. A rejected local update
        // must leave the first task's startup mode unchanged.
        pendingPermissionMode = mode as
          | "default"
          | "plan"
          | "acceptEdits"
          | "bypassPermissions"
          | "dontAsk"
          | "auto";
        return {
          sessionId: "",
          applied: previousMode !== mode,
          previousMode,
          mode,
        };
      }
      const live = liveSession as TuiSessionShape;
      if (typeof live.setDaemonPermissionMode !== "function") {
        throw new Error(
          "Permission-mode switching is not supported by this session.",
        );
      }
      return live.setDaemonPermissionMode(mode);
    },
    // Rule edits must reach the daemon even through this outer lazy wrapper.
    // Create a turn-free session for a cold edit, so no first model turn can
    // start before the daemon has acknowledged its permission rules.
    mutateDaemonPermissionRule: async (ruleParams) => {
      const live = claimLiveSession(
        liveSession ?? (await ensureLiveSession("", undefined, true)),
      );
      if (typeof live?.mutateDaemonPermissionRule !== "function") {
        throw new Error("Permission-rule editing is not supported by this daemon session.");
      }
      return live.mutateDaemonPermissionRule(ruleParams);
    },
    // `/hooks` reads the daemon session's REAL configured-hooks runtime
    // through liveSession.getDaemonHooksStatus. Hooks live on the daemon
    // agent session, so there is nothing to inspect pre-first-turn.
    executeDaemonStatusLine: async (presentation, signal) => {
      signal?.throwIfAborted();
      if (liveSession?.executeDaemonStatusLine === undefined) {
        return { status: "unavailable", reason: "session_not_ready" };
      }
      return liveSession.executeDaemonStatusLine(presentation, signal);
    },
    getDaemonHooksStatus: async () => {
      if (liveSession === null) {
        throw new Error(
          "Cannot inspect hooks yet: no live daemon session. Send a message first.",
        );
      }
      const live = liveSession as TuiSessionShape;
      if (typeof live.getDaemonHooksStatus !== "function") {
        throw new Error("Hooks inspection is not supported by this session.");
      }
      return live.getDaemonHooksStatus();
    },
    // `/hooks enable|disable` toggles the daemon session's live hooks runtime
    // through liveSession.setDaemonHooksDisabled.
    setDaemonHooksDisabled: async (disabled) => {
      if (liveSession === null) {
        throw new Error(
          "Cannot toggle hooks yet: no live daemon session. Send a message first.",
        );
      }
      const live = liveSession as TuiSessionShape;
      if (typeof live.setDaemonHooksDisabled !== "function") {
        throw new Error("Hooks toggling is not supported by this session.");
      }
      return live.setDaemonHooksDisabled(disabled);
    },
    // `/config profile` and `/config reload` re-apply config to a live
    // session. Before the first turn, stage the profile and reload only the
    // daemon-global snapshot used by Editor prediction.
    applyDaemonConfig: async (configParams) => {
      await awaitSpeculativeStartup();
      if (liveSession === null) {
        if (configParams.profile !== undefined) {
          pendingProfile = configParams.profile;
        }
        if (configParams.reload === true) {
          // Reload the daemon-global config snapshot without manufacturing a
          // session.applyConfig call or starting an agent.
          await (
            await ensureDaemonControlClient()
          ).request("daemon.reload", {});
        }
        const staged = [
          ...(configParams.reload === true ? ["daemon config reloaded"] : []),
          ...(configParams.profile !== undefined
            ? [`profile "${configParams.profile}" staged`]
            : []),
        ];
        return {
          sessionId: "pending",
          applied: false,
          ...((configParams.taskBudgetLevel !== undefined || configParams.taskTokenBudget !== undefined) ? { taskTokenBudget: configStore.current().task_token_budget ?? 0 } : {}),
          summary:
            staged.length > 0
              ? `${staged.join("; ")}; the first conversation will use it.`
              : "No live session exists; the first conversation will use the current config.",
        };
      }
      const live = liveSession as TuiSessionShape;
      if (typeof live.applyDaemonConfig !== "function") {
        throw new Error("Config apply is not supported by this session.");
      }
      return live.applyDaemonConfig(configParams);
    },
    activeTurn: {
      unsafePeek: () =>
        liveSession?.activeTurn?.unsafePeek?.() ??
        (typeof (
          base.activeTurn as
            | { readonly unsafePeek?: () => { readonly turnId: string } | null }
            | undefined
        )?.unsafePeek === "function"
          ? (
              base.activeTurn as {
                readonly unsafePeek: () => { readonly turnId: string } | null;
              }
            ).unsafePeek()
          : null),
    },
    submit: async (message, opts) => {
      if (deferredSessionClosed) {
        throw new Error("Deferred TUI session is already closed.");
      }
      await awaitSpeculativeStartup();
      if (deferredSessionClosed) {
        throw new Error("Deferred TUI session is already closed.");
      }
      const activatesAgentStartup =
        opts?.source !== AUTONOMOUS_SUBMIT_SOURCE &&
        !isLocalSlashCommandInput(message);
      // User-message rendering is driven entirely by daemon events:
      //   - Turn 1 (initialContent via `startPromptAgent`) is emitted
      //     from `BackgroundAgentRunner.startAgent` after the active
      //     agent and event-log bridge are installed; the event is
      //     buffered when `sessionBinding === undefined` and replayed
      //     when the TUI's `agent.attach` completes.
      //   - Turn 2+ (message.stream) is emitted by
      //     `BackgroundAgentRunner.submitAgentMessage`.
      // The previous local optimistic broadcast caused a duplicate
      // user-message row whenever both emits fired with different ids,
      // because the transcript reducer's dedup keys on `event.id`.
      if (liveSession !== null && liveSessionAwaitingFirstTurn) {
        const firstMessage =
          isLocalSlashCommandInput(message)
            ? await handleLocalTuiSlashCommand({
                message,
                session,
                subscribers,
                configStore,
                agencHome: params.agencHome,
                cwd: params.cwd,
                env: params.env,
              })
            : { kind: "prompt" as const, content: message };
        if (firstMessage.kind === "handled") return;
        // From here the session carries the user's prompt: it is no longer
        // speculative, and its daemon notices reach the TUI as usual.
        const submissionSession = claimLiveSession(liveSession);
        try {
          await submitToDeferredFirstTurn(
            firstMessage.content,
            opts,
            activatesAgentStartup,
          );
          return;
        } catch (error) {
          if (!isDaemonSessionGoneError(error)) throw error;
          const ownedInputTokens = [...liveInputAdmissions.entries()].filter(
            (
              entry,
            ): entry is [
              string,
              {
                readonly state: "pending";
                readonly origin: TuiSessionShape;
                readonly originToken: string;
              },
            ] =>
              entry[1].state === "pending" &&
              entry[1].origin === submissionSession,
          );
          for (const [token, admission] of ownedInputTokens) {
            const rollbackResult =
              admission.origin.rollbackIdleInputAdmission?.(
                admission.originToken,
              ) ?? false;
            liveInputAdmissions.set(token, {
              state: "settled",
              rollbackResult,
            });
          }
          await detachLiveSession();
          if (ownedInputTokens.length > 0) throw error;
        }
      }
      if (liveSession !== null) {
        const submissionSession = liveSession;
        try {
          await submitToDeferredFirstTurn(message, opts, activatesAgentStartup);
          if (activatesAgentStartup && liveSession === submissionSession) {
            liveSessionStartupDeferred = false;
          }
          return;
        } catch (error) {
          if (
            isLocalSlashCommandInput(message) ||
            !isDaemonSessionGoneError(error)
          ) {
            throw error;
          }
          const ownedInputTokens = [...liveInputAdmissions.entries()].filter(
            (
              entry,
            ): entry is [
              string,
              {
                readonly state: "pending";
                readonly origin: TuiSessionShape;
                readonly originToken: string;
              },
            ] =>
              entry[1].state === "pending" &&
              entry[1].origin === submissionSession,
          );
          for (const [token, admission] of ownedInputTokens) {
            const rollbackResult =
              admission.origin.rollbackIdleInputAdmission?.(
                admission.originToken,
              ) ?? false;
            // Retain only the tiny terminal result for App's imminent
            // rollback call. Do not pin a detached wrapper (and its bounded
            // queued content) if a caller abandons the proxy token.
            liveInputAdmissions.set(token, {
              state: "settled",
              rollbackResult,
            });
          }
          await detachLiveSession();
          if (ownedInputTokens.length > 0) {
            // The failed live session re-queues its owned blocks before
            // surfacing AGENT_NOT_FOUND. We already rolled back that exact
            // bundle and released the origin; reject so App can consume the
            // saved terminal result and restore the composer. Retrying only
            // `message` against a fresh agent would silently drop context.
            throw error;
          }
        }
      }
      const firstMessage =
        isLocalSlashCommandInput(message)
          ? await handleLocalTuiSlashCommand({
              message,
              session,
              subscribers,
              configStore,
              agencHome: params.agencHome,
              cwd: params.cwd,
              env: params.env,
            })
          : { kind: "prompt" as const, content: message };
      if (firstMessage.kind === "handled") return;
      const pendingStartup = liveSessionPromise;
      if (pendingStartup !== null) {
        const pendingLive = await pendingStartup;
        if (pendingLive === null) return;
        if (liveSessionAwaitingFirstTurn) {
          await submitToDeferredFirstTurn(
            firstMessage.content,
            opts,
            activatesAgentStartup,
          );
        } else {
          await submitToDeferredFirstTurn(
            firstMessage.content,
            opts,
            activatesAgentStartup,
          );
          if (activatesAgentStartup && liveSession === pendingLive) {
            liveSessionStartupDeferred = false;
          }
        }
        return;
      }
      if (liveSession !== null) {
        if (liveSessionAwaitingFirstTurn) {
          await submitToDeferredFirstTurn(
            firstMessage.content,
            opts,
            activatesAgentStartup,
          );
        } else {
          const submissionSession = liveSession;
          await submitToDeferredFirstTurn(
            firstMessage.content,
            opts,
            activatesAgentStartup,
          );
          if (activatesAgentStartup && liveSession === submissionSession) {
            liveSessionStartupDeferred = false;
          }
        }
        return;
      }
      if (opts?.skillInvocation !== undefined) {
        // `agent.create` cannot carry a skill's settings. Start the session
        // without its first turn and send the prompt on it: a daemon that
        // takes the settings gets them, an older one shows the notice.
        if ((await ensureLiveSession("", undefined, true)) === null) return;
        await submitToDeferredFirstTurn(
          firstMessage.content,
          opts,
          activatesAgentStartup,
        );
        return;
      }
      await ensureLiveSession(firstMessage.content, opts);
    },
    enqueueIdleInput: (input, ownership) => {
      if (liveSession !== null) {
        return liveSession.enqueueIdleInput?.(input, ownership) ?? 0;
      }
      try {
        return admitQueuedInputs([input], false, ownership).lastSequence;
      } catch {
        return -1;
      }
    },
    enqueueIdleInputBatch: (inputs, ownership) => {
      if (liveSession !== null) {
        const batch = liveSession.enqueueIdleInputBatch;
        if (typeof batch === "function") {
          return batch.call(liveSession, inputs, ownership);
        }
        let sequence = 0;
        for (const input of inputs) {
          sequence =
            liveSession.enqueueIdleInput?.(input, ownership) ?? sequence;
        }
        return sequence;
      }
      try {
        return admitQueuedInputs(inputs, false, ownership).lastSequence;
      } catch {
        return -1;
      }
    },
    enqueueIdleInputBatchOwned: (inputs, ownership) => {
      if (liveSession !== null) {
        // App submits one owned bundle at a time. Retaining more than one
        // proxy could pin multiple detached 16-MiB origin queues after
        // repeated daemon loss, so fail closed until the current token is
        // committed or rolled back.
        if (liveInputAdmissions.size > 0) {
          throw new Error("A queued-input submission is already pending.");
        }
        const origin = liveSession;
        const owned = liveSession.enqueueIdleInputBatchOwned;
        if (typeof owned !== "function") {
          throw new Error(
            "This session cannot safely own queued input for submission.",
          );
        }
        const admission = owned.call(origin, inputs, ownership);
        if (admission.count === 0) {
          return {
            ...admission,
            token: "deferred-live:empty",
          };
        }
        const token = `deferred-live:${randomUUID()}`;
        liveInputAdmissions.set(token, {
          state: "pending",
          origin,
          originToken: admission.token,
        });
        return { ...admission, token };
      }
      return admitQueuedInputs(inputs, true, ownership);
    },
    rollbackIdleInputAdmission: (token) => {
      if (
        token === "deferred-idle:empty" ||
        token.startsWith("deferred-idle:")
      ) {
        return rollbackQueuedInputAdmission(token);
      }
      if (token === "deferred-live:empty") return true;
      const admission = liveInputAdmissions.get(token);
      if (admission !== undefined) {
        const rolledBack =
          admission.state === "settled"
            ? admission.rollbackResult
            : (admission.origin.rollbackIdleInputAdmission?.(
                admission.originToken,
              ) ?? false);
        liveInputAdmissions.delete(token);
        return rolledBack;
      }
      if (token.startsWith("deferred-live:")) return false;
      return liveSession?.rollbackIdleInputAdmission?.(token) ?? false;
    },
    commitIdleInputAdmission: (token) => {
      if (
        token === "deferred-idle:empty" ||
        token.startsWith("deferred-idle:")
      ) {
        return commitQueuedInputAdmission(token);
      }
      if (token === "deferred-live:empty") return true;
      const admission = liveInputAdmissions.get(token);
      if (admission !== undefined) {
        const committed =
          admission.state === "settled"
            ? false
            : (admission.origin.commitIdleInputAdmission?.(
                admission.originToken,
              ) ?? false);
        // A successful daemon submit consumes its internal admission before
        // App commits the outer transaction, so `false` can mean "already
        // consumed." The outer proxy has completed either way.
        liveInputAdmissions.delete(token);
        return committed;
      }
      if (token.startsWith("deferred-live:")) return false;
      return liveSession?.commitIdleInputAdmission?.(token) ?? false;
    },
    emitPhaseEvent: (event) => {
      emitLocalTuiPhaseEvent(liveSession, subscribers, event);
    },
    emit: (event) => {
      if (typeof liveSession?.emit === "function") {
        liveSession.emit(event);
        return;
      }
      originalEmit?.(event);
      emitLocalTuiEvent(subscribers, event);
    },
    subscribeToEvents: (cb) => {
      const alreadySubscribed = subscribers.has(cb);
      subscribers.add(cb);
      try {
        if (liveSession !== null) {
          const unsubscribe = subscribeLiveEvents(liveSession, cb);
          if (unsubscribe !== undefined) liveUnsubscribers.set(cb, unsubscribe);
        }
      } catch (error) {
        if (!alreadySubscribed) subscribers.delete(cb);
        throw error;
      }
      return () => {
        subscribers.delete(cb);
        liveUnsubscribers.get(cb)?.();
        liveUnsubscribers.delete(cb);
      };
    },
    subscribeToCompactProgress: (cb: (event: CompactionProgressEvent) => void): (() => void) =>
      session.subscribeToEvents!((event) => {
        const progress = readCompactionProgressEvent(event);
        if (progress !== undefined) cb(progress);
      }),
    getInitialTranscriptEvents: () => [
      ...(liveSession?.getInitialTranscriptEvents?.() ??
      (typeof base.getInitialTranscriptEvents === "function"
        ? (base.getInitialTranscriptEvents as () => readonly unknown[])()
        : [])),
      ...(params.initialNotice === undefined ? [] : [{
        type: "slash_result", result: { kind: "error", message: params.initialNotice },
      }]),
    ],
  };

  return {
    session,
    prewarm,
    retireUnusedOnTerminalLoss: async () => {
      await awaitSpeculativeStartup();
      if (speculativeSessionUnused()) discardSpeculativeSession();
      await Promise.all(speculativeDiscards);
    },
    close: async () => {
      deferredSessionClosed = true;
      await awaitSpeculativeStartup();
      await Promise.all(speculativeDiscards);
      const pendingLiveSession = liveSessionPromise;
      if (pendingLiveSession !== null) {
        await pendingLiveSession.catch(() => {
          /* late startup performs its own agent/client cleanup */
        });
      }
      if (speculativeSessionUnused() && liveAgentId !== null) {
        await retireUnusedAgent(liveAgentId, daemonClient);
      } else if (liveSessionStartupDeferred && liveAgentId !== null) {
        await stopDaemonAgentBestEffort({
          deps: params.deps,
          daemonClient,
          env: params.env,
          agentId: liveAgentId,
          reason: liveSessionAwaitingFirstTurn
            ? "tui_closed_before_submit"
            : "tui_closed_editor_only",
        });
      }
      await detachLiveSession();
      // Unused speculative agents a restarting daemon could not take yet.
      await flushPendingRetirements();
      const pendingControlClient = daemonControlClientPromise;
      if (pendingControlClient !== null) {
        await pendingControlClient.catch(() => {
          /* connection failure or close-during-connect */
        });
      }
      const controlClient = daemonControlClient;
      daemonControlClient = null;
      daemonControlClientPromise = null;
      await controlClient?.close().catch(() => {
        /* best effort */
      });
      mcpSurfaceSubscribers.clear();
      idleInputAdmissions.clear();
      liveInputAdmissions.clear();
    },
  };
}


/**
 * Test-only handle on the deferred daemon-prompt TUI session wrapper so the
 * pre-first-turn slash-command contract (model/provider/permission-mode/
 * compact staging into the initial bootstrap config) can be exercised without
 * a live daemon. Not part of the public CLI surface.
 */
export const __createDeferredDaemonPromptTuiSessionForTest =
  createDeferredDaemonPromptTuiSession;


function isLocalSlashCommandInput(message: string): boolean {
  const trimmed = message.trimStart();
  return trimmed.startsWith("/") && !/[\r\n]/.test(message);
}


/**
 * A daemon session's report that its daemon connection dropped, is coming
 * back, or could not bring the session back after a restart.
 */
function isDaemonConnectionNotice(event: unknown): boolean {
  if (!isRecord(event)) return false;
  if (
    typeof event.id === "string" &&
    event.id.startsWith("daemon-runtime-settings-authority-failed-")
  ) {
    return true;
  }
  return (
    event.type === "warning" &&
    isRecord(event.payload) &&
    event.payload.cause === "daemon_connection_state"
  );
}


function isDaemonSessionGoneError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/AgenC daemon session not found or closed:/.test(message)) return true;
  if (!isRecord(error)) return false;
  if (error.code === "AGENT_NOT_FOUND") return true;
  const data = error.data;
  return isRecord(data) && data.code === "AGENT_NOT_FOUND";
}


async function prepareDaemonTuiPrompt(params: {
  readonly message: string;
  readonly configStore: Pick<ConfigStore, "current" | "authoritySnapshot">;
  readonly agencHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
}): Promise<string | null> {
  if (isLocalSlashCommandInput(params.message)) return null;
  return params.message;
}


function wrapDaemonTuiSessionWithPromptPreparation<
  Session extends {
    submit?: (message: string, opts?: SessionSubmitOptions) => Promise<void>;
    subscribeToEvents?: (cb: (event: unknown) => void) => () => void;
    emit?: (event: unknown) => void;
    emitPhaseEvent?: (event: PhaseEvent) => void;
  },
>(
  session: Session,
  params: {
    readonly agencHome: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stderr: Pick<NodeJS.WriteStream, "write">;
    readonly preparePrompt?: typeof prepareDaemonTuiPrompt;
  },
): Session {
  const configStore = requireTuiSessionConfigStore(session);
  const originalSubmit = session.submit?.bind(session);
  if (originalSubmit === undefined) return session;
  const originalSubscribe = session.subscribeToEvents?.bind(session);
  const originalEmit = session.emit?.bind(session);
  const originalEmitPhaseEvent = session.emitPhaseEvent?.bind(session);
  const localSubscribers = new Set<(event: unknown) => void>();
  let wrapped!: Session;
  wrapped = {
    ...session,
    submit: async (message, opts) => {
      const nextMessage = isLocalSlashCommandInput(message)
        ? await handleLocalTuiSlashCommand({
            message,
            session: wrapped as TuiSessionShape & Record<string, unknown>,
            subscribers: localSubscribers,
            configStore,
            agencHome: params.agencHome,
            cwd: params.cwd,
            env: params.env,
          })
        : { kind: "prompt" as const, content: message };
      if (nextMessage.kind === "handled") return;
      const prepared = await (params.preparePrompt ?? prepareDaemonTuiPrompt)({
        message: nextMessage.content,
        ...params,
        configStore,
      });
      if (prepared === null) {
        throw new Error(
          "Prompt preparation did not produce a model submission; pending input was not consumed.",
        );
      }
      await originalSubmit(prepared, opts);
    },
    subscribeToEvents: ((cb: (event: unknown) => void) => {
      const alreadySubscribed = localSubscribers.has(cb);
      localSubscribers.add(cb);
      try {
        const unsubscribeOriginal = originalSubscribe?.(cb);
        return () => {
          localSubscribers.delete(cb);
          unsubscribeOriginal?.();
        };
      } catch (error) {
        if (!alreadySubscribed) localSubscribers.delete(cb);
        throw error;
      }
    }) as Session["subscribeToEvents"],
    emit: ((event: unknown) => {
      originalEmit?.(event);
      emitLocalTuiEvent(localSubscribers, event);
    }) as Session["emit"],
    emitPhaseEvent: ((event: PhaseEvent) => {
      emitLocalTuiPhaseEvent(
        { emitPhaseEvent: originalEmitPhaseEvent },
        localSubscribers,
        event,
      );
    }) as Session["emitPhaseEvent"],
  };
  return wrapped;
}


/** Test-only handle for prompt-preparation rejection and ownership regressions. */
export const __wrapDaemonTuiSessionWithPromptPreparationForTest =
  wrapDaemonTuiSessionWithPromptPreparation;


/** The TUI owns the terminal, so a dropped sandbox is also shown in its footer. */
function queueSandboxBypassTuiNotice(sandboxBypass: StartupSandboxBypass): void {
  if (sandboxBypass.tuiNotice === undefined) return;
  queueTuiStartupNotice({ key: "sandbox-unavailable", text: sandboxBypass.tuiNotice });
}

type BootTUIEntryArgs = BootTUIArgs & {
  readonly resumeId?: string;
  readonly resumeFailureMessage?: string;
};


async function resumeColdDaemonSession(params: {
  readonly deps: AgenCDaemonCliDeps;
  readonly descriptor: ResolvedResumeSession;
  readonly startupCliFlags: StartupCliFlags;
}): Promise<AgentSummary> {
  const startupFlags = params.startupCliFlags;
  const sessionEnv = process.env;
  const sandboxBypass = resolveStartupSandboxBypass(startupFlags, {
    cwd: params.descriptor.cwd,
    env: sessionEnv,
  });
  writeStartupSandboxBypassNotice(sandboxBypass);
  queueSandboxBypassTuiNotice(sandboxBypass);
  // Only an explicit --light/--standard travels: the daemon keeps the mode
  // the session recorded and never applies the new-session default here.
  const runtimeOptions = resolveAgentRuntimeOptions(sessionEnv, {
    simpleMode: startupFlags.simpleMode === true,
    ...(startupFlags.lightMode !== undefined
      ? { lightMode: startupFlags.lightMode }
      : {}),
    dangerouslyBypassApprovalsAndSandbox:
      sandboxBypass.dangerouslyBypassApprovalsAndSandbox,
  });
  const startupLayers = startupConfigLayerOptions({
    cli: startupFlags,
    cwd: params.descriptor.cwd,
  });
  const permissionMode = startupPermissionMode(startupFlags);
  return params.deps.resumePromptAgent({
    sessionId: params.descriptor.sessionId,
    rolloutPath: params.descriptor.rolloutPath,
    sourceProof: {
      dev: params.descriptor.sourceDev,
      ino: params.descriptor.sourceIno,
      size: params.descriptor.sourceSize,
      sha256: params.descriptor.sourceSha256,
      cwdDev: params.descriptor.cwdDev,
      cwdIno: params.descriptor.cwdIno,
    },
    cwd: params.descriptor.cwd,
    env: sessionEnv,
    runtimeOptions,
    ...(startupFlags.model !== undefined ? { model: startupFlags.model } : {}),
    ...(startupFlags.provider !== undefined
      ? { provider: startupFlags.provider }
      : {}),
    ...(startupFlags.profile !== undefined
      ? { profile: startupFlags.profile }
      : {}),
    ...(startupFlags.taskTokenBudget !== undefined
      ? { taskTokenBudget: startupFlags.taskTokenBudget }
      : {}),
    ...(startupFlags.taskMaxCalls !== undefined
      ? { taskMaxCalls: startupFlags.taskMaxCalls }
      : {}),
    ...(startupLayers.flagConfigPath !== undefined
      ? { configPath: startupLayers.flagConfigPath }
      : {}),
    ...(startupFlags.addDirs !== undefined
      ? { addDirs: startupFlags.addDirs }
      : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  });
}


async function prewarmDeferredTuiSession(
  deferred: { readonly prewarm: () => void },
  context: { readonly agencHome: string; readonly env: NodeJS.ProcessEnv },
): Promise<void> {
  // Only an interactive terminal has a user still typing the first prompt;
  // driven input arrives at once and takes the cold path unchanged.
  if (process.stdin.isTTY !== true) return;
  try {
    const { shouldShowFirstRunOnboarding } = await import(
      "../onboarding/projectOnboardingState.js"
    );
    if (
      shouldShowFirstRunOnboarding({
        agencHome: context.agencHome,
        env: context.env,
        hasInitialPrompt: false,
        isInteractive: process.stdin.isTTY === true,
      })
    ) {
      return;
    }
    deferred.prewarm();
  } catch {
    // Provisioning ahead of the first prompt is an optimization only.
  }
}

/** The config and provider/model pair a start with a prompt begins on. */
async function resolvePromptedStartup(params: {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly cli: StartupCliFlags;
  readonly layers: ReturnType<typeof startupConfigLayerOptions>;
}): Promise<{ readonly config: AgenCConfig; readonly startup: StartupSelection }> {
  const configStore = new ConfigStore({
    home: resolveAgencHome(params.env),
    env: params.env,
    cwd: params.cwd,
    ...params.layers,
    onWarn: (message) => process.stderr.write(`${message}\n`),
  });
  const config = await configStore.reload();
  const profileName = resolvedStartupProfileName(params.cli, params.env);
  const startup = resolveCanonicalStartupSelection({
    config,
    env: params.env,
    metadata: {
      catalogHome: configStore.homeContext.path,
      readSavedApiKey: provider => readLocalByokCredential(configStore.homeContext, provider)?.apiKey,
    },
    ...(params.cli.model !== undefined ? { explicitModel: params.cli.model } : {}),
    ...(profileName !== undefined ? { profileName } : {}),
  });
  return { config, startup };
}

/** Boot the TUI, preserving argv prompts and any pre-Ink typed draft text. */
export async function bootTUIEntry(
  args: BootTUIEntryArgs,
  parsedStartupCliFlags?: StartupCliFlags,
): Promise<number> {
  const startupCliFlags =
    parsedStartupCliFlags ?? readStartupCliFlags(process.argv);
  const sessionEnv = process.env;
  const sandboxBypass = resolveStartupSandboxBypass(startupCliFlags, {
    cwd: process.cwd(),
    env: sessionEnv,
  });
  writeStartupSandboxBypassNotice(sandboxBypass);
  queueSandboxBypassTuiNotice(sandboxBypass);
  // An explicit --light/--standard only. A new session settles an unset mode
  // from config.toml `light_mode` and the Light default once config is
  // loaded below; a resumed session keeps the mode it recorded.
  const runtimeOptions = resolveAgentRuntimeOptions(sessionEnv, {
    simpleMode: startupCliFlags.simpleMode === true,
    ...(startupCliFlags.lightMode !== undefined
      ? { lightMode: startupCliFlags.lightMode }
      : {}),
    dangerouslyBypassApprovalsAndSandbox:
      sandboxBypass.dangerouslyBypassApprovalsAndSandbox,
  });
  return runWithAgentRuntimeOptions(runtimeOptions, async () => {
    setIsRemoteMode(runtimeOptions.remoteMode);
    const cliCwd = resolveCliCwdForStartup(sessionEnv);
    if (!cliCwd.ok) {
      return writeUnavailableCliCwd();
    }
    if (
      args.resumeId === undefined &&
      !(await requireProjectTrustForTui({
        env: sessionEnv,
        argv: process.argv,
        startupCliFlags,
        cwd: cliCwd.cwd,
        sandboxBypass,
      }))
    ) {
      return 1;
    }
    const consumeEarlyInputRaw = await startTuiEarlyInputCapture();
    let earlyInputConsumed = false;
    const consumeEarlyInput = (): string => {
      if (earlyInputConsumed) return "";
      earlyInputConsumed = true;
      return consumeEarlyInputRaw();
    };
    try {
      validateAgencHome();
      const startupAgencHome = resolveAgencHome(sessionEnv);
      // OOM self-diagnosis: sample heap pressure and auto-capture a snapshot
      // near the limit; point at a fresh capture from a previous crash.
      startHeapWatchdog({ agencHome: startupAgencHome });
      const oomNotice = recentOomSnapshotNotice(startupAgencHome);
      if (oomNotice !== null) {
        process.stderr.write(`${oomNotice}\n`);
      }
      if (args.resumeId !== undefined) {
        const resolved = resolveResumeSessionId(
          cliCwd.cwd,
          args.resumeId,
          startupAgencHome,
        );
        if (resolved.kind === "ok") {
          return resumeResolvedTUIEntry(resolved, args.resumeId, {
            agencHome: startupAgencHome,
            startupCliFlags,
            initialComposerText: consumeEarlyInput(),
            ...(args.startupImages !== undefined
              ? { startupImages: args.startupImages }
              : {}),
          });
        }
        if (resolved.kind === "ambiguous") {
          process.stderr.write(
            `agenc: ambiguous session id '${resolved.input}' matches: ${resolved.matches.join(", ")}\n`,
          );
        } else if (resolved.kind === "search_incomplete") {
          process.stderr.write(
            `agenc: session search stopped at its ${resolved.reason.replaceAll("_", " ")} safety limit\n`,
          );
        } else {
          process.stderr.write(`agenc: session not found: ${args.resumeId}\n`);
        }
        return 1;
      }
      const capturedEarlyInput = consumeEarlyInput();
      const initialPrompt = args.initialPrompt?.trim();
      const daemonCwd = cliCwd.cwd;
      const startupLayers = startupConfigLayerOptions({
        cli: startupCliFlags,
        cwd: daemonCwd,
      });
      const startupImages = args.startupImages ?? [];
      const prompted =
        (initialPrompt === undefined || initialPrompt.length === 0) &&
        startupImages.length === 0
          ? undefined
          : await resolvePromptedStartup({
              env: sessionEnv,
              cwd: daemonCwd,
              cli: startupCliFlags,
              layers: startupLayers,
            });
      // No provider can answer a prompt that starts on one AgenC no longer
      // has: AgenC opens without sending it, and it waits in the composer.
      if (
        prompted === undefined ||
        removedProviderSlug(prompted.startup.provider) !== undefined
      ) {
        const composerText = [initialPrompt, capturedEarlyInput]
          .filter((text) => text !== undefined && text.length > 0)
          .join(" ");
        const deps = daemonCliDeps();
        const idlePermissionMode = startupPermissionMode(startupCliFlags);
        const {
          workspaceRoot,
          baseSession,
          model,
          close: closeTuiContext = async () => undefined,
        } = await deps.createTuiContext({
          env: sessionEnv,
          runtimeOptions,
          cwd: daemonCwd,
          conversationId: `agenc-tui-idle-${process.pid}`,
          ...(startupCliFlags.provider !== undefined
            ? { provider: startupCliFlags.provider }
            : {}),
          ...(startupCliFlags.model !== undefined
            ? { model: startupCliFlags.model, explicitModel: startupCliFlags.model }
            : {}),
          ...(startupCliFlags.profile !== undefined
            ? { profile: startupCliFlags.profile }
            : {}),
          ...(startupCliFlags.taskTokenBudget !== undefined
            ? { taskTokenBudget: startupCliFlags.taskTokenBudget }
            : {}),
          ...(startupCliFlags.taskMaxCalls !== undefined
            ? { taskMaxCalls: startupCliFlags.taskMaxCalls }
            : {}),
          ...(startupLayers.flagConfigPath !== undefined
            ? { configPath: startupLayers.flagConfigPath }
            : {}),
          ...(idlePermissionMode !== undefined
            ? { permissionMode: idlePermissionMode }
            : {}),
        });
        const configStore = baseSession.services.configStore;
        // The new session's mode: the flag, then config.toml `light_mode`,
        // then Light. The footer and the daemon session read this one value.
        const sessionRuntimeOptions = withDefaultLightMode(
          runtimeOptions,
          configStore.current().light_mode,
        );
        const deferred = await createDeferredDaemonPromptTuiSession({
          baseSession,
          ...(args.resumeFailureMessage !== undefined
            ? { initialNotice: args.resumeFailureMessage } : {}),
          deps,
          agencHome: configStore.agencHome,
          env: sessionEnv,
          runtimeOptions: sessionRuntimeOptions,
          cwd: workspaceRoot,
          clientId: `agenc-tui-${process.pid}`,
          ...(startupCliFlags.provider !== undefined
            ? { provider: startupCliFlags.provider }
            : {}),
          ...(startupCliFlags.model !== undefined
            ? { model: startupCliFlags.model }
            : {}),
          ...(startupCliFlags.profile !== undefined
            ? { profile: startupCliFlags.profile }
            : {}),
          ...(startupCliFlags.taskTokenBudget !== undefined
            ? { taskTokenBudget: startupCliFlags.taskTokenBudget }
            : {}),
          ...(startupCliFlags.taskMaxCalls !== undefined
            ? { taskMaxCalls: startupCliFlags.taskMaxCalls }
            : {}),
          ...(startupLayers.flagConfigPath !== undefined
            ? { configPath: startupLayers.flagConfigPath }
            : {}),
          ...(startupCliFlags.addDirs !== undefined
            ? { addDirs: startupCliFlags.addDirs }
            : {}),
          // Seed the deferred bootstrap permission mode the same way the daemon
          // createTuiContext above does: an explicit `--dangerously-bypass-approvals-and-sandbox` forces bypass,
          // otherwise honor the startup `--permission-mode` flag. Pre-first-turn
          // `/permissions mode` / `/plan` then overwrite this staged value.
          ...(idlePermissionMode !== undefined
            ? { permissionMode: idlePermissionMode }
            : {}),
        });
        // Provision the daemon session while the TUI boots and the user types
        // the first prompt (the workspace is already trusted), except when
        // first-run onboarding may still choose the provider and model that
        // session must start with. The daemon does that work in parallel with
        // the TUI loading and rendering.
        void prewarmDeferredTuiSession(deferred, {
          agencHome: configStore.agencHome,
          env: sessionEnv,
        });
        try {
          const boot = await loadBootTUI();
          const handle = await boot({
            session: deferred.session,
            // A closed terminal exits from the TUI's stdin-loss path, before
            // the close below: retire an unused speculative session there.
            beforeTerminalLossExit: () => deferred.retireUnusedOnTerminalLoss(),
            model,
            stdinMode:
              runtimeOptions.stdinDataMode === true ? "data" : "readable",
            ...(composerText.length > 0
              ? { initialComposerText: composerText }
              : {}),
          });
          activeInkUnmount = handle.unmount;
          await handle.waitUntilExit();
        } finally {
          activeInkUnmount = null;
          await deferred.close();
          await closeTuiContext();
        }
        // Teardown is complete (prior session detached): honor a pending
        // /resume picker selection by relaunching into that session.
        return exitOrResumeAfterTui(0, startupCliFlags);
      }
      const objective =
        initialPrompt !== undefined && initialPrompt.length > 0
          ? initialPrompt
          : "Multimodal AgenC startup";
      const { config, startup } = prompted;
      const sessionRuntimeOptions = withDefaultLightMode(
        runtimeOptions,
        config.light_mode,
      );
      const initialContent = startupContentFromInputs(
        objective,
        startupImages,
        daemonCwd,
        sessionEnv.HOME,
      );
      const deps = daemonCliDeps();
      // Propagate the canonical dangerous-bypass selection to the daemon so the
      // spawned agent's session resolves approvalPolicy correctly. Without
      // this, bypass only affected the local CLI bootstrap and dropped on
      // the wire — see GAP-PE-GUARDIAN-YOLO-LEAK and the daemon-side
      // forwarding in background-agent-runner.buildBootstrapArgv.
      const promptPermissionMode = startupPermissionMode(startupCliFlags);
      const started = await deps.startPromptAgent({
        prompt: objective,
        env: sessionEnv,
        runtimeOptions: sessionRuntimeOptions,
        cwd: daemonCwd,
        model: startup.model,
        provider: startup.provider,
        ...(startup.profileName !== undefined
          ? { profile: startup.profileName }
          : {}),
        ...(startupCliFlags.taskTokenBudget !== undefined
          ? { taskTokenBudget: startupCliFlags.taskTokenBudget }
          : {}),
        ...(startupCliFlags.taskMaxCalls !== undefined
          ? { taskMaxCalls: startupCliFlags.taskMaxCalls }
          : {}),
        ...(startupLayers.flagConfigPath !== undefined
          ? { configPath: startupLayers.flagConfigPath }
          : {}),
        ...(startupCliFlags.addDirs !== undefined
          ? { addDirs: startupCliFlags.addDirs }
          : {}),
        ...(initialContent !== undefined ? { initialContent } : {}),
        ...(promptPermissionMode !== undefined
          ? { permissionMode: promptPermissionMode }
          : {}),
        metadata: { mode: "tui" },
      });
      try {
        const exitCode = await attachAgentTuiEntry({
          agentId: started.agentId,
          clientId: `agenc-tui-${process.pid}`,
          startupCliFlags,
          runtimeOptions: sessionRuntimeOptions,
          initialComposerText:
            args.initialPrompt === undefined ? capturedEarlyInput : "",
        });
        if (exitCode !== 0) {
          await stopDaemonAgentBestEffort({
            deps,
            env: process.env,
            agentId: started.agentId,
            reason: "tui_startup_failed",
          });
        }
        // Honor a pending /resume picker selection (prior session detached).
        return exitOrResumeAfterTui(exitCode, startupCliFlags);
      } catch (error) {
        await stopDaemonAgentBestEffort({
          deps,
          env: sessionEnv,
          agentId: started.agentId,
          reason: "tui_startup_failed",
        });
        throw error;
      }
    } catch (error) {
      consumeEarlyInput();
      if (
        error instanceof SessionLockedError ||
        error instanceof SchemaMismatchError
      ) {
        process.stderr.write(`agenc: ${error.message}\n`);
        return 1;
      }
      throw error;
    }
  });
}


export interface AttachAgentTuiEntryArgs {
  readonly agentId: string;
  readonly clientId: string;
  readonly initialComposerText?: string;
  readonly startupImages?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly runtimeOptions?: AgentRuntimeOptions;
  /** Startup selection parsed once by the owning CLI route. */
  readonly startupCliFlags?: StartupCliFlags;
  readonly daemonClient?: Awaited<
    ReturnType<typeof createConnectedAgenCJsonLineDaemonTuiClient>
  >;
  readonly onMounted?: () => void;
}


/** Attach the Ink TUI to a daemon-owned background agent session. */
export async function attachAgentTuiEntry(
  args: AttachAgentTuiEntryArgs,
): Promise<number> {
  const env = args.env ?? process.env;
  const startupCliFlags =
    args.startupCliFlags ?? readStartupCliFlags(process.argv);
  let daemonClient: Awaited<
    ReturnType<typeof createConnectedAgenCJsonLineDaemonTuiClient>
  > | null = null;
  let consumeAttachInput: (() => string) | null = null;
  try {
    validateAgencHome(env);
    daemonClient =
      args.daemonClient ??
      (await daemonCliDeps().createConnectedTuiClient({
        env,
      }));
    const targetCwd = await resolveAttachTargetTrustRoot(
      daemonClient,
      args.agentId,
    );
    if (
      !(await requireProjectTrustForTui({
        env,
        argv: process.argv,
        startupCliFlags,
        cwd: targetCwd,
        useEnvWorkspace: false,
      }))
    ) {
      return 1;
    }
    consumeAttachInput = await startTuiEarlyInputCapture(true);
    const attachment = await daemonClient.request("agent.attach", {
      agentId: args.agentId,
      clientId: args.clientId,
    });
    const runtimeOptions = validateAgentRuntimeOptions(
      attachment.runtimeOptions,
    );
    const expectedRuntimeOptions =
      args.runtimeOptions === undefined
        ? undefined
        : validateAgentRuntimeOptions(args.runtimeOptions);
    if (
      expectedRuntimeOptions !== undefined &&
      (!isDeepStrictEqual(
        {
          ...expectedRuntimeOptions,
          dangerouslyBypassApprovalsAndSandbox:
            runtimeOptions.dangerouslyBypassApprovalsAndSandbox,
        },
        runtimeOptions,
      ) ||
        (expectedRuntimeOptions.dangerouslyBypassApprovalsAndSandbox &&
          !runtimeOptions.dangerouslyBypassApprovalsAndSandbox))
    ) {
      throw new Error(
        `daemon agent runtime options disagree with the attaching client: ${args.agentId}`,
      );
    }
    const attachedClient = daemonClient;
    return await runWithAgentRuntimeOptions(runtimeOptions, async () => {
      setIsRemoteMode(runtimeOptions.remoteMode);
      const sessionId = attachment.sessionIds[0];
      if (sessionId === undefined) {
        throw new Error(
          `daemon agent has no attached session: ${args.agentId}`,
        );
      }
      const runtimeSessionId =
        attachment.runtimeSessionId ?? attachment.agentId ?? sessionId;
      const bootstrapCwd = resolveAgenCAgentAttachCwd(attachment);
      const roleWorkspace = resolveAgenCAgentAttachRoleWorkspace(
        attachment,
        targetCwd,
      );
      if (
        roleWorkspace.cwd !== targetCwd &&
        !(await requireProjectTrustForTui({
          env,
          argv: process.argv,
          startupCliFlags,
          cwd: roleWorkspace.cwd,
          useEnvWorkspace: false,
        }))
      ) {
        return 1;
      }
      const bootstrapEnv = envForAttachBootstrap(env, bootstrapCwd);
      const startupLayers = startupConfigLayerOptions({
        cli: startupCliFlags,
        cwd: bootstrapCwd,
      });
      const attachedMetadata = attachment.sessions.find(
        (attachedSession) => attachedSession.sessionId === sessionId,
      )?.metadata;
      const metadataString = (key: string): string | undefined => {
        const value = attachedMetadata?.[key];
        return typeof value === "string" && value.trim().length > 0
          ? value.trim()
          : undefined;
      };
      const attachedTaskBudget: { taskTokenBudget?: number; taskMaxCalls?: number } = {};
      for (const key of ["taskTokenBudget", "taskMaxCalls"] as const) {
        const retained = attachedMetadata?.[key];
        if (retained !== undefined) {
          if (typeof retained !== "number" || !Number.isSafeInteger(retained) || retained < 0) {
            throw new Error(`invalid retained ${key}`);
          }
          attachedTaskBudget[key] = retained;
        }
        if (startupCliFlags[key] !== undefined && startupCliFlags[key] !== retained) {
          throw new Error(`cannot change ${key} when attaching to a live session; start a new session`);
        }
      }
      const retainedConfigPath = metadataString("configPath");
      if (retainedConfigPath !== undefined && !isAbsolute(retainedConfigPath)) {
        throw new Error("daemon session metadata configPath must be absolute");
      }
      const liveSettings = attachment.runtimeSettings;
      const requestedPermissionMode = startupPermissionMode(startupCliFlags);
      // `--model provider:id` names the same session model as the bare id the
      // daemon reports; compare the provider and the model separately.
      const qualifiedModel = startupCliFlags.model === undefined
        ? undefined
        : providerQualifiedModel(startupCliFlags.model);
      const requestedProvider = startupCliFlags.provider ?? qualifiedModel?.provider;
      const requestedModel = qualifiedModel?.model ?? startupCliFlags.model;
      if (
        requestedProvider !== undefined &&
        requestedProvider !== liveSettings.provider
      ) {
        throw new Error(
          `attach-time provider ${requestedProvider} disagrees with live daemon provider ${liveSettings.provider}`,
        );
      }
      if (
        requestedModel !== undefined &&
        requestedModel !== liveSettings.model
      ) {
        throw new Error(
          `attach-time model ${requestedModel} disagrees with live daemon model ${liveSettings.model}`,
        );
      }
      if (
        requestedPermissionMode !== undefined &&
        requestedPermissionMode !== liveSettings.permissionMode
      ) {
        throw new Error(
          `attach-time permission mode ${requestedPermissionMode} disagrees with live daemon mode ${liveSettings.permissionMode}`,
        );
      }
      if (
        startupCliFlags.profile !== undefined &&
        startupCliFlags.profile !== liveSettings.profile
      ) {
        throw new Error(
          `attach-time profile ${startupCliFlags.profile} disagrees with live daemon profile ${liveSettings.profile ?? "(none)"}`,
        );
      }
      const attachProvider = liveSettings.provider;
      const attachModel = liveSettings.model;
      const attachProfile = liveSettings.profile ?? undefined;
      const attachConfigPath =
        startupLayers.flagConfigPath ?? retainedConfigPath;
      const rawTranscriptSnapshot = await attachedClient.request("session.transcript.v2", {
        sessionId,
      });
      const { daemonTranscriptSnapshotEvents, resolveDaemonTranscriptTextArtifacts } = await import("../tui/daemon-transcript-snapshot.js");
      const transcriptSnapshot = await resolveDaemonTranscriptTextArtifacts(
        rawTranscriptSnapshot,
        (params) => attachedClient.request("session.artifact.read", params),
      );
      daemonTranscriptSnapshotEvents(transcriptSnapshot, sessionId);
      const {
        workspaceRoot,
        baseSession,
        model,
        close: closeTuiContext = async () => undefined,
      } = await daemonCliDeps().createTuiContext({
        env: bootstrapEnv,
        runtimeOptions,
        cwd: bootstrapCwd,
        roleWorkspace,
        conversationId: runtimeSessionId,
        runtimeSettings: liveSettings,
        ...(attachProvider !== undefined ? { provider: attachProvider } : {}),
        ...(attachModel !== undefined ? { model: attachModel } : {}),
        ...(attachProfile !== undefined ? { profile: attachProfile } : {}),
        ...attachedTaskBudget,
        ...(attachConfigPath !== undefined
          ? { configPath: attachConfigPath }
          : {}),
      });
      const configStore = baseSession.services.configStore;
      const createDaemonTuiSession = await loadCreateDaemonTuiSession();
      const daemonSession = await createDaemonTuiSession({
        baseSession,
        client: daemonClient,
        sessionId,
        agentId: args.agentId,
        conversationId: runtimeSessionId,
        clientId: args.clientId,
        transcriptSnapshot,
        runtimeSettingsCursor: {
          eventId: attachment.runtimeSettingsEventId,
          cwd: bootstrapCwd,
        },
      });
      const preparedDaemonSession = wrapDaemonTuiSessionWithPromptPreparation(
        daemonSession as {
          submit?: (
            message: string,
            opts?: { readonly displayUserMessage?: string | null },
          ) => Promise<void>;
        },
        {
          agencHome: configStore.agencHome,
          cwd: workspaceRoot,
          env: bootstrapEnv,
          stderr: process.stderr,
        },
      );
      const boot = await loadBootTUI();
      const startupImages = args.startupImages ?? [];
      const initialUserMessages =
        startupImages.length > 0
          ? startupImageMessagesFromInputs(
              startupImages,
              workspaceRoot,
              bootstrapEnv.HOME,
            )
          : [];
      try {
        // Capture until the transcript, context and renderer are ready. Enter
        // during loading leaves a draft for review; it never auto-submits.
        const initialComposerText = (args.initialComposerText ?? "") + (consumeAttachInput?.() ?? "");
        consumeAttachInput = null;
        const handle = await boot({
          session: preparedDaemonSession,
          model,
          stdinMode:
            runtimeOptions.stdinDataMode === true ? "data" : "readable",
          ...(initialComposerText.length > 0 ? { initialComposerText } : {}),
          ...(initialUserMessages.length > 0 ? { initialUserMessages } : {}),
        });
        activeInkUnmount = handle.unmount;
        args.onMounted?.();
        await handle.waitUntilExit();
      } finally {
        activeInkUnmount = null;
        await closeTuiContext();
      }
      // Return a plain exit code here. A pending /resume picker selection is
      // honored by the outer entrypoints (bootTUIEntry / resumeTUIEntry) once
      // this function's finally chain has closed the daemon client and
      // detached the prior session — see exitOrResumeAfterTui at those call
      // sites. Doing the relaunch here would race the daemonClient.close()
      // below and re-resume before teardown completes.
      return 0;
    });
  } catch (error) {
    if (
      error instanceof SessionLockedError ||
      error instanceof SchemaMismatchError
    ) {
      process.stderr.write(`agenc: ${error.message}\n`);
      return 1;
    }
    throw error;
  } finally {
    consumeAttachInput?.();
    await daemonClient?.close().catch(() => {
      /* best effort */
    });
  }
}


/** Resume a daemon-owned session through the TUI. */
export class ResumeTuiOpenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ResumeTuiOpenError";
  }
}

export async function resumeTUIEntry(
  args: ResumeTUIArgs,
  startupCliFlags: StartupCliFlags = readStartupCliFlags(process.argv),
  options?: { readonly throwOnOpenFailure?: boolean },
): Promise<number> {
  let opened = false;
  try {
    const exitCode = await resumeTUIEntryAttempt(args, startupCliFlags, () => {
      opened = true;
    });
    if (!opened && options?.throwOnOpenFailure === true) {
      throw new ResumeTuiOpenError("The selected conversation could not be opened.");
    }
    return exitCode;
  } catch (error) {
    if (!opened && options?.throwOnOpenFailure === true && !(error instanceof ResumeTuiOpenError)) {
      throw new ResumeTuiOpenError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    throw error;
  }
}

async function resumeTUIEntryAttempt(
  args: ResumeTUIArgs,
  startupCliFlags: StartupCliFlags,
  onMounted: () => void,
): Promise<number> {
  const consumeResumeInput = await startTuiEarlyInputCapture(true);
  try {
    const cliCwd = resolveCliCwdForStartup(process.env);
    if (!cliCwd.ok) {
      return writeUnavailableCliCwd();
    }
    const workspaceRoot = cliCwd.cwd;
    const agencHome = resolveAgencHome(process.env);
    const resolved = await resolveInitialResumeSession(() => resolveResumeSessionId(
      workspaceRoot,
      args.resumeId,
      agencHome,
    ));
    switch (resolved.kind) {
      case "ok":
        return await resumeResolvedTUIEntry(resolved, args.resumeId, {
          agencHome,
          startupCliFlags,
          onMounted,
        });
      case "ambiguous":
        process.stderr.write(
          `agenc: ambiguous session id '${resolved.input}' matches: ${resolved.matches.join(", ")}\n`,
        );
        return 1;
      case "none":
      case "not_found":
        process.stderr.write(
          `agenc: session not found in either legacy or hashed project layout: ${args.resumeId}\n`,
        );
        return 1;
      case "search_incomplete":
        process.stderr.write(
          `agenc: session search stopped at its ${resolved.reason.replaceAll("_", " ")} safety limit; narrow the session id and retry\n`,
        );
        return 1;
    }
  } finally {
    consumeResumeInput();
  }
}

async function resumeResolvedTUIEntry(
  descriptor: ResolvedResumeSession,
  displayId: string,
  options: {
    readonly agencHome: string;
    readonly startupCliFlags?: StartupCliFlags;
    readonly initialComposerText?: string;
    readonly startupImages?: readonly string[];
    readonly onMounted?: () => void;
  },
): Promise<number> {
  const startupCliFlags =
    options.startupCliFlags ?? readStartupCliFlags(process.argv);
  let cwdProof: ResumeCwdProof;
  try {
    cwdProof = openResumeCwdProof(descriptor.cwd);
  } catch (error) {
    process.stderr.write(
      `agenc: unable to resume session '${displayId}': ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return 1;
  }
  try {
    if (
      !(await requireProjectTrustForTui({
        env: process.env,
        argv: process.argv,
        startupCliFlags,
        cwd: descriptor.cwd,
        useEnvWorkspace: false,
      }))
    ) {
      return 1;
    }
    let authoritative: ResolvedResumeSession;
    try {
      assertResumeCwdProof(descriptor.cwd, cwdProof);
      // A daemon may still be appending to this session (a terminal closed mid-reply): appends
      // only. The exact descriptor is reproved again before any cold resume.
      authoritative = reproveResumeSessionAllowingAppend(descriptor, options.agencHome);
    } catch (error) {
      process.stderr.write(
        `agenc: unable to resume session '${displayId}': ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return 1;
    }
    const deps = daemonCliDeps();
    try {
      await deps.ensureDaemonReady(process.env)();
      assertResumeCwdProof(authoritative.cwd, cwdProof);
      authoritative = reproveResumeSessionAfterDaemonReady(
        authoritative,
        options.agencHome,
      );
    } catch (error) {
      process.stderr.write(
        `agenc: unable to resume session '${displayId}': ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return 1;
    }
    process.stderr.write(`Restoring session ${displayId}...\n`);
    const daemonClient = await deps.createConnectedTuiClient();
    let transferred = false;
    try {
      let agent: AgentSummary;
      try {
        const live = await deps.findAgentBySessionId(
          daemonClient,
          authoritative.sessionId,
        );
        if (live === null) {
          authoritative = reproveResumeDescriptor(
            authoritative,
            options.agencHome,
          );
          assertResumeCwdProof(authoritative.cwd, cwdProof);
          try {
            agent = await resumeColdDaemonSession({
              deps,
              descriptor: authoritative,
              startupCliFlags,
            });
          } catch (resumeError) {
            if (!isCanonicalSessionAlreadyActiveError(resumeError)) {
              throw resumeError;
            }
            const raced = await deps.findAgentBySessionId(
              daemonClient,
              authoritative.sessionId,
            );
            if (raced === null) throw resumeError;
            agent = raced;
          }
        } else {
          agent = live;
        }
        assertResumeCwdProof(authoritative.cwd, cwdProof);
        assertLiveAgentMatchesResumeDescriptor(agent, authoritative);
      } catch (error) {
        process.stderr.write(
          `agenc: unable to resume session '${displayId}': ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        return 1;
      }
      transferred = true;
      const code = await attachAgentTuiEntry({
        agentId: agent.agentId,
        clientId: `agenc-tui-${process.pid}`,
        daemonClient,
        startupCliFlags,
        ...(options.onMounted !== undefined ? { onMounted: options.onMounted } : {}),
        ...(options.initialComposerText !== undefined
          ? { initialComposerText: options.initialComposerText }
          : {}),
        ...(options.startupImages !== undefined
          ? { startupImages: options.startupImages }
          : {}),
      });
      return exitOrResumeAfterTui(code, startupCliFlags);
    } finally {
      if (!transferred) {
        await daemonClient.close().catch(() => {
          /* best effort */
        });
      }
    }
  } finally {
    closeSync(cwdProof.fd);
  }
}


/** Continue the newest prior session for the current project. */
export async function continueTUIEntry(
  _args: ContinueTUIArgs,
  startupCliFlags: StartupCliFlags = readStartupCliFlags(process.argv),
): Promise<number> {
  const cliCwd = resolveCliCwdForStartup(process.env);
  if (!cliCwd.ok) {
    return writeUnavailableCliCwd();
  }
  const workspaceRoot = cliCwd.cwd;
  const agencHome = resolveAgencHome(process.env);
  const resolved = await resolveInitialResumeSession(() => resolveLatestSessionId(workspaceRoot, agencHome));
  if (resolved.kind === "search_incomplete") {
    process.stderr.write(
      `agenc: session search stopped at its ${resolved.reason.replaceAll("_", " ")} safety limit; retry with an exact session id\n`,
    );
    return 1;
  }
  if (resolved.kind !== "ok") {
    process.stderr.write("agenc: no previous session found for this project\n");
    return 1;
  }
  return resumeResolvedTUIEntry(resolved, resolved.sessionId, {
    agencHome,
    startupCliFlags,
  });
}



async function loadMcpCliConfig(): Promise<AgenCConfig | undefined> {
  try {
    const store = new ConfigStore({
      home: resolveAgencHome(process.env),
      env: process.env,
      cwd: resolveWorkspaceFromEnv(process.env) ?? process.cwd(),
      onWarn: (message) => process.stderr.write(`${message}\n`),
    });
    return await store.reload();
  } catch {
    return undefined;
  }
}


export function shouldLoadMcpCliConfig(argv: readonly string[]): boolean {
  if (argv[0] !== "mcp" || argv[1] !== "serve") return false;
  const rest = argv.slice(2);
  if (rest.length === 0) return true;

  let explicitTransport: "stdio" | "sse" | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--help" || arg === "-h") return false;
    if (arg === "--transport") {
      const value = rest[i + 1];
      if (value !== "stdio" && value !== "sse") return false;
      explicitTransport = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--transport=")) {
      const value = arg.slice("--transport=".length);
      if (value !== "stdio" && value !== "sse") return false;
      explicitTransport = value;
      continue;
    }
    return false;
  }

  return explicitTransport === "sse";
}


// ─────────────────────────────────────────────────────────────────────
// main routing entrypoint
// ─────────────────────────────────────────────────────────────────────

/**
 * The operator-facing process owns the advisory startup audit. A detached
 * daemon re-enters this dispatcher as `start --foreground`, but repeating the
 * audit there would duplicate config and native secure-storage reads before the child
 * can publish readiness. Direct foreground launches still run the audit.
 */

/**
 * Top-level dispatcher. Branches between the full Ink TUI and the
 * daemon-backed one-shot CLI based on argv + stdio state. See `./route.ts`
 * for the routing table.
 */
export async function main(): Promise<number> {
  const ingressExitCode = prepareCliRuntime();
  if (ingressExitCode !== null) return ingressExitCode;
  const argv = process.argv.slice(2);
  const initCommand = parseAgenCInitCliArgs(argv);
  if (initCommand !== null) {
    return runAgenCInitCli(initCommand);
  }
  const proxyCommand = parseAgenCDaemonProxyCliArgs(argv);
  if (proxyCommand !== null) return runAgenCDaemonProxyCli(proxyCommand);
  const daemonCommand = parseAgenCDaemonCliArgs(argv);
  if (daemonCommand !== null) {
    let pipeStartupWarning: string | undefined;
    if (
      daemonCommand.kind === "command" &&
      shouldRunDaemonStartupSecurityAudit(daemonCommand.action, process.env)
    ) {
      // Warn (never block) when starting the daemon with critical audit
      // findings — exposure misconfigurations matter most at startup.
      try {
        const audit = await buildSecurityAuditReport({
          env: process.env,
          inspectNativeCredentials: false,
        });
        if (audit.criticalCount > 0) {
          const warning = `agenc: WARNING. ${formatSecurityAuditSummaryLine(audit)}\n`;
          if (daemonCommand.stdio) pipeStartupWarning = warning;
          else process.stderr.write(warning);
        }
      } catch {
        // Advisory only.
      }
    }
    // The real daemon process must not keep the caller's working directory;
    // library callers (and tests running the daemon in-process) leave it.
    return runAgenCDaemonCli(daemonCommand, {
      enterDaemonHome: true,
      ...(pipeStartupWarning ? { pipeStartupWarning } : {}),
    });
  }
  const retiredNotice = retiredCommandNotice(argv[0]);
  if (retiredNotice !== null) {
    process.stderr.write(`${retiredNotice}\n`);
    return 1;
  }
  const agentCommand = parseAgenCAgentCliArgs(argv);
  if (agentCommand !== null) {
    if (agentCommand.kind === "attach") {
      return runAgenCAgentCli(agentCommand, {
        env: process.env,
        attachTui: (context) => attachAgentTuiEntry(context),
      });
    }
    if (agentCommand.kind === "start") {
      const agentStartCwdResult = resolveCliCwdForStartup(process.env, {
        useEnvWorkspace: false,
      });
      if (!agentStartCwdResult.ok) {
        return writeUnavailableCliCwd();
      }
      const agentStartCwd = agentStartCwdResult.cwd;
      return runAgenCAgentCli(agentCommand, {
        env: process.env,
        cwd: agentStartCwd,
        ensureDaemonReady: async () => {
          if (
            !(await requireWindowsSandboxChoiceBeforeTui({
              env: process.env,
              argv: process.argv,
              cwd: agentStartCwd,
              useEnvWorkspace: false,
            }))
          ) {
            throw new Error("running without a sandbox on Windows was not accepted");
          }
          if (
            !(await requireProjectTrustForTui({
              env: process.env,
              argv: process.argv,
              cwd: agentStartCwd,
              useEnvWorkspace: false,
            }))
          ) {
            throw new Error("project trust was not accepted");
          }
          await defaultEnsureDaemonReady(process.env)();
        },
        attachTui: (context) => attachAgentTuiEntry(context),
      });
    }
    return runAgenCAgentCli(agentCommand, {
      env: process.env,
      attachTui: (context) => attachAgentTuiEntry(context),
    });
  }
  // Headless ChatGPT sign-in, ahead of the TUI routes: programs need a
  // result on stdout, not an Ink screen to scrape.
  const openAiAuthCommand = parseOpenAiAuthCliArgs(argv);
  if (openAiAuthCommand !== null) {
    const ingress = captureSecureStorageIngress(process.env);
    return runOpenAiAuthCli(openAiAuthCommand, {
      home: ingress.home,
      environment: snapshotProviderEnvironment(ingress.environment),
    });
  }
  const grokAuthCommand = parseGrokAuthCliArgs(argv);
  if (grokAuthCommand !== null) {
    const ingress = captureSecureStorageIngress(process.env);
    return runGrokAuthCli(grokAuthCommand, {
      home: ingress.home,
      environment: snapshotProviderEnvironment(ingress.environment),
    });
  }
  const openAiModelsCommand = parseOpenAiModelsCliArgs(argv);
  if (openAiModelsCommand !== null) {
    const ingress = captureSecureStorageIngress(process.env);
    return runOpenAiModelsCli(openAiModelsCommand, {
      home: ingress.home,
      environment: snapshotProviderEnvironment(ingress.environment),
    });
  }
  const kimiModelsCommand = parseKimiModelsCliArgs(argv);
  if (kimiModelsCommand !== null) {
    const ingress = captureSecureStorageIngress(process.env);
    const moonshotApiKey = ingress.environment.MOONSHOT_API_KEY;
    return runKimiModelsCli(kimiModelsCommand, {
      environment: snapshotProviderEnvironment(
        moonshotApiKey === undefined
          ? {}
          : { MOONSHOT_API_KEY: moonshotApiKey },
      ),
    });
  }
  const mcpConfig = shouldLoadMcpCliConfig(argv)
    ? await loadMcpCliConfig()
    : undefined;
  const mcpCommand = parseAgenCMcpCliArgs(argv, mcpConfig);
  if (mcpCommand !== null) {
    const { runAgenCMcpCli } = await import("./mcp-cli.js");
    return runAgenCMcpCli(mcpCommand);
  }
  const doctorCommand = parseAgenCDoctorCliArgs(argv);
  if (doctorCommand !== null) {
    const { runAgenCDoctorCli } = await import("./doctor-cli.js");
    return runAgenCDoctorCli(doctorCommand);
  }
  const onboardCommand = parseAgenCOnboardCliArgs(argv);
  if (onboardCommand !== null) {
    if (onboardCommand.kind !== "launch") {
      return runAgenCOnboardCli(onboardCommand);
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write(
        "agenc: onboard needs an interactive terminal (use 'agenc onboard --status' in scripts)\n",
      );
      return 1;
    }
    const daemonStatus = await readOnboardDaemonStatus(process.env);
    process.stderr.write(
      daemonStatus.running
        ? `agenc: daemon running (pid ${daemonStatus.pid})\n`
        : "agenc: daemon not running. It starts automatically with the session.\n",
    );
    // Onboarding is the moment defaults get set: surface the audit posture
    // up front (read-only; never blocks the wizard).
    try {
      const audit = await buildSecurityAuditReport({ env: process.env });
      process.stderr.write(`agenc: ${formatSecurityAuditSummaryLine(audit)}\n`);
    } catch {
      // Audit is advisory here; the wizard must not be blocked by it.
    }
    // Force the first-run wizard for this process only (never persisted);
    // consumed by shouldShowFirstRunOnboarding via the TUI's env snapshot.
    setCoreOnlyEnvironmentVariable("AGENC_ONBOARDING", "force");
    return runDefaultAgenCCliRoute(process.argv.slice(0, 2));
  }
  const securityCommand = parseAgenCSecurityCliArgs(argv);
  if (securityCommand !== null) {
    return runAgenCSecurityCli(securityCommand);
  }
  const updateCommand = parseAgenCUpdateCliArgs(argv);
  if (updateCommand !== null) {
    return runAgenCUpdateCli(updateCommand);
  }
  const gatewayCommand = parseAgenCGatewayCliArgs(argv);
  if (gatewayCommand !== null) {
    return runAgenCGatewayCli(gatewayCommand);
  }
  const budgetCommand = parseAgenCBudgetCliArgs(argv);
  if (budgetCommand !== null) {
    return runAgenCBudgetCli(budgetCommand);
  }
  const runCommand = parseAgenCRunCliArgs(argv);
  if (runCommand !== null) {
    return runAgenCRunCli(runCommand);
  }
  const providersCommand = parseAgenCProvidersCliArgs(argv);
  if (providersCommand !== null) {
    return runAgenCProvidersCli(providersCommand);
  }
  const configCommand = parseAgenCConfigCliArgs(argv);
  if (configCommand !== null) {
    return runAgenCConfigCli(configCommand);
  }
  const pluginCommand = parseAgenCPluginCliArgs(argv);
  if (pluginCommand !== null) {
    const pluginEnvironment = Object.freeze({ ...process.env });
    const pluginRuntimeOptions = resolveAgentRuntimeOptions(pluginEnvironment);
    return runAgenCPluginCli(pluginCommand, {
      agencHome: resolveAgencHome(pluginEnvironment),
      env: pluginEnvironment,
      pluginStorageRoot: pluginRuntimeOptions.pluginStorageRoot,
      sessionTempRoot: pluginRuntimeOptions.sessionTempRoot,
      workspaceRoot: process.cwd(),
    });
  }
  const skillsCommand = parseAgenCSkillsCliArgs(argv);
  if (skillsCommand !== null) {
    const skillsEnvironment = Object.freeze({ ...process.env });
    const skillsRuntimeOptions = resolveAgentRuntimeOptions(skillsEnvironment);
    const { runAgenCSkillsCli } = await import("../skills/skills-cli.js");
    return runAgenCSkillsCli(skillsCommand, {
      agencHome: resolveAgencHome(skillsEnvironment),
      env: skillsEnvironment,
      pluginStorageRoot: skillsRuntimeOptions.pluginStorageRoot,
      workspaceRoot: process.cwd(),
    });
  }
  const permissionsCommand = parseAgenCPermissionsCliArgs(argv);
  if (permissionsCommand !== null) {
    return runAgenCPermissionsCli(permissionsCommand);
  }
  const stateCommand = parseAgenCStateCliArgs(argv);
  if (stateCommand !== null) {
    return runAgenCStateCli(stateCommand, {
      recoveryMutations: createRecoveryMutationAdapter(),
    });
  }
  const trajectoriesCommand = parseAgenCTrajectoriesCliArgs(argv);
  if (trajectoriesCommand !== null) {
    const { runAgenCTrajectoriesCli } = await import("./trajectories-cli.js");
    return runAgenCTrajectoriesCli(trajectoriesCommand);
  }

  const startupShortCircuit = detectStartupShortCircuit(argv);
  if (startupShortCircuit !== null) {
    if (startupShortCircuit.kind === "error") {
      process.stderr.write(`agenc: ${startupShortCircuit.message}\n`);
      return 1;
    }
    process.stdout.write(`${startupShortCircuit.text}\n`);
    return 0;
  }
  return runDefaultAgenCCliRoute(process.argv);
}


async function runDefaultAgenCCliRoute(argv: readonly string[]): Promise<number> {
  // Taken before anything can spawn: the marker must not reach a daemon.
  const relaunchedVersion = process.env.AGENC_UPDATE_RELAUNCH === undefined
    ? null
    : (await loadUpdateRelaunchState()).takeUpdateRelaunchMarker(process.env);
  return runDefaultCliRoute(argv, {
    bootTUIEntry,
    resumeTUIEntry: relaunchedVersion === null
      ? resumeTUIEntry
      : (args, flags) => resumeTuiAfterUpdate(args, flags, relaunchedVersion),
    continueTUIEntry,
    oneShotCLI,
  });
}


/**
 * Detect whether this module is being invoked as the CLI entrypoint
 * (via `node dist/bin/agenc.js` or the `agenc` binary) rather than
 * imported by tests / other code. Only the direct-invocation path
 * drains the main loop and calls `process.exit()`.
 *
 * Tests import `main` explicitly and drive it with their own stubs;
 * they MUST NOT trigger the IIFE.
 *
 * Detection strategy: inspect `process.argv[1]` (Node fills this with
 * the resolved script path when the file is the direct entry point).
 * Works under both CJS and ESM emit from tsup without touching
 * `import.meta`, which is forbidden in the CJS output target.
 */

if (isDirectInvocation() && selectAgenCCliEntry() === "main") {
  void runCliProcessMain(main);
}
/** Compatibility entry retains the existing dependency-injection seam. */
export function oneShotCLI(userMessage: string | null = null, startupImages: readonly string[] = [],
  parsedStartupCliFlags?: StartupCliFlags, continueSession?: OneShotContinueSession): Promise<number> {
  return runDaemonOneShotCLI(userMessage, startupImages, parsedStartupCliFlags, continueSession, daemonCliDeps());
}
