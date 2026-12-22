import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js";

// The sandbox library asks for Zod 3 and runs on Core's Zod (`overrides` in the
// root package.json). These are the calls its schema makes.
const complete = () => ({
  network: {
    allowedDomains: ["example.com", "*.npmjs.org", "localhost"],
    deniedDomains: ["*"],
    strictAllowlist: true,
    allowUnixSockets: ["/run/a.sock"],
    allowLocalBinding: true,
    allowMachLookup: ["com.example.*"],
    httpProxyPort: 8080,
    mitmProxy: { socketPath: "/run/m.sock", domains: ["a.example.com"] },
    filterRequest: () => true,
    tlsTerminate: { caCertPath: "/ca.pem", caKeyPath: "/ca.key" },
    parentProxy: { http: "http://proxy.example.com:3128", noProxy: "10.0.0.0/8" },
  },
  filesystem: { denyRead: ["/a"], allowRead: ["/a/b"], allowWrite: ["."], denyWrite: [] },
  ignoreViolations: { "*": ["/usr/bin"] },
  ripgrep: { command: "rg", args: ["--hidden"] },
  mandatoryDenySearchDepth: 3,
  seccomp: { applyPath: "/usr/bin/apply" },
  bwrapPath: "/usr/bin/bwrap",
  windows: {
    groupSid: "S-1-5-32",
    wfpSublayerGuid: "123e4567-e89b-12d3-a456-426614174000",
    proxyPortRange: [60_080, 60_089],
  },
});

describe("settings of the sandbox library", () => {
  it("are read by the Zod that Core uses", () => {
    expect(SandboxRuntimeConfigSchema).toBeInstanceOf(z.ZodObject);
  });

  it("accepts a complete configuration and fills in the group name", () => {
    const config = complete();
    expect(SandboxRuntimeConfigSchema.parse(config)).toEqual({
      ...config,
      windows: { ...config.windows, groupName: "sandbox-runtime-net" },
    });
  });

  it.each([
    ["network.allowedDomains.0", (c) => { c.network.allowedDomains = ["*.com"]; }],
    ["network.allowedDomains.0", (c) => { c.network.allowedDomains = ["https://example.com"]; }],
    ["network.allowMachLookup.0", (c) => { c.network.allowMachLookup = ["com.*.x"]; }],
    ["network.httpProxyPort", (c) => { c.network.httpProxyPort = 65_536; }],
    ["network.httpProxyPort", (c) => { c.network.httpProxyPort = 80.5; }],
    ["network.mitmProxy.domains", (c) => { c.network.mitmProxy.domains = []; }],
    ["network.filterRequest", (c) => { c.network.filterRequest = "yes" as never; }],
    ["network.tlsTerminate", (c) => { c.network.tlsTerminate.caKeyPath = undefined as never; }],
    ["network.parentProxy.http", (c) => { c.network.parentProxy.http = "proxy"; }],
    ["filesystem.denyRead.0", (c) => { c.filesystem.denyRead = [""]; }],
    ["filesystem.allowWrite", (c) => { delete (c.filesystem as Partial<typeof c.filesystem>).allowWrite; }],
    ["ignoreViolations.*", (c) => { c.ignoreViolations["*"] = "x" as never; }],
    ["mandatoryDenySearchDepth", (c) => { c.mandatoryDenySearchDepth = 11; }],
    ["bwrapPath", (c) => { c.bwrapPath = "bin/bwrap"; }],
    ["windows.groupSid", (c) => { c.windows.groupSid = "administrators"; }],
    ["windows.wfpSublayerGuid", (c) => { c.windows.wfpSublayerGuid = "no"; }],
    ["windows.proxyPortRange", (c) => { c.windows.proxyPortRange = [60_080, 60_200]; }],
  ] as readonly [string, (config: ReturnType<typeof complete>) => void][])(
    "refuses a wrong %s",
    (path, change) => {
      const config = complete();
      change(config);
      const { error } = SandboxRuntimeConfigSchema.safeParse(config);
      expect(error?.issues.map(({ path: at }: z.core.$ZodIssue) => at.join("."))).toEqual([path]);
    },
  );
});
