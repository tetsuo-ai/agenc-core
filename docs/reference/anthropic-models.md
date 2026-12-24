# Anthropic models

Opus 5.6, Sonnet 5.6 and Fable 5.2 checked December 23, 2026 against the
official model, migration, thinking, effort and pricing pages, Haiku 5.5 on
October 7. Earlier rows were checked September 29. The Anthropic default remains `claude-opus-5-5`.

| Model | Context | Maximum output | Input / output per million tokens | Effort |
| --- | ---: | ---: | ---: | --- |
| `claude-opus-5-6` | 1,000,000 | 128,000 | $4 / $20 | low, medium (default), high, xhigh, max |
| `claude-sonnet-5-6` | 1,000,000 | 128,000 | $2 / $10 | low, medium (default), high, xhigh, max |
| `claude-fable-5-2` | 1,000,000 | 128,000 | $8 / $40 | low, medium, high (default), xhigh, max |
| `claude-sonnet-5-5` | 1,000,000 | 128,000 | $2 / $10 | low, medium, high (default), xhigh, max |
| `claude-haiku-5-5` | 1,000,000 | 128,000 | $0.10 / $0.50 up to 100K prompt tokens; $0.50 / $2.50 above 100K | low, medium (default), high, xhigh, max |
| `claude-haiku-4-5-20251001` | 200,000 | 64,000 | $1 / $5 | No effort parameter |

Haiku 5.5 joins the current picker. Haiku 4.5 remains selectable as a legacy
model with no effort dial; it supports manual extended thinking, which is a separate API
control. AgenC reserves 64,000 output tokens by default for these catalog
entries and keeps the provider's higher output ceiling separately.

Sources: [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)
and [Haiku 4.5](https://platform.claude.com/docs/en/models/haiku-4-5/overview).

Opus 5.6, Sonnet 5.6 and Fable 5.2 always think. AgenC sends
`thinking: {type: "adaptive", display: "summarized"}`, because what these
models say between two tool calls arrives in thinking blocks that are empty
otherwise, and leaves the depth to `output_config.effort`. Forced tool choices
fall back to automatic selection, and sampling parameters are omitted. No
Claude model since 4.6 is sent a conversation that ends with an assistant
message: AgenC adds a user message that asks it to go on. Cache reads cost
$0.20 per million tokens on Opus 5.6 and Fable 5.2 and $0.10 on Sonnet 5.6 and
Sonnet 5.5. Fast mode is not offered for them on the Claude API route.
Opus 5.6 and Fable 5.2 require an organization with 30-day data retention, and
the API answers 400 without it, so neither is a default.

Sources: [Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview),
[migration](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide),
[Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview),
[Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview) and
[thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration).

Sonnet 5.5 uses adaptive thinking. AgenC requests summarized thinking so
progress updates remain visible. The Core provider option
`reasoningEffort: "none"` selects `thinking: {type: "between_tools"}`, the
model's lowest thinking setting. The ordinary effort dial exposes the five
provider effort tiers. Forced tool choices fall back to automatic selection,
including the synthetic structured-output tool. Sampling parameters and Fast
mode are omitted because this model does not accept those controls.

## Thinking between requests

Opus 5.6, Sonnet 5.6, Fable 5.2, Opus 5.5, Sonnet 5.5 and Fable 5.1 get the
thinking of their earlier answers back with every request of a chat, unchanged
and in place, so that they work through a tool loop with what they already
thought. Anthropic ties a thinking block to everything that was sent before it:
the system prompt, the tools and every earlier message. A request that sends a
block behind a change is refused with a 400 on Opus 5.6, Sonnet 5.6 and Fable 5.2.

- A request only adds to the one before. The changing part of the system prompt
  (permissions, environment, project instructions) is sent with the newest user
  message once, and again only when it has changed. It is read from the prompt
  cache afterwards.
- AgenC stores with each answer a digest of what was sent before it, and sends
  its thinking only while the request has the same in front of it. After a
  compaction, cleared tool results, a loaded tool or a rewound history, the
  thinking behind the change is left out, and what Claude thinks from then on
  is kept again.
- After a change of the model the whole history goes on. The API leaves out what
  the new model cannot read, and a model that comes back reads its own again.
- Should the API still refuse a thinking block, the request goes once more
  without thinking and the chat stays without it. A warning names the cause
  `thinking_replay_refused`.

Haiku 5.5 is left out: its price rises five times above 100,000 prompt tokens.
See [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking)
and [its prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks).

Existing supported Claude models now carry explicit context and output
metadata instead of inheriting the generic fallback. Sonnet 4.5 keeps its
documented 200,000-token default; the Models API reports a 1,000,000-token
maximum. Fable 5.1 cache reads are corrected to $0.25 per million tokens;
Fable 5 remains $1.00. See [Fable 5.1 pricing](https://platform.claude.com/docs/en/models/fable-5-1/overview).

Older retired model identifiers remain available for historical configuration
and cost interpretation, but are not added to the current Anthropic picker.
Check [Anthropic's model lifecycle](https://platform.claude.com/docs/en/about-claude/model-deprecations)
before reusing an old configuration.

Haiku 5.5 uses the pinned, dateless ID `claude-haiku-5-5`, with no separate
alias. This release adds support on the direct Anthropic API. Bedrock routing
for Haiku 5.5 is deferred to a separate change; Core does not register or route
it as a supported Bedrock model yet. OpenRouter, Google Cloud and Foundry
registration are also outside this direct-API release. Existing provider
behavior and default models remain unchanged.

Core requests adaptive thinking with `display: "summarized"`. All five effort
levels reach `output_config.effort`; `reasoningEffort: "none"` sends disabled
thinking with no effort override, using the API's medium default. Disabled
thinking is accepted only at high effort or below. Forced tool choices are
supported and produce a tool call without a thinking block. Sampling
parameters, Fast mode and Priority Tier are omitted. Assistant prefills become
user continuation requests. The thinking of earlier answers is not sent back.

The 100,000-token price boundary includes uncached input, cache reads and
cache writes. At or below it, 5-minute writes cost $0.125, 1-hour writes $0.20,
and reads $0.01 per million tokens. Above it, those rates are $0.625, $1.00,
and $0.05. Both Core calculators handle the two tiers. Core has no batch
execution or batch-pricing mode. The provider's batch discount is 50% on input
and output.

The newer tokenizer counts approximately 30% more tokens than Haiku 4.5 for
the same text. Local estimates use the same denser ratio as the other newer
Claude models; provider counts remain authoritative. No default model changes.
The token-estimation service and tool-use summary generator still select Haiku
4.5.

Sources: [overview](https://platform.claude.com/docs/en/models/haiku-5-5/overview),
[migration](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide),
[changes](https://platform.claude.com/docs/en/models/haiku-5-5/whats-new-haiku-5-5),
[effort](https://platform.claude.com/docs/en/build-with-claude/effort),
[thinking](https://platform.claude.com/docs/en/build-with-claude/thinking),
[pricing](https://platform.claude.com/docs/en/about-claude/pricing),
[Bedrock](https://platform.claude.com/docs/en/build-with-claude/claude-in-amazon-bedrock),
[AWS Haiku launch](https://aws.amazon.com/blogs/machine-learning/introducing-claude-haiku-5-5-on-aws/),
and [AWS Messages API](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html).
