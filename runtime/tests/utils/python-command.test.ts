import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { assembleSystemPromptSnapshot } from "../../src/prompts/system-prompt.js";
import * as pythonCommand from "../../src/utils/python-command.js";
import { mkCtx, mkSession } from "../fixtures.js";

const LINE = "Run Python as python3; there is no python command.";
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "agenc-python-command-")); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function path(...programs: string[]): NodeJS.ProcessEnv {
  const bin = join(root, `bin-${programs.join("-")}`);
  mkdirSync(bin, { recursive: true });
  for (const name of programs) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  return { PATH: bin };
}

test("only a computer with python3 and no python gets the line", () => {
  const line = pythonCommand.formatPythonCommandLine;
  expect(line(path("python3"), "linux")).toBe(LINE);
  expect(line(path("python3"), "darwin")).toBe(LINE);
  expect(line(path("python3", "python"), "linux")).toBeNull();
  expect(line(path("python"), "linux")).toBeNull();
  expect(line(path("node"), "linux")).toBeNull();
  expect(line({ PATH: `${path("python3").PATH}:${path("python").PATH}` }, "linux")).toBeNull();
  // python.exe and the py launcher follow other rules.
  expect(line(path("python3"), "win32")).toBeNull();
});

test.each([
  ["deepseek", "deepseek-flash"],
  ["abliteration", "abliterated-model-large-flash-v2"],
  ["abliteration", "abliterated-model-large-v2"],
  ["openai", "gpt-6-luna"],
  ["anthropic", "claude-opus-5-5"],
])("a Light session on %s %s names it once in the part that is not cached", async (provider, model) => {
  const at = async (line: string | null, profile: "light" | "standard" = "light") => {
    vi.spyOn(pythonCommand, "pythonCommandLine").mockReturnValue(line);
    const { session } = mkSession();
    return assembleSystemPromptSnapshot({ profile, session, ctx: mkCtx({ modelInfo: { ...mkCtx().modelInfo, slug: model } }), provider });
  };
  const without = await at(null);
  const named = await at(LINE);
  expect(named.staticPrefix).toBe(without.staticPrefix);
  expect(named.dynamicSuffix.replace(`\n\n${LINE}`, "")).toBe(without.dynamicSuffix);
  expect(named.text.split(LINE)).toHaveLength(2);
  expect((await at(LINE, "standard")).text).not.toContain(LINE);
});
