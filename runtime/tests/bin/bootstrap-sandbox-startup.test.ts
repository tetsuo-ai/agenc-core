import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { bootstrapLocalRuntimeSession } from "../../src/bin/bootstrap.js";
import { SandboxExecutionBroker, type SandboxExecutionStatus } from "../../src/sandbox/execution-broker.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import { withPipeSession } from "../../src/utils/pipe-session.js";
import { Session } from "../../src/session/session.js";

describe("production sandbox startup boundary", () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  test("fails before provider setup when required isolation is unavailable", async () => {
    const home = await mkdtemp(join(tmpdir(), "agenc-startup-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "agenc-startup-workspace-"));
    roots.push(home, workspace);
    vi.spyOn(SandboxExecutionBroker.prototype, "status").mockReturnValue({
      kind: "unavailable", mode: "workspace_write", platform: "linux",
      reason: "bubblewrap is unavailable",
      remediation: "Install bubblewrap",
    });

    await expect(
      bootstrapLocalRuntimeSession({
        cwd: workspace,
        env: {
          AGENC_HOME: home,
          HOME: home,
        },
        argv: ["node", "agenc"],
        requireSandboxReadyAtStartup: true,
      }),
    ).rejects.toMatchObject({
      code: "sandbox_required_unavailable",
      surface: "startup",
      status: {
        kind: "unavailable",
        reason: expect.stringContaining("bubblewrap"),
        remediation: expect.stringContaining("Install bubblewrap"),
      },
    });
  });

  test.skipIf(process.platform !== "linux")(
    "fails startup after a real probe when bubblewrap is absent and Landlock fallback is disabled",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "agenc-startup-home-"));
      const workspace = await mkdtemp(join(tmpdir(), "agenc-startup-workspace-"));
      roots.push(home, workspace);

      await expect(bootstrapLocalRuntimeSession({
        cwd: workspace,
        env: {
          AGENC_HOME: home,
          HOME: home,
          PATH: join(workspace, "untrusted-bin"),
          AGENC_DISABLE_LANDLOCK_FALLBACK: "1",
        },
        argv: ["node", "agenc"],
        requireSandboxReadyAtStartup: true,
      })).rejects.toMatchObject({
        code: "sandbox_required_unavailable",
        surface: "startup",
        status: {
          kind: "unavailable",
          reason: expect.stringContaining("bubblewrap"),
          remediation: expect.stringContaining("Install bubblewrap"),
        },
      });
    },
  );

  test.skipIf(process.platform !== "linux")("pipes can chat without isolation but the broker still refuses non-chat launches", async () => {
    const home = await mkdtemp(join(tmpdir(), "agenc-chat-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "agenc-chat-work-"));
    roots.push(home, workspace);
    const env = { ...process.env, HOME: home, AGENC_HOME: home,
      PATH: join(workspace, "empty"), AGENC_DISABLE_LANDLOCK_FALLBACK: "1" };
    const provider = await import("../../src/llm/provider.js");
    vi.spyOn(provider, "createProvider").mockReturnValue({ name: "stub", chat: vi.fn() } as never);
    vi.spyOn(Session.prototype, "startMcpManager").mockResolvedValue(undefined);
    const start = () => bootstrapLocalRuntimeSession({
      cwd: workspace, env, apiKey: "test-key", argv: ["node", "agenc"],
      runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: true }),
      requireSandboxReadyAtStartup: true, commandLineSession: true,
      deferSessionStartHooks: true, deferAgentStartupSideEffects: true,
    });
    await expect(start()).rejects.toMatchObject({ status: { remediation: expect.stringContaining("Install bubblewrap") } });
    const boot = await withPipeSession(() => {}, start);
    try {
      const broker = boot.session.services.sandboxExecutionBroker!;
      expect(broker.status().kind).toBe("unavailable");
      expect(() => broker.assertReady("tool")).toThrow(/bubblewrap/);
    } finally { await boot.shutdown(); }
  });

  test("refuses an unexpressible headless policy before provider setup", async () => {
    const home = await mkdtemp(join(tmpdir(), "agenc-startup-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "agenc-startup-workspace-"));
    roots.push(home, workspace);
    const protectedPath = join(workspace, ".git");
    const provider = await import("../../src/llm/provider.js");
    const createProvider = vi.spyOn(provider, "createProvider");
    vi.spyOn(SandboxExecutionBroker.prototype, "status").mockReturnValue({
      kind: "unavailable", mode: "workspace_write", platform: "linux",
      landlockPolicyRefusal: `a writable root carries an existing read-only subpath: ${protectedPath}`,
      reason: `the Landlock fallback cannot express the workspace-write policy: ${protectedPath}`,
      remediation: "Install bubblewrap and allow unprivileged user namespaces. In Docker, use seccomp/AppArmor settings that permit bubblewrap, or run outside the container.",
      landlockFallback: { reason: "bubblewrap unavailable", remediation: "Install bubblewrap" },
    });
    const env = { ...process.env, AGENC_HOME: home, HOME: home };

    await expect(bootstrapLocalRuntimeSession({
      cwd: workspace, env, apiKey: "test-key", argv: ["node", "agenc"],
      runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: true }),
      requireSandboxReadyAtStartup: true,
    })).rejects.toMatchObject({
      code: "sandbox_policy_unexpressible", surface: "startup",
      status: { reason: expect.stringContaining(protectedPath) },
    });
    expect(createProvider).not.toHaveBeenCalled();
  });

  test.each(["interactive", "pipes", "cli"])("starts with a Landlock policy refusal in %s chat", async kind => {
    const home = await mkdtemp(join(tmpdir(), "agenc-startup-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "agenc-startup-workspace-"));
    roots.push(home, workspace);
    const protectedPath = join(workspace, ".git");
    const status: SandboxExecutionStatus = {
      kind: "unavailable", mode: "workspace_write", platform: "linux",
      landlockPolicyRefusal: `existing read-only subpath: ${protectedPath}`,
      reason: `the Landlock fallback cannot express the workspace-write policy: ${protectedPath}`,
      remediation: "Install bubblewrap and allow unprivileged user namespaces. In Docker, use seccomp/AppArmor settings that permit bubblewrap, or run outside the container.",
      landlockFallback: { reason: "bubblewrap unavailable", remediation: "Install bubblewrap" },
    };
    vi.spyOn(SandboxExecutionBroker.prototype, "status").mockReturnValue(status);
    const provider = await import("../../src/llm/provider.js");
    vi.spyOn(provider, "createProvider").mockReturnValue({
      name: "stub", chat: vi.fn(),
    } as never);
    vi.spyOn(Session.prototype, "startMcpManager").mockResolvedValue(undefined);
    const emit = vi.spyOn(Session.prototype, "emit");
    const env = { ...process.env, AGENC_HOME: home, HOME: home };
    const start = () => bootstrapLocalRuntimeSession({
      cwd: workspace, env, apiKey: "test-key", argv: ["node", "agenc"],
      runtimeOptions: resolveAgentRuntimeOptions(env, { nonInteractive: kind !== "interactive" }),
      requireSandboxReadyAtStartup: true,
      commandLineSession: kind === "cli",
      deferSessionStartHooks: true,
      deferAgentStartupSideEffects: true,
    });
    const boot = await (kind === "pipes" ? withPipeSession(() => {}, start) : start());
    try {
      const warnings = emit.mock.calls.filter(([event]) =>
        event.msg.type === "warning" && event.msg.payload.cause === "sandbox_policy_unexpressible"
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.[0].msg).toMatchObject({
        payload: { message: expect.stringMatching(kind !== "interactive" ? /read-only/ : /\.git.*Install bubblewrap.*Docker/s) },
      });
    } finally {
      await boot.shutdown();
    }
  });
});
