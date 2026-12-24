/**
 * Claude's thinking goes back with the next request, and only where it still
 * fits. `ClaudeMessagesApi` signs each thinking block over what the request
 * held before it and answers 400 to a block behind a change, as the page
 * "Prefix checks on thinking blocks" (platform.claude.com, 2026-12-23) says
 * Claude 5.6 does.
 */
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../../src/llm/providers/anthropic/adapter.js";
import { AnthropicThinkingRefusedError } from "../../../src/llm/wire/anthropic-thinking-replay.js";
import type { LLMChatOptions, LLMMessage, LLMResponse, LLMTool } from "../../../src/llm/types.js";
import { llmMessageToDurableResponseItem, responseItemToLlmMessage } from "../../../src/session/message-history-conversion.js";
import { ClaudeMessagesApi, type Step } from "../../helpers/claude-messages-api.js";

const model = "claude-opus-5-6";
const tool = (name: string): LLMTool => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } });
const HEAD = "You work in a project.\n\n<!-- dynamic-boundary -->\n\n";
const read = (text = "I should look."): Step => [{ thinking: text }, { tool: "read" }];

/** A conversation as Core keeps it: each answer with the opaque state it brought, each call with a result. */
class Chat {
  readonly warnings: string[] = [];
  readonly history: LLMMessage[] = [];
  options: LLMChatOptions = { systemPrompt: `${HEAD}Mode: edit`, tools: [tool("read")] };
  readonly provider: AnthropicProvider;
  constructor(readonly api: ClaudeMessagesApi, readonly stream = true) {
    this.provider = new AnthropicProvider({ model, apiKey: "test", fetchImpl: api.fetch,
      emitWarning: warning => { this.warnings.push(warning.cause); } });
  }
  async ask(text: string, options: LLMChatOptions = {}): Promise<LLMResponse> {
    this.history.push({ role: "user", content: text });
    for (;;) {
      const asked = { ...this.options, ...options };
      const answer = this.stream
        ? await this.provider.chatStream(this.history, () => {}, asked)
        : await this.provider.chat(this.history, asked);
      this.history.push({ role: "assistant", content: answer.content, ...(answer.toolCalls.length > 0 && { toolCalls: answer.toolCalls }),
        ...(answer.providerReasoningContent !== undefined && {
          providerReasoningContent: answer.providerReasoningContent, providerReasoningProvenance: answer.providerReasoningProvenance }) });
      if (answer.toolCalls.length === 0) return answer;
      for (const call of answer.toolCalls) this.history.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: `result of ${call.id}` });
    }
  }
}
const wire = (value: unknown): string => JSON.stringify(value, (key, item: unknown) => key === "cache_control" ? undefined : item);
const thinkingIn = (body: { messages: readonly { content: unknown }[] }): string[] =>
  body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter((block: { type: string }) => block.type.endsWith("thinking")).map((block: { thinking?: string }) => block.thinking ?? "redacted");

describe.each([["streamed", true], ["in one piece", false]])("a chat with Claude Opus 5.6, answers %s", (_name, stream) => {
  it("gets all its thinking back in a tool loop and in later turns, and every request only adds to the one before", async () => {
    const api = new ClaudeMessagesApi([read("a"), read("b"), [{ thinking: "c" }, { text: "Two results." }], read("d"), [{ thinking: "e" }, { text: "Three." }]]);
    const chat = new Chat(api, stream);
    expect((await chat.ask("Read twice.")).content).toBe("Two results.");
    expect((await chat.ask("Once more.")).content).toBe("Three.");
    expect(api.refused).toEqual([]);
    expect(api.served.map(({ body }) => thinkingIn(body))).toEqual([[], ["a"], ["a", "b"], ["a", "b", "c"], ["a", "b", "c", "d"]]);
    for (const [index, { body, dropped }] of api.served.entries()) {
      expect(dropped).toEqual([]);
      const before = api.served[index - 1]?.body;
      if (before === undefined) continue;
      expect(wire([body.system, body.tools])).toBe(wire([before.system, before.tools]));
      expect(wire(body.messages.slice(0, before.messages.length))).toBe(wire(before.messages));
    }
    // The tail of the instructions was sent once, where it stood first.
    expect(wire(api.served.at(-1)!.body).split("Mode: edit")).toHaveLength(2);
    expect(wire(api.served.at(-1)!.body.messages[0])).toContain("Mode: edit");
  });

  it("keeps the order of thinking that stands between text and calls, and thinking the API has encrypted", async () => {
    const api = new ClaudeMessagesApi([
      [{ thinking: "first" }, { redacted: true }, { text: "Now the file. " }, { thinking: "second" }, { tool: "read" }, { tool: "read" }],
      [{ text: "Done." }],
    ]);
    await new Chat(api, stream).ask("Read.");
    expect(api.refused).toEqual([]);
    expect((api.served[1]!.body.messages[1]!.content as { type: string }[]).map(block => block.type))
      .toEqual(["thinking", "redacted_thinking", "text", "thinking", "tool_use", "tool_use"]);
  });
});

it.each(["claude-sonnet-5-6", "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1"])(
  "sends the thinking of %s back too, also where only its signature came", async other => {
    const api = new ClaudeMessagesApi([read("a"), read("b"), [{ text: "Two results." }]]);
    const chat = new Chat(api);
    expect((await chat.ask("Read twice.", { model: other })).content).toBe("Two results.");
    expect(api.refused).toEqual([]);
    expect(api.served.map(({ body }) => [body.model, thinkingIn(body).length])).toEqual([[other, 0], [other, 1], [other, 2]]);
  });

it("says new instructions once, at the end, and keeps the thinking from before them", async () => {
  const api = new ClaudeMessagesApi([read("a"), [{ thinking: "b" }, { text: "One." }], read("c"), [{ thinking: "d" }, { text: "Two." }]]);
  const chat = new Chat(api);
  await chat.ask("Read.");
  chat.options = { ...chat.options, systemPrompt: `${HEAD}Mode: plan` };
  await chat.ask("Plan.");
  expect(api.refused).toEqual([]);
  const last = api.served.at(-1)!.body;
  expect(thinkingIn(last)).toEqual(["a", "b", "c"]);
  const told = last.messages.flatMap((message, index) => /Mode: \w+/u.exec(wire(message))?.map(mode => [index, mode]) ?? []);
  expect(told).toEqual([[0, "Mode: edit"], [4, "Mode: plan"]]);
  expect(wire(last.messages[4])).toContain("This replaces the earlier version");
});

describe("leaves thinking out instead of having the request refused", () => {
  const chatOf = async (steps: readonly Step[]) => {
    const api = new ClaudeMessagesApi([read("a"), read("b"), [{ thinking: "c" }, { text: "One." }], ...steps]);
    const chat = new Chat(api);
    await chat.ask("Read twice.");
    return { api, chat };
  };
  const after: readonly Step[] = [read("d"), [{ thinking: "e" }, { text: "Two." }]];

  it("when a tool is added", async () => {
    const { api, chat } = await chatOf(after);
    chat.options = { ...chat.options, tools: [tool("read"), tool("late")] };
    await chat.ask("Again.");
    expect(api.refused).toEqual([]);
    // What was thought before the change is gone, what comes after it stays.
    expect(api.served.slice(-2).map(({ body }) => thinkingIn(body))).toEqual([[], ["d"]]);
  });

  it("when an old tool result was cleared, but only behind it", async () => {
    const { api, chat } = await chatOf(after);
    chat.history[4] = { ...chat.history[4]!, content: "[Old tool result content cleared]" };
    await chat.ask("Again.");
    expect(api.refused).toEqual([]);
    expect(api.served.slice(-2).map(({ body }) => thinkingIn(body))).toEqual([["a", "b"], ["a", "b", "d"]]);
  });

  it("when a summary took the place of the first messages", async () => {
    const { api, chat } = await chatOf(after);
    chat.history.splice(0, 3, { role: "user", content: "Summary: one file was read." });
    await chat.ask("Again.");
    expect(api.refused).toEqual([]);
    expect(api.served.slice(-2).map(({ body }) => thinkingIn(body))).toEqual([[], ["d"]]);
    expect(wire(api.served.at(-1)!.body).split("Mode: edit")).toHaveLength(2);
  });

  it("when the text in front of it was changed", async () => {
    const api = new ClaudeMessagesApi([[{ text: "Look: " }, { thinking: "a" }, { tool: "read" }], [{ text: "One." }], [{ text: "Two." }]]);
    const chat = new Chat(api);
    await chat.ask("Read.");
    chat.history[1] = { ...chat.history[1]!, content: "Look! " };
    await chat.ask("Again.");
    expect(api.refused).toEqual([]);
    expect(api.served.slice(-2).map(({ body }) => thinkingIn(body))).toEqual([["a"], []]);
  });
});

it("goes on after a change of the model and back, with the thinking of both", async () => {
  const api = new ClaudeMessagesApi([read("a"), [{ text: "One." }], read("b"), [{ text: "Two." }], read("c"), [{ text: "Three." }]]);
  const chat = new Chat(api);
  await chat.ask("Read.");
  await chat.ask("On the other one.", { model: "claude-opus-5-5" });
  await chat.ask("And back.");
  expect(api.refused).toEqual([]);
  const last = api.served.at(-1)!;
  expect(thinkingIn(last.body)).toEqual(["a", "", "c"]);
  // Opus 5.5 cannot read what 5.6 thought, which is no error; 5.6 reads both.
  expect(api.served.map(({ dropped }) => dropped.length)).toEqual([0, 0, 1, 1, 0, 0]);
});

describe("when the API refuses a thinking block after all", () => {
  const refusing = () => {
    const api = new ClaudeMessagesApi([read("a"), [{ text: "One." }], [{ text: "Two." }]]);
    api.refusing = body => thinkingIn(body).length > 0
      ? "messages.1.content.0: Invalid `signature` in `thinking` block" : undefined;
    return api;
  };

  it.each([true, false])("asks once more without it and stays without it (stream=%s)", async stream => {
    const api = refusing(), chat = new Chat(api, stream);
    expect((await chat.ask("Read.")).content).toBe("One.");
    expect((await chat.ask("Again.")).content).toBe("Two.");
    expect(api.requests.map(({ status }) => status)).toEqual([200, 400, 200, 200]);
    expect(chat.warnings).toEqual(["thinking_replay_refused"]);
  });

  it("leaves the second call to a caller that admits each call", async () => {
    const api = refusing(), chat = new Chat(api);
    await expect(chat.ask("Read.", { singleWireAttempt: true })).rejects.toBeInstanceOf(AnthropicThinkingRefusedError);
    expect(api.requests).toHaveLength(2);
    expect((await chat.provider.chatStream(chat.history, () => {}, { ...chat.options, singleWireAttempt: true })).content).toBe("One.");
  });

  it("does not take another refusal for one of thinking", async () => {
    const api = new ClaudeMessagesApi([read("a")]);
    api.refusing = body => thinkingIn(body).length > 0 ? "Your credit balance is too low to access the Anthropic API." : undefined;
    const chat = new Chat(api);
    await expect(chat.ask("Read.")).rejects.toThrow(/provider credits/u);
    expect(api.requests).toHaveLength(2);
  });
});

it("is stored with the conversation, also when its signature happens to look like a key", async () => {
  const api = new ClaudeMessagesApi([read("a"), [{ text: "One." }]]);
  const chat = new Chat(api);
  await chat.ask("Read.");
  // 88 characters of base58 between two others are what a private key looks like.
  const key = "5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E3AgLr".repeat(2).slice(0, 88);
  const stored = JSON.parse(chat.history[1]!.providerReasoningContent!) as { tail: string; blocks: { signature?: string }[] };
  const message = (state: unknown): LLMMessage => ({ ...chat.history[1]!, providerReasoningContent: JSON.stringify(state) });
  const signed = message({ ...stored, blocks: [{ ...stored.blocks[0], signature: `+${key}+AA` }, ...stored.blocks.slice(1)] });
  for (const kept of [chat.history[1]!, signed]) {
    expect(responseItemToLlmMessage(llmMessageToDurableResponseItem(kept))).toMatchObject({
      providerReasoningContent: kept.providerReasoningContent, providerReasoningProvenance: { provider: "anthropic", model },
    });
  }
  // A key in anything that can be read goes, and the state with it: half of it would be refused.
  expect(llmMessageToDurableResponseItem(message({ ...stored, tail: `Use ${key} here` })).providerReasoning).toBeUndefined();
});
