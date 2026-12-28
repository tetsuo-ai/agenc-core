import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { zodToJsonSchema } from "../../src/utils/zodToJsonSchema.js";

const DRAFT = '"$schema":"https://json-schema.org/draft/2020-12/schema"';

describe("zodToJsonSchema", () => {
  // Providers cache a request by its bytes, so these are compared as text.
  it.each([
    [
      "optional fields",
      z.strictObject({
        a: z.string().describe("A"),
        b: z.number().int().min(1).max(5).describe("B").optional(),
        c: z.boolean().optional().describe("C"),
      }).describe("whole"),
      `{${DRAFT},"description":"whole","type":"object","properties":{"a":{"description":"A","type":"string"},"b":{"description":"B","type":"integer","minimum":1,"maximum":5},"c":{"description":"C","type":"boolean"}},"required":["a"],"additionalProperties":false}`,
    ],
    [
      "fields with a default",
      z.object({
        a: z.string().default("x").describe("A"),
        b: z.array(z.string()).default([]),
        c: z.object({ d: z.boolean().default(true) }).default({ d: false }),
      }),
      `{${DRAFT},"type":"object","properties":{"a":{"description":"A","default":"x","type":"string"},"b":{"default":[],"type":"array","items":{"type":"string"}},"c":{"default":{"d":false},"type":"object","properties":{"d":{"default":true,"type":"boolean"}},"required":["d"],"additionalProperties":false}},"required":["a","b","c"],"additionalProperties":false}`,
    ],
    [
      "nested objects, one with a field called description",
      z.object({
        a: z.object({
          b: z.array(
            z.object({ c: z.string().describe("C"), description: z.string().describe("D") }).describe("item"),
          ).min(1).describe("list"),
        }).describe("A"),
      }),
      `{${DRAFT},"type":"object","properties":{"a":{"description":"A","type":"object","properties":{"b":{"description":"list","minItems":1,"type":"array","items":{"description":"item","type":"object","properties":{"c":{"description":"C","type":"string"},"description":{"description":"D","type":"string"}},"required":["c","description"],"additionalProperties":false}}},"required":["b"],"additionalProperties":false}},"required":["a"],"additionalProperties":false}`,
    ],
    [
      "unions",
      z.object({
        a: z.union([z.string().describe("text"), z.object({ k: z.literal("x") })]).describe("U"),
        b: z.union([z.string(), z.number()]),
        c: z.discriminatedUnion("t", [
          z.object({ t: z.literal("a"), v: z.string() }),
          z.object({ t: z.literal("b"), n: z.number().optional() }),
        ]).describe("D"),
        d: z.string().nullable(),
        e: z.string().describe("inner").nullable().describe("outer"),
      }),
      `{${DRAFT},"type":"object","properties":{"a":{"description":"U","anyOf":[{"description":"text","type":"string"},{"type":"object","properties":{"k":{"type":"string","const":"x"}},"required":["k"],"additionalProperties":false}]},"b":{"anyOf":[{"type":"string"},{"type":"number"}]},"c":{"description":"D","anyOf":[{"type":"object","properties":{"t":{"type":"string","const":"a"},"v":{"type":"string"}},"required":["t","v"],"additionalProperties":false},{"type":"object","properties":{"t":{"type":"string","const":"b"},"n":{"type":"number"}},"required":["t"],"additionalProperties":false}]},"d":{"anyOf":[{"type":"string"},{"type":"null"}]},"e":{"description":"outer","anyOf":[{"description":"inner","type":"string"},{"type":"null"}]}},"required":["a","b","c","d","e"],"additionalProperties":false}`,
    ],
  ])("writes %s in the form providers were sent before", (_name, schema, expected) => {
    expect(JSON.stringify(zodToJsonSchema(schema))).toBe(expected);
  });
});
