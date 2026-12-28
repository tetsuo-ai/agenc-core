import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNodeDaemonCliHost, runAgenCDaemonForeground } from "../../src/app-server/daemon-cli.js";
import {
  requestAgenCDaemonInstanceIdentity, resolveAgenCDaemonSocketPath, runAgenCDaemonAction,
} from "../../src/app-server/daemon-control.js";
import { ensureAgenCDaemonAutostart, type AgenCDaemonAutostartOptions } from "../../src/app-server/daemon-autostart.js";
import { createDaemonPrintConnectionScope } from "../../src/app-server/daemon-print-connection.js";
import { readDaemonRuntimeInfo, writeDaemonRuntimeInfo } from "../../src/app-server/daemon-runtime-info.js";

// After a restart of the computer the recorded number can belong to another
// program. Here that is a process of the test, in a home of the test.

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const EARLIER = "start of the earlier daemon";
const SELF = 5218;
const next = { pid: 5220, processStart: "next", instanceId: "new", runtimeVersion: "1.0.0",
  commit: "test", buildTime: "today", startedAt: "2026-12-21T22:13:00.000Z" };

async function program(script: string, ...args: string[]): Promise<ChildProcess & { readonly pid: number }> {
  const child = spawn(process.execPath, ["-e", script, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  cleanups.push(async () => { child.kill("SIGKILL"); await exited; });
  await once(child.stdout!, "data");
  return child as ChildProcess & { readonly pid: number };
}

async function listen(socketPath: string): Promise<void> {
  const server = createServer(socket => socket.end());
  cleanups.push(() => new Promise(resolve => server.close(resolve)));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

/** The home an earlier daemon left behind. Its number belongs to another program now. */
async function leftBehind() {
  const home = await mkdtemp(join(tmpdir(), "reused-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const other = await program("console.log('up'); setInterval(() => {}, 1000)");
  const env = { HOME: home, AGENC_HOME: home, AGENC_DAEMON_WEBSOCKET_PORT: "0" };
  const socketPath = resolveAgenCDaemonSocketPath(env, home);
  const infoPath = join(home, "daemon-runtime.json");
  const pidPath = join(home, "daemon.pid");
  const record = { pid: other.pid, instanceId: "previous", processStart: EARLIER, runtimeVersion: "1.0.0",
    commit: "test", buildTime: "today", startedAt: "2026-11-25T08:00:00.000Z", socketPath };
  writeDaemonRuntimeInfo(infoPath, record);
  await writeFile(pidPath, `${other.pid}\n`);
  await writeFile(join(home, "daemon.cookie"), "cookie\n", { mode: 0o600 });
  let text = "";
  const stream = { write: (s: string) => { text += s; return true; } };
  const node = createNodeDaemonCliHost();
  const host = {
    // The checks of the real host, but no service manager and no daemon child.
    platform: node.platform, entrypointPath: "/test/agenc", execPath: process.execPath, pid: SELF, userHome: home, env,
    sleep: node.sleep,
    isPidRunning: (pid: number) => pid === SELF || pid === next.pid || node.isPidRunning(pid),
    readProcessIdentity: vi.fn((pid: number): Promise<string | null> | string | null =>
      pid === SELF ? "self" : pid === next.pid ? next.processStart : node.readProcessIdentity!(pid)),
    readCurrentRuntimeBuild: () => next,
    spawnDetachedDaemon: vi.fn(() => {
      expect(existsSync(infoPath)).toBe(false);
      expect(existsSync(pidPath)).toBe(false);
      writeDaemonRuntimeInfo(infoPath, next);
      void listen(socketPath);
      return next.pid;
    }),
    terminatePid: vi.fn(),
  };
  const files = async () => ({ info: readDaemonRuntimeInfo(infoPath),
    pid: existsSync(pidPath) ? await readFile(pidPath, "utf8") : null });
  return { env, host, other, record, socketPath, infoPath, pidPath, files,
    io: { stdout: stream, stderr: stream }, output: () => text };
}
type Home = Awaited<ReturnType<typeof leftBehind>>;

// The host of the test comes last: agenc -p passes the one of this computer.
const ensure = (f: Home, options: AgenCDaemonAutostartOptions) => ensureAgenCDaemonAutostart({
  requestDaemonInstanceIdentity: () => next, findOrphanDaemonPids: () => [], findSupersededDaemonPids: () => [],
  ...options, host: f.host, io: f.io });
const actions = {
  foreground: (f: Home) => runAgenCDaemonForeground(f.host, f.io, { findLegacyDaemonProcesses: () => [] }),
  start: (f: Home) => runAgenCDaemonAction("start", f.host, f.io,
    { deferDaemonReadyWaitToCaller: true, findLegacyDaemonProcesses: () => [] }),
  autostart: (f: Home, waitTimeoutMs = 5_000) => ensure(f, { waitTimeoutMs })
    .then(() => 0, (error: Error) => { f.io.stderr.write(error.message); return 1; }),
  status: (f: Home) => runAgenCDaemonAction("status", f.host, f.io, {}),
  stop: (f: Home) => runAgenCDaemonAction("stop", f.host, f.io, {}),
};

it("starts in the foreground when another program has the number of the earlier daemon", async () => {
  const f = await leftBehind();
  // A socket file without a listener stays behind as well.
  const earlier = await program("require('node:net').createServer().listen(process.argv[1], () => console.log('up'))", f.socketPath);
  earlier.kill("SIGKILL");
  await once(earlier, "exit");
  expect(lstatSync(f.socketPath).isSocket()).toBe(true);
  const signals = new Map<string, () => void>();
  const running = runAgenCDaemonForeground(f.host, f.io, {
    findLegacyDaemonProcesses: () => [],
    signalProcess: { on: (name, listener) => signals.set(name, listener), removeListener: name => signals.delete(name) },
  });
  await Promise.race([running, vi.waitFor(() => expect(f.output()).toContain(`AgenC daemon running (pid ${SELF})`), 10_000)]);
  expect(f.output()).not.toContain("refusing");
  expect(await f.files()).toMatchObject({ info: { pid: SELF, processStart: "self" }, pid: `${SELF}\n` });
  await expect(requestAgenCDaemonInstanceIdentity(f.host)).resolves.toMatchObject({ pid: SELF });
  signals.get("SIGTERM")!();
  await running;
  expect(f.other.exitCode ?? f.other.signalCode).toBeNull();
});

it.each([["start", true], ["start", false], ["autostart", true], ["autostart", false]] as const)(
  "clears the record of the earlier daemon before %s (daemon.pid there: %s)", async (action, pidFile) => {
    const f = await leftBehind();
    if (!pidFile) await rm(f.pidPath);
    expect(await actions[action](f), f.output()).toBe(0);
    expect(f.host.spawnDetachedDaemon).toHaveBeenCalledOnce();
    expect(await f.files()).toEqual({ info: next, pid: `${next.pid}\n` });
    expect(f.host.terminatePid).not.toHaveBeenCalled();
  });

it("starts for agenc -p and never asks the other program for an identity", async () => {
  const f = await leftBehind();
  const asked: number[] = [];
  const scope = createDaemonPrintConnectionScope(f.env, options => ensure(f, { ...options, waitTimeoutMs: 1_000,
    requestDaemonInstanceIdentity: target => { asked.push(target.pid); throw new Error("no daemon in this test"); } }));
  cleanups.push(() => scope.close());
  await expect(scope.ensureDaemonReady(f.env)()).rejects.toThrow("no daemon in this test");
  expect(new Set(asked)).toEqual(new Set([next.pid]));
  expect(f.host.spawnDetachedDaemon).toHaveBeenCalledOnce();
});

it("reports the earlier daemon as stopped and changes nothing", async () => {
  const f = await leftBehind();
  expect(await actions.status(f)).toBe(1);
  expect(f.output()).toBe("AgenC daemon stopped\n");
  expect(await f.files()).toEqual({ info: f.record, pid: `${f.other.pid}\n` });
});

it("says that the earlier daemon is already stopped and signals nobody", async () => {
  const f = await leftBehind();
  expect(await actions.stop(f), f.output()).toBe(0);
  expect(f.output()).toBe("AgenC daemon already stopped\n");
  expect(await f.files()).toEqual({ info: null, pid: null });
  expect(f.host.terminatePid).not.toHaveBeenCalled();
});

const refusals = {
  foreground: "refusing foreground daemon start because live daemon identity could not be authenticated",
  start: "refusing daemon start: ",
  autostart: /did not become ready before timeout|process start identity changed|connect EACCES/,
  status: "refusing daemon status for unverified pid",
  stop: "refusing to stop pid",
};
const undecided = ["same start", "unreadable start", "answering socket", "unknown socket", "changed record"] as const;

it.each(Object.keys(refusals).flatMap(action => undecided.map(reason => [action as keyof typeof refusals, reason] as const)))(
  "refuses %s as before with: %s", async (action, reason) => {
    const f = await leftBehind();
    let info = f.record;
    // A daemon that hangs.
    if (reason === "same start") f.host.readProcessIdentity.mockReturnValue(EARLIER);
    if (reason === "unreadable start") f.host.readProcessIdentity.mockReturnValue(null);
    // A daemon that runs, on a Mac whose time zone changed: ps prints its start in local time.
    if (reason === "answering socket") await listen(f.socketPath);
    // A socket this user may not open: the question fails, which does not say that nobody is there.
    if (reason === "unknown socket") {
      await listen(f.socketPath);
      await chmod(f.socketPath, 0);
    }
    if (reason === "changed record") {
      f.host.readProcessIdentity.mockImplementation(() => {
        info = { ...f.record, instanceId: "newer" };
        writeDaemonRuntimeInfo(f.infoPath, info);
        return "start of another program";
      });
    }
    expect(await actions[action](f, 100)).toBe(1);
    expect(f.output()).toMatch(refusals[action]);
    expect(f.output()).not.toContain("stopped");
    expect(await f.files()).toEqual({ info, pid: `${f.other.pid}\n` });
    expect(f.host.spawnDetachedDaemon).not.toHaveBeenCalled();
    expect(f.host.terminatePid).not.toHaveBeenCalled();
  });
