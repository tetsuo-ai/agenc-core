import { bundledNodeLibraries, withoutBundledNodeLibraries } from "../launcher-environment.js";
import { capabilityDigest } from "./capability-hint.js";
import { createProcMountProbeArgs, runProcMountProbe, type ProcMountProbeOptions } from "./proc-probe.js";
import { userRuntimeEnvironment } from "../../utils/runtimeEnvironment.js";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createBwrapCommandArgs,
  insertInnerCommandArgv0,
  type BwrapNetworkMode,
  type BwrapOptions,
} from "./bwrap.js";
import {
  parseLinuxSandboxLauncherArgs,
  type LinuxSandboxLauncherOptions,
} from "./cli.js";
import {
  LINUX_SANDBOX_ARG0,
  SECCOMP_STDIN_FD,
} from "./config.js";
import {
  networkSeccompMode,
  openNetworkSeccompProgramFile,
  type NetworkSeccompMode,
} from "./landlock.js";
import { planLandlockConfinement } from "./landlock-exec.js";
import { protectedCreateExitCode, startProtectedCreateMonitor } from "./protected-create-monitor.js";
import {
  landlockLaunchArgs,
  probeLandlock,
  resolveLandlockRun,
} from "../landlock-run.js";
import {
  preferredBubblewrapLauncher,
  type PreferredBubblewrapLauncherOptions,
  spawnBubblewrap,
  type BubblewrapLauncher,
} from "./launcher.js";
import {
  activateProxyRoutesInNetns,
  prepareHostProxyRoutes,
} from "./proxy-routing.js";
import {
  type FileSystemSandboxPolicy,
  hasFullDiskReadAccess,
  permissionProfileToRuntimePermissions,
  restrictedFileSystemPolicy,
} from "../engine/policy.js";

const ACTIVE_INNER_ENV = "AGENC_LINUX_SANDBOX_ACTIVE";

export interface LinuxSandboxRunDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
  readonly selfCommand?: readonly string[];
  readonly preferredLauncher?: (
    options: PreferredBubblewrapLauncherOptions,
  ) => BubblewrapLauncher | null;
  readonly onStderr?: (line: string) => void;
  /** Whether the kernel runs this file as a native program (tests). */
  readonly isNativeExecutable?: (file: string) => boolean;
}

export async function runLinuxSandboxMain(
  argv: readonly string[] = process.argv.slice(2),
  deps: LinuxSandboxRunDeps = {},
): Promise<number> {
  try {
    const options = parseLinuxSandboxLauncherArgs(argv);
    return await runLinuxSandboxOptions(options, deps);
  } catch (error) {
    deps.onStderr?.(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function runLinuxSandboxOptions(
  options: LinuxSandboxLauncherOptions,
  deps: LinuxSandboxRunDeps = {},
): Promise<number> {
  const hostCommandCwd = options.inheritedCwd ? "." : options.commandCwd;
  // Each launcher process defaults its own React environment again. Restore
  // the incoming command environment before re-exec or an inner-stage hop.
  const env = withoutBundledNodeLibraries(userRuntimeEnvironment(deps.env ?? process.env));
  if (
    options.browserCdpOverStdio &&
    (options.allowNetworkForProxy ||
      permissionProfileToRuntimePermissions(options.permissionProfile).network !== "enabled")
  ) {
    throw new Error("Browser CDP pipe transport requires the browser's enabled-network profile");
  }
  if (options.applySeccompThenExec) {
    if (env[ACTIVE_INNER_ENV] !== "1") {
      throw new Error("inner Linux sandbox stage must run inside bubblewrap");
    }
    const activatedProxy = options.allowNetworkForProxy
      ? await activateProxyRoutesInNetns(requireProxyRouteSpec(options.proxyRouteSpec), env)
      : null;
    try {
      if (activatedProxy !== null) {
        return await runCommandWithInnerSeccomp(options.command, {
          cwd: options.commandCwd,
          env: activatedProxy.env,
          seccompMode: "proxy-routed",
          sessionTempRoot: options.sessionTempRoot,
          preferredLauncher: deps.preferredLauncher,
        });
      }
      return execCommand(options.command, {
        cwd: options.commandCwd,
        env,
        argv0: options.command[0] ?? LINUX_SANDBOX_ARG0,
        browserCdpOverStdio: options.browserCdpOverStdio,
      });
    } finally {
      activatedProxy?.cleanup();
    }
  }

  const runtimePermissions = permissionProfileToRuntimePermissions(
    options.permissionProfile,
  );
  if (
    options.inheritedCwd &&
    options.boundReadOnlyCwd === undefined &&
    !hasFullDiskReadAccess(runtimePermissions.fileSystem)
  ) {
    throw new Error(
      "inherited read-only cwd requires full disk read access in the source permission profile",
    );
  }
  const fileSystem = options.inheritedCwd && options.boundReadOnlyCwd === undefined
    ? restrictedFileSystemPolicy(
        [
          {
            path: { kind: "special", value: { kind: "root" } },
            access: "read",
          },
        ],
        { includePlatformDefaults: true },
      )
    : runtimePermissions.fileSystem;
  const network = runtimePermissions.network;
  const preparedProxy = options.allowNetworkForProxy
    ? await prepareHostProxyRoutes(env, options.sessionTempRoot)
    : null;
  const selfCommand = deps.selfCommand ?? defaultSelfCommand();
  const innerCommand = createInnerLauncherCommand(
    options,
    selfCommand,
    preparedProxy?.serializedSpec ?? null,
  );
  const execDirectly = bubblewrapCanExecCommand(
    options,
    deps.isNativeExecutable ?? isNativeElfExecutable,
  );
  const extraReadOnlyBindRoots = inferredInnerLauncherBindRoots(selfCommand);
  const innerLibrary = !execDirectly && selfCommand[0] === process.execPath
    ? bundledNodeLibraries().LD_LIBRARY_PATH : undefined;
  if (innerLibrary) extraReadOnlyBindRoots.push(innerLibrary);
  const extraWritableBindRoots =
    preparedProxy === null ? [] : [preparedProxy.socketDir];
  const extraDeviceBindPaths = resolveSandboxDeviceBinds(env);
  const proxyRoutedNetwork = options.allowNetworkForProxy;
  const seccompMode = networkSeccompMode(
    network,
    options.allowNetworkForProxy,
    proxyRoutedNetwork,
    options.allowLocalBinding,
  );
  const bwrapSeccompMode = options.allowNetworkForProxy ? null : seccompMode;
  const networkMode = bwrapNetworkMode(network, options.allowNetworkForProxy);
  const inheritedCwdFd = options.inheritedCwd
    ? fs.openSync(
        ".",
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
      )
    : undefined;
  try {
    if (options.boundReadOnlyCwd !== undefined) {
      if (inheritedCwdFd === undefined) throw new Error("bound inherited cwd descriptor is missing");
      const identity = fs.fstatSync(inheritedCwdFd, { bigint: true });
      const expected = options.boundReadOnlyCwd;
      if (!identity.isDirectory() || String(identity.dev) !== expected.dev || String(identity.ino) !== expected.ino || String(identity.mode) !== expected.mode) {
        throw new Error("bound inherited cwd descriptor identity changed");
      }
    }
    const bwrapOptions = (mountProc: boolean): BwrapOptions => ({
      mountProc,
      networkMode,
      sessionTempRoot: options.sessionTempRoot,
      ...(bwrapSeccompMode !== null ? { seccompFd: SECCOMP_STDIN_FD } : {}),
      extraReadOnlyBindRoots,
      extraWritableBindRoots,
      extraDeviceBindPaths,
      inheritedReadOnlyCwd: options.inheritedCwd,
      ...(options.boundReadOnlyCwd === undefined ? {} : { boundReadOnlyCwd: options.boundReadOnlyCwd }),
      ...(execDirectly ? { chdirToCommandCwd: true } : {}),
    });
    const buildBwrapArgs = (mountProc: boolean) =>
      createBwrapCommandArgs(
        execDirectly ? options.command : innerCommand,
        fileSystem,
        options.sandboxPolicyCwd,
        options.commandCwd,
        bwrapOptions(mountProc),
      );
    let bwrapArgs = buildBwrapArgs(options.mountProc);
    if (!bwrapArgs.usesBubblewrap) {
      return execCommand(options.command, {
        cwd: hostCommandCwd,
        env,
        argv0: options.command[0] ?? LINUX_SANDBOX_ARG0,
        browserCdpOverStdio: options.browserCdpOverStdio,
      });
    }
    const launcher = (deps.preferredLauncher ?? preferredBubblewrapLauncher)({
      cwd: hostCommandCwd,
      env,
      requireNamespaces: true,
      ...(options.capabilityHint === undefined ? {} : { capabilityHint: options.capabilityHint }),
    });
    if (launcher === null) {
      if (options.boundReadOnlyCwd !== undefined) throw new Error("narrow descriptor-bound search requires bubblewrap with --ro-bind-fd");
      // Bubblewrap is unusable. Before failing, try the Landlock rung: a
      // kernel allow-list needing no namespaces, carrying the same network
      // seccomp program bwrap would have applied. The plan refuses loudly
      // when the policy needs something an allow-list cannot express, so
      // this path never runs weaker confinement than the caller asked for.
      return await runUnderLandlockFallback({
        options,
        fileSystem,
        seccompMode: bwrapSeccompMode,
        extraReadOnlyBindRoots,
        extraDeviceBindPaths,
        hostCommandCwd,
        env,
        onStderr: deps.onStderr,
      });
    }
    if (options.inheritedCwd && launcher.supportsBindFd !== true) {
      throw new Error(
        "bubblewrap does not support --ro-bind-fd; upgrade bubblewrap before using descriptor-bound tools",
      );
    }
    if (
      options.mountProc &&
      !preflightProcMountSupport({
        launcher,
        fileSystem,
        sandboxPolicyCwd: options.sandboxPolicyCwd,
        commandCwd: options.commandCwd,
        inheritedCwdFd,
        ...(options.boundReadOnlyCwd === undefined ? {} : { boundReadOnlyCwd: options.boundReadOnlyCwd }),
        networkMode,
        sessionTempRoot: options.sessionTempRoot,
      }, env)
    ) {
      bwrapArgs = buildBwrapArgs(false);
    }
    const finalArgs = execDirectly
      ? [...bwrapArgs.args]
      : insertInnerCommandArgv0(
          bwrapArgs.args,
          launcher.supportsArgv0,
          selfCommand[0] ?? process.execPath,
        );
    // Only the inner Node needs the library. Keep bubblewrap itself clean.
    if (innerLibrary) finalArgs.unshift("--setenv", "LD_LIBRARY_PATH", innerLibrary);
    const protectedMonitor = startProtectedCreateMonitor(
      bwrapArgs.protectedCreateTargets,
      bwrapArgs.nestedGitScanRoots,
      bwrapArgs.nestedGitBaseline,
    );
    const spawned = spawnBubblewrap(launcher, finalArgs, {
      cwd: hostCommandCwd,
      env: { ...env, [ACTIVE_INNER_ENV]: "1" },
      stdio: "inherit",
      ...(inheritedCwdFd === undefined ? {} : { inheritedCwdFd }),
      ...(bwrapSeccompMode !== null ? { seccompMode: bwrapSeccompMode } : {}),
      sessionTempRoot: options.sessionTempRoot,
    });
    let protectedCreateViolation = false;
    try {
      const exitCode = await waitForChildWithSignalRelay(spawned.child);
      protectedCreateViolation = protectedMonitor.stop();
      // The launcher's stderr is the command's: say where a nested repository
      // created during the command went.
      const protectedCreateNotice = protectedMonitor.notice?.();
      if (protectedCreateNotice !== undefined) emitLauncherNotice(protectedCreateNotice, deps.onStderr);
      return protectedCreateExitCode(exitCode, protectedCreateViolation);
    } finally {
      if (!protectedCreateViolation) protectedMonitor.stop();
      spawned.cleanup();
    }
  } finally {
    preparedProxy?.cleanup();
    if (inheritedCwdFd !== undefined) fs.closeSync(inheritedCwdFd);
  }
}

/**
 * The launcher's stderr is the command's: a notice about a nested repository
 * created during the command goes there, as one line per outcome, or to the
 * caller's stderr hook when one is given.
 */
function emitLauncherNotice(notice: string, onStderr: ((line: string) => void) | undefined): void {
  if (onStderr !== undefined) {
    for (const line of notice.split("\n")) onStderr(line);
  } else {
    process.stderr.write(`${notice}\n`);
  }
}

async function runUnderLandlockFallback(input: {
  readonly options: LinuxSandboxLauncherOptions;
  readonly fileSystem: FileSystemSandboxPolicy;
  readonly seccompMode: NetworkSeccompMode | null;
  readonly extraReadOnlyBindRoots: readonly string[];
  readonly extraDeviceBindPaths: readonly string[];
  readonly hostCommandCwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onStderr?: (line: string) => void;
}): Promise<number> {
  const unavailable =
    "AgenC could not find bubblewrap on PATH; install bubblewrap or " +
    "configure agenc-linux-sandbox to a valid helper";
  if (input.env.AGENC_DISABLE_LANDLOCK_FALLBACK === "1") {
    throw new Error(unavailable);
  }
  const launcherPath = resolveLandlockRun();
  if (launcherPath === undefined || probeLandlock(launcherPath) !== "full") {
    throw new Error(
      `${unavailable}; the Landlock fallback is also unavailable on this kernel`,
    );
  }
  const plan = planLandlockConfinement({
    fileSystem: input.fileSystem,
    sandboxPolicyCwd: input.options.sandboxPolicyCwd,
    sessionTempRoot: input.options.sessionTempRoot,
    allowNetworkForProxy: input.options.allowNetworkForProxy,
    allowLocalBinding: input.seccompMode === "local-only",
    inheritedCwd: input.options.inheritedCwd,
    extraReadOnlyBindRoots: input.extraReadOnlyBindRoots,
    extraDeviceBindPaths: input.extraDeviceBindPaths,
  });
  if (plan.kind === "refused") {
    throw new Error(
      "bubblewrap is unavailable and the Landlock fallback cannot express " +
        `this policy: ${plan.reason}`,
    );
  }
  // Proxy mode was refused above, so the bwrap-equivalent seccomp decision
  // applies directly; the launcher installs the program itself, so no inner
  // helper stage runs inside the sandbox.
  const program =
    input.seccompMode === null
      ? null
      : openNetworkSeccompProgramFile(
          input.seccompMode,
          input.options.sessionTempRoot,
        );
  try {
    const args = [
      ...landlockLaunchArgs({
        readOnly: plan.readOnly,
        readWrite: plan.readWrite,
        ...(program === null ? {} : { seccompFd: program.stdioFd }),
      }),
      ...input.options.command,
    ];
    // Same post-hoc guarantee as the bubblewrap path: creating a protected
    // metadata target during the run fails the run even when the command
    // itself exits 0. Watch from before the command starts.
    const protectedMonitor = startProtectedCreateMonitor(
      [...plan.protectedCreateTargets],
      [...plan.nestedGitScanRoots],
    );
    let protectedCreateViolation = false;
    try {
      const child = spawn(launcherPath, args, {
        cwd: input.hostCommandCwd,
        env: input.env,
        stdio: input.options.browserCdpOverStdio
          ? ["ignore", "ignore", "inherit", 0, 1]
          : program === null
            ? "inherit"
            : ["inherit", "inherit", "inherit", program.fd],
      });
      const exitCode = await waitForChildWithSignalRelay(child);
      protectedCreateViolation = protectedMonitor.stop();
      // The launcher's stderr is the command's: say where a nested repository
      // created during the command went.
      const protectedCreateNotice = protectedMonitor.notice?.();
      if (protectedCreateNotice !== undefined) emitLauncherNotice(protectedCreateNotice, input.onStderr);
      return protectedCreateExitCode(exitCode, protectedCreateViolation);
    } finally {
      if (!protectedCreateViolation) protectedMonitor.stop();
    }
  } finally {
    program?.cleanup();
  }
}

/**
 * Whether bubblewrap can exec the command itself instead of the inner
 * launcher stage. Without a managed proxy route or CDP pipes the inner stage
 * only execve()s the command, because bubblewrap already loads the seccomp
 * program (`--seccomp`), so running it directly saves a launcher start. That
 * is exact only for a native ELF program named by a path: bubblewrap's execvp
 * runs a file the kernel refuses (ENOEXEC) through /bin/sh and looks a bare
 * name up on a default PATH when PATH is unset, where the inner stage's
 * execve fails and searches the command's own PATH. An inherited cwd keeps
 * the inner stage as well.
 */
function bubblewrapCanExecCommand(
  options: LinuxSandboxLauncherOptions,
  isNativeExecutable: (file: string) => boolean,
): boolean {
  if (
    options.allowNetworkForProxy ||
    options.browserCdpOverStdio ||
    options.inheritedCwd ||
    options.boundReadOnlyCwd !== undefined
  ) {
    return false;
  }
  const program = options.command[0];
  if (program === undefined || !program.includes("/")) return false;
  return isNativeExecutable(path.resolve(options.commandCwd, program));
}

const ELF_MACHINE: Partial<Record<NodeJS.Architecture, number>> = {
  arm: 40,
  arm64: 183,
  ia32: 3,
  loong64: 258,
  ppc64: 21,
  riscv64: 243,
  s390x: 22,
  x64: 62,
};
const ELF_64_BIT_ARCHES = new Set<NodeJS.Architecture>([
  "arm64",
  "loong64",
  "ppc64",
  "riscv64",
  "s390x",
  "x64",
]);

/**
 * Whether `file` is a regular file starting with an ELF header for this
 * machine's architecture and word size, so the kernel runs it rather than
 * refusing it with ENOEXEC. The open never blocks: a FIFO or device is
 * opened nonblocking and rejected before any read.
 */
export function isNativeElfExecutable(
  file: string,
  arch: NodeJS.Architecture = process.arch,
): boolean {
  const machine = ELF_MACHINE[arch];
  if (machine === undefined) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
    if (!fs.fstatSync(fd).isFile()) return false;
    const header = Buffer.alloc(20);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) return false;
    if (header.readUInt32BE(0) !== 0x7f454c46) return false;
    const wordSize = ELF_64_BIT_ARCHES.has(arch) ? 2 : 1;
    if (header[4] !== wordSize) return false;
    const encoding = header[5];
    if (encoding !== 1 && encoding !== 2) return false;
    const eMachine = encoding === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
    return eMachine === machine;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function createInnerLauncherCommand(
  options: LinuxSandboxLauncherOptions,
  selfCommand: readonly string[],
  proxyRouteSpec: string | null,
): string[] {
  return [
    ...selfCommand,
    "--apply-seccomp-then-exec",
    ...(options.browserCdpOverStdio ? ["--browser-cdp-over-stdio"] : []),
    "--sandbox-policy-cwd",
    options.sandboxPolicyCwd,
    "--command-cwd",
    options.commandCwd,
    "--permission-profile",
    JSON.stringify(options.permissionProfile),
    "--session-temp-root",
    options.sessionTempRoot,
    ...(options.mountProc ? [] : ["--no-proc"]),
    ...(options.allowNetworkForProxy ? ["--allow-network-for-proxy"] : []),
    ...(options.allowLocalBinding ? ["--allow-local-binding"] : []),
    ...(proxyRouteSpec === null ? [] : ["--proxy-route-spec", proxyRouteSpec]),
    "--",
    ...options.command,
  ];
}

function defaultSelfCommand(): readonly string[] {
  return [
    process.execPath,
    fileURLToPath(new URL("./main.js", import.meta.url)),
  ];
}

function inferredInnerLauncherBindRoots(selfCommand: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const arg of selfCommand) {
    if (!path.isAbsolute(arg) || !fs.existsSync(arg)) continue;
    const distRoot = runtimeDistRootForPath(arg);
    if (distRoot !== null) {
      roots.add(distRoot);
      continue;
    }
    const stat = fs.statSync(arg);
    roots.add(stat.isDirectory() ? arg : path.dirname(arg));
  }
  return [...roots];
}

function runtimeDistRootForPath(filePath: string): string | null {
  const normalized = path.normalize(filePath);
  const marker = `${path.sep}dist${path.sep}`;
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return null;
  return normalized.slice(0, index + marker.length - 1);
}

function requireProxyRouteSpec(value: string | null): string {
  if (value === null || value.trim().length === 0) {
    throw new Error("managed proxy inner stage is missing a proxy route spec");
  }
  return value;
}

function bwrapNetworkMode(
  network: "enabled" | "disabled" | "restricted",
  allowNetworkForProxy: boolean,
): BwrapNetworkMode {
  if (allowNetworkForProxy) return "proxy-only";
  return network === "enabled" ? "full-access" : "isolated";
}

export async function runCommandWithSupervision(
  command: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly argv0: string;
    readonly browserCdpOverStdio?: boolean;
  },
): Promise<number> {
  const [program, ...args] = command;
  if (program === undefined) {
    throw new Error("Linux sandbox command is missing");
  }
  const child = spawn(program, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: options.browserCdpOverStdio
      ? ["ignore", "ignore", "inherit", 0, 1]
      : "inherit",
    argv0: options.argv0,
  });
  return await waitForChildWithSignalRelay(child);
}

function execCommand(
  command: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly argv0: string;
    readonly browserCdpOverStdio?: boolean;
  },
): Promise<number> {
  // Node closes inherited extra descriptors on exec. Remap only the two CDP
  // channels after confinement, while retaining supervision of the child.
  if (options.browserCdpOverStdio) {
    return runCommandWithSupervision(command, options);
  }
  const [rawProgram, ...args] = command;
  if (rawProgram === undefined) {
    throw new Error("Linux sandbox command is missing");
  }
  const execve = (process as NodeJS.Process & {
    readonly execve?: (
      file: string,
      args: readonly string[],
      env: Readonly<Record<string, string>>,
    ) => never;
  }).execve;
  if (typeof execve !== "function") {
    throw new Error("Linux sandbox execve is unavailable on this Node runtime");
  }
  // execve does NOT search PATH — a bare program name (e.g. `rg` from the
  // system-ripgrep resolution) would die here with ENOENT even when the
  // binary is perfectly mounted inside the namespace. Resolve bare names
  // against the command's own PATH before exec'ing. An absent session PATH is
  // authoritative and must not recover the daemon launcher's process PATH.
  const program = resolveProgramOnPath(rawProgram, options.env);
  process.chdir(options.cwd);
  // Node runs with SIGPIPE and SIGXFSZ ignored, and execve keeps ignored
  // signals ignored. Caught ones reset to their defaults instead, which is
  // what every spawned command (and bubblewrap's own exec) starts with.
  for (const signal of ["SIGPIPE", "SIGXFSZ"] as const) {
    process.on(signal, () => {});
  }
  execve(program, [options.argv0, ...args], stringOnlyEnv(options.env));
  throw new Error("Linux sandbox execve returned unexpectedly");
}

function resolveProgramOnPath(
  program: string,
  env: NodeJS.ProcessEnv,
): string {
  if (program.includes("/")) return program;
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  for (const dir of pathValue.split(":")) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, program);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep searching the remaining PATH entries
    }
  }
  // Not found anywhere: hand the original name back so execve's ENOENT
  // reports the program the caller actually asked for.
  return program;
}

async function runCommandWithInnerSeccomp(
  command: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly seccompMode: NetworkSeccompMode;
    readonly sessionTempRoot: string;
    readonly preferredLauncher?: (
      options: PreferredBubblewrapLauncherOptions,
    ) => BubblewrapLauncher | null;
  },
): Promise<number> {
  const launcher = (options.preferredLauncher ?? preferredBubblewrapLauncher)({
    cwd: options.cwd,
    env: options.env,
  });
  if (launcher === null) {
    throw new Error(
      "AgenC could not find bubblewrap on PATH for inner seccomp application",
    );
  }
  const args = insertFinalCommandArgv0([
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--seccomp",
    String(SECCOMP_STDIN_FD),
    "--",
    ...command,
  ], launcher.supportsArgv0, command[0] ?? process.execPath);
  const spawned = spawnBubblewrap(launcher, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
    seccompMode: options.seccompMode,
    sessionTempRoot: options.sessionTempRoot,
  });
  try {
    return await waitForChildWithSignalRelay(spawned.child);
  } finally {
    spawned.cleanup();
  }
}

function insertFinalCommandArgv0(
  bwrapArgs: readonly string[],
  supportsArgv0: boolean,
  argv0: string,
): string[] {
  const args = [...bwrapArgs];
  const separatorIndex = args.indexOf("--");
  if (separatorIndex === -1) {
    throw new Error("bubblewrap argv is missing command separator");
  }
  if (supportsArgv0) {
    args.splice(separatorIndex, 0, "--argv0", argv0);
  }
  return args;
}

function waitForChildWithSignalRelay(child: ChildProcess): Promise<number> {
  const relays = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
  const listeners = relays.map((signal) => {
    const listener = () => child.kill(signal);
    process.once(signal, listener);
    return { signal, listener };
  });
  return waitForChild(child).finally(() => {
    for (const { signal, listener } of listeners) {
      process.off(signal, listener);
    }
  });
}

function waitForChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signalExitCode(signal));
    });
  });
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    case "SIGHUP":
      return 129;
    case "SIGQUIT":
      return 131;
    default:
      return 1;
  }
}

function stringOnlyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function preflightProcMountSupport(options: ProcMountProbeOptions, env: NodeJS.ProcessEnv): boolean {
  const args = createProcMountProbeArgs(options);
  if (!args.usesBubblewrap) return true;
  // A cached success only keeps --proc. Never cache the no-proc fallback.
  if (options.launcher.capabilityHint?.procArgs === capabilityDigest(args.args)) return true;
  const output = runProcMountProbe(options, args.args, env);
  return output.status === 0 || !isProcMountFailure(output.stderr ?? "");
}

export function isProcMountFailure(stderr: string): boolean {
  // Match only bubblewrap's procfs-mount-specific failure strings. The previous
  // broad `proc|not permitted` substrings false-positived on unrelated stderr,
  // which could let the launcher silently fall back to running without a
  // private procfs while host /proc stayed exposed. Prefer failing closed: only
  // treat a genuine proc-mount error as a recoverable proc-mount failure.
  // bubblewrap reports a procfs mount failure as "Can't mount proc on <dest>"
  // (older builds also emit "Can't mount new procfs").
  return /can't mount (?:new )?proc(?:fs)?\b/i.test(stderr);
}

/**
 * Host device nodes the operator has explicitly allowed into the sandbox,
 * from `AGENC_SANDBOX_DEVICE_BINDS` (colon-separated, e.g.
 * `/dev/ttyUSB0:/dev/ttyACM0`).
 *
 * `--dev /dev` gives the sandbox a fresh minimal devtmpfs, so a board on
 * /dev/ttyUSB0 is visible in sysfs but impossible to open: esptool, a serial
 * monitor and any flash step all fail from inside. That makes embedded work
 * unworkable without a hole, so this is the supervised hole — opt-in per
 * session, never on by default, and deliberately narrow:
 *
 * - absolute paths only, no `..` segments
 * - must live under /dev/ (never /etc, /proc, a socket, a directory)
 * - must exist AND be a character or block device on the host
 * - the host's own permissions still apply inside; binding /dev/ttyUSB0 does
 *   not grant the dialout membership needed to open it
 *
 * Anything failing those checks is dropped silently rather than failing the
 * launch: a stale entry for an unplugged board must not stop every command.
 */
export function resolveSandboxDeviceBinds(
  env: NodeJS.ProcessEnv,
): readonly string[] {
  const raw = env.AGENC_SANDBOX_DEVICE_BINDS;
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const seen = new Set<string>();
  const resolved: string[] = [];
  const accept = (candidatePath: string): void => {
    if (seen.has(candidatePath)) return;
    let stats: fs.Stats;
    try {
      stats = fs.statSync(candidatePath);
    } catch {
      return;
    }
    if (!stats.isCharacterDevice() && !stats.isBlockDevice()) return;
    seen.add(candidatePath);
    resolved.push(candidatePath);
  };
  for (const entry of raw.split(":")) {
    const candidate = entry.trim();
    if (candidate.length === 0) continue;
    if (!path.isAbsolute(candidate)) continue;
    const normalized = path.normalize(candidate);
    if (normalized.split(path.sep).includes("..")) continue;
    if (!normalized.startsWith("/dev/")) continue;
    if (!normalized.includes("*")) {
      accept(normalized);
      continue;
    }
    // Pattern entry, e.g. /dev/ttyUSB* — one setting covers every board the
    // user plugs in, now and later, instead of a path per device. Expanded at
    // every sandbox launch, so a board connected mid-session is picked up by
    // the next command with no reconfiguration. `*` matches within one path
    // segment only; a pattern spanning directories is rejected outright.
    const dir = path.dirname(normalized);
    const base = path.basename(normalized);
    if (dir.includes("*") || dir !== path.normalize(dir)) continue;
    if (!dir.startsWith("/dev")) continue;
    const matcher = new RegExp(
      `^${base.split("*").map(escapeRegExpLiteral).join("[^/]*")}$`,
      "u",
    );
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (matcher.test(name)) accept(path.join(dir, name));
    }
  }
  return resolved;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
