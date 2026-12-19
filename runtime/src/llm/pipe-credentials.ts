import { inPipeSession } from "../utils/pipe-session.js";
import type { ProviderFactoryOptions } from "./provider.js";
import type { LLMProvider, LLMResponse, LLMStreamChunk } from "./types.js";

// Protect both the live stream and the complete response, before either
// reaches transcript storage. Pipe clients can use opaque local API keys
// which the usual prefix-based log sanitizer cannot recognize.
export function guardPipeCredentials(provider: LLMProvider, options: ProviderFactoryOptions): void {
  if (!inPipeSession()) return;
  // Ignore local placeholders and short flags from both options and the environment.
  const keys = [...new Set([
    options.apiKey, options.authToken, options.extra?.secretAccessKey, options.extra?.sessionToken,
    ...Object.entries(process.env).filter(([name]) =>
      /(?:_API_KEY|_ACCESS_KEY|_ACCESS_KEY_ID|_TOKEN)$|^AGENC_CREDENTIAL_/.test(name)).map(([, value]) => value),
  ].map(value => typeof value === "string" ? value.trim() : "").filter(value => value.length >= 16))];
  if (!keys.length) return;
  const hide = (text: string) => {
    for (const key of keys) text = text.replaceAll(key, "[hidden]");
    return text;
  };
  const safeError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return hide(message) === message ? error : new Error("The provider returned a credential.");
  };
  function checkTools(calls: LLMResponse["toolCalls"] | undefined) {
    // Never edit executable input to make it look safe in an approval.
    if (calls?.some(call => hide(call.arguments) !== call.arguments)) {
      throw new Error("The provider returned a credential in a tool request.");
    }
  }
  function clean(response: LLMResponse): LLMResponse {
    checkTools(response.toolCalls);
    return { ...response, content: hide(response.content),
      ...(response.thinking && { thinking: response.thinking.map(block => ({ ...block, text: hide(block.text) })) }),
      ...(response.error && { error: safeError(response.error) as Error }) };
  }
  const chat = provider.chat;
  provider.chat = async function (...args) {
    try { return clean(await chat.apply(this, args)); }
    catch (error) { throw safeError(error); }
  };
  function protect(stream: LLMProvider["chatStream"]): LLMProvider["chatStream"] {
    return async function (this: unknown, messages, emit, params) {
      // Hold only a possible key prefix in the current block. A status
      // update does not close it, but a different block must not overtake it.
      let pending: { channel: string; prefix: string; chunk: LLMStreamChunk } | undefined;
      function flush() {
        if (pending) emit(pending.chunk);
        pending = undefined;
      }
      function fragment(channel: string, value: string, complete: boolean, wrap: (tail: string) => LLMStreamChunk) {
        if (pending && pending.channel !== channel) flush();
        const raw = (pending?.prefix ?? "") + value;
        pending = undefined;
        const text = hide(raw);
        if (channel.startsWith("tool:") && text !== raw) {
          throw new Error("The provider returned a credential in a tool request.");
        }
        if (complete) return text;
        let end = text.length;
        for (const key of keys) {
          let start = text.indexOf(key[0]!, Math.max(0, text.length - key.length + 1));
          while (start >= 0 && start < end) {
            if (key.startsWith(text.slice(start))) { end = start; break; }
            start = text.indexOf(key[0]!, start + 1);
          }
        }
        if (end < text.length) {
          const prefix = text.slice(end);
          pending = { channel, prefix, chunk: wrap(prefix) };
        }
        return text.slice(0, end);
      }
      try {
        const response = await stream.call(this, messages, chunk => {
          const { thinkingDelta: thinking, reasoningSummaryDelta: summary, toolInputDelta: input } = chunk;
          const out = { ...chunk };
          // A single provider frame can carry both the last delta and the
          // next step. Process its fields in stream-model's display order.
          const complete = chunk.done || !!chunk.toolCalls?.length;
          const beforeTool = complete || !!(chunk.toolInputBlockStart || input);
          const beforeSummary = beforeTool || !!(chunk.thinkingBlockStop || summary);
          if (chunk.resetBuffer && pending?.channel === "text") pending = undefined;
          if (chunk.content) {
            out.content = fragment("text", chunk.content, beforeSummary || !!(chunk.thinkingBlockStart || thinking),
              content => ({ content, done: false }));
          }
          if (chunk.thinkingBlockStart) flush();
          if (thinking) {
            const delta = fragment("thinking:" + thinking.index, thinking.delta, beforeSummary,
              tail => ({ content: "", done: false, thinkingDelta: { ...thinking, delta: tail } }));
            out.thinkingDelta = { ...thinking, delta };
          }
          if (chunk.thinkingBlockStop) flush();
          if (summary) {
            const delta = fragment("summary:" + summary.summaryIndex, summary.delta, beforeTool,
              tail => ({ content: "", done: false, reasoningSummaryDelta: { ...summary, delta: tail } }));
            out.reasoningSummaryDelta = { ...summary, delta };
          }
          if (chunk.toolInputBlockStart) flush();
          if (input) {
            const partialJson = fragment("tool:" + input.callId, input.partialJson, complete,
              tail => ({ content: "", done: false, toolInputDelta: { ...input, partialJson: tail } }));
            out.toolInputDelta = { ...input, partialJson };
          }
          if (complete) flush();
          checkTools(chunk.toolCalls);
          emit(out);
        }, params);
        flush();
        return clean(response);
      } catch (error) { throw safeError(error); }
    };
  }
  provider.chatStream = protect(provider.chatStream);
  const prewarm = provider.prewarmStartup;
  if (prewarm) provider.prewarmStartup = async function (params) {
    const handle = await prewarm.call(this, params);
    if (!handle) return;
    return {
      chatStream: protect(handle.chatStream.bind(handle)),
      dispose: handle.dispose?.bind(handle),
    };
  };
}
