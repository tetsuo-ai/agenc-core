import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, expect, test } from "vitest";

import { createProvider } from "../../../../src/llm/provider.js";
import { preconnectProviderWhileSessionWaits } from "../../../../src/session/startup-prewarm.js";

/** One request the server got, with the number of the connection it came on. */
interface Served { readonly path: string; readonly connection: number }

let served: Served[];
let url: string;
let close: () => Promise<void>;
let global: Agent;
const previous = getGlobalDispatcher();

beforeEach(async () => {
  served = [];
  const connections = new Map<IncomingMessage["socket"], number>();
  // Node would close an idle connection after 5 s and say so; the providers' servers wait minutes and name no time.
  const server = createServer({ keepAliveTimeout: 0 }, (req, res) => {
    if (!connections.has(req.socket)) connections.set(req.socket, connections.size + 1);
    served.push({ path: `${req.method} ${req.url}`, connection: connections.get(req.socket)! });
    req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? { data: [] } : {
        id: "chatcmpl_1", object: "chat.completion", created: 1, model: "m",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  close = () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  global = new Agent();
  setGlobalDispatcher(global);
});
afterEach(async () => {
  setGlobalDispatcher(previous);
  await global.destroy();
  await close();
});

test.each([
  ["abliteration", "abliterated-model-large-flash-v2", 2],
  // Between turns: deepseek/idle-connection.test.ts.
  ["deepseek", "deepseek-flash", 1],
] as const)("a chat on %s opens its connection while it waits and keeps it between turns", async (name, model, turns) => {
  const provider = createProvider(name, { apiKey: "test-key", model, baseURL: url, extra: { maxRetries: 0 } });
  preconnectProviderWhileSessionWaits({ conversationId: "chat", services: { provider, runtimeOptions: { lightMode: true } as never } });
  await expect.poll(() => served.length).toBe(1);
  expect(served[0]!.path).toBe("GET /v1/models");
  // The person types the first message, reads the answer and types the next. Undici's default closes after 4 s.
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect((await provider.chat([{ role: "user", content: "hi" }])).content).toBe("done");
  }
  const chats = served.filter((request) => request.path === "POST /v1/chat/completions");
  expect(chats).toHaveLength(turns);
  expect(new Set(chats.map((request) => request.connection))).toEqual(new Set([served[0]!.connection]));
}, 20_000);
