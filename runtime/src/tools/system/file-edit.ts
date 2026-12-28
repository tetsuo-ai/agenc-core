/**
 * `Edit` / `MultiEdit` — first-class string-replacement editors.
 *
 * Lifted from the upstream file-edit tool and
 * adapted to the AgenC tool contract. Behavior summary:
 *
 *   - Read-before-write enforcement via {@link isAuthorizingSessionRead}.
 *     The model must have called the AgenC read tool on the path earlier
 *     in the session — a full OR partial offset/limit read authorizes the
 *     edit; only an absent read or a synthetic partial view is rejected
 *     with the verbatim AgenC error string.
 *   - Modification-time check: if the file mtime advanced past the
 *     recorded read snapshot, the edit is rejected with AgenC's
 *     "modified since read" error so the model is forced to re-read.
 *   - Empty-old_string semantics:
 *       * empty + nonexistent path  → create empty target
 *       * empty + existing nonempty → reject ("file already exists")
 *       * empty + existing empty    → accept
 *   - `replace_all`: when true, every occurrence is replaced; when false
 *     a multi-match is rejected with an actionable error.
 *   - Quote normalization via {@link findActualString} — verbatim port from
 *     AgenC utils.ts. Smart quotes normalize so a model can match against
 *     typographic prose; dashes and non-ASCII spaces remain exact.
 *   - `old_string === new_string` is rejected with the verbatim
 *     AgenC error.
 *   - `.ipynb` files are rejected with a notebook-tool hint.
 *   - MultiEdit validates every operation against the in-memory result
 *     of previous operations, then writes once so failed batches leave
 *     the file untouched.
 *
 *   - DeepSeek Light uses the Edit batch shape {path, edits:[{oldText,newText}]}.
 *     Each exact, unique, nonempty match refers to the original file; overlapping
 *     ranges reject the whole batch. The same guards and write transaction apply.
 *
 * Errors are returned as plain text in `ToolResult.content` with
 * `isError: true` — no JSON envelope, matching the AgenC-style envelope
 * used elsewhere in AgenC's tool surface.
 *
 * @module
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import type { Tool, ToolExecutionInjectedArgs, ToolResult } from "../types.js";
import { plainTextErrorToolResult as errorResult } from "../results.js";
import { createToolEffectDispositionEvidence, settledNoEffectToolResult } from "../effect-boundary.js";
import { buildFileMutationMetadata } from "../result-metadata.js";
import {
  sessionPlanFileAuthority,
} from "../../planning/session-plan-authority.js";
import {
  getSessionReadSnapshot,
  recordSessionRead,
  resolveSessionId,
  safePathAllowingSessionPlanFile,
} from "./filesystem.js";
import { readBeforeWriteMessage, unreadFilePreflight } from "./read-before-write.js";
import { provePrintedRead, provePrintedLines } from "./printed-read-proof.js";
import { proveOwnShellWrite } from "./own-shell-changes.js";
import { checkMemorySecrets } from "../../memory/privacy.js";
import {
  FILE_TOOL_PATH_SCHEMA,
  workspaceRelativeToolPath,
} from "./agent-path-hints.js";
import { checkToolPathPermission } from "../../permissions/path-validation.js";
import { sessionDurableMemoryDirectoriesOf } from "../../services/extractMemories/memory-paths.js";
import { collectEditFeedback } from "../../services/lsp/fileNotifications.js";
import { nonEmptyString as asNonEmptyString } from "../../utils/stringUtils.js";
import { WorkspaceMutationError } from "../../workspace/mutation-error.js";
import { type WorkspaceFileMutationTestHooks } from "../../workspace/file-mutation-transaction.js";
import { describeWorkspaceMutationNoEffect, workspaceMutationNoEffectEvidence } from "../../workspace/file-mutation-evidence.js";
import { executeWorkspaceFileMutation } from "../../workspace/lazy-file-mutation.js";
import { boundTargetFor, observeFileTarget, type ObservedFileTarget } from "../bound-targets.js";

export const FILE_EDIT_TOOL_NAME = "Edit";
export const FILE_MULTI_EDIT_TOOL_NAME = "MultiEdit";

const FILE_UNEXPECTEDLY_MODIFIED_ERROR =
  "File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.";

const SESSION_ID_MISSING_ERROR =
  "file_edit was invoked without a session id. The runtime injects this automatically; if you are calling the tool from a unit test, pass __testBypassSessionGuard:true to opt out of read-before-write enforcement.";

function preMutationErrorResult(
  message: string,
  toolName: typeof FILE_EDIT_TOOL_NAME | typeof FILE_MULTI_EDIT_TOOL_NAME,
): ToolResult {
  return {
    ...errorResult(message),
    effectDisposition: createToolEffectDispositionEvidence({
      disposition: "confirmed_no_effect",
      evidenceKind: "boundary_not_crossed",
      evidenceRef: `tool:${toolName}:pre-mutation`,
      evidenceMaterial: message,
    }),
  };
}

/**
 * Test-only opt-out of the read-before-write session guard. Production
 * callers must NEVER set this — the canonical tool surface
 * (canonicalToolSurface.ts) injects SESSION_ID_ARG automatically via
 * getSessionId(). Tests that exercise the tool at the execute boundary
 * without spinning up a full session lifecycle can pass
 * `__testBypassSessionGuard:true`.
 *
 * Defense in depth: the flag is ONLY honored when NODE_ENV === "test".
 * The runtime's tool-call dispatch path does not enforce the JSON
 * schema's `additionalProperties: false`, so a malicious model could
 * include this arg key and reach `tool.execute(args)` with the flag
 * set. Gating on NODE_ENV closes that vector — in production builds
 * the flag is always treated as absent regardless of what the model
 * sends.
 *
 * The previous behavior silently skipped the read-before-write check
 * whenever sessionId was undefined, which masked any production code
 * path that lost the session id (e.g., a future SDK consumer that
 * bypasses canonicalToolSurface). Failing loud is safer.
 */
const TEST_BYPASS_SESSION_GUARD_ARG = "__testBypassSessionGuard";

function shouldBypassSessionGuard(args: Record<string, unknown>): boolean {
  if (process.env.NODE_ENV !== "test") return false;
  return args[TEST_BYPASS_SESSION_GUARD_ARG] === true;
}

function linePrefixUsage(sparse: boolean): string {
  return sparse
    ? "FileRead output puts a N→ line-number prefix on the first line, every tenth line and the last line; it is not part of the file. Match the file content exactly, with its indentation, and never include a prefix in old_string or new_string."
    : "Copy old_string from the file exactly, with its indentation, and without the line-number prefix (number and tab) of FileRead output.";
}

const READ_FIRST_USAGE =
  "Read the file first in this session, with FileRead or with exec_command output that printed it whole; an edit to a file you have not read fails.";

const fileEditDescription = (sparse: boolean): string => `Replace an exact old_string in a file with new_string.
- ${READ_FIRST_USAGE}
- ${linePrefixUsage(sparse)}
- old_string must be unique in the file: add surrounding lines to make it unique, or set replace_all to change every occurrence (renaming, for example).
- Prefer editing existing files to creating new ones.`;

const FILE_MULTI_EDIT_DESCRIPTION = `Apply several exact string replacements to one file, in order, each to the result of the one before.
- ${READ_FIRST_USAGE}
- Each old_string must be unique in the file when its edit applies, unless that edit sets replace_all.
- The file is written only if every edit succeeds; otherwise it is left unchanged.`;

// V8/Bun string length cap. 1 GiB stat-size guard prevents OOM on
// gigabyte files. Lifted from the upstream file-edit guard.
const MAX_EDIT_FILE_SIZE = 1024 * 1024 * 1024;

// ── quote normalization (lifted from AgenC utils.ts) ─────────────

const LEFT_SINGLE_CURLY_QUOTE = "‘";
const RIGHT_SINGLE_CURLY_QUOTE = "’";
const LEFT_DOUBLE_CURLY_QUOTE = "“";
const RIGHT_DOUBLE_CURLY_QUOTE = "”";

/**
 * Normalize curly quotes to their ASCII equivalents. Lifted from the
 * upstream `normalizeQuotes` helper.
 */
function normalizeQuotes(str: string): string {
  return str
    .replaceAll(LEFT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(RIGHT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(LEFT_DOUBLE_CURLY_QUOTE, '"')
    .replaceAll(RIGHT_DOUBLE_CURLY_QUOTE, '"');
}

/**
 * Verbatim port of the upstream `findActualString` helper. When
 * `searchString` is not literally present in `fileContent`, retry with
 * a quote-normalized comparison and return the actual byte range from
 * the file at the matching offset.
 *
 * Returns `null` when no match exists under either pass.
 */
export function findActualString(
  fileContent: string,
  searchString: string,
): string | null {
  if (fileContent.includes(searchString)) {
    return searchString;
  }
  const normalizedSearch = normalizeQuotes(searchString);
  const normalizedFile = normalizeQuotes(fileContent);
  const idx = normalizedFile.indexOf(normalizedSearch);
  if (idx < 0) return null;
  return fileContent.substring(idx, idx + searchString.length);
}

function isOpeningQuoteContext(
  chars: readonly string[],
  index: number,
): boolean {
  if (index === 0) return true;
  const prev = chars[index - 1];
  return (
    prev === " " ||
    prev === "\t" ||
    prev === "\n" ||
    prev === "\r" ||
    prev === "(" ||
    prev === "[" ||
    prev === "{" ||
    prev === "—" ||
    prev === "–"
  );
}

function applyCurlyDoubleQuotes(str: string): string {
  const chars = [...str];
  return chars
    .map((char, index) => {
      if (char !== '"') return char;
      return isOpeningQuoteContext(chars, index)
        ? LEFT_DOUBLE_CURLY_QUOTE
        : RIGHT_DOUBLE_CURLY_QUOTE;
    })
    .join("");
}

function applyCurlySingleQuotes(str: string): string {
  const chars = [...str];
  return chars
    .map((char, index) => {
      if (char !== "'") return char;
      const prev = index > 0 ? chars[index - 1] : undefined;
      const next = index < chars.length - 1 ? chars[index + 1] : undefined;
      const isContraction =
        prev !== undefined &&
        next !== undefined &&
        /\p{L}/u.test(prev) &&
        /\p{L}/u.test(next);
      if (isContraction) return RIGHT_SINGLE_CURLY_QUOTE;
      return isOpeningQuoteContext(chars, index)
        ? LEFT_SINGLE_CURLY_QUOTE
        : RIGHT_SINGLE_CURLY_QUOTE;
    })
    .join("");
}

function preserveQuoteStyle(
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  if (oldString === actualOldString) return newString;

  const hasDoubleQuotes =
    actualOldString.includes(LEFT_DOUBLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_DOUBLE_CURLY_QUOTE);
  const hasSingleQuotes =
    actualOldString.includes(LEFT_SINGLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_SINGLE_CURLY_QUOTE);
  if (!hasDoubleQuotes && !hasSingleQuotes) return newString;

  let result = newString;
  if (hasDoubleQuotes) result = applyCurlyDoubleQuotes(result);
  if (hasSingleQuotes) result = applyCurlySingleQuotes(result);
  return result;
}

// ── tool config / errors ──────────────────────────────────────────────

export interface FileEditToolConfig extends WorkspaceFileMutationTestHooks {
  readonly lightMode?: boolean;
  /** Allowed path prefixes (required). */
  readonly allowedPaths: readonly string[];
  /** FileRead numbers only some lines (the session's `AGENC_SPARSE_LINE_NUMBERS`). */
  readonly sparseLineNumbers?: boolean;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

interface EditArgs extends ToolExecutionInjectedArgs {
  readonly file_path?: unknown;
  readonly old_string?: unknown;
  readonly new_string?: unknown;
  readonly replace_all?: unknown;
  readonly cwd?: unknown;
}

interface MultiEditArgs extends ToolExecutionInjectedArgs {
  readonly file_path?: unknown;
  readonly edits?: unknown;
  readonly cwd?: unknown;
}

interface ResolvedEditInputs {
  readonly file_path: string;
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all: boolean;
}

interface ResolvedMultiEdit {
  readonly old_string: string;
  readonly new_string: string;
  readonly replace_all: boolean;
}

interface ResolvedMultiEditInputs {
  readonly file_path: string;
  readonly edits: readonly ResolvedMultiEdit[];
}

type LineEndingType = "CRLF" | "LF";

function validateInputs(
  args: EditArgs,
): ResolvedEditInputs | { error: string } {
  const filePath = asNonEmptyString(args.file_path);
  if (!filePath) {
    return { error: "file_path must be a non-empty string" };
  }
  const oldString = asString(args.old_string);
  if (oldString === undefined) {
    return { error: "old_string must be a string" };
  }
  const newString = asString(args.new_string);
  if (newString === undefined) {
    return { error: "new_string must be a string" };
  }
  return {
    file_path: filePath,
    old_string: oldString,
    new_string: newString,
    replace_all: args.replace_all === true,
  };
}

const EDIT_SHAPE_KEYS: ReadonlySet<string> = new Set([
  "file_path",
  "old_string",
  "new_string",
  "replace_all",
]);

/**
 * MultiEdit's `reshapeModelArgs`: a call in Edit's argument shape is one edit.
 *
 * Models used to other harnesses call MultiEdit as
 * `{ file_path, old_string, new_string }`, sometimes with `replace_all`, and
 * no `edits` array. That becomes
 * `{ file_path, edits: [{ old_string, new_string, replace_all? }] }`, and only
 * when all of these hold:
 * - `edits` is absent;
 * - `file_path`, `old_string` and `new_string` are all present;
 * - no other key is present except an optional `replace_all`.
 * Anything else returns undefined, so the call keeps its original validation
 * error. Value types are not checked here: the runtime validates the folded
 * value strictly, and a failure there also keeps the original error.
 */
export function foldEditShapedMultiEditArgs(
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (
    Object.hasOwn(args, "edits") ||
    !Object.hasOwn(args, "file_path") ||
    !Object.hasOwn(args, "old_string") ||
    !Object.hasOwn(args, "new_string") ||
    !Object.keys(args).every((key) => EDIT_SHAPE_KEYS.has(key))
  ) {
    return undefined;
  }
  return {
    file_path: args.file_path,
    edits: [
      {
        old_string: args.old_string,
        new_string: args.new_string,
        ...(Object.hasOwn(args, "replace_all")
          ? { replace_all: args.replace_all }
          : {}),
      },
    ],
  };
}

function validateMultiEditInputs(
  args: MultiEditArgs,
): ResolvedMultiEditInputs | { error: string } {
  const filePath = asNonEmptyString(args.file_path);
  if (!filePath) {
    return { error: "file_path must be a non-empty string" };
  }
  if (!Array.isArray(args.edits) || args.edits.length === 0) {
    return { error: "edits must be a non-empty array" };
  }

  const edits: ResolvedMultiEdit[] = [];
  for (let i = 0; i < args.edits.length; i += 1) {
    const edit = args.edits[i];
    if (edit === null || typeof edit !== "object" || Array.isArray(edit)) {
      return { error: `edits[${i}] must be an object` };
    }
    const rawEdit = edit as Record<string, unknown>;
    const oldString = asString(rawEdit.old_string);
    if (oldString === undefined) {
      return { error: `edits[${i}].old_string must be a string` };
    }
    const newString = asString(rawEdit.new_string);
    if (newString === undefined) {
      return { error: `edits[${i}].new_string must be a string` };
    }
    if (
      rawEdit.replace_all !== undefined &&
      typeof rawEdit.replace_all !== "boolean"
    ) {
      return {
        error: `edits[${i}].replace_all must be a boolean when provided`,
      };
    }
    edits.push({
      old_string: oldString,
      new_string: newString,
      replace_all: rawEdit.replace_all === true,
    });
  }

  return { file_path: filePath, edits };
}

/** Parse the model's compact shape without copying or changing runtime-owned args. */
function validateBatchEditInputs(args: MultiEditArgs & { readonly path?: unknown }): ResolvedMultiEditInputs | { error: string } {
  const path = asNonEmptyString(args.path);
  if (!path) return { error: "path must be a non-empty string" };
  if (!Array.isArray(args.edits) || args.edits.length === 0) return { error: "edits must be a non-empty array" };
  const edits: ResolvedMultiEdit[] = [];
  for (const [i, edit] of args.edits.entries()) {
    if (edit === null || typeof edit !== "object" || Array.isArray(edit)) return { error: `edits[${i}] must be an object` };
    if (typeof edit.oldText !== "string" || edit.oldText.length === 0) return { error: `edits[${i}].oldText must be a non-empty string` };
    if (typeof edit.newText !== "string") return { error: `edits[${i}].newText must be a string` };
    edits.push({ old_string: edit.oldText, new_string: edit.newText, replace_all: false });
  }
  return { file_path: path, edits };
}

/** Locate every exact range before constructing the result; inserted text is never searched. */
function applyOriginalDisjointEdits(original: string, edits: readonly ResolvedMultiEdit[]): { updated: string } | { error: string } {
  const ranges: { start: number; end: number; replacement: string; index: number }[] = [];
  for (const [index, edit] of edits.entries()) {
    const start = original.indexOf(edit.old_string);
    if (start < 0) return { error: `Edit ${index + 1}: oldText not found in the original file. Nothing was written.` };
    if (original.indexOf(edit.old_string, start + 1) >= 0) return { error: `Edit ${index + 1}: oldText is not unique in the original file; include more context. Nothing was written.` };
    ranges.push({ start, end: start + edit.old_string.length, replacement: edit.new_string, index });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i += 1) {
    const previous = ranges[i - 1]!;
    const current = ranges[i]!;
    if (current.start < previous.end) return { error: `Edits ${previous.index + 1} and ${current.index + 1} overlap or nest. Merge them into one edit. Nothing was written.` };
  }
  let updated = original;
  for (const range of ranges.reverse()) updated = updated.slice(0, range.start) + range.replacement + updated.slice(range.end);
  if (updated === original) return { error: "No changes to make: the batch produces the original contents. Nothing was written." };
  return { updated };
}

interface FileSnapshot {
  readonly exists: boolean;
  readonly content: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly encoding: BufferEncoding;
  readonly lineEndings: LineEndingType;
}

function detectEncoding(buffer: Buffer): BufferEncoding {
  return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe
    ? "utf16le"
    : "utf8";
}

function detectLineEndings(content: string): LineEndingType {
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] !== "\n") continue;
    if (i > 0 && content[i - 1] === "\r") crlfCount += 1;
    else lfCount += 1;
  }
  return crlfCount > lfCount ? "CRLF" : "LF";
}

function encodeForOriginalFormat(
  content: string,
  lineEndings: LineEndingType,
): string {
  if (lineEndings !== "CRLF") return content;
  return content.replaceAll("\r\n", "\n").split("\n").join("\r\n");
}

async function readFileSnapshot(absolutePath: string): Promise<FileSnapshot> {
  try {
    const fileStats = await stat(absolutePath);
    if (!fileStats.isFile()) {
      throw new Error(`Path is not a regular file: ${absolutePath}`);
    }
    const buffer = await readFile(absolutePath);
    const encoding = detectEncoding(buffer);
    const rawText = buffer.toString(encoding);
    // Normalize CRLF→LF for matching because Read output is LF-normalized,
    // but retain the original format for the final write.
    const text = rawText.replaceAll("\r\n", "\n");
    return {
      exists: true,
      content: text,
      mtimeMs:
        typeof fileStats.mtimeMs === "number" &&
        Number.isFinite(fileStats.mtimeMs)
          ? fileStats.mtimeMs
          : 0,
      size: fileStats.size,
      encoding,
      lineEndings: detectLineEndings(rawText),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return {
        exists: false,
        content: "",
        mtimeMs: 0,
        size: 0,
        encoding: "utf8",
        lineEndings: "LF",
      };
    }
    throw err;
  }
}

async function coordinateFileWrite(
  input: {
    readonly absolutePath: string;
    readonly source: "file_edit" | "file_multi_edit";
    readonly beforeText: string;
    readonly afterText: string;
    readonly observedEncoding?: BufferEncoding;
    readonly testHooks?: WorkspaceFileMutationTestHooks;
    /** The target the call was checked against (tools/bound-targets.ts). */
    readonly expectedTarget?: ObservedFileTarget;
  },
  write: () => Promise<void>,
): Promise<ToolResult | null> {
  await executeWorkspaceFileMutation({
    path: input.absolutePath,
    afterText: input.afterText,
    write,
    ...(input.expectedTarget !== undefined ? { expectedTarget: input.expectedTarget } : {}),
    decodeObserved: (content) =>
      content
        .toString(input.observedEncoding ?? "utf8")
        .replaceAll("\r\n", "\n"),
    ...(input.testHooks !== undefined ? { testHooks: input.testHooks } : {}),
  });
  return null;
}

function comparableSessionContent(
  snapshot: ReturnType<typeof getSessionReadSnapshot>,
): string | undefined {
  const content =
    typeof snapshot?.rawContent === "string"
      ? snapshot.rawContent
      : snapshot?.content;
  return typeof content === "string"
    ? content.replaceAll("\r\n", "\n")
    : undefined;
}

/**
 * Read-before-write authorization predicate. ANY real read of the path —
 * full OR partial offset/limit window — authorizes a subsequent edit; the
 * gate only exists to force the model to observe real bytes before
 * mutating. We reject only when no snapshot exists at all, or when the
 * snapshot is a SYNTHETIC partial view (`isPartialView === true`), which is
 * an auto-injected processed view that never reflected real disk bytes the
 * model chose to read. This mirrors {@link hasSessionRead}. The separate
 * mtime-staleness check below still independently rejects stale edits.
 */
function isAuthorizingSessionRead(
  snapshot: ReturnType<typeof getSessionReadSnapshot>,
): boolean {
  return snapshot !== undefined && snapshot.isPartialView !== true;
}

async function writeFileCreatingParents(
  absolutePath: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content, "utf8");
}

/**
 * Sentinel thrown by writeFilePreservingSnapshot when the on-disk
 * mtime advanced between the snapshot read and the write. The caller
 * surfaces this as a clean error result so the model knows the edit
 * was rejected because of a concurrent modification, NOT a transient
 * I/O failure.
 */
class ConcurrentFileModificationError extends Error {
  readonly code = "concurrent_file_modification" as const;
  constructor(public readonly path: string) {
    super(
      `${path} was modified between snapshot read and write: refusing to overwrite to avoid silent data loss.`,
    );
    this.name = "ConcurrentFileModificationError";
  }
}

/**
 * Convert any thrown error from a writeFilePreservingSnapshot call
 * into a model-facing error message. Concurrent-modification errors
 * get a specific recovery hint (re-Read the file); other errors fall
 * through to the generic "Failed to write file" prefix.
 */
function formatWriteFileError(err: unknown): string {
  if (
    err instanceof WorkspaceMutationError &&
    err.code === "MUTATION_AUDIT_FAILED"
  ) {
    return err.message;
  }
  if (err instanceof ConcurrentFileModificationError) {
    return [
      `${err.path} was modified by another writer between Read and Edit.`,
      "The edit was rejected to prevent silent data loss.",
      "Re-Read the file to refresh its contents, then retry the edit.",
    ].join(" ");
  }
  const message = err instanceof Error ? err.message : String(err);
  return `Failed to write file: ${message}`;
}

/**
 * A failure thrown by the mutation transaction: settled as no-effect when the
 * transaction proved the file unchanged (#2500), otherwise an unknown outcome
 * that the settlement supervisor must review.
 */
function mutationErrorResult(
  err: unknown,
  message: string,
  toolName: typeof FILE_EDIT_TOOL_NAME | typeof FILE_MULTI_EDIT_TOOL_NAME,
): ToolResult {
  const evidence = workspaceMutationNoEffectEvidence(err);
  if (evidence === undefined) return errorResult(message);
  return settledNoEffectToolResult({
    toolName,
    message: `${message} ${describeWorkspaceMutationNoEffect(evidence)}`,
    evidence,
  });
}

function formatCreateFileError(err: unknown): string {
  if (
    err instanceof WorkspaceMutationError &&
    err.code === "MUTATION_AUDIT_FAILED"
  ) {
    return err.message;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `Failed to create file: ${message}`;
}

async function writeFilePreservingSnapshot(
  absolutePath: string,
  content: string,
  snapshot: FileSnapshot,
): Promise<void> {
  // Re-stat immediately before the write to detect concurrent edits
  // that landed between the snapshot read and now. This narrows the
  // TOCTOU window to a single syscall pair (stat then write). It is
  // not bulletproof — a writer that sneaks in between the stat and
  // the writeFile syscall here would still race — but it eliminates
  // the multi-await window where the runtime did a snapshot, then a
  // session-cache lookup, then an mtime check, then validate edit,
  // then write, all interleaved with other awaits.
  //
  // Skipped for non-existing files (snapshot.exists === false) because
  // the caller routes those through writeFileCreatingParents instead;
  // this codepath is for "edit an existing file we just snapshotted."
  if (snapshot.exists) {
    try {
      const current = await stat(absolutePath);
      if (
        typeof current.mtimeMs === "number" &&
        Number.isFinite(current.mtimeMs) &&
        current.mtimeMs > snapshot.mtimeMs
      ) {
        throw new ConcurrentFileModificationError(absolutePath);
      }
    } catch (err) {
      if (err instanceof ConcurrentFileModificationError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // File was deleted between snapshot and write — treat as
        // concurrent modification.
        throw new ConcurrentFileModificationError(absolutePath);
      }
      // Unexpected stat failure — fall through and let writeFile
      // surface the underlying error.
    }
  }
  await writeFile(
    absolutePath,
    encodeForOriginalFormat(content, snapshot.lineEndings),
    snapshot.encoding,
  );
}

/**
 * Record the post-write content as the session's view of the file so the
 * per-turn changed-files attachment producer
 * (`runtime/src/prompts/attachments/changed-files.ts`) does not fire a
 * spurious diff on the next turn for the file we just wrote.
 *
 * Best-effort — a failed stat falls back to wall-clock time, and a
 * missing sessionId is a no-op (matches AgenC's
 * `recordOnDiskWriteForFreshState` defensive shape).
 */
async function snapshotPostWrite(
  sessionId: string | undefined,
  absolutePath: string,
  content: string,
): Promise<void> {
  if (sessionId === undefined) return;
  let mtimeMs: number = Date.now();
  try {
    const post = await stat(absolutePath);
    if (Number.isFinite(post.mtimeMs)) mtimeMs = post.mtimeMs;
  } catch {
    // Fall back to wall clock.
  }
  recordSessionRead(sessionId, absolutePath, {
    content,
    rawContent: content,
    timestamp: mtimeMs,
    viewKind: "full",
  });
}

function applyEdit(
  fileContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { updated: string; replacements: number } {
  let search = oldString;
  // Donor parity: deleting a string that appears before a newline removes
  // that following newline too. This is deliberately substring-based, so
  // inline `oldString + "\n"` matches join the surrounding lines.
  const stripTrailingNewline =
    newString === "" &&
    !oldString.endsWith("\n") &&
    fileContent.includes(`${oldString}\n`);
  if (stripTrailingNewline) search = `${oldString}\n`;

  const updated = replaceAll
    ? fileContent.replaceAll(search, () => newString)
    : fileContent.replace(search, () => newString);
  return {
    updated,
    replacements: countReplacementOccurrences(fileContent, search, replaceAll),
  };
}

function countReplacementOccurrences(
  fileContent: string,
  search: string,
  replaceAll: boolean,
): number {
  if (search === "") return 0;
  if (!replaceAll) return fileContent.includes(search) ? 1 : 0;
  let count = 0;
  let from = 0;
  while (true) {
    const idx = fileContent.indexOf(search, from);
    if (idx < 0) return count;
    count += 1;
    from = idx + search.length;
  }
}

function applyValidatedEdit(
  fileContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { updated: string; replacements: number } | { error: string } {
  const actualOldString = findActualString(fileContent, oldString);
  if (actualOldString === null) {
    return {
      error: `String to replace not found in file.\nString: ${oldString}`,
    };
  }

  let matches = 0;
  let from = 0;
  while (true) {
    const idx = fileContent.indexOf(actualOldString, from);
    if (idx < 0) break;
    matches += 1;
    from = idx + actualOldString.length;
    if (!replaceAll && matches > 1) break;
  }
  if (matches === 0) {
    return {
      error: `String to replace not found in file.\nString: ${oldString}`,
    };
  }
  if (!replaceAll && matches > 1) {
    return {
      error: `Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${oldString}`,
    };
  }

  const actualNewString = preserveQuoteStyle(
    oldString,
    actualOldString,
    newString,
  );

  const applied = applyEdit(
    fileContent,
    actualOldString,
    actualNewString,
    replaceAll,
  );
  if (applied.updated === fileContent) {
    return {
      error:
        "No changes to make: old_string and new_string are exactly the same.",
    };
  }
  return applied;
}

/**
 * Format a successful-edit result line. Mirrors the upstream
 * tool-result mapper,
 * adapted for AgenC's plain-text content envelope.
 */
function successText(filePath: string, replaceAll: boolean): string {
  return replaceAll
    ? `The file ${filePath} has been updated. All occurrences were successfully replaced.`
    : `The file ${filePath} has been updated successfully.`;
}

function multiEditSuccessText(
  filePath: string,
  edits: number,
  replacements: number,
): string {
  const editLabel = edits === 1 ? "edit" : "edits";
  const replacementLabel = replacements === 1 ? "replacement" : "replacements";
  return `The file ${filePath} has been updated successfully. ${edits} ${editLabel} applied with ${replacements} ${replacementLabel}.`;
}

export function createFileEditTool(config: FileEditToolConfig): Tool {
  return {
    name: FILE_EDIT_TOOL_NAME,
    description: fileEditDescription(config.sparseLineNumbers === true),
    metadata: {
      family: "filesystem",
      source: "builtin",
      keywords: ["edit", "replace", "string", "patch"],
      preferredProfiles: ["coding"],
      hiddenByDefault: false,
      mutating: true,
      deferred: false,
    },
    requiresApproval: true,
    recoveryCategory: "side-effecting",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description:
            FILE_TOOL_PATH_SCHEMA,
        },
        old_string: {
          type: "string",
          description: "Exact text to replace; unique in the file unless replace_all is true.",
        },
        new_string: {
          type: "string",
          description: "The replacement text.",
        },
        replace_all: {
          type: "boolean",
          description: "Replace every occurrence (default false).",
        },
      },
      required: ["file_path", "old_string", "new_string"],
      additionalProperties: false,
    },
    preflight(args) {
      const validated = validateInputs(args);
      if ("error" in validated) return { code: "invalid_edit", message: validated.error };
      return unreadFilePreflight(args, [validated.file_path], config.allowedPaths[0] ?? process.cwd(), config.allowedPaths);
    },
    observeTargets(input) {
      const filePath = asNonEmptyString((input as EditArgs).file_path);
      if (!filePath) return [];
      const cwd = asNonEmptyString(input.cwd) ?? config.allowedPaths[0] ?? process.cwd();
      return [observeFileTarget(isAbsolute(filePath) ? filePath : resolve(cwd, filePath))];
    },
    checkPermissions(input, context) {
      const args = input as EditArgs;
      const filePath = asNonEmptyString(args.file_path);
      if (!filePath) {
        return {
          behavior: "ask",
          message: "file_path must be a non-empty string",
        };
      }
      const cwd =
        asNonEmptyString(args.cwd) ?? config.allowedPaths[0] ?? process.cwd();
      return checkToolPathPermission({
        toolName: FILE_EDIT_TOOL_NAME,
        input: input as Record<string, unknown>,
        path: filePath,
        cwd,
        context: context.getAppState().toolPermissionContext,
        operationType: asString(args.old_string) === "" ? "create" : "write",
        extraWorkingDirectories: config.allowedPaths,
        planFileAuthority: sessionPlanFileAuthority(context.session),
        durableMemory: sessionDurableMemoryDirectoriesOf(context.session, cwd),
      });
    },
    async execute(rawArgs: Record<string, unknown>): Promise<ToolResult> {
      const args = rawArgs as EditArgs;
      const validated = validateInputs(args);
      if ("error" in validated) {
        return preMutationErrorResult(validated.error, FILE_EDIT_TOOL_NAME);
      }
      const { file_path, old_string, new_string, replace_all } = validated;
      const displayPath = workspaceRelativeToolPath(file_path, config.allowedPaths[0], config.lightMode === true);

      // Verbatim from AgenC FileEditTool.ts:148-156.
      if (old_string === new_string) {
        return preMutationErrorResult(
          "No changes to make: old_string and new_string are exactly the same.",
          FILE_EDIT_TOOL_NAME,
        );
      }

      // Resolve relative paths against the first allowed root before
      // safePath so a workspace-relative `src/foo.ts` is accepted by
      // the same allowlist that absolute paths run through.
      const cwd =
        asNonEmptyString(rawArgs.cwd) ??
        config.allowedPaths[0] ??
        process.cwd();
      const candidatePath = isAbsolute(file_path)
        ? file_path
        : resolve(cwd, file_path);
      // The file this call was checked against before any prompt.
      const expectedTarget = boundTargetFor(rawArgs, candidatePath);

      // For nonexistent paths, safePath() canonicalizes the deepest
      // existing parent — so creation under an allowed root still
      // resolves correctly. Same trick filesystem.ts uses for
      // writeFile creates.
      const safe = await safePathAllowingSessionPlanFile(
        candidatePath,
        config.allowedPaths,
        rawArgs,
      );
      if (!safe.safe) {
        return preMutationErrorResult(
          `Access denied: ${safe.reason}`,
          FILE_EDIT_TOOL_NAME,
        );
      }
      const absoluteFilePath = safe.resolved;
      // Durable memory is plain text under $AGENC_HOME that re-enters later
      // prompts: never persist a secret there.
      const secretError = checkMemorySecrets(absoluteFilePath, new_string);
      if (secretError !== null) {
        return preMutationErrorResult(secretError, FILE_EDIT_TOOL_NAME);
      }

      // Reject .ipynb. AgenC has no notebook tool today, but pointing
      // the model at a "notebook-specific tool" still saves it from
      // corrupting the JSON envelope of an ipynb with raw text edits.
      if (absoluteFilePath.endsWith(".ipynb")) {
        return preMutationErrorResult(
          "File is a Jupyter Notebook. Use a notebook-specific tool to edit Jupyter notebooks.",
          FILE_EDIT_TOOL_NAME,
        );
      }

      // Snapshot the file (or note it's missing). All later branching
      // depends on this single read so the post-validation write race
      // window is minimized.
      let snapshot: FileSnapshot;
      try {
        snapshot = await readFileSnapshot(absoluteFilePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return preMutationErrorResult(
          `Failed to read file: ${message}`,
          FILE_EDIT_TOOL_NAME,
        );
      }

      // OOM guard.
      if (snapshot.exists && snapshot.size > MAX_EDIT_FILE_SIZE) {
        return preMutationErrorResult(
          `File is too large to edit (${snapshot.size} bytes). Maximum editable file size is ${MAX_EDIT_FILE_SIZE} bytes.`,
          FILE_EDIT_TOOL_NAME,
        );
      }

      // Empty old_string + nonexistent file → file creation.
      // Verbatim semantics from AgenC FileEditTool.ts:223-228.
      if (!snapshot.exists && old_string === "") {
        try {
          const rejected = await coordinateFileWrite(
            {
              absolutePath: absoluteFilePath,
              source: "file_edit",
              beforeText: "",
              afterText: new_string,
              testHooks: config,
              ...(expectedTarget !== undefined ? { expectedTarget } : {}),
            },
            () => writeFileCreatingParents(absoluteFilePath, new_string),
          );
          if (rejected !== null) return rejected;
        } catch (err) {
          return mutationErrorResult(err, formatCreateFileError(err), FILE_EDIT_TOOL_NAME);
        }
        await snapshotPostWrite(
          resolveSessionId(rawArgs),
          absoluteFilePath,
          new_string,
        );
        const lspFeedback = await collectEditFeedback(absoluteFilePath, new_string);
        return {
          content: `Created file ${displayPath}.${lspFeedback}`,
          metadata: buildFileMutationMetadata({
            filePath: file_path,
            operation: "create",
            beforeText: "",
            afterText: new_string,
          }),
        };
      }

      // Nonexistent file with non-empty old_string → error. The hint
      // is intentionally simpler than AgenC's "did you mean X?"
      // suggestion — that path needed cwd-aware fuzzy file lookup
      // helpers we don't have wired into this tool yet.
      if (!snapshot.exists) {
        return preMutationErrorResult(
          `File does not exist: ${file_path}. To create a new file, pass an empty old_string.`,
          FILE_EDIT_TOOL_NAME,
        );
      }

      // Read-before-write enforcement. Existing files require a real read
      // snapshot — a full OR partial offset/limit read authorizes the edit;
      // only an absent read or a synthetic partial view is rejected.
      //
      // Production callers MUST inject a session id via SESSION_ID_ARG
      // (canonicalToolSurface.ts:mapCanonicalInput does this from
      // getSessionId() automatically). The previous behavior silently
      // skipped this check when sessionId was undefined, which masked
      // any production path that lost the session id. Tests can opt
      // out explicitly via __testBypassSessionGuard:true.
      const sessionId = resolveSessionId(rawArgs);
      const bypassSessionGuard = shouldBypassSessionGuard(rawArgs);
      let recordedSnapshot: ReturnType<typeof getSessionReadSnapshot> =
        undefined;
      if (sessionId !== undefined) {
        recordedSnapshot = getSessionReadSnapshot(sessionId, absoluteFilePath);
        // A file the model saw whole in a recent exec_command result counts as
        // read, and so does one a command of the session made and left as is.
        if (
          !isAuthorizingSessionRead(recordedSnapshot) &&
          (await provePrintedRead(sessionId, absoluteFilePath, config.allowedPaths, rawArgs) ||
            await proveOwnShellWrite(sessionId, absoluteFilePath, config.allowedPaths, rawArgs))
        ) {
          recordedSnapshot = getSessionReadSnapshot(sessionId, absoluteFilePath);
        }
        // So do the lines this edit replaces, when a command showed exactly those.
        if (!isAuthorizingSessionRead(recordedSnapshot) && !replace_all) {
          recordedSnapshot = await provePrintedLines(sessionId, absoluteFilePath, [old_string], config.allowedPaths, rawArgs) ?? recordedSnapshot;
        }
        if (!isAuthorizingSessionRead(recordedSnapshot)) {
          return preMutationErrorResult(
            readBeforeWriteMessage([absoluteFilePath]),
            FILE_EDIT_TOOL_NAME,
          );
        }
      } else if (!bypassSessionGuard) {
        return preMutationErrorResult(
          SESSION_ID_MISSING_ERROR,
          FILE_EDIT_TOOL_NAME,
        );
      }

      // Modification-time staleness check. We compare the file's
      // current mtime against the snapshot we recorded at read time.
      // The session-read tracker stores mtime in `timestamp`; if that
      // timestamp is older than the current mtime, an external mutation
      // happened and the model's `old_string` may be stale.
      if (sessionId !== undefined) {
        const recordedTs = recordedSnapshot?.timestamp;
        if (
          typeof recordedTs === "number" &&
          Number.isFinite(recordedTs) &&
          snapshot.mtimeMs > recordedTs
        ) {
          // Windows cloud-sync false-positive guard, lifted from
          // FileEditTool.ts:296-300: when the recorded full content
          // matches the current file content, treat the mtime bump
          // as a benign touch.
          const recordedContent = comparableSessionContent(recordedSnapshot);
          const isFullContentMatch =
            recordedSnapshot?.viewKind === "full" &&
            recordedContent === snapshot.content;
          if (!isFullContentMatch) {
            return preMutationErrorResult(
              FILE_UNEXPECTEDLY_MODIFIED_ERROR,
              FILE_EDIT_TOOL_NAME,
            );
          }
        }
      }

      // File exists + empty old_string. Existing empty files still require the
      // full-read and stale-read gates above; only nonexistent creates are
      // exempt.
      if (old_string === "") {
        if (snapshot.content.trim() !== "") {
          return preMutationErrorResult(
            "Cannot create new file - file already exists.",
            FILE_EDIT_TOOL_NAME,
          );
        }
        try {
          const rejected = await coordinateFileWrite(
            {
              absolutePath: absoluteFilePath,
              source: "file_edit",
              beforeText: snapshot.content,
              afterText: new_string,
              observedEncoding: snapshot.encoding,
              testHooks: config,
              ...(expectedTarget !== undefined ? { expectedTarget } : {}),
            },
            () =>
              writeFilePreservingSnapshot(
                absoluteFilePath,
                new_string,
                snapshot,
              ),
          );
          if (rejected !== null) return rejected;
        } catch (err) {
          return mutationErrorResult(err, formatWriteFileError(err), FILE_EDIT_TOOL_NAME);
        }
        await snapshotPostWrite(sessionId, absoluteFilePath, new_string);
        const lspFeedback = await collectEditFeedback(absoluteFilePath, new_string);
        return {
          content: `${successText(displayPath, false)}${lspFeedback}`,
          metadata: buildFileMutationMetadata({
            filePath: file_path,
            operation: "edit",
            beforeText: snapshot.content,
            afterText: new_string,
            replacements: 1,
          }),
        };
      }

      const applied = applyValidatedEdit(
        snapshot.content,
        old_string,
        new_string,
        replace_all,
      );
      if ("error" in applied) {
        // Nothing has been written yet: the file is untouched until
        // coordinateFileWrite below, so a stale old_string is an ordinary
        // recoverable error, not an unknown-outcome effect.
        return preMutationErrorResult(applied.error, FILE_EDIT_TOOL_NAME);
      }
      const { updated, replacements: matches } = applied;

      try {
        const rejected = await coordinateFileWrite(
          {
            absolutePath: absoluteFilePath,
            source: "file_edit",
            beforeText: snapshot.content,
            afterText: updated,
            observedEncoding: snapshot.encoding,
            testHooks: config,
            ...(expectedTarget !== undefined ? { expectedTarget } : {}),
          },
          () =>
            writeFilePreservingSnapshot(absoluteFilePath, updated, snapshot),
        );
        if (rejected !== null) return rejected;
      } catch (err) {
        return mutationErrorResult(err, formatWriteFileError(err), FILE_EDIT_TOOL_NAME);
      }

      await snapshotPostWrite(sessionId, absoluteFilePath, updated);

      const lspFeedback = await collectEditFeedback(absoluteFilePath, updated);

      return {
        content: `${successText(displayPath, replace_all)}${lspFeedback}`,
        metadata: buildFileMutationMetadata({
          filePath: file_path,
          operation: "edit",
          beforeText: snapshot.content,
          afterText: updated,
          replacements: matches,
        }),
      };
    },
  };
}

/** Light's one-file batch form. The legacy MultiEdit remains sequential. */
export function createFileBatchEditTool(config: FileEditToolConfig): Tool {
  return createMultiEditTool(config, true);
}

export function createFileMultiEditTool(config: FileEditToolConfig): Tool {
  return createMultiEditTool(config, false);
}

function createMultiEditTool(config: FileEditToolConfig, originalDisjoint: boolean): Tool {
  const toolName = originalDisjoint ? FILE_EDIT_TOOL_NAME : FILE_MULTI_EDIT_TOOL_NAME;
  const validate = originalDisjoint ? validateBatchEditInputs : validateMultiEditInputs;
  return {
    name: toolName,
    description: originalDisjoint
      ? "FileRead first. Batch disjoint replacements in one edits array; merge nearby changes. Keep oldText short and unique in the original file. All match the original; overlaps/nesting fail. Omit display numbers. Write creates files."
      : FILE_MULTI_EDIT_DESCRIPTION,
    metadata: {
      family: "filesystem",
      source: "builtin",
      keywords: ["multi-edit", "batch", "edit", "replace", "string", "patch"],
      preferredProfiles: ["coding"],
      hiddenByDefault: false,
      mutating: true,
      deferred: false,
    },
    requiresApproval: true,
    recoveryCategory: "side-effecting",
    inputSchema: originalDisjoint ? {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace/absolute path; not an agent-tree ID." },
        edits: { type: "array", minItems: 1, items: {
          type: "object", properties: { oldText: { type: "string", minLength: 1 }, newText: { type: "string" } },
          required: ["oldText", "newText"], additionalProperties: false,
        } },
      },
      required: ["path", "edits"], additionalProperties: false,
    } : {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description:
            FILE_TOOL_PATH_SCHEMA,
        },
        edits: {
          type: "array",
          minItems: 1,
          description: "Replacements, applied in order.",
          items: {
            type: "object",
            properties: {
              old_string: {
                type: "string",
                description: "Exact text to replace; unique in the file at that point unless replace_all is true.",
              },
              new_string: {
                type: "string",
                description: "The replacement text.",
              },
              replace_all: {
                type: "boolean",
                description: "Replace every occurrence for this edit (default false).",
              },
            },
            required: ["old_string", "new_string"],
            additionalProperties: false,
          },
        },
      },
      required: ["file_path", "edits"],
      additionalProperties: false,
    },
    ...(originalDisjoint ? {} : { reshapeModelArgs: foldEditShapedMultiEditArgs }),
    preflight(args) {
      const validated = validate(args);
      if ("error" in validated) return { code: "invalid_edit", message: validated.error };
      return unreadFilePreflight(args, [validated.file_path], config.allowedPaths[0] ?? process.cwd(), config.allowedPaths);
    },
    observeTargets(input) {
      const args = input as MultiEditArgs & { readonly path?: unknown };
      const filePath = asNonEmptyString(originalDisjoint ? args.path : args.file_path);
      if (!filePath) return [];
      const cwd = asNonEmptyString(args.cwd) ?? config.allowedPaths[0] ?? process.cwd();
      return [observeFileTarget(isAbsolute(filePath) ? filePath : resolve(cwd, filePath))];
    },
    checkPermissions(input, context) {
      const args = input as MultiEditArgs & { readonly path?: unknown };
      // Authority depends on the target alone, as for Edit and Write: MultiEdit is
      // checked on file_path and the batch Edit on path, whether or not the edits
      // validate (execution validates them before any write).
      const filePath = asNonEmptyString(originalDisjoint ? args.path : args.file_path);
      if (!filePath) {
        return {
          behavior: "ask",
          message: `${originalDisjoint ? "path" : "file_path"} must be a non-empty string`,
        };
      }
      const cwd =
        asNonEmptyString(args.cwd) ?? config.allowedPaths[0] ?? process.cwd();
      const firstEdit = Array.isArray(args.edits) ? args.edits[0] : undefined;
      const firstOldString =
        firstEdit !== null &&
        typeof firstEdit === "object" &&
        !Array.isArray(firstEdit)
          ? asString((firstEdit as Record<string, unknown>).old_string)
          : undefined;
      return checkToolPathPermission({
        toolName,
        input: input as Record<string, unknown>,
        path: filePath,
        cwd,
        context: context.getAppState().toolPermissionContext,
        operationType: !originalDisjoint && firstOldString === "" ? "create" : "write",
        extraWorkingDirectories: config.allowedPaths,
        planFileAuthority: sessionPlanFileAuthority(context.session),
        durableMemory: sessionDurableMemoryDirectoriesOf(context.session, cwd),
      });
    },
    async execute(rawArgs: Record<string, unknown>): Promise<ToolResult> {
      const args = rawArgs as MultiEditArgs;
      const validated = validate(args);
      if ("error" in validated) {
        return preMutationErrorResult(
          validated.error,
          toolName,
        );
      }
      const { file_path, edits } = validated;
      const displayPath = workspaceRelativeToolPath(file_path, config.allowedPaths[0], config.lightMode === true);

      const firstEdit = edits[0];
      if (firstEdit === undefined) {
        return preMutationErrorResult(
          "edits must be a non-empty array",
          toolName,
        );
      }

      for (const [i, edit] of edits.entries()) {
        if (edit.old_string === edit.new_string) {
          return preMutationErrorResult(
            originalDisjoint
              ? `No changes to make: edits[${i}].oldText and edits[${i}].newText are exactly the same.`
              : `No changes to make: edits[${i}].old_string and edits[${i}].new_string are exactly the same.`,
            toolName,
          );
        }
      }

      const cwd =
        asNonEmptyString(rawArgs.cwd) ??
        config.allowedPaths[0] ??
        process.cwd();
      const candidatePath = isAbsolute(file_path)
        ? file_path
        : resolve(cwd, file_path);
      // The file this call was checked against before any prompt.
      const expectedTarget = boundTargetFor(rawArgs, candidatePath);
      const safe = await safePathAllowingSessionPlanFile(
        candidatePath,
        config.allowedPaths,
        rawArgs,
      );
      if (!safe.safe) {
        return preMutationErrorResult(
          `Access denied: ${safe.reason}`,
          toolName,
        );
      }
      const absoluteFilePath = safe.resolved;
      const secretError = checkMemorySecrets(
        absoluteFilePath,
        edits.map((edit) => edit.new_string).join("\n"),
      );
      if (secretError !== null) {
        return preMutationErrorResult(secretError, toolName);
      }

      if (absoluteFilePath.endsWith(".ipynb")) {
        return preMutationErrorResult(
          "File is a Jupyter Notebook. Use a notebook-specific tool to edit Jupyter notebooks.",
          toolName,
        );
      }

      let snapshot: FileSnapshot;
      try {
        snapshot = await readFileSnapshot(absoluteFilePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return preMutationErrorResult(
          `Failed to read file: ${message}`,
          toolName,
        );
      }

      if (snapshot.exists && snapshot.size > MAX_EDIT_FILE_SIZE) {
        return preMutationErrorResult(
          `File is too large to edit (${snapshot.size} bytes). Maximum editable file size is ${MAX_EDIT_FILE_SIZE} bytes.`,
          toolName,
        );
      }

      if (
        !snapshot.exists &&
        edits.length === 1 &&
        firstEdit.old_string === ""
      ) {
        try {
          const rejected = await coordinateFileWrite(
            {
              absolutePath: absoluteFilePath,
              source: "file_multi_edit",
              beforeText: "",
              afterText: firstEdit.new_string,
              testHooks: config,
              ...(expectedTarget !== undefined ? { expectedTarget } : {}),
            },
            () =>
              writeFileCreatingParents(absoluteFilePath, firstEdit.new_string),
          );
          if (rejected !== null) return rejected;
        } catch (err) {
          return mutationErrorResult(err, formatCreateFileError(err), toolName);
        }
        await snapshotPostWrite(
          resolveSessionId(rawArgs),
          absoluteFilePath,
          firstEdit.new_string,
        );
        const lspFeedback = await collectEditFeedback(absoluteFilePath, firstEdit.new_string);
        return {
          content: `Created file ${displayPath}.${lspFeedback}`,
          metadata: buildFileMutationMetadata({
            filePath: file_path,
            operation: "create",
            beforeText: "",
            afterText: firstEdit.new_string,
          }),
        };
      }

      if (!snapshot.exists) {
        return preMutationErrorResult(
          originalDisjoint
            ? `File does not exist: ${file_path}. Use Write to create a new file.`
            : `File does not exist: ${file_path}. To create a new file, pass a single edit with an empty old_string.`,
          toolName,
        );
      }

      const emptyOldStringIndex = edits.findIndex(
        (edit) => edit.old_string === "",
      );
      if (emptyOldStringIndex >= 0) {
        if (edits.length > 1) {
          return preMutationErrorResult(
            `edits[${emptyOldStringIndex}].old_string cannot be empty in a multi-edit batch.`,
            toolName,
          );
        }
      }

      // Read-before-write enforcement (mirrors the Edit tool path).
      // Production callers MUST inject a session id via SESSION_ID_ARG;
      // tests opt out via __testBypassSessionGuard:true. Failing loud
      // here surfaces any production code path that lost the session
      // id; the previous silent skip hid that class of bug.
      const sessionId = resolveSessionId(rawArgs);
      const bypassSessionGuard = shouldBypassSessionGuard(rawArgs);
      let recordedSnapshot: ReturnType<typeof getSessionReadSnapshot> =
        undefined;
      if (sessionId !== undefined) {
        recordedSnapshot = getSessionReadSnapshot(sessionId, absoluteFilePath);
        // A file the model saw whole in a recent exec_command result counts as
        // read, and so does one a command of the session made and left as is.
        if (
          !isAuthorizingSessionRead(recordedSnapshot) &&
          (await provePrintedRead(sessionId, absoluteFilePath, config.allowedPaths, rawArgs) ||
            await proveOwnShellWrite(sessionId, absoluteFilePath, config.allowedPaths, rawArgs))
        ) {
          recordedSnapshot = getSessionReadSnapshot(sessionId, absoluteFilePath);
        }
        // So do the lines the batch replaces, when commands showed exactly those.
        if (!isAuthorizingSessionRead(recordedSnapshot) && !edits.some((edit) => edit.replace_all)) {
          recordedSnapshot = await provePrintedLines(sessionId, absoluteFilePath, edits.map((edit) => edit.old_string),
            config.allowedPaths, rawArgs) ?? recordedSnapshot;
        }
        if (!isAuthorizingSessionRead(recordedSnapshot)) {
          return preMutationErrorResult(
            readBeforeWriteMessage([absoluteFilePath]),
            toolName,
          );
        }
      } else if (!bypassSessionGuard) {
        return preMutationErrorResult(
          SESSION_ID_MISSING_ERROR,
          toolName,
        );
      }

      if (sessionId !== undefined) {
        const recordedTs = recordedSnapshot?.timestamp;
        if (
          typeof recordedTs === "number" &&
          Number.isFinite(recordedTs) &&
          snapshot.mtimeMs > recordedTs
        ) {
          const recordedContent = comparableSessionContent(recordedSnapshot);
          const isFullContentMatch =
            recordedSnapshot?.viewKind === "full" &&
            recordedContent === snapshot.content;
          if (!isFullContentMatch) {
            return preMutationErrorResult(
              FILE_UNEXPECTEDLY_MODIFIED_ERROR,
              toolName,
            );
          }
        }
      }

      if (emptyOldStringIndex >= 0) {
        if (snapshot.content.trim() !== "") {
          return preMutationErrorResult(
            "Cannot create new file - file already exists.",
            toolName,
          );
        }
        try {
          const rejected = await coordinateFileWrite(
            {
              absolutePath: absoluteFilePath,
              source: "file_multi_edit",
              beforeText: snapshot.content,
              afterText: firstEdit.new_string,
              observedEncoding: snapshot.encoding,
              testHooks: config,
              ...(expectedTarget !== undefined ? { expectedTarget } : {}),
            },
            () =>
              writeFilePreservingSnapshot(
                absoluteFilePath,
                firstEdit.new_string,
                snapshot,
              ),
          );
          if (rejected !== null) return rejected;
        } catch (err) {
          return mutationErrorResult(err, formatWriteFileError(err), toolName);
        }
        await snapshotPostWrite(
          sessionId,
          absoluteFilePath,
          firstEdit.new_string,
        );
        const lspFeedback = await collectEditFeedback(absoluteFilePath, firstEdit.new_string);
        return {
          content: `${multiEditSuccessText(displayPath, 1, 1)}${lspFeedback}`,
          metadata: buildFileMutationMetadata({
            filePath: file_path,
            operation: "edit",
            beforeText: snapshot.content,
            afterText: firstEdit.new_string,
            replacements: 1,
          }),
        };
      }

      let updated = snapshot.content;
      let replacements = 0;
      if (originalDisjoint) {
        const applied = applyOriginalDisjointEdits(snapshot.content, edits);
        if ("error" in applied) return preMutationErrorResult(applied.error, toolName);
        updated = applied.updated;
        replacements = edits.length;
      } else {
        for (const [i, edit] of edits.entries()) {
          const applied = applyValidatedEdit(
            updated,
            edit.old_string,
            edit.new_string,
            edit.replace_all,
          );
          if ("error" in applied) {
            // MultiEdit is all-or-nothing — when one edit fails the
            // file is left untouched. Tell the model exactly which
            // edits would have applied AND that nothing was written.
            // The previous message ("Edit N failed: <reason>") didn't
            // surface the all-or-nothing semantic, so weak local
            // models (qwen, llama) loop: they re-emit the same broken
            // edit while assuming earlier edits already landed.
            const total = edits.length;
            const failedIndex = i + 1;
            const validatedBefore = i; // edits 1..i were applied to the in-memory buffer
            const parts: string[] = [
              `Edit ${failedIndex} of ${total} failed: ${applied.error}.`,
            ];
            if (validatedBefore > 0) {
              parts.push(
                `Edits 1..${validatedBefore} validated before edit ${failedIndex} failed.`,
              );
            }
            parts.push(
              "MultiEdit is all-or-nothing: the file was NOT written. Re-emit the full edit list with edit",
              String(failedIndex),
              "corrected.",
            );
            // The file is untouched (nothing is written before
            // coordinateFileWrite), so settle as a determinate no-effect
            // failure instead of an unknown outcome that blocks the session.
            return preMutationErrorResult(
              parts.join(" "),
              toolName,
            );
          }
          updated = applied.updated;
          replacements += applied.replacements;
        }
      }

      try {
        const rejected = await coordinateFileWrite(
          {
            absolutePath: absoluteFilePath,
            source: "file_multi_edit",
            beforeText: snapshot.content,
            afterText: updated,
            observedEncoding: snapshot.encoding,
            testHooks: config,
            ...(expectedTarget !== undefined ? { expectedTarget } : {}),
          },
          () =>
            writeFilePreservingSnapshot(absoluteFilePath, updated, snapshot),
        );
        if (rejected !== null) return rejected;
      } catch (err) {
        return mutationErrorResult(err, formatWriteFileError(err), toolName);
      }

      await snapshotPostWrite(sessionId, absoluteFilePath, updated);
      const lspFeedback = await collectEditFeedback(absoluteFilePath, updated);

      return {
        content: `${multiEditSuccessText(displayPath, edits.length, replacements)}${lspFeedback}`,
        metadata: buildFileMutationMetadata({
          filePath: file_path,
          operation: "edit",
          beforeText: snapshot.content,
          afterText: updated,
          replacements,
        }),
      };
    },
  };
}
