import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const script = readFileSync(new URL("../../../scripts/install/install.sh", import.meta.url), "utf8");
const start = script.indexOf("resolve_system_tool() {");
const resolver = script.slice(start, script.indexOf("\n}\n", start) + 3);
const linux = { skip: process.platform !== "linux" };

test("the system tar resolves under the caller's Linux UID mapping", linux, () => {
  const result = spawnSync("sh", ["-c", resolver + "\nresolve_system_tool /usr/bin/tar /bin/tar"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\/(usr\/)?bin\/tar$/);
});

test("only fixed system paths can use an unmapped owner on a read-only Linux root", linux, () => {
  // Exercise the same shell function on a regular host and in a user namespace.
  const probe = (overrides = {}, path = "/usr/bin/tar") => {
    const setup = `
      const fs = require("node:fs");
      const { map, mount, mode, owner, root, parent } = ${JSON.stringify({
        map: "1000 0 1", mount: "ro", mode: 0o755, owner: 65534, root: 65534, parent: 65534, ...overrides,
      })};
      fs.realpathSync = p => p;
      fs.lstatSync = () => ({isFile: () => true, isSymbolicLink: () => false, mode, uid: owner});
      fs.statSync = p => ({isDirectory: () => true, mode: 0o755, uid: p === "/" ? root : parent});
      fs.readFileSync = p => ({
        "/proc/self/uid_map": map,
        "/proc/sys/kernel/overflowuid": "65534\\n",
        "/proc/self/mountinfo": "1 0 0:1 / / " + mount + ",nosuid - ext4 /dev/root rw\\n",
      })[p];
    `;
    const source = resolver.replace("node -e '", "node -e '" + setup);
    return spawnSync("sh", ["-c", source + '\nresolve_system_tool "$1"', "test", path], { encoding: "utf8" });
  };
  const ok = probe();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "/usr/bin/tar");
  for (const bad of [{ map: "0 0 4294967295" }, { map: "65534 0 1" }, { map: "" }, { mount: "rw" },
    { mode: 0o775 }, { owner: 1000 }, { root: 1000 }, { parent: 1000 }]) {
    assert.equal(probe(bad).status, 1, JSON.stringify(bad));
  }
  assert.equal(probe({}, "/tmp/tar").status, 1);
});
