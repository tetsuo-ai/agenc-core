/**
 * Apply-patch runtime built on AgenC filesystem tools.
 *
 * Design notes:
 *   - Filesystem calls use Node fs/promises and AgenC path allowlists.
 *   - Permission and session-read integration is exposed through the
 *     tool wrapper; this module owns the primitive patch application.
 *
 * Cross-cuts deliberately NOT carried:
 *   - OS sandbox execution is not duplicated here; callers pass the same
 *     allowed roots used by AgenC's file tools.
 */

import { readBeforeWriteMessage } from "../system/read-before-write.js";
import { mayProvePrintedRead, provePrintedRead, provePrintedLines } from "../system/printed-read-proof.js";
import { mayProveOwnShellWrite, proveOwnShellWrite } from "../system/own-shell-changes.js";
import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { loadDiff } from "../../utils/lazy-runtime-packages.js";

import {
  dropSessionReadSnapshot,
  getSessionReadSnapshot,
  recordSessionRead,
  safePathAllowingSessionPlanFile,
  type SessionReadSnapshot,
  type SessionReadViewKind,
} from "../system/filesystem.js";
import { buildFileMutationMetadata } from "../result-metadata.js";
import { parsePatch } from "./parser.js";
import {
  ApplyPatchMatchWorkBudget,
  prepareSeekCorpus,
  seekExactSequenceMatches,
  seekPreparedSequence,
  type PreparedSeekCorpus,
  type SeekSequenceControl,
} from "./seek-sequence.js";
import { assertApplyPatchActive } from "./control.js";
import {
  applyTextReplacements,
  decodeApplyPatchFile,
  parseTextDocument,
  type TextReplacement,
} from "./text-document.js";
import {
  APPLY_PATCH_FILE_READ_CHUNK_BYTES,
  MAX_APPLY_PATCH_FILE_BYTES,
} from "./limits.js";
import {
  ApplyPatchRuntimeError,
  markApplyPatchPreEffect,
  type AffectedPaths,
  type AppliedPatch,
  type ApplyPatchArgs,
  type ApplyPatchFileUpdate,
  type ApplyPatchHunk,
  type UpdateFileChunk,
} from "./types.js";
import { type WorkspaceFilePathExpectedState, type WorkspaceFilePathTransactionGuard } from "../../workspace/file-mutation-transaction.js";
import { WorkspaceFileMutationPreEffectConflictError } from "../../workspace/file-mutation-evidence.js";
import { captureWorkspaceFilePathTransactionGuard } from "../../workspace/lazy-file-mutation.js";

type ApplyPatchObservedPathState =
  | { readonly kind: "content"; readonly content: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" };

const UNIFIED_DIFF_TIMEOUT_MS = 1_000;

interface ApplyPatchRollbackHookInput {
  readonly path: string;
  readonly backup: {
    readonly existed: boolean;
    readonly content: string;
  };
  readonly restore: () => Promise<void>;
}

export interface ApplyPatchRuntimeOptions {
  readonly cwd: string;
  readonly allowedPaths: readonly string[];
  readonly rawArgs?: Record<string, unknown>;
  readonly sessionId?: string;
  /** Cooperative cancellation, normally injected by the tool dispatcher. */
  readonly signal?: AbortSignal;
  /** Absolute epoch-millisecond deadline for planning and filesystem commit. */
  readonly deadlineAt?: number;
  /**
   * Deterministic fault-injection seam for rollback transaction tests.
   * Production callers leave this unset.
   */
  readonly __testRestoreBackup?: (
    input: ApplyPatchRollbackHookInput,
  ) => Promise<void>;
  /**
   * Deterministic race seam after every target has an exact backup/path proof,
   * but before the first target syscall can run.
   */
  readonly __testAfterBackupsCaptured?: (input: {
    readonly paths: readonly string[];
  }) => Promise<void>;
  /**
   * Deterministic race seam after the path's final pathname assertion and
   * directory binding, immediately before the descriptor-bound effect.
   */
  readonly __testAfterPreWriteCheck?: (input: {
    readonly path: string;
    readonly kind: PlannedDiskOp["kind"];
  }) => Promise<void>;
}

export interface ApplyPatchResult {
  readonly affected: AffectedPaths;
  readonly summary: string;
  readonly metadata: Record<string, unknown>;
}

// Verbatim parity with the Edit/MultiEdit read-before-write gate
// (system/file-edit.ts). The apply_patch update path enforces the same
// invariants so the model cannot bypass them by routing an edit through
// a patch: an existing file must have been read this session (a full OR
// partial offset/limit read authorizes it; only an absent read or a
// synthetic partial view is rejected), and it must not have drifted on
// disk since that read.
const FILE_UNEXPECTEDLY_MODIFIED_ERROR =
  "File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.";

type Replacement = TextReplacement;

interface MutationMetadataEntry {
  readonly filePath: string;
  readonly operation: "create" | "write" | "edit";
  readonly metadata: Record<string, unknown>;
}

// A single disk mutation the commit phase will perform. The planning phase
// produces these without touching disk, so all validation/computation that can
// throw happens before the first byte is written.
type PlannedDiskOp =
  | {
      readonly kind: "write";
      readonly path: string;
      readonly content: string;
      readonly beforeExisted: boolean;
      readonly beforeContent: string;
      readonly recordRead: boolean;
    }
  | {
      readonly kind: "remove";
      readonly path: string;
      readonly beforeExisted: boolean;
      readonly beforeContent: string;
      readonly dropRead: boolean;
    };

// Pre-commit snapshot of a touched path, used to roll back an in-progress
// commit. `existed:false` means the path was absent (rollback = delete).
interface FileBackup {
  readonly existed: boolean;
  readonly content: string;
  readonly contentBytes: Buffer;
  readonly guard: WorkspaceFilePathTransactionGuard;
}

interface BackupRestoreResult {
  readonly path: string;
  readonly restored: boolean;
  readonly observed: ApplyPatchObservedPathState;
  readonly restoreError?: unknown;
}

function hunkAffectedPath(hunk: ApplyPatchHunk): string {
  return hunk.kind === "update" && hunk.movePath !== null
    ? hunk.movePath
    : hunk.path;
}

function resolvePatchPath(cwd: string, path: string): string {
  return (isAbsolute(path) ? path : resolve(cwd, path)).normalize("NFC");
}

function createRuntimeControl(
  opts: ApplyPatchRuntimeOptions,
): SeekSequenceControl {
  if (
    opts.deadlineAt !== undefined &&
    (!Number.isFinite(opts.deadlineAt) || opts.deadlineAt < 0)
  ) {
    throw new ApplyPatchRuntimeError(
      "apply_patch deadlineAt must be a finite non-negative epoch timestamp",
    );
  }
  const injectedSignal = opts.rawArgs?.__abortSignal;
  const signal =
    opts.signal ??
    (injectedSignal instanceof AbortSignal ? injectedSignal : undefined);
  return {
    ...(signal !== undefined ? { signal } : {}),
    ...(opts.deadlineAt !== undefined ? { deadlineAt: opts.deadlineAt } : {}),
    budget: new ApplyPatchMatchWorkBudget(),
  };
}

async function resolveSafePath(
  path: string,
  opts: ApplyPatchRuntimeOptions,
): Promise<string> {
  const absoluteInput = resolvePatchPath(opts.cwd, path);
  const safe = await safePathAllowingSessionPlanFile(
    absoluteInput,
    opts.allowedPaths,
    opts.rawArgs ?? {},
  );
  if (!safe.safe) {
    throw new ApplyPatchRuntimeError(
      `path is outside allowed directories: ${path}` +
        (safe.reason ? ` (${safe.reason})` : ""),
    );
  }
  return safe.resolved;
}

/** File-order planning found no place for a later hunk's expected lines. */
class LaterHunkNotFoundError extends ApplyPatchRuntimeError {
  constructor(path: string, readonly chunk: UpdateFileChunk) {
    super(`Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}`);
  }
}

function computeReplacements(
  originalLines: readonly string[],
  path: string,
  chunks: readonly UpdateFileChunk[],
  control: SeekSequenceControl,
): readonly Replacement[] {
  const corpus = prepareSeekCorpus(originalLines, control);
  try {
    return computeOrderedReplacements(originalLines, corpus, path, chunks, control);
  } catch (error) {
    if (!(error instanceof LaterHunkNotFoundError)) throw error;
    return computeUnorderedReplacements(corpus, path, chunks, control, error);
  }
}

/** Hunks in file order: each one is searched from where the previous one ended. */
function computeOrderedReplacements(
  originalLines: readonly string[],
  corpus: PreparedSeekCorpus,
  path: string,
  chunks: readonly UpdateFileChunk[],
  control: SeekSequenceControl,
): readonly Replacement[] {
  const replacements: Replacement[] = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    assertApplyPatchActive(control, "replacement planning");
    let anchorIndex: number | null = null;
    if (chunk.changeContext !== null) {
      const idx = seekPreparedSequence(
        corpus,
        [chunk.changeContext],
        lineIndex,
        false,
        control,
      );
      if (idx === null) {
        throw new ApplyPatchRuntimeError(
          `Failed to find context '${chunk.changeContext}' in ${path}`,
        );
      }
      lineIndex = idx + 1;
      anchorIndex = idx + 1; // insert immediately after the matched context line
    }

    if (chunk.oldLines.length === 0) {
      // A pure insertion (`@@ <context>` with only `+` lines) must land right
      // after its located anchor, not at EOF. Only fall back to end-of-file
      // when the chunk had no context anchor at all.
      const insertionIdx =
        anchorIndex !== null ? anchorIndex : originalLines.length;
      replacements.push({
        startIndex: insertionIdx,
        oldLength: 0,
        newLines: chunk.newLines,
      });
      // Keep subsequent chunks ordered past this insertion point.
      lineIndex = insertionIdx;
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekPreparedSequence(
      corpus,
      pattern,
      lineIndex,
      chunk.isEndOfFile,
      control,
    );

    if (found === null && pattern.at(-1) === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice.at(-1) === "") newSlice = newSlice.slice(0, -1);
      found = seekPreparedSequence(
        corpus,
        pattern,
        lineIndex,
        chunk.isEndOfFile,
        control,
      );
    }

    if (found === null) {
      if (replacements.length > 0) throw new LaterHunkNotFoundError(path, chunk);
      throw new ApplyPatchRuntimeError(
        `Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}`,
      );
    }

    replacements.push({
      startIndex: found,
      oldLength: pattern.length,
      newLines: newSlice,
    });
    lineIndex = found + pattern.length;
  }

  return replacements;
}

/**
 * Models can list independent hunks in reasoning order instead of file order.
 * When file-order planning fails, the file is planned again without order, but
 * only when every hunk is a plain replacement whose expected lines occur
 * exactly once in the original file. A hunk with an @@ context line, a pure
 * insertion or an end-of-file marker depends on its position, and another
 * hunk may have replaced its context line, so such a patch is rejected.
 * Two hunks whose expected lines overlap are rejected by name, before any
 * write.
 */
function computeUnorderedReplacements(
  corpus: PreparedSeekCorpus,
  path: string,
  chunks: readonly UpdateFileChunk[],
  control: SeekSequenceControl,
  orderedError: LaterHunkNotFoundError,
): readonly Replacement[] {
  // No order can place a hunk whose expected lines occur nowhere exactly (a
  // stale hunk in an in-order patch), so it keeps the file-order error.
  const failed = orderedError.chunk.oldLines;
  if (seekExactSequenceMatches(corpus, failed, 1, control).length === 0 &&
      (failed.at(-1) !== "" || seekExactSequenceMatches(corpus, failed.slice(0, -1), 1, control).length === 0)) {
    throw orderedError;
  }
  if (chunks.some((chunk) => chunk.changeContext !== null || chunk.oldLines.length === 0 || chunk.isEndOfFile)) {
    throw new ApplyPatchRuntimeError(
      `Failed to find expected lines in ${path} after the previous hunk. Hunks with @@ context lines, insertions ` +
        `or an end-of-file marker must be listed in file order:\n${orderedError.chunk.oldLines.join("\n")}`,
    );
  }
  const placed = chunks.map((chunk, hunk): { readonly hunk: number; readonly replacement: Replacement } => {
    assertApplyPatchActive(control, "replacement planning");
    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let matches = seekExactSequenceMatches(corpus, pattern, 2, control);
    // As in file order, drop a trailing blank line only when the full expected
    // lines match nowhere, not even with whitespace tolerance; otherwise the
    // shorter text could land away from the lines the hunk was written for.
    if (matches.length === 0 && pattern.at(-1) === "" &&
        seekPreparedSequence(corpus, pattern, 0, false, control) === null) {
      pattern = pattern.slice(0, -1);
      if (newSlice.at(-1) === "") newSlice = newSlice.slice(0, -1);
      matches = seekExactSequenceMatches(corpus, pattern, 2, control);
    }
    if (matches.length > 1) {
      throw new ApplyPatchRuntimeError(
        `Expected lines in ${path} match several places. When hunks are not in file order, add context lines so ` +
          `each hunk matches one place:\n${chunk.oldLines.join("\n")}`,
      );
    }
    if (matches.length === 0) {
      // The hunk that file order could not place keeps the plain message.
      throw new ApplyPatchRuntimeError(chunk === orderedError.chunk
        ? orderedError.message
        : `Failed to find expected lines in ${path} exactly. When hunks are not in file order, each must match ` +
          `the file text exactly once:\n${chunk.oldLines.join("\n")}`);
    }
    return { hunk, replacement: { startIndex: matches[0]!, oldLength: pattern.length, newLines: newSlice } };
  });
  placed.sort((left, right) => left.replacement.startIndex - right.replacement.startIndex);
  for (let index = 1; index < placed.length; index += 1) {
    const [earlier, later] = [placed[index - 1]!, placed[index]!];
    if (later.replacement.startIndex >= earlier.replacement.startIndex + earlier.replacement.oldLength) continue;
    const [first, second] = earlier.hunk < later.hunk ? [earlier, later] : [later, earlier];
    const lines = (replacement: Replacement): string => replacement.oldLength === 1
      ? `line ${replacement.startIndex + 1}`
      : `lines ${replacement.startIndex + 1}-${replacement.startIndex + replacement.oldLength}`;
    throw new ApplyPatchRuntimeError(
      `Hunks ${first.hunk + 1} and ${second.hunk + 1} of the update to ${path} change the same lines: hunk ` +
        `${first.hunk + 1} expects ${lines(first.replacement)} and hunk ${second.hunk + 1} expects ` +
        `${lines(second.replacement)}. Merge them into one hunk.\nHunk ${first.hunk + 1}:\n` +
        `${chunks[first.hunk]!.oldLines.join("\n")}\nHunk ${second.hunk + 1}:\n${chunks[second.hunk]!.oldLines.join("\n")}`,
    );
  }
  return placed.map(({ replacement }) => replacement);
}

async function readFileToUpdate(
  pathAbs: string,
  control?: SeekSequenceControl,
): Promise<string> {
  try {
    const bytes = await readBoundedFile(pathAbs, control);
    return decodeApplyPatchFile(bytes, pathAbs);
  } catch (error) {
    if (error instanceof ApplyPatchRuntimeError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ApplyPatchRuntimeError(
      code
        ? `${code}: Failed to read file to update ${pathAbs}`
        : `Failed to read file to update ${pathAbs}`,
    );
  }
}

async function readBoundedFile(
  pathAbs: string,
  control?: SeekSequenceControl,
): Promise<Buffer> {
  const handle = await open(pathAbs, "r");
  try {
    const metadata = await handle.stat();
    if (metadata.isFile() && metadata.size > MAX_APPLY_PATCH_FILE_BYTES) {
      throw new ApplyPatchRuntimeError(
        `${pathAbs} exceeds the ${MAX_APPLY_PATCH_FILE_BYTES}-byte apply_patch file limit`,
      );
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= MAX_APPLY_PATCH_FILE_BYTES) {
      assertApplyPatchActive(control, "source reading");
      const remainingBoundaryBytes =
        MAX_APPLY_PATCH_FILE_BYTES + 1 - totalBytes;
      const requestedBytes = Math.min(
        APPLY_PATCH_FILE_READ_CHUNK_BYTES,
        remainingBoundaryBytes,
      );
      const chunk = Buffer.allocUnsafe(requestedBytes);
      const { bytesRead } = await handle.read(chunk, 0, requestedBytes, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_APPLY_PATCH_FILE_BYTES) {
      throw new ApplyPatchRuntimeError(
        `${pathAbs} exceeds the ${MAX_APPLY_PATCH_FILE_BYTES}-byte apply_patch file limit`,
      );
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    await handle.close();
  }
}

async function deriveNewContentsFromChunks(
  pathAbs: string,
  chunks: readonly UpdateFileChunk[],
  preReadContents?: string,
  control: SeekSequenceControl = {
    budget: new ApplyPatchMatchWorkBudget(),
  },
): Promise<AppliedPatch> {
  const originalContents =
    preReadContents ?? (await readFileToUpdate(pathAbs, control));
  assertApplyPatchActive(control, "source reading");
  const document = parseTextDocument(originalContents, pathAbs, control);
  const originalLines = document.lines.map((line) => line.text);
  const replacements = computeReplacements(
    originalLines,
    pathAbs,
    chunks,
    control,
  );
  return {
    originalContents,
    newContents: applyTextReplacements(document, replacements, control),
  };
}

function formatHunkRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}

function unifiedPatchBody(
  path: string,
  beforeText: string,
  afterText: string,
  context: number,
): string {
  const patch = loadDiff().structuredPatch(
    path,
    path,
    beforeText,
    afterText,
    undefined,
    undefined,
    { context, timeout: UNIFIED_DIFF_TIMEOUT_MS },
  );
  return (patch?.hunks ?? [])
    .map((hunk) => {
      const header =
        `@@ -${formatHunkRange(hunk.oldStart, hunk.oldLines)} ` +
        `+${formatHunkRange(hunk.newStart, hunk.newLines)} @@`;
      return `${header}\n${hunk.lines.join("\n")}\n`;
    })
    .join("");
}

export async function unifiedDiffFromChunks(
  pathAbs: string,
  chunks: readonly UpdateFileChunk[],
  context = 1,
): Promise<ApplyPatchFileUpdate> {
  const applied = await deriveNewContentsFromChunks(pathAbs, chunks);
  return {
    unifiedDiff: unifiedPatchBody(
      pathAbs,
      applied.originalContents,
      applied.newContents,
      context,
    ),
    content: applied.newContents,
  };
}

function buildSnapshot(
  content: string,
  mtimeMs: number,
): {
  readonly content: string;
  readonly rawContent: string;
  readonly timestamp: number;
  readonly viewKind: SessionReadViewKind;
} {
  return {
    content,
    rawContent: content,
    timestamp: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
    viewKind: "full",
  };
}

async function recordPostWriteRead(
  sessionId: string | undefined,
  absolutePath: string,
  content: string,
): Promise<void> {
  if (sessionId === undefined) return;
  let mtimeMs = Date.now();
  try {
    const post = await stat(absolutePath);
    if (Number.isFinite(post.mtimeMs)) mtimeMs = post.mtimeMs;
  } catch {
    // Best effort only; the file write already succeeded.
  }
  recordSessionRead(sessionId, absolutePath, buildSnapshot(content, mtimeMs));
}

function printSummary(affected: AffectedPaths): string {
  const lines = ["Success. Updated the following files:"];
  for (const path of affected.added) lines.push(`A ${path}`);
  for (const path of affected.modified) lines.push(`M ${path}`);
  for (const path of affected.deleted) lines.push(`D ${path}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Read-before-write authorization predicate. ANY real read of the path —
 * full OR partial offset/limit window — authorizes the patch; the gate
 * only exists to force the model to observe real bytes first. Reject only
 * an absent snapshot or a SYNTHETIC partial view (`isPartialView === true`)
 * that never reflected disk bytes the model chose to read. Mirrors the
 * Edit gate predicate; the mtime-drift check below still rejects
 * independently.
 */
function isAuthorizingSessionRead(
  snapshot: SessionReadSnapshot | undefined,
): boolean {
  return snapshot !== undefined && snapshot.isPartialView !== true;
}

function comparableSessionContent(
  snapshot: SessionReadSnapshot | undefined,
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
 * Read-before-write / mtime-drift gate for the apply_patch update path,
 * mirroring the Edit/MultiEdit enforcement in system/file-edit.ts.
 *
 * Only runs when a session id is present (the production tool surface
 * injects one). The existing file MUST have been read in this session —
 * a full OR partial offset/limit read authorizes the patch; only an
 * absent read or a synthetic partial view is rejected with the same
 * verbatim error Edit uses. If the on-disk mtime advanced past the
 * recorded read
 * — and the content actually differs (Windows cloud-sync benign-touch
 * guard) — the patch is rejected so the model is forced to re-read.
 */
async function assertReadBeforeWriteGate(
  sessionId: string | undefined,
  pathAbs: string,
  currentContents: string,
  /** What this one update can rest on when the file was not read: see {@link provePrintedLines}. */
  proveShown?: (sessionId: string) => Promise<SessionReadSnapshot | undefined>,
): Promise<void> {
  if (sessionId === undefined) return;

  let recordedSnapshot = getSessionReadSnapshot(sessionId, pathAbs);
  if (!isAuthorizingSessionRead(recordedSnapshot)) {
    recordedSnapshot = await proveShown?.(sessionId) ?? recordedSnapshot;
  }
  if (!isAuthorizingSessionRead(recordedSnapshot)) {
    throw new ApplyPatchRuntimeError(readBeforeWriteMessage([pathAbs]));
  }

  const recordedTs = recordedSnapshot?.timestamp;
  if (typeof recordedTs !== "number" || !Number.isFinite(recordedTs)) return;

  let currentMtimeMs: number | undefined;
  try {
    const current = await stat(pathAbs);
    if (Number.isFinite(current.mtimeMs)) currentMtimeMs = current.mtimeMs;
  } catch {
    // Best effort: a failed stat leaves the drift check inconclusive,
    // matching Edit's fall-through behavior when the re-stat fails.
    return;
  }

  if (currentMtimeMs === undefined || currentMtimeMs <= recordedTs) return;

  const recordedContent = comparableSessionContent(recordedSnapshot);
  const normalizedCurrent = currentContents.replaceAll("\r\n", "\n");
  const isFullContentMatch =
    recordedSnapshot?.viewKind === "full" &&
    recordedContent === normalizedCurrent;
  if (!isFullContentMatch) {
    throw new ApplyPatchRuntimeError(FILE_UNEXPECTEDLY_MODIFIED_ERROR);
  }
}

/** The lines a chunk replaces or, when it only adds, the context line it is placed by. */
function replacedLines(chunk: UpdateFileChunk): string {
  return chunk.oldLines.length > 0 ? chunk.oldLines.join("\n") : chunk.changeContext ?? "";
}

/**
 * Snapshot a path's pre-commit state so the commit phase can roll back. A
 * missing file (ENOENT) records `existed:false` (rollback = delete). Any other
 * read failure (EACCES, EISDIR, …) means we cannot guarantee a safe revert, so
 * we fail CLOSED here — before any byte is written — rather than risk an
 * unrecoverable partial apply.
 */
async function captureBackup(pathAbs: string): Promise<FileBackup> {
  try {
    const guard = await captureWorkspaceFilePathTransactionGuard(pathAbs);
    return {
      existed: guard.targetExisted,
      content: guard.backupContent?.toString("utf8") ?? "",
      contentBytes: guard.backupContent ?? Buffer.alloc(0),
      guard,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ApplyPatchRuntimeError(
      `Cannot snapshot ${pathAbs} for rollback safety; refusing to apply patch (${
        code ?? (error instanceof Error ? error.message : String(error))
      })`,
    );
  }
}

async function observePathState(
  backup: FileBackup,
): Promise<ApplyPatchObservedPathState> {
  const observed = await backup.guard.observeState();
  return observed.kind === "content"
    ? { kind: "content", content: observed.content.toString("utf8") }
    : observed;
}

function observedStateMatchesBackup(
  observed: ApplyPatchObservedPathState,
  backup: FileBackup,
): boolean {
  return backup.existed
    ? observed.kind === "content" && observed.content === backup.content
    : observed.kind === "missing";
}

function backupExpectedState(
  backup: FileBackup,
): WorkspaceFilePathExpectedState {
  return backup.existed
    ? { kind: "content", content: backup.contentBytes }
    : { kind: "missing" };
}

function operationExpectedState(
  operation: PlannedDiskOp,
): WorkspaceFilePathExpectedState {
  return operation.kind === "write"
    ? { kind: "content", content: Buffer.from(operation.content, "utf8") }
    : { kind: "missing" };
}

async function restoreOneBackup(
  pathAbs: string,
  backup: FileBackup,
  rollbackCandidates: readonly WorkspaceFilePathExpectedState[],
): Promise<void> {
  const backupState = backupExpectedState(backup);
  try {
    await backup.guard.assertState(backupState);
    return;
  } catch {
    // A restore is only allowed from an exact state produced (or potentially
    // produced) by this transaction. Never write through an unproved alias or
    // over bytes published by another actor.
  }

  let currentState: WorkspaceFilePathExpectedState | undefined;
  for (const candidate of rollbackCandidates) {
    try {
      await backup.guard.assertState(candidate);
      currentState = candidate;
      break;
    } catch {
      // Try the next exact transaction-owned state.
    }
  }
  if (currentState === undefined) {
    throw new ApplyPatchRuntimeError(
      `Refusing unsafe rollback for ${pathAbs}: its parent identity, existence, or exact bytes no longer match this apply_patch transaction`,
    );
  }

  if (backup.existed) {
    await backup.guard.writeBoundContent(currentState, backup.contentBytes);
  } else {
    await backup.guard.removeBoundEntry(currentState);
  }
  await backup.guard.assertState(backupState);
}

/**
 * Attempt and then verify every target that may have reached the filesystem.
 *
 * A successful restore syscall is not sufficient proof: a short write,
 * replacement race, or unusual filesystem can still leave different bytes.
 * Conversely, a restore syscall can throw after completing its effect. The
 * observed final path state is therefore the authority for reconciliation.
 */
async function restoreAndVerifyBackups(
  backups: ReadonlyMap<string, FileBackup>,
  touchedPaths: ReadonlySet<string>,
  rollbackCandidates: ReadonlyMap<
    string,
    readonly WorkspaceFilePathExpectedState[]
  >,
  restoreHook: ApplyPatchRuntimeOptions["__testRestoreBackup"],
): Promise<readonly BackupRestoreResult[]> {
  const results: BackupRestoreResult[] = [];
  for (const pathAbs of touchedPaths) {
    const backup = backups.get(pathAbs);
    if (backup === undefined) {
      results.push({
        path: pathAbs,
        restored: false,
        observed: { kind: "unreadable" },
        restoreError: new Error(
          "the path was touched before its rollback snapshot was available",
        ),
      });
      continue;
    }
    let restoreError: unknown;
    try {
      const restore = () =>
        restoreOneBackup(
          pathAbs,
          backup,
          rollbackCandidates.get(pathAbs) ?? [],
        );
      if (restoreHook === undefined) {
        await restore();
      } else {
        await restoreHook({ path: pathAbs, backup, restore });
      }
    } catch (error) {
      restoreError = error;
    }
    const observed = await observePathState(backup);
    let restored = false;
    try {
      await backup.guard.assertState(backupExpectedState(backup));
      restored = observedStateMatchesBackup(observed, backup);
    } catch {
      restored = false;
    }
    results.push({
      path: pathAbs,
      restored,
      observed,
      ...(!restored && restoreError !== undefined ? { restoreError } : {}),
    });
  }
  return results;
}

function rollbackObservationLabel(
  observed: ApplyPatchObservedPathState,
): string {
  switch (observed.kind) {
    case "content":
      return "present with unverified content";
    case "missing":
      return "missing";
    case "unreadable":
      return "unreadable";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Apply a parsed patch atomically. Historically this looped over hunks doing
 * per-hunk disk I/O, so a failure on hunk N (bad context, allowlist, or the
 * read-before-write gate) left hunks 1..N-1 already mutated on disk with no
 * rollback — and the model, seeing only the error, would retry and double-apply
 * pure insertions. This is now a transaction:
 *
 *   PHASE 1 (plan): resolve paths, run the read-before-write / mtime gate, and
 *     compute every file's final content entirely in memory. Nothing touches
 *     disk, so any validation failure aborts with the working tree untouched.
 *   PHASE 2 (commit): snapshot every path the commit will touch, then perform
 *     the writes/removes. If a step fails, revert all touched paths to their
 *     snapshots so the patch is all-or-nothing.
 *   PHASE 3 (bookkeeping): only after every disk op succeeds, update advisory
 *     session-read state — so a rollback never has to unwind it.
 */
async function applyHunksToFiles(
  hunks: readonly ApplyPatchHunk[],
  opts: ApplyPatchRuntimeOptions,
  control: SeekSequenceControl,
): Promise<{
  readonly affected: AffectedPaths;
  readonly mutationMetadata: readonly MutationMetadataEntry[];
}> {
  const effect = { crossed: false };
  try {
    return await applyHunksToFilesInner(hunks, opts, control, effect);
  } catch (error) {
    if (!effect.crossed) {
      throw markApplyPatchPreEffect(error);
    }
    throw error;
  }
}

async function applyHunksToFilesInner(
  hunks: readonly ApplyPatchHunk[],
  opts: ApplyPatchRuntimeOptions,
  control: SeekSequenceControl,
  effect: { crossed: boolean },
): Promise<{
  readonly affected: AffectedPaths;
  readonly mutationMetadata: readonly MutationMetadataEntry[];
}> {
  if (hunks.length === 0) {
    throw new ApplyPatchRuntimeError("No files were modified.");
  }
  assertApplyPatchActive(control, "transaction planning");

  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const mutationMetadata: MutationMetadataEntry[] = [];
  const plannedOps: PlannedDiskOp[] = [];

  // Virtual overlay of the planned filesystem state, so a later hunk that
  // touches a path an earlier hunk already wrote/deleted plans against that
  // pending result instead of stale disk bytes — preserving the original
  // sequential semantics without mutating disk during planning.
  const overlay = new Map<
    string,
    { readonly deleted: boolean; readonly content: string }
  >();
  const proveReadIfNeeded = async (pathAbs: string): Promise<void> => {
    const sessionId = opts.sessionId;
    if (
      sessionId !== undefined &&
      !isAuthorizingSessionRead(getSessionReadSnapshot(sessionId, pathAbs)) &&
      mayProvePrintedRead(sessionId, pathAbs)
    ) {
      // As with Edit/Write, a whole file already shown through the shell
      // counts as read. Prove it before loading the transaction's input
      // bytes so the ordinary drift gate still catches later changes.
      await provePrintedRead(sessionId, pathAbs, opts.allowedPaths, opts.rawArgs ?? {});
      assertApplyPatchActive(control, "printed-read validation");
    }
    if (
      sessionId !== undefined &&
      !isAuthorizingSessionRead(getSessionReadSnapshot(sessionId, pathAbs)) &&
      mayProveOwnShellWrite(sessionId, pathAbs)
    ) {
      // So does a file a command of the session made and left as is.
      await proveOwnShellWrite(sessionId, pathAbs, opts.allowedPaths, opts.rawArgs ?? {});
      assertApplyPatchActive(control, "created-file validation");
    }
  };
  const planRead = async (pathAbs: string): Promise<string> => {
    assertApplyPatchActive(control, "source reading");
    const pending = overlay.get(pathAbs);
    if (pending !== undefined) {
      if (pending.deleted) {
        throw new ApplyPatchRuntimeError(
          `Failed to read file to update ${pathAbs}`,
        );
      }
      return pending.content;
    }
    await proveReadIfNeeded(pathAbs);
    const content = await readFileToUpdate(pathAbs, control);
    assertApplyPatchActive(control, "source reading");
    return content;
  };
  const planReadStateIfPresent = async (
    pathAbs: string,
  ): Promise<{ readonly existed: boolean; readonly content: string }> => {
    assertApplyPatchActive(control, "source reading");
    const pending = overlay.get(pathAbs);
    if (pending !== undefined) {
      return pending.deleted
        ? { existed: false, content: "" }
        : { existed: true, content: pending.content };
    }
    try {
      await proveReadIfNeeded(pathAbs);
      const bytes = await readBoundedFile(pathAbs, control);
      assertApplyPatchActive(control, "source reading");
      const content = decodeApplyPatchFile(bytes, pathAbs);
      parseTextDocument(content, pathAbs, control);
      return {
        existed: true,
        content,
      };
    } catch (error) {
      if (error instanceof ApplyPatchRuntimeError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { existed: false, content: "" };
      }
      throw new ApplyPatchRuntimeError(
        code
          ? `${code}: Failed to read file to update ${pathAbs}`
          : `Failed to read file to update ${pathAbs}`,
      );
    }
  };

  // PHASE 1 — plan + validate entirely in memory.
  for (const hunk of hunks) {
    assertApplyPatchActive(control, "transaction planning");
    const affectedPath = hunkAffectedPath(hunk);
    const pathAbs = await resolveSafePath(hunk.path, opts);
    assertApplyPatchActive(control, "path resolution");

    if (hunk.kind === "add") {
      if (
        Buffer.byteLength(hunk.contents, "utf8") > MAX_APPLY_PATCH_FILE_BYTES
      ) {
        throw new ApplyPatchRuntimeError(
          `${hunk.path} exceeds the ${MAX_APPLY_PATCH_FILE_BYTES}-byte apply_patch output limit`,
        );
      }
      parseTextDocument(hunk.contents, hunk.path, control);
      const before = await planReadStateIfPresent(pathAbs);
      // Add File over an existing file replaces it, as Write does, so it needs the same read gate.
      // A path that does not exist yet stays a plain create.
      if (before.existed) {
        await assertReadBeforeWriteGate(opts.sessionId, pathAbs, before.content);
        assertApplyPatchActive(control, "read-before-write validation");
      }
      plannedOps.push({
        kind: "write",
        path: pathAbs,
        content: hunk.contents,
        beforeExisted: before.existed,
        beforeContent: before.content,
        recordRead: true,
      });
      overlay.set(pathAbs, { deleted: false, content: hunk.contents });
      added.push(affectedPath);
      mutationMetadata.push({
        filePath: affectedPath,
        operation: "create",
        metadata: buildFileMutationMetadata({
          filePath: affectedPath,
          operation: "create",
          beforeText: "",
          afterText: hunk.contents,
        }),
      });
      continue;
    }

    if (hunk.kind === "delete") {
      const original = await planReadStateIfPresent(pathAbs);
      const originalContents = original.content;
      // gaphunt3 #40: delete is a mutation and must honor the same
      // read-before-write / mtime-drift gate as the update path, so the
      // model cannot blind-delete an in-allowlist file it never observed
      // this session.
      await assertReadBeforeWriteGate(
        opts.sessionId,
        pathAbs,
        originalContents,
      );
      assertApplyPatchActive(control, "read-before-write validation");
      plannedOps.push({
        kind: "remove",
        path: pathAbs,
        beforeExisted: original.existed,
        beforeContent: originalContents,
        dropRead: true,
      });
      overlay.set(pathAbs, { deleted: true, content: "" });
      deleted.push(affectedPath);
      mutationMetadata.push({
        filePath: affectedPath,
        operation: "edit",
        metadata: buildFileMutationMetadata({
          filePath: affectedPath,
          operation: "edit",
          beforeText: originalContents,
          afterText: "",
        }),
      });
      continue;
    }

    const currentContents = await planRead(pathAbs);
    await assertReadBeforeWriteGate(opts.sessionId, pathAbs, currentContents, (sessionId) =>
      provePrintedLines(sessionId, pathAbs, hunk.chunks.map(replacedLines), opts.allowedPaths, opts.rawArgs ?? {}));
    assertApplyPatchActive(control, "read-before-write validation");
    const applied = await deriveNewContentsFromChunks(
      pathAbs,
      hunk.chunks,
      currentContents,
      control,
    );
    const writePathAbs =
      hunk.movePath === null
        ? pathAbs
        : await resolveSafePath(hunk.movePath, opts);
    assertApplyPatchActive(control, "path resolution");
    const destinationBefore =
      writePathAbs === pathAbs
        ? { existed: true, content: currentContents }
        : await planReadStateIfPresent(writePathAbs);
    // A move onto an existing file replaces that file too; reading only the source is not enough.
    if (writePathAbs !== pathAbs && destinationBefore.existed) {
      await assertReadBeforeWriteGate(opts.sessionId, writePathAbs, destinationBefore.content);
      assertApplyPatchActive(control, "read-before-write validation");
    }
    plannedOps.push({
      kind: "write",
      path: writePathAbs,
      content: applied.newContents,
      beforeExisted: destinationBefore.existed,
      beforeContent: destinationBefore.content,
      recordRead: true,
    });
    overlay.set(writePathAbs, { deleted: false, content: applied.newContents });
    // Only remove the source on a real move; a "move" whose destination
    // normalizes back to the source must keep the rewritten file.
    if (hunk.movePath !== null && writePathAbs !== pathAbs) {
      plannedOps.push({
        kind: "remove",
        path: pathAbs,
        beforeExisted: true,
        beforeContent: currentContents,
        dropRead: true,
      });
      overlay.set(pathAbs, { deleted: true, content: "" });
    }
    modified.push(affectedPath);
    mutationMetadata.push({
      filePath: affectedPath,
      operation: "edit",
      metadata: buildFileMutationMetadata({
        filePath: affectedPath,
        operation: "edit",
        beforeText: applied.originalContents,
        afterText: applied.newContents,
      }),
    });
  }

  assertApplyPatchActive(control, "mutation boundary");

  // PHASE 2 — the mutation boundary is crossed once the first target is
  // touched; the rollback machinery below owns every path from here on.
  effect.crossed = true;

  // Snapshot every touched path, then commit with rollback.
  const backups = new Map<string, FileBackup>();
  const touchedPaths = new Set<string>();
  const completedPathStates = new Map<string, WorkspaceFilePathExpectedState>();
  const rollbackCandidates = new Map<
    string,
    WorkspaceFilePathExpectedState[]
  >();
  const pathEffectCounts = new Map<string, number>();
  try {
    try {
      for (const op of plannedOps) {
        assertApplyPatchActive(control, "rollback snapshot capture");
        if (!backups.has(op.path)) {
          const backup = await captureBackup(op.path);
          assertApplyPatchActive(control, "rollback snapshot capture");
          if (
            backup.existed !== op.beforeExisted ||
            (backup.existed &&
              !backup.contentBytes.equals(
                Buffer.from(op.beforeContent, "utf8"),
              ))
          ) {
            throw new ApplyPatchRuntimeError(
              `Cannot snapshot ${op.path} for rollback safety; its existence or exact bytes changed after apply_patch planning`,
            );
          }
          backups.set(op.path, backup);
        }
      }
      await opts.__testAfterBackupsCaptured?.({
        paths: [...backups.keys()],
      });
      assertApplyPatchActive(control, "rollback snapshot capture");
      for (const op of plannedOps) {
        assertApplyPatchActive(control, "filesystem commit");
        const backup = backups.get(op.path);
        if (backup === undefined) {
          throw new ApplyPatchRuntimeError(
            `Missing rollback snapshot for ${op.path}`,
          );
        }
        const completedState = completedPathStates.get(op.path);
        if (completedState === undefined) {
          await backup.guard.assertOriginalState();
        } else {
          await backup.guard.assertState(completedState);
        }
        const beforeState = completedState ?? backupExpectedState(backup);
        await backup.guard.prepareBoundMutation(
          beforeState,
          op.kind === "write" ? "write" : "remove",
        );
        await opts.__testAfterPreWriteCheck?.({
          path: op.path,
          kind: op.kind,
        });
        assertApplyPatchActive(control, "filesystem commit");
        const afterState = operationExpectedState(op);

        // Mark the path before invoking the syscall: a rejected or interrupted
        // write can still have produced a partial filesystem effect.
        const priorEffectCount = pathEffectCounts.get(op.path) ?? 0;
        let effectStarted = false;
        const markEffectStarted = (): void => {
          if (effectStarted) return;
          effectStarted = true;
          touchedPaths.add(op.path);
          pathEffectCounts.set(op.path, priorEffectCount + 1);
          const candidates = rollbackCandidates.get(op.path) ?? [];
          candidates.push(afterState);
          rollbackCandidates.set(op.path, candidates);
        };
        try {
          if (op.kind === "write") {
            await backup.guard.writeBoundContent(
              beforeState,
              Buffer.from(op.content, "utf8"),
              markEffectStarted,
            );
          } else {
            await backup.guard.removeBoundEntry(beforeState, markEffectStarted);
          }
          // Once a descriptor-bound effect may have happened, cancellation is
          // routed through the transaction's normal verified rollback path.
          assertApplyPatchActive(control, "filesystem commit");
        } catch (error) {
          if (
            error instanceof WorkspaceFileMutationPreEffectConflictError &&
            priorEffectCount === 0 &&
            effectStarted
          ) {
            // O_EXCL/EEXIST proves this operation had no effect. If this path had
            // no earlier batch operation either, rollback must not delete the
            // concurrently published target.
            touchedPaths.delete(op.path);
            pathEffectCounts.delete(op.path);
          }
          throw error;
        }
        await backup.guard.assertState(afterState);
        completedPathStates.set(op.path, afterState);
      }
    } catch (error) {
      if (touchedPaths.size === 0) {
        throw new ApplyPatchRuntimeError(
          `apply_patch stopped before writing any target path. ${errorMessage(
            error,
          )}`,
        );
      }
      const restoreResults = await restoreAndVerifyBackups(
        backups,
        touchedPaths,
        rollbackCandidates,
        opts.__testRestoreBackup,
      );
      const unverified = restoreResults.filter((result) => !result.restored);
      if (unverified.length === 0) {
        throw new ApplyPatchRuntimeError(
          `apply_patch failed while writing and was rolled back; every touched ` +
            `file target was verified restored to its captured contents and ` +
            `existence. ${errorMessage(error)}`,
        );
      }

      const unverifiedDetails = unverified
        .map((result) => {
          const restoreFailure =
            result.restoreError === undefined
              ? ""
              : `; restore failed: ${errorMessage(result.restoreError)}`;
          return `${result.path} (${rollbackObservationLabel(
            result.observed,
          )}${restoreFailure})`;
        })
        .join("; ");
      throw new ApplyPatchRuntimeError(
        `apply_patch failed while writing and rollback was incomplete. ` +
          `${unverified.length} path(s) could not be verified restored and ` +
          `must be re-read before another mutation: ${unverifiedDetails}. ` +
          `Original write failure: ${errorMessage(error)}`,
      );
    }

    // PHASE 3 — every disk op succeeded; update advisory session-read state.
    for (const op of plannedOps) {
      if (op.kind === "write") {
        if (op.recordRead) {
          await recordPostWriteRead(opts.sessionId, op.path, op.content);
        }
      } else if (op.dropRead && opts.sessionId !== undefined) {
        dropSessionReadSnapshot(opts.sessionId, op.path);
      }
    }

    return {
      affected: { added, modified, deleted },
      mutationMetadata,
    };
  } finally {
    await Promise.all(
      [...backups.values()].map((backup) => backup.guard.dispose()),
    );
  }
}

async function applyParsedPatch(
  parsed: ApplyPatchArgs,
  opts: ApplyPatchRuntimeOptions,
  control: SeekSequenceControl,
): Promise<ApplyPatchResult> {
  const { affected, mutationMetadata } = await applyHunksToFiles(
    parsed.hunks,
    opts,
    control,
  );
  return {
    affected,
    summary: printSummary(affected),
    metadata: {
      affectedPaths: affected,
      fileMutations: mutationMetadata,
    },
  };
}

export async function applyPatchText(
  patch: string,
  opts: ApplyPatchRuntimeOptions,
): Promise<ApplyPatchResult> {
  let control: SeekSequenceControl;
  let parsed: ApplyPatchArgs;
  try {
    control = createRuntimeControl(opts);
    assertApplyPatchActive(control, "payload parsing");
    parsed = parsePatch(patch, "lenient", control);
  } catch (error) {
    throw markApplyPatchPreEffect(error);
  }
  return applyParsedPatch(parsed, opts, control);
}
