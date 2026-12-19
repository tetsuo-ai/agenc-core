import { bundledNodeLibraries } from "../sandbox/launcher-environment.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPipeSession } from "../utils/pipe-session.js";
import { resolveAgenCDaemonHome } from "./daemon-discovery.js";
import type { AgenCJsonLineDaemonTuiClient } from "./agent-cli.js";

export function isUnixSocketRefusal(error: NodeJS.ErrnoException): boolean {
  return (error.code === "EPERM" || error.code === "EACCES" || error.code === "EAFNOSUPPORT") &&
    (error.syscall === "socket" || error.syscall === "bind" ||
      error.syscall === "listen" || error.syscall === "connect");
}

/**
 * Test the kernel independently of any existing home, cookie or service.
 * In particular, a missing endpoint or an unrelated EACCES reading state
 * must never divert a caller from the normal authentication path.
 */
export async function unixSocketsRefused(): Promise<boolean> {
  if (process.platform === "win32") return false;
  let directory: string | undefined;
  try {
    // Abstract sockets need no filesystem entry and vanish on exit.
    if (process.platform !== "linux") directory = await mkdtemp(join(tmpdir(), "ag-"));
    const path = directory ? join(directory, "s") : `\0agenc-check-${randomUUID()}`;
    return await new Promise<boolean>((resolve) => {
      const probe = createServer((peer) => peer.destroy());
      let client: ReturnType<typeof createConnection> | undefined;
      let finished = false;
      const finish = (error?: NodeJS.ErrnoException) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        client?.destroy();
        probe.close(() => resolve(error !== undefined && isUnixSocketRefusal(error)));
      };
      const timer = setTimeout(finish, 1_000);
      probe.once("error", finish);
      probe.listen(path, () => {
        if (finished) return;
        try {
          client = createConnection(path);
          client.once("error", finish);
          client.once("connect", finish);
        } catch (error) {
          finish(error as NodeJS.ErrnoException);
        }
      });
    });
  } catch (error) {
    return error instanceof Error && isUnixSocketRefusal(error);
  } finally {
    if (directory) await rmdir(directory).catch(() => {});
  }
}

// A terminal opens several logical clients (create, attach, controls). They
// share one authenticated stream for this CLI invocation only. A child exit
// is final: never reconnect, switch owners or replay a request.
const scope = new AsyncLocalStorage<{
  readonly home: string;
  readonly client: AgenCJsonLineDaemonTuiClient;
}>();

export function currentPipeClient(
  env?: NodeJS.ProcessEnv,
  userHome?: string,
): AgenCJsonLineDaemonTuiClient | undefined {
  const active = scope.getStore();
  if (active && active.home === resolveAgenCDaemonHome(env, userHome)) return active.client;
  return undefined;
}

export function borrowPipeClient(client: AgenCJsonLineDaemonTuiClient): AgenCJsonLineDaemonTuiClient {
  const subscriptions = new Set<() => void>();
  const track = (unsubscribe: () => void) => {
    subscriptions.add(unsubscribe);
    return () => { subscriptions.delete(unsubscribe); unsubscribe(); };
  };
  return {
    ...client,
    subscribeToConnectionState: cb => track(client.subscribeToConnectionState(cb)),
    subscribeToNotifications: cb => track(client.subscribeToNotifications(cb)),
    subscribeToSessionEvents: (id, cb) => track(client.subscribeToSessionEvents(id, cb)),
    close: async () => {
      for (const unsubscribe of subscriptions) unsubscribe();
      subscriptions.clear();
    },
  };
}

export async function withPipeClient(run: () => Promise<number>, desktop = false): Promise<number> {
  const { connectPipeClient } = await import("./agent-cli.js");
  const env = { ...process.env, ...bundledNodeLibraries() };
  delete env.AGENC_DESKTOP_PIPES;
  if (!desktop) process.stderr.write("agenc: This computer blocks local sockets. Using pipes for this session.\n");
  const child = spawn(process.execPath, [
    process.argv[1]!, "daemon", "start", "--foreground", "--stdio",
  ], { env, stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const disconnect = (error: Error) => child.stdout.destroy(error);
  child.once("error", disconnect);
  child.stdin.once("error", disconnect);
  let client: AgenCJsonLineDaemonTuiClient | undefined;
  try {
    client = await connectPipeClient({ input: child.stdout, output: child.stdin });
    return await scope.run({ client, home: resolveAgenCDaemonHome() }, () =>
      withPipeSession(line => process.stderr.write(line), run));
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      await closed;
      await client?.close();
    } finally {
      clearTimeout(timer);
      child.stdout.destroy();
    }
  }
}
