// Cross-process local filesystem locks backed by SQLite's OS locking layer.
//
// BEGIN IMMEDIATE owns the writer reservation for the caller's critical
// section. SQLite releases it on close or process death, including SIGKILL.
// A process-wide FIFO registry prevents duplicate module instances from
// blocking one another inside synchronous SQLite calls; cross-process busy
// contention is retried asynchronously against one monotonic deadline.

import { execFile } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
} from "node:fs/promises";
import {
  basename,
  dirname,
  join,
  resolve,
  sep,
  win32,
} from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const LOCK_APPLICATION_ID = 0x41474e43; // "AGNC"
const LOCK_FORMAT_VERSION = 1;
const SQLITE_BUSY = 5;
const REGISTRY_VERSION = 1;
const REGISTRY_SYMBOL = Symbol.for("@tetsuo-ai/agenc.sqlite-lock-registry");
const MAX_BUSY_RETRY_MS = 50;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DARWIN_FILESYSTEM_PROBE_TIMEOUT_MS = 2_000;
const UNSUPPORTED_FILE_ID_64 = 0xffff_ffff_ffff_ffffn;
const WINDOWS_PATH_TRANSPORT_MAX_CHARS = 16_384;
const WINDOWS_PATH_TRANSPORT_MAX_ENTRIES = 128;
const WINDOWS_SYSTEM_ROOT = String.raw`\\?\GLOBALROOT\SystemRoot`;
const WINDOWS_EXECUTABLE_FILESYSTEM = {
  lstat: (path) => lstatSync(path, { bigint: true }),
  open: (path) => openSync(
    path,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
  ),
  fstat: (descriptor) => fstatSync(descriptor, { bigint: true }),
  close: closeSync,
};
const LOCAL_FILESYSTEM_TYPES = new Set([
  "apfs", "bcachefs", "btrfs", "exfat", "ext2", "ext3", "ext4", "f2fs",
  "hfs", "hfsplus", "jfs", "msdos", "nilfs2", "ntfs", "ntfs3", "overlay",
  "ramfs", "reiserfs", "tmpfs", "ubifs", "ufs", "vfat", "xfs", "zfs",
]);
const DARWIN_ACL_READ_RIGHTS = new Set([
  "read", "list", "search", "execute", "readattr", "readextattr", "readsecurity",
]);
const DARWIN_ACL_INHERITANCE_FLAGS = new Set([
  "file_inherit", "directory_inherit", "limit_inherit", "only_inherit",
]);
const DARWIN_ACL_MUTATION_RIGHTS = new Set([
  "write", "append", "add_file", "add_subdirectory", "delete", "delete_child",
  "writeattr", "writeextattr", "writesecurity", "chown",
]);
const DARWIN_ACL_KNOWN_TOKENS = new Set([
  ...DARWIN_ACL_READ_RIGHTS,
  ...DARWIN_ACL_INHERITANCE_FLAGS,
  ...DARWIN_ACL_MUTATION_RIGHTS,
]);
const DARWIN_ACL_VERDICT_CACHE_LIMIT = 512;
const darwinAclVerdicts = new Map();

const WINDOWS_SECURITY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Keep this direct-.NET only: module autoload can exhaust the shared lock deadline.
$transport = [string]$env:AGENC_LOCK_PATHS
if ([string]::IsNullOrEmpty($transport) -or $transport.Length -gt ${WINDOWS_PATH_TRANSPORT_MAX_CHARS}) {
  throw 'invalid protected-path transport'
}
$entries = [string[]]$transport.Split([char]10)
if ($entries.Count -lt 1 -or $entries.Count -gt ${WINDOWS_PATH_TRANSPORT_MAX_ENTRIES}) {
  throw 'invalid protected-path transport'
}
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @(
  $currentSid,
  'S-1-5-18',
  'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
)
# Specific mutation rights plus GENERIC_WRITE and GENERIC_ALL.
$leafMutationMask = [int64]1343029590
$ancestorMutationMask = [int64]1343029586
foreach ($entry in $entries) {
  $separator = $entry.IndexOf([char]58)
  if ($separator -lt 1 -or $separator -eq ($entry.Length - 1)) {
    throw 'invalid protected-path transport'
  }
  $role = $entry.Substring(0, $separator)
  if (@('leafDirectory', 'ancestorDirectory', 'file') -notcontains $role) {
    throw "invalid protected-path role: $role"
  }
  $encodedPath = $entry.Substring($separator + 1)
  if (($encodedPath.Length % 4) -ne 0) { throw 'invalid protected-path transport' }
  $pathBytes = [System.Convert]::FromBase64String($encodedPath)
  if (($pathBytes.Length % 2) -ne 0) { throw 'invalid protected-path transport' }
  if ([System.Convert]::ToBase64String($pathBytes) -cne $encodedPath) {
    throw 'non-canonical protected-path transport'
  }
  $pathCharacters = [char[]]::new([int]($pathBytes.Length / 2))
  for ($index = 0; $index -lt $pathCharacters.Length; $index += 1) {
    $byteOffset = $index * 2
    $lowByte = [int]$pathBytes[$byteOffset]
    $highByte = [int]$pathBytes[$byteOffset + 1]
    $pathCharacters[$index] = [char]($lowByte -bor ($highByte -shl 8))
  }
  $requested = [string]::new($pathCharacters)
  $mutationMask = if ($role -eq 'ancestorDirectory') {
    $ancestorMutationMask
  } else {
    $leafMutationMask
  }
  $full = [System.IO.Path]::GetFullPath($requested)
  if ($full.StartsWith('\\') -or $full.StartsWith('\\?\') -or $full.StartsWith('\\.\')) {
    throw "network and device paths are unsupported: $full"
  }
  $attributes = [System.IO.File]::GetAttributes($full)
  if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "reparse points are unsupported: $full"
  }
  $isDirectory = ($attributes -band [System.IO.FileAttributes]::Directory) -ne 0
  if ($isDirectory -ne ($role -ne 'file')) {
    throw "protected-path role does not match its type: $full"
  }
  $drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($full))
  if (@(2, 3, 6) -notcontains [int]$drive.DriveType) {
    throw "non-local drive is unsupported: $full"
  }
  if ($drive.DriveFormat -ne 'NTFS') {
    throw "filesystem cannot enforce the required ACL contract: $full"
  }
  $aclSections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  if ($isDirectory) {
    $acl = [System.IO.Directory]::GetAccessControl($full, $aclSections)
  } else {
    $acl = [System.IO.File]::GetAccessControl($full, $aclSections)
  }
  if (-not $acl.AreAccessRulesCanonical) {
    throw "non-canonical ACL is unsupported: $full"
  }
  $bytes = $acl.GetSecurityDescriptorBinaryForm()
  $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)
  if ($null -eq $raw.DiscretionaryAcl) {
    throw "null DACL is unsupported: $full"
  }
  $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if ($trusted -notcontains $owner) {
    throw "untrusted owner SID on lock path: $full"
  }
  $rules = $acl.GetAccessRules(
    $true,
    $true,
    [System.Security.Principal.SecurityIdentifier]
  )
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      continue
    }
    $inheritOnly = ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0
    if ($inheritOnly) {
      $childInheritance = [System.Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [System.Security.AccessControl.InheritanceFlags]::ContainerInherit
      $reachesNewChild = ($rule.InheritanceFlags -band $childInheritance) -ne 0
      if ($role -ne 'leafDirectory' -or -not $reachesNewChild) {
        continue
      }
    }
    $sid = $rule.IdentityReference.Value
    $rights = ([int64]$rule.FileSystemRights) -band [int64]4294967295
    if ($trusted -notcontains $sid -and (($rights -band $mutationMask) -ne 0)) {
      throw "untrusted mutation ACE on lock path: $full"
    }
  }
}
[Console]::Out.Write('OK')
`;
const WINDOWS_SECURITY_SCRIPT_BASE64 = Buffer.from(
  WINDOWS_SECURITY_SCRIPT,
  "utf16le",
).toString("base64");

export class LocalSqliteLockTimeoutError extends Error {
  constructor({ path, label, timeoutMs, cause }) {
    super(
      `agenc: ${label} timed out after ${timeoutMs}ms waiting for local process lock ${path}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "LocalSqliteLockTimeoutError";
    this.code = "AGENC_LOCK_TIMEOUT";
    this.path = path;
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

function timeoutError(context, path, cause) {
  return new LocalSqliteLockTimeoutError({
    path,
    label: context.label,
    timeoutMs: context.timeoutMs,
    cause,
  });
}

function remainingMilliseconds(context) {
  return Math.floor(context.deadline - performance.now());
}

function throwIfExpired(context, path, cause) {
  if (remainingMilliseconds(context) <= 0) {
    throw timeoutError(context, path, cause);
  }
}

function reportProgress(context, phase) {
  try {
    const result = context.onProgress?.(phase);
    if (result !== undefined) {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Diagnostics must never change lock acquisition or release semantics.
  }
}

function processLockRegistry() {
  const current = process[REGISTRY_SYMBOL];
  if (current !== undefined) {
    if (
      current === null ||
      typeof current !== "object" ||
      current.version !== REGISTRY_VERSION ||
      !(current.locks instanceof Map)
    ) {
      throw new Error(
        "agenc: incompatible process-wide SQLite lock registry is already installed",
      );
    }
    return current;
  }
  const created = { version: REGISTRY_VERSION, locks: new Map() };
  Object.defineProperty(process, REGISTRY_SYMBOL, {
    value: created,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return created;
}

function acquireInProcessLock(prepared, context) {
  const registry = processLockRegistry();
  const key = prepared.identityKey;
  let state = registry.locks.get(key);
  if (state === undefined) {
    state = { locked: false, waiters: [] };
    registry.locks.set(key, state);
  }

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = state.waiters.shift();
      if (next === undefined) {
        state.locked = false;
        registry.locks.delete(key);
      } else {
        clearTimeout(next.timer);
        next.resolve(makeRelease());
      }
    };
  };

  if (!state.locked) {
    throwIfExpired(context, prepared.path);
    state.locked = true;
    return Promise.resolve(makeRelease());
  }

  const remaining = remainingMilliseconds(context);
  if (remaining <= 0) {
    return Promise.reject(timeoutError(context, prepared.path));
  }
  return new Promise((resolveWait, rejectWait) => {
    const waiter = {
      resolve: resolveWait,
      timer: undefined,
    };
    const armTimeout = () => {
      const delayMs = remainingMilliseconds(context);
      if (delayMs <= 0) {
        const index = state.waiters.indexOf(waiter);
        if (index !== -1) state.waiters.splice(index, 1);
        rejectWait(timeoutError(context, prepared.path));
        return;
      }
      waiter.timer = setTimeout(armTimeout, Math.min(delayMs, MAX_TIMER_DELAY_MS));
    };
    state.waiters.push(waiter);
    armTimeout();
  });
}

function decodeMountPath(value) {
  return value.replace(/\\([0-7]{3})/g, (_match, octal) =>
    String.fromCharCode(Number.parseInt(octal, 8)));
}

function pathIsWithin(path, mountPoint) {
  return path === mountPoint ||
    path.startsWith(mountPoint === sep ? mountPoint : `${mountPoint}${sep}`);
}

function execFileUtf8(file, args, options, context, path) {
  return new Promise((resolveRun, rejectRun) => {
    let deadlineTimer;
    let expired = false;
    const child = execFile(
      file,
      args,
      { ...options, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        if (expired) return;
        if (error !== null) {
          Object.assign(error, { stdout, stderr });
          rejectRun(error);
          return;
        }
        resolveRun({ stdout, stderr });
      },
    );
    const armDeadline = () => {
      const remaining = remainingMilliseconds(context);
      if (remaining <= 0) {
        expired = true;
        // A helper stuck in kernel I/O may never exit, even after SIGKILL.
        // Settle at our deadline and release every event-loop reference rather
        // than waiting for execFile's exit/stdio-close callback.
        rejectRun(timeoutError(context, path));
        child.kill("SIGKILL");
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        return;
      }
      deadlineTimer = setTimeout(
        armDeadline,
        Math.min(remaining, MAX_TIMER_DELAY_MS),
      );
    };
    armDeadline();
  });
}

function normalizeTimedCommandError(error, context, path) {
  if (
    remainingMilliseconds(context) <= 0 ||
    error?.code === "ETIMEDOUT" ||
    error?.killed === true
  ) {
    return timeoutError(context, path, error);
  }
  return error;
}

function validateDarwinAclListing(stdout, path, role) {
  if (stdout.includes("\r")) {
    throw new Error(`agenc: Darwin ACL helper returned non-canonical output for ${path}`);
  }
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0 || lines[0].length === 0) {
    throw new Error(`agenc: Darwin ACL helper returned no metadata for ${path}`);
  }
  let previousOrdinal = -1;
  let sawLegacyOwner = false;
  for (const line of lines.slice(1)) {
    if (/^\s*owner:\s+\S.*$/u.test(line) && !sawLegacyOwner && previousOrdinal === -1) {
      sawLegacyOwner = true;
      continue;
    }
    const match = line.match(
      /^\s*(\d+):\s+(.+?)\s+(?:(inherited)\s+)?(allow|deny)\s+([a-z_]+(?:,[a-z_]+)*)\s*$/u,
    );
    if (match === null) {
      throw new Error(`agenc: Darwin ACL helper returned unrecognized output for ${path}`);
    }
    const ordinal = Number(match[1]);
    if (!Number.isSafeInteger(ordinal) || ordinal <= previousOrdinal) {
      throw new Error(`agenc: Darwin ACL helper returned invalid ACE ordering for ${path}`);
    }
    previousOrdinal = ordinal;
    const association = match[4];
    const tokens = match[5].split(",");
    for (const token of tokens) {
      if (!DARWIN_ACL_KNOWN_TOKENS.has(token)) {
        throw new Error(`agenc: Darwin ACL helper returned unknown right ${token}: ${path}`);
      }
    }
    if (
      association === "allow" &&
      tokens.some((token) => DARWIN_ACL_MUTATION_RIGHTS.has(token))
    ) {
      throw new Error(
        `agenc: protected ${role} has a mutation-capable Darwin ACL: ${path}`,
      );
    }
  }
}

async function assertDarwinPathSecurity(path, role, context) {
  return assertDarwinPathSecurityWithIO(
    path,
    role,
    context,
    execFileUtf8,
    (candidate) => lstat(candidate, { bigint: true }),
  );
}

// HFS+ reports change time in whole seconds, so an ACL edit within the same
// second can leave the identity unchanged. Only sub-second change times are
// precise enough to cache a verdict.
function hasSubsecondChangeTime(stats) {
  if (typeof stats.ctimeNs === "bigint") return stats.ctimeNs % 1_000_000_000n !== 0n;
  return Number.isFinite(stats.ctimeMs) && stats.ctimeMs % 1000 !== 0;
}

function darwinAclIdentity(stats) {
  return [
    stats.dev, stats.ino, stats.ctimeNs ?? stats.ctimeMs,
    stats.mode, stats.uid, stats.gid,
    process.getuid?.(), process.geteuid?.(),
  ].join(":");
}

async function assertDarwinPathSecurityWithIO(path, role, context, lister, statPath) {
  throwIfExpired(context, path);
  // A Darwin ACL edit advances ctime. Re-stat on every lookup so an old
  // successful verdict cannot authorize a changed inode, owner, or ACL.
  const before = darwinAclIdentity(await statPath(path));
  const cacheKey = `${role}\0${path}`;
  if (darwinAclVerdicts.get(cacheKey) === before) {
    throwIfExpired(context, path);
    return;
  }
  darwinAclVerdicts.delete(cacheKey);
  let result;
  try {
    result = await lister(
      "/bin/ls",
      ["-ldeq", path],
      {
        env: { LC_ALL: "C" },
        maxBuffer: 256 * 1024,
      },
      context,
      path,
    );
  } catch (error) {
    throw normalizeTimedCommandError(error, context, path);
  }
  if (result.stderr !== "") {
    throw new Error(`agenc: Darwin ACL helper returned unexpected diagnostics for ${path}`);
  }
  validateDarwinAclListing(result.stdout, path, role);
  throwIfExpired(context, path);
  // A path changed while ls ran must never seed a verdict for its new state.
  const afterStats = await statPath(path);
  const after = darwinAclIdentity(afterStats);
  throwIfExpired(context, path);
  if (after === before && hasSubsecondChangeTime(afterStats)) {
    if (darwinAclVerdicts.size >= DARWIN_ACL_VERDICT_CACHE_LIMIT) {
      darwinAclVerdicts.delete(darwinAclVerdicts.keys().next().value);
    }
    darwinAclVerdicts.set(cacheKey, before);
  }
}

function trustedWindowsPowerShellPath(
  canonicalize = realpathSync.native,
  filesystem = WINDOWS_EXECUTABLE_FILESYSTEM,
) {
  // Derive a CreateProcess-compatible DOS spelling from GLOBALROOT, then prove
  // both spellings still name the same regular system file before launch.
  const systemRoot = canonicalize(WINDOWS_SYSTEM_ROOT);
  if (!/^[a-z]:\\/iu.test(systemRoot) || win32.normalize(systemRoot) !== systemRoot) {
    throw new Error("trusted Windows SystemRoot did not resolve to a canonical local DOS path");
  }
  const workingDirectory = win32.join(systemRoot, "System32");
  const executable = win32.join(
    workingDirectory,
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const namespaceExecutable = win32.join(
    WINDOWS_SYSTEM_ROOT,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  verifyWindowsExecutableAliases(namespaceExecutable, executable, filesystem);
  return {
    systemRoot,
    workingDirectory,
    executable,
  };
}

function verifyWindowsExecutableAliases(namespaceExecutable, executable, filesystem) {
  let namespaceDescriptor;
  let candidateDescriptor;
  let operationError;
  try {
    const namespaceBefore = filesystem.lstat(namespaceExecutable);
    const candidateBefore = filesystem.lstat(executable);
    assertRegularWindowsExecutable(namespaceBefore, "GLOBALROOT path");
    assertRegularWindowsExecutable(candidateBefore, "DOS path");
    namespaceDescriptor = filesystem.open(namespaceExecutable);
    candidateDescriptor = filesystem.open(executable);
    const namespaceOpened = filesystem.fstat(namespaceDescriptor);
    const candidateOpened = filesystem.fstat(candidateDescriptor);
    const namespaceAfter = filesystem.lstat(namespaceExecutable);
    const candidateAfter = filesystem.lstat(executable);
    assertRegularWindowsExecutable(namespaceOpened, "GLOBALROOT descriptor");
    assertRegularWindowsExecutable(candidateOpened, "DOS descriptor");
    assertRegularWindowsExecutable(namespaceAfter, "GLOBALROOT path");
    assertRegularWindowsExecutable(candidateAfter, "DOS path");
    for (const identity of [
      namespaceBefore,
      candidateBefore,
      namespaceOpened,
      candidateOpened,
      namespaceAfter,
      candidateAfter,
    ]) {
      if (
        identity.dev <= 0n || identity.ino <= 0n ||
        identity.dev === UNSUPPORTED_FILE_ID_64 || identity.ino === UNSUPPORTED_FILE_ID_64
      ) {
        throw new Error("trusted Windows system executable identity is unavailable");
      }
    }
    if (
      !sameFileIdentity(namespaceBefore, namespaceOpened) ||
      !sameFileIdentity(namespaceOpened, namespaceAfter) ||
      !sameFileIdentity(candidateBefore, candidateOpened) ||
      !sameFileIdentity(candidateOpened, candidateAfter) ||
      !sameFileIdentity(namespaceOpened, candidateOpened)
    ) {
      throw new Error("trusted Windows system executable identity mismatch");
    }
  } catch (error) {
    operationError = error;
  }
  const closeErrors = [];
  for (const descriptor of [candidateDescriptor, namespaceDescriptor]) {
    if (descriptor === undefined) continue;
    try { filesystem.close(descriptor); } catch (error) { closeErrors.push(error); }
  }
  if (operationError !== undefined) {
    if (closeErrors.length > 0) {
      throw new AggregateError(
        [operationError, ...closeErrors],
        "trusted Windows executable validation and cleanup both failed",
      );
    }
    throw operationError;
  }
  if (closeErrors.length === 1) throw closeErrors[0];
  if (closeErrors.length > 1) {
    throw new AggregateError(
      closeErrors,
      "trusted Windows executable descriptor cleanup failed",
    );
  }
}

function assertRegularWindowsExecutable(identity, spelling) {
  if (!identity.isFile() || identity.isSymbolicLink()) {
    throw new Error(`trusted Windows ${spelling} executable is not a regular non-link file`);
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function windowsPowerShellEnvironment(paths, trustedPaths = trustedWindowsPowerShellPath()) {
  const { systemRoot, workingDirectory } = trustedPaths;
  // libuv fills a fixed set of "required" Windows variables from the parent
  // when they are absent. Define every one so poisoned caller state cannot be
  // silently inherited into the validation helper.
  return {
    AGENC_LOCK_PATHS: windowsPathTransport(paths),
    APPDATA: "",
    COMSPEC: "",
    HOMEDRIVE: "",
    HOMEPATH: "",
    LOCALAPPDATA: "",
    LOGONSERVER: "",
    PATH: workingDirectory,
    PATHEXT: ".EXE",
    PSMODULEPATH: "",
    SYSTEMDRIVE: "",
    SYSTEMROOT: systemRoot,
    TEMP: workingDirectory,
    TMP: workingDirectory,
    USERDOMAIN: "",
    USERNAME: "",
    USERPROFILE: workingDirectory,
    WINDIR: systemRoot,
  };
}

function windowsPathTransport(entries) {
  if (
    !Array.isArray(entries) ||
    entries.length < 1 ||
    entries.length > WINDOWS_PATH_TRANSPORT_MAX_ENTRIES
  ) {
    throw new Error("agenc: Windows protected-path transport has an invalid entry count");
  }
  const records = [];
  let transportChars = 0;
  for (const entry of entries) {
    const path = entry?.path;
    const role = entry?.role;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.length > WINDOWS_PATH_TRANSPORT_MAX_CHARS ||
      (role !== "leafDirectory" && role !== "ancestorDirectory" && role !== "file")
    ) {
      throw new Error("agenc: Windows protected-path transport entry is invalid");
    }
    const record = `${role}:${Buffer.from(path, "utf16le").toString("base64")}`;
    transportChars += record.length + (records.length === 0 ? 0 : 1);
    if (transportChars > WINDOWS_PATH_TRANSPORT_MAX_CHARS) {
      throw new Error("agenc: Windows protected-path transport exceeds its limit");
    }
    records.push(record);
  }
  return records.join("\n");
}

async function assertWindowsPathSecurity(entries, context) {
  const displayPath = entries.at(-1)?.path ?? "unknown";
  throwIfExpired(context, displayPath);
  const trustedPaths = trustedWindowsPowerShellPath();
  const { workingDirectory, executable } = trustedPaths;
  let result;
  try {
    result = await execFileUtf8(
      executable,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        WINDOWS_SECURITY_SCRIPT_BASE64,
      ],
      {
        cwd: workingDirectory,
        env: windowsPowerShellEnvironment(entries, trustedPaths),
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      context,
      displayPath,
    );
  } catch (error) {
    throw normalizeTimedCommandError(error, context, displayPath);
  }
  if (result.stdout !== "OK") {
    throw new Error(`agenc: Windows lock-path validation returned an invalid response for ${displayPath}`);
  }
  throwIfExpired(context, displayPath);
}

function unsupportedLockFilesystem(parent, filesystemType, cause) {
  return new Error(
    `agenc: non-local or unknown lock filesystem is unsupported (${filesystemType ?? "unknown"}): ${parent}`,
    cause === undefined ? undefined : { cause },
  );
}

async function assertLocalFilesystem(parent, context) {
  throwIfExpired(context, parent);
  let filesystemType;
  if (process.platform === "linux") {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    throwIfExpired(context, parent);
    let longest = -1;
    for (const line of mounts.split("\n")) {
      const fields = line.split(" ");
      const separatorIndex = fields.indexOf("-");
      if (
        separatorIndex < 6 ||
        fields[4] === undefined ||
        fields[separatorIndex + 1] === undefined
      ) continue;
      const mountPoint = decodeMountPath(fields[4]);
      if (pathIsWithin(parent, mountPoint) && mountPoint.length > longest) {
        longest = mountPoint.length;
        filesystemType = fields[separatorIndex + 1];
      }
    }
  } else if (process.platform === "darwin") {
    const probeStartedAt = performance.now();
    const probeDeadline = Math.min(
      context.deadline,
      probeStartedAt + DARWIN_FILESYSTEM_PROBE_TIMEOUT_MS,
    );
    const probeContext = {
      ...context,
      deadline: probeDeadline,
      timeoutMs: Math.min(
        DARWIN_FILESYSTEM_PROBE_TIMEOUT_MS,
        Math.max(1, Math.ceil(probeDeadline - probeStartedAt)),
      ),
      label: `${context.label} (macOS lock filesystem probe via /bin/df)`,
    };
    let result;
    try {
      // With an existing directory operand, df calls statfs on that path.
      // -T filters f_fstypename against our exact allowlist, including on
      // supported macOS versions that cannot print the type with df -Y.
      // Never use a bare mount/df or df -l: unrelated filesystems may be stuck.
      result = await execFileUtf8(
        "/bin/df",
        ["-P", "-T", [...LOCAL_FILESYSTEM_TYPES].join(","), parent],
        { env: { LC_ALL: "C" }, maxBuffer: 64 * 1024 },
        probeContext,
        parent,
      );
    } catch (error) {
      const normalized = normalizeTimedCommandError(error, probeContext, parent);
      if (normalized instanceof LocalSqliteLockTimeoutError) throw normalized;
      throw unsupportedLockFilesystem(parent, undefined, normalized);
    }
    throwIfExpired(probeContext, parent);
    const lines = result.stdout.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const row = lines[1]?.match(/^.+[\t ]+\d+[\t ]+\d+[\t ]+-?\d+[\t ]+\d+%[\t ]+(\/.*)$/u);
    // The type was checked by df on the operand itself. Do not infer it from
    // the printed mount point: APFS firmlinks can map /Users to the Data volume
    // mounted at /System/Volumes/Data without changing realpath(/Users/...).
    if (
      result.stderr !== "" || lines.length !== 2 ||
      !/^Filesystem[\t ]+512-blocks[\t ]+Used[\t ]+Avail(?:able)?[\t ]+Capacity[\t ]+Mounted on$/u.test(lines[0]) ||
      row == null
    ) {
      throw unsupportedLockFilesystem(parent);
    }
    return;
  } else if (process.platform === "win32") {
    await assertWindowsPathSecurity([{ path: parent, role: "leafDirectory" }], context);
    return;
  } else {
    throw new Error(
      `agenc: cannot establish lock filesystem locality on ${process.platform}`,
    );
  }
  if (filesystemType === undefined || !LOCAL_FILESYSTEM_TYPES.has(filesystemType)) {
    throw unsupportedLockFilesystem(parent, filesystemType);
  }
}

/**
 * Establish that an existing directory is a local, privately mutable
 * coordination boundary. Wrapper replacement uses a registry-hosted SQLite
 * lock, so a shared or attacker-writable wrapper directory would otherwise
 * permit cross-host races or path substitution outside that lock.
 */
export async function assertLocalPrivateDirectory(
  requestedPath,
  {
    timeoutMs = 60_000,
    label = "AgenC operation",
    deadline: suppliedDeadline,
    allowTrustedStickyLeaf = false,
    onProgress,
  } = {},
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("lock timeoutMs must be a positive safe integer");
  }
  if (suppliedDeadline !== undefined && !Number.isFinite(suppliedDeadline)) {
    throw new TypeError("lock deadline must be finite");
  }
  if (typeof allowTrustedStickyLeaf !== "boolean") {
    throw new TypeError("allowTrustedStickyLeaf must be boolean");
  }
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new TypeError("lock onProgress must be a function");
  }
  const context = {
    deadline: Math.min(
      suppliedDeadline ?? Number.POSITIVE_INFINITY,
      performance.now() + timeoutMs,
    ),
    label,
    timeoutMs,
    onProgress,
  };
  reportProgress(context, "private directory validation started");
  const absolute = resolve(requestedPath);
  throwIfExpired(context, absolute);
  const canonical = await realpath(absolute);
  const ancestors = [];
  for (let current = canonical; ; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) break;
  }
  const currentUid = process.getuid?.();
  const beforeIdentities = new Map();
  for (let index = 0; index < ancestors.length; index += 1) {
    const path = ancestors[index];
    const stats = await lstat(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`agenc: protected path ancestor is not a real directory: ${path}`);
    }
    if (process.platform !== "win32") {
      const leaf = index === 0;
      const trustedOwner = stats.uid === 0n ||
        (currentUid !== undefined && stats.uid === BigInt(currentUid));
      const stickyBoundary = (!leaf || allowTrustedStickyLeaf) &&
        (stats.mode & 0o1000n) !== 0n && trustedOwner;
      if (!trustedOwner || ((stats.mode & 0o022n) !== 0n && !stickyBoundary)) {
        const folder = "'" + path.replaceAll("'", "'\\''") + "'";
        const reason = trustedOwner
          ? `Others can write to this folder and replace protected files. Ask its owner to run chmod go-w -- ${folder}`
          : 'Only you or root may own this folder. Choose a private home with export AGENC_HOME="$HOME/.local/state/agenc-core"';
        throw new Error(
          `agenc: protected directory chain permits untrusted mutation. ${path} belongs to uid ${stats.uid}. ${reason}`,
        );
      }
      if (
        leaf && !stickyBoundary && currentUid !== undefined &&
        stats.uid !== BigInt(currentUid)
      ) {
        throw new Error(`agenc: protected directory is not owned by the current user: ${path}`);
      }
    }
    beforeIdentities.set(path, { dev: stats.dev, ino: stats.ino });
    identityFromStats(stats, path);
  }
  if (process.platform === "win32") {
    reportProgress(context, "Windows ancestor ACL validation started");
    await assertWindowsPathSecurity(
      ancestors.map((path, index) => ({
        path,
        role: index === 0 ? "leafDirectory" : "ancestorDirectory",
      })),
      context,
    );
    reportProgress(context, "Windows ancestor ACL validation complete");
  } else {
    await assertLocalFilesystem(canonical, context);
    if (process.platform === "darwin") {
      for (let index = 0; index < ancestors.length; index += 1) {
        await assertDarwinPathSecurity(
          ancestors[index],
          index === 0 ? "leaf directory" : "ancestor directory",
          context,
        );
      }
    }
  }
  throwIfExpired(context, canonical);
  for (const path of ancestors) {
    const after = await lstat(path, { bigint: true });
    const before = beforeIdentities.get(path);
    if (
      !after.isDirectory() || after.isSymbolicLink() || before === undefined ||
      after.dev !== before.dev || after.ino !== before.ino
    ) {
      throw new Error(`agenc: protected directory identity changed during validation: ${path}`);
    }
  }
  reportProgress(context, "private directory validation complete");
  return canonical;
}

function assertRegularSingleLink(stats, path) {
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`agenc: lock database is not a regular file: ${path}`);
  }
  if (stats.nlink !== 1n) {
    throw new Error(`agenc: lock database must not have hard-link aliases: ${path}`);
  }
}

function identityFromStats(stats, path) {
  if (
    stats.dev === 0n ||
    stats.ino === 0n ||
    stats.ino === -1n ||
    BigInt.asUintN(64, stats.ino) === UNSUPPORTED_FILE_ID_64
  ) {
    throw new Error(`agenc: lock database has no stable filesystem identity: ${path}`);
  }
  return `${stats.dev}:${stats.ino}`;
}

function assertPosixOwnership(stats, path, kind) {
  if (process.platform === "win32") return;
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && stats.uid !== BigInt(currentUid)) {
    throw new Error(`agenc: lock database ${kind} is not owned by the current user: ${path}`);
  }
  if ((stats.mode & 0o022n) !== 0n) {
    throw new Error(`agenc: lock database ${kind} is group/world-writable: ${path}`);
  }
}

/**
 * Validate a regular file and its complete directory chain before a caller
 * trusts its contents. This is intentionally non-mutating: unsafe ownership,
 * mode bits, ACLs, aliases, or identity changes fail closed.
 */
export async function assertLocalPrivateFile(
  requestedPath,
  {
    timeoutMs = 60_000,
    label = "AgenC operation",
    deadline: suppliedDeadline,
    onProgress,
  } = {},
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("lock timeoutMs must be a positive safe integer");
  }
  if (suppliedDeadline !== undefined && !Number.isFinite(suppliedDeadline)) {
    throw new TypeError("lock deadline must be finite");
  }
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new TypeError("lock onProgress must be a function");
  }
  const context = {
    deadline: Math.min(
      suppliedDeadline ?? Number.POSITIVE_INFINITY,
      performance.now() + timeoutMs,
    ),
    label,
    timeoutMs,
    onProgress,
  };
  reportProgress(context, "private file validation started");
  const absolute = resolve(requestedPath);
  const parent = dirname(absolute);
  const canonicalParent = await assertLocalPrivateDirectory(parent, {
    timeoutMs,
    label,
    deadline: context.deadline,
    ...(onProgress === undefined ? {} : { onProgress }),
  });
  if (canonicalParent !== parent) {
    throw new Error(`agenc: protected file parent must use its canonical path: ${parent}`);
  }
  throwIfExpired(context, absolute);
  const before = await lstat(absolute, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
    throw new Error(`agenc: protected file must be a regular single-link file: ${absolute}`);
  }
  identityFromStats(before, absolute);
  if (process.platform !== "win32") {
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && before.uid !== BigInt(currentUid)) {
      throw new Error(`agenc: protected file is not owned by the current user: ${absolute}`);
    }
    if ((before.mode & 0o022n) !== 0n) {
      throw new Error(`agenc: protected file is group/world-writable: ${absolute}`);
    }
  }
  const canonical = await realpath(absolute);
  if (canonical !== absolute) {
    throw new Error(`agenc: protected file must use its canonical path: ${absolute}`);
  }
  if (process.platform === "win32") {
    reportProgress(context, "Windows file ACL validation started");
    await assertWindowsPathSecurity([{ path: canonical, role: "file" }], context);
    reportProgress(context, "Windows file ACL validation complete");
  } else if (process.platform === "darwin") {
    await assertDarwinPathSecurity(canonical, "file", context);
  }
  throwIfExpired(context, canonical);
  const after = await lstat(canonical, { bigint: true });
  if (
    !after.isFile() || after.isSymbolicLink() || after.nlink !== 1n ||
    after.dev !== before.dev || after.ino !== before.ino
  ) {
    throw new Error(`agenc: protected file identity changed during validation: ${canonical}`);
  }
  reportProgress(context, "private file validation complete");
  return canonical;
}

async function prepareLockPath(requestedPath, context) {
  const absolute = resolve(requestedPath);
  reportProgress(context, "lock path preparation started");
  throwIfExpired(context, absolute);
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  reportProgress(context, "lock parent creation complete");
  throwIfExpired(context, absolute);
  const parent = await realpath(dirname(absolute));
  reportProgress(context, "lock parent canonicalization complete");
  throwIfExpired(context, absolute);
  reportProgress(context, "lock parent security validation started");
  const validatedParent = await assertLocalPrivateDirectory(parent, {
    timeoutMs: context.timeoutMs,
    label: context.label,
    deadline: context.deadline,
    ...(context.onProgress === undefined
      ? {}
      : { onProgress: context.onProgress }),
  });
  reportProgress(context, "lock parent security validation complete");
  if (validatedParent !== parent) {
    throw new Error(`agenc: lock database parent must use its canonical path: ${parent}`);
  }
  const parentStats = await lstat(parent, { bigint: true });
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error(`agenc: lock database parent is not a real directory: ${parent}`);
  }
  assertPosixOwnership(parentStats, parent, "parent");

  const path = join(parent, basename(absolute));
  throwIfExpired(context, path);
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  reportProgress(context, "lock database file creation complete");
  throwIfExpired(context, path);
  const pathStats = await lstat(path, { bigint: true });
  assertRegularSingleLink(pathStats, path);
  assertPosixOwnership(pathStats, path, "file");
  const canonical = await realpath(path);
  const stats = await lstat(canonical, { bigint: true });
  assertRegularSingleLink(stats, canonical);
  assertPosixOwnership(stats, canonical, "file");
  if (process.platform !== "win32") {
    await chmod(canonical, 0o600);
    if (process.platform === "darwin") {
      await assertDarwinPathSecurity(canonical, "lock database file", context);
    }
  } else {
    reportProgress(context, "lock database ACL validation started");
    await assertWindowsPathSecurity([
      { path: parent, role: "leafDirectory" },
      { path: canonical, role: "file" },
    ], context);
    reportProgress(context, "lock database ACL validation complete");
  }
  throwIfExpired(context, canonical);
  const securedStats = await lstat(canonical, { bigint: true });
  assertRegularSingleLink(securedStats, canonical);
  assertPosixOwnership(securedStats, canonical, "file");
  return {
    path: canonical,
    parent,
    dev: securedStats.dev,
    ino: securedStats.ino,
    identityKey: identityFromStats(securedStats, canonical),
  };
}

async function revalidatePreparedLock(
  prepared,
  context,
  { validateWindowsAcl = false } = {},
) {
  throwIfExpired(context, prepared.path);
  const parentStats = await lstat(prepared.parent, { bigint: true });
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error(`agenc: lock database parent is no longer a real directory: ${prepared.parent}`);
  }
  assertPosixOwnership(parentStats, prepared.parent, "parent");
  const stats = await lstat(prepared.path, { bigint: true });
  assertRegularSingleLink(stats, prepared.path);
  assertPosixOwnership(stats, prepared.path, "file");
  if (stats.dev !== prepared.dev || stats.ino !== prepared.ino) {
    throw new Error(`agenc: lock database identity changed during acquisition: ${prepared.path}`);
  }
  if (process.platform === "win32" && validateWindowsAcl) {
    await assertWindowsPathSecurity([
      { path: prepared.parent, role: "leafDirectory" },
      { path: prepared.path, role: "file" },
    ], context);
  } else if (process.platform === "darwin") {
    await assertDarwinPathSecurity(prepared.path, "lock database file", context);
  }
  throwIfExpired(context, prepared.path);
}

function pragmaValue(database, pragma) {
  const row = database.prepare(`PRAGMA ${pragma}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
}

function pragmaNumber(database, pragma) {
  const value = pragmaValue(database, pragma);
  return typeof value === "number" ? value : undefined;
}

function pragmaText(database, pragma) {
  const value = pragmaValue(database, pragma);
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

export function configureLocalSqliteLockConnection(database) {
  database.exec("PRAGMA busy_timeout = 0");
  database.exec("PRAGMA trusted_schema = OFF");
  database.exec("PRAGMA synchronous = EXTRA");
  database.enableDefensive(true);
  database.enableLoadExtension(false);
  if (
    pragmaNumber(database, "busy_timeout") !== 0 ||
    pragmaNumber(database, "trusted_schema") !== 0 ||
    pragmaNumber(database, "synchronous") !== 3
  ) {
    throw new Error("agenc: SQLite lock connection hardening did not take effect");
  }
}

function inspectLockDatabase(database, path) {
  const applicationId = pragmaNumber(database, "application_id");
  if (applicationId === 0) {
    const row = database.prepare(
      "SELECT count(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
    ).get();
    if (row?.count !== 0) {
      throw new Error(
        `agenc: refusing to reuse an unrelated SQLite database as a lock: ${path}`,
      );
    }
    return "empty";
  }
  if (applicationId !== LOCK_APPLICATION_ID) {
    throw new Error(`agenc: lock database has an incompatible application id: ${path}`);
  }
  try {
    const schema = database.prepare(
      "SELECT type, sql FROM sqlite_schema WHERE name = 'agenc_local_process_lock'",
    ).get();
    const objects = database.prepare(
      "SELECT count(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
    ).get();
    const rows = database.prepare(
      "SELECT singleton, format_version FROM agenc_local_process_lock",
    ).all();
    const normalizedSchema = typeof schema?.sql === "string"
      ? schema.sql.replace(/\s+/g, " ").trim()
      : undefined;
    if (
      schema?.type !== "table" ||
      normalizedSchema !==
        "CREATE TABLE agenc_local_process_lock ( singleton INTEGER PRIMARY KEY CHECK (singleton = 1), format_version INTEGER NOT NULL ) STRICT" ||
      objects?.count !== 1 ||
      rows.length !== 1 ||
      rows[0]?.singleton !== 1 ||
      rows[0]?.format_version !== LOCK_FORMAT_VERSION
    ) {
      throw new Error("invalid sentinel schema");
    }
  } catch (error) {
    throw new Error(`agenc: lock database has an incompatible format: ${path}`, {
      cause: error,
    });
  }
  return "valid";
}

function busyTransitionError(path, mode) {
  return Object.assign(
    new Error(`agenc: SQLite lock journal mode remained ${mode ?? "unknown"}: ${path}`),
    { errcode: SQLITE_BUSY },
  );
}

function beginAndValidateLock(database, path, context) {
  for (let phase = 0; phase < 8; phase += 1) {
    reportProgress(context, "SQLite transaction begin started");
    database.exec("BEGIN IMMEDIATE");
    reportProgress(context, "SQLite transaction begin complete");
    reportProgress(context, "SQLite lock database inspection started");
    const state = inspectLockDatabase(database, path);
    reportProgress(context, "SQLite lock database inspection complete");
    reportProgress(context, "SQLite journal mode inspection started");
    const journalMode = pragmaText(database, "journal_mode");
    reportProgress(context, "SQLite journal mode inspection complete");
    if (journalMode !== "delete") {
      reportProgress(context, "SQLite journal mode reset started");
      database.exec("ROLLBACK");
      const selected = pragmaText(database, "journal_mode=DELETE");
      if (selected !== "delete") throw busyTransitionError(path, selected);
      reportProgress(context, "SQLite journal mode reset complete");
      continue;
    }
    if (state === "empty") {
      reportProgress(context, "SQLite lock database initialization started");
      database.exec(`
        PRAGMA application_id = ${LOCK_APPLICATION_ID};
        CREATE TABLE agenc_local_process_lock (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          format_version INTEGER NOT NULL
        ) STRICT;
        INSERT INTO agenc_local_process_lock (singleton, format_version)
        VALUES (1, ${LOCK_FORMAT_VERSION});
        COMMIT;
      `);
      reportProgress(context, "SQLite lock database initialization complete");
      continue;
    }
    return;
  }
  throw new Error(`agenc: lock database initialization did not converge: ${path}`);
}

function closeDatabase(database) {
  if (!database?.isOpen) return;
  const errors = [];
  try {
    if (database.isTransaction) database.exec("ROLLBACK");
  } catch (error) {
    errors.push(error);
  }
  try {
    database.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "agenc: failed to close a local process lock database");
  }
}

export function isSqliteBusyError(error) {
  return typeof error?.errcode === "number" &&
    (error.errcode & 0xff) === SQLITE_BUSY;
}

async function waitForBusyRetry(context, path, attempt, cause) {
  const remaining = remainingMilliseconds(context);
  if (remaining <= 0) throw timeoutError(context, path, cause);
  const exponentialCap = Math.min(MAX_BUSY_RETRY_MS, 2 ** Math.min(attempt, 6));
  const jitter = Math.max(1, Math.floor(Math.random() * (exponentialCap + 1)));
  const waitMs = Math.min(remaining, jitter);
  const signal = context.retryWakeSignal;
  if (signal === undefined || context.retryWakeConsumed) {
    await delay(waitMs);
  } else {
    // A hint only shortens one sleep. The next attempt must still validate
    // the path and acquire the SQLite transaction against the same deadline.
    let timer;
    let wake;
    try {
      await new Promise((resolve) => {
        wake = () => {
          context.retryWakeConsumed = true;
          resolve();
        };
        timer = setTimeout(resolve, waitMs);
        signal.addEventListener("abort", wake, { once: true });
        // Covers readiness before subscription as well as before acquisition.
        if (signal.aborted) wake();
        reportProgress(context, "SQLite busy retry wait started");
      });
    } finally {
      clearTimeout(timer);
      if (wake !== undefined) signal.removeEventListener("abort", wake);
    }
  }
  throwIfExpired(context, path, cause);
}

async function acquireSqliteDatabase(DatabaseSync, prepared, context) {
  let attempt = 0;
  let lastBusy;
  while (true) {
    throwIfExpired(context, prepared.path, lastBusy);
    reportProgress(context, "SQLite pre-open lock validation started");
    await revalidatePreparedLock(prepared, context, {
      // The creation path already validated the complete ancestor chain and
      // the exact parent/file ACLs. Revalidate ACLs after contention because
      // another holder and an unbounded interval have crossed this attempt.
      validateWindowsAcl: attempt > 0,
    });
    reportProgress(context, "SQLite pre-open lock validation complete");
    let database;
    try {
      reportProgress(context, "SQLite database open started");
      database = new DatabaseSync(prepared.path, {
        allowExtension: false,
        timeout: 0,
      });
      reportProgress(context, "SQLite database open complete");
      reportProgress(context, "SQLite connection hardening started");
      configureLocalSqliteLockConnection(database);
      reportProgress(context, "SQLite connection hardening complete");
      reportProgress(context, "SQLite post-open lock validation started");
      await revalidatePreparedLock(prepared, context);
      reportProgress(context, "SQLite post-open lock validation complete");
      beginAndValidateLock(database, prepared.path, context);
      throwIfExpired(context, prepared.path, lastBusy);
      return database;
    } catch (error) {
      const cleanupErrors = [];
      if (database !== undefined) {
        try {
          closeDatabase(database);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          `agenc: lock attempt and cleanup both failed for ${prepared.path}`,
        );
      }
      if (!isSqliteBusyError(error)) throw error;
      lastBusy = error;
      attempt += 1;
      await waitForBusyRetry(context, prepared.path, attempt, lastBusy);
    }
  }
}

function releaseAcquired(acquired, label) {
  const errors = [];
  for (const item of acquired.toReversed()) {
    try {
      closeDatabase(item.database);
    } catch (error) {
      errors.push(error);
    }
    if ((!item.database || !item.database.isOpen) && !item.inProcessReleased) {
      try {
        item.releaseInProcess();
        item.inProcessReleased = true;
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `agenc: ${label} lock release failed`);
  }
}

export async function acquireLocalSqliteLocks(
  requestedPaths,
  {
    timeoutMs = 60_000,
    label = "AgenC operation",
    deadline: suppliedDeadline,
    onProgress,
    retryWakeSignal,
  } = {},
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("lock timeoutMs must be a positive safe integer");
  }
  if (suppliedDeadline !== undefined && !Number.isFinite(suppliedDeadline)) {
    throw new TypeError("lock deadline must be finite");
  }
  if (!Array.isArray(requestedPaths)) {
    throw new TypeError("lock paths must be an array");
  }
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new TypeError("lock onProgress must be a function");
  }
  if (retryWakeSignal !== undefined && !(retryWakeSignal instanceof AbortSignal)) {
    throw new TypeError("lock retryWakeSignal must be an AbortSignal");
  }
  if (requestedPaths.length === 0) return () => {};

  const startedAt = performance.now();
  const context = {
    deadline: Math.min(
      suppliedDeadline ?? Number.POSITIVE_INFINITY,
      startedAt + timeoutMs,
    ),
    label,
    timeoutMs,
    onProgress,
    retryWakeSignal,
    retryWakeConsumed: false,
  };
  const firstDisplayPath = resolve(requestedPaths[0]);
  throwIfExpired(context, firstDisplayPath);

  const preparedByIdentity = new Map();
  for (const requestedPath of requestedPaths) {
    throwIfExpired(context, resolve(requestedPath));
    const prepared = await prepareLockPath(requestedPath, context);
    preparedByIdentity.set(prepared.identityKey, prepared);
  }
  reportProgress(context, "lock path preparation complete");
  const preparedLocks = [...preparedByIdentity.values()].sort((left, right) =>
    left.identityKey < right.identityKey ? -1 : left.identityKey > right.identityKey ? 1 : 0);
  const pendingLocal = [];
  const acquired = [];
  let currentPath = preparedLocks[0]?.path ?? firstDisplayPath;
  try {
    for (const prepared of preparedLocks) {
      currentPath = prepared.path;
      const release = await acquireInProcessLock(prepared, context);
      pendingLocal.push({ prepared, release });
    }
    reportProgress(context, "in-process lock acquisition complete");
    throwIfExpired(context, currentPath);
    reportProgress(context, "SQLite module import started");
    const { DatabaseSync } = await import("node:sqlite");
    reportProgress(context, "SQLite module import complete");
    throwIfExpired(context, currentPath);
    for (const { prepared, release } of pendingLocal) {
      currentPath = prepared.path;
      const item = {
        database: undefined,
        releaseInProcess: release,
        inProcessReleased: false,
      };
      acquired.push(item);
      reportProgress(context, "SQLite transaction acquisition started");
      item.database = await acquireSqliteDatabase(DatabaseSync, prepared, context);
      reportProgress(context, "SQLite transaction acquisition complete");
    }
  } catch (error) {
    const cleanupErrors = [];
    try {
      releaseAcquired(acquired, label);
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    for (const { release } of pendingLocal.slice(acquired.length).toReversed()) {
      try {
        release();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    const formatted = isSqliteBusyError(error)
      ? timeoutError(context, currentPath, error)
      : error;
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [formatted, ...cleanupErrors],
        `agenc: ${label} lock acquisition and rollback both failed`,
      );
    }
    throw formatted;
  }

  let released = false;
  return () => {
    if (released) return;
    releaseAcquired(acquired, label);
    released = acquired.every((item) => item.inProcessReleased);
  };
}

export async function acquireLocalSqliteLock(path, options) {
  return acquireLocalSqliteLocks([path], options);
}
