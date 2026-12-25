/**
 * Deferred-tools delta attachment producer.
 *
 * Fires when the set of deferred tools loaded into the visible catalog
 * via `system.searchTools` has changed since the last announcement. The
 * first turn seeds tracking state without emitting (announcing the
 * always-empty initial set would be noise).
 *
 * Additions come from the tools the request carries only because they were
 * discovered. A tool is announced as removed only when the request no longer
 * carries it at all: on native DeepSeek Light a provider or model switch,
 * plan mode or the web search picker can present a discovered tool in the
 * stable catalog, and it stays callable there.
 *
 * Instead of reconstructing the prior announced set by scanning message
 * history for prior
 * `deferred_tools_delta` attachments, AgenC stores the prior set
 * directly on `AttachmentTrackingState.lastDeferredToolsSet`. Same
 * semantics, much simpler — and the trigger condition is identical
 * because the orchestrator emits + persists in the same call.
 *
 * @module
 */

import type { LLMTool } from "../../llm/types.js";
import type { AttachmentProducer } from "./orchestrator.js";

/**
 * Compute the current deferred-tools set from the visible catalog. A tool
 * is "deferred" if it has been discovered through system.searchTools — that
 * is, it's present in `discoveredToolNames` AND in the visible catalog
 * for this turn. Tools in the static default-visible set are excluded
 * (they were always visible, never deferred).
 */
function computeDeferredToolsSet(
  loadedTools: readonly LLMTool[],
  discoveredToolNames: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  for (const tool of loadedTools) {
    const name = tool.function.name;
    if (discoveredToolNames.has(name)) result.add(name);
  }
  return result;
}

function descriptionFor(
  name: string,
  loadedTools: readonly LLMTool[],
): string {
  for (const tool of loadedTools) {
    if (tool.function.name === name) return tool.function.description ?? "";
  }
  return "";
}

export const deferredToolsDeltaProducer: AttachmentProducer = async (
  opts,
  trackingState,
) => {
  const discovered = opts.discoveredToolNames ?? new Set<string>();
  const currentSet = computeDeferredToolsSet(opts.loadedTools, discovered);
  const prior = trackingState.lastDeferredToolsSet;

  if (prior === undefined) {
    // First turn — seed without emitting. The delta only marks a real
    // change in the catalog; the initial state is communicated through
    // the system.searchTools prompt section. The first scan finds no prior
    // the first scan finds no prior `deferred_tools_delta` attachments,
    // attachment and announces only what's already deferred — for a fresh session
    // that's the empty set.
    trackingState.lastDeferredToolsSet = currentSet;
    return [];
  }

  const carried = new Set(opts.loadedTools.map((tool) => tool.function.name));
  const added = [...currentSet]
    .filter((name) => !prior.has(name))
    .sort((a, b) => a.localeCompare(b));
  const removed = [...prior]
    .filter((name) => !carried.has(name))
    .sort((a, b) => a.localeCompare(b));

  if (added.length === 0 && removed.length === 0) return [];

  // An announced tool that the request still carries stays announced, so a
  // later return to discovery-only presentation does not announce it again.
  const next = new Set(currentSet);
  for (const name of prior) if (carried.has(name)) next.add(name);
  trackingState.lastDeferredToolsSet = next;

  return [
    {
      kind: "deferred_tools_delta",
      addedNames: added,
      // An MCP tool's description can be thousands of characters and is in the
      // request's own tool list, so the notice names the tool only.
      addedLines: added.map((name) => {
        const desc = name.startsWith("mcp.") ? "" : descriptionFor(name, opts.loadedTools);
        return desc.length > 0 ? `${name}: ${desc}` : name;
      }),
      removedNames: removed,
    },
  ];
};
