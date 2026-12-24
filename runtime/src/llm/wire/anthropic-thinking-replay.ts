/**
 * Claude's own thinking goes back to it with the next request.
 *
 * Claude thinks once and then works through a tool loop. Its API returns that
 * thinking as signed blocks, and wants them back unchanged with the tool
 * results; without them each step starts from the visible text alone. Models
 * with preserved thinking also tie a block to everything that was sent before
 * it: `system`, `tools` and every earlier message, byte for byte as parsed
 * JSON. If any of it changed, the request is refused with a 400 ("bound to a
 * different conversation") on Claude 5.6 and Fable 5.2, and may be on the
 * others. (platform.claude.com, "Preserved thinking" and its "Prefix checks",
 * read 2026-12-23.)
 *
 * So two things happen here:
 *
 * - What a request adds at its end stays where it was. The changing tail of
 *   the system prompt goes to the newest user message once, and again only
 *   when it has changed; later requests repeat it in its old place.
 * - Each answer keeps, next to its thinking, a digest of what was sent before
 *   it. A block goes back only when the request now has the same in front of
 *   it. After a compaction, a cleared tool result, a rewound history, another
 *   system prompt or another tool list the digests differ, and the blocks
 *   behind the change stay out, which the API allows. No request has to fail
 *   to find that out.
 *
 * The state travels as the message's opaque `providerReasoningContent`, as
 * the other providers' reasoning does, so it is stored, resumed and compacted
 * with the message and never shown.
 *
 * @module
 */

import { createHash, type Hash } from "node:crypto";

import {
  CLAUDE_FABLE_5_2,
  CLAUDE_OPUS_5_5,
  CLAUDE_OPUS_5_6,
  CLAUDE_SONNET_5_5,
  CLAUDE_SONNET_5_6,
  parseClaudeModelId,
} from "../../utils/model/claudeModelId.js";
import { isRecord } from "../../utils/record.js";
import { LLMProviderError, markLLMPreGenerationRejection } from "../errors.js";
import type { LLMMessage, LLMResponse } from "../types.js";

type Block = Record<string, unknown>;

interface StoredReplay {
  readonly v: 1;
  /** Digest of all that was sent before this answer. */
  readonly before: string;
  /** The tail of the system prompt, when this answer's request brought a new one. */
  readonly tail?: string;
  /**
   * The answer's thinking blocks as they came. Between them the places of the
   * rest: `{text: n}` for n characters of its text, `{tool: id}` for a call.
   */
  readonly blocks?: readonly Block[];
  /** Digest of the answer's text, for thinking that does not stand in front of all of it. */
  readonly text?: string;
}

// The models whose thinking the page "Prefix checks on thinking blocks" ties
// to the conversation, but for Haiku 5.5: it is used where a call has to be
// cheap, and kept thinking would sooner take its prompts over the 100,000
// tokens where every token costs five times as much. The older models keep
// their request surface.
const PRESERVED_THINKING_MODELS: ReadonlySet<string> = new Set([
  CLAUDE_FABLE_5_2,
  "claude-mythos-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-1",
  CLAUDE_OPUS_5_6,
  CLAUDE_OPUS_5_5,
  CLAUDE_SONNET_5_6,
  CLAUDE_SONNET_5_5,
]);

export function anthropicPreservesThinking(model: string): boolean {
  return PRESERVED_THINKING_MODELS.has(parseClaudeModelId(model)?.canonical ?? "");
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);
/**
 * What counts for the API: the parsed content. Neither the order of the keys
 * does, which differs in the request that counts tokens, nor a cache marker.
 */
const asContent = (_key: string, value: unknown): unknown => isRecord(value)
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").sort(([a], [b]) => a < b ? -1 : 1))
  : value;
const isThinking = (block: Block | undefined): boolean =>
  block?.type === "thinking" || block?.type === "redacted_thinking";
const signatureOf = (block: Block): unknown => block.type === "thinking" ? block.signature : block.data;
const textOf = (blocks: readonly Block[]): string =>
  blocks.filter(block => block.type === "text").map(block => String(block.text ?? "")).join("");
const blocksOf = (content: unknown): Block[] => Array.isArray(content)
  ? content as Block[]
  : typeof content === "string" && content.length > 0 ? [{ type: "text", text: content }] : [];

function readReplay(message: LLMMessage | undefined): StoredReplay | undefined {
  if (message?.providerReasoningProvenance?.provider !== "anthropic" || !message.providerReasoningContent) return undefined;
  try {
    const stored: unknown = JSON.parse(message.providerReasoningContent);
    return isRecord(stored) && stored.v === 1 && typeof stored.before === "string" &&
        (stored.tail === undefined || typeof stored.tail === "string") &&
        (stored.blocks === undefined || (Array.isArray(stored.blocks) && stored.blocks.every(isRecord)))
      ? stored as unknown as StoredReplay
      : undefined;
  } catch {
    return undefined;
  }
}

/** The assistant turn with its thinking back in place, or undefined when the turn is no longer the one that came. */
function withThinking(content: readonly Block[], replay: StoredReplay): Block[] | undefined {
  const pieces = replay.blocks ?? [];
  const thinking = pieces.filter(isThinking);
  // An assistant turn of nothing but thinking is not sent.
  if (thinking.length === 0 || content.length === 0) return undefined;
  if (pieces.slice(0, thinking.length).every(isThinking)) return [...thinking, ...content];
  // Thinking between text and calls: what stood in front of it has to be the same.
  const text = textOf(content);
  const calls = new Map(content.filter(block => block.type === "tool_use").map(block => [block.id, block]));
  if (replay.text !== digest(text)) return undefined;
  let at = 0;
  const turn: Block[] = [];
  for (const piece of pieces) {
    if (isThinking(piece)) {
      turn.push(piece);
    } else if (typeof piece.text === "number") {
      turn.push({ type: "text", text: text.slice(at, at += piece.text) });
    } else {
      const call = calls.get(piece.tool);
      if (call === undefined) return undefined;
      calls.delete(piece.tool);
      turn.push(call);
    }
  }
  return calls.size === 0 && at === text.length && !isThinking(turn.at(-1)) ? turn : undefined;
}

function appendTail(turn: Block, tail: string, again: boolean): void {
  turn.content = [...blocksOf(turn.content), {
    type: "text",
    text: `<system-reminder>\n${again ? "This replaces the earlier version of these instructions and facts.\n\n" : ""}${tail}\n</system-reminder>`,
  }];
}

/** What the next answer has to keep: see {@link StoredReplay}. */
export interface AnthropicSentRequest {
  readonly before: string;
  readonly tail?: string;
}

/**
 * Put into the turns of one request, in place, what earlier requests of the
 * conversation added, the thinking that is still valid, and the tail when it
 * is new. `assistants` are the messages of the assistant turns, in order.
 */
export function replayAnthropicTurns(input: {
  readonly system: unknown;
  readonly tools: unknown;
  readonly turns: Block[];
  readonly assistants: readonly LLMMessage[];
  readonly tail: string | undefined;
  /** False once the API has refused a thinking block: the rest stays as it was sent. */
  readonly thinking: boolean;
}): AnthropicSentRequest {
  const hash: Hash = createHash("sha256");
  const add = (value: unknown): void => { hash.update(JSON.stringify(value, asContent) ?? "null").update("\n"); };
  add(input.system);
  add(input.tools);
  let assistant = 0;
  let pending: Block[] = [];
  let tail: string | undefined;
  for (const turn of input.turns) {
    // A marker turns a plain string into a block, so every turn is blocks.
    if (typeof turn.content === "string" && turn.content.length > 0) turn.content = blocksOf(turn.content);
    if (turn.role === "assistant") {
      const replay = readReplay(input.assistants[assistant++]);
      const before = pending.at(-1);
      if (replay?.tail !== undefined && before?.role === "user") {
        appendTail(before, replay.tail, tail !== undefined);
        tail = replay.tail;
      }
      pending.forEach(add);
      pending = [];
      if (input.thinking && replay?.blocks !== undefined && replay.before === hash.copy().digest("hex").slice(0, 32)) {
        turn.content = withThinking(blocksOf(turn.content), replay) ?? turn.content;
      }
    }
    pending.push(turn);
  }
  const last = pending.at(-1);
  const fresh = input.tail !== undefined && input.tail !== tail && last?.role === "user" ? input.tail : undefined;
  if (fresh !== undefined) appendTail(last!, fresh, tail !== undefined);
  pending.forEach(add);
  return { before: hash.digest("hex").slice(0, 32), ...(fresh !== undefined && { tail: fresh }) };
}

/** What to keep with an answer. Nothing, when it brought no signed thinking and its request no new tail. */
export function anthropicReplayOf(
  model: string,
  content: readonly Block[],
  sent: AnthropicSentRequest,
): Pick<LLMResponse, "providerReasoningContent" | "providerReasoningProvenance"> {
  const signed = content.some(isThinking) &&
    content.every(block => !isThinking(block) || (typeof signatureOf(block) === "string" && signatureOf(block) !== ""));
  if (!signed && sent.tail === undefined) return {};
  const stored: StoredReplay = {
    v: 1,
    ...sent,
    ...(signed && {
      blocks: content.flatMap((block): Block[] =>
        isThinking(block) ? [block]
        : block.type === "text" ? [{ text: textOf([block]).length }]
        : block.type === "tool_use" ? [{ tool: String(block.id ?? "") }]
        : []),
      text: digest(textOf(content)),
    }),
  };
  return {
    providerReasoningContent: JSON.stringify(stored),
    providerReasoningProvenance: { provider: "anthropic", model },
  };
}

/** Whether this request carries thinking of earlier answers. */
export function sendsAnthropicThinking(body: Readonly<Record<string, unknown>>): boolean {
  return Array.isArray(body.messages) && body.messages.some(turn =>
    isRecord(turn) && turn.role === "assistant" && blocksOf(turn.content).some(isThinking));
}

/**
 * The API refused a request for a thinking block in it, before it answered.
 * The adapter leaves the thinking of earlier answers out from here on, so the
 * same call can be made again: by the adapter itself, or as a new admitted
 * attempt where a caller allows one call only.
 */
export class AnthropicThinkingRefusedError extends LLMProviderError {
  constructor(provider: string) {
    super(provider, "Claude refused the thinking of an earlier answer; the request goes again without it.", 400);
    markLLMPreGenerationRejection(this, provider);
  }
}

/** A 400 about a thinking block in the messages: changed, not signed by Claude, or tied to something else. */
export function isAnthropicThinkingRefusal(status: number, message: string): boolean {
  return status === 400 && /thinking/iu.test(message) && /signature|cannot be modified|messages\.\d+/iu.test(message);
}
