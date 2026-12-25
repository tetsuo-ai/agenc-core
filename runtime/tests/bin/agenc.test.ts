/**
 * T9 integration seams for `bin/agenc.ts`:
 *   - slash-command short-circuit through the canonical dispatcher path
 *   - `system.agent.delegate` built-in tool
 *
 * T10 Group I integration seams:
 *   - I-47 between-turn config reload (`maybeReloadConfigBetweenTurns`)
 *   - AgenCConfig → SessionConfiguration bridge
 *   - Memory auto-save sidecar + per-turn attachments
 *   - System-prompt assembly with project instructions + memory
 *
 * End-to-end CLI invocation is out of scope here (requires a live
 * provider + rollout on disk). These tests cover the extracted units
 * that back the integration.
 */
import { notificationFromDaemonEvent } from "../../src/app-server/background-agent-runner/daemon-events.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as memoryPrompt from "../../src/memory/memdir.js";
import { VERSION } from "../../src/version.js";
import { appendFile, lstat, mkdtemp, readFile, rm, writeFile, mkdir, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalTmpdir } from "../helpers/canonical-temp-dir.js";

import { buildDelegateTool } from "./delegate-tool.js";
import {
  __resetActiveInkUnmountForTest,
  __setDaemonCliDepsForTest,
  __setActiveInkUnmountForTest,
  bootTUIEntry,
  exitOrResumeAfterTui,
  ResumeTuiOpenError,
  attachAgentTuiEntry,
  detectStartupShortCircuit,
  formatUnavailableCliCwdMessage,
  formatCliHelpText,
  installSignalHandlers,
  isUnavailableCliCwdError,
  main,
  maybeReloadConfigBetweenTurns,
  oneShotCLI,
  parsePrintModeGoal,
  oneShotFinalMessageRemainder,
  parseStreamJsonPrompt,
  prepareTurnRuntimeInputs,
  resolveCliCwdForStartup,
  resumeTUIEntry,
  runSingleTurn,
  sessionConfigurationFromAgenCConfig,
  setOneShotDeadlineBackstopForTests,
  shouldLoadMcpCliConfig,
  validateAgencHome,
  type ConfigReloadLatch,
} from "./agenc-main.js";
import { setPendingResumeSessionId, resetPendingResumeSessionIdForTestingOnly } from "../../src/tui/pending-resume.js";
import { ConfigStore } from "../config/store.js";
import { defaultConfig } from "../config/schema.js";
import {
  assembleSystemPrompt,
  resolveMemoryOnRequest,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
} from "../prompts/system-prompt.js";
import {
  clearSystemPromptSections,
  __systemPromptSectionCacheSize,
} from "../prompts/sections.js";
import type { Session } from "../session/session.js";
import { PermissionModeRegistry } from "../permissions/permission-mode.js";
import { createEmptyToolPermissionContext } from "../permissions/types.js";
import {
  isProjectTrustedSync,
  trustProjectSync,
} from "../permissions/trust/project-trust.js";
import { getProjectDir } from "../session/session-store.js";
import { classifyCLI } from "./route.js";
import { isBareMode } from "../utils/envUtils.js";
import {
  resolveAgentRuntimeOptions,
  resolveSessionTempRoot,
  runWithAgentRuntimeOptions,
  type AgentRuntimeOptions,
} from "../session/runtime-options.js";
import type { RunRuntimeSettingsSnapshot } from "../contracts/run-contracts.js";
import { AgenCDaemonResponseError } from "../app-server/agent-cli.js";

function stubSession() {
  return {
    eventLog: {},
    nextInternalSubId: () => "sub-1",
    services: { admissionRequired: false },
    conversationId: "conv-stub-1",
    config: {},
    sessionConfiguration: { cwd: process.cwd() },
  } as unknown as Session;
}

type MockProcess = Pick<NodeJS.Process, "once" | "on" | "removeListener">;

function createMockSignalProcess(): {
  proc: MockProcess;
  onceHandlers: Map<string, () => void>;
  onHandlers: Map<string, () => void>;
  removeListener: ReturnType<typeof vi.fn>;
} {
  const onceHandlers = new Map<string, () => void>();
  const onHandlers = new Map<string, () => void>();
  const removeListener = vi.fn();
  return {
    proc: {
      once: vi.fn((signal: string, handler: () => void) => {
        onceHandlers.set(signal, handler);
        return process;
      }) as MockProcess["once"],
      on: vi.fn((signal: string, handler: () => void) => {
        onHandlers.set(signal, handler);
        return process;
      }) as MockProcess["on"],
      removeListener: vi.fn((signal: string, handler: () => void) => {
        removeListener(signal, handler);
        return process;
      }) as MockProcess["removeListener"],
    },
    onceHandlers,
    onHandlers,
    removeListener,
  };
}

function trustWorkspaceForTest(agencHome: string, workspace: string): void {
  trustProjectSync({
    agencHome,
    cwd: workspace,
    env: process.env,
  });
}

function withRunSingleTurnRuntime<T>(operation: () => T): T {
  const runtimeOptions = resolveAgentRuntimeOptions(
    {},
    {
      pluginStorageRoot: join(
        canonicalTmpdir(),
        "agenc-run-single-turn-test-plugins",
      ),
    },
  );
  return runWithAgentRuntimeOptions(runtimeOptions, operation);
}

async function writeResumeRolloutForTest(
  cwd: string,
  conversationId: string,
  agencHome: string,
): Promise<string> {
  const sessionDir = join(
    getProjectDir(cwd, undefined, agencHome),
    "sessions",
    conversationId,
  );
  const rolloutPath = join(
    sessionDir,
    `rollout-2026-08-19T00-00-00-000Z-${conversationId}.jsonl`,
  );
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    rolloutPath,
    `${JSON.stringify({
      type: "session_meta",
      payload: {
        sessionId: conversationId,
        timestamp: "2026-08-19T00:00:00.000Z",
        cwd,
        originator: "agenc-cli",
        source: "interactive-root",
        agencVersion: VERSION,
        rolloutSchemaVersion: 3,
      },
    })}\n${JSON.stringify({
      type: "response_item",
      payload: { role: "user", content: "retained prompt" },
    })}\n`,
    "utf8",
  );
  return rolloutPath;
}

async function waitForValue<T>(
  label: string,
  read: () => T | null | undefined,
  timeoutMs = 1_000,
): Promise<T> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function installDaemonCliDepsForTest(
  options: {
    readonly agentId?: string;
    readonly sessionId?: string;
    readonly runtimeSessionId?: string;
    readonly cwd?: string;
    readonly roleWorkspaceCwd?: string;
    readonly oneShotEvents?: readonly unknown[];
    /**
     * Causality-faithful hook for tests that model the production daemon: the
     * runner does NOT emit a terminal status while a tool decision is pending.
     * Invoked when the one-shot client answers a `tool.deny`/`tool.approve`
     * request; use `emit` to deliver the follow-up (e.g. terminal) events that
     * the daemon would only produce once the suspended turn resumes.
     */
    readonly onToolDecision?: (info: {
      readonly method: "tool.deny" | "tool.approve";
      readonly requestId: string;
      readonly emit: (event: unknown) => void;
    }) => void;
    /**
     * Invoked when the one-shot client starts a turn with `message.stream`
     * (headless continue, or the compact_failed continuation). Use `emit` to
     * deliver the events the daemon would produce for that turn.
     */
    readonly onMessageStream?: (info: {
      readonly params: {
        readonly sessionId?: string;
        readonly content?: unknown;
        readonly streamId?: string;
        readonly clientMessageId?: string;
      };
      readonly emit: (event: unknown) => void;
    }) => void;
    /** The `terminal` a protocol 1.2 daemon returns with `message.stream`. */
    readonly messageStreamTerminal?: { readonly code: number; readonly message?: string };
    /** Answers `session.goal` (print-mode `/goal`). */
    readonly onSessionGoal?: (params: Record<string, unknown>) => unknown;
    readonly createConnectedTuiClientError?: Error;
    readonly liveAgent?: boolean;
    readonly liveAgentMetadata?: Readonly<Record<string, unknown>>;
    readonly liveSessionMetadata?: Readonly<Record<string, unknown>>;
    readonly liveAgentPath?: string;
    readonly runtimeOptions?: AgentRuntimeOptions;
    readonly runtimeSettings?: RunRuntimeSettingsSnapshot;
    readonly model?: string;
    readonly resumePromptAgentError?: Error;
    readonly requestErrors?: Partial<Record<string, Error | readonly Error[]>>;
    readonly mcpManager?: unknown;
    /** config.toml `light_mode` as the TUI context's loaded config reports it. */
    readonly lightModeConfig?: boolean;
  } = {},
): {
  readonly agentId: string;
  readonly sessionId: string;
  readonly runtimeSessionId: string;
  readonly requests: Array<{ method: string; params: unknown }>;
  readonly client: {
    request: ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    subscribeToSessionEvents: ReturnType<typeof vi.fn>;
    getConnectionState: ReturnType<typeof vi.fn>;
    subscribeToConnectionState: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  readonly startPromptAgent: ReturnType<typeof vi.fn>;
  readonly resumePromptAgent: ReturnType<typeof vi.fn>;
  readonly stopPromptAgent: ReturnType<typeof vi.fn>;
  readonly createConnectedTuiClient: ReturnType<typeof vi.fn>;
  readonly findAgentBySessionId: ReturnType<typeof vi.fn>;
  readonly createTuiContext: ReturnType<typeof vi.fn<(...args: any[]) => any>>;
  readonly ensureDaemonReady: ReturnType<typeof vi.fn>;
} {
  const agentId = options.agentId ?? "agent_test";
  const sessionId = options.sessionId ?? "session_test";
  const runtimeSessionId = options.runtimeSessionId ?? sessionId;
  const cwd = options.cwd ?? process.cwd();
  const roleWorkspaceCwd = options.roleWorkspaceCwd ?? cwd;
  let ownerRuntimeOptions =
    options.runtimeOptions ?? resolveAgentRuntimeOptions({});
  let ownerRuntimeSettings: RunRuntimeSettingsSnapshot =
    options.runtimeSettings ?? {
      permissionMode: "default",
      prePlanMode: null,
      autoModeActive: false,
      autoModeAvailable: true,
      bypassPermissionsModeAvailable: false,
      bypassPermissionsWorkspace: null,
      bypassPermissionsConsentWorkspace: null,
      model: options.model ?? "grok-4.3",
      provider: "grok",
      profile: null,
      reasoningEffort: null,
      modelVerbosity: null,
      serviceTier: null,
      hooksDisabled: false,
    };
  const requests: Array<{ method: string; params: unknown }> = [];
  const requestErrorQueues = new Map<string, Error[]>(
    Object.entries(options.requestErrors ?? {}).map(([method, error]) => [
      method,
      Array.isArray(error) ? [...error] : [error],
    ]),
  );
  let sessionEventEmit: ((event: unknown) => void) | null = null;
  const oneShotEvents =
    options.oneShotEvents ??
    ([
      {
        method: "event.message_chunk",
        params: {
          sessionId,
          eventId: "delta_test",
          agentId,
          delta: "daemon answer",
        },
      },
      {
        method: "event.agent_status",
        params: {
          sessionId,
          eventId: "complete_test",
          agentId,
          status: "idle",
          runStatus: "completed",
        },
      },
    ] satisfies readonly unknown[]);
  const agent = {
    agentId,
    ...(options.liveAgentPath !== undefined
      ? { agentPath: options.liveAgentPath }
      : {}),
    objective: "test objective",
    status: "running",
    createdAt: "2026-05-06T00:00:00.000Z",
    startedAt: "2026-05-06T00:00:00.100Z",
    lastActiveAt: "2026-05-06T00:00:00.100Z",
    cwd,
    activeSessionIds: [sessionId],
    metadata: options.liveAgentMetadata ?? {},
  };
  const client = {
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      requests.push({ method, params });
      const requestErrors = requestErrorQueues.get(method);
      const requestError = requestErrors?.shift();
      if (requestErrors !== undefined && requestErrors.length === 0) {
        requestErrorQueues.delete(method);
      }
      if (requestError !== undefined) throw requestError;
      if (method === "agent.create") {
        return {
          ...agent,
          objective:
            typeof params?.objective === "string"
              ? params.objective.trim()
              : agent.objective,
          sessionId,
        };
      }
      if (method === "agent.list") {
        return { agents: [agent] };
      }
      if (method === "agent.attach") {
        return {
          agentId,
          attachmentId: "attachment_test",
          sessionIds: [sessionId],
          runtimeOptions: ownerRuntimeOptions,
          runtimeSettings: ownerRuntimeSettings,
          runtimeSessionId,
          sessions: [
            {
              sessionId,
              agentId,
              metadata: options.liveSessionMetadata ?? {},
              status: "idle",
              createdAt: "2026-05-06T00:00:00.000Z",
              cwd,
              roleWorkspace: {
                id: roleWorkspaceCwd,
                cwd: roleWorkspaceCwd,
              },
            },
          ],
        };
      }
      if (method === "session.mcp.status") {
        return {
          sessionId:
            typeof params?.sessionId === "string"
              ? params.sessionId
              : sessionId,
          revision: 0,
          servers: [],
          tools: [],
        };
      }
      if (method === "session.snapshot") {
        return {
          sessionId:
            typeof params?.sessionId === "string"
              ? params.sessionId
              : sessionId,
          turnCount: 1,
          tokenUsage: {
            inputTokens: 10,
            outputTokens: 3,
            totalTokens: 13,
            costUsd: 0.001,
          },
        };
      }
      if (method === "session.transcript.v2") {
        return {
          schemaVersion: 2,
          sessionId,
          runId: runtimeSessionId,
          historyEpoch: "test_epoch",
          asOfSequence: 2,
          messages: [
            { messageId: "prior_user", commitEventId: "event:1", role: "user", text: "Earlier request", committedSequence: 1 },
            { messageId: "prior_assistant", commitEventId: "event:2", role: "assistant", text: "Earlier answer", committedSequence: 2 },
          ],
        };
      }
      if (method === "agent.stop") {
        return { agentId, stopped: true };
      }
      if (method === "tool.deny" || method === "tool.approve") {
        const requestId =
          typeof params?.requestId === "string" ? params.requestId : "";
        if (options.onToolDecision !== undefined && sessionEventEmit !== null) {
          const emit = sessionEventEmit;
          options.onToolDecision({
            method,
            requestId,
            emit: (event) => queueMicrotask(() => emit(event)),
          });
        }
        return {
          requestId,
          decision: method === "tool.deny" ? "denied" : "approved",
        };
      }
      if (method === "session.goal" && options.onSessionGoal !== undefined) {
        return options.onSessionGoal(params ?? {});
      }
      if (method === "message.stream") {
        options.onMessageStream?.({
          params: (params ?? {}) as {
            readonly sessionId?: string;
            readonly content?: unknown;
            readonly streamId?: string;
            readonly clientMessageId?: string;
          },
          emit: (event) => queueMicrotask(() => sessionEventEmit?.(event)),
        });
        return {
          messageId: "message_test",
          streamId:
            typeof params?.streamId === "string"
              ? params.streamId
              : "stream_test",
          acceptedAt: "2026-05-06T00:00:01.000Z",
          ...(options.messageStreamTerminal !== undefined
            ? { terminal: options.messageStreamTerminal }
            : {}),
        };
      }
      throw new Error(`unexpected daemon request: ${method}`);
    }),
    subscribeToSessionEvents: vi.fn(
      (targetSessionId: string, cb: (event: unknown) => void) => {
        if (targetSessionId === sessionId) {
          sessionEventEmit = cb;
          queueMicrotask(() => {
            for (const event of oneShotEvents) cb(event);
          });
        }
        return () => undefined;
      },
    ),
    getConnectionState: vi.fn(() => ({ status: "connected" })),
    subscribeToConnectionState: vi.fn(() => () => undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const startPromptAgent = vi.fn(
    async (params: {
      prompt: string;
      initialContent?: string | readonly unknown[];
      runtimeOptions?: AgentRuntimeOptions;
      model?: string;
      provider?: string;
      profile?: string;
      permissionMode?: RunRuntimeSettingsSnapshot["permissionMode"];
    }) => {
      if (params.runtimeOptions !== undefined) {
        ownerRuntimeOptions = params.runtimeOptions;
      }
      const permissionMode =
        params.permissionMode ?? ownerRuntimeSettings.permissionMode;
      const bypassTransitionCritical = permissionMode === "bypassPermissions";
      ownerRuntimeSettings = {
        ...ownerRuntimeSettings,
        permissionMode,
        prePlanMode: permissionMode === "plan" ? "default" : null,
        autoModeActive: permissionMode === "auto",
        autoModeAvailable: true,
        bypassPermissionsModeAvailable:
          bypassTransitionCritical ||
          ownerRuntimeSettings.bypassPermissionsModeAvailable,
        bypassPermissionsWorkspace: bypassTransitionCritical ? cwd : null,
        bypassPermissionsConsentWorkspace: bypassTransitionCritical
          ? cwd
          : ownerRuntimeSettings.bypassPermissionsConsentWorkspace,
        model: params.model ?? ownerRuntimeSettings.model,
        provider: params.provider ?? ownerRuntimeSettings.provider,
        profile: params.profile ?? ownerRuntimeSettings.profile,
      };
      return {
        ...agent,
        objective: params.prompt.trim(),
        sessionId,
      };
    },
  );
  const resumePromptAgent = vi.fn(
    async (params: {
      rolloutPath: string;
      sourceProof: { readonly dev: string; readonly ino: string };
      runtimeOptions?: AgentRuntimeOptions;
      model?: string;
      provider?: string;
      profile?: string;
      permissionMode?: RunRuntimeSettingsSnapshot["permissionMode"];
    }) => {
      if (options.resumePromptAgentError !== undefined) {
        throw options.resumePromptAgentError;
      }
      if (params.runtimeOptions !== undefined) {
        ownerRuntimeOptions = params.runtimeOptions;
      }
      const permissionMode =
        params.permissionMode ?? ownerRuntimeSettings.permissionMode;
      const bypassTransitionCritical = permissionMode === "bypassPermissions";
      ownerRuntimeSettings = {
        ...ownerRuntimeSettings,
        permissionMode,
        prePlanMode: permissionMode === "plan" ? "default" : null,
        autoModeActive: permissionMode === "auto",
        autoModeAvailable: true,
        bypassPermissionsModeAvailable:
          bypassTransitionCritical ||
          ownerRuntimeSettings.bypassPermissionsModeAvailable,
        bypassPermissionsWorkspace: bypassTransitionCritical ? cwd : null,
        bypassPermissionsConsentWorkspace: bypassTransitionCritical
          ? cwd
          : ownerRuntimeSettings.bypassPermissionsConsentWorkspace,
        model: params.model ?? ownerRuntimeSettings.model,
        provider: params.provider ?? ownerRuntimeSettings.provider,
        profile: params.profile ?? ownerRuntimeSettings.profile,
      };
      return {
        ...agent,
        agentPath: "/root",
        objective: `resume ${agentId}`,
        sessionId,
        metadata: {
          ...agent.metadata,
          agentPath: "/root",
          canonicalRolloutPath: params.rolloutPath,
          canonicalRolloutDev: params.sourceProof.dev,
          canonicalRolloutIno: params.sourceProof.ino,
        },
      };
    },
  );
  const stopPromptAgent = vi.fn(async () => undefined);
  const createConnectedTuiClient = vi.fn(async () => {
    if (options.createConnectedTuiClientError !== undefined) {
      throw options.createConnectedTuiClientError;
    }
    return client;
  });
  const findAgentBySessionId = vi.fn(
    async (_client, targetSessionId: string) =>
      options.liveAgent !== false && targetSessionId === sessionId
        ? agent
        : null,
  );
  const createTuiContext = vi.fn(
    async (params: {
      env?: NodeJS.ProcessEnv;
      cwd: string;
      roleWorkspace?: { readonly id: string; readonly cwd: string };
      conversationId: string;
      runtimeOptions: AgentRuntimeOptions;
      runtimeSettings?: RunRuntimeSettingsSnapshot;
    }) => {
      const abortController = new AbortController();
      const configStore = new ConfigStore({
        home: params.env?.AGENC_HOME ?? "/tmp/agenc-test-home",
        env: params.env ?? {},
        base: {
          ...defaultConfig(),
          model: options.model ?? "grok-4.3",
          model_provider: "grok",
          ...(options.lightModeConfig !== undefined
            ? { light_mode: options.lightModeConfig }
            : {}),
        },
      });
      const config = configStore.current();
      return {
        baseSession: {
          conversationId: params.conversationId,
          roleWorkspace: params.roleWorkspace,
          cwd: params.cwd,
          home: params.env?.HOME ?? "/tmp/agenc-test-user",
          sessionConfiguration: {
            ...sessionConfigurationFromAgenCConfig({
              config,
              workspaceRoot: params.cwd,
              model: config.model!,
            }),
            cwd: params.cwd,
            provider: { slug: "xai" },
          },
          services: {
            configStore,
            permissionModeRegistry: new PermissionModeRegistry(
              createEmptyToolPermissionContext(),
            ),
            ...(options.mcpManager !== undefined
              ? { mcpManager: options.mcpManager }
              : {}),
          },
          abortController,
          abortTerminal: (reason?: unknown) => {
            if (!abortController.signal.aborted) abortController.abort(reason);
          },
          flushEventLog: () => {},
          emit: () => {},
          nextInternalSubId: () => "daemon-test-sub",
          listMcpClients: () => [],
        },
        model: options.model ?? "grok-4.3",
        workspaceRoot: params.cwd,
      };
    },
  );
  const ensureDaemonReady = vi.fn(() => vi.fn().mockResolvedValue(undefined));
  __setDaemonCliDepsForTest({
    startPromptAgent: startPromptAgent as never,
    resumePromptAgent: resumePromptAgent as never,
    stopPromptAgent: stopPromptAgent as never,
    createConnectedTuiClient: createConnectedTuiClient as never,
    findAgentBySessionId: findAgentBySessionId as never,
    createTuiContext: createTuiContext as never,
    ensureDaemonReady: ensureDaemonReady as never,
  });
  return {
    agentId,
    sessionId,
    runtimeSessionId,
    requests,
    client,
    startPromptAgent,
    resumePromptAgent,
    stopPromptAgent,
    createConnectedTuiClient,
    findAgentBySessionId,
    createTuiContext,
    ensureDaemonReady,
  };
}

describe("buildDelegateTool — system.agent.delegate", () => {
  const LIVE = {
    agentId: "thread-1",
    agentPath: "/root/alpha",
    nickname: "alpha",
    role: { name: "default" },
  };

  it("exposes the T9 input schema", () => {
    const tool = buildDelegateTool({
      getSession: () => null,
      delegateFn: vi.fn(),
    });
    expect(tool.name).toBe("system.agent.delegate");
    const schema = tool.inputSchema as Record<string, unknown>;
    expect(schema.type).toBe("object");
    const props = schema.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining([
        "taskPrompt",
        "role",
        "isolation",
        "worktreeSlug",
        "runInBackground",
      ]),
    );
    const roleSchema = props.role as { type: string; enum?: string[] };
    expect(roleSchema.type).toBe("string");
    expect(roleSchema.enum).toBeUndefined();
  });

  it("rejects invocation with missing taskPrompt", async () => {
    const delegateSpy = vi.fn();
    const tool = buildDelegateTool({
      getSession: () => stubSession() as never,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({});
    expect(result.isError).toBe(true);
    expect(delegateSpy).not.toHaveBeenCalled();
    expect(result.content).toContain("taskPrompt");
  });

  it("rejects invocation before session is wired", async () => {
    const delegateSpy = vi.fn();
    const tool = buildDelegateTool({
      getSession: () => null,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({ taskPrompt: "x" });
    expect(result.isError).toBe(true);
    expect(delegateSpy).not.toHaveBeenCalled();
  });

  it("sync_completed maps to a tool result with finalMessage + toolCallCount", async () => {
    const delegateSpy = vi.fn().mockResolvedValue({
      kind: "sync_completed",
      thread: {
        threadId: "thread-1",
        live: LIVE,
      },
      result: {
        threadId: "thread-1",
        finalMessage: "done",
        durationMs: 42,
        outcome: "completed",
        toolCallCount: 3,
      },
    });
    const tool = buildDelegateTool({
      getSession: () => stubSession() as never,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({
      taskPrompt: "scan the repo",
      role: "scanner",
    });
    expect(delegateSpy).toHaveBeenCalledTimes(1);
    const args = delegateSpy.mock.calls[0]![0];
    expect(args.role).toBe("scanner");
    expect(args.taskPrompt).toBe("scan the repo");
    expect(args.parentPath).toBe("/root");
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content);
    expect(parsed.kind).toBe("sync_completed");
    expect(parsed.finalMessage).toBe("done");
    expect(parsed.toolCallCount).toBe(3);
    expect(parsed.agentPath).toBe("/root/alpha");
  });

  it("async_launched maps to a tool result carrying threadId + agentPath", async () => {
    const delegateSpy = vi.fn().mockResolvedValue({
      kind: "async_launched",
      thread: { threadId: "thread-2", live: { ...LIVE, agentId: "thread-2" } },
    });
    const tool = buildDelegateTool({
      getSession: () => stubSession() as never,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({
      taskPrompt: "long running",
      runInBackground: true,
    });
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content);
    expect(parsed.kind).toBe("async_launched");
    expect(parsed.threadId).toBe("thread-2");
    expect(parsed.agentPath).toBe("/root/alpha");
    const args = delegateSpy.mock.calls[0]![0];
    expect(args.runInBackground).toBe(true);
  });

  it("rejected maps to isError=true tool result with reason", async () => {
    const delegateSpy = vi.fn().mockResolvedValue({
      kind: "rejected",
      reason: "worktree setup failed: not a git repo",
    });
    const tool = buildDelegateTool({
      getSession: () => stubSession() as never,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({
      taskPrompt: "do work",
      isolation: "worktree",
      worktreeSlug: "feat-x",
    });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content);
    expect(parsed.kind).toBe("rejected");
    expect(parsed.error).toContain("worktree");
    const args = delegateSpy.mock.calls[0]![0];
    expect(args.isolation).toBe("worktree");
    expect(args.worktreeSlug).toBe("feat-x");
  });

  it("thrown errors are caught and surfaced as isError=true results", async () => {
    const delegateSpy = vi.fn().mockRejectedValue(new Error("boom"));
    const tool = buildDelegateTool({
      getSession: () => stubSession() as never,
      delegateFn: delegateSpy,
    });
    const result = await tool.execute({ taskPrompt: "x" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toBe("boom");
  });
});

// ─────────────────────────────────────────────────────────────────────
// T10 Group I — integration tests
// ─────────────────────────────────────────────────────────────────────

describe("sessionConfigurationFromAgenCConfig", () => {
  it("maps AgenCConfig approval_policy + sandbox_mode enums", () => {
    const cfg = {
      ...defaultConfig(),
      approval_policy: "never" as const,
      sandbox_mode: "read-only" as const,
    };
    const sc = sessionConfigurationFromAgenCConfig({
      config: cfg,
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.approvalPolicy.value).toBe("never");
    expect(sc.sandboxPolicy.value).toBe("read_only");
    expect(sc.cwd).toBe("/tmp/ws");
    expect(sc.collaborationMode.model).toBe("grok-4.3");
    expect(sc.sessionSource).toBe("cli_main");
    expect(sc.networkSandboxPolicy.enabled).toBe(false);
  });

  it("defaults to on_request + workspace_write when policy fields absent", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: { ...defaultConfig(), approval_policy: undefined },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    // defaultConfig provides "on-request" → "on_request"
    expect(sc.approvalPolicy.value).toBe("on_request");
    expect(sc.sandboxPolicy.value).toBe("workspace_write");
    expect(sc.fileSystemSandboxPolicy.allowWrite).toEqual(["/tmp/ws"]);
    expect(sc.networkSandboxPolicy.enabled).toBe(false);
  });

  it("enables network by default only for danger-full-access sessions", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: {
        ...defaultConfig(),
        sandbox_mode: "danger-full-access" as const,
      },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.sandboxPolicy.value).toBe("danger_full_access");
    expect(sc.networkSandboxPolicy.enabled).toBe(true);
  });

  it("applies canonical sandbox network and filesystem settings", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: {
        ...defaultConfig(),
        sandbox_mode: "workspace-write" as const,
        sandbox: {
          network_access: true,
          filesystem: {
            allowWrite: ["./cache", "/var/tmp/agenc"],
            denyWrite: ["./locked"],
            allowRead: ["./inputs"],
            denyRead: ["./secrets"],
          },
        },
      },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.networkSandboxPolicy.enabled).toBe(true);
    expect(sc.fileSystemSandboxPolicy.allowWrite).toEqual([
      "/tmp/ws",
      "/tmp/ws/cache",
      "/var/tmp/agenc",
    ]);
    expect(sc.fileSystemSandboxPolicy.denyWrite).toEqual(["/tmp/ws/locked"]);
    expect(sc.fileSystemSandboxPolicy.allowRead).toEqual(["/tmp/ws/inputs"]);
    expect(sc.fileSystemSandboxPolicy.denyRead).toEqual(["/tmp/ws/secrets"]);
  });

  it("on-failure → on_failure mapping", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: { ...defaultConfig(), approval_policy: "on-failure" as const },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.approvalPolicy.value).toBe("on_failure");
  });

  it("untrusted project trust overrides permissive approval config", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: { ...defaultConfig(), approval_policy: "never" as const },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
      projectTrust: "untrusted",
    });
    expect(sc.approvalPolicy.value).toBe("untrusted");
  });

  it("trusted project trust preserves explicit approval config", () => {
    const sc = sessionConfigurationFromAgenCConfig({
      config: { ...defaultConfig(), approval_policy: "never" as const },
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
      projectTrust: "trusted",
    });
    expect(sc.approvalPolicy.value).toBe("never");
  });

  it("propagates personality and reasoning_summary", () => {
    const cfg = {
      ...defaultConfig(),
      personality: "friendly" as const,
      reasoning_summary: "detailed" as const,
    };
    const sc = sessionConfigurationFromAgenCConfig({
      config: cfg,
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.personality).toBe("friendly");
    expect(sc.modelReasoningSummary).toBe("detailed");
  });

  it("leaves propagated fields undefined when config omits them", () => {
    const cfg = { ...defaultConfig() };
    // Confirm the bridge skips absent personality fields entirely.
    const override = {
      ...cfg,
      personality: undefined,
      reasoning_summary: undefined,
    } as typeof cfg;
    const sc = sessionConfigurationFromAgenCConfig({
      config: override,
      workspaceRoot: "/tmp/ws",
      model: "grok-4.3",
    });
    expect(sc.personality).toBeUndefined();
    expect(sc.modelReasoningSummary).toBeUndefined();
  });
});

describe("I-47: maybeReloadConfigBetweenTurns", () => {
  it("no-ops when the latch is not set", async () => {
    const store = new ConfigStore({ env: {} });
    const latch: ConfigReloadLatch = { requested: false };
    const clearCache = vi.fn();
    const result = await maybeReloadConfigBetweenTurns({
      latch,
      store,
      session: null,
      clearCache,
    });
    expect(result.reloaded).toBe(false);
    expect(clearCache).not.toHaveBeenCalled();
  });

  it("reloads + wipes section cache + clears latch when requested", async () => {
    const base = defaultConfig();
    const nextCfg = { ...base, model: "grok-4" };
    const loader = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(nextCfg);
    const store = new ConfigStore({
      env: {},
      loader: (opts) => loader(opts),
    });
    await store.reload(); // snapshot#1 = base
    const latch: ConfigReloadLatch = { requested: true };
    const clearCache = vi.fn();
    const result = await maybeReloadConfigBetweenTurns({
      latch,
      store,
      session: null,
      clearCache,
    });
    expect(result.reloaded).toBe(true);
    if (result.reloaded) {
      expect(result.previous.model).toBe("grok-4.6");
      expect(result.next.model).toBe("grok-4");
    }
    expect(latch.requested).toBe(false);
    expect(clearCache).toHaveBeenCalledTimes(1);
  });

  it("emits a session warning documenting the model transition", async () => {
    const base = defaultConfig();
    const nextCfg = { ...base, model: "grok-4" };
    const loader = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(nextCfg);
    const store = new ConfigStore({
      env: {},
      loader: (opts) => loader(opts),
    });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: true };
    const emit = vi.fn();
    const sessionStub = {
      emit,
      nextInternalSubId: () => "sub-x",
    } as unknown as Parameters<
      typeof maybeReloadConfigBetweenTurns
    >[0]["session"];
    await maybeReloadConfigBetweenTurns({
      latch,
      store,
      session: sessionStub,
      clearCache: () => {},
    });
    expect(emit).toHaveBeenCalledTimes(1);
    const arg = emit.mock.calls[0]![0];
    expect(arg.msg.type).toBe("warning");
    expect(arg.msg.payload.cause).toBe("config_reloaded");
    expect(arg.msg.payload.message).toMatch(/grok-4\.6/);
    expect(arg.msg.payload.message).toMatch(/grok-4/);
  });

  it("refreshes MCP before emitting the reload warning", async () => {
    const base = defaultConfig();
    const nextCfg = { ...base, model: "grok-4" };
    const loader = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(nextCfg);
    const store = new ConfigStore({
      env: {},
      loader: (opts) => loader(opts),
    });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: true };
    const emit = vi.fn();
    const refreshFromAuthority = vi.fn().mockResolvedValue({
      configuredServers: ["github"],
      requiredServers: ["github"],
    });
    const sessionStub = {
      emit,
      nextInternalSubId: () => "sub-x",
      services: { mcpManager: { refreshFromAuthority } },
    } as unknown as Parameters<
      typeof maybeReloadConfigBetweenTurns
    >[0]["session"];

    await maybeReloadConfigBetweenTurns({
      latch,
      store,
      session: sessionStub,
      clearCache: () => {},
    });

    expect(refreshFromAuthority).toHaveBeenCalledWith();
    expect(emit).toHaveBeenCalledTimes(1);
    const arg = emit.mock.calls[0]![0];
    expect(arg.msg.type).toBe("warning");
    expect(arg.msg.payload.message).toContain(
      "MCP refreshed (1 configured, 1 required)",
    );
  });

  it("emits and propagates MCP refresh failures", async () => {
    const base = defaultConfig();
    const nextCfg = { ...base, model: "grok-4" };
    const loader = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(nextCfg);
    const store = new ConfigStore({
      env: {},
      loader: (opts) => loader(opts),
    });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: true };
    const emit = vi.fn();
    const refreshFromAuthority = vi
      .fn()
      .mockRejectedValue(new Error("required server missing"));
    const sessionStub = {
      emit,
      nextInternalSubId: () => "sub-x",
      services: { mcpManager: { refreshFromAuthority } },
    } as unknown as Parameters<
      typeof maybeReloadConfigBetweenTurns
    >[0]["session"];

    await expect(
      maybeReloadConfigBetweenTurns({
        latch,
        store,
        session: sessionStub,
        clearCache: () => {},
      }),
    ).rejects.toThrow(/required server missing/);

    expect(latch.requested).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
    const arg = emit.mock.calls[0]![0];
    expect(arg.msg.type).toBe("error");
    expect(arg.msg.payload.cause).toBe("mcp_config_refresh_failed");
  });

  it("uses clearSystemPromptSections by default", async () => {
    // Seed the module cache, then verify reload drains it.
    const base = defaultConfig();
    const store = new ConfigStore({
      env: {},
      loader: async () => base,
    });
    await store.reload();
    await assembleSystemPrompt({
      session: {} as never,
      ctx: {
        config: base,
        configSnapshot: base,
        cwd: "/tmp",
        modelInfo: { slug: "grok-4.3" },
        sandboxPolicy: { value: "workspace_write" },
        networkSandboxPolicy: {
          allowlist: [],
          denylist: [],
          allowManagedDomainsOnly: false,
          enabled: false,
        },
      } as never,
    });
    expect(__systemPromptSectionCacheSize()).toBeGreaterThan(0);
    const latch: ConfigReloadLatch = { requested: true };
    await maybeReloadConfigBetweenTurns({
      latch,
      store,
      session: null,
    });
    expect(__systemPromptSectionCacheSize()).toBe(0);
    clearSystemPromptSections();
  });
});

// ─────────────────────────────────────────────────────────────────────
// Memory + system-prompt integration
// ─────────────────────────────────────────────────────────────────────

afterEach(async () => {
  __setDaemonCliDepsForTest(null);
  vi.restoreAllMocks();
  __resetActiveInkUnmountForTest();
  clearSystemPromptSections();
});

describe("validateAgencHome", () => {
  it("prefers a non-empty AGENC_HOME and creates the directory", async () => {
    const base = await mkdtemp(join(canonicalTmpdir(), "agenc-home-explicit-"));
    const explicitHome = join(base, "custom-home");
    try {
      expect(
        validateAgencHome({
          AGENC_HOME: explicitHome,
          HOME: "/ignored",
        } as NodeJS.ProcessEnv),
      ).toBe(explicitHome);
      await writeFile(join(explicitHome, "probe.txt"), "ok", "utf8");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("falls back to $HOME/.agenc when AGENC_HOME is unset or empty", async () => {
    const homeRoot = await mkdtemp(join(canonicalTmpdir(), "agenc-home-fallback-"));
    const expectedHome = join(homeRoot, ".agenc");
    try {
      expect(validateAgencHome({ HOME: homeRoot } as NodeJS.ProcessEnv)).toBe(
        expectedHome,
      );
      expect(
        validateAgencHome({
          AGENC_HOME: "",
          HOME: homeRoot,
        } as NodeJS.ProcessEnv),
      ).toBe(expectedHome);
      await writeFile(join(expectedHome, "probe.txt"), "ok", "utf8");
    } finally {
      await rm(homeRoot, { recursive: true, force: true });
    }
  });

  it("throws a clear error when HOME and AGENC_HOME are both unset", () => {
    expect(() => validateAgencHome({})).toThrow(
      /HOME unset and AGENC_HOME unset/,
    );
  });

  it("wraps EACCES and EROFS as actionable writable-dir failures", () => {
    for (const code of ["EACCES", "EROFS"] as const) {
      expect(() =>
        validateAgencHome(
          { AGENC_HOME: "/tmp/agenc-home" } as NodeJS.ProcessEnv,
          (() => {
            const err = new Error(`${code} failure`) as NodeJS.ErrnoException;
            err.code = code;
            throw err;
          }) as typeof import("node:fs").mkdirSync,
        ),
      ).toThrow(new RegExp(`not writable \\(${code}\\)`));
    }
  });
});

describe("resolveCliCwdForStartup", () => {
  it("uses AGENC_WORKSPACE when the shell directory is unavailable", () => {
    const result = resolveCliCwdForStartup(
      { AGENC_WORKSPACE: "/tmp/agenc-workspace" },
      {
        cwdFn: () => {
          throw Object.assign(
            new Error("ENOENT: no such file or directory, uv_cwd"),
            {
              syscall: "uv_cwd",
            },
          );
        },
      },
    );

    expect(result).toEqual({ ok: true, cwd: "/tmp/agenc-workspace" });
  });

  it("resolves a relative AGENC_WORKSPACE against the startup cwd", () => {
    const result = resolveCliCwdForStartup(
      { AGENC_WORKSPACE: "nested/workspace" },
      { cwdFn: () => "/tmp/agenc-parent" },
    );

    expect(result).toEqual({
      ok: true,
      cwd: "/tmp/agenc-parent/nested/workspace",
    });
  });

  it("rejects a relative AGENC_WORKSPACE when the startup cwd is unavailable", () => {
    const result = resolveCliCwdForStartup(
      { AGENC_WORKSPACE: "nested/workspace" },
      {
        cwdFn: () => {
          throw Object.assign(
            new Error("ENOENT: no such file or directory, uv_cwd"),
            {
              syscall: "uv_cwd",
            },
          );
        },
      },
    );

    expect(result).toEqual({
      ok: false,
      message:
        "AGENC_WORKSPACE must be absolute when the current working directory is unavailable.",
    });
  });

  it("returns the concise deleted-directory message when no workspace is configured", () => {
    const result = resolveCliCwdForStartup(
      {},
      {
        cwdFn: () => {
          throw Object.assign(
            new Error("ENOENT: no such file or directory, uv_cwd"),
            {
              syscall: "uv_cwd",
            },
          );
        },
      },
    );

    expect(result).toEqual({
      ok: false,
      message: formatUnavailableCliCwdMessage(),
    });
  });

  it("recognizes raw Node uv_cwd errors for the direct-invocation fallback", () => {
    const error = Object.assign(
      new Error("ENOENT: no such file or directory, uv_cwd"),
      { syscall: "uv_cwd" },
    );

    expect(isUnavailableCliCwdError(error)).toBe(true);
  });
});

describe("installSignalHandlers", () => {
  it("SIGTERM unmounts Ink before aborting the terminal", () => {
    const { proc, onceHandlers } = createMockSignalProcess();
    const abortTerminal = vi.fn();
    const unmount = vi.fn();
    __setActiveInkUnmountForTest(unmount);

    installSignalHandlers(
      () =>
        ({
          abortTerminal,
        }) as never,
      { requested: false },
      proc,
    );

    onceHandlers.get("SIGTERM")!();
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(abortTerminal).toHaveBeenCalledWith("signal_received");
    expect(unmount.mock.invocationCallOrder[0]).toBeLessThan(
      abortTerminal.mock.invocationCallOrder[0]!,
    );
  });

  it("SIGHUP unmounts Ink before marking stdin_lost", () => {
    const { proc, onceHandlers } = createMockSignalProcess();
    const abortTerminal = vi.fn();
    const unmount = vi.fn();
    __setActiveInkUnmountForTest(unmount);

    installSignalHandlers(
      () =>
        ({
          abortTerminal,
        }) as never,
      { requested: false },
      proc,
    );

    onceHandlers.get("SIGHUP")!();
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(abortTerminal).toHaveBeenCalledWith("stdin_lost");
    expect(unmount.mock.invocationCallOrder[0]).toBeLessThan(
      abortTerminal.mock.invocationCallOrder[0]!,
    );
  });

  it("SIGUSR1 latches config reload and emits the documented warning", () => {
    const { proc, onHandlers } = createMockSignalProcess();
    const emit = vi.fn();
    const latch: ConfigReloadLatch = { requested: false };

    installSignalHandlers(
      () =>
        ({
          emit,
        }) as never,
      latch,
      proc,
    );

    onHandlers.get("SIGUSR1")!();
    expect(latch.requested).toBe(true);
    expect(emit).toHaveBeenCalledWith({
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

  it("SIGUSR2 emits the documented state-dump warning", () => {
    const { proc, onHandlers } = createMockSignalProcess();
    const emit = vi.fn();

    installSignalHandlers(
      () =>
        ({
          emit,
        }) as never,
      { requested: false },
      proc,
    );

    onHandlers.get("SIGUSR2")!();
    expect(emit).toHaveBeenCalledWith({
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
});

describe("system-prompt assembly: project instructions + memory", () => {
  it("includes project instructions + memory in the assembled dynamic tail", async () => {
    const cfg = defaultConfig();
    const assembled = await assembleSystemPrompt({
      session: {} as never,
      ctx: {
        config: cfg,
        configSnapshot: cfg,
        cwd: "/tmp",
        modelInfo: { slug: "grok-4.3" },
        sandboxPolicy: { value: "workspace_write" },
        networkSandboxPolicy: {
          allowlist: [],
          denylist: [],
          allowManagedDomainsOnly: false,
          enabled: false,
        },
      } as never,
      projectInstructions: "## project\n\nFollow repo AGENC.md guidance.",
      memoryPrompt: "# Memory\n\nCurrent memory guidance.",
    });
    expect(assembled.text).toContain(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
    expect(assembled.text).toMatch(/project/);
    expect(assembled.text).toMatch(/Current memory guidance/);
  });
});

describe("ConfigStore integration shape", () => {
  it("constructs from empty env + defaults and current() is frozen", async () => {
    const home = await mkdtemp(join(canonicalTmpdir(), "agenc-config-empty-"));
    try {
      const store = new ConfigStore({ home, env: {} });
      await store.reload();
      const cur = store.current();
      expect(cur.model).toBe("grok-4.6");
      // AgenCConfig is deep-frozen — direct writes should throw in strict.
      expect(Object.isFrozen(cur)).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("applyEnvOverrides promotes AGENC_MODEL over TOML", async () => {
    const home = await mkdtemp(join(canonicalTmpdir(), "agenc-config-env-"));
    try {
      const store = new ConfigStore({
        home,
        env: { AGENC_MODEL: "grok-4" } as NodeJS.ProcessEnv,
      });
      await store.reload();
      expect(store.current().model).toBe("grok-4");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("prepareTurnRuntimeInputs", () => {
  it("reloads MCP instructions while leaving workspace instructions to Session.runTurn", async () => {
    const repoRoot = await mkdtemp(join(canonicalTmpdir(), "agenc-turn-inputs-"));
    const nested = join(repoRoot, "pkg");
    const home = join(repoRoot, "session-home");
    // The session's global memory index, with content: an interactive session
    // whose memory is empty gets the rules on request instead (next test).
    const memoryDir = join(home, "memory");
    const memoryMdPath = join(memoryDir, "MEMORY.md");
    await mkdir(nested, { recursive: true });
    await mkdir(memoryDir, { recursive: true });
    await writeFile(join(repoRoot, "package.json"), "{}", "utf8");
    await writeFile(join(repoRoot, "AGENC.md"), "PROJECT-ONE", "utf8");
    await writeFile(memoryMdPath, "MEMORY-ONE\n", "utf8");

    let instructionText = "MCP-ONE";
    const store = new ConfigStore({ home, cwd: nested, env: { HOME: repoRoot, AGENC_HOME: home } });
    await store.reload();
    const load = vi.spyOn(memoryPrompt, "loadMemoryPrompt");
    onTestFinished(() => load.mockRestore());
    const session = {
      services: {
        configStore: store,
        runtimeOptions: { simpleMode: false, remoteMode: false },
        mcpManager: {
          effectiveServers: vi.fn(
            async () =>
              new Map([
                [
                  "alpha",
                  { enabled: true, instructions: instructionText } as unknown,
                ],
              ]),
          ),
        },
      },
    } as unknown as Session;
    const first = await prepareTurnRuntimeInputs({
      session,
      configStore: store,
      workspaceRoot: nested,
      memoryDir,
      memoryMdPath,
      registry: { tools: [{ name: "bash" }] },
    });
    expect(first).not.toHaveProperty("projectInstructions");
    // Auto memory is on by default and this memory has content: the cacheable
    // instructions and the per-session directory block both come out of the
    // turn inputs.
    expect(first.memoryInstructionsText).toContain("# auto memory");
    expect(first.memoryPromptText).toContain("# Memory directories");
    expect(first.memoryPromptText).toContain(join(home, "memory"));
    // Presentation identity is separate from the shell environment for paths.
    // This fixture has no captured provider environment, so it uses the default.
    expect(load).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: nested, configStore: store }),
      undefined,
    );
    expect(first.mcpServers).toEqual([
      { name: "alpha", instructions: "MCP-ONE" },
    ]);

    await writeFile(join(repoRoot, "AGENC.md"), "PROJECT-TWO", "utf8");
    await writeFile(memoryMdPath, "MEMORY-TWO\n", "utf8");
    instructionText = "MCP-TWO";

    const second = await prepareTurnRuntimeInputs({
      session,
      configStore: store,
      workspaceRoot: nested,
      memoryDir,
      memoryMdPath,
      registry: { tools: [{ name: "bash" }] },
    });
    expect(second).not.toHaveProperty("projectInstructions");
    expect(second.memoryInstructionsText).toContain("# auto memory");
    expect(second.memoryPromptText).toContain("# Memory directories");
    expect(second.memoryPromptText).toContain(join(home, "memory"));
    expect(second.mcpServers).toEqual([
      { name: "alpha", instructions: "MCP-TWO" },
    ]);

    await rm(repoRoot, { recursive: true, force: true });
  });

  it("leaves the memory rules to the on-request reminder while an interactive session's memory is empty", async () => {
    const repoRoot = await mkdtemp(join(canonicalTmpdir(), "agenc-turn-inputs-empty-"));
    onTestFinished(() => rm(repoRoot, { recursive: true, force: true }));
    const nested = join(repoRoot, "pkg");
    const home = join(repoRoot, "session-home");
    await mkdir(nested, { recursive: true });
    await writeFile(join(repoRoot, "package.json"), "{}", "utf8");
    const store = new ConfigStore({ home, cwd: nested, env: { HOME: repoRoot, AGENC_HOME: home } });
    await store.reload();
    const sessionWith = (runtimeOptions: Record<string, unknown>) => ({
      services: {
        configStore: store,
        runtimeOptions,
        mcpManager: { effectiveServers: vi.fn(async () => new Map()) },
      },
    } as unknown as Session);
    const inputsOf = (session: Session) => prepareTurnRuntimeInputs({
      session,
      configStore: store,
      workspaceRoot: nested,
      memoryDir: join(home, "memory"),
      memoryMdPath: join(home, "memory", "MEMORY.md"),
      registry: { tools: [{ name: "bash" }] },
    });

    // The fixed prefix leaves both halves out; the reminder carries the same
    // rules and the session's directories with the first message about memory.
    const interactive = sessionWith({ simpleMode: false, remoteMode: false });
    const inputs = await inputsOf(interactive);
    expect(inputs.memoryInstructionsText).toBe("");
    expect(inputs.memoryPromptText).toBe("");
    const onRequest = await resolveMemoryOnRequest(interactive, nested);
    expect(onRequest).toContain("# auto memory");
    expect(onRequest).toContain("# Memory directories");
    expect(onRequest).toContain(join(home, "memory"));

    // A run without a human keeps the rules in its prompt.
    const unattended = await inputsOf(sessionWith({ simpleMode: false, remoteMode: false, nonInteractive: true }));
    expect(unattended.memoryInstructionsText).toContain("# auto memory");
    expect(unattended.memoryPromptText).toContain(join(home, "memory"));
  });
});

describe("runSingleTurn seam (R1 multi-turn future-proofing)", () => {
  it("invokes maybeReloadConfigBetweenTurns exactly once per call", async () => {
    const reloadConfigFn = vi.fn().mockResolvedValue({ reloaded: false });
    const assembleSystemPromptFn = vi.fn().mockResolvedValue({ text: "SYS" });
    async function* fakeRunTurn(
      ..._args: Parameters<NonNullable<Parameters<typeof runSingleTurn>[0]["runTurnFn"]>>
    ): AsyncGenerator<unknown, unknown> {
      // empty — terminate immediately
      return { reason: "completed" };
    }
    const runTurnFn = vi.fn(fakeRunTurn);

    const store = new ConfigStore({ env: {} });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: false };
    const session = { emit: vi.fn() } as never;
    const ctx = {} as never;

    const iter = runSingleTurn({
      session,
      ctx,
      input: "hi",
      userStopGenerationToRelease: 7,
      configStore: store,
      configReloadLatch: latch,
      memoryPromptText: "",
      allMemories: [],
      enabledToolNames: new Set<string>(),
      mcpServers: [],
      provider: "grok",
      reloadConfigFn: reloadConfigFn as never,
      assembleSystemPromptFn: assembleSystemPromptFn as never,
      runTurnFn: runTurnFn as never,
    });
    // Drain the generator.
    // eslint-disable-next-line no-constant-condition
    await withRunSingleTurnRuntime(async () => {
      while (true) {
        const step = await iter.next();
        if (step.done) break;
      }
    });
    expect(reloadConfigFn).toHaveBeenCalledTimes(1);
    expect(assembleSystemPromptFn).toHaveBeenCalledTimes(1);
    expect(runTurnFn).toHaveBeenCalledTimes(1);
    // runTurn must receive the assembled system prompt through opts.
    const rtCall = runTurnFn.mock.calls[0]!;
    expect(rtCall[3]!.systemPrompt!.length).toBeGreaterThan(0);
    expect(rtCall[3]!.userStopGenerationToRelease).toBe(7);
  });

  it("calls reload again when invoked a second time (multi-turn loop compat)", async () => {
    const reloadConfigFn = vi.fn().mockResolvedValue({ reloaded: false });
    const assembleSystemPromptFn = vi.fn().mockResolvedValue({ text: "SYS" });
    async function* fakeRunTurn(): AsyncGenerator<unknown, unknown> {
      return { reason: "completed" };
    }
    const runTurnFn = vi.fn(fakeRunTurn);
    const store = new ConfigStore({ env: {} });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: false };

    await withRunSingleTurnRuntime(async () => {
      for (let i = 0; i < 3; i++) {
        const iter = runSingleTurn({
          session: { emit: vi.fn() } as never,
          ctx: {} as never,
          input: `t${i}`,
          configStore: store,
          configReloadLatch: latch,
          memoryPromptText: "",
          allMemories: [],
          enabledToolNames: new Set<string>(),
          mcpServers: [],
          provider: "grok",
          reloadConfigFn: reloadConfigFn as never,
          assembleSystemPromptFn: assembleSystemPromptFn as never,
          runTurnFn: runTurnFn as never,
        });
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const step = await iter.next();
          if (step.done) break;
        }
      }
    });
    expect(reloadConfigFn).toHaveBeenCalledTimes(3);
    expect(runTurnFn).toHaveBeenCalledTimes(3);
  });

  it("reloads non-workspace prompt inputs on each call", async () => {
    const loadTurnInputsFn = vi
      .fn()
      .mockResolvedValueOnce({
        memoryPromptText: "MEMORY-ONE",
        allMemories: [],
        enabledToolNames: new Set<string>(),
        mcpServers: [{ name: "alpha", instructions: "ALPHA" }],
      })
      .mockResolvedValueOnce({
        memoryPromptText: "MEMORY-TWO",
        allMemories: [],
        enabledToolNames: new Set<string>(),
        mcpServers: [{ name: "beta", instructions: "BETA" }],
      });
    const prompts: string[] = [];
    async function* fakeRunTurn(
      _session: unknown,
      _ctx: unknown,
      _input: unknown,
      opts: { readonly systemPrompt: string },
    ): AsyncGenerator<unknown, unknown> {
      prompts.push(opts.systemPrompt);
      return { reason: "completed" };
    }

    const store = new ConfigStore({ env: {} });
    await store.reload();
    const cfg = defaultConfig();
    const ctx = {
      config: cfg,
      configSnapshot: cfg,
      cwd: "/tmp",
      modelInfo: { slug: cfg.model },
      sandboxPolicy: { value: "workspace_write" },
      networkSandboxPolicy: {
        allowlist: [],
        denylist: [],
        allowManagedDomainsOnly: false,
        enabled: false,
      },
    } as never;

    await withRunSingleTurnRuntime(async () => {
      for (let i = 0; i < 2; i++) {
        const iter = runSingleTurn({
          session: { emit: vi.fn() } as never,
          ctx,
          input: `t${i}`,
          configStore: store,
          configReloadLatch: { requested: false },
          loadTurnInputsFn: loadTurnInputsFn as never,
          provider: "grok",
          reloadConfigFn: (async () => ({ reloaded: false })) as never,
          runTurnFn: fakeRunTurn as never,
        });
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const step = await iter.next();
          if (step.done) break;
        }
      }
    });

    expect(loadTurnInputsFn).toHaveBeenCalledTimes(2);
    expect(prompts[0]).not.toContain("PROJECT-ONE");
    expect(prompts[0]).toContain("MEMORY-ONE");
    expect(prompts[0]).toContain('<mcp_server_instructions server="alpha"');
    expect(prompts[1]).not.toContain("PROJECT-TWO");
    expect(prompts[1]).toContain("MEMORY-TWO");
    expect(prompts[1]).toContain('<mcp_server_instructions server="beta"');
    expect(prompts[1]).not.toContain("MEMORY-ONE");
    expect(prompts[1]).not.toContain("## alpha");
  });

  it("forwards every event yielded by runTurn", async () => {
    const events = [
      { type: "turn_start", turnIndex: 0 },
      { type: "assistant_text", content: "hello" },
    ];
    async function* fakeRunTurn(): AsyncGenerator<unknown, unknown> {
      for (const e of events) yield e;
      return { reason: "completed" };
    }
    const runTurnFn = vi.fn(fakeRunTurn);
    const store = new ConfigStore({ env: {} });
    await store.reload();
    const latch: ConfigReloadLatch = { requested: false };
    const collected: unknown[] = [];
    const iter = runSingleTurn({
      session: { emit: vi.fn() } as never,
      ctx: {} as never,
      input: "hi",
      configStore: store,
      configReloadLatch: latch,
      memoryPromptText: "",
      allMemories: [],
      enabledToolNames: new Set<string>(),
      mcpServers: [],
      provider: "grok",
      reloadConfigFn: (async () => ({ reloaded: false })) as never,
      assembleSystemPromptFn: (async () => ({ text: "SYS" })) as never,
      runTurnFn: runTurnFn as never,
    });
    await withRunSingleTurnRuntime(async () => {
      for await (const ev of iter) collected.push(ev);
    });
    expect(collected).toEqual(events);
  });
});

// ─────────────────────────────────────────────────────────────────────
// T10 A+ Fix-alpha - main() smoke test
// ─────────────────────────────────────────────────────────────────────

/**
 * Isolated home + trusted cwd + captured stdio for a one-shot run. The env is
 * restored and the temp dirs removed however the body ends; `run` races the
 * body against a bounded timeout so a hang fails instead of stalling the suite.
 */
async function withOneShotTestEnvironment<T>(
  prefix: string,
  body: (env: {
    readonly cwd: string;
    readonly run: <R>(start: () => Promise<R>, timeoutMs: number) => Promise<R | "timeout">;
    readonly stdout: () => string;
    readonly stderr: () => string;
  }) => Promise<T>,
): Promise<T> {
  const tmpHome = await mkdtemp(join(canonicalTmpdir(), `${prefix}home-`));
  const tmpCwd = await mkdtemp(join(canonicalTmpdir(), `${prefix}cwd-`));
  const prevEnv = { ...process.env };
  Object.assign(process.env, {
    AGENC_HOME: tmpHome,
    AGENC_WORKSPACE: tmpCwd,
    AGENC_PROVIDER: "openai",
    OPENAI_API_KEY: "stub-openai-key-for-test",
    AGENC_CLI_ENTRY_DISABLE: "1",
  });
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const captured = (spy: typeof stdoutSpy) => () =>
    spy.mock.calls.map(([chunk]) => String(chunk)).join("");
  try {
    trustWorkspaceForTest(tmpHome, tmpCwd);
    return await body({
      cwd: tmpCwd,
      run: (start, timeoutMs) =>
        Promise.race([
          start(),
          new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
        ]),
      stdout: captured(stdoutSpy),
      stderr: captured(stderrSpy),
    });
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
    await rm(tmpHome, { recursive: true, force: true });
    await rm(tmpCwd, { recursive: true, force: true });
  }
}

function completionWarningOneShotFixture(includeExhaustion: boolean) {
  const agentId = "agent_gate";
  const sessionId = "session_gate";
  const turnId = "turn_gate";
  const warningMessage = "completion gate exhausted after 2 rounds; the final answer was not verified";
  const transcript = (
    id: string,
    type: string,
    payload: Record<string, unknown>,
    scope: { sessionId?: string; turnId?: string } = {},
  ) => ({
    method: "event.session_event",
    params: {
      sessionId, agentId, turnId, eventId: id, ...scope,
      event: { id, type, payload },
    },
  });
  const warning = transcript("gate-warning", "warning", {
    cause: "completion_gate_exhausted", message: warningMessage,
  });
  const { turnId: _warningTurnId, ...unscopedWarningParams } = warning.params;
  const events = [
    transcript("started", "turn_started", { turnId }),
    transcript("unrelated", "warning", { cause: "skill_listing_truncated", message: "unrelated warning" }),
    transcript("gate-warning", "warning", { cause: "completion_gate_exhausted", message: "another session" }, { sessionId: "other-session" }),
    transcript("gate-warning", "warning", { cause: "completion_gate_exhausted", message: "another turn" }, { turnId: "old-turn" }),
    { ...warning, params: unscopedWarningParams },
    transcript("conflicting", "warning", { cause: "completion_gate_exhausted", message: "conflicting turn", turnId: "old-turn" }),
    ...(includeExhaustion ? [
      warning,
      // Replay retains the canonical identity even if the producer sub-id differs.
      { ...warning, params: { ...warning.params, event: { ...warning.params.event, id: "replayed-producer" } } },
      // A distinct canonical event may reuse the same producer sub-id.
      { ...warning, params: { ...warning.params, eventId: "second-warning" } },
    ] : []),
    transcript("answer", "agent_message", { message: "final answer" }),
    transcript("completed", "turn_complete", { turnId, lastAgentMessage: "final answer" }),
  ];
  return { agentId, sessionId, warning, warningMessage, events };
}

describe("main() smoke", () => {
  it("loads mcp serve config only when the route needs configured defaults", () => {
    expect(shouldLoadMcpCliConfig(["mcp"])).toBe(false);
    expect(shouldLoadMcpCliConfig(["mcp", "list"])).toBe(false);
    expect(shouldLoadMcpCliConfig(["mcp", "serve", "--help"])).toBe(false);
    expect(shouldLoadMcpCliConfig(["mcp", "serve"])).toBe(true);
    expect(shouldLoadMcpCliConfig(["mcp", "serve", "--transport", "sse"])).toBe(
      true,
    );
    expect(shouldLoadMcpCliConfig(["mcp", "serve", "--transport=sse"])).toBe(
      true,
    );
    expect(
      shouldLoadMcpCliConfig(["mcp", "serve", "--transport", "stdio"]),
    ).toBe(false);
    expect(shouldLoadMcpCliConfig(["mcp", "serve", "--transport=stdio"])).toBe(
      false,
    );
    expect(
      shouldLoadMcpCliConfig([
        "mcp",
        "serve",
        "--transport",
        "sse",
        "--transport",
        "stdio",
      ]),
    ).toBe(false);
    expect(
      shouldLoadMcpCliConfig([
        "mcp",
        "serve",
        "--transport",
        "sse",
        "--bad-arg",
      ]),
    ).toBe(false);
    expect(shouldLoadMcpCliConfig(["mcp", "serve", "--bad-arg"])).toBe(false);
  });

  it("main() short-circuits --help before TUI/CLI routing", async () => {
    const prevArgv = [...process.argv];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    process.argv = ["/usr/bin/node", "/opt/agenc/bin/agenc.js", "--help"];

    try {
      const code = await main();
      expect(code).toBe(0);
      expect(
        stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toContain(formatCliHelpText());
      expect(stderrSpy).not.toHaveBeenCalled();
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  it("main() short-circuits --version before TUI/CLI routing", async () => {
    const prevArgv = [...process.argv];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    process.argv = ["/usr/bin/node", "/opt/agenc/bin/agenc.js", "--version"];

    try {
      const code = await main();
      expect(code).toBe(0);
      expect(
        stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toContain(`agenc ${VERSION}`);
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
    }
  });

  it("startup --image no longer short-circuits before routing", () => {
    expect(
      detectStartupShortCircuit(["--image", "/tmp/example.png", "describe"]),
    ).toBeNull();
  });

  it("oneShotCLI starts a daemon prompt agent for slash-looking input that is not a local command", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-slash-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-slash-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_ALLOW_UNTRUSTED_HOOKS = "true";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_slash",
      sessionId: "session_slash",
      cwd: tmpCwd,
      oneShotEvents: [
        [],
        { method: "event.message_chunk", params: [] },
        {
          method: "event.message_chunk",
          params: {
            sessionId: "session_slash",
            eventId: "delta_test",
            agentId: "agent_slash",
            delta: "daemon answer",
          },
        },
        {
          method: "event.agent_status",
          params: {
            sessionId: "session_slash",
            eventId: "complete_test",
            agentId: "agent_slash",
            status: "idle",
            runStatus: "completed",
          },
        },
      ],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await oneShotCLI("/release-check\nextra");
      expect(code).toBe(0);
      expect(daemon.requests[0]).toEqual({
        method: "agent.create",
        params: expect.objectContaining({
          objective: "/release-check\nextra",
          instructions: "/release-check\nextra",
          cwd: tmpCwd,
          runtimeOptions: expect.objectContaining({
            allowUntrustedHooks: true,
          }),
          metadata: { source: "agenc.prompt", mode: "one-shot" },
        }),
      });
      expect(daemon.requests[1]).toEqual(
        expect.objectContaining({
          method: "agent.attach",
          params: expect.objectContaining({ agentId: "agent_slash" }),
        }),
      );
      expect(daemon.startPromptAgent).not.toHaveBeenCalled();
      expect(
        stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toBe("daemon answer\n");
    } finally {
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "sends a text-only prompt byte for byte as initialContent",
      prompt: "  keep this indentation\n\tand the final newline\n",
      sendsInitialContent: true,
    },
    {
      name: "sends no initialContent for a whitespace-only prompt",
      prompt: " \n\t\n",
      sendsInitialContent: false,
    },
  ])("oneShotCLI $name", async ({ prompt, sendsInitialContent }) => {
    // The daemon trims agent.create's objective and, without initialContent,
    // sends that trimmed objective as the first user message. A prompt with
    // visible text therefore also travels as initialContent, unchanged, while
    // a whitespace-only prompt still meets the daemon's non-empty check.
    await withOneShotTestEnvironment("agenc-exact-prompt-", async ({ cwd, run }) => {
      const scope = { agentId: "agent_exact", sessionId: "session_exact" };
      const daemon = installDaemonCliDepsForTest({
        ...scope,
        cwd,
        oneShotEvents: [
          { method: "event.message_chunk", params: { ...scope, eventId: "delta_exact", delta: "done" } },
          { method: "event.agent_status", params: { ...scope, eventId: "complete_exact", status: "idle", runStatus: "completed" } },
        ],
      });
      expect(await run(() => oneShotCLI(prompt), 4000)).toBe(0);
      const create = daemon.requests.find((request) => request.method === "agent.create");
      expect(create?.params).toMatchObject({ objective: prompt, instructions: prompt });
      if (sendsInitialContent) {
        expect(create?.params).toMatchObject({ initialContent: prompt });
      } else {
        expect(create?.params).not.toHaveProperty("initialContent");
      }
    });
  });

  it.each([false, true])("print durability default and explicit full opt-out=%s", async (fullDurability) => {
    await withOneShotTestEnvironment("agenc-one-shot-durability-", async ({ cwd, run }) => {
      const daemon = installDaemonCliDepsForTest({ cwd });
      expect(await run(() => oneShotCLI("work", [], { fullDurability }), 4000)).toBe(0);
      expect(daemon.requests.find(request => request.method === "agent.create")?.params)
        .toMatchObject({ runtimeOptions: { nonInteractive: true, relaxedOneShot: !fullDurability } });
      expect(daemon.requests.find(request => request.method === "agent.attach")?.params)
        .toMatchObject({ oneShotOutput: true });
    });
  });

  it("oneShotCLI writes the answer once when the daemon streams deltas and then the complete message", async () => {
    // The daemon path emits every assistant message twice: as streamed
    // deltas (event.message_chunk / agent_message_delta) and then as one
    // complete agent_message transcript event. Print mode used to write
    // both, so `agenc -p` answered "pongpong".
    await withOneShotTestEnvironment("agenc-once-", async ({ cwd, run, stdout }) => {
      const agentId = "agent_once";
      const sessionId = "session_once";
      const transcript = (eventId: string, type: string, payload: Record<string, string>) => ({
        method: "event.session_event",
        params: { sessionId, eventId, agentId, msg: { type, payload } },
      });
      installDaemonCliDepsForTest({
        agentId,
        sessionId,
        cwd,
        oneShotEvents: [
          { method: "event.message_chunk", params: { sessionId, eventId: "once_delta_1", agentId, delta: "po" } },
          transcript("once_delta_2", "agent_message_delta", { delta: "ng" }),
          transcript("once_final_1", "agent_message", { message: "pong" }),
          // A second message with no deltas at all is still written whole.
          transcript("once_final_2", "agent_message", { message: "and done" }),
          { method: "event.agent_status", params: { sessionId, eventId: "once_complete", agentId, status: "idle", runStatus: "completed" } },
        ],
      });
      const code = await run(() => oneShotCLI("Reply with exactly the word pong"), 10_000);
      expect(code).toBe(0);
      expect(stdout()).toBe("pong\nand done\n");
    });
  });

  it.each([
    { format: "text", exhausted: true },
    { format: "text", exhausted: false },
    { format: "json", exhausted: true },
    { format: "stream-json", exhausted: true },
  ])("oneShotCLI preserves successful $format output with exhausted=$exhausted", async ({ format, exhausted }) => {
    const fixture = completionWarningOneShotFixture(exhausted);
    const previousArgv = process.argv;
    process.argv = ["node", "agenc", "--print", `--output-format=${format}`, "work"];
    try {
      await withOneShotTestEnvironment("agenc-gate-warning-", async ({ cwd, run, stdout, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd,
          oneShotEvents: fixture.events,
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(0);
        expect(stderr()).toBe(format === "text" && exhausted ? `${fixture.warningMessage}\n`.repeat(2) : "");
        if (format === "text") {
          expect(stdout()).toBe("final answer\n");
        } else if (format === "json") {
          expect(JSON.parse(stdout())).toMatchObject({
            type: "result", exitCode: 0, finalMessage: "final answer", events: fixture.events,
          });
        } else {
          const records = stdout().trim().split("\n").map((line) => JSON.parse(line));
          expect(records.filter((record) => record.type === "event").map((record) => record.event)).toEqual(fixture.events);
          expect(records.at(-1)).toMatchObject({ type: "result", exitCode: 0, finalMessage: "final answer" });
        }
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params)
          .toEqual({ agentId: fixture.agentId, reason: "one_shot_complete" });
      });
    } finally {
      process.argv = previousArgv;
    }
  });

  describe("print-mode /goal", () => {
    const agentId = "agent_goal";
    const sessionId = "session_goal";
    const turnEvents = (streamId: string) => [
      { method: "event.session_event", params: { sessionId, agentId, turnId: streamId, eventId: "g-start", event: { id: "g-start", type: "turn_started", payload: { turnId: streamId } } } },
      { method: "event.message_chunk", params: { sessionId, eventId: "g-delta", agentId, delta: "clear() added" } },
      { method: "event.session_event", params: { sessionId, agentId, turnId: streamId, eventId: "g-done", event: { id: "g-done", type: "turn_complete", payload: { turnId: streamId, lastAgentMessage: "clear() added" } } } },
    ];
    const finalGoal = (status: string, reason: string) => ({
      ok: true,
      goal: { objective: "add clear()", status, rounds: 1, budget: { maxRounds: 20 }, verification: [], lastVerdict: { verdict: status, reason, at: "2026-09-19T00:00:00.000Z" } },
    });

    it("sets the goal before the kickoff turn exists and exits 0 only when it is met", async () => {
      await withOneShotTestEnvironment("agenc-goal-met-", async ({ cwd, run, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId, sessionId, cwd, oneShotEvents: [],
          onSessionGoal: (params) => (params.action === "set" ? { ok: true } : finalGoal("met", "clear() exists and is tested")),
          onMessageStream: ({ params, emit }) => {
            for (const event of turnEvents(params.streamId!)) emit(event);
          },
        });
        expect(await run(() => oneShotCLI('/goal add clear() --verify "tests=npm test"'), 4000)).toBe(0);
        const create = daemon.requests.find((request) => request.method === "agent.create")?.params as Record<string, unknown>;
        expect(create).toMatchObject({ deferInitialTurn: true, runtimeOptions: { relaxedOneShot: false } });
        expect(create).not.toHaveProperty("initialContent");
        const methods = daemon.requests.map((request) => request.method);
        expect(methods.indexOf("session.goal")).toBeLessThan(methods.indexOf("message.stream"));
        expect(daemon.requests.find((request) => request.method === "session.goal")?.params).toEqual({
          sessionId, action: "set",
          request: { objective: "add clear()", verify: [{ label: "tests", script: "npm test" }], noVerify: false },
        });
        const stream = daemon.requests.find((request) => request.method === "message.stream")?.params as { content?: string };
        expect(stream.content).toContain("Work toward this goal");
        expect(stream.content).toContain("add clear()");
        expect(stderr()).toContain("agenc: goal met after 1 round: clear() exists and is tested");
      });
    });

    it("exits 1 with the reviewer's reason when the goal stops without being met", async () => {
      await withOneShotTestEnvironment("agenc-goal-impossible-", async ({ cwd, run, stderr }) => {
        installDaemonCliDepsForTest({
          agentId, sessionId, cwd, oneShotEvents: [],
          onSessionGoal: (params) => (params.action === "set" ? { ok: true } : finalGoal("impossible", "the tests contradict each other")),
          onMessageStream: ({ params, emit }) => {
            for (const event of turnEvents(params.streamId!)) emit(event);
          },
        });
        expect(await run(() => oneShotCLI("/goal make npm test pass"), 4000)).toBe(1);
        expect(stderr()).toContain("agenc: goal impossible after 1 round: the tests contradict each other");
      });
    });

    it("a refused goal starts no turn", async () => {
      await withOneShotTestEnvironment("agenc-goal-refused-", async ({ cwd, run, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId, sessionId, cwd, oneShotEvents: [],
          onSessionGoal: () => ({ ok: false, message: "No checks were found. Add --verify or --no-verify." }),
        });
        expect(await run(() => oneShotCLI("/goal make it faster"), 4000)).toBe(1);
        expect(daemon.requests.some((request) => request.method === "message.stream")).toBe(false);
        expect(stderr()).toContain("No checks were found");
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params).toMatchObject({ agentId });
      });
    });

    it("recognizes only a leading /goal, and only the form that starts one", () => {
      expect(parsePrintModeGoal("fix the /goal parser")).toEqual({ kind: "none" });
      expect(parsePrintModeGoal("/goals are nice")).toEqual({ kind: "none" });
      expect(parsePrintModeGoal("  /goal add clear() --no-verify\n")).toMatchObject({
        kind: "set", request: { objective: "add clear()", verify: [], noVerify: true },
      });
      for (const prompt of ["/goal", "/goal pause", "/goal clear"]) {
        expect(parsePrintModeGoal(prompt)).toMatchObject({ kind: "error" });
      }
    });
  });

  describe("compact_failed continuation (#2497)", () => {
    const continuationPrompt =
      "The previous turn stopped because context compaction failed; it did not " +
      "finish the task. Continue from where it left off using the conversation " +
      "above as your state. Do not restart work that is already done. If the " +
      "task is already complete, give the final answer now.";
    const failureMessage = "compact_ladder_exhausted: tiers=[aggressive_summary,emergency_local]; lastSamplePromptTokens=200000 limit=180000";

    function compactFailedFixture(code = "compact_failed") {
      const agentId = "agent_compact";
      const sessionId = "session_compact";
      const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
        method: "event.session_event",
        params: { sessionId, agentId, turnId, eventId: id, event: { id, type, payload } },
      });
      const events = [
        transcript("started", "turn_started", { turnId: "turn-1" }),
        { method: "event.message_chunk", params: { sessionId, eventId: "partial", agentId, delta: "partial" } },
        transcript("compact-warning", "warning", { cause: "mid_turn_compact_failed", message: failureMessage }),
        transcript("failed", "turn_failed", { turnId: "turn-1", code, message: failureMessage }),
      ];
      const continuationEvents = (streamId: string, outcome: "complete" | "compact_failed") => [
        transcript("retry-started", "turn_started", { turnId: streamId }, streamId),
        { method: "event.message_chunk", params: { sessionId, eventId: "retry-delta", agentId, delta: "final answer" } },
        outcome === "complete"
          ? transcript("retry-complete", "turn_complete", { turnId: streamId, lastAgentMessage: "final answer" }, streamId)
          : transcript("retry-failed", "turn_failed", { turnId: streamId, code: "compact_failed", message: "second compaction failure" }, streamId),
      ];
      return { agentId, sessionId, events, continuationEvents };
    }

    it("continues the task in a new turn on the same session and exits 0 with the continuation answer", async () => {
      const fixture = compactFailedFixture();
      await withOneShotTestEnvironment("agenc-compact-retry-", async ({ cwd, run, stdout, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          onMessageStream: ({ params, emit }) => {
            expect(params.content).toBe(continuationPrompt);
            for (const event of fixture.continuationEvents(params.streamId!, "complete")) emit(event);
          },
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(0);
        expect(stdout()).toContain("partial");
        expect(stdout()).toContain("final answer");
        expect(stderr()).toContain("compact_ladder_exhausted");
        expect(stderr()).toContain("retry 1/1");
        const streams = daemon.requests.filter((request) => request.method === "message.stream");
        expect(streams).toHaveLength(1);
        expect(streams[0]?.params).toMatchObject({ sessionId: fixture.sessionId });
        expect(typeof (streams[0]?.params as { streamId?: unknown }).streamId).toBe("string");
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params)
          .toEqual({ agentId: fixture.agentId, reason: "one_shot_complete" });
      });
    });

    it("exits 1 without a second retry when the continuation turn also stops with compact_failed", async () => {
      const fixture = compactFailedFixture();
      await withOneShotTestEnvironment("agenc-compact-retry-twice-", async ({ cwd, run, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          onMessageStream: ({ params, emit }) => {
            for (const event of fixture.continuationEvents(params.streamId!, "compact_failed")) emit(event);
          },
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(1);
        expect(daemon.requests.filter((request) => request.method === "message.stream")).toHaveLength(1);
        expect(stderr()).toContain("second compaction failure");
      });
    });

    it("AGENC_ONE_SHOT_COMPACT_RETRIES=0 disables the continuation", async () => {
      const fixture = compactFailedFixture();
      await withOneShotTestEnvironment("agenc-compact-retry-off-", async ({ cwd, run, stderr }) => {
        process.env.AGENC_ONE_SHOT_COMPACT_RETRIES = "0";
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(1);
        expect(daemon.requests.some((request) => request.method === "message.stream")).toBe(false);
        expect(stderr()).toContain("compact_ladder_exhausted");
        expect(stderr()).not.toContain("retry 1/");
      });
    });

    it("does not retry a failure code that is not a compaction stop", async () => {
      const fixture = compactFailedFixture("provider_error");
      await withOneShotTestEnvironment("agenc-compact-retry-other-", async ({ cwd, run }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(1);
        expect(daemon.requests.some((request) => request.method === "message.stream")).toBe(false);
      });
    });

    it("writes one json result carrying compactFailedRetries and both turns' events", async () => {
      const fixture = compactFailedFixture();
      const previousArgv = process.argv;
      process.argv = ["node", "agenc", "--print", "--output-format=json", "work"];
      try {
        await withOneShotTestEnvironment("agenc-compact-retry-json-", async ({ cwd, run, stdout }) => {
          installDaemonCliDepsForTest({
            agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
            onMessageStream: ({ params, emit }) => {
              for (const event of fixture.continuationEvents(params.streamId!, "complete")) emit(event);
            },
          });
          expect(await run(() => oneShotCLI("work"), 4000)).toBe(0);
          const lines = stdout().trim().split("\n");
          expect(lines).toHaveLength(1);
          const result = JSON.parse(lines[0]!) as { type: string; exitCode: number; compactFailedRetries?: number; events: unknown[] };
          expect(result).toMatchObject({ type: "result", exitCode: 0, compactFailedRetries: 1 });
          const types = result.events.map((event) =>
            ((event as { params?: { event?: { type?: string } } }).params?.event?.type));
          expect(types).toContain("turn_failed");
          expect(types).toContain("turn_complete");
        });
      } finally {
        process.argv = previousArgv;
      }
    });
  });

  describe("effect_review_required stop (#2501)", () => {
    const reviewMessage =
      "live effect settlement is unresolved for call-write-1 (Write); side-effecting and interactive dispatch remain blocked. This run has nobody attached to review it, so this turn stops now.";

    function effectReviewFixture() {
      const agentId = "agent_review";
      const sessionId = "session_review";
      const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
        method: "event.session_event",
        params: { sessionId, agentId, turnId, eventId: id, event: { id, type, payload } },
      });
      const events = [
        transcript("started", "turn_started", { turnId: "turn-1" }),
        { method: "event.message_chunk", params: { sessionId, eventId: "partial", agentId, delta: "partial" } },
        transcript("review-warning", "warning", { cause: "effect_review_required", message: reviewMessage }),
        transcript("failed", "turn_failed", { turnId: "turn-1", code: "effect_review_required", message: reviewMessage }),
      ];
      return { agentId, sessionId, events };
    }

    it("exits 3 with the review marker and never re-enters the session", async () => {
      const fixture = effectReviewFixture();
      await withOneShotTestEnvironment("agenc-effect-review-", async ({ cwd, run, stdout, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(3);
        expect(stdout()).toContain("partial");
        expect(stderr()).toContain("call-write-1 (Write)");
        expect(stderr()).toContain("needs operator review");
        expect(stderr()).toContain("agenc state resolve-tool-call");
        expect(stderr()).not.toContain("retry 1/");
        expect(daemon.requests.some((request) => request.method === "message.stream")).toBe(false);
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params)
          .toEqual({ agentId: fixture.agentId, reason: "one_shot_failed" });
      });
    });

    it("reports exitCode 3 in the json result", async () => {
      const fixture = effectReviewFixture();
      const previousArgv = process.argv;
      process.argv = ["node", "agenc", "--print", "--output-format=json", "work"];
      try {
        await withOneShotTestEnvironment("agenc-effect-review-json-", async ({ cwd, run, stdout }) => {
          installDaemonCliDepsForTest({
            agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          });
          expect(await run(() => oneShotCLI("work"), 4000)).toBe(3);
          const lines = stdout().trim().split("\n");
          expect(lines).toHaveLength(1);
          expect(JSON.parse(lines[0]!)).toMatchObject({ type: "result", exitCode: 3 });
        });
      } finally {
        process.argv = previousArgv;
      }
    });
  });

  describe("approval-denied stop", () => {
    // The denial terminal as the daemon projects it: event.agent_status with
    // the embedded turn_aborted, not a bare session event.
    const deniedStatus = (sessionId: string, agentId: string, turnId: string) =>
      notificationFromDaemonEvent(sessionId, agentId, {
        id: `denied-${turnId}`, eventId: `denied-${turnId}`, type: "turn_aborted",
        payload: { turnId, reason: "approval_denied" },
      });

    it("exits 2 with the tool-denied marker when the projected denial status settles the run", async () => {
      const agentId = "agent_denied_stop";
      const sessionId = "session_denied_stop";
      const permissionRequestId = "req-denied-stop";
      await withOneShotTestEnvironment("agenc-denied-stop-", async ({ cwd, run, stdout, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId, sessionId, cwd,
          oneShotEvents: [
            { method: "event.permission_request", params: {
              sessionId, eventId: "perm_evt", agentId, requestId: permissionRequestId,
              toolName: "Write", permissions: ["tool.use"],
            } },
          ],
          onToolDecision: ({ method, requestId, emit }) => {
            if (method === "tool.deny" && requestId === permissionRequestId) {
              emit(deniedStatus(sessionId, agentId, "turn-1"));
            }
          },
        });
        expect(await run(() => oneShotCLI("write the notes"), 4000)).toBe(2);
        expect(daemon.requests.some((request) => request.method === "tool.deny")).toBe(true);
        expect(stderr()).toContain("tool denied in non-interactive mode");
        // Read as a stop, not as a completed turn whose answer is the reason.
        expect(stdout()).not.toContain("approval_denied");
        expect(stderr()).not.toContain("approval_denied");
      });
    });

    it.each(["notification", "rpc"] as const)("exits 2 on a continued session when the denial arrives by %s first", async (first) => {
      await withOneShotTestEnvironment(`agenc-denied-${first}-`, async ({ cwd, run, stderr }) => {
        const home = process.env.AGENC_HOME!;
        const sessionId = `conv-denied-${first}`;
        const sessionDir = join(getProjectDir(cwd, undefined, home), "sessions", sessionId);
        await mkdir(sessionDir, { recursive: true });
        await writeFile(
          join(sessionDir, `rollout-2026-09-12T10-00-00-000Z-${sessionId}.jsonl`),
          `${JSON.stringify({ type: "session_meta", payload: { sessionId, timestamp: "2026-09-12T10:00:00.000Z", cwd, originator: "agenc-cli", agencVersion: VERSION, rolloutSchemaVersion: 3 } })}\n` +
            `${JSON.stringify({ type: "response_item", payload: { role: "user", content: "first step" } })}\n`,
        );
        installDaemonCliDepsForTest({
          agentId: "agent_denied_continue", sessionId, cwd, liveAgent: false, oneShotEvents: [],
          // RPC first: the message.stream response carries the terminal and no
          // notification settles the run before it.
          ...(first === "rpc" ? { messageStreamTerminal: { code: 130, message: "approval_denied" } } : {}),
          onMessageStream: ({ params, emit }) => {
            if (first === "notification") emit(deniedStatus(sessionId, "agent_denied_continue", params.streamId!));
          },
        });
        expect(await run(() => oneShotCLI("second step", [], undefined, { kind: "latest" }), 4000)).toBe(2);
        expect(stderr()).toContain("tool denied in non-interactive mode");
      });
    });
  });

  describe("empty_response stop after the retry ladder (#2502)", () => {
    const emptyMessage = "The model returned no assistant output after 3 retries.";

    function emptyResponseFixture() {
      const agentId = "agent_empty";
      const sessionId = "session_empty";
      const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
        method: "event.session_event",
        params: { sessionId, agentId, turnId, eventId: id, event: { id, type, payload } },
      });
      const events = [
        transcript("started", "turn_started", { turnId: "turn-1" }),
        { method: "event.message_chunk", params: { sessionId, eventId: "partial", agentId, delta: "partial" } },
        transcript("retry-3", "warning", { cause: "empty_response_retry", message: "The model returned no assistant output; retry 3/3 in 30 s with a fresh provider conversation" }),
        transcript("failed", "turn_failed", { turnId: "turn-1", code: "empty_response", message: emptyMessage }),
      ];
      return { agentId, sessionId, events };
    }

    it("exits 4 with the retryable marker and never re-enters the session", async () => {
      const fixture = emptyResponseFixture();
      await withOneShotTestEnvironment("agenc-empty-response-", async ({ cwd, run, stdout, stderr }) => {
        const daemon = installDaemonCliDepsForTest({
          agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
        });
        expect(await run(() => oneShotCLI("work"), 4000)).toBe(4);
        expect(stdout()).toContain("partial");
        expect(stderr()).toContain(emptyMessage);
        expect(stderr()).toContain("retryable rather than a task failure");
        expect(daemon.requests.some((request) => request.method === "message.stream")).toBe(false);
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params)
          .toEqual({ agentId: fixture.agentId, reason: "one_shot_failed" });
      });
    });

    it("reports exitCode 4 in the json result", async () => {
      const fixture = emptyResponseFixture();
      const previousArgv = process.argv;
      process.argv = ["node", "agenc", "--print", "--output-format=json", "work"];
      try {
        await withOneShotTestEnvironment("agenc-empty-response-json-", async ({ cwd, run, stdout }) => {
          installDaemonCliDepsForTest({
            agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          });
          expect(await run(() => oneShotCLI("work"), 4000)).toBe(4);
          const lines = stdout().trim().split("\n");
          expect(lines).toHaveLength(1);
          expect(JSON.parse(lines[0]!)).toMatchObject({ type: "result", exitCode: 4 });
        });
      } finally {
        process.argv = previousArgv;
      }
    });
  });

  describe("--deadline (#2503)", () => {
    const deadlineMessage = "Run stopped at its deadline. The files on disk are what was saved before it; any step still running was interrupted.";

    function deadlineFixture(options: { readonly terminal: boolean }) {
      const agentId = "agent_deadline";
      const sessionId = "session_deadline";
      const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
        method: "event.session_event",
        params: { sessionId, agentId, turnId, eventId: id, event: { id, type, payload } },
      });
      const events = [
        transcript("started", "turn_started", { turnId: "turn-1" }),
        { method: "event.message_chunk", params: { sessionId, eventId: "partial", agentId, delta: "partial" } },
        ...(options.terminal
          ? [
              transcript("deadline-warning", "warning", { cause: "deadline_reached", message: deadlineMessage }),
              transcript("failed", "turn_failed", { turnId: "turn-1", code: "deadline_reached", message: deadlineMessage }),
            ]
          : []),
      ];
      return { agentId, sessionId, events };
    }

    async function withArgv<T>(argv: readonly string[], body: () => Promise<T>): Promise<T> {
      const previousArgv = process.argv;
      process.argv = ["node", "agenc", ...argv];
      try {
        return await body();
      } finally {
        process.argv = previousArgv;
      }
    }

    it("sends the deadline to the daemon and exits 5 with the marker on deadline_reached", async () => {
      const fixture = deadlineFixture({ terminal: true });
      await withArgv(["--print", "--deadline", "+600", "work"], () =>
        withOneShotTestEnvironment("agenc-deadline-", async ({ cwd, run, stdout, stderr }) => {
          const daemon = installDaemonCliDepsForTest({
            agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          });
          const before = Date.now();
          expect(await run(() => oneShotCLI("work"), 4000)).toBe(5);
          expect(stdout()).toContain("partial");
          expect(stderr()).toContain("Run stopped at its deadline");
          expect(stderr()).toContain("reached its --deadline");
          const created = daemon.requests.find((request) => request.method === "agent.create")?.params as {
            runtimeOptions: { deadlineAt?: number; deadlineReserveMs?: number };
          };
          expect(created.runtimeOptions.deadlineAt).toBeGreaterThanOrEqual(before + 600_000);
          expect(created.runtimeOptions.deadlineAt).toBeLessThan(before + 610_000);
          expect(created.runtimeOptions.deadlineReserveMs).toBe(300_000);
          expect(daemon.requests.some((request) => request.method === "session.cancelTurn")).toBe(false);
        }));
    });

    it("reports exitCode 5 in the json result", async () => {
      const fixture = deadlineFixture({ terminal: true });
      await withArgv(["--print", "--output-format=json", "work"], () =>
        withOneShotTestEnvironment("agenc-deadline-json-", async ({ cwd, run, stdout }) => {
          installDaemonCliDepsForTest({
            agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
          });
          expect(await run(() => oneShotCLI("work"), 4000)).toBe(5);
          const lines = stdout().trim().split("\n");
          expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: "result", exitCode: 5 });
        }));
    });

    it("interrupts the turn itself and exits 5 when the daemon does not end it in time", async () => {
      const fixture = deadlineFixture({ terminal: false });
      setOneShotDeadlineBackstopForTests({ afterDeadlineMs: 0, settleMs: 20 });
      try {
        await withArgv(["--print", "--deadline", "+1", "work"], () =>
          withOneShotTestEnvironment("agenc-deadline-backstop-", async ({ cwd, run, stderr }) => {
            const daemon = installDaemonCliDepsForTest({
              agentId: fixture.agentId, sessionId: fixture.sessionId, cwd, oneShotEvents: fixture.events,
            });
            expect(await run(() => oneShotCLI("work"), 5000)).toBe(5);
            expect(daemon.requests.find((request) => request.method === "session.cancelTurn")?.params)
              .toMatchObject({ sessionId: fixture.sessionId, reason: "deadline_reached" });
            expect(stderr()).toContain("the daemon did not end the turn in time");
            expect(daemon.requests.find((request) => request.method === "agent.stop")?.params)
              .toMatchObject({ agentId: fixture.agentId });
          }));
      } finally {
        setOneShotDeadlineBackstopForTests(null);
      }
    });
  });

  it("oneShotFinalMessageRemainder adds only what the deltas did not carry", () => {
    expect(oneShotFinalMessageRemainder("", "pong")).toBe("pong\n");
    expect(oneShotFinalMessageRemainder("pong", "pong")).toBe("\n");
    expect(oneShotFinalMessageRemainder("po", "pong")).toBe("ng\n");
    // Disagreement keeps both texts rather than dropping either.
    expect(oneShotFinalMessageRemainder("draft", "final answer")).toBe("\nfinal answer\n");
  });

  it.each([
    ["turn_complete", "turn_started"],
    ["turn_failed", "turn_started"],
    ["turn_complete", "agent_status"],
    ["turn_failed", "agent_status"],
  ])("oneShotCLI ignores diagnostics and settles on %s after stale %s", async (terminalType, staleStartType) => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-terminal-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-terminal-cwd-"));
    const previousEnv = { ...process.env };
    Object.assign(process.env, {
      AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, AGENC_PROVIDER: "openai",
      OPENAI_API_KEY: "stub-openai-key-for-test", AGENC_CLI_ENTRY_DISABLE: "1",
    });
    const notification = (id: string, type: string, payload: Record<string, unknown>, turnId = "turn-1") => ({
      method: "event.session_event",
      params: { sessionId: "session_terminal", turnId, eventId: id, event: { id, type, payload } },
    });
    installDaemonCliDepsForTest({
      agentId: "agent_terminal", sessionId: "session_terminal", cwd: tmpCwd,
      oneShotEvents: [
        notification("started", "turn_started", { turnId: "turn-1" }),
        staleStartType === "turn_started"
          ? notification("stale-start", "turn_started", { turnId: "old-turn" }, "old-turn")
          : { method: "event.agent_status", params: { sessionId: "session_terminal", turnId: "old-turn", status: "running" } },
        notification("diagnostic", "error", { turnId: "turn-1", cause: "stop_hook_threw", message: "diagnostic" }),
        notification("stale", "turn_failed", { turnId: "old-turn", code: "provider_error", message: "stale failure" }),
        notification("consistent-stale", "turn_failed", { turnId: "old-turn", code: "provider_error", message: "stale failure" }, "old-turn"),
        notification("terminal", terminalType, terminalType === "turn_failed"
          ? { turnId: "turn-1", code: "provider_error", message: "provider failed" }
          : { turnId: "turn-1", lastAgentMessage: "full answer" }),
      ],
    });
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      expect(await oneShotCLI("work")).toBe(terminalType === "turn_failed" ? 1 : 0);
      const output = [...stdoutSpy.mock.calls, ...stderrSpy.mock.calls].map(([chunk]) => String(chunk)).join("");
      expect(output).toContain(terminalType === "turn_failed" ? "provider failed" : "full answer");
      expect(output).not.toContain("stale failure");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnv)) delete process.env[key];
      }
      Object.assign(process.env, previousEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI exits non-zero promptly with the provider error on stderr when its only turn fails", async () => {
    // Pins the print-mode contract for a provider failure on the only turn,
    // using the notification shapes the daemon really emits (taken from the
    // 2026-09-11 grok HTTP 403 rollout): turn_started reaches the client as an
    // event.agent_status running projection, diagnostics travel as
    // event.session_event records, and turn_failed is delivered as an
    // event.session_event, never as an agent_status. The client must classify
    // that session event, write the message to stderr, settle with code 1
    // within a bounded time, and stop the daemon agent with one_shot_failed.
    const agentId = "agent_auth_failed";
    const sessionId = "session_auth_failed";
    const turnId = "sub-conv-auth-3";
    const failureMessage = "grok authentication failed (HTTP 403)";
    const sessionEvent = (
      id: string,
      type: string,
      payload: Record<string, unknown>,
    ) => ({
      method: "event.session_event",
      params: {
        sessionId,
        agentId,
        eventId: id,
        turnId,
        event: { id, type, payload },
      },
    });
    const admission = (id: string, event: string, extra: Record<string, unknown>) =>
      sessionEvent(id, "execution_admission", {
        sequence: id === "admission-dispatched" ? 1 : 2,
        runId: "conv-auth",
        stepId: `model:${turnId}:1:0:primary`,
        kind: "model_turn",
        event,
        ...extra,
      });
    const failedTurnEvents = (cwd: string) =>
      installDaemonCliDepsForTest({
        agentId,
        sessionId,
        cwd,
        oneShotEvents: [
          {
            method: "event.agent_status",
            params: { sessionId, agentId, eventId: "turn-started", turnId, status: "running", runStatus: "running" },
          },
          sessionEvent("warning", "warning", { cause: "skill_listing_truncated", message: "listed 83 of 1801 invocable skills" }),
          admission("admission-dispatched", "dispatched", { provider: "grok", model: "grok-4.6" }),
          admission("admission-held", "held_unknown", { reason: "provider_call_failed_after_dispatch" }),
          sessionEvent("failed", "turn_failed", { turnId, code: "turn_execution_failed", message: failureMessage, completedAt: 1789161618399, durationMs: 1506 }),
        ],
      });

    const outcome = await withOneShotTestEnvironment("agenc-turn-failed-", async ({ cwd, run, stdout, stderr }) => {
      const daemon = failedTurnEvents(cwd);
      // A regression that leaves the run waiting for a status the daemon never
      // sends must fail here as a timeout instead of stalling the suite.
      const result = await run(() => oneShotCLI("Reply pong"), 4000);
      return { daemon, result, stdout: stdout(), stderr: stderr() };
    });

    expect(outcome.result).toBe(1);
    expect(outcome.stderr).toContain(failureMessage);
    expect(outcome.stdout).toBe("");
    const stop = outcome.daemon.requests.find((request) => request.method === "agent.stop");
    expect(stop?.params).toEqual({ agentId, reason: "one_shot_failed" });
    expect(outcome.daemon.stopPromptAgent).not.toHaveBeenCalled();
    expect(outcome.daemon.client.close).toHaveBeenCalled();
  });

  describe("headless continue (-c -p / --resume <id> -p)", () => {
    // A minimal rollout the resume resolver accepts: session_meta plus one
    // user message (rollouts that never recorded a user turn are skipped).
    async function writeContinuableRollout(
      agencHome: string,
      cwd: string,
      sessionId: string,
    ): Promise<string> {
      const sessionDir = join(
        getProjectDir(cwd, undefined, agencHome),
        "sessions",
        sessionId,
      );
      await mkdir(sessionDir, { recursive: true });
      const file = join(sessionDir, `rollout-2026-09-12T10-00-00-000Z-${sessionId}.jsonl`);
      await writeFile(
        file,
        `${JSON.stringify({
          type: "session_meta",
          payload: {
            sessionId,
            timestamp: "2026-09-12T10:00:00.000Z",
            cwd,
            originator: "agenc-cli",
            agencVersion: VERSION,
            rolloutSchemaVersion: 3,
          },
        })}\n${JSON.stringify({
          type: "response_item",
          payload: { role: "user", content: "first step" },
        })}\n`,
      );
      return file;
    }

    it("revives the latest project session, submits the prompt as a new turn, prints the answer and stops the revived agent", async () => {
      await withOneShotTestEnvironment("agenc-continue-", async ({ cwd, run, stdout }) => {
        const home = process.env.AGENC_HOME!;
        const sessionId = "conv-continue01";
        const rolloutPath = await writeContinuableRollout(home, cwd, sessionId);
        const daemon = installDaemonCliDepsForTest({
          agentId: "agent_continue",
          sessionId,
          cwd,
          liveAgent: false,
        });

        const code = await run(
          () => oneShotCLI("second step", [], undefined, { kind: "latest" }),
          4000,
        );

        expect(code).toBe(0);
        expect(stdout()).toContain("daemon answer");
        // No fresh agent: the prior session is revived from its rollout.
        expect(daemon.requests.find((request) => request.method === "agent.create")).toBeUndefined();
        expect(daemon.startPromptAgent).not.toHaveBeenCalled();
        expect(daemon.resumePromptAgent).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId, rolloutPath, cwd, runtimeOptions: expect.objectContaining({ relaxedOneShot: false }) }),
        );
        expect(daemon.requests.find((request) => request.method === "agent.attach")?.params).toMatchObject({
          agentId: "agent_continue",
        });
        // The prompt is one more turn of that session, with a stream id the
        // client chose so only this turn's terminal can settle the run.
        const stream = daemon.requests.find((request) => request.method === "message.stream")?.params as
          | { sessionId?: string; content?: unknown; clientMessageId?: string; streamId?: string }
          | undefined;
        expect(stream).toMatchObject({ sessionId, content: "second step" });
        expect(typeof stream?.streamId).toBe("string");
        expect(typeof stream?.clientMessageId).toBe("string");
        // The revived agent is a one-shot resource and is stopped again.
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params).toEqual({
          agentId: "agent_continue",
          reason: "one_shot_complete",
        });
      });
    });

    it("continues after compact_failed on the continued session with a second turn (#2497)", async () => {
      await withOneShotTestEnvironment("agenc-continue-compact-", async ({ cwd, run, stdout }) => {
        const home = process.env.AGENC_HOME!;
        const sessionId = "conv-continue03";
        await writeContinuableRollout(home, cwd, sessionId);
        const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId: string) => ({
          method: "event.session_event",
          params: { sessionId, agentId: "agent_continue_compact", turnId, eventId: id, event: { id, type, payload } },
        });
        const daemon = installDaemonCliDepsForTest({
          agentId: "agent_continue_compact",
          sessionId,
          cwd,
          liveAgent: false,
          oneShotEvents: [],
          onMessageStream: ({ params, emit }) => {
            const streamId = params.streamId!;
            if (params.content === "second step") {
              emit(transcript("first-started", "turn_started", { turnId: streamId }, streamId));
              emit(transcript("first-failed", "turn_failed", { turnId: streamId, code: "compact_failed", message: "compact_ladder_exhausted" }, streamId));
              return;
            }
            emit(transcript("retry-started", "turn_started", { turnId: streamId }, streamId));
            emit({ method: "event.message_chunk", params: { sessionId, eventId: "retry-delta", agentId: "agent_continue_compact", delta: "final answer" } });
            emit(transcript("retry-complete", "turn_complete", { turnId: streamId, lastAgentMessage: "final answer" }, streamId));
          },
        });

        const code = await run(
          () => oneShotCLI("second step", [], undefined, { kind: "latest" }),
          4000,
        );

        expect(code).toBe(0);
        expect(stdout()).toContain("final answer");
        const streams = daemon.requests
          .filter((request) => request.method === "message.stream")
          .map((request) => request.params as { content?: unknown; streamId?: string });
        expect(streams.map((stream) => stream.content)).toEqual(["second step", expect.stringContaining("compaction failed")]);
        expect(new Set(streams.map((stream) => stream.streamId)).size).toBe(2);
        expect(daemon.requests.find((request) => request.method === "agent.stop")?.params).toEqual({
          agentId: "agent_continue_compact",
          reason: "one_shot_complete",
        });
      });
    });

    it.each(["resolve", "reject"] as const)("ignores a stale compact-failed RPC %s after the retry starts", async (staleOutcome) => {
      await withOneShotTestEnvironment("agenc-continue-stale-rpc-", async ({ cwd, run, stdout }) => {
        const sessionId = "conv-stale-rpc01";
        await writeContinuableRollout(process.env.AGENC_HOME!, cwd, sessionId);
        const transcript = (id: string, type: string, payload: Record<string, unknown>, turnId: string) => ({
          method: "event.session_event",
          params: { sessionId, agentId: "agent_stale_rpc", turnId, eventId: id, event: { id, type, payload } },
        });
        let announceRetry!: () => void;
        const retryStarted = new Promise<void>((resolve) => { announceRetry = resolve; });
        const daemon = installDaemonCliDepsForTest({
          agentId: "agent_stale_rpc", sessionId, cwd, liveAgent: false, oneShotEvents: [],
          onMessageStream: ({ params, emit }) => {
            const streamId = params.streamId!;
            if (params.content === "second step") {
              emit(transcript("first-started", "turn_started", { turnId: streamId }, streamId));
              emit(transcript("first-failed", "turn_failed", { turnId: streamId, code: "compact_failed", message: "old turn failed" }, streamId));
              return;
            }
            announceRetry();
            emit(transcript("retry-started", "turn_started", { turnId: streamId }, streamId));
            const timer = setTimeout(() => {
              emit(transcript("retry-complete", "turn_complete", { turnId: streamId, lastAgentMessage: "recovered answer" }, streamId));
            }, 60);
            onTestFinished(() => clearTimeout(timer));
          },
        });
        const originalRequest = daemon.client.request.getMockImplementation()!;
        daemon.client.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
          const result = await originalRequest(method, params);
          if (method === "message.stream" && params?.content === "second step") {
            await retryStarted;
            if (staleOutcome === "reject") throw new Error("late old-turn RPC failure");
            return { ...result, terminal: { code: 1, message: "old turn failed" } };
          }
          return result;
        });
        const code = await run(() => oneShotCLI("second step", [], undefined, { kind: "latest" }), 4000);
        expect(code).toBe(0);
        expect(stdout()).toContain("recovered answer");
        expect(daemon.requests.filter((request) => request.method === "message.stream")).toHaveLength(2);
      });
    });

    it("reuses a live agent for that session and leaves it running", async () => {
      await withOneShotTestEnvironment("agenc-continue-live-", async ({ cwd }) => {
        const home = process.env.AGENC_HOME!;
        const sessionId = "conv-continue02";
        await writeContinuableRollout(home, cwd, sessionId);
        const daemon = installDaemonCliDepsForTest({
          agentId: "agent_live",
          sessionId,
          cwd,
          liveAgent: true,
          liveAgentPath: "/root",
        });
        // The live agent must carry the rollout identity the descriptor proves.
        const rolloutStat = await lstat(
          join(getProjectDir(cwd, undefined, home), "sessions", sessionId, `rollout-2026-09-12T10-00-00-000Z-${sessionId}.jsonl`),
          { bigint: true },
        );
        daemon.findAgentBySessionId.mockImplementation(async () => ({
          agentId: "agent_live",
          agentPath: "/root",
          objective: "live",
          status: "idle",
          createdAt: "2026-09-12T10:00:00.000Z",
          startedAt: "2026-09-12T10:00:00.000Z",
          lastActiveAt: "2026-09-12T10:00:00.000Z",
          cwd,
          activeSessionIds: [sessionId],
          metadata: {
            agentPath: "/root",
            canonicalRolloutPath: join(getProjectDir(cwd, undefined, home), "sessions", sessionId, `rollout-2026-09-12T10-00-00-000Z-${sessionId}.jsonl`),
            canonicalRolloutDev: rolloutStat.dev.toString(10),
            canonicalRolloutIno: rolloutStat.ino.toString(10),
          },
        }));

        const code = await oneShotCLI("third step", [], undefined, { kind: "resume", sessionId });

        expect(code).toBe(0);
        expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
        expect(daemon.requests.find((request) => request.method === "message.stream")?.params).toMatchObject({
          sessionId,
          content: "third step",
        });
        expect(daemon.requests.find((request) => request.method === "agent.stop")).toBeUndefined();
      });
    });

    it("exits 1 with a clear message when there is no session to continue", async () => {
      await withOneShotTestEnvironment("agenc-continue-none-", async ({ stderr }) => {
        const daemon = installDaemonCliDepsForTest({ liveAgent: false });
        expect(await oneShotCLI("anything", [], undefined, { kind: "latest" })).toBe(1);
        expect(stderr()).toContain("agenc: no previous session found for this project");
        expect(await oneShotCLI("anything", [], undefined, { kind: "resume", sessionId: "conv-missing" })).toBe(1);
        expect(stderr()).toContain("session not found in either legacy or hashed project layout: conv-missing");
        expect(daemon.ensureDaemonReady).not.toHaveBeenCalled();
      });
    });
  });

  it("oneShotCLI DENIES an unanswerable permission request and terminates instead of hanging", async () => {
    // Regression for the non-interactive one-shot deadlock: the daemon forces
    // --autonomous, so any tool the model invokes that is not on the (empty by
    // default) unattended allowlist becomes an unanswerable "ask". With no
    // human attached the run used to hang in `running` forever until SIGTERM.
    // The one-shot client must answer with tool.deny (never tool.approve) so
    // the agent continues and produces a terminal status.
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-deny-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-deny-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";

    const agentId = "agent_deny";
    const sessionId = "session_deny";
    const permissionRequestId = "req-deny-1";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      // Only the permission request is delivered up front. The terminal status
      // is withheld until the client answers the tool decision, faithfully
      // modelling the daemon (which keeps the turn suspended while a decision
      // is pending). Without the client-side deny, no terminal status ever
      // arrives and the run hangs — exactly the bug under test.
      oneShotEvents: [
        {
          method: "event.permission_request",
          params: {
            sessionId,
            eventId: "perm_evt",
            agentId,
            requestId: permissionRequestId,
            toolName: "system.bash",
            permissions: ["tool.use"],
          },
        },
      ],
      onToolDecision: ({ method, requestId, emit }) => {
        // The agent resumes only once the tool call is resolved; the daemon
        // then surfaces a terminal status. A real deny lets the agent answer.
        if (method === "tool.deny" && requestId === permissionRequestId) {
          emit({
            method: "event.agent_status",
            params: {
              sessionId,
              eventId: "complete_after_deny",
              agentId,
              status: "idle",
              runStatus: "completed",
              message: "done after denial",
            },
          });
        }
      },
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      // Bound the run so a regression (hang) fails as a timeout rather than
      // stalling the suite.
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 4000),
      );
      const result = await Promise.race([oneShotCLI("run a command"), timeout]);
      // The run must TERMINATE (not hang as a timeout) — the original fix. With
      // PART B the deny-then-gave-up run now also surfaces a NON-ZERO exit so a
      // tool-blocked giveup is distinguishable from a real answer.
      expect(result).not.toBe("timeout");
      expect(result).not.toBe(0);

      const denyCall = daemon.requests.find((r) => r.method === "tool.deny");
      expect(denyCall).toBeDefined();
      expect(denyCall?.params).toEqual(
        expect.objectContaining({
          sessionId,
          requestId: permissionRequestId,
        }),
      );
      // Must DENY, never grant.
      expect(daemon.requests.some((r) => r.method === "tool.approve")).toBe(
        false,
      );
      // The daemon is told up front that nobody can answer, so it hides the
      // tools that exist only to ask a person instead of offering them.
      expect(
        daemon.requests.find((r) => r.method === "agent.create")?.params,
      ).toMatchObject({
        runtimeOptions: expect.objectContaining({ nonInteractive: true }),
      });
    } finally {
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI exits NON-ZERO with a marker after a tool-blocked giveup", async () => {
    // PART B regression: in headless --print mode a task that needs even a
    // read-only tool dead-ends — the daemon forces --autonomous, so the model's
    // tool call resolves to an unanswerable "ask" that the one-shot client must
    // auto-DENY (so the run terminates instead of hanging). The model then gives
    // up and the turn "completes". Before the fix the process exited 0 as if it
    // produced a real answer, so callers could not tell a giveup from a real
    // answer. A run that auto-denied a permission request and then completed
    // must exit NON-ZERO and emit a clear stderr marker.
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-giveup-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-giveup-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";

    const agentId = "agent_giveup";
    const sessionId = "session_giveup";
    const permissionRequestId = "req-giveup-1";
    installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      // Deliver a permission request up front; the terminal "completed" status
      // is withheld until the client answers — modelling the daemon, which keeps
      // the turn suspended while a decision is pending. The deny resumes the
      // turn, the model gives up, and the daemon reports completed.
      oneShotEvents: [
        {
          method: "event.permission_request",
          params: {
            sessionId,
            eventId: "perm_evt",
            agentId,
            requestId: permissionRequestId,
            toolName: "FileRead",
            permissions: ["tool.use"],
          },
        },
      ],
      onToolDecision: ({ method, requestId, emit }) => {
        if (method === "tool.deny" && requestId === permissionRequestId) {
          emit({
            method: "event.agent_status",
            params: {
              sessionId,
              eventId: "complete_after_deny",
              agentId,
              status: "idle",
              runStatus: "completed",
              message: "I could not read the file.",
            },
          });
        }
      },
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 4000),
      );
      const result = await Promise.race([
        oneShotCLI("read the file and summarize it"),
        timeout,
      ]);
      // The tool-blocked giveup must surface as a non-zero exit, NOT 0.
      expect(result).not.toBe(0);
      expect(result).not.toBe("timeout");
      // And a clear stderr marker tells the human how to grant tools.
      const stderrText = stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .join("");
      expect(stderrText).toContain("tool denied in non-interactive mode");
      expect(stderrText).toContain("--permission-mode");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI still exits 0 when no permission request was denied", async () => {
    // PART B guard: a normal run that never auto-denied a tool must keep its
    // success exit code. Only a denied-then-gave-up run signals failure.
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-nodeny-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-nodeny-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";

    const agentId = "agent_nodeny";
    const sessionId = "session_nodeny";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      // No permission request — just an answer + completed status.
      oneShotEvents: [
        {
          method: "event.message_chunk",
          params: {
            sessionId,
            eventId: "delta_ok",
            agentId,
            delta: "here is your answer",
          },
        },
        {
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "complete_ok",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        },
      ],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 4000),
      );
      const result = await Promise.race([
        oneShotCLI("just answer this"),
        timeout,
      ]);
      expect(result).toBe(0);
      // No deny was ever sent.
      expect(daemon.requests.some((r) => r.method === "tool.deny")).toBe(false);
      expect(daemon.requests).toContainEqual({
        method: "agent.stop",
        params: {
          agentId,
          reason: "one_shot_complete",
        },
      });
    } finally {
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI cancels an attached daemon run when no terminal event arrives", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-signal-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-signal-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";

    const agentId = "agent_signal";
    const sessionId = "session_signal";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      oneShotEvents: [],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const existingSigintListeners = new Set(process.listeners("SIGINT"));
      const run = oneShotCLI("wait for a daemon answer");
      const oneShotSigintListener = await waitForValue(
        "one-shot SIGINT listener",
        () =>
          process
            .listeners("SIGINT")
            .find((listener) => !existingSigintListeners.has(listener)) as
            | (() => void)
            | undefined,
      );
      const subscription = await waitForValue(
        "one-shot session subscription",
        () =>
          daemon.client.subscribeToSessionEvents.mock.calls[0] as
            | [string, (event: unknown) => void]
            | undefined,
      );

      oneShotSigintListener();
      const timeout = new Promise<"timeout">((resolve) => {
        timeoutId = setTimeout(() => resolve("timeout"), 2_000);
      });
      const result = await Promise.race([run, timeout]);
      if (timeoutId !== undefined) clearTimeout(timeoutId);

      // Let the pre-fix implementation unwind after a revert-sensitive
      // timeout instead of leaving its daemon wait alive in the test process.
      if (result === "timeout") {
        subscription[1]({
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "cleanup_after_signal_timeout",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        });
        await run;
      }

      expect(result).toBe(130);
      expect(
        daemon.requests.slice(0, 2).map(({ method }) => method),
      ).toEqual(["agent.create", "agent.attach"]);
      expect(
        daemon.requests.filter(({ method }) => method === "agent.stop"),
      ).toEqual([
        {
          method: "agent.stop",
          params: {
            agentId,
            reason: "one_shot_cancelled",
          },
        },
      ]);
      expect(daemon.client.close).toHaveBeenCalledOnce();
      expect(daemon.stopPromptAgent).not.toHaveBeenCalled();
      expect(process.listeners("SIGINT")).not.toContain(oneShotSigintListener);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI cancels an attached daemon run when stdout closes", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-epipe-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-epipe-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";

    const agentId = "agent_epipe";
    const sessionId = "session_epipe";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      oneShotEvents: [],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const destroySpy = vi
      .spyOn(process.stdout, "destroy")
      .mockImplementation(() => process.stdout);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const run = oneShotCLI("wait for a daemon answer");
      const subscription = await waitForValue(
        "one-shot session subscription",
        () =>
          daemon.client.subscribeToSessionEvents.mock.calls[0] as
            | [string, (event: unknown) => void]
            | undefined,
      );
      const handlerState = Symbol.for(
        "agenc.process-output-error-handler.state.v1",
      );
      const outputErrorHandler = process.stdout
        .listeners("error")
        .find((listener) => Reflect.get(listener, handlerState) !== undefined);

      // Let the pre-fix implementation unwind instead of leaking its daemon
      // wait when the canonical output handler is absent or fails to abort it.
      if (outputErrorHandler === undefined) {
        subscription[1]({
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "cleanup_after_missing_epipe_handler",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        });
        await run;
      }
      expect(outputErrorHandler).toBeDefined();
      if (outputErrorHandler === undefined) return;

      outputErrorHandler(
        Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      );
      const timeout = new Promise<"timeout">((resolve) => {
        timeoutId = setTimeout(() => resolve("timeout"), 2_000);
      });
      const result = await Promise.race([run, timeout]);
      if (timeoutId !== undefined) clearTimeout(timeoutId);

      if (result === "timeout") {
        subscription[1]({
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "cleanup_after_epipe_timeout",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        });
        await run;
      }

      expect(result).toBe(0);
      expect(destroySpy).toHaveBeenCalledOnce();
      expect(
        daemon.requests.filter(({ method }) => method === "agent.stop"),
      ).toEqual([
        {
          method: "agent.stop",
          params: {
            agentId,
            reason: "one_shot_cancelled",
          },
        },
      ]);
      expect(daemon.client.close).toHaveBeenCalledOnce();
      expect(daemon.stopPromptAgent).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      exitSpy.mockRestore();
      destroySpy.mockRestore();
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI writes a single final JSON object for --output-format json", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-json-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-json-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.argv = [
      "/usr/bin/node",
      "/opt/agenc/bin/agenc.js",
      "--print",
      "--output-format",
      "json",
      "just answer this",
    ];

    const agentId = "agent_json";
    const sessionId = "session_json";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      oneShotEvents: [
        {
          method: "event.message_chunk",
          params: {
            sessionId,
            eventId: "delta_json",
            agentId,
            delta: "json answer",
          },
        },
        {
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "complete_json",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        },
      ],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await oneShotCLI("just answer this");
      expect(code).toBe(0);
      expect(daemon.requests).toContainEqual(expect.objectContaining({
        method: "agent.create", params: expect.objectContaining({
          runtimeOptions: expect.objectContaining({ exactOutput: true }),
        }),
      }));
      const stdoutText = stdoutSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .join("");
      const result = JSON.parse(stdoutText.trim()) as {
        type: string;
        sessionId: string;
        agentId: string;
        exitCode: number;
        finalMessage: string;
        deniedPermissionRequestIds: unknown[];
        tokenUsage: unknown;
        events: unknown[];
      };
      expect(result).toMatchObject({
        type: "result",
        sessionId,
        agentId,
        exitCode: 0,
        finalMessage: "json answer",
        deniedPermissionRequestIds: [],
      });
      expect(result.tokenUsage).toMatchObject({
        inputTokens: 10,
        outputTokens: 3,
        totalTokens: 13,
        costUsd: 0.001,
      });
      expect(result.events).toHaveLength(2);
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI writes daemon events and final result as JSONL for --output-format stream-json", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-jsonl-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-jsonl-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.argv = [
      "/usr/bin/node",
      "/opt/agenc/bin/agenc.js",
      "--print",
      "--output-format=stream-json",
      "just answer this",
    ];

    const agentId = "agent_jsonl";
    const sessionId = "session_jsonl";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
      oneShotEvents: [
        {
          method: "event.message_chunk",
          params: {
            sessionId,
            eventId: "delta_jsonl_1",
            agentId,
            delta: "stream",
          },
        },
        {
          method: "event.message_chunk",
          params: {
            sessionId,
            eventId: "delta_jsonl_2",
            agentId,
            delta: " answer",
          },
        },
        {
          method: "event.agent_status",
          params: {
            sessionId,
            eventId: "complete_jsonl",
            agentId,
            status: "idle",
            runStatus: "completed",
          },
        },
      ],
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await oneShotCLI("just answer this");
      expect(code).toBe(0);
      expect(daemon.requests).toContainEqual(expect.objectContaining({
        method: "agent.create", params: expect.objectContaining({
          runtimeOptions: expect.objectContaining({ exactOutput: true }),
        }),
      }));
      const lines = stdoutSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatchObject({
        type: "event",
        sessionId,
        agentId,
      });
      expect(lines[0]?.event).toMatchObject({
        method: "event.message_chunk",
      });
      expect(lines.at(-1)).toMatchObject({
        type: "result",
        sessionId,
        agentId,
        exitCode: 0,
        finalMessage: "stream answer",
        deniedPermissionRequestIds: [],
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 3,
          totalTokens: 13,
          costUsd: 0.001,
        },
      });
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("parseStreamJsonPrompt extracts user prompts from JSONL records", () => {
    expect(
      parseStreamJsonPrompt(
        [
          JSON.stringify({
            type: "message",
            role: "user",
            content: [{ type: "text", text: "first prompt" }],
          }),
          JSON.stringify({ type: "input_text", text: "second prompt" }),
        ].join("\n"),
      ),
    ).toBe("first prompt\n\nsecond prompt");
    expect(() => parseStreamJsonPrompt("{not json}\n")).toThrow(
      "invalid stream-json input on line 1",
    );
  });

  it("oneShotCLI rejects invalid structured I/O format values before daemon startup", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-format-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-format-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_format",
      sessionId: "session_format",
      cwd: tmpCwd,
    });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      process.argv = [
        "/usr/bin/node",
        "/opt/agenc/bin/agenc.js",
        "--print",
        "--output-format",
        "yaml",
        "just answer this",
      ];
      await expect(oneShotCLI("just answer this")).resolves.toBe(1);
      expect(
        stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toContain("unknown output format 'yaml'");
      expect(daemon.createConnectedTuiClient).not.toHaveBeenCalled();

      stderrSpy.mockClear();
      process.argv = [
        "/usr/bin/node",
        "/opt/agenc/bin/agenc.js",
        "--print",
        "--input-format",
        "json",
        "just answer this",
      ];
      await expect(oneShotCLI("just answer this")).resolves.toBe(1);
      expect(
        stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toContain("unknown input format 'json'");
      expect(daemon.createConnectedTuiClient).not.toHaveBeenCalled();
    } finally {
      process.argv = prevArgv;
      stderrSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI forwards --permission-mode acceptEdits to agent.create", async () => {
    // PART A regression: the print path previously forwarded only --dangerously-bypass-approvals-and-sandbox/bypass
    // and silently dropped --permission-mode acceptEdits/plan/default. The
    // validated mode must reach agent.create so the daemon honors it (the
    // unattended policy preserves acceptEdits/plan rather than forcing
    // unattended — see applyUnattendedPermissionPolicyToContext).
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-permmode-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-permmode-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.argv = [
      "/usr/bin/node",
      "/opt/agenc/bin/agenc.js",
      "--print",
      "--permission-mode",
      "acceptEdits",
      "do a thing",
    ];

    const agentId = "agent_permmode";
    const sessionId = "session_permmode";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 4000),
      );
      const result = await Promise.race([oneShotCLI("do a thing"), timeout]);
      expect(result).toBe(0);
      const createCall = daemon.requests.find(
        (r) => r.method === "agent.create",
      );
      expect(createCall).toBeDefined();
      expect(
        (createCall?.params as { permissionMode?: string } | undefined)
          ?.permissionMode,
      ).toBe("acceptEdits");
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI keeps bypassPermissions precedence over --permission-mode", async () => {
    // --dangerously-bypass-approvals-and-sandbox must still win: when both --dangerously-bypass-approvals-and-sandbox and --permission-mode acceptEdits
    // are present, the forwarded mode is bypassPermissions (no posture
    // weakening of the existing yolo path).
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-yolo-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-yolo-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.argv = [
      "/usr/bin/node",
      "/opt/agenc/bin/agenc.js",
      "--print",
      "--dangerously-bypass-approvals-and-sandbox",
      "--permission-mode",
      "acceptEdits",
      "do a thing",
    ];

    const agentId = "agent_yolo";
    const sessionId = "session_yolo";
    const daemon = installDaemonCliDepsForTest({
      agentId,
      sessionId,
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 4000),
      );
      const result = await Promise.race([oneShotCLI("do a thing"), timeout]);
      expect(result).toBe(0);
      const createCall = daemon.requests.find(
        (r) => r.method === "agent.create",
      );
      expect(
        (createCall?.params as { permissionMode?: string } | undefined)
          ?.permissionMode,
      ).toBe("bypassPermissions");
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI never forwards a permission bypass token from prompt text", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-prompt-yolo-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-prompt-yolo-cwd-"));
    const prevEnv = { ...process.env };
    const prevArgv = [...process.argv];

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.argv = [
      "/usr/bin/node",
      "/opt/agenc/bin/agenc.js",
      "explain",
      "--dangerously-bypass-approvals-and-sandbox",
      "--permission-mode",
      "bypassPermissions",
    ];

    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_prompt_yolo",
      sessionId: "session_prompt_yolo",
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(
        oneShotCLI("explain --dangerously-bypass-approvals-and-sandbox --permission-mode bypassPermissions"),
      ).resolves.toBe(0);
      const createCall = daemon.requests.find(
        (request) => request.method === "agent.create",
      );
      expect(createCall).toBeDefined();
      expect(
        (createCall?.params as { permissionMode?: string } | undefined)
          ?.permissionMode,
      ).toBeUndefined();
    } finally {
      process.argv = prevArgv;
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry streams startup prompt and images as one daemon message", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-image-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-image-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_image",
      sessionId: "session_image",
      cwd: tmpCwd,
    });

    const waitUntilExit = vi.fn().mockResolvedValue(undefined);
    const unmount = vi.fn();
    const bootTUISpy = vi.fn(async () => ({ unmount, waitUntilExit }));
    vi.doMock("../tui/main.js", () => ({
      bootTUI: bootTUISpy,
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await bootTUIEntry(
        {
          initialPrompt: "describe this",
          startupImages: ["http://127.0.0.1/cat.png"],
        },
        { addDirs: ["../shared workspace", "/tmp/shared"] },
      );
      expect(code).toBe(0);
      expect(daemon.startPromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "describe this",
          cwd: tmpCwd,
          addDirs: ["../shared workspace", "/tmp/shared"],
          initialContent: [
            { type: "text", text: "describe this" },
            {
              type: "image_url",
              image_url: { url: "http://127.0.0.1/cat.png" },
            },
          ],
        }),
      );
      expect(bootTUISpy).toHaveBeenCalledWith(
        expect.not.objectContaining({
          initialPrompt: expect.anything(),
          initialUserMessages: expect.anything(),
        }),
      );
      expect(daemon.requests.map((request) => request.method)).toEqual([
        "agent.list",
        "agent.attach",
        "session.transcript.v2",
      ]);
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each(["shutdown append", "rewritten prefix", "replaced file", "late append"])(
    "resumeTUIEntry preserves source authorization across daemon readiness: %s",
    async (change) => {
      const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-ready-home-"));
      const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-ready-cwd-"));
      const previousEnv = { ...process.env };
      const conversationId = "conv-readyflush1";
      Object.assign(process.env, { AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, AGENC_CLI_ENTRY_DISABLE: "1" });
      const rolloutPath = await writeResumeRolloutForTest(tmpCwd, conversationId, tmpHome);
      if (change === "shutdown append") {
        // Exercise a retained prefix spanning multiple bounded read chunks.
        await appendFile(rolloutPath, `${JSON.stringify({
          type: "response_item", payload: { role: "assistant", content: "x".repeat(70 * 1024) },
        })}\n`);
      }
      const original = await readFile(rolloutPath, "utf8");
      const flushed = `${JSON.stringify({ type: "event", payload: { id: "shutdown-terminal", msg: { type: "run_terminal", payload: { reason: "daemon shutdown" } } } })}\n`;
      const daemon = installDaemonCliDepsForTest({ agentId: conversationId, sessionId: conversationId, cwd: tmpCwd, liveAgent: false });
      daemon.ensureDaemonReady.mockImplementation(() => async () => {
        if (change === "replaced file") {
          await rename(rolloutPath, `${rolloutPath}.replaced`);
          await writeFile(rolloutPath, original + flushed);
        } else if (change === "rewritten prefix") {
          await writeFile(rolloutPath, original.replace("retained prompt", "rewritten input") + flushed);
        } else {
          await appendFile(rolloutPath, flushed);
        }
      });
      if (change === "late append") {
        daemon.findAgentBySessionId.mockImplementation(async () => {
          await appendFile(rolloutPath, flushed);
          return null;
        });
      }
      vi.doMock("../tui/main.js", () => ({ bootTUI: vi.fn(async () => ({ unmount: vi.fn(), waitUntilExit: async () => {} })) }));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        trustWorkspaceForTest(tmpHome, tmpCwd);
        await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(change === "shutdown append" ? 0 : 1);
        if (change === "shutdown append") {
          expect(daemon.resumePromptAgent).toHaveBeenCalledWith(expect.objectContaining({ sourceProof: expect.objectContaining({
            size: String(Buffer.byteLength(original + flushed)),
            sha256: createHash("sha256").update(original + flushed).digest("hex"),
          }) }));
          expect(daemon.requests).toContainEqual(expect.objectContaining({ method: "agent.attach" }));
        } else {
          expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
          expect(stderr).toHaveBeenCalledWith(expect.stringContaining("changed during authorization"));
        }
      } finally {
        stderr.mockRestore();
        vi.doUnmock("../tui/main.js");
        for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
        Object.assign(process.env, previousEnv);
        await rm(tmpHome, { recursive: true, force: true });
        await rm(tmpCwd, { recursive: true, force: true });
      }
    },
  );

  it("resumeTUIEntry cold-restores a retained rollout with no live daemon agent", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-cold-resume-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-cold-resume-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };
    const conversationId = "conv-coldresume1";

    process.argv = [
      "node",
      "agenc",
      "--config",
      "ambient-missing.toml",
      "--provider",
      "openai",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const sessionDir = join(
      getProjectDir(tmpCwd, undefined, tmpHome),
      "sessions",
      conversationId,
    );
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(
        sessionDir,
        `rollout-2026-08-19T00-00-00-000Z-${conversationId}.jsonl`,
      ),
      `${JSON.stringify({
        type: "session_meta",
        payload: {
          sessionId: conversationId,
          timestamp: "2026-08-19T00:00:00.000Z",
          cwd: tmpCwd,
          originator: "agenc-test",
          agencVersion: VERSION,
          rolloutSchemaVersion: 3,
        },
      })}\n` +
        `${JSON.stringify({ role: "user", content: "retained prompt" })}\n`,
      "utf8",
    );

    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: "session_cold_resume",
      cwd: tmpCwd,
      liveAgent: false,
    });
    daemon.ensureDaemonReady.mockImplementation(() => async () => {
      await mkdir(join(tmpCwd, "concurrent-build-output"));
    });
    const waitUntilExit = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit,
      })),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry(
        { resumeId: conversationId },
        {
          provider: "grok",
          model: "grok-4.3",
          addDirs: ["../shared workspace", "/tmp/shared"],
          permissionMode: "plan",
        },
      )).resolves.toBe(0);
      expect(daemon.findAgentBySessionId).toHaveBeenCalledWith(
        daemon.client,
        conversationId,
      );
      expect(daemon.resumePromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: conversationId,
          rolloutPath: join(
            sessionDir,
            `rollout-2026-08-19T00-00-00-000Z-${conversationId}.jsonl`,
          ),
          cwd: tmpCwd,
          provider: "grok",
          model: "grok-4.3",
          addDirs: ["../shared workspace", "/tmp/shared"],
          permissionMode: "plan",
        }),
      );
      expect(daemon.requests).toContainEqual({
        method: "agent.attach",
        params: expect.objectContaining({ agentId: conversationId }),
      });
      expect(waitUntilExit).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("../tui/main.js");
      process.argv = prevArgv;
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("resumeTUIEntry attaches an exactly-bound live recovered runtime", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-live-resume-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-live-resume-cwd-"));
    const prevEnv = { ...process.env };
    const conversationId = "conv-liverecovered1";
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const rolloutPath = await writeResumeRolloutForTest(
      tmpCwd,
      conversationId,
      tmpHome,
    );
    const rolloutIdentity = await lstat(rolloutPath, { bigint: true });
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: conversationId,
      cwd: tmpCwd,
      liveAgent: true,
      liveAgentPath: "/root",
      liveAgentMetadata: {
        agentPath: "/root",
        canonicalRolloutPath: rolloutPath,
        canonicalRolloutDev: rolloutIdentity.dev.toString(10),
        canonicalRolloutIno: rolloutIdentity.ino.toString(10),
      },
    });
    const waitUntilExit = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit,
      })),
    }));
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(
        0,
      );
      expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
      expect(daemon.requests).toContainEqual({
        method: "agent.attach",
        params: expect.objectContaining({ agentId: conversationId }),
      });
      expect(waitUntilExit).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("resumeTUIEntry retains text captured while a large transcript is attaching", async () => {
    const { seedEarlyInput, consumeEarlyInput } = await import("../../src/utils/earlyInput.js");
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-input-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-input-cwd-"));
    const prevEnv = { ...process.env };
    const conversationId = "conv-resumeinput1";
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const rolloutPath = await writeResumeRolloutForTest(tmpCwd, conversationId, tmpHome);
    const identity = await lstat(rolloutPath, { bigint: true });
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId, sessionId: conversationId, cwd: tmpCwd,
      liveAgent: true, liveAgentPath: "/root",
      liveAgentMetadata: {
        agentPath: "/root", canonicalRolloutPath: rolloutPath,
        canonicalRolloutDev: identity.dev.toString(10), canonicalRolloutIno: identity.ino.toString(10),
      },
    });
    const createContext = daemon.createTuiContext.getMockImplementation()!;
    daemon.createTuiContext.mockImplementation(async (...args) => {
      // Input arrives after resume resolution, during the slow attach window.
      seedEarlyInput("Keep this new resume draft 😅\n");
      return createContext(...args);
    });
    const boot = vi.fn(async () => ({ unmount: vi.fn(), waitUntilExit: vi.fn(async () => undefined) }));
    vi.doMock("../tui/main.js", () => ({ bootTUI: boot }));
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(0);
      expect(boot).toHaveBeenCalledWith(expect.objectContaining({ initialComposerText: "Keep this new resume draft 😅\n" }));
      expect(consumeEarlyInput()).toBe("");
    } finally {
      consumeEarlyInput();
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) if (!(key in prevEnv)) delete process.env[key];
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("resumeTUIEntry attaches a matching live agent that wins the cold-resume race", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-raced-resume-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-raced-resume-cwd-"));
    const prevEnv = { ...process.env };
    const conversationId = "conv-racedresume1";
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const rolloutPath = await writeResumeRolloutForTest(
      tmpCwd,
      conversationId,
      tmpHome,
    );
    const rolloutIdentity = await lstat(rolloutPath, { bigint: true });
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: conversationId,
      cwd: tmpCwd,
      liveAgent: false,
      resumePromptAgentError: new AgenCDaemonResponseError({
        code: -32602,
        message: `canonical session ${conversationId} already has a live daemon agent`,
        data: { code: "CANONICAL_SESSION_ALREADY_ACTIVE" },
      }),
    });
    daemon.findAgentBySessionId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        agentId: conversationId,
        agentPath: "/root",
        objective: "retained prompt",
        status: "running",
        createdAt: "2026-08-19T00:00:00.000Z",
        cwd: tmpCwd,
        activeSessionIds: [conversationId],
        metadata: {
          agentPath: "/root",
          canonicalRolloutPath: rolloutPath,
          canonicalRolloutDev: rolloutIdentity.dev.toString(10),
          canonicalRolloutIno: rolloutIdentity.ino.toString(10),
        },
      });
    const waitUntilExit = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit,
      })),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(
        0,
      );
      expect(daemon.resumePromptAgent).toHaveBeenCalledOnce();
      expect(daemon.findAgentBySessionId).toHaveBeenCalledTimes(2);
      expect(daemon.requests).toContainEqual({
        method: "agent.attach",
        params: expect.objectContaining({ agentId: conversationId }),
      });
      expect(waitUntilExit).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "different resume authority",
      error: new AgenCDaemonResponseError({
        code: -32602,
        message: "canonical session is already being resumed with different authority",
        data: { code: "INVALID_ARGUMENT" },
      }),
    },
    {
      label: "an unrelated restore failure",
      error: new Error("restore failed after bootstrap"),
    },
  ])(
    "resumeTUIEntry does not mask $label when a live agent appears",
    async ({ error }) => {
      const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-race-deny-home-"));
      const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-race-deny-cwd-"));
      const prevEnv = { ...process.env };
      const conversationId = "conv-racedenied1";
      process.env.AGENC_HOME = tmpHome;
      process.env.AGENC_WORKSPACE = tmpCwd;
      process.env.AGENC_CLI_ENTRY_DISABLE = "1";
      const rolloutPath = await writeResumeRolloutForTest(
        tmpCwd,
        conversationId,
        tmpHome,
      );
      const rolloutIdentity = await lstat(rolloutPath, { bigint: true });
      const daemon = installDaemonCliDepsForTest({
        agentId: conversationId,
        sessionId: conversationId,
        cwd: tmpCwd,
        liveAgent: false,
        resumePromptAgentError: error,
      });
      daemon.findAgentBySessionId
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          agentId: conversationId,
          agentPath: "/root",
          objective: "retained prompt",
          status: "running",
          createdAt: "2026-08-19T00:00:00.000Z",
          cwd: tmpCwd,
          activeSessionIds: [conversationId],
          metadata: {
            agentPath: "/root",
            canonicalRolloutPath: rolloutPath,
            canonicalRolloutDev: rolloutIdentity.dev.toString(10),
            canonicalRolloutIno: rolloutIdentity.ino.toString(10),
          },
        });
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      try {
        trustWorkspaceForTest(tmpHome, tmpCwd);
        await expect(
          resumeTUIEntry({ resumeId: conversationId }),
        ).resolves.toBe(1);
        expect(daemon.resumePromptAgent).toHaveBeenCalledOnce();
        expect(daemon.findAgentBySessionId).toHaveBeenCalledOnce();
        expect(daemon.requests).not.toContainEqual(
          expect.objectContaining({ method: "agent.attach" }),
        );
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringContaining(error.message),
        );
      } finally {
        stderrSpy.mockRestore();
        for (const key of Object.keys(process.env)) {
          if (!(key in prevEnv)) delete process.env[key];
        }
        Object.assign(process.env, prevEnv);
        await rm(tmpHome, { recursive: true, force: true });
        await rm(tmpCwd, { recursive: true, force: true });
      }
    },
  );

  it("fails transcript restoration before allocating local TUI resources", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-transcript-failure-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-transcript-failure-cwd-"));
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_transcript_failure",
      sessionId: "session_transcript_failure",
      cwd: tmpCwd,
      requestErrors: { "session.transcript.v2": new Error("transcript unavailable") },
    });
    const bootTUI = vi.fn(async () => ({ unmount: vi.fn(), waitUntilExit: async () => undefined }));
    vi.doMock("../tui/main.js", () => ({ bootTUI }));
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(attachAgentTuiEntry({
        agentId: "agent_transcript_failure",
        clientId: "client_transcript_failure",
        env: { AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, HOME: tmpHome },
      })).rejects.toThrow("transcript unavailable");
      expect(daemon.createTuiContext).not.toHaveBeenCalled();
      expect(daemon.client.close).toHaveBeenCalledOnce();
      expect(bootTUI).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../tui/main.js");
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("resolves a 400,000-byte answer before the CLI attach validates its snapshot", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-artifact-attach-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-artifact-attach-cwd-"));
    const daemon = installDaemonCliDepsForTest({ agentId: "agent_artifact_attach", sessionId: "session_artifact_attach", cwd: tmpCwd });
    const answer = "A".repeat(400_000);
    const id = createHash("sha256").update(answer).digest("hex");
    const originalRequest = daemon.client.request.getMockImplementation()!;
    daemon.client.request.mockImplementation(async (method, params) => {
      if (method === "session.transcript.v2") return {
        schemaVersion: 2, sessionId: daemon.sessionId, runId: daemon.runtimeSessionId,
        historyEpoch: "artifact_epoch", asOfSequence: 1,
        messages: [{ messageId: "answer", commitEventId: "event:1", role: "assistant", text: "[truncated]", textArtifact: { id, digest: id, size: 400_000, mimeType: "text/plain" }, committedSequence: 1 }],
      };
      if (method === "session.artifact.read") return {
        sessionId: daemon.sessionId, id, encoding: "base64", data: Buffer.from(answer).toString("base64"),
        size: 400_000, offset: 0, nextOffset: null,
      };
      return originalRequest(method, params);
    });
    const received: unknown[] = [];
    vi.doMock("../tui/main.js", () => ({ bootTUI: vi.fn(async (options: { session: { getInitialTranscriptEvents(): readonly unknown[] } }) => {
      received.push(...options.session.getInitialTranscriptEvents());
      return { unmount: vi.fn(), waitUntilExit: async () => undefined };
    }) }));
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(attachAgentTuiEntry({
        agentId: daemon.agentId, clientId: "client_artifact_attach",
        env: { AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, HOME: tmpHome },
      })).resolves.toBe(0);
      expect(daemon.client.request).toHaveBeenCalledWith("session.artifact.read", { sessionId: daemon.sessionId, id, offset: 0, length: 524_288 });
      expect(received).toEqual([{ id: "snapshot:artifact_epoch:answer", type: "agent_message", payload: { message: answer } }]);
    } finally {
      vi.doUnmock("../tui/main.js");
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("attach binds local TUI work to the daemon session runtime options", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-bare-attach-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-bare-attach-cwd-"));
    const prevEnv = { ...process.env };
    const runtimeOptions = resolveAgentRuntimeOptions({}, { simpleMode: true });
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_bare_attach",
      model: "grok-4.6",
      sessionId: "session_bare_attach",
      cwd: tmpCwd,
      runtimeOptions,
    });
    const observedBareMode: boolean[] = [];
    const observedTranscript: unknown[] = [];
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (options: { session: { getInitialTranscriptEvents(): readonly unknown[] } }) => {
        observedBareMode.push(isBareMode());
        observedTranscript.push(...options.session.getInitialTranscriptEvents());
        return {
          unmount: vi.fn(),
          waitUntilExit: async () => {
            observedBareMode.push(isBareMode());
          },
        };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(
        attachAgentTuiEntry({
          agentId: "agent_bare_attach",
          clientId: "client_bare_attach",
          env: {
            AGENC_HOME: tmpHome,
            AGENC_WORKSPACE: tmpCwd,
            HOME: tmpHome,
          },
        }),
      ).resolves.toBe(0);
      expect(daemon.createTuiContext).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeOptions,
          runtimeSettings: expect.objectContaining({
            permissionMode: "default",
            model: "grok-4.6",
            provider: "grok",
          }),
        }),
      );
      expect(observedBareMode).toEqual([true, true]);
      expect(observedTranscript).toEqual([
        { id: "snapshot:test_epoch:prior_user", type: "user_message", payload: { message: "Earlier request", canonicalUserMessageId: "prior_user" } },
        { id: "snapshot:test_epoch:prior_assistant", type: "agent_message", payload: { message: "Earlier answer" } },
      ]);
      await expect(
        attachAgentTuiEntry({
          agentId: "agent_bare_attach",
          clientId: "client_conflicting_attach",
          env: {
            AGENC_HOME: tmpHome,
            AGENC_WORKSPACE: tmpCwd,
            HOME: tmpHome,
          },
          runtimeOptions: resolveAgentRuntimeOptions({}),
        }),
      ).rejects.toThrow("runtime options disagree");
      expect(daemon.createTuiContext).toHaveBeenCalledOnce();
      await expect(
        attachAgentTuiEntry({
          agentId: "agent_bare_attach",
          clientId: "client_provider_conflicting_attach",
          env: {
            AGENC_HOME: tmpHome,
            AGENC_WORKSPACE: tmpCwd,
            HOME: tmpHome,
          },
          startupCliFlags: { provider: "openai" },
        }),
      ).rejects.toThrow(
        "attach-time provider openai disagrees with live daemon provider grok",
      );
      expect(daemon.createTuiContext).toHaveBeenCalledOnce();
      const attachWithModel = (clientId: string, model: string) =>
        attachAgentTuiEntry({
          agentId: "agent_bare_attach",
          clientId,
          env: {
            AGENC_HOME: tmpHome,
            AGENC_WORKSPACE: tmpCwd,
            HOME: tmpHome,
          },
          startupCliFlags: { model },
        });
      await expect(attachWithModel("client_qualified_provider", "openai:gpt-6.1-sol")).rejects.toThrow(
        "attach-time provider openai disagrees with live daemon provider grok",
      );
      await expect(attachWithModel("client_qualified_model", "grok:grok-4.7")).rejects.toThrow(
        "attach-time model grok-4.7 disagrees with live daemon model grok-4.6",
      );
      expect(daemon.createTuiContext).toHaveBeenCalledOnce();
      // Rerunning the same `--model provider:id` command with --continue
      // names the live session's model and attaches.
      await expect(attachWithModel("client_qualified_same", "grok:grok-4.6")).resolves.toBe(0);
      expect(daemon.createTuiContext).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("main --resume trusts only the resolved target workspace", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-trust-home-"));
    const currentCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-current-"));
    const targetCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-target-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };
    const prevStdinIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    );
    const conversationId = "conv-targettrust1";
    process.argv = [
      process.argv[0] ?? "node",
      "agenc-test-entry",
      `--resume=${conversationId}`,
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = currentCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.env.AGENC_DAEMON_AUTOSTART = "0";
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    await mkdir(join(currentCwd, ".git"));
    await mkdir(join(targetCwd, ".git"));
    const rolloutPath = await writeResumeRolloutForTest(
      targetCwd,
      conversationId,
      tmpHome,
    );
    const rolloutIdentity = await lstat(rolloutPath, { bigint: true });
    trustWorkspaceForTest(tmpHome, targetCwd);
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: conversationId,
      cwd: targetCwd,
      liveAgent: true,
      liveAgentPath: "/root",
      liveAgentMetadata: {
        agentPath: "/root",
        canonicalRolloutPath: rolloutPath,
        canonicalRolloutDev: rolloutIdentity.dev.toString(10),
        canonicalRolloutIno: rolloutIdentity.ino.toString(10),
      },
    });
    const waitUntilExit = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit,
      })),
    }));
    try {
      expect(
        classifyCLI({
          argv: process.argv,
          isTTY: Boolean(process.stdin.isTTY),
          isStdoutTTY: Boolean(process.stdout.isTTY),
        }),
      ).toEqual({ kind: "resumeTUI", args: { resumeId: conversationId } });
      expect(
        isProjectTrustedSync({
          agencHome: tmpHome,
          cwd: currentCwd,
          env: process.env,
        }),
      ).toBe(false);
      await expect(main()).resolves.toBe(0);
      expect(
        isProjectTrustedSync({
          agencHome: tmpHome,
          cwd: currentCwd,
          env: process.env,
        }),
      ).toBe(false);
      expect(
        isProjectTrustedSync({
          agencHome: tmpHome,
          cwd: targetCwd,
          env: process.env,
        }),
      ).toBe(true);
      expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
      expect(daemon.requests).toContainEqual({
        method: "agent.attach",
        params: expect.objectContaining({ agentId: conversationId }),
      });
      expect(waitUntilExit).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("../tui/main.js");
      process.argv = prevArgv;
      if (prevStdinIsTTY === undefined) {
        delete (process.stdin as { isTTY?: boolean }).isTTY;
      } else {
        Object.defineProperty(process.stdin, "isTTY", prevStdinIsTTY);
      }
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(currentCwd, { recursive: true, force: true });
      await rm(targetCwd, { recursive: true, force: true });
    }
  });

  it("resumeTUIEntry refuses a same-id live agent bound to another rollout", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-live-mismatch-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-live-mismatch-cwd-"));
    const prevEnv = { ...process.env };
    const conversationId = "conv-livemismatch1";
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const rolloutPath = await writeResumeRolloutForTest(
      tmpCwd,
      conversationId,
      tmpHome,
    );
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: conversationId,
      cwd: tmpCwd,
      liveAgent: true,
      liveAgentPath: "/root",
      liveAgentMetadata: {
        agentPath: "/root",
        canonicalRolloutPath: `${rolloutPath}.different-generation`,
        canonicalRolloutDev: "1",
        canonicalRolloutIno: "1",
      },
    });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(
        1,
      );
      expect(daemon.findAgentBySessionId).toHaveBeenCalledOnce();
      expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
      expect(daemon.requests).not.toContainEqual(
        expect.objectContaining({ method: "agent.attach" }),
      );
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining("does not match the trusted resume workspace"),
      );
    } finally {
      stderrSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("resumeTUIEntry detects a workspace swap after trust before daemon create", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-cwd-swap-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-cwd-swap-cwd-"));
    const parkedCwd = `${tmpCwd}.parked`;
    const prevEnv = { ...process.env };
    const conversationId = "conv-cwdswap1";
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    await writeResumeRolloutForTest(tmpCwd, conversationId, tmpHome);
    const daemon = installDaemonCliDepsForTest({
      agentId: conversationId,
      sessionId: conversationId,
      cwd: tmpCwd,
      liveAgent: false,
    });
    daemon.ensureDaemonReady.mockImplementation(() => async () => {
      await rename(tmpCwd, parkedCwd);
      await mkdir(tmpCwd);
    });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(resumeTUIEntry({ resumeId: conversationId })).resolves.toBe(
        1,
      );
      expect(daemon.createConnectedTuiClient).not.toHaveBeenCalled();
      expect(daemon.resumePromptAgent).not.toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining("workspace changed during authorization"),
      );
    } finally {
      stderrSpy.mockRestore();
      await rm(tmpCwd, { recursive: true, force: true });
      await rename(parkedCwd, tmpCwd).catch(() => {});
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI treats slash-prefixed filesystem paths as normal prompt input", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-slash-path-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-slash-path-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    await writeFile(join(tmpCwd, "notes.txt"), "hello\n", "utf8");
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_slash_path",
      sessionId: "session_slash_path",
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await oneShotCLI("/notes.txt");
      expect(code).toBe(0);
      expect(daemon.requests[0]).toEqual({
        method: "agent.create",
        params: expect.objectContaining({
          objective: "/notes.txt",
          instructions: "/notes.txt",
          cwd: tmpCwd,
          metadata: { source: "agenc.prompt", mode: "one-shot" },
        }),
      });
      expect(daemon.requests[1]).toEqual(
        expect.objectContaining({
          method: "agent.attach",
          params: expect.objectContaining({ agentId: "agent_slash_path" }),
        }),
      );
    } finally {
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("oneShotCLI streams startup prompt and images to the daemon session", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-image-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-image-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.OPENAI_API_KEY = "stub-openai-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_one_shot_image",
      sessionId: "session_one_shot_image",
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await oneShotCLI(
        "describe this",
        ["http://127.0.0.1/cat.png"],
        { addDirs: ["../shared workspace", "/tmp/shared"] },
      );
      expect(code).toBe(0);
      expect(daemon.requests[0]).toEqual({
        method: "agent.create",
        params: expect.objectContaining({
          objective: "describe this",
          instructions: "describe this",
          cwd: tmpCwd,
          addDirs: ["../shared workspace", "/tmp/shared"],
          initialContent: [
            { type: "text", text: "describe this" },
            {
              type: "image_url",
              image_url: { url: "http://127.0.0.1/cat.png" },
            },
          ],
          metadata: { source: "agenc.prompt", mode: "one-shot" },
        }),
      });
      expect(daemon.requests[1]).toEqual(
        expect.objectContaining({ method: "agent.attach" }),
      );
    } finally {
      stdoutSpy.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each([0, 1, 130])("preserves mounted resumed TUI exit code %s without reopening", async (code) => {
    const resumeTui = vi.fn(async () => code);
    const createTuiContext = vi.fn(async () => { throw new Error("unexpected idle reboot"); });
    __setDaemonCliDepsForTest({ resumeTui, createTuiContext });
    setPendingResumeSessionId("conv-resumed-exit");
    try {
      await expect(exitOrResumeAfterTui(0, {})).resolves.toBe(code);
      expect(resumeTui).toHaveBeenCalledWith({ resumeId: "conv-resumed-exit" }, {}, { throwOnOpenFailure: true });
      expect(createTuiContext).not.toHaveBeenCalled();
    } finally {
      resetPendingResumeSessionIdForTestingOnly();
      __setDaemonCliDepsForTest(null);
    }
  });

  it("does not mistake a resumed renderer failure for a resume open failure", async () => {
    const error = new Error("mounted renderer failed");
    __setDaemonCliDepsForTest({ resumeTui: async () => { throw error; } });
    setPendingResumeSessionId("conv-renderer-failure");
    try {
      await expect(exitOrResumeAfterTui(0, {})).rejects.toBe(error);
    } finally {
      resetPendingResumeSessionIdForTestingOnly();
      __setDaemonCliDepsForTest(null);
    }
  });

  it("reports an unmounted resume resolution failure with its typed open error", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-missing-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-resume-missing-cwd-"));
    const prevEnv = { ...process.env };
    Object.assign(process.env, { AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, AGENC_CLI_ENTRY_DISABLE: "1" });
    try {
      await expect(resumeTUIEntry({ resumeId: "conv-missing" }, {}, { throwOnOpenFailure: true })).rejects.toBeInstanceOf(ResumeTuiOpenError);
      await expect(resumeTUIEntry({ resumeId: "conv-missing" }, {})).resolves.toBe(1);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in prevEnv)) delete process.env[key];
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true });
      await rm(tmpCwd, { recursive: true });
    }
  });

  it("bootTUIEntry opens an idle daemon-backed TUI without starting a prompt agent", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-idle-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-idle-cwd-"));
    const sessionTempRoot = await mkdtemp(
      join(canonicalTmpdir(), "agenc-tui-idle-session-temp-"),
    );
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_TMPDIR = sessionTempRoot;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_idle",
      sessionId: "session_tui_idle",
      cwd: tmpCwd,
    });

    const observedTempRoots: string[] = [];
    const waitUntilExit = vi.fn(async () => {
      await Promise.resolve();
      observedTempRoots.push(resolveSessionTempRoot());
    });
    const unmount = vi.fn();
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async ({ session }: { session: {
        listDaemonSessionProcesses(): Promise<unknown>;
        stopDaemonSessionProcess(taskId: string): Promise<unknown>;
      } }) => {
        observedTempRoots.push(resolveSessionTempRoot());
        await expect(session.listDaemonSessionProcesses()).resolves.toBeUndefined();
        await expect(session.stopDaemonSessionProcess("unknown-process")).rejects.toThrow("No live daemon session");
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const code = await bootTUIEntry({});
      expect(code).toBe(0);
      expect(daemon.startPromptAgent).not.toHaveBeenCalled();
      expect(daemon.createConnectedTuiClient).not.toHaveBeenCalled();
      expect(daemon.requests).toEqual([]);
      expect(waitUntilExit).toHaveBeenCalledTimes(1);
      expect(observedTempRoots).toEqual([sessionTempRoot, sessionTempRoot]);
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
      await rm(sessionTempRoot, { recursive: true, force: true });
    }
  });

  it("attaches a worktree child with separate execution and role workspaces", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-role-home-"));
    const authority = await mkdtemp(
      join(canonicalTmpdir(), "agenc-tui-role-authority-"),
    );
    const worktree = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-role-worktree-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = worktree;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_worktree_child",
      sessionId: "session_worktree_child",
      cwd: worktree,
      roleWorkspaceCwd: authority,
    });
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit: vi.fn().mockResolvedValue(undefined),
      })),
    }));

    try {
      trustWorkspaceForTest(tmpHome, worktree);
      trustWorkspaceForTest(tmpHome, authority);
      await expect(bootTUIEntry({ initialPrompt: "inspect" })).resolves.toBe(0);
      expect(daemon.createTuiContext).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: worktree,
          roleWorkspace: { id: authority, cwd: authority },
        }),
      );
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(authority, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry starts a daemon prompt agent on first ordinary TUI input", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-slash-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-slash-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_slash",
      sessionId: "session_tui_slash",
      cwd: tmpCwd,
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
      subscribeToEvents?: (cb: (event: { type: string }) => void) => () => void;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );

      await session.submit?.("hello daemon");

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      expect(daemon.startPromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "hello daemon",
          cwd: tmpCwd,
          provider: "grok",
          model: "grok-4.3",
          initialContent: "hello daemon",
        }),
      );
      expect(daemon.requests.map((request) => request.method)).toEqual([
        "agent.attach",
        "session.mcp.status",
      ]);
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each([
    ["no flag and no light_mode starts Light", [] as string[], undefined, true],
    ["--standard starts standard", ["--standard"], undefined, false],
    ["light_mode = false starts standard", [] as string[], false, false],
    ["--light wins over light_mode = false", ["--light"], false, true],
  ])("bootTUIEntry settles a new idle TUI session's mode: %s", async (_label, flags, lightModeConfig, expected) => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mode-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mode-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = ["node", "agenc", ...flags];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_mode",
      sessionId: "session_tui_mode",
      cwd: tmpCwd,
      ...(lightModeConfig !== undefined ? { lightModeConfig } : {}),
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
      services?: { runtimeOptions?: { lightMode?: boolean } };
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount: vi.fn(), waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );
      // The footer reads this before the first prompt creates the session.
      expect(session.services?.runtimeOptions?.lightMode).toBe(expected);
      await session.submit?.("hello daemon");
      resolveExit?.();
      await expect(pending).resolves.toBe(0);
      expect(daemon.startPromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeOptions: expect.objectContaining({ lightMode: expected }),
        }),
      );
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each([
    ["no light_mode starts Light", undefined, [] as string[], true],
    ["light_mode = false starts standard", false, [] as string[], false],
    ["--light wins over light_mode = false", false, ["--light"], true],
  ])("bootTUIEntry settles a new TUI session started with a prompt: %s", async (_label, configured, flags, expected) => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mode-prompt-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mode-prompt-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = ["node", "agenc", ...flags, "inspect"];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    if (configured !== undefined) {
      await writeFile(join(tmpHome, "config.toml"), `config_version = 2\nlight_mode = ${configured}\n`);
    }
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_mode_prompt",
      sessionId: "session_tui_mode_prompt",
      cwd: tmpCwd,
    });
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => ({
        unmount: vi.fn(),
        waitUntilExit: vi.fn().mockResolvedValue(undefined),
      })),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(bootTUIEntry({ initialPrompt: "inspect" })).resolves.toBe(0);
      expect(daemon.startPromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeOptions: expect.objectContaining({ lightMode: expected }),
        }),
      );
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry opens with the prompt typed in when its provider is one AgenC no longer has", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-removed-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-removed-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = ["node", "agenc", "fix the tests"];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    await writeFile(
      join(tmpHome, "config.toml"),
      'config_version = 2\nmodel_provider = "amazon-bedrock"\nmodel = "amazon.nova-pro-v1:0"\n',
    );
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_removed",
      sessionId: "session_tui_removed",
      cwd: tmpCwd,
    });
    const bootTUI = vi.fn(async (_options: Record<string, unknown>) => ({
      unmount: vi.fn(),
      waitUntilExit: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("../tui/main.js", () => ({ bootTUI }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(bootTUIEntry({ initialPrompt: "fix the tests" })).resolves.toBe(0);
      expect(bootTUI).toHaveBeenCalledWith(
        expect.objectContaining({ initialComposerText: "fix the tests" }),
      );
      expect(daemon.startPromptAgent).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry provisions the daemon session while an interactive user types", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-prewarm-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-prewarm-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.env.AGENC_ONBOARDING = "0";
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_prewarm",
      sessionId: "session_tui_prewarm",
      cwd: tmpCwd,
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );
      // Before any input, the session the first prompt needs is provisioned.
      await waitForValue("prewarmed attach", () =>
        daemon.requests.some((request) => request.method === "agent.attach")
          ? true
          : null,
      );
      expect(daemon.startPromptAgent).toHaveBeenCalledOnce();
      expect(daemon.startPromptAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "Interactive session",
          cwd: tmpCwd,
          provider: "grok",
          model: "grok-4.3",
          deferInitialTurn: true,
        }),
      );

      await session.submit?.("hello daemon");

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      // The first prompt starts its turn on that session: no second create.
      expect(daemon.startPromptAgent).toHaveBeenCalledOnce();
      const stream = daemon.requests.find(
        (request) => request.method === "message.stream",
      );
      expect(stream?.params).toMatchObject({
        sessionId: "session_tui_prewarm",
        content: "hello daemon",
      });
    } finally {
      vi.doUnmock("../tui/main.js");
      if (ttyDescriptor === undefined) {
        Reflect.deleteProperty(process.stdin, "isTTY");
      } else {
        Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
      }
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry forwards deferred session cancel to the live daemon session", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-cancel-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-cancel-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_cancel",
      sessionId: "session_tui_cancel",
      cwd: tmpCwd,
      oneShotEvents: [{
        method: "event.session_event",
        params: {
          sessionId: "session_tui_cancel", eventId: "cancel-turn-started", turnId: "cancel-turn",
          event: { id: "cancel-turn-started", type: "turn_started", payload: { turnId: "cancel-turn" } },
        },
      }],
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
      cancelActiveTurn?: (reason?: string) => Promise<void>;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );

      await session.submit?.("hello daemon");
      await session.cancelActiveTurn?.("interrupted");

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      expect(daemon.requests.map((request) => request.method)).toEqual([
        "agent.attach",
        "session.mcp.status",
        "session.cancelTurn",
      ]);
      expect(daemon.requests.at(2)?.params).toEqual({
        sessionId: "session_tui_cancel",
        expectedTurnId: "cancel-turn",
        reason: "interrupted",
      });
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry reopens deferred TUI sessions after daemon session loss", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-stale-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-stale-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_stale",
      sessionId: "session_tui_stale",
      cwd: tmpCwd,
      requestErrors: {
        "message.stream": [
          new Error(
            "AgenC daemon session not found or closed: session_tui_stale",
          ),
        ],
      },
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );

      await session.submit?.("first daemon prompt");
      await expect(
        session.submit?.("second daemon prompt"),
      ).resolves.toBeUndefined();

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      expect(daemon.startPromptAgent).toHaveBeenCalledTimes(2);
      expect(daemon.startPromptAgent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          prompt: "second daemon prompt",
          cwd: tmpCwd,
          provider: "grok",
          model: "grok-4.3",
          initialContent: "second daemon prompt",
        }),
      );
      expect(daemon.requests.map((request) => request.method)).toEqual([
        "agent.attach",
        "session.mcp.status",
        "message.stream",
        "agent.attach",
        "session.mcp.status",
      ]);
      expect(daemon.createConnectedTuiClient).toHaveBeenCalledTimes(2);
      expect(daemon.client.close).toHaveBeenCalled();
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry never serializes MCP configuration into daemon env", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mcp-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-mcp-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const mcpConfig = {
      name: "audit-ping",
      transport: "stdio",
      command: "node",
      args: [join(tmpCwd, ".agenc/mcp/audit-ping.mjs")],
      enabled: true,
    };
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_mcp",
      sessionId: "session_tui_mcp",
      cwd: tmpCwd,
      mcpManager: {
        getConfiguredServers: () => [mcpConfig],
      },
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );

      await session.submit?.("use the audit MCP tool");

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      const env = daemon.startPromptAgent.mock.calls[0]?.[0].env as
        NodeJS.ProcessEnv | undefined;
      expect(env).not.toHaveProperty("AGENC_MCP_SERVERS");
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("bootTUIEntry publishes deferred local transcript events before daemon startup", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-local-emit-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-local-emit-cwd-"));
    const prevArgv = process.argv;
    const prevEnv = { ...process.env };

    process.argv = [
      "node",
      "agenc",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_tui_local_emit",
      sessionId: "session_tui_local_emit",
      cwd: tmpCwd,
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    const unmount = vi.fn();
    let capturedSession: {
      emit?: (event: unknown) => void;
      subscribeToEvents?: (cb: (event: unknown) => void) => () => void;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount, waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );
      const localEvents: unknown[] = [];
      const unsubscribe = session.subscribeToEvents?.((event) => {
        localEvents.push(event);
      });
      const event = {
        id: "local-bash-output",
        msg: {
          type: "user_message",
          payload: {
            message: "<bash-stdout>WBANCHOR-001</bash-stdout>",
            displayText: "<bash-stdout>WBANCHOR-001</bash-stdout>",
          },
        },
      };

      session.emit?.(event);
      unsubscribe?.();

      resolveExit?.();
      const code = await pending;
      expect(code).toBe(0);
      expect(daemon.startPromptAgent).not.toHaveBeenCalled();
      expect(localEvents).toEqual([event]);
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      process.argv = prevArgv;
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it.each(["/help", "/permissions"])(
    "bootTUIEntry does not send first %s input as a daemon prompt",
    async (slashInput) => {
      const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-permissions-"));
      const tmpCwd = await mkdtemp(
        join(canonicalTmpdir(), "agenc-tui-permissions-cwd-"),
      );
      const prevArgv = process.argv;
      const prevEnv = { ...process.env };
      process.argv = ["node", "agenc", "--provider", "grok"];
      process.env.HOME = tmpHome;
      process.env.USERPROFILE = tmpHome;
      process.env.AGENC_HOME = tmpHome;
      process.env.AGENC_WORKSPACE = tmpCwd;
      process.env.XAI_API_KEY = "test-key";
      const daemon = installDaemonCliDepsForTest({
        agentId: "agent_permissions",
        sessionId: "session_permissions",
        cwd: tmpCwd,
      });

      let resolveExit: (() => void) | undefined;
      const waitUntilExit = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveExit = resolve;
          }),
      );
      const unmount = vi.fn();
      let capturedSession: {
        submit?: (message: string) => Promise<void>;
        subscribeToEvents?: (
          cb: (event: { type: string; [key: string]: unknown }) => void,
        ) => () => void;
      } | null = null;
      vi.doMock("../tui/main.js", () => ({
        bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
          capturedSession = opts.session as typeof capturedSession;
          return { unmount, waitUntilExit };
        }),
      }));

      try {
        trustWorkspaceForTest(tmpHome, tmpCwd);
        const pending = bootTUIEntry({});
        const session = await waitForValue(
          "deferred TUI session",
          () => capturedSession,
        );
        const localEvents: Array<{
          readonly type?: string;
          readonly input?: string;
          readonly result?: { readonly kind?: string };
        }> = [];
        const unsubscribe = session.subscribeToEvents?.((event) => {
          localEvents.push(event);
        });

        await session.submit?.(slashInput);
        unsubscribe?.();

        resolveExit?.();
        const code = await pending;
        expect(code).toBe(0);
        expect(daemon.startPromptAgent).not.toHaveBeenCalled();
        expect(daemon.requests).toEqual([]);
        expect(localEvents).toEqual([
          expect.objectContaining({
            type: "slash_result",
            input: slashInput,
            result: expect.objectContaining({ kind: "text" }),
          }),
        ]);
      } finally {
        process.argv = prevArgv;
        vi.doUnmock("../tui/main.js");
        for (const key of Object.keys(process.env)) {
          if (!(key in prevEnv)) delete process.env[key];
        }
        Object.assign(process.env, prevEnv);
        await rm(tmpHome, { recursive: true, force: true });
        await rm(tmpCwd, { recursive: true, force: true });
      }
    },
  );

  it("stops the daemon agent when deferred TUI client connection fails", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-connect-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-connect-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_connect_failure",
      sessionId: "session_connect_failure",
      cwd: tmpCwd,
      createConnectedTuiClientError: new Error("connect failed"),
    });

    let resolveExit: (() => void) | undefined;
    const waitUntilExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveExit = resolve;
        }),
    );
    let capturedSession: {
      submit?: (message: string) => Promise<void>;
    } | null = null;
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async (opts: { session: typeof capturedSession }) => {
        capturedSession = opts.session as typeof capturedSession;
        return { unmount: vi.fn(), waitUntilExit };
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      const pending = bootTUIEntry({});
      const session = await waitForValue(
        "deferred TUI session",
        () => capturedSession,
      );
      await expect(session.submit?.("hello daemon")).rejects.toThrow(
        "connect failed",
      );
      resolveExit?.();
      await expect(pending).resolves.toBe(0);
      expect(daemon.stopPromptAgent).toHaveBeenCalledWith({
        agentId: "agent_connect_failure",
        reason: "tui_startup_failed",
        env: process.env,
        signal: expect.any(AbortSignal),
        timeoutMs: expect.any(Number),
      });
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("stops the daemon agent when eager TUI attach fails", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-attach-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-attach-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_attach_failure",
      sessionId: "session_attach_failure",
      cwd: tmpCwd,
      requestErrors: { "agent.attach": new Error("attach failed") },
    });

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(
        bootTUIEntry({ initialPrompt: "queue this" }),
      ).rejects.toThrow("attach failed");
      expect(daemon.stopPromptAgent).toHaveBeenCalledWith({
        agentId: "agent_attach_failure",
        reason: "tui_startup_failed",
        env: process.env,
        signal: expect.any(AbortSignal),
        timeoutMs: expect.any(Number),
      });
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("stops the daemon agent when eager TUI boot fails after attach", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-boot-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-tui-boot-cwd-"));
    const prevEnv = { ...process.env };

    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_boot_failure",
      sessionId: "session_boot_failure",
      cwd: tmpCwd,
    });
    vi.doMock("../tui/main.js", () => ({
      bootTUI: vi.fn(async () => {
        throw new Error("boot failed");
      }),
    }));

    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(
        bootTUIEntry({ initialPrompt: "queue this" }),
      ).rejects.toThrow("boot failed");
      expect(daemon.stopPromptAgent).toHaveBeenCalledWith({
        agentId: "agent_boot_failure",
        reason: "tui_startup_failed",
        env: process.env,
        signal: expect.any(AbortSignal),
        timeoutMs: expect.any(Number),
      });
    } finally {
      vi.doUnmock("../tui/main.js");
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });

  it("runs the full main() path through daemon-backed one-shot and exits 0", async () => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-main-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-cwd-"));

    const prevArgv = process.argv;
    const prevEnv = { ...process.env };
    const prevStdinIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    );
    process.argv = [
      process.argv[0] ?? "node",
      "agenc-test-entry",
      "--provider",
      "grok",
      "--model",
      "grok-4.3",
      "hi",
    ];
    process.env.AGENC_HOME = tmpHome;
    process.env.AGENC_WORKSPACE = tmpCwd;
    process.env.XAI_API_KEY = "stub-key-for-test";
    process.env.AGENC_CLI_ENTRY_DISABLE = "1";
    process.env.AGENC_DAEMON_AUTOSTART = "0";
    trustWorkspaceForTest(tmpHome, tmpCwd);
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });
    const daemon = installDaemonCliDepsForTest({
      agentId: "agent_main",
      sessionId: "session_main",
      cwd: tmpCwd,
    });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    const rejections: unknown[] = [];
    const onUnhandled = (r: unknown) => rejections.push(r);
    process.on("unhandledRejection", onUnhandled);

    try {
      const code = await main();
      expect(code).toBe(0);
      expect(daemon.requests[0]).toEqual({
        method: "agent.create",
        params: expect.objectContaining({
          objective: "hi",
          instructions: "hi",
          cwd: tmpCwd,
          provider: "grok",
          model: "grok-4.3",
          metadata: { source: "agenc.prompt", mode: "one-shot" },
        }),
      });
      expect(daemon.requests[1]).toEqual(
        expect.objectContaining({
          method: "agent.attach",
          params: expect.objectContaining({ agentId: "agent_main" }),
        }),
      );
      expect(
        stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
      ).toBe("daemon answer\n");
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      stdoutSpy.mockRestore();
      process.argv = prevArgv;
      if (prevStdinIsTTY === undefined) {
        delete (process.stdin as { isTTY?: boolean }).isTTY;
      } else {
        Object.defineProperty(process.stdin, "isTTY", prevStdinIsTTY);
      }
      for (const key of Object.keys(process.env)) {
        if (!(key in prevEnv)) delete process.env[key];
      }
      Object.assign(process.env, prevEnv);
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
    expect(rejections).toEqual([]);
  });

  it.each([
    {
      label: "after the positional prompt begins",
      argv: [
        "literal prompt",
        "--dangerously-bypass-approvals-and-sandbox",
        "--permission-mode",
        "bypassPermissions",
        "--provider",
        "openai",
        "--model",
        "gpt-5",
        "--help",
        "--version",
      ],
      expectedPrompt:
        "literal prompt --dangerously-bypass-approvals-and-sandbox --permission-mode bypassPermissions --provider openai --model gpt-5 --help --version",
    },
    {
      label: "after the end-of-options delimiter",
      argv: [
        "--",
        "literal prompt",
        "--dangerously-bypass-approvals-and-sandbox",
        "--permission-mode",
        "bypassPermissions",
        "--provider",
        "openai",
        "--model",
        "gpt-5",
        "--help",
        "--version",
      ],
      expectedPrompt:
        "literal prompt --dangerously-bypass-approvals-and-sandbox --permission-mode bypassPermissions --provider openai --model gpt-5 --help --version",
    },
  ])(
    "main keeps startup-looking tokens literal $label",
    async ({ argv, expectedPrompt }) => {
      const tmpHome = await mkdtemp(join(canonicalTmpdir(), "agenc-boundary-main-"));
      const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "agenc-boundary-cwd-"));
      const prevArgv = process.argv;
      const prevEnv = { ...process.env };
      const prevStdinIsTTY = Object.getOwnPropertyDescriptor(
        process.stdin,
        "isTTY",
      );

      process.argv = [process.argv[0] ?? "node", "agenc-test-entry", ...argv];
      process.env.AGENC_HOME = tmpHome;
      process.env.AGENC_WORKSPACE = tmpCwd;
      process.env.AGENC_PROVIDER = "grok";
      process.env.AGENC_MODEL = "grok-4.3";
      process.env.XAI_API_KEY = "stub-key-for-test";
      process.env.AGENC_CLI_ENTRY_DISABLE = "1";
      process.env.AGENC_DAEMON_AUTOSTART = "0";
      trustWorkspaceForTest(tmpHome, tmpCwd);
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: false,
      });
      const daemon = installDaemonCliDepsForTest({
        agentId: "agent_boundary_main",
        sessionId: "session_boundary_main",
        cwd: tmpCwd,
      });
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

      try {
        await expect(main()).resolves.toBe(0);
        const createCall = daemon.requests.find(
          (request) => request.method === "agent.create",
        );
        expect(createCall).toBeDefined();
        expect(createCall?.params).toEqual(
          expect.objectContaining({
            objective: expectedPrompt,
            instructions: expectedPrompt,
            provider: "grok",
            model: "grok-4.3",
          }),
        );
        expect(
          (createCall?.params as { permissionMode?: string } | undefined)
            ?.permissionMode,
        ).toBeUndefined();
        expect(
          stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
        ).toBe("daemon answer\n");
      } finally {
        stdoutSpy.mockRestore();
        process.argv = prevArgv;
        if (prevStdinIsTTY === undefined) {
          delete (process.stdin as { isTTY?: boolean }).isTTY;
        } else {
          Object.defineProperty(process.stdin, "isTTY", prevStdinIsTTY);
        }
        for (const key of Object.keys(process.env)) {
          if (!(key in prevEnv)) delete process.env[key];
        }
        Object.assign(process.env, prevEnv);
        await rm(tmpHome, { recursive: true, force: true });
        await rm(tmpCwd, { recursive: true, force: true });
      }
    },
  );
  it.each(["taskTokenBudget", "taskMaxCalls"] as const)("attaches a live session with retained disabled %s", async (key) => {
    const tmpHome = await mkdtemp(join(canonicalTmpdir(), "budget-attach-home-"));
    const tmpCwd = await mkdtemp(join(canonicalTmpdir(), "budget-attach-cwd-"));
    const daemon = installDaemonCliDepsForTest({ cwd: tmpCwd, liveSessionMetadata: { [key]: 0 } });
    vi.doMock("../tui/main.js", () => ({ bootTUI: vi.fn(async () => ({ unmount: vi.fn(), waitUntilExit: async () => undefined })) }));
    try {
      trustWorkspaceForTest(tmpHome, tmpCwd);
      await expect(attachAgentTuiEntry({ agentId: daemon.agentId, clientId: "budget-zero", env: {
        AGENC_HOME: tmpHome, AGENC_WORKSPACE: tmpCwd, HOME: tmpHome,
      } })).resolves.toBe(0);
    } finally {
      vi.doUnmock("../tui/main.js");
      await rm(tmpHome, { recursive: true, force: true });
      await rm(tmpCwd, { recursive: true, force: true });
    }
  });


});
