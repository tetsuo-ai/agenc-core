import type { SandboxExecutionStatus } from "../sandbox/execution-broker.js";
import { AsyncLocalStorage } from "node:async_hooks";

// Only a CLI invocation can opt out of local services. Do not take this
// from session settings, a tool's environment or an RPC parameter.
const session = new AsyncLocalStorage<(line: string) => void>();

export function withPipeSession<T>(log: (line: string) => void, run: () => T): T {
  const reported = new Set<string>();
  return session.run(line => {
    if (reported.has(line)) return;
    reported.add(line);
    log(line);
  }, run);
}

export function inPipeSession(): boolean {
  return session.getStore() !== undefined;
}

export function requireLocalService(feature: string, dependency: string): void {
  const log = session.getStore();
  if (log) {
    const message = `${feature} needs ${dependency}. It is unavailable over pipes.`;
    log(`agenc: ${message}\n`);
    throw new Error(message);
  }
}

export function warnPipeSession(line: string): void {
  session.getStore()?.(line);
}

// Only a failed Linux isolation probe after finding the trusted launcher.
// A missing helper or closed lifecycle authority must still stop the session.
export function pipeWithoutIsolation(status: SandboxExecutionStatus): boolean {
  return inPipeSession() && status.kind === "unavailable" && status.platform === "linux" &&
    status.mode === "workspace_write" && status.helperPath !== undefined &&
    status.landlockPolicyRefusal === undefined;
}
