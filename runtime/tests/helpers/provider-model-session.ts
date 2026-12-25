/**
 * One whole session turn on a catalog model against a local HTTP server that
 * answers like its provider: two tool calls in one reply with their arguments
 * in pieces, then one call alone, then the answer. The server refuses what
 * the provider documents as refused, so a request the provider would answer
 * with 400 fails the turn here too.
 */
import { createServer, type Server } from "node:http";

import type { AgenCConfig } from "../../src/config/schema.js";
import { buildCostReport, formatCostReport, type CostReport } from "../../src/commands/cost.js";
import type { SlashCommandContext } from "../../src/commands/types.js";
import { modelRegistryEntryToModelInfo, ModelRegistry } from "../../src/llm/model-registry.js";
import { createProvider, type ProviderFactoryOptions, type ProviderName } from "../../src/llm/provider.js";
import type { LLMContentPart } from "../../src/llm/types.js";
import { assembleBaseInstructionsForModel } from "../../src/prompts/system-prompt.js";
import { CostSidecar } from "../../src/session/cost.js";
import { SessionProviderService } from "../../src/session/provider-service.js";
import { runTurn } from "../../src/session/run-turn.js";
import { resolveAgentRuntimeOptions } from "../../src/session/runtime-options.js";
import type { Event } from "../../src/session/session.js";
import { buildToolRegistry } from "../../src/tool-registry.js";
import type { Tool } from "../../src/tools/types.js";
import { defaultConfig } from "../../src/config/schema.js";
import { drain, mkCtx, mkSession } from "../fixtures.js";

export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const PICTURE: LLMContentPart = { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } };

export type Json = Record<string, any>;

/** One request the server got: its URL as Core called it, its headers and its body. */
export interface ServedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Json;
}

export interface ServedReply {
  readonly status?: number;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * A local server for `answer`. `fetchImpl` keeps the provider's own URL in the
 * record and sends the call to the server, so a pinned endpoint works too.
 */
export async function serveProvider(answer: (request: ServedRequest, round: number) => ServedReply): Promise<{
  readonly fetchImpl: typeof fetch;
  readonly requests: readonly ServedRequest[];
  close(): Promise<void>;
}> {
  const requests: ServedRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    const url = String(req.headers["x-test-url"]);
    // Model lists and details are read over the same transport: not here.
    if (req.method === "GET" || !/\/(?:chat\/completions|responses|messages|converse(?:-stream)?)$/u.test(new URL(url).pathname)) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":{"message":"no list here"}}');
      return;
    }
    const request = { url, headers: req.headers, body: JSON.parse(raw) as Json };
    requests.push(request);
    const reply = answer(request, requests.length);
    res.writeHead(reply.status ?? 200, { "content-type": reply.contentType ?? "text/event-stream", ...reply.headers });
    // In two parts, so no frame boundary is a network boundary.
    const half = Math.floor(reply.body.length / 2);
    res.write(reply.body.slice(0, half));
    setImmediate(() => res.end(reply.body.slice(half)));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const local = globalThis.fetch;
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-test-url", input instanceof Request ? input.url : String(input));
    return local(`http://127.0.0.1:${address.port}/`, { method: init?.method ?? "GET", headers, body: init?.body, signal: init?.signal });
  };
  return {
    fetchImpl,
    requests,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

export const refuse = (message: string): ServedReply => ({
  status: 400, contentType: "application/json", body: JSON.stringify({ error: { message, type: "invalid_request_error" } }),
});

export interface ChatUsage {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
}

const USAGE: ChatUsage = { input: 1_000, cached: 400, output: 100 };

/** How the provider's Chat Completions stream looks for this model. */
export interface ChatWire {
  /**
   * The delta field that carries the reasoning; absent when the model shows
   * none. `content_blocks` is Mistral's: thinking blocks inside the content.
   */
  readonly reasoningField?: "reasoning" | "reasoning_content" | "content_blocks";
  /** Two calls in one reply (default), or one reply per call. */
  readonly parallel?: boolean;
  /** A reason the provider refuses this request, or undefined. */
  readonly refuses?: (body: Json, round: number) => string | undefined;
}

const TOOL_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  city_time: ['{"ci', 'ty":"Os', 'lo"}'],
  city_weather: ['{"city":', '"Bergen"}'],
};

function chatFrames(model: string, deltas: readonly Json[], finish: string, usage: ChatUsage): string {
  const frame = (choices: readonly unknown[], extra: Json = {}) =>
    `data: ${JSON.stringify({ id: "chatcmpl_test", object: "chat.completion.chunk", created: 1, model, choices, ...extra })}\n\n`;
  return [
    ...deltas.map(delta => frame([{ index: 0, delta, finish_reason: null }])),
    frame([{ index: 0, delta: {}, finish_reason: finish }]),
    frame([], { usage: {
      prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output,
      prompt_tokens_details: { cached_tokens: usage.cached },
      completion_tokens_details: { reasoning_tokens: 40 },
    } }),
    "data: [DONE]\n\n",
  ].join("");
}

/** The three replies of the scripted turn as Chat Completions streams. */
export function chatTurn(model: string, wire: ChatWire): (request: ServedRequest, round: number) => ServedReply {
  const reasoning = (text: string): Json[] => wire.reasoningField === undefined ? []
    : [text.slice(0, 5), text.slice(5)].map(part => wire.reasoningField === "content_blocks"
      ? { content: [{ type: "thinking", thinking: [{ type: "text", text: part }] }] }
      : { [wire.reasoningField!]: part });
  return ({ body }, round) => {
    const refusal = wire.refuses?.(body, round);
    if (refusal !== undefined) return refuse(refusal);
    if (body.model !== model) return refuse(`unknown model ${body.model}`);
    const names = ((body.tools ?? []) as Json[]).map(tool => String(tool.function?.name));
    const wireName = (name: string) => names.find(entry => entry.endsWith(name)) ?? name;
    const calls = (list: readonly string[]): Json[] => [
      ...list.map((name, index) => ({ tool_calls: [{ index, id: `call_${round}_${name}`, type: "function",
        function: { name: wireName(name), arguments: "" } }] })),
      // The pieces of the calls arrive mixed.
      ...[0, 1, 2].flatMap(piece => list.flatMap((name, index) => TOOL_ARGUMENTS[name]![piece] === undefined ? []
        : [{ tool_calls: [{ index, function: { arguments: TOOL_ARGUMENTS[name]![piece] } }] }])),
    ];
    const rounds: readonly (readonly string[])[] = wire.parallel === false
      ? [["city_time"], ["city_weather"]] : [["city_time", "city_weather"], ["city_weather"]];
    const list = rounds[round - 1];
    if (list === undefined) {
      return { body: chatFrames(model, [...reasoning("Both are known now."), { content: "Oslo 12:00, " }, { content: "Bergen rain." }], "stop", USAGE) };
    }
    return { body: chatFrames(model, [
      { role: "assistant", content: "" }, ...reasoning(`Round ${round}: look it up.`), { content: "Looking." }, ...calls(list),
    ], "tool_calls", USAGE) };
  };
}

/** The same three replies as Responses API streams, reasoning as summary text. */
export function responsesTurn(model: string, options: {
  readonly encryptedReasoning?: boolean;
  readonly refuses?: (body: Json, round: number) => string | undefined;
} = {}): (request: ServedRequest, round: number) => ServedReply {
  return ({ body }, round) => {
    const refusal = options.refuses?.(body, round);
    if (refusal !== undefined) return refuse(refusal);
    if (body.model !== model) return refuse(`unknown model ${body.model}`);
    const names = ((body.tools ?? []) as Json[]).map(tool => String(tool.name));
    const wireName = (name: string) => names.find(entry => entry.endsWith(name)) ?? name;
    const list = ([["city_time", "city_weather"], ["city_weather"]] as const)[round - 1] ?? [];
    const thought = list.length === 0 ? "Both are known now." : `Round ${round}: look it up.`;
    const text = list.length === 0 ? "Oslo 12:00, Bergen rain." : "Looking.";
    const output: Json[] = [
      { type: "reasoning", id: `rs_${round}`, summary: [{ type: "summary_text", text: thought }],
        ...(options.encryptedReasoning === true ? { encrypted_content: `sealed-${round}` } : {}) },
      { type: "message", id: `msg_${round}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] },
      ...list.map(name => ({ type: "function_call", id: `fc_${round}_${name}`, call_id: `call_${round}_${name}`, status: "completed",
        name: wireName(name), arguments: TOOL_ARGUMENTS[name]!.join("") })),
    ];
    const events: Json[] = [
      { type: "response.created", response: { id: `resp_${round}`, status: "in_progress", model, output: [] } },
      ...output.flatMap((item, output_index): Json[] => {
        const added = { type: "response.output_item.added", output_index,
          item: item.type === "function_call" ? { ...item, arguments: "", status: "in_progress" }
            : item.type === "message" ? { ...item, content: [] } : { ...item, summary: [] } };
        const done = { type: "response.output_item.done", output_index, item };
        if (item.type === "reasoning") {
          return [added, { type: "response.reasoning_summary_text.delta", item_id: item.id, output_index, summary_index: 0, delta: thought }, done];
        }
        if (item.type === "message") return [added, { type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: text }, done];
        const pieces = TOOL_ARGUMENTS[list[output_index - 2]!]!;
        return [added, ...pieces.map(delta => ({ type: "response.function_call_arguments.delta", item_id: item.id, output_index, delta })),
          { type: "response.function_call_arguments.done", item_id: item.id, output_index, arguments: item.arguments }, done];
      }),
      { type: "response.completed", response: { id: `resp_${round}`, status: "completed", model, output, usage: {
        input_tokens: USAGE.input, output_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output,
        input_tokens_details: { cached_tokens: USAGE.cached }, output_tokens_details: { reasoning_tokens: 40 },
      } } },
    ];
    return { body: events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") };
  };
}

/** What the scripted turn thought before each reply. */
export const THOUGHTS = ["Round 1: look it up.", "Round 2: look it up.", "Both are known now."] as const;

/**
 * Why a provider that wants its reasoning back would refuse this request:
 * undefined when every earlier assistant message carries it unchanged.
 */
export function missingReasoning(body: Json, field: "reasoning" | "reasoning_content" | "content_blocks"): string | undefined {
  const assistants = (body.messages as Json[]).filter(message => message.role === "assistant");
  const lost = assistants.findIndex((message, index) => {
    const sent = field === "content_blocks"
      ? (Array.isArray(message.content) ? message.content : []).flatMap((block: Json) => block.type === "thinking"
        ? block.thinking.map((part: Json) => part.text) : []).join("")
      : message[field];
    return sent !== THOUGHTS[index];
  });
  return lost < 0 ? undefined : `the reasoning of assistant message ${lost + 1} did not come back`;
}

function cityTool(name: string, answer: string, calls: Json[]): Tool {
  return {
    name,
    description: `Get the ${name} of a city.`,
    inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
    isReadOnly: true,
    concurrencyClass: { kind: "shared_read" },
    recoveryCategory: "idempotent",
    execute: async (args: Record<string, unknown>) => {
      calls.push({ name, city: args.city });
      return { content: answer };
    },
  } as unknown as Tool;
}

export interface ModelTurn {
  readonly requests: readonly ServedRequest[];
  readonly events: readonly Event[];
  /** What the tools were called with, in order. */
  readonly calls: readonly Json[];
  readonly thinking: string;
  readonly answer: string;
  readonly cost: CostReport;
  readonly costText: string;
  readonly errors: readonly string[];
}

/** Run the scripted turn through a session with Core's own prompt, tools and cost ledger. */
export async function runModelTurn(options: {
  readonly provider: ProviderName;
  readonly model: string;
  readonly answer: (request: ServedRequest, round: number) => ServedReply;
  readonly factory?: Partial<ProviderFactoryOptions>;
  readonly picture?: boolean;
  readonly config?: AgenCConfig;
}): Promise<ModelTurn> {
  const server = await serveProvider(options.answer);
  try {
    const { provider: providerName, model } = options;
    const provider = createProvider(providerName, {
      apiKey: "test-key", model, ...options.factory,
      extra: { maxRetries: 0, ...options.factory?.extra, fetchImpl: server.fetchImpl },
    });
    const modelInfo = modelRegistryEntryToModelInfo(
      new ModelRegistry({ config: options.config ?? defaultConfig() }).resolveSync({ provider: providerName, model }),
    );
    const calls: Json[] = [];
    const { session, events } = mkSession({ provider, model, modelInfo, services: {
      runtimeOptions: resolveAgentRuntimeOptions({}, { lightMode: true, nonInteractive: true }),
      providerService: new SessionProviderService({
        initialProvider: provider, initialProviderName: providerName, initialModel: model,
        environment: {}, sessionId: `model-turn-${providerName}-${model}`,
      }),
    } });
    const costs = new CostSidecar({ defaultModel: model, defaultProvider: providerName });
    session.eventLog.subscribe(event => costs.onEvent(event));
    const registry = buildToolRegistry({
      workspaceRoot: "/tmp", lightMode: true, getSession: () => session,
      extraTools: [cityTool("city_time", "12:00", calls), cityTool("city_weather", "rain", calls)],
    });
    registry.discoverToolNames?.(["city_time", "city_weather"]);
    Object.assign(session.services, { registry, costSidecar: costs });
    const ctx = mkCtx({ modelInfo: session.modelInfo, collaborationMode: { model },
      config: { maxTurns: 100, completionGate: { mode: "never" } } } as never);
    const baseInstructions = await assembleBaseInstructionsForModel({
      session, ctx, registry, provider: providerName, promptIdentity: { provider: providerName, model },
      permissionContext: session.permissionModeRegistry.current(), profile: "light",
    });
    const question = "What time is it in Oslo, and the weather in Bergen?";
    await drain(runTurn(session, { ...ctx, baseInstructions },
      options.picture === true ? [{ type: "text", text: question }, PICTURE] : question));
    const text = (type: string, field: string) => events.flatMap(({ msg }) => msg.type === type
      ? [String((msg.payload as unknown as Json)[field] ?? "")] : []);
    const cost = buildCostReport({ session } as unknown as SlashCommandContext);
    return {
      requests: server.requests, events, calls,
      thinking: text("assistant_thinking_delta", "delta").join(""),
      answer: text("agent_message", "message").at(-1) ?? "",
      cost, costText: formatCostReport(cost),
      errors: [...text("error", "message"), ...text("stream_error", "message")],
    };
  } finally {
    await server.close();
  }
}
