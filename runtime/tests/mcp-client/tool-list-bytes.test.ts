import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";

// Core hands these schemas on to the model provider, which caches a request by
// its bytes. So the text is compared, not the value.
it("keeps the bytes of nested, optional, union and default fields in a server's tool list", async () => {
  const server = new Server({ name: "server", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        inputSchema: {
          $schema: "http://json-schema.org/draft-07/schema#",
          additionalProperties: false,
          required: ["x"],
          properties: {
            z: { default: 5, minimum: 1, type: "integer", description: "last" },
            x: { description: "first", type: "string", enum: ["b", "a"] },
          },
          type: "object" as const,
        },
        description: "optional and default",
        name: "order",
      },
      {
        name: "nested",
        inputSchema: {
          type: "object" as const,
          properties: {
            list: {
              type: "array",
              items: { properties: { c: { anyOf: [{ type: "string" }, { type: "null" }], default: null } }, type: "object" },
            },
          },
          oneOf: [{ required: ["list"] }, { properties: { b: { const: 1 } } }],
        },
      },
    ],
  }));
  const client = new Client({ name: "client", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    expect(JSON.stringify((await client.listTools()).tools)).toBe(
      '[{"name":"order","description":"optional and default","inputSchema":{"type":"object","properties":{"z":{"default":5,"minimum":1,"type":"integer","description":"last"},"x":{"description":"first","type":"string","enum":["b","a"]}},"required":["x"],"$schema":"http://json-schema.org/draft-07/schema#","additionalProperties":false}},' +
      '{"name":"nested","inputSchema":{"type":"object","properties":{"list":{"type":"array","items":{"properties":{"c":{"anyOf":[{"type":"string"},{"type":"null"}],"default":null}},"type":"object"}}},"oneOf":[{"required":["list"]},{"properties":{"b":{"const":1}}}]}}]',
    );
  } finally {
    await client.close();
  }
});
