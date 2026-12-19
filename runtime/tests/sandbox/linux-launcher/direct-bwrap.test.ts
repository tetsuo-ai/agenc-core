import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareBoundReadOnlyBwrapLaunch } from "../../../src/sandbox/linux-launcher/bound-bwrap.js";
import { prepareSessionBwrapPlan, consumeDirectBwrapPlan, prepareDirectBwrapPlan, prepareDirectBwrapV3Plan, type PreparedDirectBwrap } from "../../../src/sandbox/linux-launcher/direct-bwrap.js";
import * as platform from "../../../src/sandbox/linux-launcher/direct-bwrap-platform.js";
import * as legacy from "../../../src/sandbox/linux-launcher/linux-run-main.js";
import * as launcher from "../../../src/sandbox/linux-launcher/launcher.js";
import * as proc from "../../../src/sandbox/linux-launcher/proc-probe.js";
import { createNetworkSeccompProgram } from "../../../src/sandbox/linux-launcher/landlock.js";
import { prepareLinuxSandboxProbeHint } from "../../../src/sandbox/linux-launcher/probe-cache.js";

const runtime = fileURLToPath(new URL("../../../", import.meta.url));
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "direct-bwrap-plan-")); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(network = "disabled") {
  const cwd = path.join(root, "work"), temp = path.join(root, "temp");
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(temp, { recursive: true });
  // A non-git workspace: .agenc/.agents are whole-directory read-only binds
  // (zero protected-create targets), so the immutable direct path applies. A
  // narrowed .git is covered separately ("declines the direct path for a
  // narrowed .git workspace"): its missing hooks/config/pointer carve-outs are
  // watched by the created-path monitor, which the per-command launcher runs,
  // so git workspaces deliberately use the non-direct launcher.
  for (const name of [".agenc", ".agents"]) fs.mkdirSync(path.join(cwd, name), { recursive: true });
  const profile = { fileSystem: { kind: "restricted", entries: [
    { path: { kind: "special", value: { kind: "root" } }, access: "read" },
    { path: { kind: "path", path: cwd }, access: "write" },
  ], includePlatformDefaults: true }, network };
  const args = [path.join(runtime, "bin/agenc-linux-sandbox"), "--sandbox-policy-cwd", cwd,
    "--command-cwd", cwd, "--permission-profile", JSON.stringify(profile), "--session-temp-root", temp,
    "--", "/bin/bash", "-c", "printf once"];
  vi.spyOn(launcher, "preferredBubblewrapLauncher").mockReturnValue({ program: process.execPath, supportsArgv0: true });
  vi.spyOn(proc, "runProcMountProbe").mockReturnValue({ status: 0 } as ReturnType<typeof proc.runProcMountProbe>);
  return { program: process.execPath, args, cwd, env: { PATH: "/usr/bin:/bin" }, temp };
}

function decode(payload: Buffer) {
  const maps = payload.readUInt32BE(20), argc = payload.readUInt32BE(8), envc = payload.readUInt32BE(12);
  const bpfLength = maps === 1 ? payload.readUInt32BE(40) : 0;
  const strings = payload.subarray(28 + maps * 16, payload.length - 1 - bpfLength).toString().split("\0").slice(0, -1);
  return { program: strings[0], args: strings.slice(2, argc + 1),
    env: Object.fromEntries(strings.slice(argc + 1, argc + 1 + envc).map(item => {
      const separator = item.indexOf("="); return [item.slice(0, separator), item.slice(separator + 1)];
    })), bpf: payload.subarray(payload.length - 1 - bpfLength, -1), owner: payload.readUInt32BE(24) };
}

describe.runIf(process.platform === "linux")("guarded immutable direct bwrap planning", () => {
  it.each(["direct", "session", "bound"])("keeps private Node libraries out of the %s plan", kind => {
    const original = process.execPath;
    const node = path.join(root, ".agenc-node/bin/node");
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.symlinkSync(original, node);
    process.execPath = node;
    try {
      const f = fixture();
      vi.spyOn(launcher, "findSystemBubblewrapInPath").mockReturnValue(original);
      vi.spyOn(launcher, "probeBubblewrapCapabilities").mockReturnValue({ supportsArgv0: true, supportsBindFd: true });
      const planEnv = (extra: Record<string, string>) => {
        const env = { ...f.env, ...extra };
        if (kind === "bound") {
          const args = [f.args[0]!, "--inherited-readonly-command-cwd", ...f.args.slice(5)];
          return prepareBoundReadOnlyBwrapLaunch({ program: node, args, directory: f.cwd, env })?.launch.env;
        }
        const prepared = (kind === "session" ? prepareSessionBwrapPlan : prepareDirectBwrapV3Plan)({ ...f, env, monitorProtectedCreates: true });
        if (!prepared) return undefined;
        const plan = consumeDirectBwrapPlan(prepared);
        try { return kind === "session" ? plan.sessionSandbox?.env : decode(plan.payload).env; }
        finally { plan.dispose(); }
      };
      const lib = path.join(root, ".agenc-node/lib");
      const clean = planEnv({});
      expect(clean).toEqual({ ...f.env, AGENC_LINUX_SANDBOX_ACTIVE: "1" });
      expect(planEnv({ LD_LIBRARY_PATH: lib })).toEqual(clean);
      expect(planEnv({ LD_LIBRARY_PATH: lib + ":/other" })).toBeUndefined();
      expect(planEnv({ LD_LIBRARY_PATH: lib, LD_PRELOAD: "/other" })).toBeUndefined();
      expect(planEnv({ LD_LIBRARY_PATH: lib, GCONV_PATH: "/other" })).toBeUndefined();
    } finally { process.execPath = original; }
  });

  it.each([true, false])("keeps the private library out of bubblewrap on the Node route (native %s)", async native => {
    const f = fixture();
    const original = process.execPath;
    const library = path.join(root, ".agenc-node/lib");
    fs.mkdirSync(library, { recursive: true });
    const node = path.join(root, ".agenc-node/bin/node");
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.symlinkSync(original, node);
    process.execPath = node;
    try {
      const spawn = vi.spyOn(launcher, "spawnBubblewrap").mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
        queueMicrotask(() => child.emit("exit", 0, null));
        return { child: child as never, cleanup() {} };
      });
      expect(await legacy.runLinuxSandboxMain(f.args.slice(1), {
        env: { ...f.env, LD_LIBRARY_PATH: library }, isNativeExecutable: () => native,
        selfCommand: [node, path.join(runtime, "dist/sandbox/linux-launcher/main.js")],
        preferredLauncher: () => ({ program: original, supportsArgv0: true }),
      })).toBe(0);
      const call = spawn.mock.calls.at(-1)!;
      expect(call[2].env).not.toHaveProperty("LD_LIBRARY_PATH");
      if (native) expect(call[1]).not.toContain(library);
      else {
        expect(call[1].slice(0, 3)).toEqual(["--setenv", "LD_LIBRARY_PATH", library]);
        expect(call[1].some((arg, i) => arg === "--ro-bind" && call[1][i + 1] === library)).toBe(true);
      }
    } finally { process.execPath = original; }
  });

  it("keeps local-only BPF and network isolation in the direct launcher", () => {
    const f = fixture();
    f.args.splice(1, 0, "--allow-local-binding");
    const prepared = prepareDirectBwrapPlan(f);
    expect(prepared).toBeDefined();
    const plan = consumeDirectBwrapPlan(prepared!);
    try {
      const decoded = decode(plan.payload);
      expect(decoded.args).toContain("--unshare-net");
      expect(decoded.bpf).toEqual(createNetworkSeccompProgram("local-only"));
    } finally { plan.dispose(); }
  });
  it("prepares V3 against the packaged reserved artifact without changing task policy or BPF", () => {
    const f = fixture();
    const legacy = consumeDirectBwrapPlan(prepareDirectBwrapPlan(f)!);
    const plan = prepareDirectBwrapV3Plan(f);
    expect(plan).toBeDefined();
    const v3 = consumeDirectBwrapPlan(plan!);
    try {
      expect(v3.payload.subarray(0, 4).toString()).toBe("AGB3");
      expect(v3.payload.subarray(4)).toEqual(legacy.payload.subarray(4));
      expect(v3.namespaceInitArtifact).toBe(path.join(runtime, "dist/agenc-namespace-init-entry"));
      expect(v3.isCurrent()).toBe(true);
      expect(decode(v3.payload).args).not.toContain("--ro-bind-data");
      expect(decode(v3.payload).args).not.toContain("--as-pid-1");
    } finally { legacy.dispose(); v3.dispose(); }
  });

  it("declines V3 before creating a BPF source when private proc is unavailable", () => {
    const f = fixture();
    vi.mocked(proc.runProcMountProbe).mockReturnValue({ status: 1,
      stderr: "bwrap: can't mount new procfs" } as ReturnType<typeof proc.runProcMountProbe>);
    expect(prepareDirectBwrapV3Plan(f)).toBeUndefined();
    expect(fs.readdirSync(f.temp)).toEqual([]);
    const legacy = prepareDirectBwrapPlan(f);
    expect(legacy).toBeDefined();
    consumeDirectBwrapPlan(legacy!).dispose();
  });

  function withPreparedProbe() {
    const f = fixture();
    vi.spyOn(launcher, "findSystemBubblewrapInPath").mockReturnValue(process.execPath);
    vi.spyOn(launcher, "probeBubblewrapCapabilities").mockReturnValue({ supportsArgv0: true, supportsBindFd: true });
    const prepared = prepareLinuxSandboxProbeHint(f.args, f.cwd, f.env)!;
    expect(prepared).toBeDefined();
    return { f, prepared };
  }

  it.each([
    { name: "V2", prepare: prepareDirectBwrapPlan },
    { name: "V3", prepare: prepareDirectBwrapV3Plan },
  ])("reuses only this launch's proc evidence and keeps the full $name payload identical", ({ prepare }) => {
    const { f, prepared } = withPreparedProbe();
    const probeArgs = vi.spyOn(proc, "createProcMountProbeArgs");
    const original = consumeDirectBwrapPlan(prepare(f)!);
    expect(probeArgs).toHaveBeenCalledTimes(1);
    const optimized = consumeDirectBwrapPlan(prepare({ ...f, args: prepared.args })!);
    try {
      expect(probeArgs).toHaveBeenCalledTimes(1);
      expect(optimized.payload).toEqual(original.payload);
      expect(decode(optimized.payload).args).toContain("--proc");
      expect(fs.readFileSync(optimized.sourceFd!)).toEqual(decode(original.payload).bpf);
      const again = consumeDirectBwrapPlan(prepare({ ...f, args: prepared.args })!);
      try { expect(probeArgs).toHaveBeenCalledTimes(2); } finally { again.dispose(); }
    } finally { original.dispose(); optimized.dispose(); }
  });

  it.each(["copy", "command", "policy", "context", "invalidate"])(
    "rebuilds probe arguments when prepared evidence does not match: %s", reason => {
      const { f, prepared } = withPreparedProbe();
      let args = prepared.args;
      let env = f.env;
      if (reason === "copy") args = [...args];
      if (reason === "command") (args as string[])[args.length - 1] = "printf different";
      if (reason === "policy") {
        const index = args.indexOf("--permission-profile") + 1;
        const profile = JSON.parse(args[index]!);
        profile.network = "enabled";
        (args as string[])[index] = JSON.stringify(profile);
      }
      if (reason === "context") env = { ...env, PATH: "/bin:/usr/bin" };
      if (reason === "invalidate") prepared.invalidate();
      const probeArgs = vi.spyOn(proc, "createProcMountProbeArgs");
      const handoff = consumeDirectBwrapPlan(prepareDirectBwrapPlan({ ...f, args, env })!);
      try {
        expect(probeArgs).toHaveBeenCalledTimes(1);
        expect(decode(handoff.payload).args).toContain("--proc");
      } finally { handoff.dispose(); }
    },
  );

  it("still rebuilds actual confinement when paths change after proc evidence was prepared", () => {
    const { f, prepared } = withPreparedProbe();
    // A narrowed .git (a real repository: HEAD + objects, as git init writes)
    // appears after the proc evidence was prepared. Its missing
    // hooks/config/pointer carve-outs need a create monitor, so the direct
    // route must refuse (re-plan) even with valid proc-probe evidence rather
    // than reuse stale evidence that predates the repository.
    fs.mkdirSync(path.join(f.cwd, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(f.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(prepareDirectBwrapPlan({ ...f, args: prepared.args })).toBeUndefined();
    expect(fs.readdirSync(f.temp)).toEqual([]);
  });

  it("binds the actual owner and BPF, unlinks its source, and disposes exactly once", () => {
    const f = fixture();
    const plan = prepareDirectBwrapPlan(f);
    expect(plan).toBeDefined();
    const handoff = consumeDirectBwrapPlan(plan!);
    const decoded = decode(handoff.payload);
    expect(decoded.owner).toBe(process.pid);
    expect(decoded.bpf).toEqual(createNetworkSeccompProgram("restricted"));
    expect(fs.readlinkSync(`/proc/self/fd/${handoff.sourceFd}`)).toMatch(/\(deleted\)$/);
    expect(fs.readdirSync(f.temp)).toEqual([]);
    expect(fs.readFileSync(handoff.sourceFd!)).toEqual(decoded.bpf);
    expect(handoff.isCurrent()).toBe(true);
    expect(() => consumeDirectBwrapPlan(plan!)).toThrow(/consumed/);
    expect(() => consumeDirectBwrapPlan({} as PreparedDirectBwrap)).toThrow(/invalid/);
    handoff.dispose();
    const reused = fs.openSync("/dev/null", "r");
    try { handoff.dispose(); expect(() => fs.fstatSync(reused)).not.toThrow(); }
    finally { fs.closeSync(reused); }
  });

  it("uses no descriptor when no seccomp is required and copies caller inputs", () => {
    const f = fixture("enabled");
    const plan = prepareDirectBwrapPlan(f)!;
    f.args[f.args.length - 1] = "changed";
    f.env.PATH = "/changed";
    const handoff = consumeDirectBwrapPlan(plan);
    try {
      expect(handoff.sourceFd).toBeUndefined();
      expect(decode(handoff.payload).args.at(-1)).toBe("printf once");
      expect(decode(handoff.payload).env.PATH).toBe("/usr/bin:/bin");
      expect(handoff.isCurrent()).toBe(true);
    } finally { handoff.dispose(); }
  });

  it("finishes partial BPF writes and closes/unlinks preparation failures", () => {
    const f = fixture();
    const write = fs.writeSync;
    const partial = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, bytes: Uint8Array,
      offset: number, length: number, position: number) => write(fd, bytes, offset, Math.min(8, length), position)) as typeof fs.writeSync);
    const handoff = consumeDirectBwrapPlan(prepareDirectBwrapPlan(f)!);
    try { expect(fs.readFileSync(handoff.sourceFd!)).toEqual(decode(handoff.payload).bpf); }
    finally { handoff.dispose(); partial.mockRestore(); }
    const count = fs.readdirSync("/proc/self/fd").length;
    const failed = vi.spyOn(fs, "writeSync").mockImplementation(() => { throw new Error("fixture write failure"); });
    expect(prepareDirectBwrapPlan(f)).toBeUndefined();
    failed.mockRestore();
    expect(fs.readdirSync(f.temp)).toEqual([]);
    expect(fs.readdirSync("/proc/self/fd")).toHaveLength(count);
  });

  it("rejects custom helpers, runtimes, scripts and unsupported launcher routes", () => {
    const f = fixture();
    const custom = path.join(root, "agenc-linux-sandbox"); fs.copyFileSync(f.args[0]!, custom);
    expect(prepareDirectBwrapPlan({ ...f, args: [custom, ...f.args.slice(1)] })).toBeUndefined();
    expect(prepareDirectBwrapPlan({ ...f, program: "/bin/bash" })).toBeUndefined();
    const script = path.join(root, "script"); fs.writeFileSync(script, "#!/bin/sh\ntrue\n", { mode: 0o755 });
    expect(prepareDirectBwrapPlan({ ...f, args: [...f.args.slice(0, -3), script] })).toBeUndefined();
    for (const flag of ["--allow-network-for-proxy", "--browser-cdp-over-stdio", "--apply-seccomp-then-exec", "--inherited-readonly-command-cwd"]) {
      expect(prepareDirectBwrapPlan({ ...f, args: [f.args[0]!, flag, ...f.args.slice(1)] })).toBeUndefined();
    }
    expect(prepareDirectBwrapPlan({ ...f, env: { ...f.env, NODE_OPTIONS: "--require=/untrusted" } })).toBeUndefined();
    expect(prepareDirectBwrapPlan({ ...f, cwd: root })).toBeUndefined();
    vi.mocked(launcher.preferredBubblewrapLauncher).mockReturnValue(null);
    expect(prepareDirectBwrapPlan(f)).toBeUndefined();
  });

  it("rechecks executable identity after slow probes and again at handoff", () => {
    const f = fixture();
    const shell = path.join(root, "shell"); fs.copyFileSync("/bin/bash", shell);
    const input = { ...f, args: [...f.args.slice(0, -3), shell, "-c", "true"] };
    const handoff = consumeDirectBwrapPlan(prepareDirectBwrapPlan(input)!);
    fs.renameSync(shell, shell + ".old"); fs.copyFileSync("/bin/bash", shell);
    try { expect(handoff.isCurrent()).toBe(false); } finally { handoff.dispose(); }
    vi.mocked(proc.runProcMountProbe).mockImplementation(() => {
      fs.unlinkSync(shell); fs.copyFileSync("/bin/bash", shell);
      return { status: 0 } as ReturnType<typeof proc.runProcMountProbe>;
    });
    expect(prepareDirectBwrapPlan(input)).toBeUndefined();
  });

  it("requires zero protected-create targets across every writable root", () => {
    const f = fixture();
    // An ancestor .agenc makes a missing .agenc below it a watched create
    // target (not a placeholder). Use .agenc, not .git, so this exercises the
    // zero-protected-create-target invariant without turning the workspace into
    // a narrowed-.git one (that case is covered by its own test below).
    fs.mkdirSync(path.join(root, ".agenc"));
    const extra = path.join(root, "other"); fs.mkdirSync(extra);
    const profileIndex = f.args.indexOf("--permission-profile") + 1;
    const profile = JSON.parse(f.args[profileIndex]!);
    profile.fileSystem.entries.push({ path: { kind: "path", path: extra }, access: "write" });
    f.args[profileIndex] = JSON.stringify(profile);
    // extra has no .agenc yet, so its creation is watched: a protected-create
    // target exists and the direct route declines.
    expect(prepareDirectBwrapPlan(f)).toBeUndefined();
    expect(fs.readdirSync(f.temp)).toEqual([]);
    for (const name of [".agenc", ".agents"]) fs.mkdirSync(path.join(extra, name));
    const accepted = prepareDirectBwrapPlan(f);
    expect(accepted).toBeDefined();
    consumeDirectBwrapPlan(accepted!).dispose();
    fs.rmdirSync(path.join(extra, ".agenc"));
    expect(prepareDirectBwrapPlan(f)).toBeUndefined();
  });

  // A narrowed .git (real .git directory) keeps its hooks/config/pointer
  // surface read-only; the missing ones are watched by the created-path
  // monitor, so the writable root carries protected-create targets and the
  // immutable direct/session path (which has no per-command monitor) must
  // decline, leaving git workspaces to the non-direct per-command launcher
  // that runs the monitor. This is the deliberate behavior change from the
  // .git narrowing: a correctness/safety choice, at a per-command cost, never
  // the direct path running a writable .git with its surface unprotected.
  it("declines the direct path for a narrowed .git workspace", () => {
    const f = fixture();
    expect(prepareDirectBwrapPlan(f)).toBeDefined();
    // A real repository (HEAD + objects): narrowed, so its missing surface
    // carve-outs need the create monitor and the immutable route declines.
    fs.mkdirSync(path.join(f.cwd, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(f.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    const before = fs.readdirSync(path.join(f.cwd, ".git")).sort();
    expect(prepareDirectBwrapPlan(f)).toBeUndefined();
    expect(fs.readdirSync(f.temp)).toEqual([]);
    // No host entry is created inside the workspace .git while planning.
    expect(fs.readdirSync(path.join(f.cwd, ".git")).sort()).toEqual(before);
    fs.rmSync(path.join(f.cwd, ".git"), { recursive: true, force: true });
    expect(prepareDirectBwrapPlan(f)).toBeDefined();
  });

  it("admits the direct path for a .git that is not a repository", () => {
    // An empty .git (no HEAD/objects) is not narrowed: it stays a whole
    // read-only bind, so there is no missing narrowed surface to watch and the
    // immutable direct route admits it (the whole .git is already protected).
    const f = fixture();
    fs.mkdirSync(path.join(f.cwd, ".git"));
    const plan = prepareDirectBwrapPlan(f);
    expect(plan).toBeDefined();
    consumeDirectBwrapPlan(plan!).dispose();
  });

  it("keeps the bounded platform helpers equivalent to the unchanged launcher", () => {
    fixture();
    const text = path.join(root, "text"); fs.writeFileSync(text, "not ELF");
    for (const file of ["/bin/bash", process.execPath, text, root, "/dev/null", path.join(root, "missing")]) {
      for (const arch of [process.arch, "arm64", "x64"] as const) {
        expect(platform.isNativeElfExecutable(file, arch)).toBe(legacy.isNativeElfExecutable(file, arch));
      }
    }
    for (const value of [undefined, "", "/dev/null:/dev/zero", "/dev/tty*:/dev/null", "/tmp/*:relative:/dev/missing", "/dev/../etc/passwd"]) {
      const env = value === undefined ? {} : { AGENC_SANDBOX_DEVICE_BINDS: value };
      expect(platform.resolveSandboxDeviceBinds(env)).toEqual(legacy.resolveSandboxDeviceBinds(env));
    }
  });

  it.each(["disabled", "enabled"])("matches the unchanged launcher argv and session environment (%s)", async network => {
    const f = fixture(network);
    for (const nodeEnv of [undefined, "production", "development"]) {
      const env = { ...f.env, ...(nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv }), AGENC_SANDBOX_DEVICE_BINDS: "/dev/null" };
      const key = Symbol.for("agenc.originalRuntimeEnvironment");
      const prior = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { value: { NODE_ENV: undefined }, configurable: true });
      const handoff = consumeDirectBwrapPlan(prepareDirectBwrapPlan({ ...f, env })!);
      try {
        const actual = decode(handoff.payload);
        // Simulate the separate Node launcher's own incoming-env snapshot.
        Object.defineProperty(globalThis, key, { value: { NODE_ENV: nodeEnv }, configurable: true });
        const spawn = vi.spyOn(launcher, "spawnBubblewrap").mockImplementation(() => {
          const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
          queueMicrotask(() => child.emit("exit", 0, null));
          return { child: child as never, cleanup() {} };
        });
        expect(await legacy.runLinuxSandboxMain(f.args.slice(1), { env,
          selfCommand: [process.execPath, path.join(runtime, "dist/sandbox/linux-launcher/main.js")],
          preferredLauncher: () => ({ program: process.execPath, supportsArgv0: true }),
        })).toBe(0);
        const call = spawn.mock.calls.at(-1)!;
        expect(actual.program).toBe(call[0].program);
        expect(actual.args).toEqual(call[1]);
        expect(actual.env).toEqual(call[2].env);
        expect(actual.args).toContain("--die-with-parent");
        expect(actual.args).toContain("--unshare-pid");
        expect(actual.args).toContain("--proc");
        spawn.mockRestore();
      } finally {
        handoff.dispose();
        if (prior === undefined) Reflect.deleteProperty(globalThis, key);
        else Object.defineProperty(globalThis, key, prior);
      }
    }
  });
});
