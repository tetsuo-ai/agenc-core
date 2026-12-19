#!/usr/bin/env node
/**
 * Order-proof process entry for the `agenc` CLI.
 *
 * This wrapper MUST NOT contain a single static import. `react-reconciler`,
 * `react`, and `scheduler` stay external (React singleton constraint) and
 * pick their dev/prod builds from `process.env.NODE_ENV` at load time —
 * and esbuild code splitting does not preserve source import order across
 * chunks, so a static-import bootstrap can lose the race against a shared
 * chunk that reaches the reconciler (this is exactly how production
 * installs ran the DEVELOPMENT reconciler, whose scheduling profiler leaks
 * PerformanceMeasure entries until the TUI dies at the V8 heap limit).
 *
 * A dynamic import defers evaluation of the entire implementation graph
 * until after the assignment below has run. Keep this file import-free;
 * `tests/bootstrap/node-env.test.ts` pins that contract.
 *
 * `??=` so an explicitly-set NODE_ENV (tests, deliberate dev-React
 * debugging) still wins. Entry selection happens only after that bootstrap;
 * each selected entry uses the canonical process wrapper and routing code.
 */
// Keep this capture inline and import-free: bundle chunks may load React before
// a static bootstrap import. Share it with subprocesses via runtimeEnvironment.ts.
const originalEnvironmentKey = Symbol.for("agenc.originalRuntimeEnvironment");
if (!Object.prototype.hasOwnProperty.call(globalThis, originalEnvironmentKey)) {
  Object.defineProperty(globalThis, originalEnvironmentKey, {
    value: Object.freeze({ NODE_ENV: process.env.NODE_ENV }),
    configurable: true,
  });
}
process.env.NODE_ENV ??= "production";

// Only the Desktop terminal wrapper supplies this private lifetime
// channel. Losing the wrapper also closes our foreground Core's stdin.
if (process.env.AGENC_DESKTOP_PIPES === "1") {
  if (!process.connected) process.exit(1);
  process.once("disconnect", () => process.exit(1));
}

// Darwin process-list readers can mistake environ for argv after a title write.
// Keep this inline and import-free for the NODE_ENV ordering contract above.
if (process.platform === "linux" || process.platform === "win32") {
  try { process.title = "agenc"; } catch { /* platform may not support it */ }
}

// Before the implementation graph loads, so V8 reuses its compiled code
// (see compile-cache.ts). It imports only Node built-ins.
await import("./compile-cache.js").then((cache) => cache.enableAgenCCompileCache());
const { selectAgenCCliEntry } = await import("./cli-entry-policy.js");
const entry = selectAgenCCliEntry();
if (entry === "detached-daemon") {
  if (process.env.AGENC_DAEMON_PROVISIONAL_START === "1") {
    const { runProvisionalDaemonChildEntry } = await import("./daemon-provisional-child-main.js");
    await runProvisionalDaemonChildEntry();
  } else {
    const { runDetachedDaemonChildEntry } = await import("./daemon-child-main.js");
    await runDetachedDaemonChildEntry();
  }
} else if (entry === "print") {
  const { runMicroPrintEntry } = await import("./micro-print-entry.js");
  if (process.env.AGENC_DESKTOP_PIPES === "1" || !(await runMicroPrintEntry())) {
    const { runPrintCliEntry } = await import("./print-cli-main.js");
    await runPrintCliEntry();
  }
} else {
  await import("./agenc-main.js");
}
