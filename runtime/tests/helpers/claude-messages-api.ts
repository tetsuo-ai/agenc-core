/**
 * A stand-in for the Claude Messages API: it answers a request the way the
 * pages of platform.claude.com say the API does, and refuses with a 400 what
 * they say it refuses (read 2026-12-23: thinking configuration and thinking
 * blocks references, errors, effort, preserved thinking and its prefix
 * checks). Its `fetch` goes into `AnthropicProvider` as `fetchImpl`.
 *
 * Signatures: like the API's, a signature is opaque to the caller and records
 * what came before its block, which model wrote it and which thinking block
 * came before it. So a block that is sent back after anything in front of it
 * changed is found here the same way.
 */
import { createHash } from "node:crypto";

type Block = Record<string, unknown>;
interface WireMessage {
  readonly role: string;
  readonly content: string | readonly Block[];
}
export interface WireBody {
  readonly model: string;
  readonly max_tokens?: number;
  readonly system?: unknown;
  readonly tools?: readonly Block[];
  readonly messages: readonly WireMessage[];
  readonly thinking?: Block;
  readonly tool_choice?: Block;
  readonly output_config?: Block;
  readonly stream?: boolean;
  readonly [field: string]: unknown;
}

/** What Claude answers to one request, in the order of the blocks. */
export type Step = readonly (
  | { readonly thinking: string }
  | { readonly redacted: true }
  | { readonly text: string }
  | { readonly tool: string; readonly input?: Block }
)[];

export interface Recorded {
  readonly path: string;
  readonly betas: readonly string[];
  readonly body: WireBody;
  readonly status: number;
  readonly error?: string;
  /** Paths of thinking blocks the model could not read, or that `drop_block` left out. */
  readonly dropped: readonly string[];
  /** The blocks it was answered with. */
  readonly answer: readonly Block[];
}

interface Rules {
  readonly thinking: readonly string[];
  /** Efforts at which `disabled` and `between_tools` are taken. */
  readonly offUpToHigh?: boolean;
  readonly forcedTools?: boolean;
  /** `error` answers 400 to a changed prefix, `allow` lets the block through. */
  readonly prefix?: "error" | "allow";
  /** Takes `speed: "fast"` with its beta header. */
  readonly fast?: boolean;
  /** Whose thinking it reads besides its own. */
  readonly reads: readonly string[];
}

const FIVE = ["low", "medium", "high", "xhigh", "max"];
const RULES: Readonly<Record<string, Rules>> = {
  "claude-fable-5-2": { thinking: ["adaptive"], prefix: "error", reads: ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] },
  "claude-fable-5-1": { thinking: ["adaptive"], prefix: "allow", reads: ["claude-opus-5-5"] },
  "claude-opus-5-6": { thinking: ["adaptive"], prefix: "error", reads: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"] },
  "claude-opus-5-5": { thinking: ["adaptive"], prefix: "allow", fast: true, reads: ["claude-sonnet-5-5", "claude-haiku-5-5"] },
  "claude-sonnet-5-6": { thinking: ["adaptive"], prefix: "error", reads: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] },
  "claude-sonnet-5-5": { thinking: ["adaptive", "between_tools"], offUpToHigh: true, prefix: "allow", reads: ["claude-haiku-5-5"] },
  "claude-haiku-5-5": { thinking: ["adaptive", "disabled"], offUpToHigh: true, forcedTools: true, prefix: "allow", reads: [] },
};

const BINDING_CONTROLS = "thinking-binding-controls-2026-08-01";
const FAST_MODE = "fast-mode-2026-02-01";
const isThinking = (block: Block): boolean => block.type === "thinking" || block.type === "redacted_thinking";
const signatureOf = (block: Block): string => String((block.type === "thinking" ? block.signature : block.data) ?? "");
const blocksOf = (content: WireMessage["content"]): readonly Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : content;

/** Parsed content without what does not count: cache markers and key order. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control")
    .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, plain(item)]));
}

/** Everything in front of block `at` of message `index`; thinking is not content here. */
function prefixOf(body: WireBody, index: number, at: number): string {
  const system = typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system ?? [];
  const before = body.messages.slice(0, index + 1).map((message, i) => ({
    role: message.role,
    content: blocksOf(message.content).slice(0, i === index ? at : undefined).filter(block => !isThinking(block)),
  }));
  return createHash("sha256").update(JSON.stringify(plain([system, body.tools ?? [], before]))).digest("hex");
}

interface Origin { readonly model: string; readonly prefix: string; readonly previous: string; readonly id: number }
const digest = (signature: string): string => createHash("sha256").update(signature).digest("hex").slice(0, 16);
const write = (origin: Origin): string => Buffer.from(JSON.stringify(origin)).toString("base64");
function read(signature: string): Origin | undefined {
  try {
    const origin = JSON.parse(Buffer.from(signature, "base64").toString()) as Origin;
    return typeof origin.prefix === "string" && write(origin) === signature ? origin : undefined;
  } catch {
    return undefined;
  }
}

export class ClaudeMessagesApi {
  readonly requests: Recorded[] = [];
  /** An answer for a request that is none of the conversation's steps, such as a summary. */
  aside: ((body: WireBody) => Step | undefined) | undefined;
  /** A refusal of the test's own, by the page's words. */
  refusing: ((body: WireBody) => string | undefined) | undefined;
  #steps: Step[];
  #blocks = 0;
  #calls = 0;

  constructor(steps: readonly Step[] = []) {
    this.#steps = [...steps];
  }

  /** The requests that Claude answered, without the ones it refused. */
  get served(): readonly Recorded[] {
    return this.requests.filter(request => request.status === 200 && request.path.endsWith("/messages"));
  }

  /** Why it refused to answer. A refused count costs nothing: Core estimates instead. */
  get refused(): readonly string[] {
    return this.requests.flatMap(request => request.path.endsWith("/messages") ? request.error ?? [] : []);
  }

  then(...steps: readonly Step[]): this {
    this.#steps.push(...steps);
    return this;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const body = JSON.parse(String(init?.body)) as WireBody;
    const betas = (new Headers(init?.headers).get("anthropic-beta") ?? "").split(",").filter(Boolean);
    const { error = this.refusing?.(body), dropped, last } = this.#check(body, betas);
    const record = (answer: readonly Block[]) => this.requests.push({
      path, betas, body, status: error === undefined ? 200 : 400, dropped, answer, ...(error !== undefined && { error }),
    });
    if (error !== undefined) {
      record([]);
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: error } }, { status: 400 });
    }
    if (path.endsWith("/count_tokens")) {
      record([]);
      return Response.json({ input_tokens: JSON.stringify(body).length >> 2 });
    }
    const step = this.aside?.(body) ?? this.#steps.shift() ?? [{ text: "Done." }];
    const message = this.#message(body, step, last);
    record(message.content as Block[]);
    return body.stream === true ? this.#stream(message) : Response.json(message);
  };

  /** `last`: the thinking block that the next one follows, for its signature. */
  #check(body: WireBody, betas: readonly string[]): { readonly error?: string; readonly dropped: readonly string[]; readonly last: string } {
    const rules = RULES[body.model];
    const refuse = (error: string) => ({ error, dropped: [], last: "" });
    if (rules === undefined) return refuse(`model: ${body.model}`);
    const type = body.thinking?.type;
    if (type !== undefined && !rules.thinking.includes(String(type))) {
      return refuse(`"thinking.type.${String(type)}" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.`);
    }
    const effort = body.output_config?.effort;
    if (effort !== undefined && !FIVE.includes(String(effort))) return refuse(`output_config.effort: ${String(effort)}`);
    if (type !== undefined && type !== "adaptive") {
      if (rules.offUpToHigh && (effort === "xhigh" || effort === "max")) return refuse(`output_config.effort '${effort}' is not supported when thinking is disabled on this model.`);
      if (Object.keys(body.thinking!).length > 1) return refuse("thinking: Extra inputs are not permitted");
    }
    const binding = (body.thinking?.block_binding as Block | undefined)?.prefix_mismatch_behavior;
    if (body.thinking !== undefined && "block_binding" in body.thinking && !betas.includes(BINDING_CONTROLS)) {
      return refuse("thinking.adaptive.block_binding: Extra inputs are not permitted");
    }
    if ((body.tool_choice?.type === "any" || body.tool_choice?.type === "tool") && !rules.forcedTools) {
      return refuse('tool_choice: type "tool" and "any" are not supported for this model.');
    }
    for (const field of ["temperature", "top_p", "top_k"]) {
      if (field in body) return refuse(`\`${field}\` is deprecated for this model.`);
    }
    if (body.max_tokens !== undefined && body.max_tokens > 128_000) return refuse(`max_tokens: ${body.max_tokens} > 128000`);
    if (body.speed !== undefined && !(rules.fast && betas.includes(FAST_MODE))) return refuse(`'${body.model}' does not support the \`speed\` parameter.`);
    if (body.messages.length === 0) return refuse("messages: at least one message is required");
    if (body.messages.at(-1)!.role === "assistant") {
      return refuse("This model does not support assistant message prefill. The conversation must end with a user message.");
    }

    const dropped: string[] = [];
    let previous = "";
    let open: string[] = [];
    for (const [i, message] of body.messages.entries()) {
      const blocks = blocksOf(message.content);
      if (message.role === "user") {
        const results = blocks.filter(block => block.type === "tool_result").map(block => String(block.tool_use_id));
        if (open.some(id => !results.includes(id)) || results.some(id => !open.includes(id))) {
          return refuse(`messages.${i}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after`);
        }
      }
      if (message.role === "assistant" && open.length > 0) return refuse(`messages.${i}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after`);
      open = blocks.filter(block => block.type === "tool_use").map(block => String(block.id));
      for (const [j, block] of blocks.entries()) {
        const path = `messages.${i}.content.${j}`;
        if (block.type === "text" && block.text === "") return refuse(`${path}: text content blocks must be non-empty`);
        if (!isThinking(block)) continue;
        if (message.role !== "assistant") return refuse(`${path}: \`thinking\` blocks are only allowed in \`assistant\` messages`);
        if ("cache_control" in block) return refuse(`${path}.cache_control: Extra inputs are not permitted`);
        if (blocks.slice(j).every(isThinking)) return refuse(`${path}: The final block in an assistant message cannot be \`thinking\`.`);
        const signature = signatureOf(block), origin = read(signature);
        if (origin === undefined) return refuse(`${path}: Invalid \`signature\` in \`thinking\` block`);
        const readable = origin.model === body.model || rules.reads.includes(origin.model);
        // The first block that is sent may have lost the ones before it, any other one may not.
        const valid = (origin.previous === previous || previous === "") && origin.prefix === prefixOf(body, i, j);
        if (readable && !valid && binding !== "drop_block" && (binding === "error" || rules.prefix === "error")) {
          return refuse(`${path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. ` +
            'Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".');
        }
        const leftOut = readable && !valid && binding === "drop_block";
        if (!readable || leftOut) dropped.push(path);
        if (!leftOut) previous = digest(signature);
      }
    }
    return open.length > 0
      ? refuse("messages: `tool_use` ids were found without `tool_result` blocks immediately after")
      : { dropped, last: previous };
  }

  /** The answer's blocks. Its thinking is signed over the request and over what it wrote before. */
  #content(body: WireBody, step: Step, last: string): Block[] {
    const summarized = body.thinking?.display === "summarized";
    const content: Block[] = [];
    let previous = last;
    for (const part of step) {
      if ("text" in part) { content.push({ type: "text", text: part.text }); continue; }
      this.#blocks += 1;
      if ("tool" in part) {
        content.push({ type: "tool_use", id: `toolu_${this.#blocks}`, name: part.tool, input: part.input ?? {} });
        continue;
      }
      const answered = { ...body, messages: [...body.messages, { role: "assistant", content }] };
      const signature = write({
        model: body.model, prefix: prefixOf(answered, body.messages.length, content.length), previous, id: this.#blocks,
      });
      previous = digest(signature);
      content.push("redacted" in part ? { type: "redacted_thinking", data: signature }
        : { type: "thinking", thinking: summarized ? part.thinking : "", signature });
    }
    return content;
  }

  #message(body: WireBody, step: Step, last: string): Block {
    const content = this.#content(body, step, last);
    this.#calls += 1;
    return {
      id: `msg_${this.#calls}`, type: "message", role: "assistant", model: body.model, content,
      stop_reason: content.some(block => block.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: JSON.stringify(body).length >> 2, output_tokens: 20 },
    };
  }

  #stream(answer: Block): Response {
    const { content, stop_reason, usage, ...message } = answer as Block & { content: Block[]; usage: Block };
    const events: Block[] = [{ type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } }];
    for (const [index, block] of content.entries()) {
      const start = (content_block: Block) => events.push({ type: "content_block_start", index, content_block });
      const delta = (value: Block) => events.push({ type: "content_block_delta", index, delta: value });
      if (block.type === "thinking") {
        start({ type: "thinking", thinking: "", signature: "" });
        // While it thinks the API sends an empty delta about once a second.
        delta({ type: "thinking_delta", thinking: "" });
        if (block.thinking !== "") delta({ type: "thinking_delta", thinking: block.thinking });
        delta({ type: "signature_delta", signature: block.signature });
      } else if (block.type === "text") {
        start({ type: "text", text: "" });
        delta({ type: "text_delta", text: block.text });
      } else if (block.type === "tool_use") {
        start({ ...block, input: {} });
        delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) });
      } else start(block);
      events.push({ type: "content_block_stop", index });
    }
    events.push({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: usage.output_tokens } }, { type: "message_stop" });
    return new Response(events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
}
