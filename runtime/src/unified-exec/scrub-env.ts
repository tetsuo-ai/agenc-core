/**
 * SEC-01: prevent LIVE shell children from inheriting provider API keys and
 * other secrets from the host/daemon process environment.
 *
 * Strategy: start from full env (tools need PATH/locale/terminal vars) and
 * drop keys that look like credentials. Explicit per-call env maps are scrubbed
 * the same way so a leaked key cannot be reintroduced via options.env.
 */

import { withoutBundledNodeLibraries } from "../sandbox/launcher-environment.js";
import { userRuntimeEnvironment } from "../utils/runtimeEnvironment.js";

export { isSecretEnvKey } from "../utils/secretEnv.js";
import { isSecretEnvKey } from "../utils/secretEnv.js";

/**
 * Restore the user runtime environment and drop secret keys and undefined values.
 */
export function scrubEnvForChildProcess(
  source: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined,
): Record<string, string> {
  return scrubSecrets(source === undefined ? undefined : userRuntimeEnvironment(source));
}

function scrubSecrets(
  source: NodeJS.ProcessEnv | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (source === undefined) return out;
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isSecretEnvKey(key)) continue;
    out[key] = value;
  }
  return withoutBundledNodeLibraries(out);
}

/**
 * Build spawn env for unified-exec: scrubbed process.env + scrubbed overrides.
 */
export function buildScrubbedSpawnEnv(
  overrides?: Record<string, string> | undefined,
  baseEnvironment: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  return {
    ...scrubEnvForChildProcess(baseEnvironment),
    // Explicit per-command values win, including NODE_ENV=production.
    ...scrubSecrets(overrides),
  };
}
