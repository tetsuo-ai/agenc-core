/**
 * Pure dispatch logic for the AgenC TUI tool renderer's
 * `renderToolResultMessage`. Lives in a JSX-free `.ts` file (no React,
 * no renderer imports) so unit tests can exercise the dispatch
 * decision without dragging the moved component chain into vitest
 * (that chain reaches `config.ts` which `require()`s
 * feature-gated paths the source resolver cannot follow).
 *
 * @module
 */

import { isRecord } from "../utils/record.js";

/**
 * Hardcoded copies of the live registered tool names that the TUI
 * dispatches structurally. Canonical sources:
 *   - `runtime/src/tools/system/bash.ts`      -> "system.bash"
 *   - `runtime/src/tools/system/file-edit.ts`  -> "Edit"
 *   - `runtime/src/tools/system/file-read.ts`  -> "FileRead"
 *   - `runtime/src/tools/system/file-write.ts` -> "Write"
 *   - `runtime/src/tools/system/grep.ts`       -> "Grep"
 *   - `runtime/src/tools/system/glob.ts`       -> "Glob"
 * Inlined here instead of imported because the live modules pull
 * heavy runtime dependencies (e.g. the `diff` package, OS-bound
 * exec); if the live names change, update these in lockstep.
 */
export const BASH_TOOL_NAME_FOR_DISPATCH = "system.bash";
// Transcript rendering is a read-only compatibility boundary. Old persisted
// Bash calls remain renderable, but this spelling is never registered or sent
// back through live tool dispatch.
const HISTORICAL_BASH_TOOL_NAME_FOR_RENDERING = "Bash";
/**
 * The live daemon registers the shell tool as `exec_command` (shown "Run" in
 * the TUI), not "system.bash". Its `exec_command_end` result is wrapped in the same
 * `<bash-stdout>` envelope as system.bash (see
 * `session-transcript.formatStructuredToolResult`), so it dispatches to the
 * same bash-output view.
 */
export const EXEC_COMMAND_TOOL_NAME_FOR_DISPATCH = "exec_command";
/** `write_stdin` results carry the same exec footer as `exec_command`. */
export const WRITE_STDIN_TOOL_NAME_FOR_DISPATCH = "write_stdin";
export const EDIT_TOOL_NAME_FOR_DISPATCH = "Edit";
export const FILE_READ_TOOL_NAME_FOR_DISPATCH = "FileRead";
export const FILE_WRITE_TOOL_NAME_FOR_DISPATCH = "Write";
export const GREP_TOOL_NAME_FOR_DISPATCH = "Grep";
export const GLOB_TOOL_NAME_FOR_DISPATCH = "Glob";
/** `runtime/src/bin/model-facing-tools.ts`; its result is a JSON object. */
export const WEB_SEARCH_TOOL_NAME_FOR_DISPATCH = "WebSearch";
/** `runtime/src/bin/model-facing-tools.ts`; its result is a JSON object. */
export const WEB_FETCH_TOOL_NAME_FOR_DISPATCH = "web_fetch";

/** Where the TUI should send a tool result for rendering. */
export type ToolResultDispatchTarget =
  | "bash-output-view"
  | "edit-diff-view"
  | "file-read-view"
  | "file-write-view"
  | "grep-matches-view"
  | "glob-paths-view"
  | "web-search-view"
  | "web-fetch-view"
  | "tool-error-view"
  | "suppress"
  | "generic";

/**
 * The live daemon's `exec_command` and `write_stdin` results are PLAIN strings
 * (no `<bash-stdout>` envelope): raw stdout, then a footer line for the model
 * such as `[exec exit_code=0 wall_time=0.0300s tokens=69]` or
 * `[exec yielded=true wall_time=1.0030s tokens=0 session_id=1]`. Match any such
 * footer line so every exec result routes to the bash-output view, which turns
 * the footer into words and never shows it raw.
 */
const EXEC_TRAILER_RE = /(^|\n)\[exec [^\]\n]*\]/;

/**
 * The live daemon's `FileRead` result is the file body with line-number
 * prefixes, e.g. `  31→    ...` (number, then a `→` arrow). Detect at least one
 * such line so a raw read result routes to the "Read N lines" view.
 */
const FILE_READ_LINE_RE = /(^|\n)\s*\d+→/;

/**
 * The live daemon's `Grep` result is either a files-with-matches block
 * (`Found 1 file\n<path>`), a per-file count block ending in
 * `Found N total occurrences across M files.`, or a `file:line:content` /
 * `file:count` match list. Detect the `Found ...` summary or a `path:line`
 * shape so a raw grep result routes to the tidy count view.
 */
const GREP_FOUND_RE = /Found \d+ (file|files|match|matches|total occurrences)/;

/**
 * The live daemon's `Edit`/`MultiEdit`/`Write` SUCCESS result is a bare
 * success sentence (no diff data — the diff is rendered from the tool-use
 * INPUT on the call row instead). Suppress it so the result renders exactly
 * once (the diff), not twice. The daemon emits several success shapes that all
 * mean "the write applied", and the suppress predicate must cover every one or
 * the raw sentence double-renders alongside the diff:
 *
 *   - single Edit / existing-file Write:
 *       "The file <path> has been updated successfully."
 *   - replace_all Edit (`successText(_, true)`):
 *       "The file <path> has been updated. All occurrences were successfully
 *        replaced."
 *   - MultiEdit (`multiEditSuccessText`): the "...updated successfully." clause
 *       is FOLLOWED by " N edits applied with M replacements." — so the success
 *       phrase is mid-string, not end-anchored.
 *   - new-file Write (`file-write.ts`):
 *       "File created successfully at: <path>" — "successfully" is mid-string
 *       and the line ends with a path, not "successfully.".
 *
 * Each regex is unanchored at the tail so the MultiEdit trailer and the Write
 * path suffix don't defeat the match, but each still requires the specific
 * success wording so a FAILED edit/write (which uses different wording and is
 * routed through the error/generic path) never matches.
 */
const EDIT_SUCCESS_RE =
  /\bhas been updated successfully\.|\bhas been updated\. All occurrences were successfully replaced\./;
const WRITE_SUCCESS_RE =
  /\bhas been (created|written) successfully\.|\bFile created successfully at:/;

/**
 * The live daemon's TodoWrite SUCCESS result is a boilerplate sentence —
 * "Todos have been modified successfully. Ensure that you continue to use the
 * todo list…" — that carries no information the user needs (the todo state is
 * shown from the tool-use INPUT on the call row, the same way Edit/Write diffs
 * are). Suppress it so the verbose boilerplate never renders, mirroring the
 * Edit/Write success suppression. Anchored on the specific success wording so a
 * FAILED TodoWrite (different wording, routed through the error/generic path)
 * never matches.
 */
const TODO_WRITE_SUCCESS_RE = /\bTodos have been modified successfully\./;

/**
 * Heuristic for a bare Grep match list with no `Found ...` summary line — every
 * non-empty line looks like `path:line:content` or `path:count` (the
 * files-with-counts and matches shapes the daemon emits). Used so a raw match
 * list still routes to the count view instead of dumping under the call row.
 */
function isGrepMatchList(content: string): boolean {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  return lines.every((line) => /^[^:\n]+:\d+(:|$)/.test(line));
}

/**
 * Decide the rendering target for a tool result.
 *
 * Dispatch is deliberately exact-case (not lowercased) so a future
 * tool with a similar name doesn't accidentally inherit a routed
 * renderer. Each routed tool also requires its specific envelope
 * tag in the joined content (produced by
 * `session-transcript.formatStructuredToolResult`); bare-string results
 * (compatibility or error-path) always fall through to the generic renderer.
 *
 * The `<tool-error>` envelope is the cross-cutting error path —
 * dispatched regardless of tool name when the migrated renderer
 * paths a tool result through the error message channel. This is the
 * structured replacement for `FallbackToolUseErrorMessage`
 * fallback.
 */
export function pickToolResultDispatch(
  toolName: string,
  joinedContent: string,
): ToolResultDispatchTarget {
  // Error envelope is checked first and is tool-name-agnostic — any
  // tool that reports its result via the error channel renders through
  // the same structured error view.
  if (joinedContent.includes("<tool-error>")) {
    return "tool-error-view";
  }
  // -------------------------------------------------------------------------
  // Tagged-envelope paths (produced by
  // `session-transcript.formatStructuredToolResult` when the daemon emits a
  // structured `*_end` event). Kept for backward/forward compatibility.
  // -------------------------------------------------------------------------
  if (
    (toolName === BASH_TOOL_NAME_FOR_DISPATCH ||
      toolName === HISTORICAL_BASH_TOOL_NAME_FOR_RENDERING ||
      toolName === EXEC_COMMAND_TOOL_NAME_FOR_DISPATCH) &&
    joinedContent.includes("<bash-stdout>")
  ) {
    return "bash-output-view";
  }
  if (
    toolName === EDIT_TOOL_NAME_FOR_DISPATCH &&
    joinedContent.includes("<edit-diff>")
  ) {
    return "edit-diff-view";
  }
  if (
    toolName === FILE_READ_TOOL_NAME_FOR_DISPATCH &&
    (joinedContent.includes("<read-content>") ||
      joinedContent.includes("<read-lines>"))
  ) {
    return "file-read-view";
  }
  if (
    toolName === FILE_WRITE_TOOL_NAME_FOR_DISPATCH &&
    joinedContent.includes("<write-summary>")
  ) {
    return "file-write-view";
  }
  if (
    toolName === GREP_TOOL_NAME_FOR_DISPATCH &&
    joinedContent.includes("<grep-matches>")
  ) {
    return "grep-matches-view";
  }
  if (
    toolName === GLOB_TOOL_NAME_FOR_DISPATCH &&
    joinedContent.includes("<glob-paths>")
  ) {
    return "glob-paths-view";
  }
  // -------------------------------------------------------------------------
  // LIVE raw-string paths. The running daemon sends tool results as plain
  // strings WITHOUT any envelope tags (confirmed against session rollouts), so
  // the routing must recognize the actual shapes the daemon emits.
  // -------------------------------------------------------------------------
  if (
    toolName === BASH_TOOL_NAME_FOR_DISPATCH ||
    toolName === HISTORICAL_BASH_TOOL_NAME_FOR_RENDERING ||
    toolName === EXEC_COMMAND_TOOL_NAME_FOR_DISPATCH ||
    toolName === WRITE_STDIN_TOOL_NAME_FOR_DISPATCH
  ) {
    if (EXEC_TRAILER_RE.test(joinedContent)) {
      return "bash-output-view";
    }
  }
  if (toolName === FILE_READ_TOOL_NAME_FOR_DISPATCH) {
    if (FILE_READ_LINE_RE.test(joinedContent)) {
      return "file-read-view";
    }
  }
  if (toolName === GREP_TOOL_NAME_FOR_DISPATCH) {
    if (GREP_FOUND_RE.test(joinedContent) || isGrepMatchList(joinedContent)) {
      return "grep-matches-view";
    }
  }
  // Edit/MultiEdit/Write success: the result has NO diff data — the compact
  // diff is rendered from the tool-use INPUT on the call row instead. Suppress
  // the redundant "updated successfully" body so the result shows once (the
  // diff), not twice. Failed edits do NOT match this and still render their
  // error through the generic/error path (P0).
  if (
    toolName === EDIT_TOOL_NAME_FOR_DISPATCH ||
    toolName === "MultiEdit" ||
    toolName === FILE_WRITE_TOOL_NAME_FOR_DISPATCH
  ) {
    const trimmed = joinedContent.trim();
    if (EDIT_SUCCESS_RE.test(trimmed) || WRITE_SUCCESS_RE.test(trimmed)) {
      return "suppress";
    }
  }
  // WebSearch: say how many results came from which search, not the JSON.
  if (
    toolName === WEB_SEARCH_TOOL_NAME_FOR_DISPATCH &&
    summarizeWebSearchResult(joinedContent) !== undefined
  ) {
    return "web-search-view";
  }
  // web_fetch: say which fetch answered when DeepSeek's fetch was involved.
  if (
    toolName === WEB_FETCH_TOOL_NAME_FOR_DISPATCH &&
    summarizeWebFetchResult(joinedContent) !== undefined
  ) {
    return "web-fetch-view";
  }
  // TodoWrite success: the boilerplate "Todos have been modified successfully…"
  // body is noise — the todo state is shown from the tool-use INPUT on the call
  // row. Suppress it the same way Edit/Write success bodies are. A failed
  // TodoWrite uses different wording and still renders through generic/error.
  if (toolName === "TodoWrite") {
    if (TODO_WRITE_SUCCESS_RE.test(joinedContent.trim())) {
      return "suppress";
    }
  }
  return "generic";
}

/**
 * Collapse a tool result content value into a flat string for tag
 * extraction and fallback rendering. Mirrors the existing
 * `resultText` helper in `tool-rendering.tsx` (kept in sync by hand;
 * see test coverage).
 */
function shortJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const text = JSON.stringify(value);
    if (text.length <= 140) return text;
    return `${text.slice(0, 137)}...`;
  } catch {
    return String(value);
  }
}

function isStructuredTextBlock(
  item: unknown,
): item is { readonly type: "text"; readonly text: string } {
  return (
    isRecord(item) &&
    item.type === "text" &&
    typeof item.text === "string"
  );
}

/** What a WebSearch result row shows: the backend and the sources it found. */
export interface WebSearchResultSummary {
  /** The search that produced the results, e.g. "DeepSeek search". */
  readonly source: string;
  readonly results: readonly { readonly title: string; readonly url: string }[];
  /** Why DeepSeek's search was not used, when the result fell back. */
  readonly deepseekFallback?: string;
}

const WEB_SEARCH_SOURCE_LABELS: Readonly<Record<string, string>> = {
  tavily: "Tavily",
  exa: "Exa",
  you: "You.com",
  jina: "Jina",
  bing: "Bing",
  mojeek: "Mojeek",
  linkup: "Linkup",
  firecrawl: "Firecrawl",
  custom: "Custom search",
  deepseek_search: "DeepSeek search",
  grok_web_search: "Grok web search",
  "ollama-cloud_web_search": "Ollama web search",
  openrouter_web_search: "OpenRouter web search",
  venice_web_search: "Venice web search",
  abliteration_web_search: "abliteration.ai web search",
  duckduckgo_html: "DuckDuckGo",
  duckduckgo_instant_answer: "DuckDuckGo",
};

function webSearchSourceLabel(source: string): string {
  const known = WEB_SEARCH_SOURCE_LABELS[source];
  if (known !== undefined) return known;
  try {
    // A configured endpoint reports its URL; its host names it well enough.
    return new URL(source).host || source;
  } catch {
    return source;
  }
}

/** Parse the live WebSearch tool's JSON result; undefined for anything else. */
export function summarizeWebSearchResult(
  content: string,
): WebSearchResultSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.source !== "string" || !Array.isArray(parsed.results)) {
    return undefined;
  }
  const results = parsed.results.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.url !== "string" || entry.url.length === 0) return [];
    const title = typeof entry.title === "string" && entry.title.trim().length > 0
      ? entry.title.trim()
      : entry.url;
    return [{ title, url: entry.url }];
  });
  return {
    source: webSearchSourceLabel(parsed.source),
    results,
    ...(typeof parsed.deepseek_search_fallback === "string"
      ? { deepseekFallback: parsed.deepseek_search_fallback }
      : {}),
  };
}

/**
 * What a web_fetch result row shows once DeepSeek's fetch was involved: the
 * fetch that answered, how much text the model got, and why DeepSeek's fetch
 * was not used when the result fell back. Other web_fetch results keep the
 * generic row.
 */
export interface WebFetchResultSummary {
  /** "DeepSeek fetch" or "local fetch". */
  readonly source: string;
  /** Lines of page text the model got (the extraction when there is one). */
  readonly lines: number;
  readonly extracted: boolean;
  /** The origin status when the local fetch got a failing one. */
  readonly failedStatus?: number;
  /** The local fetch's own error, when it failed too. */
  readonly error?: string;
  readonly title?: string;
  readonly url?: string;
  /** Why DeepSeek's fetch was not used, when the result fell back. */
  readonly deepseekFallback?: string;
}

function countLines(value: string): number {
  const trimmed = value.replace(/\s+$/u, "");
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length;
}

/** Parse the live web_fetch tool's JSON result; undefined unless DeepSeek was involved. */
export function summarizeWebFetchResult(
  content: string,
): WebFetchResultSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const fromDeepSeek = parsed.source === "deepseek_fetch";
  const deepseekFallback = typeof parsed.deepseek_fetch_fallback === "string"
    ? parsed.deepseek_fetch_fallback
    : undefined;
  if (!fromDeepSeek && deepseekFallback === undefined) return undefined;
  const extracted = typeof parsed.extracted === "string";
  const text = extracted
    ? (parsed.extracted as string)
    : typeof parsed.content === "string"
      ? parsed.content
      : "";
  const title = typeof parsed.title === "string" && parsed.title.trim().length > 0
    ? parsed.title.trim()
    : undefined;
  const url = typeof parsed.final_url === "string"
    ? parsed.final_url
    : typeof parsed.url === "string"
      ? parsed.url
      : undefined;
  return {
    source: fromDeepSeek ? "DeepSeek fetch" : "local fetch",
    lines: countLines(text),
    extracted,
    ...(parsed.ok === false && typeof parsed.status === "number"
      ? { failedStatus: parsed.status }
      : {}),
    ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(deepseekFallback !== undefined ? { deepseekFallback } : {}),
  };
}

/** The one-line web_fetch row, e.g. "42 lines via DeepSeek fetch". */
export function webFetchResultLine(summary: WebFetchResultSummary): string {
  const what = summary.error !== undefined
    ? summary.error
    : summary.failedStatus !== undefined
      ? `HTTP ${summary.failedStatus} via ${summary.source}`
      : summary.lines === 0
        ? `no content via ${summary.source}`
        : `${summary.lines} ${summary.lines === 1 ? "line" : "lines"}${summary.extracted ? " extracted" : ""} via ${summary.source}`;
  return summary.deepseekFallback === undefined
    ? what
    : `${what} (DeepSeek fetch: ${summary.deepseekFallback})`;
}

export function resultTextForTuiTool(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    // Structured-content-block array shape (the shape that
    // `session-transcript.formatStructuredToolResult` produces). Flatten
    // by joining the `.text` fields with newlines so tag-extraction
    // helpers see one continuous string with the tool envelope.
    if (value.length > 0 && value.every(isStructuredTextBlock)) {
      return value
        .map((item) => (item as { readonly text: string }).text)
        .join("\n");
    }
    return value.map(resultTextForTuiTool).join("\n");
  }
  if (isRecord(value)) {
    if (typeof value.content === "string") return value.content;
    if (
      Array.isArray(value.content) &&
      value.content.every(isStructuredTextBlock)
    ) {
      return value.content
        .map((item) => (item as { readonly text: string }).text)
        .join("\n");
    }
  }
  return shortJson(value);
}
