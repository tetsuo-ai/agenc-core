import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import {
  commandSplitIsFaithful,
  extractOutputRedirections,
  splitCommand_DEPRECATED,
  splitCommandWithOperators,
} from "../../../src/utils/bash/commands.js";
import { tryParseShellCommand } from "../../../src/utils/bash/shellQuote.js";

// These helpers read shell command text through shell-quote's parse(), and
// the read-only grant and the path checks build on what they return. The
// cases below pin the readings that depend on the shell-quote version in the
// lockfile (1.11.0):
//
// - 1.12.0 returns `>|`, `&>`, `&>>` and `<>` as single operators. The
//   redirection code expects them as two tokens, so under 1.12.0 the write
//   target of those forms is no longer captured and nothing flags the
//   command. Do not move to 1.12 or later without teaching
//   extractOutputRedirections and the operator types about those tokens.
// - 1.10.0 did not decode $'...' quoting and read a double backslash before
//   a closing quote as an escaped quote.

describe("extractOutputRedirections", () => {
  it.each([
    ["echo x > out.txt", ">"],
    ["echo x >> out.txt", ">>"],
    ["echo x >| out.txt", ">"],
    ["echo x 2>| out.txt", ">"],
    ["echo x &> out.txt", ">"],
    ["echo x &>> out.txt", ">>"],
    ["echo x >& out.txt", ">"],
    ["cat <> out.txt", ">"],
  ] as const)("captures the file that %j writes", (command, operator) => {
    const result = extractOutputRedirections(command);

    expect(result.redirections).toEqual([{ target: "out.txt", operator }]);
    expect(result.hasDangerousRedirection).toBe(false);
  });

  it("captures a target written in $'...' quoting as the file bash opens", () => {
    const result = extractOutputRedirections("echo x > $'out.txt'");

    expect(result.redirections).toEqual([{ target: "out.txt", operator: ">" }]);
    expect(result.hasDangerousRedirection).toBe(false);
  });

  it("leaves a command without a redirection alone", () => {
    expect(extractOutputRedirections("echo x")).toEqual({
      commandWithoutRedirections: "echo x",
      redirections: [],
      hasDangerousRedirection: false,
    });
  });
});

describe("splitCommand_DEPRECATED", () => {
  it("splits at an operator that follows a quoted string ending in a backslash", () => {
    // In bash "a\\" is the string a\ and the quote closes, so `;` separates
    // two commands. Reading \\" as an escaped quote would hide the second.
    expect(splitCommand_DEPRECATED('git diff "a\\\\" ; touch p "b"')).toHaveLength(2);
    expect(splitCommand_DEPRECATED('git diff "a\\\\" ; touch p "b"')[1]).toBe(
      'touch p "b"',
    );
  });

  it("keeps a separator inside $'...' quoting as text", () => {
    expect(splitCommand_DEPRECATED("echo $'a;b'")).toEqual(["echo 'a;b'"]);
    expect(splitCommand_DEPRECATED("echo a && echo b")).toEqual(["echo a", "echo b"]);
  });
});

describe("splitCommandWithOperators writes each command back as the shell reads it", () => {
  /** The words bash passes to a command whose arguments are `args`. */
  const bashWords = (args: string): string[] => {
    const ran = spawnSync("/bin/bash", ["-c", `printf '%s\\0' ${args}`], { encoding: "utf8" });
    expect(ran.status, ran.stderr).toBe(0);
    return ran.stdout.split("\0").slice(0, -1);
  };

  /** The words the next check sees: the subcommand text parsed again. */
  const secondParseWords = (args: string): string[] => {
    const parts = splitCommandWithOperators(`printf ${args}`);
    expect(parts).toHaveLength(1);
    const reparsed = tryParseShellCommand(parts[0]!, (name) => `$${name}`);
    if (!reparsed.success) throw new Error(reparsed.error);
    return reparsed.tokens.slice(1).map((token) =>
      typeof token === "string" ? token : "pattern" in token ? token.pattern : JSON.stringify(token));
  };

  it.each([
    // A double-quoted word ending in a backslash used to come back as `"a\"`,
    // and the second parse swallowed every word up to the next quote.
    String.raw`"a\\" /x/secret "b"`,
    String.raw`-t "\\" -o /x/victim data.txt -t "\\"`,
    String.raw`"say \"hi\"" next`,
    String.raw`"a\\\"b" next`,
    String.raw`"\$HOME" next`,
    String.raw`a\ b next`,
    String.raw`'it'\''s' "it's"`,
    String.raw`x\\y "x\\y" 'x\\y'`,
    String.raw`"\(" '\(' \(`,
    String.raw`"" '' next`,
    String.raw`"a"'b'c next`,
    String.raw`\# next`,
    "\"line1\nline2\" next",
  ])("%s", (args) => {
    expect(secondParseWords(args)).toEqual(bashWords(args));
    expect(commandSplitIsFaithful(`printf ${args}`)).toBe(true);
  });

  it("keeps a backslash before a backquote readable as the same word", () => {
    // shell-quote keeps that backslash where bash drops it. The split must not
    // add a second difference on top: both parses agree, and the backquote is
    // left in the text for the checks that refuse it.
    const command = String.raw`echo "a\`b"`;
    expect(commandSplitIsFaithful(command)).toBe(true);
    expect(splitCommandWithOperators(command)[0]).toContain("`");
  });

  it("does not vouch for quoting shell-quote had to drop", () => {
    expect(commandSplitIsFaithful('echo "unterminated')).toBe(false);
  });

  it("treats an unquoted newline as the end of a command, also after an operator", () => {
    expect(splitCommandWithOperators("echo a;\necho b")).toEqual(["echo a", ";", "echo b"]);
  });
});
