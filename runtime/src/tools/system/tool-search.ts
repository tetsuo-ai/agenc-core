import type { Tool, ToolCatalogEntry } from "../types.js";
import {
  decodeMcpToolNameFromWire,
  encodeMcpToolNameForWire,
} from "../../llm/wire/mcp-tool-naming.js";
import { sanitizeSystemReminderContent } from "../../prompts/attachments/system-reminder-sanitizer.js";
import { foreignToolNameTargets } from "../tool-name-suggestion.js";
import { SYSTEM_SEARCH_TOOLS_NAME } from "./tool-search-name.js";
import {
  codingToolMetadata,
  MAX_RESULTS,
  normalizePositiveInteger,
  okResult,
  SESSION_ADVERTISED_TOOL_NAMES_ARG,
  SESSION_TOOL_CATALOG_SCOPE_ARG,
  toOptionalString,
  type CodingToolConfig,
} from "./coding-common.js";

function splitSearchTokens(query: string): readonly string[] {
  return [...new Set(query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0))];
}

// Small vocabulary bridges, applied to both names and catalog descriptions.
// Keep explicit identities and filters literal; these only rank search results.
const RELATED_SEARCH_TERMS: readonly (readonly string[])[] = [
  ["web", "internet", "online"],
  ["search", "find", "lookup"],
  ["fetch", "retrieve", "download"],
  ["page", "webpage"],
  ["file", "files", "filesystem"],
  ["directory", "directories", "folder", "folders"],
  ["skill", "skills"],
];
const SEARCH_STOP_WORDS = new Set(["a", "an", "and", "or", "the", "to", "for", "of", "with", "using"]);
type CatalogSearchScore = readonly [priority: number, matches: number, direct: number, name: number];

function parseToolSearchQuery(rawQuery?: string): {
  readonly query?: string;
  readonly selections: readonly string[];
} {
  if (!rawQuery) return { selections: [] };
  const selections: string[] = [];
  const remaining: string[] = [];
  for (const token of rawQuery.split(/\s+/)) {
    const trimmed = token.trim();
    if (trimmed.toLowerCase().startsWith("select:")) {
      const selected = trimmed.slice("select:".length);
      for (const name of selected.split(",")) {
        const normalized = name.trim();
        if (normalized.length > 0) selections.push(normalized);
      }
      continue;
    }
    if (trimmed.length > 0) remaining.push(trimmed);
  }
  return {
    query: remaining.join(" ").trim() || undefined,
    selections,
  };
}

function scoreCatalogEntry(
  entry: ToolCatalogEntry,
  query: string | undefined,
  tokens: readonly string[],
  foreignTargets: readonly string[],
): CatalogSearchScore | undefined {
  if (!query) return [10, 0, 0, 0];
  const lowered = query.toLowerCase();
  const entryName = entry.name.toLowerCase();
  const family = entry.metadata.family.toLowerCase();
  const source = entry.metadata.source.toLowerCase();
  const keywords = entry.metadata.keywords?.map((keyword) => keyword.toLowerCase()) ?? [];
  const haystack = [
    entryName,
    splitSearchTokens(entry.name).join(" "),
    entry.description.toLowerCase(),
    family,
    source,
    ...keywords,
    ...(entry.metadata.preferredProfiles?.map((profile) => profile.toLowerCase()) ?? []),
  ];
  if (entryName === lowered) return [0, 0, 0, 0];
  // The query is another harness's name for this tool (`Agent` names
  // spawn_agent). Without this, the agent tools that only share its default
  // `agent` keyword sort ahead of it by name and fill the shortlist.
  const foreign = foreignTargets.indexOf(entry.name);
  if (foreign >= 0) return [1, foreignTargets.length - foreign, 0, 0];
  if (entryName.startsWith(lowered)) return [2, 0, 0, 0];
  if (keywords.some((keyword) => keyword === lowered)) return [3, 0, 0, 0];
  if (family === lowered || source === lowered) return [4, 0, 0, 0];
  const words = new Set(haystack.flatMap(splitSearchTokens));
  let matches = 0;
  let direct = 0;
  let name = 0;
  for (const token of tokens) {
    if (haystack.some((part) => part.includes(token))) {
      matches++;
      direct++;
      if (entryName.includes(token)) name++;
    } else {
      const related = RELATED_SEARCH_TERMS.find((terms) => terms.includes(token));
      if (related?.some((term) => words.has(term))) matches++;
    }
  }
  // Coverage wins, then literal matches, then matches in the tool's identity.
  // A mixed-intent query can find several useful tools without matching every word.
  return matches > 0 ? [5, matches, direct, name] : undefined;
}

function mcpUseHint(toolName: string, available: boolean): string | undefined {
  if (!toolName.startsWith("mcp.")) return undefined;
  const wireName = encodeMcpToolNameForWire(toolName);
  if (!available) {
    return `This MCP function is not loaded yet. First call system.searchTools with {"select":"${toolName}"} to load its argument schema. Do not call it or guess its arguments before loading. After loading, use the function ${wireName}; the runtime maps it to ${toolName}. It is not a shell command or a skill.`;
  }
  const nameHint =
    wireName === toolName
      ? `Call the selected MCP tool through the tool-call interface as ${toolName}, with JSON arguments.`
      : `Call the selected MCP tool through the tool-call interface using the available function ${wireName}; the runtime maps it to ${toolName}.`;
  return `${nameHint} The selected MCP function is now available; make that tool call directly as your next action when the user asked for it. It is not a shell command and not a skill. Do not use exec_command, Skill, echo, or any shell/script placeholder as a note to yourself before calling it.`;
}

function modelFacingToolSearchText(value: string): string {
  return sanitizeSystemReminderContent(value);
}

function modelFacingToolSearchStrings(
  values: readonly string[] | undefined,
): string[] | undefined {
  return values?.map(modelFacingToolSearchText);
}

function modelFacingToolSearchMetadata(
  metadata: ToolCatalogEntry["metadata"],
): Record<string, unknown> {
  return {
    family: modelFacingToolSearchText(metadata.family),
    source: modelFacingToolSearchText(metadata.source),
    hiddenByDefault: metadata.hiddenByDefault,
    mutating: metadata.mutating,
    deferred: metadata.deferred,
    ...(metadata.keywords !== undefined
      ? { keywords: modelFacingToolSearchStrings(metadata.keywords) }
      : {}),
    ...(metadata.preferredProfiles !== undefined
      ? {
          preferredProfiles: modelFacingToolSearchStrings(
            metadata.preferredProfiles,
          ),
        }
      : {}),
  };
}

const SUMMARY_MAX_CHARS = 160;
const SUMMARY_MIN_CHARS = 40;

/**
 * The opening sentences of a catalog description, at least SUMMARY_MIN_CHARS
 * and at most SUMMARY_MAX_CHARS long: enough to decide whether to load the
 * tool. Loading it sends the full description with its schema.
 */
export function catalogSummary(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const boundary = /[.!?](?=\s|$)/g;
  let end = flat.length;
  for (let match = boundary.exec(flat); match !== null; match = boundary.exec(flat)) {
    if (match.index + 1 >= SUMMARY_MIN_CHARS) {
      end = match.index + 1;
      break;
    }
  }
  const summary = flat.slice(0, end);
  if (summary.length <= SUMMARY_MAX_CHARS) return summary;
  const cut = summary.lastIndexOf(" ", SUMMARY_MAX_CHARS - 3);
  return `${summary.slice(0, cut > 0 ? cut : SUMMARY_MAX_CHARS - 3)}...`;
}

const COMPACT_LOAD_HINT = "Load an unlisted tool with select:<name> before calling it.";
const COMPACT_MCP_USE_HINT =
  "The MCP tools are now functions in your tool list, named mcp__SERVER__TOOL. Call them directly, never through exec_command, Skill or echo.";

function normalizeSelections(args: Record<string, unknown>): readonly string[] {
  const parsedQuery = parseToolSearchQuery(toOptionalString(args.query));
  return [
    ...parsedQuery.selections,
    // A string may list several names separated by commas, as select: in a
    // query does; Light presents select as a string (tools/light-presentation.ts).
    ...(
      typeof args.select === "string"
        ? args.select.split(",")
        : Array.isArray(args.select)
          ? args.select.filter((entry): entry is string => typeof entry === "string")
          : []
    ),
  ]
    .map((entry) => entry.trim())
    .filter((entry, index, all) => entry.length > 0 && all.indexOf(entry) === index);
}

function mcpServerPrefixForSelection(selection: string): string | undefined {
  if (!selection.startsWith("mcp.") && !selection.includes(".")) {
    return `mcp.${selection}.`;
  }
  if (selection.startsWith("mcp.") && selection.slice("mcp.".length).split(".").length === 1) {
    return `${selection}.`;
  }
  return undefined;
}

/** The tool's own name behind `mcp.<server>.`; undefined for a built-in tool. */
function mcpShortName(name: string): string | undefined {
  if (!name.startsWith("mcp.")) return undefined;
  const separator = name.indexOf(".", "mcp.".length);
  return separator < 0 ? undefined : name.slice(separator + 1);
}

/** A group (`browser_*`) that names more tools than this lists them instead of loading them. */
const MAX_GROUP_TOOLS = 32;

/**
 * The tools AgenC Desktop attaches to a chat. Its instructions name them without the server, and another server may
 * use the same names (Playwright's also has browser_click), so a short name or a group means Desktop's own first.
 */
const DESKTOP_TOOL_PREFIX = "mcp.agenc-desktop-control.";

function ownFirst(matches: readonly ToolCatalogEntry[]): readonly ToolCatalogEntry[] {
  const own = matches.filter((entry) => entry.name.startsWith(DESKTOP_TOOL_PREFIX));
  return own.length > 0 ? own : matches;
}

/** The MCP tools a group such as `browser_*` or `mcp.<server>.browser_*` names; undefined when it is no group. */
function groupMembers(
  selection: string,
  catalog: readonly ToolCatalogEntry[],
): readonly ToolCatalogEntry[] | undefined {
  const prefix = /^(?:mcp\.[^.*]+\.)?[A-Za-z][A-Za-z0-9_-]{2,}(?=\*$)/u.exec(selection)?.[0];
  return prefix === undefined ? undefined : ownFirst(catalog.filter((entry) =>
    !entry.metadata.hiddenByDefault &&
    (prefix.startsWith("mcp.") ? entry.name : mcpShortName(entry.name))?.startsWith(prefix) === true));
}

/**
 * What one selection loads: the tool with that exact name (as listed, or as its function name), the only MCP tool
 * with that name behind its server's, every tool of a group, or a server's single tool. Empty when it names none,
 * or more than one that it does not name as a group.
 */
function resolveSelection(
  selection: string,
  catalog: readonly ToolCatalogEntry[],
): readonly ToolCatalogEntry[] {
  const decoded = decodeMcpToolNameFromWire(
    selection,
    catalog.map((entry) => entry.name),
  );
  const exact = catalog.find((entry) => entry.name === decoded);
  if (exact) return [exact];

  const group = groupMembers(decoded, catalog);
  if (group !== undefined) return group.length <= MAX_GROUP_TOOLS ? group : [];
  const sameName = ownFirst(catalog.filter((entry) => mcpShortName(entry.name) === decoded));
  if (sameName.length === 1) return sameName;

  const mcpServerPrefix = mcpServerPrefixForSelection(decoded);
  if (!mcpServerPrefix) return [];
  const mcpServerMatches = catalog.filter((entry) =>
    entry.name.startsWith(mcpServerPrefix),
  );
  return mcpServerMatches.length === 1 ? mcpServerMatches : [];
}

/** The tools an unresolved selection may have meant: a group too large to load, a shared name, or a server. */
function selectionCandidates(
  selection: string,
  catalog: readonly ToolCatalogEntry[],
): readonly ToolCatalogEntry[] {
  const group = groupMembers(selection, catalog);
  if (group !== undefined) return group;
  const prefix = mcpServerPrefixForSelection(selection);
  return catalog.filter((entry) => mcpShortName(entry.name) === selection ||
    (prefix !== undefined && entry.name.startsWith(prefix)));
}

export function createToolSearchTool(config: CodingToolConfig): Tool {
  return {
    name: SYSTEM_SEARCH_TOOLS_NAME,
    description:
      "Find and load tools that are not in your function list. select (or select:<tool_name> in query) loads a tool's schema by its exact name; query and the filters search the catalog by name, family, source, keyword or profile.",
    metadata: {
      ...codingToolMetadata(SYSTEM_SEARCH_TOOLS_NAME, false, ["coding", "general", "operator"]),
      keywords: ["tools", "catalog", "discovery", "select", "deferred"],
      virtualNoFsWrites: true,
    },
    // Replaying discovery adds the same names to a Set and expands the same
    // catalog flag. It changes session state, but repeating it is safe.
    recoveryCategory: "idempotent",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search terms; may include select:<tool_name>.",
        },
        select: {
          anyOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
          description: "Exact tool name or names to load.",
        },
        family: { type: "string" },
        source: { type: "string" },
        profile: { type: "string" },
        includeHidden: { type: "boolean" },
        advertisedOnly: { type: "boolean" },
        maxResults: { type: "integer", minimum: 1, maximum: MAX_RESULTS },
      },
      additionalProperties: false,
    },
    async execute(args) {
      await config.onBeforeSearch?.();
      // A subagent shares this tool with its parent's registry but cannot call
      // MCP, disabled or out-of-allowlist tools. Never offer or load those.
      const scope = Array.isArray(args[SESSION_TOOL_CATALOG_SCOPE_ARG])
        ? new Set(args[SESSION_TOOL_CATALOG_SCOPE_ARG] as unknown[])
        : undefined;
      const catalog = (config.getToolCatalog?.() ?? [])
        .filter((entry) => scope === undefined || scope.has(entry.name));
      const parsedQuery = parseToolSearchQuery(toOptionalString(args.query));
      const query = parsedQuery.query;
      const searchTokens = splitSearchTokens(query ?? "").filter((token) => !SEARCH_STOP_WORDS.has(token));
      const foreignTargets = query ? foreignToolNameTargets(query) : [];
      const explicitSelections = normalizeSelections(args);
      const selectedEntries = explicitSelections
        .flatMap((name) => resolveSelection(name, catalog))
        .filter((entry, index, all) => all.findIndex(candidate => candidate.name === entry.name) === index);
      const missingSelections = explicitSelections.filter(
        (name) => resolveSelection(name, catalog).length === 0,
      );
      const family = toOptionalString(args.family);
      const source = toOptionalString(args.source);
      const profile = toOptionalString(args.profile);
      const selectionOnly = explicitSelections.length > 0 && !query &&
        !family && !source && !profile && args.includeHidden !== true && args.advertisedOnly !== true;
      // Loading a schema is not an implicit request to browse the catalog.
      // Preserve scoped candidates for an ambiguous MCP selection, but
      // never append unrelated tools (or load an ambiguous candidate).
      const searchCatalog = selectionOnly
        ? [...new Set(missingSelections.flatMap(name => selectionCandidates(name, catalog)))]
        : catalog;
      const advertisedToolNames = Array.isArray(args[SESSION_ADVERTISED_TOOL_NAMES_ARG])
        ? new Set(
            (args[SESSION_ADVERTISED_TOOL_NAMES_ARG] as unknown[])
              .filter((value): value is string => typeof value === "string"),
          )
        : undefined;
      const matchedResults = searchCatalog
        .filter((entry) => {
          if (args.includeHidden !== true && entry.metadata.hiddenByDefault) return false;
          if (args.advertisedOnly === true && advertisedToolNames && !advertisedToolNames.has(entry.name)) {
            return false;
          }
          if (family && entry.metadata.family !== family) return false;
          if (source && entry.metadata.source !== source) return false;
          if (
            profile &&
            entry.metadata.preferredProfiles &&
            !entry.metadata.preferredProfiles.includes(profile)
          ) {
            return false;
          }
          return true;
        })
        .map((entry) => ({ entry, score: scoreCatalogEntry(entry, query, searchTokens, foreignTargets) }))
        .filter((match): match is { entry: ToolCatalogEntry; score: CatalogSearchScore } => match.score !== undefined)
        .sort((left, right) => {
          return left.score[0] - right.score[0] ||
            right.score[1] - left.score[1] || right.score[2] - left.score[2] ||
            right.score[3] - left.score[3] || left.entry.name.localeCompare(right.entry.name);
        })
        // Query results are a shortlist, even when a model asks for a large
        // maxResults. Filter-only and empty queries still browse the catalog.
        .slice(0, normalizePositiveInteger(args.maxResults, query ? 5 : 50, query ? 5 : MAX_RESULTS))
        .map(({ entry }) => entry);
      const results = [
        ...selectedEntries,
        ...matchedResults,
      ].filter(
        (entry, index, all) =>
          all.findIndex((candidate) => candidate.name === entry.name) === index,
      );
      const loaded = selectedEntries.map((entry) => entry.name);
      if (loaded.length > 0) {
        config.onDiscoverTools?.(loaded);
      }

      if (config.compactResults === true) {
        // Name and summary for a tool still to load; listed and just-loaded
        // tools send their own schema and description, so only the name. An MCP
        // tool's name is long: a loaded one stands in `loaded` alone, and how
        // the MCP tools are called is said once for all of them.
        let loadable = false;
        let mcpReady = false;
        const entries = results.flatMap((entry) => {
          const selected = selectedEntries.some((candidate) => candidate.name === entry.name);
          const advertised = advertisedToolNames?.has(entry.name) ?? false;
          const ready = selected || advertised;
          if (!ready && (advertisedToolNames !== undefined || entry.metadata.deferred)) loadable = true;
          const functionName = ready && entry.name.startsWith("mcp.") ? encodeMcpToolNameForWire(entry.name) : undefined;
          // A name the hint does not describe (an escaped or hashed one) is given.
          const special = functionName !== undefined &&
            functionName !== `mcp__${entry.name.slice("mcp.".length).replace(".", "__")}`;
          if (functionName !== undefined) mcpReady = true;
          if (selected && functionName !== undefined && !special) return [];
          return [{
            name: modelFacingToolSearchText(entry.name),
            ...(selected ? { loaded: true } : advertised ? { listed: true } : {
              description: modelFacingToolSearchText(catalogSummary(entry.description)),
            }),
            ...(special ? { function: functionName } : {}),
          }];
        });
        return okResult({
          ...(loaded.length > 0 ? { loaded: loaded.map(modelFacingToolSearchText) } : {}),
          ...(missingSelections.length > 0
            ? { missingSelections: missingSelections.map(modelFacingToolSearchText) }
            : {}),
          results: entries,
          ...(loadable ? { hint: COMPACT_LOAD_HINT } : {}),
          ...(mcpReady ? { useHint: COMPACT_MCP_USE_HINT } : {}),
        });
      }

      return okResult({
        totalCatalogSize: catalog.length,
        loaded: loaded.map(modelFacingToolSearchText),
        missingSelections: missingSelections.map(modelFacingToolSearchText),
        results: results.map((entry) => {
          const selected = selectedEntries.some(
            (candidate) => candidate.name === entry.name,
          );
          const advertised = advertisedToolNames?.has(entry.name) ?? false;
          const useHint = mcpUseHint(entry.name, selected || advertised);
          return {
            name: modelFacingToolSearchText(entry.name),
            description: modelFacingToolSearchText(entry.description),
            metadata: modelFacingToolSearchMetadata(entry.metadata),
            advertised,
            selected,
            loadHint:
              !selected && !advertised && (advertisedToolNames !== undefined || entry.metadata.deferred)
                ? modelFacingToolSearchText(
                    `Call system.searchTools with select:${entry.name} to load this ${entry.metadata.deferred ? "deferred tool" : "tool's argument schema"}.`,
                  )
                : undefined,
            useHint:
              useHint !== undefined
                ? modelFacingToolSearchText(useHint)
                : undefined,
          };
        }),
      });
    },
  };
}
