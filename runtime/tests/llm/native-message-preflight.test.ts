import { expect, test } from "vitest";
import { createCsvAgentInvocationEnvelope, materializeAgentInvocationMessages } from "../../src/contracts/agent-invocation-envelope.js";
import { LLMCapabilityError } from "../../src/llm/errors.js";
import { GrokAcpProvider } from "../../src/llm/providers/grok/acp-adapter.js";

test("preflights authenticated ACP invocation without starting the composer", async () => {
  const provider = new GrokAcpProvider({ model: "grok-composer-2.5-fast", env: {} });
  const messages = materializeAgentInvocationMessages(createCsvAgentInvocationEnvelope({
    jobId: "preflight-job", itemId: "preflight-item", rowIndex: 0, rowSha256: `sha256:${"b".repeat(64)}`,
    instruction: "classify the row", row: { value: "untrusted" },
  }));
  try {
    expect(() => provider.validateRequest(messages, {})).toThrow(LLMCapabilityError);
    expect(() => provider.validateRequest([{ role: "user", content: "plain text" }], {})).not.toThrow();
  } finally {
    await provider.dispose();
  }
});
