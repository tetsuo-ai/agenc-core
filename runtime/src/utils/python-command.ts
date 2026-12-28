import { resolveCommandOnPath } from "../services/lsp/builtinServers.js";

/**
 * For the environment note: how to call Python where only `python3` is
 * installed, as on current Ubuntu, Debian and macOS. Models write `python`
 * first. In 34 of 87 recorded coding runs (2026-12-25) that command failed
 * and was sent a second time, with the whole script in it. Null when `python`
 * works, when there is no Python at all, and on Windows.
 */
export function formatPythonCommandLine(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") return null;
  const installed = (command: string): boolean => resolveCommandOnPath(command, env, platform) !== undefined;
  return installed("python3") && !installed("python")
    ? "Run Python as python3; there is no python command."
    : null;
}

let cached: { readonly line: string | null } | undefined;

/** The line for this process, read once: a stable line keeps the prompt cache. */
export function pythonCommandLine(): string | null {
  cached ??= { line: formatPythonCommandLine(process.env) };
  return cached.line;
}
