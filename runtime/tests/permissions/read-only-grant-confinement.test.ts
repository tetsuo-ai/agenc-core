/**
 * The read-only grant must keep a run with nobody attached inside its folder.
 *
 * Every case runs both shipped gates against a real project folder, a real
 * folder beside it and a symbolic link from one into the other, because the
 * holes this guards were all about what the shell opens that the gates did
 * not see: a path hidden between two quoted words, a command the path gate
 * had no extractor for, an option value, a file list read from a file, a
 * recursive walk through a link.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  readOnlyGrantVerdict,
  shellCallIsGranted,
  type ReadOnlyGrantTool,
  type ShellGateDeps,
} from "../../src/permissions/read-only-grant.js";
import { commandHasAnyCd } from "../../src/tools/BashTool/bashPermissions.js";
import { checkUnattendedPathConstraints } from "../../src/tools/BashTool/pathValidation.js";
import {
  checkReadOnlyConstraints,
  readOnlyCommandNames,
} from "../../src/tools/BashTool/readOnlyValidation.js";
import { createEmptyToolPermissionContext } from "./types.js";

/** The gates exactly as the evaluator wires them (evaluator.ts, READ_ONLY_GRANT_DEPS). */
const deps: ShellGateDeps = {
  checkReadOnly: (input) =>
    checkReadOnlyConstraints(input as never, commandHasAnyCd(input.command)) as {
      behavior: string;
    },
  checkPaths: (input, cwd, ctx) =>
    checkUnattendedPathConstraints(input as never, cwd, ctx) as { behavior: string },
};

const context = createEmptyToolPermissionContext({ mode: "unattended" });
const execCommand: ReadOnlyGrantTool = { name: "exec_command", metadata: { source: "builtin" } };

let project: string;
let outside: string;

beforeAll(() => {
  const root = resolve(mkdtempSync(join(tmpdir(), "readonly-grant-confine-")));
  project = join(root, "project");
  outside = join(root, "outside");
  mkdirSync(join(project, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(project, "data.txt"), "b\na\n");
  writeFileSync(join(project, "keep.txt"), "a\n");
  writeFileSync(join(project, "list.txt"), `${outside}/secret.txt\n`);
  writeFileSync(join(outside, "secret.txt"), "SECRET\n");
  writeFileSync(join(outside, "list0"), `${outside}/secret.txt\0`);
  // A repository can carry a link that points anywhere.
  symlinkSync(join(outside, "secret.txt"), join(project, "link"));
  // Two folders a recursive diff walks in step: one entry a link out, one a file.
  mkdirSync(join(project, "a"));
  mkdirSync(join(project, "b"));
  symlinkSync(join(outside, "secret.txt"), join(project, "a", "f"));
  writeFileSync(join(project, "b", "f"), "x\n");
});

const granted = (cmd: string): boolean =>
  readOnlyGrantVerdict(execCommand, { cmd }, project, context, deps).granted;

/** `{{O}}` stands for the folder beside the project. */
const at = (template: string): string => template.split("{{O}}").join(outside);

describe("a path hidden between two quoted words", () => {
  it("is refused, for each spelling that hid one", () => {
    for (const template of [
      String.raw`cat "a\\" {{O}}/secret.txt "b"`,
      String.raw`sort -t "\\" -o {{O}}/victim.txt data.txt -t "\\"`,
      String.raw`git diff -S "\\" --output={{O}}/victim.txt -S "\\"`,
      String.raw`rg -F -e "\\" --pre rm -e a keep.txt -e "\\"`,
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("still lets the same quoting through when nothing is hidden", () => {
    expect(granted(String.raw`grep -n "a\\" data.txt`)).toBe(true);
    expect(granted(String.raw`grep -n "say \"hi\"" data.txt`)).toBe(true);
  });
});

describe("a read-only command the path gate had no extractor for", () => {
  it("is refused when it names a file outside the folder", () => {
    for (const template of [
      "tac {{O}}/secret.txt",
      "rev {{O}}/secret.txt",
      "fold {{O}}/secret.txt",
      "expand {{O}}/secret.txt",
      "unexpand {{O}}/secret.txt",
      "fmt {{O}}/secret.txt",
      "pr -h header {{O}}/secret.txt",
      "comm data.txt {{O}}/secret.txt",
      "cmp -l data.txt {{O}}/secret.txt",
      "tsort {{O}}/secret.txt",
      "tree {{O}}",
      "du -a {{O}}",
      "realpath {{O}}/secret.txt",
      "readlink -f {{O}}/secret.txt",
      "test -f {{O}}/secret.txt",
      "tac ../outside/secret.txt",
      "tac ~/.ssh/id_rsa",
      "cat data.txt; tac {{O}}/secret.txt",
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("still runs inside the folder", () => {
    for (const cmd of ["tac data.txt", "comm data.txt keep.txt", "du -sh .", "tree -L 2", "realpath data.txt"]) {
      expect(granted(cmd), cmd).toBe(true);
    }
  });

  it("refuses every listed read-only command given a file outside, unless it opens none", () => {
    // These open no file named on their command line: every argument is text.
    // Adding a name here is a decision that it never opens one.
    const opensNoFile = new Set([
      "arch", "basename", "cal", "df", "dirname", "echo", "expr", "false", "free",
      "getconf", "groups", "id", "locale", "nproc", "numfmt", "printf", "pwd", "seq",
      "sleep", "tr", "true", "type", "uname", "uptime", "which", "whoami",
    ]);
    // The outside file goes second, where every command reads a file operand:
    // first, grep and rg would take it as the pattern to search for.
    const leaks = readOnlyCommandNames()
      .filter((name) => !opensNoFile.has(name.split(" ")[0]!))
      .filter((name) => granted(`${name} x ${outside}/secret.txt`));
    expect(leaks).toEqual([]);
  });
});

describe("a file named where the old gate did not look", () => {
  it("is refused in an option value, attached or not", () => {
    for (const template of [
      "diff --from-file={{O}}/secret.txt data.txt",
      "grep -f {{O}}/secret.txt data.txt",
      "grep -rf{{O}}/secret.txt data.txt",
      "rg -f{{O}}/secret.txt data.txt",
      "git ls-files --exclude-from={{O}}/secret.txt",
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("is refused in git's arguments, since git compares two paths when one is outside", () => {
    for (const template of [
      "git diff data.txt {{O}}/secret.txt",
      "git -C {{O}} log",
      "git --git-dir={{O}}/.git log",
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("is refused through a link inside the folder", () => {
    for (const cmd of ["cat link", "tac link", "head -c 100 link"]) {
      expect(granted(cmd), cmd).toBe(false);
    }
  });

  it("is refused after cd, whatever its options", () => {
    for (const template of ["cd -P {{O}} && cat secret.txt", "cd {{O}} && cat secret.txt", "cd - && cat secret.txt"]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });
});

describe("files no argument names", () => {
  it("refuses a command that opens files named by its input", () => {
    for (const template of ["echo {{O}}/secret.txt | xargs head", "cat list.txt | xargs head"]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("refuses a file list read from a file, also by an abbreviated option", () => {
    for (const template of [
      "wc --files0-from={{O}}/list0",
      "du --files0-from={{O}}/list0",
      "wc --f={{O}}/list0",
      "tree --fromfile list.txt",
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });

  it("refuses a recursive walk that follows links out of the folder", () => {
    for (const cmd of [
      "grep -R SECRET .", "grep -rnR SECRET .", "rg -L SECRET", "rg --follow SECRET", "find -L . -name x",
      "ls -RL .", "du -L .", "tree -l", "diff -r a b", "diff -ru a b", "diff --recursive a b",
      "diff -r a b -- --no-dereference",
    ]) {
      expect(granted(cmd), cmd).toBe(false);
    }
    // Told not to follow links, a recursive diff compares the links themselves.
    expect(granted("diff -r --no-dereference a b")).toBe(true);
  });

  it("refuses a response file, whose contents become more file arguments", () => {
    for (const template of ["strings @list.txt", "strings @{{O}}/secret.txt", "strings -- @list.txt"]) {
      expect(granted(at(template)), template).toBe(false);
    }
    expect(granted("strings data.txt")).toBe(true);
  });

  it("refuses shapes the gate does not follow", () => {
    for (const template of [
      "cat < {{O}}/secret.txt",
      "cat data.txt #note",
      "cat a#b {{O}}/secret.txt",
      "GIT_DIR={{O}}/.git git log",
    ]) {
      expect(granted(at(template)), template).toBe(false);
    }
  });
});

describe("everyday reading in the folder", () => {
  it("is still granted", () => {
    for (const cmd of [
      "cat data.txt",
      "ls -la",
      "wc -l data.txt",
      "git log --oneline -3",
      "git log --format=%H -3",
      "git log -S /api --oneline",
      "git log --grep=/fix/ --oneline",
      "git diff HEAD --stat",
      "git show HEAD:data.txt",
      "grep -rn \"/api/v1\" .",
      "grep -rn TODO .",
      "rg -n a data.txt",
      "cut -d/ -f1 data.txt",
      "find . -name '*.txt'",
      "cat data.txt | grep a",
      "head -n 5 data.txt && tail -n 5 data.txt",
      "stat data.txt",
      "test -f data.txt && echo yes",
      "grep -f keep.txt data.txt",
      "git log --oneline 2>&1",
      "echo hi > /dev/null",
      "sort data.txt | uniq -c",
      "df -h /",
      "echo /etc/passwd",
    ]) {
      expect(granted(cmd), cmd).toBe(true);
    }
  });
});

describe("exec_command's own shell", () => {
  it("refuses a shell the call names itself, or a login shell", () => {
    // Both gates read the command as bash reads it. Another parser splits the
    // same text into other words, `./bash` would run a file from the project,
    // and a login shell loads profiles that can redefine any command.
    for (const extra of [{ shell: "./bash" }, { shell: "/usr/bin/fish" }, { shell: "bash" }, { login: true }]) {
      expect(
        shellCallIsGranted("exec_command", { cmd: "cat data.txt", ...extra }, project, context, deps),
        JSON.stringify(extra),
      ).toEqual({ ok: false, reason: "it asks for a shell of its own" });
    }
    expect(
      shellCallIsGranted("exec_command", { cmd: "cat data.txt", shell: "", login: false }, project, context, deps),
    ).toEqual({ ok: true });
  });
});
