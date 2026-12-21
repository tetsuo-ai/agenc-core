import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import {
  createNodeDaemonCliHost, parseAgenCDaemonCliArgs, runAgenCDaemonForeground,
} from "../../src/app-server/daemon-cli.js";
import { runAgenCDaemonAction, statusAgenCDaemon } from "../../src/app-server/daemon-control.js";
import { ensureAgenCDaemonAutostart } from "../../src/app-server/daemon-autostart.js";
import { readDaemonRuntimeInfo, writeDaemonRuntimeInfo } from "../../src/app-server/daemon-runtime-info.js";

const args = ["daemon", "start", "--foreground", "--stdio"];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

it("accepts pipes only for a foreground start", () => {
  expect(parseAgenCDaemonCliArgs(args)).toEqual({ kind: "command", action: "run", stdio: true });
  for (const invalid of [["daemon", "start", "--stdio"], [...args, "extra"], ["daemon", "status", "--stdio"]]) {
    expect(parseAgenCDaemonCliArgs(invalid)?.kind).toBe("error");
  }
});

async function pipeHome(previous = false) {
  const home = await mkdtemp(join(tmpdir(), "pipe-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  if (previous) {
    await writeFile(join(home, "daemon.pid"), "5217\n");
    writeDaemonRuntimeInfo(join(home, "daemon-runtime.json"), {
      pid: 5217, transport: "stdio", instanceId: "previous", processStart: "linux:boot:120",
      runtimeVersion: "development", commit: "unknown", buildTime: "unknown", startedAt: new Date().toISOString(),
    });
  }
  return home;
}

async function start(previous?: { currentStart: string | null; samePid?: boolean }) {
  const home = await pipeHome(!!previous);
  const self = previous?.samePid ? 5217 : 5218;
  await writeFile(join(home, "config.toml"), 'config_version = 2\n[mcp.server]\nenabled = true\ntransport = "sse"\nport = 0\n');
  const host = {
    ...createNodeDaemonCliHost(), pid: self, platform: "linux" as const,
    env: { HOME: home, AGENC_HOME: home, AGENC_DAEMON_WEBSOCKET_PORT: "invalid" },
    isPidRunning: (pid: number) => pid === self || (!!previous && pid === 5217),
    readProcessIdentity: (pid: number) => previous && pid === 5217 &&
      readDaemonRuntimeInfo(join(home, "daemon-runtime.json"))?.instanceId === "previous"
      ? previous.currentStart : "test-start",
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  let diagnostics = "";
  const io = { stdout: output, stderr: { write: (s: string) => { diagnostics += s; return true; } } };
  const running = runAgenCDaemonForeground(host, io, {
    stdio: { input, output }, findLegacyDaemonProcesses: () => [],
  });
  cleanups.push(async () => { input.end(); await running; });
  let id = 0;
  const rpc = async (method: string, params = {}) => {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await Promise.race([
      lines.next(), running.then(() => { throw new Error(diagnostics); }),
    ]);
    const response = JSON.parse(line.value);
    expect(response.id).toBe(id);
    return response;
  };
  return { home, host, input, running, rpc, diagnostics: () => diagnostics };
}

it("uses the local dispatcher without a cookie or listener, including on reload", async () => {
  const { home, rpc, diagnostics, input, running } = await start();
  expect((await rpc("health.ping")).error).toBeDefined();
  const init = await rpc("initialize", { protocol: { version: "1.39.0" } });
  expect(init.result.capabilities["daemon.methods"]).toMatchObject({
    "agent.create": true, "tool.approve": true, "session.cancelTurn": true, "print.invoke": true,
  });
  expect((await rpc("health.ping")).result.ok).toBe(true);
  expect((await rpc("daemon.reload")).result.mcpServer.status).toBe("unsupported");
  expect(diagnostics()).toMatch(/MCP.*port/);
  for (const file of ["daemon.sock", "daemon.cookie"]) expect(existsSync(join(home, file))).toBe(false);
  input.end();
  await expect(running).resolves.toBe(0);
  expect(existsSync(join(home, "daemon.pid"))).toBe(false);
});

it("reports an app owner using the recorded process start and refuses another owner", async () => {
  const { host, rpc } = await start();
  await rpc("initialize", { protocolVersion: "1.39.0" });
  let text = "";
  const stream = { write: (s: string) => { text += s; return true; } };
  const io = { stdout: stream, stderr: stream };
  expect(await statusAgenCDaemon(host, io)).toBe(0);
  expect(text).toContain("foreground for an app");
  expect(await statusAgenCDaemon({ ...host, readProcessIdentity: () => "different" }, io)).toBe(1);
  expect(text).toMatch(/could not be verified.*start the app again/i);
  expect(await runAgenCDaemonForeground({ ...host, pid: 5219 }, io)).toBe(1);
});

// macOS prints a start in local time, so it changes with the time zone.
it.each(["pipes", "start", "autostart"] as const)("keeps the record of a running owner whose start prints differently before %s", async action => {
  const { home, host, rpc } = await start();
  await rpc("initialize", { protocolVersion: "1.39.0" });
  const infoPath = join(home, "daemon-runtime.json");
  const record = readDaemonRuntimeInfo(infoPath);
  const other = { ...host, pid: 5219, readProcessIdentity: () => "the same start in another time zone",
    spawnDetachedDaemon: vi.fn(() => { throw new Error("started a second Core"); }) };
  let text = "";
  const stream = { write: (s: string) => { text += s; return true; } };
  const io = { stdout: stream, stderr: stream };
  await (action === "pipes" ? runAgenCDaemonForeground(other, io, { stdio: { input: new PassThrough(), output: new PassThrough() } })
    : action === "start" ? runAgenCDaemonAction("start", other, io, {})
      : ensureAgenCDaemonAutostart({ host: other, io })).catch((error: Error) => { text += error.message; });
  expect(text).toMatch(/Core is (already running for this folder|running in the foreground for an app)/);
  expect(readDaemonRuntimeInfo(infoPath)).toEqual(record);
  expect(await readFile(join(home, "daemon.pid"), "utf8")).toBe(host.pid + "\n");
  expect(other.spawnDetachedDaemon).not.toHaveBeenCalled();
  expect((await rpc("health.ping")).result.ok).toBe(true);
});

it("reopens a pipe home after a crash when the OS reused the old process number", async () => {
  for (const currentStart of ["linux:boot:120", null]) {
    const owner = await start({ currentStart });
    expect(await owner.running).toBe(1);
    expect(owner.diagnostics()).toContain("Core is already running for this folder. Close it first.");
    expect(existsSync(join(owner.home, "daemon.pid"))).toBe(true);
    expect(existsSync(join(owner.home, "daemon-runtime.json"))).toBe(true);
  }
  // The new Core itself can get the old number. It needs a start time only
  // for its new publication, after the old record is gone.
  for (const previous of [{ currentStart: "linux:boot:321" }, { currentStart: null, samePid: true }]) {
    const { rpc, home, host, input, running } = await start(previous);
    await rpc("initialize", { protocolVersion: "1.39.0" });
    expect(readDaemonRuntimeInfo(join(home, "daemon-runtime.json"))).toMatchObject({
      pid: host.pid, transport: "stdio", processStart: "test-start",
    });
    expect(await readFile(join(home, "daemon.pid"), "utf8")).toBe(host.pid + "\n");
    expect((await rpc("health.ping")).result.ok).toBe(true);
    input.end();
    await expect(running).resolves.toBe(0);
    expect(existsSync(join(home, "daemon.pid"))).toBe(false);
    expect(existsSync(join(home, "daemon-runtime.json"))).toBe(false);
  }
});

it.each(["start", "autostart"])("clears a stale pipe record before socket %s", async action => {
  const home = await pipeHome(true);
  const infoPath = join(home, "daemon-runtime.json");
  const pidPath = join(home, "daemon.pid");
  const next = { pid: 5220, processStart: "next", instanceId: "new", runtimeVersion: "1.0.0",
    commit: "test", buildTime: "today", startedAt: new Date().toISOString() };
  let observed: string | null = "linux:boot:120";
  const host = {
    // No OS process discovery, service manager, child process or signal.
    platform: "darwin" as const, pid: 5218, userHome: home, env: { AGENC_HOME: home },
    entrypointPath: "/test/agenc", execPath: process.execPath, sleep: async () => {},
    isPidRunning: (pid: number) => pid === 5217 || pid === next.pid,
    readProcessIdentity: (pid: number) => pid === next.pid ? next.processStart : observed,
    readCurrentRuntimeBuild: () => next,
    spawnDetachedDaemon: vi.fn(() => {
      expect(existsSync(infoPath)).toBe(false);
      expect(existsSync(pidPath)).toBe(false);
      writeDaemonRuntimeInfo(infoPath, next);
      return next.pid;
    }),
    terminatePid: vi.fn(),
  };
  const run = async () => {
    if (action === "autostart") {
      await ensureAgenCDaemonAutostart({ host, isReady: () => true, requestDaemonInstanceIdentity: () => next,
        findOrphanDaemonPids: () => [], findSupersededDaemonPids: () => [] });
    } else {
      let text = "";
      const stream = { write: (s: string) => { text += s; return true; } };
      const code = await runAgenCDaemonAction("start", host, { stdout: stream, stderr: stream },
        { deferDaemonReadyWaitToCaller: true });
      if (code) throw new Error(text);
    }
  };
  for (observed of ["linux:boot:120", null]) {
    await expect(run()).rejects.toThrow("Core is running in the foreground for an app. Close the app first.");
    expect(host.spawnDetachedDaemon).not.toHaveBeenCalled();
  }
  observed = "linux:boot:321";
  await run();
  expect(host.spawnDetachedDaemon).toHaveBeenCalledOnce();
  expect(host.terminatePid).not.toHaveBeenCalled();
  expect(readDaemonRuntimeInfo(infoPath)).toEqual(next);
  expect(await readFile(pidPath, "utf8")).toBe("5220\n");
});

it.each(["stop", "restart", "reload"] as const)("explains how to %s an app-owned Core", async action => {
  const { rpc, host } = await start();
  await rpc("initialize", { protocolVersion: "1.39.0" });
  let text = "";
  const stream = { write: (s: string) => { text += s; return true; } };
  const noSocket = vi.fn(() => { throw new Error("No control socket"); });
  const code = await runAgenCDaemonAction(action, host, { stdout: stream, stderr: stream },
    { requestDaemonInstanceIdentity: noSocket });
  expect(code).toBe(1);
  expect(text).toMatch(/pipes.*close the app/i);
  expect(noSocket).not.toHaveBeenCalled();
  expect((await rpc("health.ping")).result.ok).toBe(true);
});

it("limits fallback to Unix socket permission and family errors", async () => {
  const { isUnixSocketRefusal } = await import("../../src/app-server/daemon-pipe-client.js");
  for (const code of ["EPERM", "EACCES", "EAFNOSUPPORT"]) {
    for (const syscall of ["socket", "bind", "listen", "connect"]) {
      expect(isUnixSocketRefusal({ syscall, code })).toBe(true);
    }
    expect(isUnixSocketRefusal({ syscall: "open", code })).toBe(false);
  }
  for (const code of ["ENOENT", "ECONNREFUSED", "EADDRINUSE", "ETIMEDOUT", "EIO", "EINVAL"]) {
    expect(isUnixSocketRefusal({ syscall: "connect", code })).toBe(false);
  }
});

it("avoids the keyring and browser callback listener only in a pipe session", async () => {
  const { withPipeSession } = await import("../../src/utils/pipe-session.js");
  const { getSecureStorage } = await vi.importActual<typeof import("../../src/utils/secureStorage/index.js")>("../../src/utils/secureStorage/index.js");
  const { resolveHomeContext } = await import("../../src/config/home.js");
  const { runOpenAiBrowserLogin } = await import("../../src/services/openai/oauth.js");
  const home = resolveHomeContext({ AGENC_HOME: tmpdir() });
  const original = getSecureStorage(home).name;
  let log = "";
  await withPipeSession(line => { log += line; }, async () => {
    expect(getSecureStorage(home).name).toBe("unavailable-secure-storage");
    await expect(runOpenAiBrowserLogin({ environment: {}, onAuthorizeUrl: () => {} }))
      .rejects.toThrow("needs a local port");
    expect(log).toContain("unavailable over pipes");
  });
  expect(getSecureStorage(home).name).toBe(original);
});

it("filters split credentials in thinking and refuses them in streamed tool inputs", async () => {
  const { withPipeSession } = await import("../../src/utils/pipe-session.js");
  const { guardPipeCredentials } = await import("../../src/llm/pipe-credentials.js");
  const key = "pipe-fixture-auth-value";
  type Provider = import("../../src/llm/types.js").LLMProvider;
  await withPipeSession(() => {}, async () => {
    const source: Provider = {
      name: "test", healthCheck: async () => true, chat: async () => { throw new Error(key); },
      async chatStream(_, emit, options) {
        for (const delta of [key.slice(0, 6), key.slice(6)]) {
          emit({ content: "", done: false, ...(options?.model === "tool"
            ? { toolInputDelta: { index: 0, callId: "tool-one", partialJson: delta } }
            : { thinkingDelta: { index: 0, delta } }) });
        }
        return { content: "ok", toolCalls: [], model: "test", finishReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
      },
    };
    guardPipeCredentials(source, { apiKey: key });
    let text = "";
    await source.chatStream([], chunk => { text += chunk.thinkingDelta?.delta ?? ""; });
    expect(text).toBe("[hidden]");
    await expect(source.chatStream([], () => {}, { model: "tool" })).rejects.toThrow("credential");
    await expect(source.chat([])).rejects.toThrow("credential");
  });
});

it("keeps local placeholders and short env values in pipe replies and tool inputs", async () => {
  const { withPipeSession } = await import("../../src/utils/pipe-session.js");
  const { guardPipeCredentials } = await import("../../src/llm/pipe-credentials.js");
  const short = "123456789012345";
  const key = "abcdefghijklmnop";
  const command = "ollama list 1 local none lm-studio " + short;
  const call = { id: "one", name: "Write", arguments: JSON.stringify({ content: command }) };
  const provider: import("../../src/llm/types.js").LLMProvider = {
    name: "test", healthCheck: async () => true,
    async chat() {
      return { content: command + " " + key, toolCalls: [call], model: "test", finishReason: "tool_calls",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    async chatStream(_, emit) {
      emit({ content: command, done: false });
      emit({ content: "", done: true, toolCalls: [call] });
      return this.chat([]);
    },
  };
  vi.stubEnv("SOME_TOKEN", "1");
  vi.stubEnv("LOCAL_API_KEY", "local");
  vi.stubEnv("OTHER_TOKEN", " " + short + " ");
  try {
    withPipeSession(() => {}, () => guardPipeCredentials(provider, {
      apiKey: "ollama", authToken: "none", extra: { sessionToken: "lm-studio", secretAccessKey: key },
    }));
    let text = "";
    const result = await provider.chatStream([], chunk => { text += chunk.content; });
    expect(text).toBe(command);
    expect(result.content).toBe(command + " [hidden]");
    expect(result.toolCalls).toEqual([call]);
  } finally { vi.unstubAllEnvs(); }
});

it("emits pipe prefixes before the next block, tool or end and holds them across progress", async () => {
  const { withPipeSession } = await import("../../src/utils/pipe-session.js");
  const { guardPipeCredentials } = await import("../../src/llm/pipe-credentials.js");
  const key = "s-0123456789abcd";
  const provider: import("../../src/llm/types.js").LLMProvider = {
    name: "test", healthCheck: async () => true,
    async chat() {
      return { content: "ok", toolCalls: [], model: "test", finishReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    async chatStream(_, emit) {
      emit({ content: key.slice(0, 5), done: false });
      emit({ content: "", done: false, bufferedContentProgress: true });
      emit({ content: key.slice(5) + " tests", done: false });
      emit({ content: "", done: false, thinkingDelta: { index: 0, delta: "plans" } });
      emit({ content: "", done: false, reasoningSummaryDelta: { summaryIndex: 0, delta: "steps" } });
      emit({ content: "files", done: false });
      emit({ content: "", done: false, toolInputBlockStart: { callId: "a", index: 0,
        contentBlock: { type: "tool_use", id: "a", name: "Write", input: {} } } });
      emit({ content: "writes", done: false });
      emit({ content: "", done: false, toolCalls: [{ id: "a", name: "Write", arguments: "{}" }] });
      emit({ content: "ends", done: true });
      return this.chat([]);
    },
  };
  withPipeSession(() => {}, () => guardPipeCredentials(provider, { apiKey: key }));
  const received: string[] = [];
  function append(kind: string, value: string) {
    if (!value) return;
    if (received.at(-1)?.startsWith(kind + "=")) received[received.length - 1] += value;
    else received.push(kind + "=" + value);
  }
  await provider.chatStream([], chunk => {
    append("text", chunk.content);
    if (chunk.thinkingDelta) append("thinking", chunk.thinkingDelta.delta);
    if (chunk.reasoningSummaryDelta) append("summary", chunk.reasoningSummaryDelta.delta);
    if (chunk.bufferedContentProgress) received.push("progress");
    if (chunk.toolInputBlockStart) received.push("start");
    if (chunk.toolCalls?.length) received.push("tool");
    if (chunk.done) received.push("end");
  });
  expect(received).toEqual([
    "progress", "text=[hidden] tests", "thinking=plans", "summary=steps",
    "text=files", "start", "text=writes", "tool", "text=ends", "end",
  ]);
});
