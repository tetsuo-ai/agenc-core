import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createExecCommandTool } from "./exec-command.js";
import { createApplyPatchTool } from "../apply-patch/tool.js";
import { createFileBatchEditTool, createFileEditTool } from "./file-edit.js";
import { createFileWriteTool } from "./file-write.js";
import { getSessionReadSnapshot, SESSION_ID_ARG } from "./filesystem.js";
import { resetPrintedOutputsForTest } from "./printed-read-proof.js";
import { bindExplicitDangerBoundary } from "../../helpers/explicit-danger-boundary.js";
import { UnifiedExecProcessManager } from "../../unified-exec/process-manager.js";
import type { ExecCommandToolOutput } from "../../unified-exec/types.js";

let root: string;
let session: string;
let counter = 0;
const SOURCE = "export function toCents(amount) {\n\n  return Math.floor(amount * 100);\n}\n";

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agenc-light-proof-")));
  session = `light-proof-${process.pid}-${++counter}`;
  resetPrintedOutputsForTest();
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/money.js"), SOURCE);
  await writeFile(join(root, "src/other.js"), SOURCE.replace("toCents", "otherCents"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function exec(cmd: string, extra: Record<string, unknown> = {}) {
  const manager = new UnifiedExecProcessManager({ cwd: root });
  try {
    const tool = bindExplicitDangerBoundary(createExecCommandTool({
      cwd: root, allowedPaths: [root], lightMode: true, unifiedExecManager: manager,
    }));
    return await tool.execute({ cmd, ...extra, [SESSION_ID_ARG]: session });
  } finally { await manager.closeAll(); }
}
async function edit(file = join(root, "src/money.js"), old_string = "Math.floor") {
  return createFileEditTool({ allowedPaths: [root] }).execute({
    file_path: file, old_string, new_string: "Math.round", cwd: root, [SESSION_ID_ARG]: session,
  });
}

test.each([
  'for f in src/*.js; do echo "=== $f ==="; cat "$f"; done',
  'for f in src/money.js src/other.js; do cat -n "$f"; done',
  'for f in src/*.js; do nl -ba "$f"; done',
  'cd src && cat -n money.js other.js',
  'cd src && nl -ba money.js other.js',
  'cat src/money.js src/other.js',
  'cat -n src/money.js',
])("Light accepts edits after complete real shell output: %s", async cmd => {
  const result = await exec(cmd);
  expect(result.isError, String(result.content)).not.toBe(true);
  expect(String(result.content)).toContain("[exec exit_code=0]");
  const applied = await edit();
  expect(applied.isError, String(applied.content)).not.toBe(true);
  expect(await readFile(join(root, "src/money.js"), "utf8")).toBe(SOURCE.replace("Math.floor", "Math.round"));
  if (cmd.startsWith("for ")) {
    const other = await edit(join(root, "src/other.js"));
    expect(other.isError, String(other.content)).not.toBe(true);
  }
});

// Twelve lines, so no command below prints the whole file.
const LONG = SOURCE + Array.from({ length: 8 }, (_, line) => `// line ${line + 5}\n`).join("");
const LINE = "  return Math.floor(amount * 100);";
const ROUNDED = LINE.replace("floor", "round");
const target = () => ({ cwd: root, [SESSION_ID_ARG]: session });
const EDITS: Record<string, (oldText: string, newText: string) => Promise<{ content: unknown; isError?: boolean }>> = {
  "Edit": (old_string, new_string) => createFileEditTool({ allowedPaths: [root] })
    .execute({ file_path: join(root, "src/money.js"), old_string, new_string, ...target() }),
  "batch Edit": (oldText, newText) => createFileBatchEditTool({ allowedPaths: [root] })
    .execute({ path: "src/money.js", edits: [{ oldText, newText }], ...target() }),
  "apply_patch": (oldText, newText) => createApplyPatchTool({ cwd: root, allowedPaths: [root] })
    .execute({ input: `*** Begin Patch\n*** Update File: src/money.js\n@@\n-${oldText}\n+${newText}\n*** End Patch`, ...target() }),
};

test.each([
  "head -n 3 src/money.js",
  "sed -n '1,3p' src/money.js",
  "sed -n '2,8p' src/money.js",
  "grep -n -A 4 'floor' src/money.js",
  "grep -n -A 2 'Cents' src/money.js src/other.js",
  "cat -n src/money.js | head -n 3",
  "cd src && nl -ba money.js | sed -n '1,4p'",
  'for f in src/*.js; do echo "== $f"; head -n 3 "$f"; done',
])("Light accepts an edit of the lines a partial view showed: %s", async cmd => {
  const file = join(root, "src/money.js");
  for (const apply of Object.values(EDITS)) {
    session += "x";
    await writeFile(file, LONG);
    await exec(cmd);
    expect(getSessionReadSnapshot(session, file)).toBeUndefined();
    const result = await apply(LINE, ROUNDED);
    expect(result.isError, String(result.content)).not.toBe(true);
    expect(await readFile(file, "utf8")).toBe(LONG.replace("floor", "round"));
  }
});

test.each(Object.keys(EDITS))("Light refuses %s of a line no partial view showed", async name => {
  const file = join(root, "src/money.js");
  await writeFile(file, LONG);
  await exec("head -n 3 src/money.js");
  expect((await EDITS[name]!("// line 9", "// nine")).content).toContain("File has not been read yet");
  // One short line can stand in an output by coincidence, and one that did not come from the file proves nothing.
  await exec("wc -l src/money.js; echo '// line 9'; grep -n 'line 9' src/money.js");
  expect((await EDITS[name]!("// line 9", "// nine")).content).toContain("File has not been read yet");
  expect(await readFile(file, "utf8")).toBe(LONG);
});

test("a partial view does not cover an edit that also changes other lines", async () => {
  const file = join(root, "src/money.js");
  await writeFile(file, LONG + "// Math.floor is meant here\n");
  await exec("sed -n '1,6p' src/money.js");
  // Each occurrence counts: the last line was not shown.
  expect((await edit()).content).toContain("File has not been read yet");
  const all = await createFileEditTool({ allowedPaths: [root] })
    .execute({ file_path: file, old_string: LINE, new_string: ROUNDED, replace_all: true, ...target() });
  expect(all.content).toContain("File has not been read yet");
  const two = await createFileBatchEditTool({ allowedPaths: [root] })
    .execute({ path: file, edits: [{ oldText: LINE, newText: ROUNDED }, { oldText: "// line 9", newText: "// nine" }], ...target() });
  expect(two.content).toContain("File has not been read yet");
  const over = await createFileWriteTool({ allowedPaths: [root] }).execute({ file_path: file, content: "new\n", ...target() });
  expect(over.isError).toBe(true);
  const gone = await createApplyPatchTool({ cwd: root, allowedPaths: [root] })
    .execute({ input: "*** Begin Patch\n*** Delete File: src/money.js\n*** End Patch", ...target() });
  expect(gone.isError).toBe(true);
  expect(await readFile(file, "utf8")).toBe(LONG + "// Math.floor is meant here\n");
});

test("a partial view stops counting when the file changes after the command", async () => {
  const file = join(root, "src/money.js");
  await writeFile(file, LONG);
  await exec("sed -n '1,3p' src/money.js");
  await writeFile(file, LONG + "// unseen change\n");
  const later = new Date(Date.now() + 2000);
  await utimes(file, later, later);
  for (const apply of Object.values(EDITS)) expect((await apply(LINE, ROUNDED)).isError).toBe(true);
});

test("apply_patch may add lines after a context line a command showed", async () => {
  const file = join(root, "src/money.js");
  await writeFile(file, LONG);
  await exec("sed -n '1,3p' src/money.js");
  const add = (context: string) => createApplyPatchTool({ cwd: root, allowedPaths: [root] })
    .execute({ input: `*** Begin Patch\n*** Update File: src/money.js\n@@ ${context}\n+  // cents\n*** End Patch`, ...target() });
  expect((await add("// line 9")).content).toContain("File has not been read yet");
  const added = await add("export function toCents(amount) {");
  expect(added.isError, String(added.content)).not.toBe(true);
  expect(await readFile(file, "utf8")).toContain("  // cents\n");
});

test.each(["literal", "loop"])("Light refuses truncated %s output", async shape => {
  await exec(shape === "literal" ? "cat src/money.js" : 'for f in src/*.js; do cat -n "$f"; done', { max_output_tokens: 5 });
  expect((await edit()).isError).toBe(true);
});

test.each(["literal", "loop"])("Light refuses %s output that a later pipeline cap may offload", async shape => {
  const text = SOURCE + "// unseen padding\n".repeat(1000);
  await writeFile(join(root, "src/money.js"), text);
  const result = await exec(shape === "literal" ? "cat src/money.js" : 'for f in src/*.js; do cat "$f"; done');
  expect(String(result.content)).toContain(text); // no exec truncation: the later cap is the risk
  expect((await edit()).isError).toBe(true);
});

test("Light refuses a changed file even when the edit's old string still exists", async () => {
  await exec('for f in src/*.js; do cat -n "$f"; done');
  await writeFile(join(root, "src/money.js"), SOURCE + "// unseen change\n");
  const later = new Date(Date.now() + 2000);
  await utimes(join(root, "src/money.js"), later, later);
  expect((await edit()).isError).toBe(true);
});

test("Light refuses a workspace path swapped to an outside symlink after reading", async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "agenc-light-outside-")));
  try {
    const file = join(root, "src/money.js");
    const target = join(outside, "money.js");
    await writeFile(target, SOURCE);
    await exec('for f in src/*.js; do cat -n "$f"; done');
    await unlink(file);
    await symlink(target, file);
    expect((await edit()).isError).toBe(true);
    expect(await readFile(target, "utf8")).toBe(SOURCE);
    await exec(`cat ${target}`);
    expect((await edit(target)).isError).toBe(true);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

test("Light refuses a symlink swapped to unseen contents inside the workspace", async () => {
  const file = join(root, "src/money.js");
  await exec('for f in src/*.js; do cat -n "$f"; done');
  await writeFile(join(root, "replacement.js"), SOURCE + "// unseen target\n");
  await unlink(file);
  await symlink(join(root, "replacement.js"), file);
  expect((await edit()).isError).toBe(true);
});

test.each([
  { exitCode: null, exit_code: null, session_id: 7, process_id: 7 },
  // Defensively reject a live handle even when an inconsistent manager supplies an exit code.
  { session_id: 7 },
  { process_id: 7 },
  { timedOut: true },
])("Light refuses incomplete exec output: %j", async overrides => {
  const output: ExecCommandToolOutput = {
    output: SOURCE, stdout: SOURCE, stderr: "", exitCode: 0, exit_code: 0,
    durationMs: 1, wall_time_seconds: 0.001, timedOut: false, truncated: false,
    original_token_count: 20, ...overrides,
  };
  const manager = {
    execCommand: async () => output, shellPath: "/bin/bash", shellStartupHooksPresent: () => false,
  } as unknown as UnifiedExecProcessManager;
  const tool = bindExplicitDangerBoundary(createExecCommandTool({
    cwd: root, allowedPaths: [root], lightMode: true, unifiedExecManager: manager,
  }));
  await tool.execute({ cmd: "cat src/money.js", [SESSION_ID_ARG]: session });
  expect((await edit()).isError).toBe(true);
});

test.each(["cat src/money.js", 'for f in src/*.js; do cat "$f"; done'])("Light refuses output above an operator's lower offload threshold: %s", async cmd => {
  vi.stubEnv("AGENC_TOOL_RESULT_OFFLOAD_BYTES", "64");
  await exec(cmd);
  expect((await edit()).isError).toBe(true);
});

test.each(["cat src/money.js", "head -n 10 src/money.js", "sed -n '1,10p' src/money.js"])("Light does not count terminal sequences stripped from the displayed file: %s", async cmd => {
  await writeFile(join(root, "src/money.js"), `\u001b[31m${SOURCE}\u001b[0m`);
  await exec(cmd);
  expect((await edit()).isError).toBe(true);
});

test("Light refuses raw controls replaced by downstream display sanitization", async () => {
  await writeFile(join(root, "src/money.js"), `\u0001${SOURCE}`);
  await exec("cat src/money.js");
  expect((await edit()).isError).toBe(true);
});
