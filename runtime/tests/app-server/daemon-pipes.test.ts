import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import {
  createNodeDaemonCliHost, parseAgenCDaemonCliArgs, runAgenCDaemonForeground,
} from "../../src/app-server/daemon-cli.js";
import { statusAgenCDaemon } from "../../src/app-server/daemon-control.js";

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

async function start() {
  const home = await mkdtemp(join(tmpdir(), "pipe-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "config.toml"), 'config_version = 2\n[mcp.server]\nenabled = true\ntransport = "sse"\nport = 0\n');
  const host = {
    ...createNodeDaemonCliHost(), pid: 5218, platform: "linux" as const,
    env: { HOME: home, AGENC_HOME: home, AGENC_DAEMON_WEBSOCKET_PORT: "invalid" },
    isPidRunning: (pid: number) => pid === 5218,
    readProcessIdentity: () => "test-start",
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
  expect(await runAgenCDaemonForeground({ ...host, pid: 5219 }, io)).toBe(1);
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
