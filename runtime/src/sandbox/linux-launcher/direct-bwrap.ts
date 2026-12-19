import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admitsNamespaceInitMount, prepareNamespaceInitArtifact } from "./namespace-init-artifact.js";
import { serializeProcessBrokerV3Payload } from "../../utils/process-broker-protocol-v3.js";
import { serializeProcessBrokerV2Payload } from "../../utils/process-broker-protocol-v2.js";
import { permissionProfileToRuntimePermissions, resolvePermissionPath } from "../engine/policy.js";
import { sanitizeSandboxLauncherEnvironment, withoutBundledNodeLibraries } from "../launcher-environment.js";
import { createBwrapCommandArgs } from "./bwrap.js";
import { bubblewrapCapabilityContext } from "./capability-hint.js";
import { parseLinuxSandboxLauncherArgs } from "./cli.js";
import { isNativeElfExecutable, resolveSandboxDeviceBinds } from "./direct-bwrap-platform.js";
import { createNetworkSeccompProgram, networkSeccompMode } from "./landlock.js";
import { preferredBubblewrapLauncher } from "./launcher.js";
import { createProcMountProbeArgs, runProcMountProbe } from "./proc-probe.js";
import { capabilityDigest } from "./capability-hint.js";
import { consumePreparedProcProbe } from "./probe-cache.js";

import { registerDirectBwrapPlan, type PreparedDirectBwrap } from "../../utils/direct-bwrap-handoff.js";
export { consumeDirectBwrapPlan, type PreparedDirectBwrap } from "../../utils/direct-bwrap-handoff.js";

function fileIdentity(file: string): string {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error("direct sandbox executable is not a file");
  return [fs.realpathSync(file), stat.dev, stat.ino, stat.size, stat.mode,
    stat.uid, stat.gid, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Resolve from this trusted installed module, never the command's cwd/env. */
export function installedRuntimeRoot(): string | undefined {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth++) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")) as { name?: string };
      if (manifest.name === "@tetsuo-ai/runtime") return directory;
    } catch { /* Continue toward the containing package. */ }
    directory = path.dirname(directory);
  }
  return undefined;
}

export function launcherReadRoots(node: string, entry: string): string[] {
  const roots = new Set<string>();
  for (const file of [node, entry]) {
    if (!fs.existsSync(file)) continue;
    const normalized = path.normalize(file), marker = `${path.sep}dist${path.sep}`;
    const index = normalized.lastIndexOf(marker);
    roots.add(index < 0 ? path.dirname(file) : normalized.slice(0, index + marker.length - 1));
  }
  return [...roots];
}

/** Own every preparation failure as well as the successful handoff. The old
 * launcher helper closes an untracked integer in cleanup and cannot transfer
 * ownership; keep its implementation unchanged and use the same private-file
 * construction here with one idempotent owner and no surviving pathname. */
function prepareSeccompSource(sessionTempRoot: string, bytes: Buffer): { fd: number; dispose: () => void } {
  const directory = fs.mkdtempSync(path.join(sessionTempRoot, "agenc-seccomp-"));
  const file = path.join(directory, "network.bpf");
  let owned: number | undefined;
  const dispose = (): void => {
    if (owned === undefined) return;
    const closing = owned;
    owned = undefined;
    fs.closeSync(closing);
  };
  try {
    owned = fs.openSync(file, "wx+", 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(owned, bytes, offset, bytes.length - offset, offset);
      if (written <= 0) throw new Error("incomplete direct seccomp source write");
      offset += written;
    }
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
    return { fd: owned, dispose };
  } catch (error) {
    try { dispose(); } finally { fs.rmSync(directory, { force: true, recursive: true }); }
    throw error;
  }
}

/** Ordinary pipe-shell invocation only; the caller excludes wrappers,
 * delegated inspection, TTY and detached routes before calling this planner.
 * Any miss is before dispatch and retains the original Node launcher. */
interface DirectBwrapInput {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /**
   * The caller runs the created-path monitor around the command (see
   * protected-create-monitor.ts). Without it a plan that leaves missing
   * protected paths unmounted is declined and the Node launcher, which runs
   * the monitor itself, keeps the command.
   */
  readonly monitorProtectedCreates?: boolean;
}

export function prepareDirectBwrapPlan(input: DirectBwrapInput): PreparedDirectBwrap | undefined {
  return preparePlan(input, false);
}

/** Authenticated namespace-init route with the fixed installed artifact. */
export function prepareDirectBwrapV3Plan(input: DirectBwrapInput): PreparedDirectBwrap | undefined {
  return preparePlan(input, true);
}

export function prepareSessionBwrapPlan(input: DirectBwrapInput): PreparedDirectBwrap | undefined {
  return preparePlan(input, false, true);
}

function preparePlan(input: DirectBwrapInput, namespaceInit: boolean, session = false): PreparedDirectBwrap | undefined {
  if (process.platform !== "linux") return undefined;
  let source: ReturnType<typeof prepareSeccompSource> | undefined;
  try {
    const root = installedRuntimeRoot(), helper = input.args[0];
    if (root === undefined || helper === undefined || !path.isAbsolute(helper)) return undefined;
    const canonicalHelper = path.join(root, "bin/agenc-linux-sandbox");
    if (fs.realpathSync(helper) !== fs.realpathSync(canonicalHelper) ||
        fs.realpathSync(input.program) !== fs.realpathSync(process.execPath)) return undefined;
    const options = parseLinuxSandboxLauncherArgs(input.args.slice(1));
    const shell = options.command[0];
    if (options.inheritedCwd || options.boundReadOnlyCwd !== undefined ||
        options.allowNetworkForProxy || options.proxyRouteSpec !== null ||
        options.browserCdpOverStdio || options.applySeccompThenExec ||
        options.commandCwd !== input.cwd || shell === undefined ||
        !path.isAbsolute(shell) || !isNativeElfExecutable(shell)) return undefined;
    // A separate launcher captures this session env before defaulting NODE_ENV,
    // then restores it. Applying the daemon's global original-env symbol here
    // would incorrectly remove an explicit per-session NODE_ENV=production.
    const env = withoutBundledNodeLibraries({ ...input.env });
    if (capabilityDigest(env) !== capabilityDigest(sanitizeSandboxLauncherEnvironment(env))) return undefined;
    const identities = [input.program, helper, shell].map(fileIdentity);
    const permissions = permissionProfileToRuntimePermissions(options.permissionProfile);
    const seccompMode = networkSeccompMode(permissions.network, false, false, options.allowLocalBinding);
    if (seccompMode !== null && seccompMode !== "restricted" && seccompMode !== "local-only") return undefined;
    const networkMode = permissions.network === "enabled" ? "full-access" : "isolated";
    const launcher = preferredBubblewrapLauncher({ cwd: input.cwd, env, requireNamespaces: true,
      ...(options.capabilityHint === undefined ? {} : { capabilityHint: options.capabilityHint }) });
    if (launcher === null) return undefined;
    const context = bubblewrapCapabilityContext(launcher.program, input.cwd, env);
    if (context === undefined) return undefined;
    let mountProc = options.mountProc;
    const probeOptions = { launcher, fileSystem: permissions.fileSystem,
      sandboxPolicyCwd: options.sandboxPolicyCwd, commandCwd: options.commandCwd,
      networkMode, sessionTempRoot: options.sessionTempRoot } as const;
    // The daemon just resolved this launch's probe arguments and verified a
    // successful proc capability. Reuse only its one-use, identity-bound
    // evidence, never a serialized hint or a filesystem/policy plan. A stale
    // success can only make the real --proc launch fail; it cannot omit it.
    const preparedProcProbe = consumePreparedProcProbe(input.args, context);
    if (mountProc && !preparedProcProbe) {
      const probe = createProcMountProbeArgs(probeOptions);
      if (probe.usesBubblewrap && launcher.capabilityHint?.procArgs !== capabilityDigest(probe.args)) {
        const result = runProcMountProbe(probeOptions, probe.args, env);
        mountProc = result.status === 0 || !/can't mount (?:new )?proc(?:fs)?\b/i.test(result.stderr ?? "");
      }
    }
    // All policy, path, device and BPF work is fresh and follows slow probes.
    const bwrap = createBwrapCommandArgs(options.command, permissions.fileSystem,
      options.sandboxPolicyCwd, options.commandCwd, {
        mountProc, networkMode, sessionTempRoot: options.sessionTempRoot,
        ...(seccompMode === null ? {} : { seccompFd: 3 }),
        extraReadOnlyBindRoots: launcherReadRoots(process.execPath, path.join(root, "dist/sandbox/linux-launcher/main.js")),
        extraWritableBindRoots: [], extraDeviceBindPaths: resolveSandboxDeviceBinds(env),
        inheritedReadOnlyCwd: false, chdirToCommandCwd: true,
      });
    if (!bwrap.usesBubblewrap) return undefined;
    // Missing protected paths that cannot get a placeholder mount need the
    // created-path monitor: detect, remove, fail the command. The session
    // sandbox runs it around each of its commands; a per-command launch gets
    // such a plan only when its caller runs it, else the Node launcher does.
    if (bwrap.protectedCreateTargets.length !== 0 && !session &&
        input.monitorProtectedCreates !== true) return undefined;
    const artifact = namespaceInit ? prepareNamespaceInitArtifact(root, bwrap.args) : undefined;
    if (namespaceInit && artifact === undefined) return undefined;
    let sessionExecutable: { path: string; identity: string } | undefined;
    const isCurrent = (): boolean => {
      try {
        return (sessionExecutable === undefined || fileIdentity(sessionExecutable.path) === sessionExecutable.identity) &&
          (artifact === undefined || artifact.isCurrent()) && [input.program, helper, shell].every((file, index) => fileIdentity(file) === identities[index]) &&
          bubblewrapCapabilityContext(launcher.program, input.cwd, env) === context;
      } catch { return false; }
    };
    if (!isCurrent()) return undefined;
    const seccomp = seccompMode === null ? undefined : createNetworkSeccompProgram(seccompMode);
    if (seccomp !== undefined) source = prepareSeccompSource(options.sessionTempRoot, seccomp);
    let sessionSandbox;
    if (session) {
      const executable = path.join(root, "dist/agenc-session-sandbox");
      const stat = fs.statSync(executable);
      if (!mountProc || !stat.isFile() || (stat.mode & 0o022) !== 0 ||
          (stat.uid !== 0 && stat.uid !== process.geteuid!()) ||
          !bwrap.args.includes("--unshare-pid") ||
          bwrap.args.includes("--dev-bind") ||
          permissions.fileSystem.kind !== "restricted" ||
          permissions.fileSystem.entries.some(entry => entry.path.kind === "glob")) return undefined;
      // The executor must be immutable from every command's mount view.
      if (!admitsNamespaceInitMount(bwrap.args, executable)) return undefined;
      sessionExecutable = { path: executable, identity: fileIdentity(executable) };
      const policyPaths = permissions.fileSystem.entries.flatMap(entry => {
        const resolved = resolvePermissionPath(entry.path, options.sandboxPolicyCwd, options.sessionTempRoot);
        return resolved === null ? [] : [resolved];
      });
      const delimiter = bwrap.args.indexOf("--");
      sessionSandbox = { program: launcher.program,
        args: [...bwrap.args.slice(0, delimiter), "--as-pid-1", "--", executable, "--session-executor-v1"],
        env: { ...env, AGENC_LINUX_SANDBOX_ACTIVE: "1" },
        command: options.command, executable,
        policyPaths: [...policyPaths, ...(permissions.fileSystem.reservedReadOnlyPaths ?? []),
          options.sandboxPolicyCwd, options.commandCwd, options.sessionTempRoot],
        protectedCreateTargets: [...bwrap.protectedCreateTargets],
        nestedGitScanRoots: [...bwrap.nestedGitScanRoots],
        nestedGitBaseline: [...bwrap.nestedGitBaseline] };
    }
    const serialize = namespaceInit ? serializeProcessBrokerV3Payload : serializeProcessBrokerV2Payload;
    const payload = serialize({ program: launcher.program, args: sessionSandbox?.args ?? bwrap.args,
      env: { ...env, AGENC_LINUX_SANDBOX_ACTIVE: "1" }, ownerPid: process.pid,
      ...(seccomp === undefined ? {} : { seccomp }) });
    const ownedSource = source;
    const plan = registerDirectBwrapPlan({ payload,
      ...(sessionSandbox === undefined ? {} : { sessionSandbox }),
      ...(sessionSandbox === undefined && bwrap.protectedCreateTargets.length !== 0
        ? { protectedCreateTargets: [...bwrap.protectedCreateTargets] } : {}),
      ...(sessionSandbox === undefined && bwrap.nestedGitScanRoots.length !== 0
        ? { nestedGitScanRoots: [...bwrap.nestedGitScanRoots],
            nestedGitBaseline: [...bwrap.nestedGitBaseline] } : {}),
      ...(artifact === undefined ? {} : { namespaceInitArtifact: artifact.target }), sourceFd: source?.fd, isCurrent,
      dispose: () => ownedSource?.dispose() });
    source = undefined;
    return plan;
  } catch {
    return undefined;
  } finally {
    source?.dispose();
  }
}
