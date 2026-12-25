/**
 * A whole session turn on models the bundled OpenRouter list added on
 * 2026-12-25, one or two of each large family, against a server that refuses
 * what a row of the listing does not advertise.
 */
import { describe, expect, test } from "vitest";

import { resolveRegisteredModelCatalogEntry } from "../../../../src/llm/registry/model-catalog.js";
import { OPENROUTER_MODELS } from "../../../../src/llm/registry/openrouter-models.js";
import { chatTurn, type Json, PNG, runModelTurn, THOUGHTS } from "../../../helpers/provider-model-session.js";

const MODELS = [
  "anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6", "openai/gpt-6.3-astra", "deepseek/deepseek-v4.1-flash-1214",
  "minimax/minimax-m4", "mistralai/mistral-5-flash", "qwen/qwen4-35b-a3b", "tencent/hy4.1-flash", "x-ai/grok-4.7",
  "xiaomi/mimo-v2.6-pro", "z-ai/glm-5.4",
] as const;

/** Why OpenRouter, asked to use only endpoints that take every parameter, has none for this request. */
function refusal(model: string, body: Json): string | undefined {
  const row = OPENROUTER_MODELS.find(entry => entry.model === model)!;
  const takes = (parameter: string) => row.parameters.includes(parameter);
  if (body.reasoning_effort !== undefined) return "reasoning_effort is not OpenRouter's field";
  const effort = body.reasoning?.effort;
  if (effort !== undefined && !(row.efforts as readonly string[]).includes(effort)) return `effort ${effort} is not listed`;
  for (const parameter of ["tools", "tool_choice", "temperature", "parallel_tool_calls", "response_format"]) {
    if (body[parameter] !== undefined && !takes(parameter)) return `no endpoint takes ${parameter}`;
  }
  return (body.max_tokens ?? 0) > (row.output ?? Infinity) ? "max_tokens is over the listed output" : undefined;
}

describe.each(MODELS)("%s", model => {
  test("runs a whole session turn", async () => {
    const entry = resolveRegisteredModelCatalogEntry({ provider: "openrouter", model })!;
    expect(entry).toMatchObject({ model, visibility: "list", supportsToolUse: true });
    const picture = entry.inputModalities.includes("image");
    const turn = await runModelTurn({
      provider: "openrouter", model, picture,
      answer: chatTurn(model, { reasoningField: "reasoning", refuses: body => refusal(model, body) }),
    });
    expect(turn.errors).toEqual([]);
    expect(turn.requests.map(request => request.url)).toEqual(Array(3).fill("https://openrouter.ai/api/v1/chat/completions"));
    const first = turn.requests[0]!.body;
    expect(JSON.stringify(first.messages[0])).toContain("You are AgenC");
    if (picture) expect(JSON.stringify(first.messages)).toContain(PNG);
    expect(turn.calls.map(call => `${call.name} ${call.city}`)).toEqual(["city_time Oslo", "city_weather Bergen", "city_weather Bergen"]);
    expect(turn.requests[2]!.body.messages.map((message: Json) => message.role).slice(-6))
      .toEqual(["user", "assistant", "tool", "tool", "assistant", "tool"]);
    expect(turn.thinking).toBe(THOUGHTS.join(""));
    expect(turn.answer).toBe("Oslo 12:00, Bergen rain.");
    // The list price is an estimate until OpenRouter names the charge.
    expect(turn.cost.totalCostUsd).toBeGreaterThan(0);
  });
});
