import { requireLocalService } from "../../utils/pipe-session.js";
/**
 * Sandbox manager command transformation.
 *
 * Platform selection and argv construction for AgenC's sandbox engine data
 * model. The returned request is ready for the platform launcher that later
 * items wire into process execution.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import {
  SandboxTransformError,
  canWritePathWithCwd,
  getPlatformSandbox,
  getWritableRootsWithCwd,
  hasFullDiskReadAccess,
  hasFullDiskWriteAccess,
  networkPolicyEnabled,
  permissionProfileToRuntimePermissions,
  restrictedFileSystemPolicy,
  resolvePermissionPath,
  type FileSystemSandboxPolicy,
  type FileSystemSandboxEntry,
  type NetworkSandboxPolicy,
  type PermissionProfile,
  type SandboxExecRequest,
  type SandboxTransformRequest,
  type SandboxType,
  type SandboxablePreference,
  type WindowsSandboxLevel,
} from "./index.js";
import {
  effectivePermissionProfile,
  shouldRequirePlatformSandbox,
} from "./policy-transforms.js";
import {
  allowNetworkForProxy,
  createLinuxSandboxCommandArgsForPermissionProfile,
} from "./landlock.js";
import {
  chromiumBundleIdentifier,
  createSeatbeltCommandArgs,
  darwinUserTempDir,
  macosHostCommand,
} from "./seatbelt.js";
import { isWsl1 } from "./bwrap.js";
import {
  NETWORK_DISABLED,
  NETWORK_ENABLED,
  newDangerFullAccessPolicy,
  newExternalSandboxPolicy,
  newReadOnlyPolicy,
  newWorkspaceWritePolicy,
  type SandboxPolicy as CompatibilitySandboxPolicy,
} from "../../permissions/sandbox.js";
import { bundledNodeLibraries, sanitizeSandboxLauncherEnvironment } from "../launcher-environment.js";
import { readBoundReadOnlyCwdCapability } from "../bound-readonly-cwd.js";
import { narrowBoundReadOnlyProfile } from "./bound-readonly-profile.js";

export class SandboxManager {
  selectInitial(options: {
    readonly fileSystemPolicy: FileSystemSandboxPolicy;
    readonly networkPolicy: NetworkSandboxPolicy;
    readonly preference: SandboxablePreference;
    readonly windowsSandboxLevel: WindowsSandboxLevel;
    readonly hasManagedNetworkRequirements: boolean;
    readonly platform?: NodeJS.Platform;
  }): SandboxType {
    switch (options.preference) {
      case "forbid":
        return "none";
      case "require":
        return getPlatformSandbox({
          platform: options.platform,
          windowsSandboxEnabled: options.windowsSandboxLevel !== "disabled",
        }) ?? "none";
      case "auto":
        return shouldRequirePlatformSandbox(
          options.fileSystemPolicy,
          options.networkPolicy,
          options.hasManagedNetworkRequirements,
        )
          ? getPlatformSandbox({
              platform: options.platform,
              windowsSandboxEnabled: options.windowsSandboxLevel !== "disabled",
            }) ?? "none"
          : "none";
    }
  }

  transform(request: SandboxTransformRequest): SandboxExecRequest {
    const effectiveProfile = effectivePermissionProfile(
      request.permissions,
      request.command.additionalPermissions,
    );
    const { fileSystem, network } =
      permissionProfileToRuntimePermissions(effectiveProfile);
    const argv = [request.command.program, ...request.command.args];
    const platform = request.platform ?? process.platform;

    let command: readonly string[];
    let arg0: string | undefined;
    let appliedPermissionProfile = effectiveProfile;
    let appliedFileSystemPolicy = fileSystem;
    switch (request.sandbox) {
      case "none":
        // Outside AgenC's sandbox a command on macOS still opens no window or
        // dialog and starts nothing outside it. The Browser tool's Chromium
        // needs the window server, and confines its own pages.
        command = request.chromiumBrowser === true ? argv : [...macosHostCommand(argv, platform)];
        break;
      case "macos_seatbelt":
        if (platform !== "darwin") {
          throw new SandboxTransformError(
            "seatbelt_unavailable",
            "seatbelt sandbox is only available on macOS",
          );
        }
        command = [
          "/usr/bin/sandbox-exec",
          ...createSeatbeltCommandArgs({
            command: argv,
            fileSystemSandboxPolicy: fileSystem,
            networkSandboxPolicy: network,
            sandboxPolicyCwd: request.sandboxPolicyCwd,
            sessionTempRoot: request.sessionTempRoot,
            enforceManagedNetwork: request.enforceManagedNetwork,
            network: request.network,
            extraAllowUnixSockets: [],
            ...(request.allowGpu === true ? { allowGpu: true } : {}),
            ...(request.chromiumBrowser === true
              ? {
                  chromiumBrowser: {
                    bundleIdentifier: chromiumBundleIdentifier(request.command.program),
                    userTempDir: darwinUserTempDir(platform),
                  },
                }
              : {}),
          }),
        ];
        break;
      case "linux_seccomp": {
        if (!request.agencLinuxSandboxExe) {
          throw new SandboxTransformError(
            "missing_linux_sandbox_executable",
            "missing agenc-linux-sandbox executable path",
          );
        }
        const allowProxyNetwork = allowNetworkForProxy(
          request.enforceManagedNetwork,
        );
        if (allowProxyNetwork) requireLocalService("The managed sandbox proxy", "local sockets and a port");
        const inheritedReadOnlyCwd =
          request.command.cwdBinding === "inherited_readonly";
        if (inheritedReadOnlyCwd && request.command.cwd !== ".") {
          throw new SandboxTransformError(
            "invalid_inherited_cwd",
            "inherited read-only cwd requires command cwd to be exactly '.'",
          );
        }
        const boundReadOnlyCwd = inheritedReadOnlyCwd && !hasFullDiskReadAccess(fileSystem)
          ? readBoundReadOnlyCwdCapability(request.command.cwdCapability)
          : undefined;
        if (boundReadOnlyCwd !== undefined && (networkPolicyEnabled(network) || allowProxyNetwork)) {
          throw new Error("narrow inherited cwd requires a network-disabled search child");
        }
        const linuxPermissionProfile: PermissionProfile = boundReadOnlyCwd !== undefined
          ? narrowBoundReadOnlyProfile(effectiveProfile, boundReadOnlyCwd, request.sandboxPolicyCwd, request.sessionTempRoot)
          : inheritedReadOnlyCwd
          ? {
              ...effectiveProfile,
              fileSystem: restrictedFileSystemPolicy(
                [
                  {
                    path: { kind: "special", value: { kind: "root" } },
                    access: "read",
                  },
                ],
                { includePlatformDefaults: true },
              ),
            }
          : effectiveProfile;
        appliedPermissionProfile = linuxPermissionProfile;
        appliedFileSystemPolicy = linuxPermissionProfile.fileSystem;
        ensureLinuxBubblewrapIsSupported({
          fileSystemPolicy: fileSystem,
          allowProxyNetwork,
          isWsl1:
            platform === "linux" ? request.isWsl1 ?? isWsl1() : false,
        });
        const nodeExecutable = trustedNodeExecutable();
        if (
          canWritePathWithCwd(
            fileSystem,
            nodeExecutable,
            request.sandboxPolicyCwd,
            request.sessionTempRoot,
          )
        ) {
          throw new SandboxTransformError(
            "writable_linux_sandbox_launcher",
            "the Node executable used to launch the Linux sandbox is writable by the command permission profile",
          );
        }
        if (
          canWritePathWithCwd(
            fileSystem,
            request.agencLinuxSandboxExe,
            request.sandboxPolicyCwd,
            request.sessionTempRoot,
          )
        ) {
          throw new SandboxTransformError(
            "writable_linux_sandbox_helper",
            "the Linux sandbox helper is writable by the command permission profile",
          );
        }
        command = [
          nodeExecutable,
          request.agencLinuxSandboxExe,
          ...createLinuxSandboxCommandArgsForPermissionProfile(
            argv,
            request.command.cwd,
            linuxPermissionProfile,
            request.sandboxPolicyCwd,
            allowProxyNetwork,
            request.sessionTempRoot,
            inheritedReadOnlyCwd,
            boundReadOnlyCwd,
            request.network?.allowLocalBinding === true && !inheritedReadOnlyCwd,
          ),
        ];
        // A normal argv0 avoids commandExec's PTY argv0 compatibility wrapper,
        // eliminating a second pre-sandbox Node process.
        arg0 = path.basename(nodeExecutable);
        break;
      }
      case "windows_restricted_token":
        throw new SandboxTransformError(
          "windows_restricted_token_unimplemented",
          "windows restricted token sandbox is not implemented; refusing to run unsandboxed",
        );
    }

    return {
      command,
      cwd: request.command.cwd,
      env: request.sandbox === "none"
        ? request.command.env
        : {
            ...sanitizeSandboxLauncherEnvironment(request.command.env),
            ...(request.sandbox === "linux_seccomp" ? bundledNodeLibraries(command[0]) : {}),
          },
      ...(request.network !== undefined ? { network: request.network } : {}),
      sandbox: request.sandbox,
      windowsSandboxLevel: request.windowsSandboxLevel,
      windowsSandboxPrivateDesktop: request.windowsSandboxPrivateDesktop,
      permissionProfile: appliedPermissionProfile,
      fileSystemSandboxPolicy: appliedFileSystemPolicy,
      networkSandboxPolicy: network,
      ...(arg0 !== undefined ? { arg0 } : {}),
    };
  }
}

export function compatibilitySandboxPolicyForPermissionProfile(
  permissions: PermissionProfile,
  fileSystemPolicy: FileSystemSandboxPolicy,
  networkPolicy: NetworkSandboxPolicy,
  cwd: string,
  sessionTempRoot: string,
): CompatibilitySandboxPolicy {
  return permissionProfileToCompatibilitySandboxPolicy(
    permissions,
    cwd,
    sessionTempRoot,
  ) ??
    compatibilityWorkspaceWritePolicy(
      fileSystemPolicy,
      networkPolicy,
      cwd,
      sessionTempRoot,
      true,
    );
}

/**
 * The kind of the policy compatibilitySandboxPolicyForPermissionProfile
 * returns, from the same inputs, without scanning the writable roots for
 * nested repositories: the kind never depends on a carve-out. Every other part
 * of the computation runs as there, so an error it raises is raised here too.
 * Only the kind leaves this function, so no caller can read a policy that is
 * missing the nested repositories' surfaces.
 */
export function compatibilitySandboxPolicyKindForPermissionProfile(
  permissions: PermissionProfile,
  fileSystemPolicy: FileSystemSandboxPolicy,
  networkPolicy: NetworkSandboxPolicy,
  cwd: string,
  sessionTempRoot: string,
): CompatibilitySandboxPolicy["kind"] {
  return (permissionProfileToCompatibilitySandboxPolicy(
    permissions,
    cwd,
    sessionTempRoot,
  ) ??
    compatibilityWorkspaceWritePolicy(
      fileSystemPolicy,
      networkPolicy,
      cwd,
      sessionTempRoot,
      false,
    )).kind;
}

function permissionProfileToCompatibilitySandboxPolicy(
  permissions: PermissionProfile,
  cwd: string,
  sessionTempRoot: string,
): CompatibilitySandboxPolicy | null {
  const { fileSystem, network } = permissionProfileToRuntimePermissions(permissions);
  const networkAccess = networkPolicyEnabled(network)
    ? NETWORK_ENABLED
    : NETWORK_DISABLED;

  switch (fileSystem.kind) {
    case "external_sandbox":
      return newExternalSandboxPolicy(networkAccess);
    case "unrestricted":
      return networkPolicyEnabled(network)
        ? newDangerFullAccessPolicy()
        : newExternalSandboxPolicy(NETWORK_DISABLED);
    case "restricted":
      break;
  }

  if (hasFullDiskWriteAccess(fileSystem)) {
    return networkPolicyEnabled(network)
      ? newDangerFullAccessPolicy()
      : newExternalSandboxPolicy(NETWORK_DISABLED);
  }

  const hasWriteEntries = fileSystem.entries.some((entry) => entry.access === "write");
  const hasNarrowingEntries = fileSystem.entries.some((entry) => entry.access !== "write");
  if (hasWriteEntries && hasNarrowingEntries) return null;

  const writableProjection = projectRestrictedWrites(
    fileSystem.entries,
    cwd,
    sessionTempRoot,
  );
  if (writableProjection === null) return null;
  if (writableProjection.workspaceRootWritable) {
    return newWorkspaceWritePolicy({
      writable_roots: writableProjection.writableRoots.map((root) => ({
        root,
        read_only_subpaths: [],
      })),
      network: networkAccess,
      exclude_tmpdir_env_var: !writableProjection.tmpdirWritable,
      exclude_slash_tmp: !writableProjection.slashTmpWritable,
    });
  }

  if (
    writableProjection.writableRoots.length > 0 ||
    writableProjection.tmpdirWritable ||
    writableProjection.slashTmpWritable
  ) {
    return null;
  }

  return newReadOnlyPolicy({ network: networkAccess });
}

function projectRestrictedWrites(
  entries: readonly FileSystemSandboxEntry[],
  cwd: string,
  sessionTempRoot: string,
): {
  readonly workspaceRootWritable: boolean;
  readonly writableRoots: readonly string[];
  readonly tmpdirWritable: boolean;
  readonly slashTmpWritable: boolean;
} | null {
  let workspaceRootWritable = false;
  let tmpdirWritable = false;
  let slashTmpWritable = false;
  const writableRoots = new Set<string>();
  const normalizedCwd = path.resolve(cwd);

  for (const entry of entries) {
    if (entry.access !== "write") continue;
    if (entry.path.kind === "glob") continue;
    if (entry.path.kind === "special") {
      switch (entry.path.value.kind) {
        case "root":
          return null;
        case "project_roots":
          if (entry.path.value.subpath === undefined) {
            workspaceRootWritable = true;
            continue;
          }
          break;
        case "tmpdir":
          tmpdirWritable = true;
          continue;
        case "slash_tmp":
          slashTmpWritable = true;
          continue;
        case "minimal":
        case "unknown":
          continue;
      }
    }
    const resolved = resolvePermissionPath(entry.path, cwd, sessionTempRoot);
    if (resolved === null) continue;
    if (path.resolve(resolved) === normalizedCwd) {
      workspaceRootWritable = true;
    } else {
      writableRoots.add(resolved);
    }
  }

  return {
    workspaceRootWritable,
    writableRoots: [...writableRoots],
    tmpdirWritable,
    slashTmpWritable,
  };
}

function compatibilityWorkspaceWritePolicy(
  fileSystemPolicy: FileSystemSandboxPolicy,
  networkPolicy: NetworkSandboxPolicy,
  cwd: string,
  sessionTempRoot: string,
  nestedRepositoryScan: boolean,
): CompatibilitySandboxPolicy {
  const writableRoots = getWritableRootsWithCwd(
    fileSystemPolicy,
    cwd,
    sessionTempRoot,
    { nestedRepositoryScan },
  );
  const tmpdir = sessionTempRoot;
  const tmpdirWritable =
    path.isAbsolute(tmpdir) &&
    canWritePathWithCwd(fileSystemPolicy, tmpdir, cwd, sessionTempRoot);
  const slashTmpWritable =
    path.sep === "/" &&
    canWritePathWithCwd(fileSystemPolicy, "/tmp", cwd, sessionTempRoot);

  return newWorkspaceWritePolicy({
    writable_roots: writableRoots.map((root) => ({
      root: root.root,
      read_only_subpaths: root.readOnlySubpaths,
    })),
    network: networkPolicyEnabled(networkPolicy)
      ? NETWORK_ENABLED
      : NETWORK_DISABLED,
    exclude_tmpdir_env_var: !tmpdirWritable,
    exclude_slash_tmp: !slashTmpWritable,
  });
}

function ensureLinuxBubblewrapIsSupported(options: {
  readonly fileSystemPolicy: FileSystemSandboxPolicy;
  readonly allowProxyNetwork: boolean;
  readonly isWsl1: boolean;
}): void {
  const requiresBubblewrap =
    !hasFullDiskWriteAccess(options.fileSystemPolicy) ||
    options.allowProxyNetwork;
  if (options.isWsl1 && requiresBubblewrap) {
    throw new SandboxTransformError(
      "wsl1_unsupported_for_bubblewrap",
      "AgenC's Linux sandbox uses bubblewrap, which is not supported on WSL1",
    );
  }
}

function trustedNodeExecutable(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return path.resolve(process.execPath);
  }
}
