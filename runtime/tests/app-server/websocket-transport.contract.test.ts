import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  AgenCWebSocketServer as PublicAgenCWebSocketServer,
  encodeJsonPayload as publicEncodeJsonPayload,
  parseJsonObjectPayload as publicParseJsonObjectPayload,
} from "../index.js";
import { JSON_RPC_VERSION } from "./protocol/index.js";
import { holdAgentLifecycleLock } from "./held-agent-lifecycle-lock.js";
import { assertAliasControlDispatch, blockedControlHandler } from "./transport-contract-helpers.js";
import {
  AgenCWebSocketServer,
  type AgenCWebSocketMessageContext,
  encodeJsonPayload,
  parseJsonObjectPayload,
} from "./transport/websocket.js";

function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    socket.once("message", (data) => {
      resolve(data.toString());
    });
  });
}

function nextClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
  });
}

const RESPONSIVE_CONTROL_METHODS = [
  "agent.create",
  "run.cancel",
  "session.cancelTurn",
  "agent.list",
  "session.list",
  "session.snapshot",
  "session.hooks.status",
  "health.ping",
  "health.ready",
  "health.stats",
] as const;

function waitForErrorCount(
  errors: readonly Error[],
  count: number,
): Promise<readonly Error[]> {
  if (errors.length >= count) return Promise.resolve(errors);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (errors.length >= count) {
        clearInterval(timer);
        resolve(errors);
        return;
      }
      if (Date.now() - startedAt > 1000) {
        clearInterval(timer);
        resolve([
          ...errors,
          new Error("timed out waiting for websocket transport error"),
        ]);
      }
    }, 10);
  });
}

async function rejectedUpgradeStatus(
  url: string,
  options: WebSocket.ClientOptions = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.once("unexpected-response", (_request, response) => {
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.once("open", () => {
      socket.close();
      reject(new Error("websocket upgrade unexpectedly succeeded"));
    });
    socket.once("error", reject);
  });
}

describe("AgenC websocket app-server transport", () => {
  it("keeps a causal routine write on another connection in that connection's FIFO", async () => {
    const events: string[] = [];
    let releaseTurn!: () => void;
    let releaseHead!: () => void;
    let enteredTurn!: () => void;
    let enteredHead!: () => void;
    const turnDone = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const headDone = new Promise<void>((resolve) => { releaseHead = resolve; });
    const turnStarted = new Promise<void>((resolve) => { enteredTurn = resolve; });
    const headStarted = new Promise<void>((resolve) => { enteredHead = resolve; });
    const server = new AgenCWebSocketServer({ onMessage: async (message) => {
      if (message.method === "message.stream") { enteredTurn(); await turnDone; }
      else if (message.method === "routine.get") {
        events.push("routine.get"); enteredHead(); await headDone;
      } else events.push(String(message.method));
    } });
    const address = await server.listen();
    const turnClient = new WebSocket(address.url);
    const otherClient = new WebSocket(address.url);
    try {
      await Promise.all([once(turnClient, "open"), once(otherClient, "open")]);
      turnClient.send(JSON.stringify({ jsonrpc: JSON_RPC_VERSION, id: 1, method: "message.stream",
        params: { sessionId: "shared-session" } }));
      await turnStarted;
      otherClient.send(JSON.stringify({ jsonrpc: JSON_RPC_VERSION, id: 1, method: "routine.get" }));
      await headStarted;
      otherClient.send(JSON.stringify({ jsonrpc: JSON_RPC_VERSION, id: 2, method: "routine.update",
        params: { permissionAuthority: { kind: "session", sessionId: "shared-session", toolCallId: "running-call" } } }));
      otherClient.send(JSON.stringify({ jsonrpc: JSON_RPC_VERSION, id: 3, method: "routine.delete" }));
      await delay(40);
      expect(events).toEqual(["routine.get"]);
      releaseHead();
      await vi.waitFor(() => expect(events).toEqual(["routine.get", "routine.update", "routine.delete"]));
    } finally {
      releaseHead(); releaseTurn();
      turnClient.close(); otherClient.close();
      await Promise.all([nextClose(turnClient), nextClose(otherClient)]);
      await server.close();
    }
  });

  it("accepts JSON-RPC objects over a websocket and sends responses", async () => {
    const server = new AgenCWebSocketServer({
      onMessage: async (message, connection) => {
        expect(connection.connectionId).toBe(1);
        expect(connection.requestUrl).toBe("/");
        expect(message).toEqual({
          jsonrpc: JSON_RPC_VERSION,
          id: 1,
          method: "agent.list",
          params: {},
        });
        await connection.send({
          jsonrpc: JSON_RPC_VERSION,
          id: 1,
          result: { agents: [] },
        });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send(
      '{"jsonrpc":"2.0","id":1,"method":"agent.list","params":{}}',
    );

    await expect(nextMessage(client)).resolves.toBe(
      '{"jsonrpc":"2.0","id":1,"result":{"agents":[]}}',
    );

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("dispatches two pipelined same-connection requests in arrival order", async () => {
    // Regression for audit #13: websocket dispatch used to be fire-and-forget,
    // so a slow first handler let a later pipelined request complete first and
    // corrupt order-dependent flows on the same connection.
    const completionOrder: number[] = [];
    let resolveFirst: (() => void) | undefined;
    const server = new AgenCWebSocketServer({
      onMessage: async (message, connection) => {
        const id = message.id as number;
        if (id === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
        }
        completionOrder.push(id);
        await connection.send({ jsonrpc: JSON_RPC_VERSION, id, result: {} });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send('{"jsonrpc":"2.0","id":1,"method":"session.clear"}');
    client.send('{"jsonrpc":"2.0","id":2,"method":"message.send"}');

    await delay(20);
    expect(completionOrder).toEqual([]);

    resolveFirst?.();
    await delay(40);
    expect(completionOrder).toEqual([1, 2]);

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("does not let attach overtake a pipelined create dependency", async () => {
    const events: string[] = [];
    const release = Promise.withResolvers<void>();
    const server = new AgenCWebSocketServer({
      onMessage: async (message) => {
        if (message.method === "agent.create") {
          events.push("create:start");
          await release.promise;
          events.push("create:end");
        } else {
          events.push(String(message.method));
        }
      },
    });
    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    try {
      client.send('{"jsonrpc":"2.0","id":1,"method":"agent.create"}');
      client.send('{"jsonrpc":"2.0","id":2,"method":"agent.attach"}');
      await delay(20);
      expect(events).toEqual(["create:start"]);
      release.resolve();
      await delay(20);
      expect(events).toEqual(["create:start", "create:end", "agent.attach"]);
    } finally {
      release.resolve();
      client.close();
      await nextClose(client);
      await server.close();
    }
  });

  it("does not let a priority request overtake connection initialization", async () => {
    const events: string[] = [];
    let releaseInitialize: (() => void) | undefined;
    const server = new AgenCWebSocketServer({
      onMessage: async (message) => {
        if (message.method === "initialize") {
          events.push("initialize:start");
          await new Promise<void>((resolve) => {
            releaseInitialize = resolve;
          });
          events.push("initialize:end");
          return;
        }
        events.push(String(message.method));
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send(
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1.0.0"}}',
    );
    client.send('{"jsonrpc":"2.0","id":2,"method":"health.ping"}');
    await delay(30);
    expect(events).toEqual(["initialize:start"]);

    releaseInitialize?.();
    await delay(40);
    expect(events).toEqual([
      "initialize:start",
      "initialize:end",
      "health.ping",
    ]);
    client.close();
    await nextClose(client);
    await server.close();
  });

  it("dispatches request.cancel ahead of an in-flight long request", async () => {
    // Regression for the transport-FIFO cancellation starvation: a
    // request.cancel chained behind a long-running request could never run
    // until that request completed, defeating cancellation. Control messages
    // must dispatch off-chain so cancel runs while the target is still in
    // flight, while normal requests stay FIFO (guarded by the test above).
    const { events, longStarted, releaseLong, onMessage } = blockedControlHandler(
      "session.partialCompactFromMessage", "long", "request.cancel", "cancel",
    );
    const server = new AgenCWebSocketServer({
      onMessage,
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send(
      '{"jsonrpc":"2.0","id":1,"method":"session.partialCompactFromMessage"}',
    );
    await longStarted;
    client.send('{"jsonrpc":"2.0","id":2,"method":"request.cancel"}');

    await delay(40);
    // Cancel must have run while the long request is still blocked.
    expect(events).toEqual(["long:start", "cancel"]);

    releaseLong?.();
    await delay(40);
    expect(events).toEqual(["long:start", "cancel", "long:end"]);

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("dispatches an alias write, controls and priority work while the scheduling state lock is held", async () => {
    const seen: string[] = [];
    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const turnDone = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const enteredTurn = new Promise<void>((resolve) => { turnStarted = resolve; });
    let heldLock: Awaited<ReturnType<typeof holdAgentLifecycleLock>> | undefined;
    const server = new AgenCWebSocketServer({
      resolveRoutineSessionId: (id) => heldLock?.manager.peekRoutineSessionId(id),
      onMessage: async (message) => {
        seen.push(String(message.method));
        if (message.method === "message.stream") { turnStarted(); await turnDone; }
      },
    });
    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    const send = (id: number, method: string, params: object = {}) => client.send(JSON.stringify({
      jsonrpc: JSON_RPC_VERSION, id, method, params,
    }));
    try {
      await assertAliasControlDispatch(send, enteredTurn, seen, (lock) => { heldLock = lock; });
    } finally {
      await heldLock?.release(); releaseTurn(); client.close(); await nextClose(client); await server.close();
    }
  });

  it("dispatches session.cancelTurn ahead of an in-flight stream request", async () => {
    const { events, longStarted, releaseLong, onMessage } = blockedControlHandler(
      "message.stream", "stream", "session.cancelTurn", "turn:cancel",
    );
    const server = new AgenCWebSocketServer({
      onMessage,
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send('{"jsonrpc":"2.0","id":1,"method":"message.stream"}');
    await longStarted;
    client.send(
      '{"jsonrpc":"2.0","id":2,"method":"session.cancelTurn","params":{"sessionId":"session_1","reason":"interrupted"}}',
    );

    await delay(40);
    expect(events).toEqual(["stream:start", "turn:cancel"]);

    releaseLong?.();
    await delay(40);
    expect(events).toEqual(["stream:start", "turn:cancel", "stream:end"]);

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("keeps cancel, health, status, and session lookup responsive under a blocked stream", async () => {
    const events: string[] = [];
    let releaseStream: (() => void) | undefined;
    let resolveStarted: () => void = () => {};
    const streamStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const server = new AgenCWebSocketServer({
      onMessage: async (message) => {
        if (message.method === "message.stream") {
          events.push("stream:start");
          resolveStarted();
          await new Promise<void>((resolve) => {
            releaseStream = resolve;
          });
          events.push("stream:end");
          return;
        }
        events.push(String(message.method));
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: "stream",
        method: "message.stream",
      }),
    );
    await streamStarted;
    for (const [index, method] of RESPONSIVE_CONTROL_METHODS.entries()) {
      client.send(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: `control-${index}`,
          method,
        }),
      );
    }

    await delay(60);
    expect(events[0]).toBe("stream:start");
    expect(events).not.toContain("stream:end");
    expect(events.slice(1).sort()).toEqual(
      [...RESPONSIVE_CONTROL_METHODS].sort(),
    );

    releaseStream?.();
    await delay(40);
    expect(events.at(-1)).toBe("stream:end");
    client.close();
    await nextClose(client);
    await server.close();
  });

  it.each(["tool.approve", "tool.deny", "elicitation.respond"])(
    "dispatches %s ahead of the in-flight message it must unblock",
    async (decisionMethod) => {
      const events: string[] = [];
      let releaseMessage: (() => void) | undefined;
      let resolveStarted: () => void = () => {};
      const messageStarted = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const server = new AgenCWebSocketServer({
        onMessage: async (message) => {
          if (message.method === "message.send") {
            events.push("message:start");
            resolveStarted();
            await new Promise<void>((resolve) => {
              releaseMessage = resolve;
            });
            events.push("message:end");
          } else if (message.method === decisionMethod) {
            events.push(decisionMethod);
          }
        },
      });

      const address = await server.listen();
      const client = new WebSocket(address.url);
      await once(client, "open");
      client.send('{"jsonrpc":"2.0","id":1,"method":"message.send"}');
      await messageStarted;
      client.send(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 2,
          method: decisionMethod,
        }),
      );

      await delay(40);
      const eventsWhileMessageBlocked = [...events];
      releaseMessage?.();
      await delay(40);

      expect(eventsWhileMessageBlocked).toEqual([
        "message:start",
        decisionMethod,
      ]);
      expect(events).toEqual(["message:start", decisionMethod, "message:end"]);

      client.close();
      await nextClose(client);
      await server.close();
    },
  );

  it("rejects normal requests beyond the per-connection queue cap", async () => {
    let releaseFirst: (() => void) | undefined;
    let resolveStarted: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const server = new AgenCWebSocketServer({
      maxQueuedRequests: 1,
      onMessage: async (message) => {
        if (message.id === 1) {
          resolveStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send('{"jsonrpc":"2.0","id":1,"method":"session.clear"}');
    await firstStarted;
    client.send('{"jsonrpc":"2.0","id":2,"method":"message.send"}');

    const rejected = JSON.parse(await nextMessage(client));
    expect(rejected).toMatchObject({
      jsonrpc: JSON_RPC_VERSION,
      id: 2,
      error: {
        code: -32000,
        data: {
          code: "TOO_MANY_QUEUED_REQUESTS",
          maxQueuedRequests: 1,
        },
      },
    });

    releaseFirst?.();
    client.close();
    await nextClose(client);
    await server.close();
  });

  it("serves health probes and rejects unsafe HTTP and upgrade requests", async () => {
    const server = new AgenCWebSocketServer({
      ready: () => false,
      onMessage: () => {},
    });

    const address = await server.listen();
    await expect(fetch(address.healthUrl).then((response) => response.status))
      .resolves.toBe(200);
    await expect(fetch(address.readyUrl).then((response) => response.status))
      .resolves.toBe(503);
    await expect(
      fetch(address.healthUrl, { method: "POST" }).then(
        (response) => response.status,
      ),
    ).resolves.toBe(405);
    await expect(
      rejectedUpgradeStatus(address.url, {
        headers: { Origin: "https://agenc.tech" },
      }),
    ).resolves.toBe(403);
    await expect(
      rejectedUpgradeStatus(`ws://${address.host}:${address.port}/wrong`),
    ).resolves.toBe(404);

    await server.close();
  });

  it("allows callers to admit a trusted browser origin", async () => {
    const server = new AgenCWebSocketServer({
      validateOrigin: (origin) => origin === "https://agenc.tech",
      onMessage: async (_message, connection) => {
        await connection.send({ ok: true });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url, {
      headers: { Origin: "https://agenc.tech" },
    });
    await once(client, "open");
    client.send("{}");
    await expect(nextMessage(client)).resolves.toBe('{"ok":true}');

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("reports malformed payloads without closing the connection", async () => {
    const errors: Error[] = [];
    const server = new AgenCWebSocketServer({
      onError: (error) => {
        errors.push(error);
      },
      onMessage: async (_message, connection) => {
        await connection.send({ ok: true });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send("not-json");
    await expect(waitForErrorCount(errors, 1)).resolves.toMatchObject([
      { name: "SyntaxError" },
    ]);
    client.send("[]");
    await expect(waitForErrorCount(errors, 2)).resolves.toMatchObject([
      { name: "SyntaxError" },
      { name: "TypeError" },
    ]);
    client.send("");
    await expect(waitForErrorCount(errors, 3)).resolves.toMatchObject([
      { name: "SyntaxError" },
      { name: "TypeError" },
      { name: "SyntaxError" },
    ]);

    client.send("{}");
    await expect(nextMessage(client)).resolves.toBe('{"ok":true}');

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("ignores binary frames while keeping the connection usable", async () => {
    let messages = 0;
    const server = new AgenCWebSocketServer({
      onMessage: async (_message, connection) => {
        messages += 1;
        await connection.send({ messages });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send(Buffer.from([1, 2, 3]), { binary: true });
    await delay(20);
    expect(messages).toBe(0);

    client.send("{}");
    await expect(nextMessage(client)).resolves.toBe('{"messages":1}');

    client.close();
    await nextClose(client);
    await server.close();
  });

  it("isolates simultaneous clients by connection id and response socket", async () => {
    const seenConnectionIds: number[] = [];
    const server = new AgenCWebSocketServer({
      onMessage: async (message, connection) => {
        seenConnectionIds.push(connection.connectionId);
        await connection.send({
          connectionId: connection.connectionId,
          requestId: message.id,
        });
      },
    });

    const address = await server.listen();
    const clientA = new WebSocket(address.url);
    const clientB = new WebSocket(address.url);
    await Promise.all([once(clientA, "open"), once(clientB, "open")]);
    const messageA = nextMessage(clientA);
    const messageB = nextMessage(clientB);
    clientA.send('{"id":"a"}');
    clientB.send('{"id":"b"}');

    const responseA = JSON.parse(await messageA) as {
      connectionId: number;
      requestId: string;
    };
    const responseB = JSON.parse(await messageB) as {
      connectionId: number;
      requestId: string;
    };
    expect(responseA).toMatchObject({ requestId: "a" });
    expect(responseB).toMatchObject({ requestId: "b" });
    expect(responseA.connectionId).not.toBe(responseB.connectionId);
    expect([responseA.connectionId, responseB.connectionId].sort()).toEqual([
      1, 2,
    ]);
    expect([...seenConnectionIds].sort()).toEqual([1, 2]);

    clientA.close();
    clientB.close();
    await Promise.all([nextClose(clientA), nextClose(clientB)]);
    await server.close();
  });

  it("closes active connections and reports connection cleanup", async () => {
    const closedConnectionIds: number[] = [];
    const server = new AgenCWebSocketServer({
      onMessage: () => {},
      onConnectionClosed: (connectionId) => {
        closedConnectionIds.push(connectionId);
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");

    await server.close();
    await server.close();
    await nextClose(client);
    expect(closedConnectionIds).toEqual([1]);
  });

  it("allows close before listen and observes client disconnects", async () => {
    const neverStarted = new AgenCWebSocketServer({
      onMessage: () => {},
    });
    await neverStarted.close();
    await neverStarted.close();

    const closedConnectionIds: number[] = [];
    let resolveServerClose: () => void = () => {};
    const serverClose = new Promise<void>((resolve) => {
      resolveServerClose = resolve;
    });
    const server = new AgenCWebSocketServer({
      onMessage: () => {},
      onConnectionClosed: (connectionId) => {
        closedConnectionIds.push(connectionId);
        resolveServerClose();
      },
    });
    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    const clientClose = nextClose(client);
    client.close();
    await Promise.all([clientClose, serverClose]);

    expect(closedConnectionIds).toEqual([1]);
    await server.close();
  });

  it("waits for pending message handlers during close", async () => {
    let releaseHandler: () => void = () => {};
    let closeResolved = false;
    let resolveStarted: () => void = () => {};
    const handlerStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const server = new AgenCWebSocketServer({
      onMessage: async () => {
        resolveStarted();
        await new Promise<void>((resolve) => {
          releaseHandler = resolve;
        });
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send("{}");
    await handlerStarted;
    const closePromise = server.close().then(() => {
      closeResolved = true;
    });
    await delay(20);
    expect(closeResolved).toBe(false);
    releaseHandler();
    await closePromise;
    await nextClose(client);
    expect(closeResolved).toBe(true);
  });

  it("rejects sends after a connection is closed", async () => {
    let acceptedConnection: AgenCWebSocketMessageContext | undefined;
    let resolveAccepted: () => void = () => {};
    const accepted = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    const server = new AgenCWebSocketServer({
      onMessage: (_message, connection) => {
        acceptedConnection = connection;
        resolveAccepted();
      },
    });

    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    client.send("{}");
    await accepted;
    client.close();
    await nextClose(client);

    if (acceptedConnection === undefined) {
      throw new Error("websocket test did not capture a connection");
    }
    await expect(acceptedConnection.send({ ok: true })).rejects.toThrow(
      "connection is not open",
    );
    await server.close();
  });

  it("answers every ping of a client that reads the replies", async () => {
    const server = new AgenCWebSocketServer({ onMessage: () => {} });
    const address = await server.listen();
    const client = new WebSocket(address.url);
    await once(client, "open");
    for (let index = 0; index < 100; index += 1) {
      const pong = once(client, "pong");
      client.ping(String(index));
      expect(String((await pong)[0])).toBe(String(index));
    }
    expect(client.readyState).toBe(WebSocket.OPEN);
    client.close();
    await nextClose(client);
    await server.close();
  });

  it("closes a connection that leaves the replies to its pings unread", async () => {
    const closed: number[] = [];
    const server = new AgenCWebSocketServer({
      onMessage: () => {},
      onConnectionClosed: (connectionId) => { closed.push(connectionId); },
    });
    const address = await server.listen();
    const peer = connect(address.port, address.host);
    peer.on("error", () => {}); // Pings still on their way when the server closes.
    const peerClosed = new Promise<void>((resolve) => { peer.once("close", () => resolve()); });
    peer.write([
      `GET ${address.path} HTTP/1.1`,
      `Host: ${address.host}:${address.port}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}`,
      "\r\n",
    ].join("\r\n"));
    expect(String((await once(peer, "data"))[0])).toMatch(/^HTTP\/1\.1 101 /u);
    peer.pause();

    // A masked ping frame with a payload of 125 bytes, 500 to a write.
    const ping = Buffer.concat([Buffer.from([0x89, 0x80 | 125, 0, 0, 0, 0]), Buffer.alloc(125)]);
    const pings = Buffer.concat(Array.from({ length: 500 }, () => ping));
    for (let writes = 0; writes < 400 && closed.length === 0 && !peer.destroyed; writes += 1) {
      if (peer.write(pings)) continue;
      await Promise.race([
        new Promise<void>((resolve) => { peer.once("drain", () => resolve()); }),
        peerClosed,
      ]);
    }
    await vi.waitFor(() => { expect(closed).toEqual([1]); }, { timeout: 5_000 });
    peer.destroy();
    await server.close();
  });

  it("falls back to an ephemeral port when the default port is held and fallback is opted in", async () => {
    const occupant = new AgenCWebSocketServer({});
    const occupied = await occupant.listen();

    const errors: Error[] = [];
    const server = new AgenCWebSocketServer({
      port: occupied.port,
      fallbackToEphemeralPortOnAddrInUse: true,
      onError: (error) => {
        errors.push(error);
      },
    });
    const address = await server.listen();
    expect(address.port).not.toBe(occupied.port);
    expect(address.port).toBeGreaterThan(0);
    expect(server.listenAddress).toEqual(address);
    // A recovered collision must not surface through onError.
    expect(errors).toEqual([]);

    const client = new WebSocket(address.url);
    await once(client, "open");
    client.close();
    await nextClose(client);
    await server.close();
    await occupant.close();
  });

  it("keeps a held port fatal when fallback is not opted in", async () => {
    const occupant = new AgenCWebSocketServer({});
    const occupied = await occupant.listen();

    const server = new AgenCWebSocketServer({ port: occupied.port });
    await expect(server.listen()).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    expect(server.listenAddress).toBeNull();
    // The failed listen must leave the transport reusable for a retry.
    const retry = new AgenCWebSocketServer({ port: 0 });
    const retryAddress = await retry.listen();
    expect(retryAddress.port).toBeGreaterThan(0);
    await retry.close();
    await occupant.close();
  });

  it("is reachable through the public runtime barrel", () => {
    expect(PublicAgenCWebSocketServer).toBe(AgenCWebSocketServer);
    expect(publicEncodeJsonPayload).toBe(encodeJsonPayload);
    expect(publicParseJsonObjectPayload).toBe(parseJsonObjectPayload);
    expect(parseJsonObjectPayload('{"ok":true}')).toEqual({ ok: true });
    expect(encodeJsonPayload({ ok: true })).toBe('{"ok":true}');
  });
});
