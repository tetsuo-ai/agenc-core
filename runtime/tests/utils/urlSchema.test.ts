import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { HookCommandSchema } from "../../src/schemas/hooks.js";
import { McpServerConfigSchema } from "../../src/services/mcp/types.js";
import { MarketplaceSourceSchema } from "../../src/utils/plugins/schemas.js";
import { urlSchema } from "../../src/utils/urlSchema.js";
import { zodToJsonSchema } from "../../src/utils/zodToJsonSchema.js";

describe("URL fields", () => {
  it.each([
    ["https://example.com", "https://example.com"],
    ["https://example.com/", "https://example.com/"],
    ["https://EXAMPLE.com:443", "https://example.com"],
    ["HTTPS://Example.com/a/../b", "https://example.com/b"],
    ["https://example.com/hooks/%2e%2e/b", "https://example.com/b"],
    [" https://example.com/x ", "https://example.com/x"],
    ["https://example.com\\@example.org/", "https://example.com/@example.org/"],
    ["https://例え.jp/ü", "https://xn--r8jz45g.jp/%C3%BC"],
    ["http:example.com", "http://example.com"],
    ["ssh://git@github.com/a/b.git", "ssh://git@github.com/a/b.git"],
  ])("reads %j as the URL's normalized text", (text, normalized) => {
    expect(urlSchema().parse(text)).toBe(normalized);
  });

  it.each(["", "example.com", "//example.com", "https://"])("refuses %j", (text) => {
    expect(urlSchema().safeParse(text).success).toBe(false);
  });

  it("stays a string with the uri format in a JSON schema", () => {
    expect(zodToJsonSchema(z.object({ url: urlSchema().describe("U") }))).toMatchObject({
      properties: { url: { description: "U", type: "string", format: "uri" } },
    });
  });

  it("is what hooks, marketplaces and MCP servers use", () => {
    const url = "https://Hooks.example.com:443/allowed/../other";
    const normalized = "https://hooks.example.com/other";
    expect(HookCommandSchema().parse({ type: "http", url })).toMatchObject({ url: normalized });
    expect(MarketplaceSourceSchema().parse({ source: "url", url })).toMatchObject({ url: normalized });
    expect(McpServerConfigSchema().parse({
      type: "http",
      url: "https://mcp.example.com",
      oauth: { authServerMetadataUrl: url },
    })).toMatchObject({ oauth: { authServerMetadataUrl: normalized } });
  });
});
