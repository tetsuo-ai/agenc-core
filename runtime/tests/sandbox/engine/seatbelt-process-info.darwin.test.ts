import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { restrictedFileSystemPolicy } from "./index.js";
import { MACOS_PATH_TO_SEATBELT_EXECUTABLE, createSeatbeltCommandArgs } from "./seatbelt.js";

// macOS only: listed in DARWIN_ONLY_DEFAULT_TEST_FILES.

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agenc-process-info-darwin-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(command: readonly string[], env: Record<string, string> = {}) {
  const result = spawnSync(command[0]!, command.slice(1), { cwd: dir, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: dir, TMPDIR: tmpdir(), ...env } });
  return { ...result, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

describe("macOS: a sandboxed command does not see what other programs were started with", () => {
  /** The system's Ruby asks the kernel for the arguments and the environment process ARGV[0] was started with (KERN_PROCARGS2). */
  const READ = String.raw`
require "fiddle/import"
module KernelInfo
  extend Fiddle::Importer
  dlload Fiddle.dlopen(nil)
  extern "int sysctl(void*, unsigned int, void*, void*, void*, size_t)"
end
room = 1 << 20
data = "\0".b * room
read = KernelInfo.sysctl([1, 49, Integer(ARGV[0])].pack("i*"), 3, data, [room].pack("J"), nil, 0) == 0
puts(read && data.include?(ARGV[1]) ? "there" : "not there")
`;

  it("reads the environment of its own programs only", async () => {
    const word = `invented-${randomBytes(8).toString("hex")}`;
    const other = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"],
      { env: { SANDBOX_TEST_WORD: word }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(other.stdout!, "data");
      const read = ["/usr/bin/ruby", "--disable-gems", "-e", READ, String(other.pid), word];
      expect(run(read).stdout.trim()).toBe("there");
      const args = createSeatbeltCommandArgs({
        command: read,
        fileSystemSandboxPolicy: restrictedFileSystemPolicy([
          { path: { kind: "special", value: { kind: "root" } }, access: "read" },
          { path: { kind: "path", path: dir }, access: "write" },
        ]),
        networkSandboxPolicy: "restricted",
        sandboxPolicyCwd: dir,
        sessionTempRoot: dir,
        enforceManagedNetwork: false,
      });
      const asked = run([MACOS_PATH_TO_SEATBELT_EXECUTABLE, ...args]);
      expect(asked.stdout.trim(), asked.output).toBe("not there");
    } finally {
      other.kill("SIGKILL");
    }
  });
});
