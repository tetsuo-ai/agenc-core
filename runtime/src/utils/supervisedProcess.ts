import { bundledNodeLibraries } from "../sandbox/launcher-environment.js";
import { sessionProcessBoundaries } from "./session-process-boundary.js";
import { attachProtectedCreateMonitor, startProtectedCreateMonitor } from "../sandbox/linux-launcher/protected-create-monitor.js";
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { serializeProcessBrokerPayload } from "./process-broker-protocol.js";
import { ProcessBrokerV3StatusDecoder, PROCESS_BROKER_V3_CAPABILITY, type ProcessBrokerV3Outcome } from "./process-broker-protocol-v3.js";
import { PROCESS_BROKER_V2_CAPABILITY } from "./process-broker-protocol-v2.js";
import { consumeDirectBwrapPlan, type PreparedDirectBwrap, type DirectBwrapHandoff } from "./direct-bwrap-handoff.js";
import { isSignalablePid } from "./child-signal.js";
import { preferLaunchedProcessAsOomVictim } from "./oom-preference.js";

import {
  resolveTrustedWindowsSystemExecutable,
  resolveTrustedWindowsSystemPaths,
  type TrustedWindowsSystemPaths,
} from "./windows-system-path.js";
import {
  SandboxExecutionLeaseCleanupError,
  isSandboxPreparedSpawn,
  type SandboxPreparedSpawn,
} from "../sandbox/execution-prepared-spawn.js";

export type SupervisedProcessStopReason =
  | "timeout"
  | "aborted"
  | "output_limit"
  | "consumer_limit"
  | "spawn_error"
  | "residual_process";

export interface SupervisedProcessCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly argv0?: string;
}

export interface SupervisedProcessControl {
  /** OS process id observed for this supervised child, when available. */
  readonly processId?: number;
  stop(reason?: "consumer_limit"): void;
}

/**
 * Deterministic prepared-spawn settlement for authority tests. When set, the
 * supervisor skips spawning and resolves with this cleanup verdict under the
 * active broker lease.
 */
export interface SupervisedProcessDeterministicSettlement {
  readonly backstopExpired: boolean;
  readonly processTreeCleanupProven: boolean;
  readonly stopReason?: SupervisedProcessStopReason;
  readonly forced?: boolean;
  readonly error?: Error;
}

export interface SupervisedProcessOptions {
  /** Optional caller-supplied deadline. Omitted means unbounded. */
  readonly timeoutMs?: number;
  readonly maxOutputBytes: number;
  /**
   * Retain stdout in the result and charge it to `maxOutputBytes`.
   *
   * Set to false only for a streaming consumer which supplies `onStdout` and
   * enforces its own record, decoded-byte, and aggregate-work ceilings. Stderr
   * remains retained and charged to `maxOutputBytes`.
   */
  readonly captureStdout?: boolean;
  /** Optional bounded source bytes for native helpers that read stdin. */
  readonly stdin?: string | Buffer;
  readonly signal?: AbortSignal;
  readonly terminateGraceMs?: number;
  readonly settleBackstopMs?: number;
  /** Select the Linux containment backend explicitly for deterministic tests. */
  readonly linuxContainment?: "auto" | "subreaper";
  /** Trusted pipe-shell optimization. Evaluated only AFTER backend selection. */
  readonly directBwrap?: {
    readonly protocol?: "v3";
    readonly prepare: () => PreparedDirectBwrap | undefined;
    readonly validateAdmission: () => void;
    readonly signal: AbortSignal;
  };
  /**
   * Test-only settlement that replaces real process cleanup. Production
   * callers must omit this; prepared-spawn authority tests use it to enter
   * the unproven-cleanup path without racing OS exit timing.
   */
  readonly deterministicSettlement?: SupervisedProcessDeterministicSettlement;
  readonly onStdout?: (
    chunk: Buffer,
    control: SupervisedProcessControl,
  ) => void;
  readonly onStderr?: (
    chunk: Buffer,
    control: SupervisedProcessControl,
  ) => void;
}

export interface SupervisedProcessResult {
  readonly commandOutcome?: ProcessBrokerV3Outcome;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly stopReason?: SupervisedProcessStopReason;
  readonly forced: boolean;
  readonly backstopExpired: boolean;
  readonly error?: Error;
  /**
   * False only when the supervisor explicitly could not prove that the entire
   * process tree stopped. Optional so legacy result producers remain valid.
   */
  readonly processTreeCleanupProven?: boolean;
  /**
   * True only after Node reports the child `spawn` event, false only when the
   * supervisor proves it returned before spawning, and absent when the spawn
   * boundary is ambiguous (for example an asynchronous spawn error).
   */
  readonly processStarted?: boolean;
}

const DEFAULT_TERMINATE_GRACE_MS = 500;
const DEFAULT_SETTLE_BACKSTOP_MS = 1_000;
const PROCESS_TREE_POLL_INTERVAL_MS = 20;
/**
 * A tree wait polls every PROCESS_TREE_POLL_INTERVAL_MS for this long, then
 * every PROCESS_TREE_SLOW_POLL_INTERVAL_MS. On Darwin every poll runs `ps`
 * synchronously (about 20-40 ms), so a wait of several seconds at the fast
 * rate would keep the event loop busy for most of it. Waits up to the default
 * backstop never reach the slow rate.
 */
const PROCESS_TREE_FAST_POLL_WINDOW_MS = 1_000;
const PROCESS_TREE_SLOW_POLL_INTERVAL_MS = 250;
/**
 * How long a Linux-cgroup member still visible when the leader closes is given
 * to finish exiting before it counts as residue.
 *
 * The leader's `close` fires once its own stdio is done and it has been reaped,
 * which says nothing about a helper it spawned moments earlier: that helper can
 * still populate the cgroup while it tears itself down. On a loaded machine
 * that gap widens enough to be observed routinely, so an instantaneous look
 * reports residue for a tree that is already on its way out. A real leak is
 * still inside the cgroup when this window closes -- containment guarantees it
 * cannot slip away unseen -- so the distinction costs nothing but a bounded
 * wait, paid only when anything is alive at close at all.
 *
 * This window applies ONLY to the cgroup boundary. The other containment
 * paths either report residue authoritatively (Linux subreaper, Windows job)
 * or can observe it only in the instant of close (the darwin POSIX gate
 * settles its own process group during teardown), so they classify
 * synchronously; waiting there erases the signal instead of de-noising it.
 */
const RESIDUAL_SETTLE_WINDOW_MS = 250;
const PROCESS_TABLE_TIMEOUT_MS = 2_000;
const MAX_PROCESS_TABLE_BYTES = 4 * 1024 * 1024;
const MAX_PROCESS_TABLE_RECORDS = 32_768;
const MAX_OWNED_PROCESS_IDENTITIES = 4_096;
const LINUX_SUBREAPER_BROKER_NAME = "agenc-process-broker";
const WINDOWS_JOB_BROKER_NAME = "agenc-process-job-broker.exe";
const WINDOWS_COMMAND_LINE_QUOTE_CODE_UNIT = 0x22;
const WINDOWS_COMMAND_LINE_SPACE_CODE_UNIT = 0x20;
const WINDOWS_COMMAND_LINE_TAB_CODE_UNIT = 0x09;
const WINDOWS_COMMAND_LINE_BACKSLASH_CODE_UNIT = 0x5c;

const LINUX_CGROUP_OWNER_WATCHDOG_SCRIPT = String.raw`
set -u
declare -A agenc_cgroups=()
agenc_stopping=0

agenc_cleanup() {
  if [[ "$agenc_stopping" == "1" ]]; then
    return
  fi
  agenc_stopping=1
  trap - HUP INT TERM

  # Kill every registered boundary first so cleanup latency is bounded by the
  # slowest cgroup rather than the sum of every cgroup's exit latency.
  for agenc_path in "${"$"}{agenc_cgroups[@]}"; do
    printf '1\n' > "$agenc_path/cgroup.kill" 2>/dev/null || true
  done

  for _agenc_attempt in {1..100}; do
    agenc_remaining=0
    for agenc_path in "${"$"}{agenc_cgroups[@]}"; do
      if [[ ! -e "$agenc_path/cgroup.events" ]]; then
        continue
      fi
      agenc_events=$(<"$agenc_path/cgroup.events") || true
      if [[ "$agenc_events" == *"populated 0"* ]]; then
        rmdir "$agenc_path" 2>/dev/null || true
      else
        agenc_remaining=1
      fi
    done
    if [[ "$agenc_remaining" == "0" ]]; then
      break
    fi
    sleep 0.01
  done
}

trap 'agenc_cleanup; exit 0' HUP INT TERM

# stdin is an ownership lease. The Node owner keeps its write end open and
# registers cgroups over this same pipe. SIGKILL/crash closes the pipe in the
# kernel, causing EOF and fail-closed cleanup without a polling process.
while IFS=' ' read -r agenc_operation agenc_id agenc_path; do
  case "$agenc_operation" in
    ADD)
      agenc_cgroups["$agenc_id"]="$agenc_path"
      printf 'READY %s\n' "$agenc_id"
      ;;
    REMOVE)
      unset 'agenc_cgroups['"$agenc_id"']'
      ;;
  esac
done

agenc_cleanup
`;

const POSIX_OWNER_WATCHDOG_SCRIPT = String.raw`
'use strict';
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

// Never rewrite Darwin argv: process-list readers can scan into environ.
if (process.platform === 'linux') {
  process.title = 'agenc-process-owner-watchdog';
}
const encoded = process.env.AGENC_PROCESS_WATCHDOG_CONFIG;
delete process.env.AGENC_PROCESS_WATCHDOG_CONFIG;
if (!encoded) process.exit(125);
const config = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
if (!Number.isSafeInteger(config.rootPid) || config.rootPid <= 1) process.exit(125);
const tracked = new Map();
let stopping = false;
let timer;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function snapshot(rootOnly) {
  const result = spawnSync(
    '/bin/ps',
    rootOnly
      ? ['-o', 'pid=,ppid=,state=,lstart=', '-p', String(config.rootPid)]
      : ['-axo', 'pid=,ppid=,state=,lstart='],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 2000 }
  );
  if (result.error || result.signal || result.status !== 0) return null;
  const records = new Map();
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(ppid)) continue;
    records.set(pid, {
      pid,
      ppid,
      state: match[3],
      identity: pid + ':' + match[4],
    });
  }
  return records;
}

function extendTracked(rootOnly) {
  if (config.cgroupPath) return;
  const records = snapshot(rootOnly);
  if (!records) return;
  const root = records.get(config.rootPid);
  if (root && tracked.size === 0) tracked.set(root.identity, root);
  const liveKnown = new Set();
  for (const record of records.values()) {
    if (tracked.has(record.identity)) liveKnown.add(record.pid);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of records.values()) {
      if (!liveKnown.has(record.ppid) || tracked.has(record.identity)) continue;
      tracked.set(record.identity, record);
      liveKnown.add(record.pid);
      changed = true;
    }
  }
}

function killTracked() {
  if (config.cgroupPath) {
    try {
      fs.writeFileSync(config.cgroupPath + '/cgroup.kill', '1\n');
    } catch {}
    return;
  }
  extendTracked();
  const records = snapshot();
  for (const record of [...tracked.values()].reverse()) {
    if (record.pid <= 1) continue;
    const current = records && records.get(record.pid);
    if (!current || current.identity !== record.identity) continue;
    try { process.kill(-record.pid, 'SIGKILL'); } catch {}
    try { process.kill(record.pid, 'SIGKILL'); } catch {}
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  if (timer) clearInterval(timer);
  killTracked();
  if (config.cgroupPath) {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      try {
        const events = fs.readFileSync(
          config.cgroupPath + '/cgroup.events',
          'utf8'
        );
        if (/(?:^|\n)populated 0(?:\n|$)/.test(events)) {
          try { fs.rmdirSync(config.cgroupPath); } catch {}
          break;
        }
      } catch {
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  process.exit(0);
}

function watch() {
  timer = setInterval(() => {
    extendTracked();
    if (
      process.ppid !== config.ownerPid ||
      !alive(config.ownerPid) ||
      !alive(config.rootPid)
    ) stop();
  }, 25);
}

process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('SIGHUP', stop);
// Readiness gates the command: the root is still blocked on its handoff and
// has no children, so the first snapshot needs only the root's own identity.
// Querying that one pid is far cheaper than a whole-table ps.
extendTracked(true);
if (config.awaitRelease === true) {
  // A prepared launch: no command has been chosen for the root yet. It is
  // blocked on its handoff and can start nothing, so there is nothing to
  // poll for. The owner writes one line here just before it hands the root a
  // command; until then this channel is the ownership lease, and its end
  // (the owner exited or dropped the launch) stops the root.
  let channel;
  try {
    channel = new (require('node:net').Socket)({ fd: 3, readable: true, writable: true });
  } catch {
    stop();
  }
  channel.on('error', stop);
  channel.on('end', stop);
  channel.once('data', () => {
    channel.removeAllListeners();
    channel.on('error', () => {});
    channel.destroy();
    watch();
  });
  channel.write('ready\n');
} else {
  try {
    fs.writeSync(3, 'ready\n');
    fs.closeSync(3);
  } catch {
    stop();
  }
  watch();
}
`;

export const POSIX_PROCESS_GATE_SCRIPT = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function fail(message, exitCode = 125) {
  try {
    process.stderr.write('agenc-process-gate: ' + message + '\n');
  } finally {
    process.exit(exitCode);
  }
}

// The handoff is one JSON document followed by a newline. Read until that
// terminator (or end-of-file, for an older owner) with blocking reads. On
// darwin a socketpair's end-of-file raced the child's first read and was
// lost about one spawn in two hundred; the child then sat in readFileSync
// forever and the owner timed it out with nothing to show for it.
let config;
try {
  const chunk = Buffer.alloc(65536);
  const parts = [];
  let totalBytes = 0;
  let terminated = false;
  while (!terminated) {
    let bytes;
    try {
      bytes = fs.readSync(3, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error && (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      throw error;
    }
    if (bytes === 0) break;
    totalBytes += bytes;
    if (totalBytes > 2 * 1024 * 1024) throw new Error('oversized containment handoff');
    const part = Buffer.from(chunk.subarray(0, bytes));
    const newline = part.indexOf(0x0a);
    if (newline === -1) {
      parts.push(part);
    } else {
      parts.push(part.subarray(0, newline));
      terminated = true;
    }
  }
  fs.closeSync(3);
  config = JSON.parse(Buffer.concat(parts).toString('utf8'));
} catch {
  fail('invalid containment handoff');
}

if (
  !config ||
  typeof config.program !== 'string' ||
  typeof config.argv0 !== 'string' ||
  !Array.isArray(config.args) ||
  !config.args.every((argument) => typeof argument === 'string') ||
  !Array.isArray(config.environment)
) {
  fail('invalid containment configuration');
}

const environment = Object.create(null);
for (const entry of config.environment) {
  if (
    !Array.isArray(entry) ||
    entry.length !== 2 ||
    typeof entry[0] !== 'string' ||
    typeof entry[1] !== 'string'
  ) {
    fail('invalid containment environment');
  }
  environment[entry[0]] = entry[1];
}

function resolveProgram(program) {
  if (program.includes('/')) return program;
  const searchPath = Object.prototype.hasOwnProperty.call(environment, 'PATH')
    ? environment.PATH
    : '/usr/bin:/bin';
  for (const entry of searchPath.split(':')) {
    const candidate = path.resolve(entry === '' ? '.' : entry, program);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

const executable = resolveProgram(config.program);
if (executable === null) {
  fail('executable not found: ' + config.program, 127);
}
if (typeof process.execve !== 'function') {
  fail('runtime does not support process.execve');
}
process.execve(
  executable,
  [config.argv0, ...config.args],
  environment
);
fail('process.execve returned unexpectedly');
`;

type ProcessTreeChild = Pick<
  ChildProcess,
  "pid" | "kill" | "exitCode" | "signalCode"
>;

type NativeProcessRecord = {
  readonly pid: number;
  readonly ppid: number;
  readonly state: string | null;
  readonly startToken: string;
};

type OwnedProcessBoundary = {
  readonly rootPid: number;
  readonly identities: Map<string, NativeProcessRecord>;
  current: Map<number, NativeProcessRecord>;
  snapshotComplete: boolean;
  overflowed: boolean;
};

type NativeProcessSnapshot = {
  readonly records: Map<number, NativeProcessRecord>;
  readonly complete: boolean;
};

const ownedProcessBoundaries = new WeakMap<object, OwnedProcessBoundary>();

type LinuxCgroupBoundary = {
  readonly path: string;
  released: boolean;
};

const linuxCgroupBoundaries = new WeakMap<object, LinuxCgroupBoundary>();
const windowsJobBoundaries = new WeakSet<object>();
const posixOwnerWatchdogs = new WeakMap<object, ChildProcess>();
/**
 * Contained launches that were abandoned before the command started: the
 * gate was killed while it still held the command because its owner
 * watchdog never confirmed. The supervisor reports these as spawn errors
 * with this reason, not as a command that ran and was killed with no output.
 */
const containedLaunchFailures = new WeakMap<object, Error>();

/**
 * How long a contained command waits for its owner watchdog before the
 * launch is abandoned. The command has not started while it waits, so a
 * longer wait costs only time. On macOS the watchdog is a fresh Node process
 * that snapshots the whole process table before it reports ready; on a busy
 * or swapping machine that took more than the old 2 s, and every command
 * launched then was killed before it ran (a Goal's worktree step reported
 * its base commit as missing).
 */
const CONTAINED_WATCHDOG_READY_TIMEOUT_MS = 15_000;
let containedWatchdogReadyTimeoutMs = CONTAINED_WATCHDOG_READY_TIMEOUT_MS;

/** Tests only: shorten the watchdog readiness deadline. Returns a restore function. */
export function setContainedWatchdogReadyTimeoutForTesting(ms: number): () => void {
  const previous = containedWatchdogReadyTimeoutMs;
  containedWatchdogReadyTimeoutMs = ms;
  return () => {
    containedWatchdogReadyTimeoutMs = previous;
  };
}

/**
 * Arm a readiness deadline that cannot beat a readiness reply that already
 * arrived. libuv runs expired timers before it polls for I/O, so after this
 * event loop was blocked past the deadline, a plain timer fired first and
 * abandoned a launch whose watchdog had long since answered. Deciding one
 * turn later lets the poll phase deliver that reply first; `onExpired` must
 * do nothing once the launch was released.
 */
function armReadinessDeadline(onExpired: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    setImmediate(onExpired);
  }, containedWatchdogReadyTimeoutMs);
  timer.unref?.();
  return timer;
}

type LinuxSubreaperControlSignal = "SIGTERM" | "SIGUSR2";

type LinuxSubreaperBoundary = {
  readonly status: Readable;
  readonly nativeKill: (signal?: NodeJS.Signals | number) => boolean;
  processClosed: boolean;
  statusClosed: boolean;
  closed: boolean;
  ready: boolean;
  residual: boolean;
  verified: boolean;
  pendingSignal?: LinuxSubreaperControlSignal;
  protocolError?: Error;
  readonly outcomeDecoder?: ProcessBrokerV3StatusDecoder;
  commandOutcome?: ProcessBrokerV3Outcome;
};

const linuxSubreaperBoundaries = new WeakMap<object, LinuxSubreaperBoundary>();

/** Available only after transport EOF AND independently proven tree cleanup. */
export function containedProcessCommandOutcome(child: ProcessTreeChild): ProcessBrokerV3Outcome | undefined {
  const session = sessionProcessBoundaries.get(child);
  if (session) return session.outcome();
  const boundary = linuxSubreaperBoundaries.get(child);
  return boundary?.closed && boundary.verified && boundary.protocolError === undefined
    ? boundary.commandOutcome : undefined;
}

/**
 * Allow an exited child's native cleanup proof to drain before verification.
 * A complete subreaper proof ends the wait immediately. A child with no native
 * boundary (the POSIX gate, as on Darwin) ends it once every stdio stream has
 * closed and its process group is empty: the window lets exiting group members
 * finish, and none remain. Missing proof, a group that still has a member, and
 * the other containment backends retain the bounded settlement window.
 * Resolution is only a scheduling signal, never cleanup authority: callers
 * must still run terminateProcessTreeAndReport and handle its failure.
 */
export function waitForContainedProcessSettlement(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  const session = sessionProcessBoundaries.get(child);
  if (session) return session.settled;
  const boundary = linuxSubreaperBoundaries.get(child);
  const groupOnly =
    boundary === undefined &&
    process.platform !== "win32" &&
    !linuxCgroupBoundaries.has(child) &&
    !windowsJobBoundaries.has(child);
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      child.removeListener("close", onClose);
      resolve();
    };
    const onClose = (): void => {
      if (
        boundary?.closed === true &&
        boundary.ready &&
        boundary.verified &&
        boundary.protocolError === undefined
      ) {
        finish();
        return;
      }
      if (groupOnly && processGroupIsEmpty(child)) finish();
    };
    const timer = setTimeout(finish, 20);
    timer.unref?.();
    if (boundary !== undefined) {
      // spawnContainedProcess registered its close listener first, so all
      // status bytes and boundary flags are settled before this listener runs.
      child.once("close", onClose);
      onClose(); // Also handle a child that closed before subscription.
    } else if (groupOnly) {
      // 'close' follows 'exit' once stdout and stderr have ended, so all
      // output has been delivered.
      child.once("close", onClose);
      if (stdioClosed(child)) onClose();
    }
  });
}

/** The leader exited and both output streams have closed: 'close' is due or done. */
function stdioClosed(child: ChildProcessWithoutNullStreams): boolean {
  return (
    leaderReaped(child) &&
    child.stdout.closed === true &&
    child.stderr.closed === true
  );
}

/**
 * True only when no process, zombies included, is left in the child's process
 * group. EPERM means a member exists under another user.
 */
function processGroupIsEmpty(child: Pick<ChildProcess, "pid">): boolean {
  if (!isSignalablePid(child.pid)) return false;
  try {
    process.kill(-child.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

let compiledLinuxSubreaperBroker: string | undefined;
let compiledLinuxSubreaperBrokerRoot: string | undefined;
let compiledWindowsJobBroker: string | undefined;
let compiledWindowsJobBrokerRoot: string | undefined;

type LinuxCgroupWatchdogPendingRegistration = {
  readonly child: ChildProcessWithoutNullStreams;
  readonly gate: Writable;
  readonly gatePayload: string;
  readonly timer: NodeJS.Timeout;
};

type LinuxCgroupWatchdogState = {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending: Map<string, LinuxCgroupWatchdogPendingRegistration>;
  readonly active: Map<string, ChildProcessWithoutNullStreams>;
  stdoutBuffer: string;
  failed: boolean;
};

type LinuxCgroupWatchdogRegistration = {
  readonly state: LinuxCgroupWatchdogState;
  readonly id: string;
};

let linuxCgroupOwnerWatchdog: LinuxCgroupWatchdogState | null = null;
let linuxCgroupWatchdogRegistrationSequence = 0;
const linuxCgroupWatchdogRegistrations = new WeakMap<
  object,
  LinuxCgroupWatchdogRegistration
>();

export interface ContainedProcessSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly argv0?: string;
  /** Select the deterministic Linux subreaper boundary even when cgroup v2 is available. */
  readonly linuxContainment?: "auto" | "subreaper";
  /**
   * Darwin: claim the launch `prepareContainedProcessLaunch` prepared in this
   * `cwd`, if one is waiting. That child was spawned before this call, so a
   * caller that opts in must not wait for its 'spawn' event.
   */
  readonly usePreparedLaunch?: boolean;
  /** Trusted pipe-shell optimization. Evaluated only AFTER backend selection. */
  readonly directBwrap?: {
    readonly protocol?: "v3";
    readonly prepare: () => PreparedDirectBwrap | undefined;
    readonly validateAdmission: () => void;
    readonly signal: AbortSignal;
  };
}

/** What `terminateProcessTreeAndWait` found when it went to stop a tree. */
export interface TerminateProcessTreeOutcome {
  readonly commandOutcome?: ProcessBrokerV3Outcome;
  readonly residualProcessesObserved?: boolean;
  /**
   * True when processes the command had left behind (a shell `&` job, nohup,
   * setsid, or a daemon that forked away from its leader) were stopped:
   * either the tree still had a live member when cleanup began, or the
   * Linux subreaper broker reports that it stopped residual descendants
   * itself when the leader exited. False when the tree was already gone on
   * its own. The Windows `taskkill` path cannot tell the two apart and
   * reports false.
   */
  readonly residualProcessesTerminated: boolean;
}

const TREE_ALREADY_GONE: TerminateProcessTreeOutcome = Object.freeze({
  residualProcessesTerminated: false,
});
const RESIDUE_TERMINATED: TerminateProcessTreeOutcome = Object.freeze({
  residualProcessesTerminated: true,
});

export interface TerminateProcessTreeOptions {
  readonly terminateGraceMs?: number;
  readonly killGraceMs?: number;
  readonly label?: string;
}

/**
 * One JSON document plus a newline terminator. JSON.stringify never emits a
 * raw newline, so the terminator is unambiguous, and the gate stops reading
 * at it instead of waiting for an end-of-file that darwin socketpairs
 * occasionally fail to deliver (see the gate script). Exported for the test
 * that drives the gate script directly.
 */
export function serializePosixProcessGatePayload(
  program: string,
  args: readonly string[],
  options: ContainedProcessSpawnOptions,
): string {
  const environment: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(options.env)) {
    if (value !== undefined) environment.push([name, String(value)]);
  }
  const payload = `${JSON.stringify({
    program,
    argv0: options.argv0 ?? program,
    args,
    environment,
  })}\n`;
  if (Buffer.byteLength(payload) > 2 * 1024 * 1024) {
    throw new Error("process gate payload exceeds 2 MiB");
  }
  return payload;
}

function trustedPosixBootstrapEnvironment(
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    LANG: "C",
    LC_ALL: "C",
    PATH: "/usr/bin:/bin",
    ...extra,
  };
}

/**
 * Spawn a process behind the strongest process-lifetime boundary available.
 *
 * Linux uses a private cgroup-v2 leaf or native subreaper, and Windows uses a
 * Job Object, so those platforms retain recursive kernel ownership. On
 * Darwin, cleanup covers the detached process group plus PID/start identities
 * observed while descendants remain connected through the PPID tree; a
 * complete fork/setsid/reparent chain between snapshots is not observable.
 */
export function spawnContainedProcess(
  program: string,
  args: readonly string[],
  options: ContainedProcessSpawnOptions,
): ChildProcessWithoutNullStreams {
  assertSpawnableWorkingDirectory(options.cwd);
  if (process.platform === "win32") {
    return spawnWindowsJobContainedProcess(program, args, options);
  }
  const cgroupPath =
    process.platform === "linux" && options.linuxContainment !== "subreaper"
      ? createPrivateLinuxCgroup()
      : null;
  if (process.platform === "linux" && cgroupPath === null) {
    if (options.directBwrap !== undefined) {
      const brokerPath = resolveLinuxSubreaperBroker();
      const brokerContext = describeDirectBroker(brokerPath, options.cwd, options.directBwrap.protocol);
      if (brokerContext !== undefined) {
        const plan = options.directBwrap.prepare();
        if (plan !== undefined) {
          const handoff = consumeDirectBwrapPlan(plan);
          let dispatched = false;
          try {
            if (directArtifactMatchesBroker(handoff, brokerPath, options.directBwrap.protocol) && handoff.isCurrent() && directBrokerContext(brokerPath, options.cwd) === brokerContext) {
              options.directBwrap.validateAdmission();
              options.directBwrap.signal.throwIfAborted();
              dispatched = true;
              // Missing protected paths this launch leaves unmounted: watch
              // them from before the command starts until its owner stops the
              // monitor after the whole process tree is gone.
              const monitor = (handoff.protectedCreateTargets === undefined &&
                (handoff.nestedGitScanRoots === undefined || handoff.nestedGitScanRoots.length === 0))
                ? undefined
                : startProtectedCreateMonitor(
                    handoff.protectedCreateTargets ?? [],
                    handoff.nestedGitScanRoots ?? [],
                    handoff.nestedGitBaseline,
                  );
              try {
                const child = spawnLinuxSubreaperContainedProcess(program, args, options, {
                  ...handoff, brokerPath, brokerContext,
                });
                if (monitor !== undefined) attachProtectedCreateMonitor(child, monitor);
                return child;
              } catch (error) {
                monitor?.stop();
                throw error;
              }
            }
          } finally {
            if (!dispatched) handoff.dispose();
          }
        }
      }
    }
    return spawnLinuxSubreaperContainedProcess(program, args, options);
  }

  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    const gatePayload = serializePosixProcessGatePayload(
      program,
      args,
      options,
    );
    if (options.usePreparedLaunch === true && cgroupPath === null) {
      const prepared = claimPreparedPosixLaunch(options.cwd, gatePayload);
      if (prepared !== undefined) return prepared;
    }
    child = spawn(process.execPath, ["-e", POSIX_PROCESS_GATE_SCRIPT], {
      cwd: options.cwd,
      env: trustedPosixBootstrapEnvironment(bundledNodeLibraries()),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    if (child.pid === undefined || child.pid <= 0) {
      throw new Error("contained process did not publish a pid");
    }
    // Before the gate receives its command: the command inherits the score.
    preferLaunchedProcessAsOomVictim(child.pid);
    if (cgroupPath !== null) {
      writeFileSync(join(cgroupPath, "cgroup.procs"), `${child.pid}\n`);
      linuxCgroupBoundaries.set(child, {
        path: cgroupPath,
        released: false,
      });
    }
    const gate = child.stdio[3];
    if (
      gate === undefined ||
      gate === null ||
      typeof gate === "number" ||
      !("end" in gate)
    ) {
      throw new Error("contained process gate FD is unavailable");
    }
    // Killing the contained process while the one-shot gate is closing may
    // surface ECONNRESET on this private stream. It is not a user-visible I/O
    // failure and must not become an unhandled process-level exception.
    gate.on("error", () => {});
    launchPosixOwnerWatchdog(child, gate, gatePayload, cgroupPath);
    return child;
  } catch (error) {
    if (child !== undefined) {
      // A failed spawn still emits its error on the next tick; with no
      // listener that is an uncaught exception in the daemon.
      child.on("error", () => {});
      safeKill(child, "SIGKILL");
    }
    if (cgroupPath !== null) removeEmptyLinuxCgroup(cgroupPath);
    throw error;
  }
}

/**
 * Linux fallback for hosts which do not delegate a writable cgroup-v2 leaf.
 *
 * A polling process table cannot observe a child which forks, calls setsid(2),
 * and exits between samples. The native broker instead becomes a kernel
 * subreaper before it starts the command. Orphaned descendants are therefore
 * reparented to that unique broker and cannot escape its forced cleanup.
 */
const directBrokerCapabilities = new Set<string>();
function directBrokerContext(broker: string, cwd: string): string | undefined {
  if (!isTrustedLinuxSubreaperBroker(broker)) return undefined;
  try {
    const binary = statSync(broker, { bigint: true });
    const directory = statSync(cwd, { bigint: true });
    const context = {
      program: realpathSync(broker),
      binary: [binary.dev, binary.ino, binary.size, binary.mode, binary.uid,
        binary.gid, binary.mtimeNs, binary.ctimeNs].map(String),
      cwd: [realpathSync(cwd), String(directory.dev), String(directory.ino)],
      uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(),
      namespaces: ["user", "mnt", "net", "pid"].map(name => readlinkSync(`/proc/self/ns/${name}`)),
      mounts: readFileSync("/proc/self/mountinfo", "utf8"),
    };
    return createHash("sha256").update(JSON.stringify(context)).digest("hex");
  } catch { return undefined; }
}
function directArtifactMatchesBroker(handoff: DirectBwrapHandoff, broker: string, protocol?: "v3"): boolean {
  if (protocol !== "v3") return handoff.namespaceInitArtifact === undefined;
  try {
    return handoff.namespaceInitArtifact === join(dirname(realpathSync(broker)), "agenc-namespace-init-entry") &&
      handoff.payload.subarray(0, 4).equals(Buffer.from("AGB3"));
  } catch { return false; }
}

function describeDirectBroker(broker: string, cwd: string, protocol?: "v3"): string | undefined {
  const context = directBrokerContext(broker, cwd);
  if (context === undefined) return undefined;
  const cacheKey = `${protocol ?? "v2"}:${context}`;
  if (directBrokerCapabilities.has(cacheKey)) return context;
  try {
    const description = execFileSync(broker, [protocol === "v3" ? "--describe-protocol-v3" : "--describe-protocol"], {
      cwd, env: trustedPosixBootstrapEnvironment(), encoding: "utf8",
      timeout: 3_000, maxBuffer: 256, killSignal: "SIGKILL",
    });
    if (description !== (protocol === "v3" ? PROCESS_BROKER_V3_CAPABILITY : PROCESS_BROKER_V2_CAPABILITY) + "\n" ||
        directBrokerContext(broker, cwd) !== context) return undefined;
    if (directBrokerCapabilities.size >= 64) directBrokerCapabilities.clear();
    directBrokerCapabilities.add(cacheKey);
    return context;
  } catch { return undefined; }
}

function spawnLinuxSubreaperContainedProcess(
  program: string,
  args: readonly string[],
  options: ContainedProcessSpawnOptions,
  direct?: DirectBwrapHandoff & { readonly brokerPath: string; readonly brokerContext: string },
): ChildProcessWithoutNullStreams {
  const brokerPath = direct?.brokerPath ?? resolveLinuxSubreaperBroker();
  const payload = direct?.payload ?? serializeProcessBrokerPayload(program, args, options);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
    brokerPath,
    direct === undefined ? [] : [direct.namespaceInitArtifact === undefined ? "--bootstrap-v2" : "--bootstrap-v3"],
    {
      cwd: options.cwd,
      env: trustedPosixBootstrapEnvironment(),
      stdio: direct?.sourceFd === undefined
        ? ["pipe", "pipe", "pipe", "pipe", "pipe"]
        : ["pipe", "pipe", "pipe", "pipe", "pipe", direct.sourceFd],
      detached: true,
      windowsHide: true,
    },
  ) as ChildProcessWithoutNullStreams;
  } catch (error) {
    direct?.dispose();
    throw error;
  }
  let disposalError: Error | undefined;
  try { direct?.dispose(); } catch (error) { disposalError = toError(error); }
  if (child.pid === undefined || child.pid <= 1) {
    child.on("error", () => {});
    safeKill(child, "SIGKILL");
    throw new Error(
      "Linux process containment broker did not publish a safe pid",
    );
  }
  // Before the bootstrap payload: the broker forks the command only after it
  // reads that payload, so the command and its descendants inherit the score.
  preferLaunchedProcessAsOomVictim(child.pid);
  const status = child.stdio[3];
  if (
    status === undefined ||
    status === null ||
    typeof status === "number" ||
    !("readable" in status)
  ) {
    safeKill(child, "SIGKILL");
    throw new Error(
      "Linux process containment broker status FD is unavailable",
    );
  }
  const readableStatus = status as Readable;
  const nativeKill = child.kill.bind(child);
  const bootstrap = child.stdio[4] as Writable | null;
  let handoffCommitted = false;
  let frameWithheld = false;
  const withholdFrame = (): boolean => {
    frameWithheld = true;
    bootstrap?.destroy();
    return nativeKill("SIGKILL");
  };
  const boundary: LinuxSubreaperBoundary = {
    status: readableStatus,
    nativeKill,
    processClosed: false,
    statusClosed: false,
    closed: false,
    ready: false,
    residual: false,
    verified: false,
    ...(direct?.namespaceInitArtifact === undefined ? {} : { outcomeDecoder: new ProcessBrokerV3StatusDecoder() }),
  };
  linuxSubreaperBoundaries.set(child, boundary);
  child.kill = ((signal?: NodeJS.Signals | number): boolean => {
    const translated = normalizeLinuxSubreaperControlSignal(signal);
    if (translated === 0) {
      return nativeKill(0);
    }
    if (direct !== undefined && !handoffCommitted && linuxSubreaperControlSignalPriority(translated) > 0) {
      return withholdFrame();
    }
    if (
      !boundary.ready &&
      !boundary.processClosed &&
      linuxSubreaperControlSignalPriority(translated) > 0
    ) {
      const pendingPriority =
        boundary.pendingSignal === undefined
          ? 0
          : linuxSubreaperControlSignalPriority(boundary.pendingSignal);
      if (
        boundary.pendingSignal === undefined ||
        linuxSubreaperControlSignalPriority(translated) > pendingPriority
      ) {
        boundary.pendingSignal = translated;
      }
      return true;
    }
    return nativeKill(translated);
  }) as ChildProcessWithoutNullStreams["kill"];
  readableStatus.on("data", (chunk: Buffer) => {
    consumeLinuxSubreaperStatus(boundary, chunk);
  });
  readableStatus.once("error", (error) => {
    boundary.protocolError ??= toError(error);
    consumeBufferedLinuxSubreaperStatus(boundary);
    settleLinuxSubreaperStatus(boundary);
  });
  readableStatus.once("end", () => {
    consumeBufferedLinuxSubreaperStatus(boundary);
    settleLinuxSubreaperStatus(boundary, true);
  });
  readableStatus.once("close", () => {
    consumeBufferedLinuxSubreaperStatus(boundary);
    settleLinuxSubreaperStatus(boundary);
  });
  child.once("close", () => {
    boundary.processClosed = true;
    boundary.closed = boundary.statusClosed;
  });
  if (bootstrap === null || typeof bootstrap?.end !== "function") {
    nativeKill("SIGKILL");
    throw new Error("Linux process containment broker bootstrap FD is unavailable");
  }
  bootstrap.on("error", (error) => {
    // A failed preflight can close FD 4 before the owner writes. The status
    // channel establishes whether launch and cleanup occurred; don't replace
    // its deterministic failure with a scheduling-dependent pipe error.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPIPE" || code === "ECONNRESET") return;
    boundary.protocolError ??= toError(error);
  });
  if (direct === undefined) {
    bootstrap.end(payload);
    return child;
  }
  const admission = options.directBwrap!;
  const cancel = (): void => { child.kill("SIGTERM"); };
  admission.signal.addEventListener("abort", cancel, { once: true });
  child.once("close", () => admission.signal.removeEventListener("abort", cancel));
  try {
    if (disposalError !== undefined) throw disposalError;
    admission.validateAdmission();
    admission.signal.throwIfAborted();
    if (!directArtifactMatchesBroker(direct, brokerPath, options.directBwrap?.protocol) || !direct.isCurrent() || directBrokerContext(brokerPath, options.cwd) !== direct.brokerContext) {
      throw new Error("direct sandbox identity changed before handoff");
    }
    if (frameWithheld) throw new Error("direct sandbox handoff was cancelled");
    // Publication is irreversible even if end() buffers, partially writes or
    // throws. Keep the owned child/proof listeners on every committed failure.
    handoffCommitted = true;
    bootstrap.end(payload);
  } catch (error) {
    boundary.protocolError ??= toError(error);
    if (!handoffCommitted) withholdFrame();
    else bootstrap.destroy(toError(error));
  }
  return child;
}

function consumeLinuxSubreaperStatus(
  boundary: LinuxSubreaperBoundary,
  chunk: Buffer,
): void {
  if (boundary.outcomeDecoder !== undefined) {
    if (boundary.protocolError !== undefined) return;
    try {
      if (boundary.outcomeDecoder.push(chunk)) {
        boundary.ready = true;
        const pendingSignal = boundary.pendingSignal;
        boundary.pendingSignal = undefined;
        if (pendingSignal !== undefined) boundary.nativeKill(pendingSignal);
      }
    } catch (error) { boundary.protocolError = toError(error); }
    return;
  }
  for (const byte of chunk) {
    if (byte === 0x53) {
      if (boundary.ready || boundary.residual || boundary.verified) {
        boundary.protocolError ??= new Error(
          "Linux process containment broker emitted invalid readiness status",
        );
      }
      boundary.ready = true;
      const pendingSignal = boundary.pendingSignal;
      boundary.pendingSignal = undefined;
      if (pendingSignal !== undefined) {
        boundary.nativeKill(pendingSignal);
      }
    } else if (byte === 0x52) {
      if (!boundary.ready) {
        boundary.protocolError ??= new Error(
          "Linux process containment broker emitted residual status before readiness",
        );
      }
      if (boundary.residual || boundary.verified) {
        boundary.protocolError ??= new Error(
          "Linux process containment broker emitted duplicate residual status",
        );
      }
      boundary.residual = true;
    } else if (byte === 0x43) {
      if (!boundary.ready) {
        boundary.protocolError ??= new Error(
          "Linux process containment broker emitted completion status before readiness",
        );
      }
      if (boundary.verified) {
        boundary.protocolError ??= new Error(
          "Linux process containment broker emitted duplicate completion status",
        );
      }
      boundary.verified = true;
    } else {
      boundary.protocolError ??= new Error(
        `Linux process containment broker emitted invalid status byte ${byte}`,
      );
    }
  }
}

function consumeBufferedLinuxSubreaperStatus(
  boundary: LinuxSubreaperBoundary,
): void {
  for (;;) {
    const value: unknown = boundary.status.read();
    if (value === null) return;
    consumeLinuxSubreaperStatus(
      boundary,
      Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array),
    );
  }
}

function linuxSubreaperControlSignalPriority(
  signal: LinuxSubreaperControlSignal,
): number {
  return signal === "SIGUSR2" ? 2 : 1;
}

function normalizeLinuxSubreaperControlSignal(
  signal: NodeJS.Signals | number | undefined,
): LinuxSubreaperControlSignal | 0 {
  if (signal === 0) return 0;
  if (
    signal === undefined ||
    signal === "SIGTERM" ||
    signal === "SIGINT" ||
    signal === 15 ||
    signal === 2
  ) {
    return "SIGTERM";
  }
  if (
    signal === "SIGKILL" ||
    signal === "SIGHUP" ||
    signal === "SIGUSR2" ||
    signal === 9 ||
    signal === 1 ||
    signal === 12
  ) {
    return "SIGUSR2";
  }
  throw new Error(
    "Linux contained-process handles accept only signal 0, " +
      "SIGTERM/SIGINT, or SIGKILL/SIGHUP/SIGUSR2",
  );
}

function settleLinuxSubreaperStatus(boundary: LinuxSubreaperBoundary, eof = false): void {
  if (boundary.statusClosed) return;
  boundary.statusClosed = true;
  if (boundary.outcomeDecoder !== undefined && boundary.protocolError === undefined) {
    try {
      if (!eof) throw new Error("AGB3 status closed without EOF");
      const completion = boundary.outcomeDecoder.finish();
      boundary.verified = completion.cleanupProven;
      boundary.commandOutcome = completion.outcome;
    } catch (error) { boundary.protocolError = toError(error); }
  }
  if (!boundary.ready) {
    boundary.protocolError ??= new Error(
      "Linux process containment broker exited before readiness",
    );
  }
  if (!boundary.verified) {
    boundary.protocolError ??= new Error(
      "Linux process containment broker exited without cleanup proof",
    );
  }
  boundary.closed = boundary.processClosed;
}

export function resolveLinuxSubreaperBroker(): string {
  if (compiledLinuxSubreaperBroker !== undefined) {
    return compiledLinuxSubreaperBroker;
  }
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const bundled = join(moduleDirectory, LINUX_SUBREAPER_BROKER_NAME);
  if (isTrustedLinuxSubreaperBroker(bundled)) {
    compiledLinuxSubreaperBroker = bundled;
    return bundled;
  }

  const sourceCandidates = [
    resolve(moduleDirectory, "../../native/agenc-process-broker.c"),
    resolve(moduleDirectory, "../native/agenc-process-broker.c"),
  ];
  const sourcePath = sourceCandidates.find((candidate) => {
    try {
      return lstatSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  if (sourcePath === undefined) {
    throw new Error(
      "Linux process containment requires the bundled subreaper broker",
    );
  }
  const compiler = ["/usr/bin/cc", "/bin/cc"].find((candidate) => {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (compiler === undefined) {
    throw new Error(
      "Linux process containment requires a writable cgroup-v2 leaf or " +
        "the bundled subreaper broker; no trusted development compiler was found",
    );
  }

  const buildRoot = mkdtempSync(join(tmpdir(), "agenc-process-broker-"));
  chmodSync(buildRoot, 0o700);
  const outputPath = join(buildRoot, LINUX_SUBREAPER_BROKER_NAME);
  try {
    execFileSync(
      compiler,
      [
        "-O2",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-D_FORTIFY_SOURCE=2",
        "-fstack-protector-strong",
        "-Wl,-z,relro,-z,now",
        "-o",
        outputPath,
        sourcePath,
      ],
      {
        env: {
          LANG: "C",
          LC_ALL: "C",
          PATH: "/usr/bin:/bin",
        },
        stdio: "pipe",
      },
    );
    chmodSync(outputPath, 0o700);
    if (!isTrustedLinuxSubreaperBroker(outputPath)) {
      throw new Error("compiled broker failed executable integrity checks");
    }
  } catch (error) {
    rmSync(buildRoot, { force: true, recursive: true });
    throw new Error(
      `Linux process containment broker build failed: ${toError(error).message}`,
      { cause: error },
    );
  }
  compiledLinuxSubreaperBroker = outputPath;
  compiledLinuxSubreaperBrokerRoot = buildRoot;
  process.once("exit", cleanupCompiledLinuxSubreaperBroker);
  return outputPath;
}

function isTrustedLinuxSubreaperBroker(path: string): boolean {
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) return false;
    if ((metadata.mode & 0o022) !== 0) return false;
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (metadata.uid !== uid && metadata.uid !== 0) return false;
    }
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function cleanupCompiledLinuxSubreaperBroker(): void {
  if (compiledLinuxSubreaperBrokerRoot === undefined) return;
  rmSync(compiledLinuxSubreaperBrokerRoot, {
    force: true,
    recursive: true,
  });
  compiledLinuxSubreaperBroker = undefined;
  compiledLinuxSubreaperBrokerRoot = undefined;
}

function launchPosixOwnerWatchdog(
  child: ChildProcessWithoutNullStreams,
  gate: Writable,
  gatePayload: string,
  cgroupPath: string | null,
): void {
  if (cgroupPath !== null && process.platform === "linux") {
    launchLinuxCgroupOwnerWatchdog(child, gate, gatePayload, cgroupPath);
    return;
  }
  const rootPid = child.pid;
  if (rootPid === undefined || rootPid <= 1) {
    throw new Error("contained process watchdog requires a root pid");
  }
  const config = Buffer.from(
    JSON.stringify({
      ownerPid: process.pid,
      rootPid,
      ...(cgroupPath === null ? {} : { cgroupPath }),
    }),
    "utf8",
  ).toString("base64");
  const watchdog = spawn(
    process.execPath,
    ["-e", POSIX_OWNER_WATCHDOG_SCRIPT],
    {
      // The watchdog uses only absolute paths. Starting it in the command's
      // directory let a directory removed after the gate spawn fail it, and
      // fail() then reported the never-run command as SIGKILLed.
      cwd: "/",
      env: trustedPosixBootstrapEnvironment({
        ...bundledNodeLibraries(),
        AGENC_PROCESS_WATCHDOG_CONFIG: config,
      }),
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      detached: true,
      windowsHide: true,
    },
  );
  // A failed spawn reports on the next tick; EMFILE and ENFILE also leave
  // stdio undefined. Listen before touching it. fail() below acts on errors
  // once the readiness pipe is wired.
  watchdog.on("error", () => {});
  posixOwnerWatchdogs.set(child, watchdog);
  const readiness = watchdog.stdio?.[3];
  if (
    readiness === undefined ||
    readiness === null ||
    typeof readiness === "number" ||
    !("once" in readiness)
  ) {
    safeKill(watchdog, "SIGKILL");
    throw new Error("contained process watchdog readiness FD is unavailable");
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearTimeout(startupTimer);
    readiness.removeAllListeners();
    watchdog.unref();
    gate.end(gatePayload);
  };
  const fail = (why: string): void => {
    if (released) return;
    released = true;
    clearTimeout(startupTimer);
    readiness.removeAllListeners();
    containedLaunchFailures.set(
      child,
      new Error(`the command did not start: its process watchdog ${why}`),
    );
    safeKill(child, "SIGKILL");
    gate.destroy();
  };
  const startupTimer = armReadinessDeadline(() =>
    fail(`was not ready within ${containedWatchdogReadyTimeoutMs} ms`),
  );
  readiness.once("data", release);
  readiness.once("error", () => fail("readiness pipe failed"));
  watchdog.once("error", () => fail("could not be started"));
  watchdog.once("exit", () => {
    if (!released) fail("exited before it was ready");
  });
}

/**
 * How long a prepared launch waits for its command before it is dropped. An
 * agent's next command usually follows within one model turn; until then
 * the launch holds two idle Node processes.
 */
const PREPARED_LAUNCH_IDLE_MS = 60_000;
let preparedLaunchIdleMs = PREPARED_LAUNCH_IDLE_MS;

type PreparedPosixLaunch = {
  readonly child: ChildProcessWithoutNullStreams;
  readonly gate: Writable;
  readonly watchdog: ChildProcess;
  readonly channel: Duplex;
  readonly cwd: string;
  readonly directory: string;
  ready: boolean;
  state: "idle" | "claimed" | "dropped";
  idleTimer?: ReturnType<typeof setTimeout>;
  onReady?: () => void;
};

let preparedPosixLaunch: PreparedPosixLaunch | undefined;

function directoryIdentity(path: string): string {
  const stats = statSync(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error(`not a directory: ${path}`);
  return `${stats.dev}:${stats.ino}`;
}

/**
 * Prepare the next contained launch in `cwd` (darwin).
 *
 * Every darwin command starts behind a fresh Node gate and waits until a
 * fresh Node owner watchdog has recorded the gate's identity: two Node
 * startups and a `ps` on the path of every command. A prepared launch does
 * that work while nothing waits on it. Its gate is spawned in `cwd` and
 * blocks on its handoff like any gate. Its watchdog records the gate's
 * identity, reports ready, and then waits without polling, because a gate
 * that holds no command can start nothing. A launch that opts in with
 * `usePreparedLaunch` claims it: the watchdog is told to start watching,
 * then the gate receives the command's payload, so the command starts behind
 * the same boundary and after the same readiness as an unprepared launch.
 *
 * If this process exits, both prepared processes see their channels end and
 * stop. An unclaimed launch is dropped after an idle period and keeps
 * nothing in this process alive.
 */
export function prepareContainedProcessLaunch(cwd: string): void {
  if (process.platform !== "darwin") return;
  const current = preparedPosixLaunch;
  if (current !== undefined) {
    if (current.cwd === cwd) {
      armPreparedLaunchIdleTimer(current);
      return;
    }
    dropPreparedPosixLaunch(current);
  }
  let directory: string;
  try {
    directory = directoryIdentity(cwd);
  } catch {
    return;
  }
  let child: ChildProcessWithoutNullStreams | undefined;
  let watchdog: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ["-e", POSIX_PROCESS_GATE_SCRIPT], {
      cwd,
      env: trustedPosixBootstrapEnvironment(bundledNodeLibraries()),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    // A failed spawn reports on the next tick; with no listener that is an
    // uncaught exception in the daemon.
    child.on("error", () => {});
    const rootPid = child.pid;
    // The prepared gate waits for its command; that command inherits the score.
    preferLaunchedProcessAsOomVictim(rootPid);
    const gate = child.stdio[3];
    if (
      rootPid === undefined ||
      !isSignalablePid(rootPid) ||
      gate === undefined ||
      gate === null ||
      typeof gate === "number" ||
      !("end" in gate)
    ) {
      throw new Error("prepared process gate did not start");
    }
    gate.on("error", () => {});
    watchdog = spawn(process.execPath, ["-e", POSIX_OWNER_WATCHDOG_SCRIPT], {
      cwd: "/",
      env: trustedPosixBootstrapEnvironment({
        ...bundledNodeLibraries(),
        AGENC_PROCESS_WATCHDOG_CONFIG: Buffer.from(
          JSON.stringify({ ownerPid: process.pid, rootPid, awaitRelease: true }),
          "utf8",
        ).toString("base64"),
      }),
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      detached: true,
      windowsHide: true,
    });
    watchdog.on("error", () => {});
    const channel = watchdog.stdio?.[3];
    if (
      channel === undefined ||
      channel === null ||
      typeof channel === "number" ||
      !("write" in channel) ||
      !("once" in channel)
    ) {
      throw new Error("prepared process watchdog channel is unavailable");
    }
    channel.on("error", () => {});
    const launch: PreparedPosixLaunch = {
      child,
      gate,
      watchdog,
      channel: channel as unknown as Duplex,
      cwd,
      directory,
      ready: false,
      state: "idle",
    };
    channel.once("data", () => {
      launch.ready = true;
      launch.onReady?.();
    });
    child.once("exit", () => dropPreparedPosixLaunch(launch));
    watchdog.once("exit", () => dropPreparedPosixLaunch(launch));
    setPreparedLaunchRef(launch, false);
    armPreparedLaunchIdleTimer(launch);
    preparedPosixLaunch = launch;
  } catch {
    if (child !== undefined) safeKill(child, "SIGKILL");
    if (watchdog !== undefined) safeKill(watchdog, "SIGKILL");
  }
}

/** Drop the prepared launch, if any. Its gate holds no command. */
export function discardPreparedContainedProcessLaunch(): void {
  if (preparedPosixLaunch !== undefined) dropPreparedPosixLaunch(preparedPosixLaunch);
}

/** @internal Test seam: the prepared launch's processes, if one is waiting. */
export function preparedContainedProcessLaunchForTesting():
  | { readonly gatePid: number; readonly watchdogPid: number; readonly cwd: string; readonly ready: boolean }
  | undefined {
  const launch = preparedPosixLaunch;
  if (launch === undefined || launch.child.pid === undefined || launch.watchdog.pid === undefined) {
    return undefined;
  }
  return {
    gatePid: launch.child.pid,
    watchdogPid: launch.watchdog.pid,
    cwd: launch.cwd,
    ready: launch.ready,
  };
}

/** Tests only: shorten the idle period. Returns a restore function. */
export function setPreparedLaunchIdleTimeoutForTesting(ms: number): () => void {
  const previous = preparedLaunchIdleMs;
  preparedLaunchIdleMs = ms;
  return () => {
    preparedLaunchIdleMs = previous;
  };
}

function armPreparedLaunchIdleTimer(launch: PreparedPosixLaunch): void {
  if (launch.idleTimer !== undefined) clearTimeout(launch.idleTimer);
  launch.idleTimer = setTimeout(() => dropPreparedPosixLaunch(launch), preparedLaunchIdleMs);
  launch.idleTimer.unref?.();
}

/** An idle launch must not keep this process alive; a claimed one must. */
function setPreparedLaunchRef(launch: PreparedPosixLaunch, ref: boolean): void {
  const handles: unknown[] = [launch.child, launch.channel, ...launch.child.stdio];
  if (!ref) handles.push(launch.watchdog);
  for (const handle of handles) {
    const target = handle as { ref?: () => void; unref?: () => void } | null | undefined;
    if (ref) target?.ref?.();
    else target?.unref?.();
  }
}

function dropPreparedPosixLaunch(launch: PreparedPosixLaunch): void {
  if (launch.state !== "idle") return;
  launch.state = "dropped";
  if (preparedPosixLaunch === launch) preparedPosixLaunch = undefined;
  if (launch.idleTimer !== undefined) clearTimeout(launch.idleTimer);
  // The gate is blocked on its handoff: nothing else runs in its group.
  safeKill(launch.child, "SIGKILL");
  for (const stream of launch.child.stdio) {
    (stream as { destroy?: () => void } | null | undefined)?.destroy?.();
  }
  // Ending the lease stops the watchdog, which finds its root gone and exits.
  launch.channel.destroy();
}

/**
 * Hand a prepared launch the command, when it was prepared in `cwd` and is
 * still intact. The command starts only after the watchdog has reported
 * ready, as in an unprepared launch.
 */
function claimPreparedPosixLaunch(
  cwd: string,
  gatePayload: string,
): ChildProcessWithoutNullStreams | undefined {
  const launch = preparedPosixLaunch;
  if (launch === undefined || launch.state !== "idle" || launch.cwd !== cwd) {
    return undefined;
  }
  const { child, watchdog } = launch;
  let directory: string | undefined;
  try {
    directory = directoryIdentity(cwd);
  } catch {
    directory = undefined;
  }
  if (
    directory !== launch.directory ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    watchdog.exitCode !== null ||
    watchdog.signalCode !== null
  ) {
    // The directory was replaced since the gate started in it, or a process
    // of the launch is gone: launch fresh in the current directory instead.
    dropPreparedPosixLaunch(launch);
    return undefined;
  }
  launch.state = "claimed";
  preparedPosixLaunch = undefined;
  if (launch.idleTimer !== undefined) clearTimeout(launch.idleTimer);
  setPreparedLaunchRef(launch, true);
  posixOwnerWatchdogs.set(child, watchdog);
  let released = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const release = (): void => {
    if (released) return;
    released = true;
    if (deadline !== undefined) clearTimeout(deadline);
    launch.onReady = undefined;
    // Start the watchdog's observation, then hand over the command.
    launch.channel.end("go\n");
    watchdog.unref();
    launch.gate.end(gatePayload);
  };
  const fail = (why: string): void => {
    if (released) return;
    released = true;
    if (deadline !== undefined) clearTimeout(deadline);
    launch.onReady = undefined;
    containedLaunchFailures.set(
      child,
      new Error(`the command did not start: its process watchdog ${why}`),
    );
    safeKill(child, "SIGKILL");
    launch.gate.destroy();
    launch.channel.destroy();
  };
  watchdog.once("exit", () => {
    if (!released) fail("exited before it was ready");
  });
  if (launch.ready) {
    release();
  } else {
    launch.onReady = release;
    deadline = armReadinessDeadline(() =>
      fail(`was not ready within ${containedWatchdogReadyTimeoutMs} ms`),
    );
  }
  return child;
}

/**
 * Register a Linux cgroup with one lightweight watchdog per owner process.
 *
 * The registration pipe is both the command channel and the ownership lease:
 * an owner crash closes it in the kernel, at which point the detached Bash
 * process kills every still-registered cgroup. Unlike the fallback POSIX
 * watchdog, it does not need a Node runtime or a continuously spawned `ps`
 * poller for each supervised command.
 */
function launchLinuxCgroupOwnerWatchdog(
  child: ChildProcessWithoutNullStreams,
  gate: Writable,
  gatePayload: string,
  cgroupPath: string,
): void {
  const state = getLinuxCgroupOwnerWatchdog();
  const id = `${process.pid}-${++linuxCgroupWatchdogRegistrationSequence}`;
  const timer = armReadinessDeadline(() => {
    failLinuxCgroupWatchdogRegistration(
      state,
      id,
      new Error(
        `contained process watchdog registration timed out after ${containedWatchdogReadyTimeoutMs} ms for ${cgroupPath}`,
      ),
    );
  });
  state.pending.set(id, { child, gate, gatePayload, timer });
  linuxCgroupWatchdogRegistrations.set(child, { state, id });

  state.child.stdin.write(`ADD ${id} ${cgroupPath}\n`, (error) => {
    if (error) failLinuxCgroupWatchdogRegistration(state, id, error);
  });
}

function getLinuxCgroupOwnerWatchdog(): LinuxCgroupWatchdogState {
  if (
    linuxCgroupOwnerWatchdog !== null &&
    !linuxCgroupOwnerWatchdog.failed &&
    linuxCgroupOwnerWatchdog.child.exitCode === null &&
    linuxCgroupOwnerWatchdog.child.signalCode === null
  ) {
    return linuxCgroupOwnerWatchdog;
  }

  const child = spawn(
    "/bin/bash",
    ["-c", LINUX_CGROUP_OWNER_WATCHDOG_SCRIPT, "agenc-cgroup-owner-watchdog"],
    {
      cwd: "/",
      // This is a trusted ownership boundary, not part of the supervised
      // command. Do not let command-provided BASH_ENV/SHELLOPTS hooks alter it.
      env: {
        LANG: "C",
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    },
  );
  const state: LinuxCgroupWatchdogState = {
    child,
    pending: new Map(),
    active: new Map(),
    stdoutBuffer: "",
    failed: false,
  };
  // A failed spawn reports on the next tick; EMFILE and ENFILE also leave
  // stdio undefined. Listen first, and publish the singleton only once it is
  // set up: a published broken watchdog would be reused by every contained
  // command started in the meantime.
  child.once("error", (error) => {
    failLinuxCgroupOwnerWatchdog(state, error);
  });
  if (
    child.pid === undefined ||
    child.stdin === null ||
    child.stdin === undefined ||
    child.stdout === null ||
    child.stdout === undefined ||
    child.stderr === null ||
    child.stderr === undefined
  ) {
    state.failed = true;
    throw new Error("contained process watchdog could not be started");
  }
  child.unref();
  unrefProcessPipe(child.stdin);
  unrefProcessPipe(child.stdout);
  unrefProcessPipe(child.stderr);
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    handleLinuxCgroupWatchdogOutput(state, chunk);
  });
  child.stdin.on("error", (error) => {
    failLinuxCgroupOwnerWatchdog(state, error);
  });
  child.once("exit", (code, signal) => {
    failLinuxCgroupOwnerWatchdog(
      state,
      new Error(
        "contained process watchdog exited unexpectedly" +
          (code === null
            ? ` (signal ${signal ?? "unknown"})`
            : ` (exit ${code})`),
      ),
    );
  });
  linuxCgroupOwnerWatchdog = state;
  return state;
}

function handleLinuxCgroupWatchdogOutput(
  state: LinuxCgroupWatchdogState,
  chunk: string,
): void {
  if (state.failed) return;
  state.stdoutBuffer += chunk;
  while (true) {
    const newline = state.stdoutBuffer.indexOf("\n");
    if (newline < 0) return;
    const line = state.stdoutBuffer.slice(0, newline).trim();
    state.stdoutBuffer = state.stdoutBuffer.slice(newline + 1);
    const match = /^READY ([1-9]\d*-[1-9]\d*)$/u.exec(line);
    if (match === null) {
      failLinuxCgroupOwnerWatchdog(
        state,
        new Error(
          `contained process watchdog emitted invalid response: ${line}`,
        ),
      );
      return;
    }
    const id = match[1]!;
    const pending = state.pending.get(id);
    if (pending === undefined) continue;
    state.pending.delete(id);
    clearTimeout(pending.timer);
    state.active.set(id, pending.child);
    pending.gate.end(pending.gatePayload);
  }
}

function failLinuxCgroupWatchdogRegistration(
  state: LinuxCgroupWatchdogState,
  id: string,
  error: unknown,
): void {
  const pending = state.pending.get(id);
  if (pending === undefined) return;
  state.pending.delete(id);
  clearTimeout(pending.timer);
  containedLaunchFailures.set(
    pending.child,
    new Error(`the command did not start: ${toError(error).message}`),
  );
  linuxCgroupWatchdogRegistrations.delete(pending.child);
  const boundary = linuxCgroupBoundaries.get(pending.child);
  if (boundary !== undefined) signalLinuxCgroup(boundary, "SIGKILL");
  safeKill(pending.child, "SIGKILL");
  pending.gate.destroy();
  if (!state.failed) {
    state.child.stdin.write(`REMOVE ${id}\n`, () => {});
  }
}

function failLinuxCgroupOwnerWatchdog(
  state: LinuxCgroupWatchdogState,
  _error: unknown,
): void {
  if (state.failed) return;
  state.failed = true;
  if (linuxCgroupOwnerWatchdog === state) {
    linuxCgroupOwnerWatchdog = null;
  }
  for (const id of [...state.pending.keys()]) {
    failLinuxCgroupWatchdogRegistration(state, id, _error);
  }
  for (const [id, child] of state.active) {
    linuxCgroupWatchdogRegistrations.delete(child);
    const boundary = linuxCgroupBoundaries.get(child);
    if (boundary !== undefined) signalLinuxCgroup(boundary, "SIGKILL");
    safeKill(child, "SIGKILL");
    state.active.delete(id);
  }
}

function unregisterLinuxCgroupOwnerWatchdog(child: object): void {
  const registration = linuxCgroupWatchdogRegistrations.get(child);
  if (registration === undefined) return;
  linuxCgroupWatchdogRegistrations.delete(child);
  const { state, id } = registration;
  const pending = state.pending.get(id);
  if (pending !== undefined) {
    state.pending.delete(id);
    clearTimeout(pending.timer);
    pending.gate.destroy();
  }
  state.active.delete(id);
  if (!state.failed) {
    state.child.stdin.write(`REMOVE ${id}\n`, () => {});
  }
}

function unrefProcessPipe(pipe: object): void {
  const candidate = pipe as { readonly unref?: () => void };
  candidate.unref?.();
}

function resolveWindowsJobBroker(): string {
  if (compiledWindowsJobBroker !== undefined) {
    if (isTrustedWindowsJobBroker(compiledWindowsJobBroker)) {
      return compiledWindowsJobBroker;
    }
    cleanupCompiledWindowsJobBroker();
  }

  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const bundledCandidates = [
    join(moduleDirectory, WINDOWS_JOB_BROKER_NAME),
    resolve(moduleDirectory, "..", WINDOWS_JOB_BROKER_NAME),
    // Vitest imports this source module directly after the hosted lane builds
    // production dist. Exercise that exact precompiled helper instead of the
    // source-only compiler fallback.
    resolve(moduleDirectory, "../../dist", WINDOWS_JOB_BROKER_NAME),
  ];
  const bundled = bundledCandidates.find(isTrustedWindowsJobBroker);
  if (bundled !== undefined) {
    compiledWindowsJobBroker = bundled;
    return bundled;
  }

  const sourceCandidates = [
    resolve(moduleDirectory, "../../native/agenc-process-job-broker.cs"),
    resolve(moduleDirectory, "../native/agenc-process-job-broker.cs"),
  ];
  const sourcePath = sourceCandidates.find(isTrustedRegularFile);
  if (sourcePath === undefined) {
    throw new Error(
      "Windows process containment requires the bundled Job Object broker",
    );
  }
  const compilers = trustedWindowsCSharpCompilerCandidates();
  if (compilers.length === 0) {
    throw new Error(
      "Windows process containment requires the bundled Job Object broker; " +
        "no trusted development C# compiler was found",
    );
  }

  const buildRoot = mkdtempSync(join(tmpdir(), "agenc-process-job-broker-"));
  chmodSync(buildRoot, 0o700);
  const outputPath = join(buildRoot, WINDOWS_JOB_BROKER_NAME);
  const sourceRoot = resolve(dirname(sourcePath), "..");
  const errors: string[] = [];
  try {
    for (const compiler of compilers) {
      const compilerProfiles = [
        ["/deterministic+", `/pathmap:${sourceRoot}=.`],
        [],
      ] as const;
      for (const profile of compilerProfiles) {
        try {
          execFileSync(
            compiler.executable,
            [
              "/nologo",
              "/target:exe",
              "/optimize+",
              "/checked+",
              ...profile,
              `/out:${outputPath}`,
              sourcePath,
            ],
            {
              cwd: sourceRoot,
              env: {
                ...trustedWindowsToolEnvironment(
                  compiler.systemPaths,
                  `${dirname(compiler.executable)};${compiler.systemPaths.system32}`,
                  buildRoot,
                ),
                DOTNET_CLI_TELEMETRY_OPTOUT: "1",
                DOTNET_NOLOGO: "1",
              },
              stdio: "pipe",
              windowsHide: true,
            },
          );
          chmodSync(outputPath, 0o500);
          if (!isTrustedWindowsJobBroker(outputPath)) {
            throw new Error(
              "compiled broker failed executable integrity checks",
            );
          }
          compiledWindowsJobBroker = outputPath;
          compiledWindowsJobBrokerRoot = buildRoot;
          process.once("exit", cleanupCompiledWindowsJobBroker);
          return outputPath;
        } catch (error) {
          rmSync(outputPath, { force: true });
          errors.push(`${compiler.executable}: ${toError(error).message}`);
        }
      }
    }
  } catch (error) {
    rmSync(buildRoot, { force: true, recursive: true });
    throw error;
  }
  rmSync(buildRoot, { force: true, recursive: true });
  throw new Error(
    `Windows process containment broker build failed:\n${errors.join("\n")}`,
  );
}

interface TrustedWindowsCompiler {
  readonly executable: string;
  readonly systemPaths: TrustedWindowsSystemPaths;
}

interface TrustedWindowsTaskkill {
  readonly executable: string;
  readonly workingDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
}

function trustedWindowsToolEnvironment(
  paths: TrustedWindowsSystemPaths,
  searchPath: string,
  privateDirectory: string,
): NodeJS.ProcessEnv {
  return {
    APPDATA: privateDirectory,
    COMSPEC: win32.join(paths.system32, "cmd.exe"),
    HOME: "",
    HOMEDRIVE: "",
    HOMEPATH: "",
    LOCALAPPDATA: privateDirectory,
    LOGONSERVER: "",
    PATH: searchPath,
    PATHEXT: ".COM;.EXE",
    PSMODULEPATH: "",
    SYSTEMDRIVE: "",
    SystemRoot: paths.systemRoot,
    TEMP: privateDirectory,
    TMP: privateDirectory,
    USERDOMAIN: "",
    USERNAME: "",
    USERPROFILE: privateDirectory,
    WINDIR: paths.systemRoot,
  };
}

function trustedWindowsCSharpCompilerCandidates(): TrustedWindowsCompiler[] {
  let systemPaths: TrustedWindowsSystemPaths;
  try {
    systemPaths = resolveTrustedWindowsSystemPaths();
  } catch {
    return [];
  }

  const candidates: TrustedWindowsCompiler[] = [];
  for (const segments of [
    ["Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"],
    ["Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"],
  ] as const) {
    try {
      candidates.push({
        executable: resolveTrustedWindowsSystemExecutable(
          systemPaths,
          segments,
        ),
        systemPaths,
      });
    } catch {
      // A missing or identity-ambiguous compiler is not a trusted candidate.
    }
  }
  return candidates;
}

function isRegularNonSymlinkFile(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const metadata = lstatSync(path);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
}

function isTrustedRegularFile(path: string): boolean {
  if (!isRegularNonSymlinkFile(path)) return false;
  try {
    const metadata = lstatSync(path);
    return process.platform === "win32" || (metadata.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function isTrustedWindowsJobBroker(path: string): boolean {
  if (!isTrustedRegularFile(path)) return false;
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function cleanupCompiledWindowsJobBroker(): void {
  const buildRoot = compiledWindowsJobBrokerRoot;
  compiledWindowsJobBroker = undefined;
  compiledWindowsJobBrokerRoot = undefined;
  if (buildRoot === undefined) return;
  rmSync(buildRoot, {
    force: true,
    recursive: true,
  });
}

function spawnWindowsJobContainedProcess(
  program: string,
  args: readonly string[],
  options: ContainedProcessSpawnOptions,
): ChildProcessWithoutNullStreams {
  const broker = resolveWindowsJobBroker();
  const commandLine = [options.argv0 ?? program, ...args]
    .map(quoteWindowsCommandLineArgument)
    .join(" ");
  const env = {
    ...options.env,
    AGENC_PROCESS_JOB_PROGRAM: Buffer.from(program, "utf8").toString("base64"),
    AGENC_PROCESS_JOB_COMMAND_LINE: Buffer.from(commandLine, "utf8").toString(
      "base64",
    ),
    AGENC_PROCESS_JOB_OWNER_PID: String(process.pid),
  };
  const child = spawn(broker, [], {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  windowsJobBoundaries.add(child);
  return child;
}

/** Quote one argument exactly as libuv does before `CreateProcessW`. */
export function quoteWindowsCommandLineArgument(value: string): string {
  let needsQuotes = value.length === 0;
  for (let index = 0; index < value.length && !needsQuotes; index += 1) {
    const codeUnit = value.charCodeAt(index);
    needsQuotes =
      codeUnit === WINDOWS_COMMAND_LINE_SPACE_CODE_UNIT ||
      codeUnit === WINDOWS_COMMAND_LINE_TAB_CODE_UNIT ||
      codeUnit === WINDOWS_COMMAND_LINE_QUOTE_CODE_UNIT;
  }
  if (!needsQuotes) return value;

  let quoted = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character.charCodeAt(0) === WINDOWS_COMMAND_LINE_BACKSLASH_CODE_UNIT) {
      backslashes += 1;
      continue;
    }
    if (character.charCodeAt(0) === WINDOWS_COMMAND_LINE_QUOTE_CODE_UNIT) {
      quoted += "\\".repeat(backslashes * 2 + 1);
      quoted += '"';
      backslashes = 0;
      continue;
    }
    quoted += "\\".repeat(backslashes);
    backslashes = 0;
    quoted += character;
  }
  quoted += "\\".repeat(backslashes * 2);
  return `${quoted}"`;
}

/** Count the exact UTF-16 command line, including separators and final NUL. */
export function windowsCommandLineUtf16CodeUnits(
  executable: string,
  args: readonly string[],
): number {
  return (
    [executable, ...args].map(quoteWindowsCommandLineArgument).join(" ")
      .length + 1
  );
}

/**
 * True when prepared-spawn cleanup authority failed and the broker must close.
 * Kept dependency-light so authority tests can fabricate the same verdict the
 * supervisor produces after a real backstop or boundary protocol failure.
 */
export function isPreparedSpawnCleanupUnproven(
  result: Pick<
    SupervisedProcessResult,
    "backstopExpired" | "processTreeCleanupProven"
  >,
): boolean {
  return (
    result.backstopExpired === true ||
    result.processTreeCleanupProven === false
  );
}

/** Throw when prepared-spawn cleanup could not be proven under the broker lease. */
export function throwIfPreparedSpawnCleanupUnproven(
  result: SupervisedProcessResult,
): void {
  if (!isPreparedSpawnCleanupUnproven(result)) {
    return;
  }
  const terminal =
    result.backstopExpired === true
      ? "backstop"
      : "unproven_tree";
  throw new SandboxExecutionLeaseCleanupError(
    `sandbox lifecycle could not prove supervised process-tree cleanup (${terminal})`,
    result.error === undefined ? undefined : { cause: result.error },
  );
}

function resolveDeterministicSettlement(
  settlement: SupervisedProcessDeterministicSettlement,
): SupervisedProcessResult {
  return {
    exitCode: null,
    signal: null,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    ...(settlement.stopReason !== undefined
      ? { stopReason: settlement.stopReason }
      : {}),
    forced: settlement.forced === true,
    backstopExpired: settlement.backstopExpired,
    processTreeCleanupProven: settlement.processTreeCleanupProven,
    ...(settlement.error !== undefined ? { error: settlement.error } : {}),
    processStarted: true,
  };
}

/** Run a native helper with bounded output and process-tree cleanup. */
export function runSupervisedProcess(
  command: SupervisedProcessCommand | SandboxPreparedSpawn,
  options: SupervisedProcessOptions,
): Promise<SupervisedProcessResult> {
  if (isSandboxPreparedSpawn(command)) {
    return command.run(async (preparedCommand, lifecycleSignal) => {
      const signal =
        options.signal === undefined
          ? lifecycleSignal
          : AbortSignal.any([options.signal, lifecycleSignal]);
      const result =
        options.deterministicSettlement !== undefined
          ? resolveDeterministicSettlement(options.deterministicSettlement)
          : await runSupervisedProcessCommand(preparedCommand, {
              ...options,
              signal,
            });
      throwIfPreparedSpawnCleanupUnproven(result);
      return result;
    });
  }
  return runSupervisedProcessCommand(command, options);
}

function runSupervisedProcessCommand(
  command: SupervisedProcessCommand,
  options: SupervisedProcessOptions,
): Promise<SupervisedProcessResult> {
  validateLimits(options);
  if (options.signal?.aborted === true) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stopReason: "aborted",
      forced: false,
      backstopExpired: false,
      processTreeCleanupProven: true,
      processStarted: false,
    });
  }

  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnContainedProcess(command.program, command.args, {
        cwd: command.cwd,
        env: command.env,
        ...(command.argv0 !== undefined ? { argv0: command.argv0 } : {}),
        ...(options.directBwrap === undefined ? {} : { directBwrap: options.directBwrap }),
        ...(options.linuxContainment !== undefined
          ? { linuxContainment: options.linuxContainment }
          : {}),
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        stopReason: "spawn_error",
        forced: false,
        backstopExpired: false,
        error: toError(error),
        processTreeCleanupProven: true,
        processStarted: false,
      });
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let stopReason: SupervisedProcessStopReason | undefined;
    let forced = false;
    let settled = false;
    let closed = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let processError: Error | undefined;
    let processStarted: boolean | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let backstopTimer: ReturnType<typeof setTimeout> | undefined;
    let treeExitTimer: ReturnType<typeof setInterval> | undefined;

    const control: SupervisedProcessControl = {
      ...(child.pid !== undefined ? { processId: child.pid } : {}),
      stop: () => requestStop("consumer_limit"),
    };

    const append = (
      target: Buffer[],
      chunk: Buffer,
      callback: SupervisedProcessOptions["onStdout"],
      capture: boolean,
    ): void => {
      if (settled || processError !== undefined) {
        return;
      }
      if (!capture) {
        if (stopReason !== undefined) return;
        try {
          callback?.(chunk, control);
        } catch (error) {
          processError ??= toError(error);
          requestStop("consumer_limit");
        }
        return;
      }
      const remaining = options.maxOutputBytes - outputBytes;
      const accepted =
        remaining > 0
          ? chunk.subarray(0, Math.min(chunk.byteLength, remaining))
          : Buffer.alloc(0);
      if (accepted.byteLength > 0) {
        target.push(accepted);
        outputBytes += accepted.byteLength;
        if (stopReason === undefined) {
          try {
            callback?.(accepted, control);
          } catch (error) {
            processError ??= toError(error);
            requestStop("consumer_limit");
          }
        }
      }
      if (accepted.byteLength < chunk.byteLength) requestStop("output_limit");
    };

    const finish = (backstopExpired: boolean): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      if (backstopTimer !== undefined) clearTimeout(backstopTimer);
      if (treeExitTimer !== undefined) clearInterval(treeExitTimer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      const brokerBoundary = linuxSubreaperBoundaries.get(child);
      let processTreeCleanupProven = !backstopExpired;
      if (brokerBoundary?.protocolError !== undefined) {
        processError ??= brokerBoundary.protocolError;
        processTreeCleanupProven = false;
      }
      const commandOutcome = containedProcessCommandOutcome(child);
      if (commandOutcome?.kind === "reported") {
        exitCode = commandOutcome.result.kind === "exit" ? commandOutcome.result.code : 128 + commandOutcome.result.signal;
        exitSignal = null;
      } else if (commandOutcome !== undefined) {
        exitCode = null;
        exitSignal = null;
        if (commandOutcome.kind === "aborted") stopReason ??= "aborted";
        else processError ??= new Error("Command outcome unavailable after dispatch; cleanup is complete. Do not replay automatically.");
      }
      const resolveResult = (): void => {
        resolve({
          exitCode,
          signal: exitSignal,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          ...(stopReason !== undefined ? { stopReason } : {}),
          forced,
          backstopExpired,
          processTreeCleanupProven,
          ...(commandOutcome === undefined ? {} : { commandOutcome }),
          ...(processError !== undefined ? { error: processError } : {}),
          ...(processStarted !== undefined ? { processStarted } : {}),
        });
      };
      void releaseLinuxCgroupBoundary(child).then(
        resolveResult,
        (error) => {
          processError ??= toError(error);
          processTreeCleanupProven = false;
          resolveResult();
        },
      );
    };

    const maybeFinish = (): void => {
      if (!closed) return;
      if (stopReason !== undefined && isProcessTreeAlive(child)) return;
      finish(false);
    };

    function requestStop(reason: SupervisedProcessStopReason): void {
      // A consumer can stop on the accepted prefix of a chunk whose suffix
      // exceeds the output ceiling. The hard byte bound must win that race.
      if (reason === "output_limit" && stopReason === "consumer_limit") {
        stopReason = reason;
      } else {
        stopReason ??= reason;
      }
      // Stop-reason precedence may still change while shutdown is in flight,
      // but the process tree must receive only one graceful-termination signal.
      if (forceTimer !== undefined) return;
      // Unblock a pending stdin write before waiting on process-tree cleanup.
      // This is idempotent for the common no-input path, whose stdin was
      // already ended immediately after spawn.
      child.stdin.destroy();
      signalProcessTree(child, "SIGTERM");
      treeExitTimer ??= setInterval(
        () => maybeFinish(),
        PROCESS_TREE_POLL_INTERVAL_MS,
      );
      treeExitTimer.unref?.();
      forceTimer = setTimeout(() => {
        if (!isProcessTreeAlive(child)) {
          maybeFinish();
          return;
        }
        forced = true;
        signalProcessTree(child, "SIGKILL");
        maybeFinish();
        backstopTimer = setTimeout(() => {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          finish(true);
        }, options.settleBackstopMs ?? DEFAULT_SETTLE_BACKSTOP_MS);
        backstopTimer.unref?.();
      }, options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS);
      forceTimer.unref?.();
    }

    const onAbort = (): void => requestStop("aborted");
    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(
        () => requestStop("timeout"),
        options.timeoutMs,
      );
      timeoutTimer.unref?.();
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // Abort may race the pre-spawn check and listener installation.
    if (options.signal?.aborted === true) onAbort();

    child.once("spawn", () => {
      processStarted = true;
    });

    child.stdout.on("data", (chunk: Buffer) =>
      append(stdout, chunk, options.onStdout, options.captureStdout !== false),
    );
    child.stderr.on("data", (chunk: Buffer) =>
      append(stderr, chunk, options.onStderr, true),
    );
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // Search helpers such as `rg -l -` may deliberately stop reading once
      // they have a conclusive answer. Their early close can race a final
      // stdin write and surface EPIPE even though the process result is valid.
      if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      processError ??= error;
      requestStop("spawn_error");
    });
    child.stdin.end(options.stdin);
    child.once("error", (error) => {
      processError ??= error;
      requestStop("spawn_error");
      closed = true;
      maybeFinish();
    });
    child.once("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      closed = true;
      // The launch was abandoned before the command started: say so, instead
      // of reporting a command that ran and was killed with no output.
      const launchFailure = containedLaunchFailures.get(child);
      if (launchFailure !== undefined && stopReason === undefined) {
        processError ??= launchFailure;
        requestStop("spawn_error");
      }
      if (stopReason !== undefined) {
        maybeFinish();
        return;
      }
      // An authoritative boundary already decided; no need to observe again.
      if (linuxSubreaperBoundaries.get(child)?.residual === true ||
          containedProcessCommandOutcome(child)?.residual === "observed") {
        stopReason = "residual_process";
        maybeFinish();
        return;
      }
      // The settle window below is safe only where liveness at close and
      // liveness moments later answer the same question. That holds for the
      // Linux cgroup boundary alone: it is authoritative containment, so a
      // member seen at close that is gone shortly after really did finish
      // exiting on its own. Every other path must classify in the instant of
      // close. The darwin POSIX gate settles its own process group as it
      // tears down, so there the residue is visible ONLY at that instant --
      // waiting out the gate's cleanup reads a genuine leak as a clean tree
      // (observed: the red-probe audit exiting 0 over a lingering
      // descendant). Windows job objects likewise decide synchronously.
      if (!linuxCgroupBoundaries.has(child)) {
        if (isProcessTreeAlive(child)) {
          requestStop("residual_process");
        }
        maybeFinish();
        return;
      }
      if (!isProcessTreeAlive(child)) {
        maybeFinish();
        return;
      }
      // A cgroup member is alive right now. Let it settle before calling it
      // residue: git and similar leaders routinely outlive a helper by a few
      // scheduler quanta, and on a loaded machine that gap is observed
      // routinely. Deciding at this instant reports a leak for a helper that
      // is already exiting, which surfaced as exit=0 commits classified
      // residual_process under CI contention.
      //
      // The timer stays REFERENCED deliberately. After `close`, a standalone
      // runner may have nothing else on its event loop; an unref'd timer then
      // never fires and the process exits without any verdict at all. The
      // reference is bounded by the deadline below, so it can prolong the
      // process by at most the settle window plus one poll.
      const settleDeadline = Date.now() + RESIDUAL_SETTLE_WINDOW_MS;
      let quietPolls = 0;
      const settleTimer = setInterval(() => {
        if (stopReason !== undefined) {
          clearInterval(settleTimer);
          return;
        }
        if (!isProcessTreeAlive(child)) {
          // Two consecutive quiet polls, so a single anomalous read of
          // cgroup.procs cannot turn a live member into a clean exit; a tree
          // that is genuinely done stays quiet for both.
          quietPolls += 1;
          if (quietPolls >= 2) {
            clearInterval(settleTimer);
            maybeFinish();
          }
          return;
        }
        quietPolls = 0;
        if (Date.now() >= settleDeadline) {
          clearInterval(settleTimer);
          requestStop("residual_process");
          maybeFinish();
        }
      }, PROCESS_TREE_POLL_INTERVAL_MS);
    });
  });
}

function validateLimits(options: SupervisedProcessOptions): void {
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new Error("supervised process timeoutMs must be finite and positive");
  }
  if (!Number.isFinite(options.maxOutputBytes) || options.maxOutputBytes <= 0) {
    throw new Error(
      "supervised process maxOutputBytes must be finite and positive",
    );
  }
  if (options.captureStdout === false && options.onStdout === undefined) {
    throw new Error(
      "supervised process captureStdout=false requires an onStdout consumer",
    );
  }
}

export function isProcessTreeAlive(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
): boolean {
  const session = sessionProcessBoundaries.get(child);
  if (session) return session.alive();
  // PID 1 is never a valid child-process ownership root. On POSIX,
  // `kill(-1, signal)` broadcasts to every process the caller may signal, and
  // walking `/proc/1` adopts the whole container/host namespace. Apply the
  // guard before every native ownership boundary so corrupt handles remain
  // direct-child-only on every platform.
  if (child.pid !== undefined && !isSignalablePid(child.pid)) {
    return child.exitCode === null && child.signalCode === null;
  }
  if (linuxSubreaperBoundaries.has(child)) {
    return linuxSubreaperBoundaries.get(child)!.closed === false;
  }
  if (windowsJobBoundaries.has(child)) {
    return child.exitCode === null && child.signalCode === null;
  }
  const cgroupBoundary = linuxCgroupBoundaries.get(child);
  if (cgroupBoundary !== undefined) {
    const populated = linuxCgroupIsPopulated(cgroupBoundary.path);
    if (populated !== null) return populated;
    return true;
  }
  if (child.pid === undefined || process.platform === "win32") {
    return child.exitCode === null && child.signalCode === null;
  }
  if (!linuxCgroupBoundaries.has(child)) {
    captureProcessTreeDescendants(child);
  }
  const ownedDescendantAlive = ownedBoundaryHasLiveMember(child);
  // The leader was reaped and its pid now belongs to another process: a
  // group with that id is not ours, so only recorded descendants count.
  if (processIdReused(child)) return ownedDescendantAlive;
  if (process.platform === "linux") {
    const procState = linuxProcessGroupHasLiveMember(child.pid);
    if (procState === true) return true;
    // ChildProcess state can briefly lead /proc during process reaping. Treat
    // a leader which Node still reports as live as live, too, so teardown
    // fails closed instead of accepting a transiently empty process group.
    if (procState === false) {
      return (
        ownedDescendantAlive ||
        (child.exitCode === null && child.signalCode === null)
      );
    }
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return ownedDescendantAlive;
  }
}

/**
 * Capture the currently observable native parent/child boundary before its
 * leader exits. Retained start identities prevent recycled PIDs from being
 * adopted by a later cleanup pass. Repeated calls extend the observed set
 * while PPID links remain visible; they cannot reconstruct a Darwin
 * fork/setsid/reparent chain completed entirely between snapshots.
 */
export function captureProcessTreeDescendants(
  child: Pick<ChildProcess, "pid">,
): void {
  if (sessionProcessBoundaries.has(child)) return;
  const rootPid = child.pid;
  if (
    !isSignalablePid(rootPid) ||
    process.platform === "win32" ||
    linuxSubreaperBoundaries.has(child)
  ) {
    return;
  }

  let boundary = ownedProcessBoundaries.get(child);
  // Once the leader has been reaped its pid may belong to another process.
  // Only identities recorded while it was ours can still be matched.
  const reaped = leaderReaped(child);
  // A reaped leader that was never observed has no identities to match, so a
  // process-table snapshot cannot extend anything: skip it. On Darwin that
  // snapshot is a synchronous `ps` of every process (about 20 ms), and the
  // exec settlement path took two of them after each command exited.
  if (boundary === undefined && reaped) return;
  const snapshot = readNativeProcessSnapshot();
  if (snapshot === undefined) {
    boundary ??= {
      rootPid,
      identities: new Map(),
      current: new Map(),
      snapshotComplete: false,
      overflowed: false,
    };
    boundary.current = new Map();
    boundary.snapshotComplete = false;
    ownedProcessBoundaries.set(child, boundary);
    return;
  }

  if (boundary === undefined) {
    const root = snapshot.records.get(rootPid);
    if (root === undefined && snapshot.complete) return;
    boundary = {
      rootPid,
      identities: new Map(),
      current: new Map(),
      snapshotComplete: snapshot.complete,
      overflowed: false,
    };
    ownedProcessBoundaries.set(child, boundary);
  } else if (!snapshot.complete) {
    boundary.snapshotComplete = false;
  }
  extendOwnedProcessBoundary(boundary, snapshot, !reaped);
}

/**
 * Stop a session-long platform process scope and verify the cleanup guarantee
 * that platform supports. Linux cgroups/subreapers and Windows Job Objects
 * cover recursive descendants. Darwin covers the original process group and
 * descendants whose PID/start identities were observed before reparenting.
 */
export async function terminateProcessTreeAndWait(
  child: ProcessTreeChild,
  options: TerminateProcessTreeOptions = {},
): Promise<void> {
  await terminateProcessTreeAndReport(child, options);
}

/**
 * `terminateProcessTreeAndWait` that also says whether it found anything to
 * stop. The unified exec manager uses it to tell the model when a command
 * left processes behind that the containment then ended.
 */
export async function terminateProcessTreeAndReport(
  child: ProcessTreeChild,
  options: TerminateProcessTreeOptions = {},
): Promise<TerminateProcessTreeOutcome> {
  const session = sessionProcessBoundaries.get(child);
  if (session) return session.terminate();
  // Never pass an invalid synthetic root to taskkill, a Job Object, a cgroup,
  // process-table discovery, or POSIX negative-PID signalling. Such a root is
  // not signalled at all (see safeKill); it only settles if it exits.
  if (child.pid !== undefined && !isSignalablePid(child.pid)) {
    if (!isProcessTreeAlive(child)) return TREE_ALREADY_GONE;
    safeKill(child, "SIGTERM");
    if (
      await waitForProcessTreeExit(
        child,
        options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
      )
    ) {
      return RESIDUE_TERMINATED;
    }
    safeKill(child, "SIGKILL");
    if (
      await waitForProcessTreeExit(
        child,
        options.killGraceMs ?? DEFAULT_SETTLE_BACKSTOP_MS,
      )
    ) {
      return RESIDUE_TERMINATED;
    }
    throw new Error(
      `${options.label ?? "process"} invalid process root survived forced shutdown`,
    );
  }
  if (windowsJobBoundaries.has(child)) {
    if (!isProcessTreeAlive(child)) return TREE_ALREADY_GONE;
    safeKill(child, "SIGTERM");
    if (
      await waitForProcessTreeExit(
        child,
        options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
      )
    ) {
      return RESIDUE_TERMINATED;
    }
    safeKill(child, "SIGKILL");
    if (
      await waitForProcessTreeExit(
        child,
        options.killGraceMs ?? DEFAULT_SETTLE_BACKSTOP_MS,
      )
    ) {
      return RESIDUE_TERMINATED;
    }
    throw new Error(
      `${options.label ?? "process"} Windows Job Object broker survived forced shutdown`,
    );
  }
  // A Windows ChildProcess only reports the leader's state. Once that leader
  // exits, Node has no API with which to enumerate (or prove the absence of)
  // descendants. `taskkill /T` is therefore the ownership boundary: await its
  // result even when `exitCode` already says the leader is gone, and never
  // infer tree cleanup from the leader alone.
  if (process.platform === "win32" && child.pid !== undefined) {
    await terminateWindowsProcessTree(child.pid, options);
    return TREE_ALREADY_GONE;
  }
  if (!linuxCgroupBoundaries.has(child)) {
    captureProcessTreeDescendants(child);
  }
  if (!isProcessTreeAlive(child)) {
    assertObservedBoundarySnapshotUsable(child, options.label ?? "process");
    await releaseLinuxCgroupBoundary(child);
    // The subreaper broker stops orphaned descendants on its own when the
    // leader exits and has closed by the time settlement looks, so the tree
    // reads as gone here; its residual flag is the record that it did.
    return completedTreeOutcome(child, linuxSubreaperBoundaries.get(child)?.residual === true);
  }
  signalProcessTree(child, "SIGTERM");
  if (
    await waitForProcessTreeExit(
      child,
      options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
    )
  ) {
    assertObservedBoundarySnapshotUsable(child, options.label ?? "process");
    await releaseLinuxCgroupBoundary(child);
    return completedTreeOutcome(child, true);
  }
  signalProcessTree(child, "SIGKILL");
  if (
    await waitForProcessTreeExit(
      child,
      options.killGraceMs ?? DEFAULT_SETTLE_BACKSTOP_MS,
    )
  ) {
    assertObservedBoundarySnapshotUsable(child, options.label ?? "process");
    await releaseLinuxCgroupBoundary(child);
    return completedTreeOutcome(child, true);
  }
  const survivors = liveOwnedBoundaryPids(child)
    .filter((pid) => pid !== child.pid)
    .slice(0, 8);
  throw new Error(
    `${options.label ?? "process"} tree survived forced shutdown` +
      (child.pid === undefined ? "" : ` (pid ${child.pid})`) +
      (survivors.length === 0
        ? ""
        : `; live descendants: ${survivors.join(", ")}`),
  );
}

function completedTreeOutcome(child: ProcessTreeChild, legacyTerminated: boolean): TerminateProcessTreeOutcome {
  const commandOutcome = containedProcessCommandOutcome(child);
  if (commandOutcome === undefined) return legacyTerminated ? RESIDUE_TERMINATED : TREE_ALREADY_GONE;
  return { residualProcessesTerminated: false, commandOutcome,
    ...(commandOutcome.residual === "observed" ? { residualProcessesObserved: true } : {}) };
}

async function terminateWindowsProcessTree(
  pid: number,
  options: TerminateProcessTreeOptions,
): Promise<void> {
  const taskkill = trustedWindowsTaskkill();
  const label = options.label ?? "process";
  if (taskkill === undefined) {
    throw new Error(
      `${label} tree cleanup cannot be verified: taskkill.exe is unavailable (pid ${pid})`,
    );
  }

  let gracefulError: Error;
  try {
    await runWindowsTaskkill(
      taskkill,
      pid,
      false,
      options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS,
    );
    return;
  } catch (error) {
    gracefulError = toError(error);
  }

  try {
    await runWindowsTaskkill(
      taskkill,
      pid,
      true,
      options.killGraceMs ?? DEFAULT_SETTLE_BACKSTOP_MS,
    );
  } catch (error) {
    throw new AggregateError(
      [gracefulError, toError(error)],
      `${label} tree cleanup could not be verified by taskkill /T (pid ${pid})`,
    );
  }
}

function runWindowsTaskkill(
  taskkill: TrustedWindowsTaskkill,
  pid: number,
  force: boolean,
  timeoutMs: number,
): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return Promise.reject(
      new Error("Windows process tree timeout must be finite and non-negative"),
    );
  }

  return new Promise<void>((resolve, reject) => {
    let killer: ChildProcess;
    try {
      killer = spawn(
        taskkill.executable,
        ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])],
        {
          cwd: taskkill.workingDirectory,
          env: taskkill.environment,
          stdio: "ignore",
          windowsHide: true,
        },
      );
    } catch (error) {
      reject(toError(error));
      return;
    }

    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killer.removeAllListeners();
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => {
      safeKill(killer, "SIGKILL");
      settle(
        new Error(
          `taskkill ${force ? "/T /F" : "/T"} timed out for pid ${pid}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    killer.once("error", (error) => settle(error));
    killer.once("close", (code, signal) => {
      if (code === 0) {
        settle();
        return;
      }
      settle(
        new Error(
          `taskkill ${force ? "/T /F" : "/T"} failed for pid ${pid}` +
            (code === null
              ? ` (signal ${signal ?? "unknown"})`
              : ` (exit ${code})`),
        ),
      );
    });
  });
}

function createPrivateLinuxCgroup(): string | null {
  let currentPath: string | undefined;
  try {
    const membership = readFileSync("/proc/self/cgroup", "utf8")
      .split(/\r?\n/u)
      .find((line) => line.startsWith("0::"));
    if (membership === undefined) return null;
    const relativeMembership = membership.slice(3);
    if (
      !relativeMembership.startsWith("/") ||
      relativeMembership.includes("\0")
    ) {
      return null;
    }
    const cgroupRoot = resolve("/sys/fs/cgroup");
    const current = resolve(cgroupRoot, `.${relativeMembership}`);
    if (current !== cgroupRoot && !current.startsWith(`${cgroupRoot}/`)) {
      return null;
    }
    currentPath = join(
      current,
      `agenc-process-${process.pid}-${randomBytes(8).toString("hex")}`,
    );
    mkdirSync(currentPath, { mode: 0o700 });
    if (
      !existsSync(join(currentPath, "cgroup.procs")) ||
      !existsSync(join(currentPath, "cgroup.events")) ||
      !existsSync(join(currentPath, "cgroup.kill"))
    ) {
      removeEmptyLinuxCgroup(currentPath);
      return null;
    }
    return currentPath;
  } catch {
    if (currentPath !== undefined) removeEmptyLinuxCgroup(currentPath);
    return null;
  }
}

function linuxCgroupIsPopulated(path: string): boolean | null {
  try {
    const events = readFileSync(join(path, "cgroup.events"), "utf8");
    const match = /(?:^|\n)populated ([01])(?:\n|$)/u.exec(events);
    return match === null ? null : match[1] === "1";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return null;
  }
}

function signalLinuxCgroup(
  boundary: LinuxCgroupBoundary,
  signal: "SIGTERM" | "SIGKILL",
): void {
  if (signal === "SIGKILL") {
    try {
      writeFileSync(join(boundary.path, "cgroup.kill"), "1\n");
    } catch {
      // Teardown remains fail-closed: the populated record is checked before
      // this boundary is released.
    }
    return;
  }
  let pids: number[];
  try {
    pids = readFileSync(join(boundary.path, "cgroup.procs"), "utf8")
      .split(/\s+/u)
      .filter(Boolean)
      .map((value) => Number.parseInt(value, 10))
      .filter(
        (pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid,
      );
  } catch {
    return;
  }
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // The kernel cgroup membership check decides whether teardown is done.
    }
  }
}

async function releaseLinuxCgroupBoundary(child: object): Promise<void> {
  const boundary = linuxCgroupBoundaries.get(child);
  if (boundary === undefined || boundary.released) return;
  const populated = linuxCgroupIsPopulated(boundary.path);
  if (populated !== false) {
    throw new Error(
      `process containment cleanup cannot be verified for cgroup ${boundary.path}`,
    );
  }
  const deadline = Date.now() + DEFAULT_SETTLE_BACKSTOP_MS;
  do {
    if (removeEmptyLinuxCgroup(boundary.path)) {
      boundary.released = true;
      linuxCgroupBoundaries.delete(child);
      unregisterLinuxCgroupOwnerWatchdog(child);
      return;
    }
    await new Promise<void>((resolveDelay) => {
      setTimeout(resolveDelay, PROCESS_TREE_POLL_INTERVAL_MS);
    });
  } while (
    Date.now() < deadline &&
    linuxCgroupIsPopulated(boundary.path) === false
  );
  throw new Error(
    `process containment cleanup could not remove empty cgroup ${boundary.path}`,
  );
}

function removeEmptyLinuxCgroup(path: string): boolean {
  try {
    rmdirSync(path);
    return true;
  } catch {
    if (!existsSync(path)) return true;
    // A populated cgroup is intentionally retained rather than recursively
    // deleting an ownership record that still contains live processes.
    return false;
  }
}

function readNativeProcessSnapshot(): NativeProcessSnapshot | undefined {
  return process.platform === "linux"
    ? readLinuxProcessSnapshot()
    : readPsProcessSnapshot();
}

function readLinuxProcessSnapshot(): NativeProcessSnapshot | undefined {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return undefined;
  }

  const records = new Map<number, NativeProcessRecord>();
  let complete = true;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    if (records.size >= MAX_PROCESS_TABLE_RECORDS) {
      complete = false;
      break;
    }

    let stat: string;
    try {
      stat = readFileSync(join("/proc", entry, "stat"), "utf8");
    } catch (error) {
      if (!isMissingProcessError(error)) complete = false;
      continue;
    }
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) {
      complete = false;
      continue;
    }
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    const pid = Number.parseInt(entry, 10);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const state = fields[0];
    const startTime = fields[19];
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0 ||
      state === undefined ||
      startTime === undefined
    ) {
      complete = false;
      continue;
    }
    records.set(pid, {
      pid,
      ppid,
      state,
      startToken: `linux:${startTime}`,
    });
  }
  return { records, complete };
}

function readPsProcessSnapshot(): NativeProcessSnapshot | undefined {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,state=,lstart="], {
    encoding: "utf8",
    maxBuffer: MAX_PROCESS_TABLE_BYTES,
    timeout: PROCESS_TABLE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (
    result.error !== undefined ||
    result.signal !== null ||
    result.status !== 0 ||
    typeof result.stdout !== "string"
  ) {
    return undefined;
  }

  const records = new Map<number, NativeProcessRecord>();
  let complete = true;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    if (records.size >= MAX_PROCESS_TABLE_RECORDS) {
      complete = false;
      break;
    }
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (match === null) {
      complete = false;
      continue;
    }
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0
    ) {
      complete = false;
      continue;
    }
    records.set(pid, {
      pid,
      ppid,
      state: match[3]!,
      startToken: `ps:${match[4]!}`,
    });
  }
  return { records, complete };
}

function extendOwnedProcessBoundary(
  boundary: OwnedProcessBoundary,
  snapshot: NativeProcessSnapshot,
  adoptRoot: boolean,
): void {
  const root = snapshot.records.get(boundary.rootPid);
  if (adoptRoot && boundary.identities.size === 0 && root !== undefined) {
    boundary.identities.set(nativeProcessIdentity(root), root);
  }

  const current = new Map<number, NativeProcessRecord>();
  for (const record of snapshot.records.values()) {
    if (boundary.identities.has(nativeProcessIdentity(record))) {
      current.set(record.pid, record);
    }
  }

  const childrenByParent = new Map<number, NativeProcessRecord[]>();
  for (const record of snapshot.records.values()) {
    const siblings = childrenByParent.get(record.ppid);
    if (siblings === undefined) childrenByParent.set(record.ppid, [record]);
    else siblings.push(record);
  }

  const queue = [...current.keys()];
  const visited = new Set<number>();
  while (queue.length > 0) {
    const parentPid = queue.shift()!;
    if (visited.has(parentPid)) continue;
    visited.add(parentPid);
    for (const record of childrenByParent.get(parentPid) ?? []) {
      const identity = nativeProcessIdentity(record);
      if (!boundary.identities.has(identity)) {
        if (boundary.identities.size >= MAX_OWNED_PROCESS_IDENTITIES) {
          boundary.overflowed = true;
          continue;
        }
        boundary.identities.set(identity, record);
      }
      current.set(record.pid, record);
      queue.push(record.pid);
    }
  }
  boundary.current = current;
}

function nativeProcessIdentity(record: NativeProcessRecord): string {
  return `${record.pid}:${record.startToken}`;
}

function ownedBoundaryHasLiveMember(child: object): boolean {
  return liveOwnedBoundaryPids(child).length > 0;
}

function liveOwnedBoundaryPids(child: object): number[] {
  const boundary = ownedProcessBoundaries.get(child);
  if (boundary === undefined) return [];
  return [...boundary.current.values()]
    .filter(isLiveNativeProcess)
    .map((record) => record.pid);
}

function isLiveNativeProcess(record: NativeProcessRecord): boolean {
  return (
    record.state === null ||
    (!record.state.startsWith("Z") && !record.state.startsWith("X"))
  );
}

function assertObservedBoundarySnapshotUsable(
  child: object,
  label: string,
): void {
  const brokerBoundary = linuxSubreaperBoundaries.get(child);
  if (brokerBoundary?.protocolError !== undefined) {
    throw new Error(
      `${label} Linux subreaper cleanup could not be verified: ` +
        brokerBoundary.protocolError.message,
      { cause: brokerBoundary.protocolError },
    );
  }
  if (
    brokerBoundary !== undefined &&
    (!brokerBoundary.closed ||
      !brokerBoundary.ready ||
      !brokerBoundary.verified)
  ) {
    throw new Error(
      `${label} Linux subreaper cleanup could not be verified: ` +
        "cleanup proof is incomplete",
    );
  }
  const boundary = ownedProcessBoundaries.get(child);
  if (boundary === undefined) return;
  if (boundary.overflowed) {
    throw new Error(
      `${label} observed-descendant cleanup scope exceeded ` +
        `${MAX_OWNED_PROCESS_IDENTITIES} processes (pid ${boundary.rootPid})`,
    );
  }
  if (!boundary.snapshotComplete) {
    throw new Error(
      `${label} observed-descendant cleanup could not verify its process-table ` +
        `snapshot (pid ${boundary.rootPid})`,
    );
  }
}

function isMissingProcessError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

export async function waitForProcessTreeExit(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
  timeoutMs: number,
): Promise<boolean> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error(
      "process tree wait timeoutMs must be finite and non-negative",
    );
  }
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (isProcessTreeAlive(child)) {
    const now = Date.now();
    const remaining = deadline - now;
    if (remaining <= 0) return false;
    const interval = now - startedAt < PROCESS_TREE_FAST_POLL_WINDOW_MS
      ? PROCESS_TREE_POLL_INTERVAL_MS
      : PROCESS_TREE_SLOW_POLL_INTERVAL_MS;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(interval, remaining));
    });
  }
  return true;
}

/**
 * Whether `terminateProcessTreeAndReport` may run again on this handle after
 * it failed, to check later whether the tree is gone. Windows is excluded:
 * without a Job Object its proof is `taskkill /T` on the leader's pid, which
 * may belong to another process by then. A session-sandbox child is excluded
 * because its proof belongs to the sandbox, which reports its own failures.
 * So is a boundary whose proof can never pass again: a lost or overflowing
 * process-table record, or a Linux broker that closed without its proof.
 */
export function processTreeCleanupRecheckable(
  child: Pick<ChildProcess, "pid">,
): boolean {
  if (process.platform === "win32" || sessionProcessBoundaries.has(child)) return false;
  const broker = linuxSubreaperBoundaries.get(child);
  if (
    broker !== undefined &&
    (broker.protocolError !== undefined || (broker.closed && !(broker.ready && broker.verified)))
  ) {
    return false;
  }
  const boundary = ownedProcessBoundaries.get(child);
  return boundary === undefined || (!boundary.overflowed && boundary.snapshotComplete);
}

/**
 * Members other than the leader that the last process-table snapshot of this
 * handle saw alive. Reads recorded state only; it runs no new snapshot.
 */
export function liveProcessTreeDescendants(
  child: Pick<ChildProcess, "pid">,
): number[] {
  return liveOwnedBoundaryPids(child).filter((pid) => pid !== child.pid);
}

/** `kill(-pgid, 0)` counts zombies; they cannot execute and need no signal. */
function linuxProcessGroupHasLiveMember(pgid: number): boolean | undefined {
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = readFileSync(join("/proc", entry, "stat"), "utf8");
      } catch {
        continue;
      }
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) continue;
      const fields = stat
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      const processGroup = Number.parseInt(fields[2] ?? "", 10);
      if (processGroup === pgid && state !== "Z" && state !== "X") return true;
    }
    return false;
  } catch {
    return undefined;
  }
}

export function signalProcessTree(
  child: Pick<ChildProcess, "pid" | "kill">,
  signal: "SIGTERM" | "SIGKILL",
): void {
  if (sessionProcessBoundaries.has(child)) { child.kill(signal); return; }
  // No pid (a spawn that failed), 0, -1, 1 or a non-integer: there is no
  // process of ours to reach, and any signal could hit this process's
  // group, every process of the user, or init.
  if (!isSignalablePid(child.pid)) return;
  if (linuxSubreaperBoundaries.has(child)) {
    safeKill(child, signal === "SIGKILL" ? "SIGUSR2" : signal);
    return;
  }
  if (windowsJobBoundaries.has(child)) {
    safeKill(child, signal);
    return;
  }
  const cgroupBoundary = linuxCgroupBoundaries.get(child);
  if (cgroupBoundary !== undefined) {
    signalLinuxCgroup(cgroupBoundary, signal);
    return;
  }
  if (process.platform !== "win32") {
    captureProcessTreeDescendants(child);
    signalOwnedDescendants(child, signal);
    // The leader was reaped and its pid now belongs to another process:
    // neither the pid nor -pid is ours. Recorded descendants were matched by
    // identity above.
    if (processIdReused(child)) return;
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // No group with that id. Only a leader that has not been reaped may
      // still be signalled directly; a reaped one may have been replaced.
      if (!leaderReaped(child)) safeKill(child, signal);
      return;
    }
  }
  const taskkill = trustedWindowsTaskkill();
  if (taskkill === undefined) {
    safeKill(child, signal);
    return;
  }
  const killer = spawn(
    taskkill.executable,
    ["/PID", String(child.pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])],
    {
      cwd: taskkill.workingDirectory,
      env: taskkill.environment,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  let handled = false;
  const fallback = (): void => {
    if (handled) return;
    handled = true;
    safeKill(child, signal);
  };
  killer.once("error", fallback);
  killer.once("close", (code) => {
    if (code !== 0) fallback();
  });
}

/**
 * Whether the leader this handle started has been reaped. Node sets exitCode
 * or signalCode only after waiting for the process, and the PTY handles do
 * the same when node-pty reports an exit. From then on the kernel may hand
 * the pid to an unrelated process.
 */
function leaderReaped(child: object): boolean {
  const state = child as {
    readonly exitCode?: number | null;
    readonly signalCode?: NodeJS.Signals | null;
  };
  return (
    (state.exitCode !== undefined && state.exitCode !== null) ||
    (state.signalCode !== undefined && state.signalCode !== null)
  );
}

/**
 * Whether the handle's pid now belongs to a process it did not start: the
 * leader was reaped and a live process holds the pid. The kernel does not
 * hand out a pid that is still in use as a process group id, so while no
 * process holds it, a group with that id is still the leader's own.
 */
function processIdReused(child: Pick<ChildProcess, "pid">): boolean {
  if (!leaderReaped(child) || !isSignalablePid(child.pid)) return false;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists and belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalOwnedDescendants(
  child: Pick<ChildProcess, "pid">,
  signal: "SIGTERM" | "SIGKILL",
): void {
  const boundary = ownedProcessBoundaries.get(child);
  if (boundary === undefined) return;
  for (const record of boundary.current.values()) {
    if (
      record.pid === boundary.rootPid ||
      record.pid === process.pid ||
      record.pid <= 1 ||
      !isLiveNativeProcess(record)
    ) {
      continue;
    }
    try {
      process.kill(record.pid, signal);
    } catch {
      // The identity was verified in the immediately preceding process-table
      // snapshot and then exited before it could receive the signal.
    }
  }
}

function trustedWindowsTaskkill(): TrustedWindowsTaskkill | undefined {
  try {
    const systemPaths = resolveTrustedWindowsSystemPaths();
    return {
      executable: resolveTrustedWindowsSystemExecutable(systemPaths, [
        "System32",
        "taskkill.exe",
      ]),
      workingDirectory: systemPaths.system32,
      environment: trustedWindowsToolEnvironment(
        systemPaths,
        systemPaths.system32,
        systemPaths.system32,
      ),
    };
  } catch {
    return undefined;
  }
}

function safeKill(
  child: Pick<ChildProcessWithoutNullStreams, "kill" | "pid">,
  signal: NodeJS.Signals,
): void {
  // A child whose spawn failed has no pid, but its open handle still routes
  // kill() to pid 0, which signals this process's own group: that SIGKILLed
  // the daemon and everything it spawned. There is nothing to signal. Pid 1
  // (init) and non-integers are refused too: a handle's kill() is not always
  // bound to a real child (node-pty's is process.kill(this.pid)).
  if (!isSignalablePid(child.pid)) return;
  try {
    child.kill(signal);
  } catch {
    // The process has already exited.
  }
}

/**
 * Spawning in a missing directory fails with ENOENT while the child handle
 * stays open without a pid (see safeKill). A model asked for a `workdir` its
 * own command was about to create; refuse that before anything is spawned.
 */
function assertSpawnableWorkingDirectory(cwd: string): void {
  let isDirectory = false;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new Error(`working directory does not exist: ${cwd}`);
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
