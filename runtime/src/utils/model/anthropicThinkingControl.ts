/**
 * Which thinking control each Claude generation accepts on the Messages
 * API, and which of them take `output_config.effort`. Every row below was
 * probed live on 2026-09-11 and agrees with platform.claude.com (models
 * overview, effort, extended thinking):
 *
 * - `always_on`: the Fable / Mythos 5 family, Opus 5.5, Opus 5.6 and
 *   Sonnet 5.6. `disabled` and `enabled` + `budget_tokens` return 400; depth
 *   is the effort parameter's job. Opus 5.5 joined from the platform.claude.com
 *   docs of 2026-09-22 (thinking troubleshooting table, Opus 5.5 migration
 *   guide), Opus 5.6 and Sonnet 5.6 from those of 2026-12-23 (thinking
 *   configuration reference), none of them from a live probe.
 * - `adaptive`: Opus 5, Sonnet 5, Opus 4.8, Opus 4.7, Opus 4.6, Sonnet 4.6.
 *   `thinking: {type: "adaptive"}` turns thinking on and effort steers it.
 *   Opus 5, Sonnet 5, Opus 4.8 and Opus 4.7 return 400 for `enabled` +
 *   `budget_tokens`; 4.6 still accepts both.
 * - `budget`: Opus 4.5, Sonnet 4.5, Haiku 4.5 and everything older.
 *   `thinking: {type: "enabled", budget_tokens}`; `adaptive` returns 400.
 *
 * Effort is accepted on the always-on and adaptive families and on Opus
 * 4.5; Sonnet 4.5 and Haiku 4.5 answer "This model does not support the
 * effort parameter". Sampling parameters are gone from the always-on
 * family and from Opus 5, Sonnet 5, Opus 4.8 and Opus 4.7 (`temperature`
 * is "deprecated for this model", 400); the 4.6 generation and older still
 * take them. Kept dependency-free like alwaysOnThinking.ts so the wire
 * layer can import it.
 */
import { isAlwaysOnThinkingAnthropicModel } from "./alwaysOnThinking.js";
import {
  CLAUDE_FABLE_5_2,
  CLAUDE_HAIKU_5_5,
  CLAUDE_OPUS_5_5,
  CLAUDE_OPUS_5_6,
  CLAUDE_SONNET_5_5,
  CLAUDE_SONNET_5_6,
  isClaudeModel,
  parseClaudeModelId,
} from "./claudeModelId.js";

export type AnthropicThinkingControl = "always_on" | "adaptive" | "budget";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

// Sonnet 5.5 (official migration guide, 2026-09-29) thinks by default,
// rejects forced tools even at its lowest `between_tools` setting, and
// accepts no manual budget or disabled thinking. Do not infer this from
// the broader Sonnet 5 family: the older model has a different contract.
export function anthropicSupportsBetweenToolsThinking(model: string): boolean {
  return isClaudeModel(model, CLAUDE_SONNET_5_5);
}

// Haiku 5.5 is adaptive by default, but accepts disabled thinking at
// low/medium/high and forced tools at every effort (2026-10-07 docs).
export function isHaiku55(model: string): boolean {
  return isClaudeModel(model, CLAUDE_HAIKU_5_5);
}

const SUMMARIZED_THINKING_MODELS: ReadonlySet<string> = new Set([
  CLAUDE_FABLE_5_2,
  CLAUDE_OPUS_5_6,
  CLAUDE_SONNET_5_6,
  CLAUDE_SONNET_5_5,
  CLAUDE_HAIKU_5_5,
]);

// These models put what they say between two tool calls into `thinking`
// blocks, and leave the text of those blocks empty unless the request asks
// for summaries (thinking configuration reference, 2026-12-23).
export function anthropicAsksForThinkingSummaries(model: string): boolean {
  return SUMMARIZED_THINKING_MODELS.has(parseClaudeModelId(model)?.canonical ?? "");
}

// Claude 4.6 and later answer 400 to a request that ends with an assistant
// message (thinking configuration reference, "Other request fields"). They
// are the models that think adaptively or always.
export function anthropicRejectsPrefill(model: string): boolean {
  return anthropicThinkingControl(model) !== "budget";
}

function familySpelling(model: string): string {
  // Older AgenC builds wrote Bedrock ids as "anthropic.agenc-<model>"; AWS
  // spells the segment "anthropic.claude-<model>". Read both.
  return model.toLowerCase().replaceAll("anthropic.agenc-", "anthropic.claude-");
}

export function anthropicThinkingControl(
  model: string,
): AnthropicThinkingControl {
  if (isAlwaysOnThinkingAnthropicModel(model)) return "always_on";
  if (isHaiku55(model)) return "adaptive";
  const spelled = familySpelling(model);
  if (
    /(?:opus|sonnet)-5(?!\d)/.test(spelled) ||
    /opus-4[.-][678](?!\d)/.test(spelled) ||
    /sonnet-4[.-]6(?!\d)/.test(spelled)
  ) {
    return "adaptive";
  }
  return "budget";
}

export function anthropicAcceptsSamplingParameters(model: string): boolean {
  if (isAlwaysOnThinkingAnthropicModel(model) || isHaiku55(model)) return false;
  const spelled = familySpelling(model);
  return !(
    /(?:opus|sonnet)-5(?!\d)/.test(spelled) ||
    /opus-4[.-][78](?!\d)/.test(spelled)
  );
}

// Verified 2026-09-21 against https://platform.claude.com/docs/en/build-with-claude/effort.
// Field support alone does not establish which tiers a generation accepts.
const ANTHROPIC_EFFORT_CONTRACTS: readonly {
  pattern: RegExp;
  levels: readonly AnthropicEffort[];
}[] = [
  { pattern: /(?:fable|mythos)-5(?:[.-][12])?(?:$|-\d{8}$|-v\d)/, levels: ["low", "medium", "high", "xhigh", "max"] },
  { pattern: /(?:(?:opus|sonnet)-5|opus-4[.-][78])(?:$|-\d{8}$|-v\d)/, levels: ["low", "medium", "high", "xhigh", "max"] },
  { pattern: /(?:(?:opus|sonnet)-4[.-]6|mythos-preview)(?:$|-\d{8}$|-v\d)/, levels: ["low", "medium", "high", "max"] },
  { pattern: /opus-4[.-]5(?:$|-\d{8}$|-v\d)/, levels: ["low", "medium", "high"] },
];

// The minors 5.5 (effort doc, 2026-09-22) and 5.6 (2026-12-23) take all five
// levels. They are matched by exact identity, ahead of the patterns above, so
// no Opus 5 row can claim them and they can claim no other id.
const ALL_EFFORT_LEVELS: readonly AnthropicEffort[] = ["low", "medium", "high", "xhigh", "max"];
const ALL_EFFORT_MODELS: ReadonlySet<string> = new Set([
  CLAUDE_OPUS_5_6,
  CLAUDE_SONNET_5_6,
  CLAUDE_OPUS_5_5,
  CLAUDE_SONNET_5_5,
  CLAUDE_HAIKU_5_5,
]);

export function anthropicEffortLevels(model: string): readonly AnthropicEffort[] {
  if (ALL_EFFORT_MODELS.has(parseClaudeModelId(model)?.canonical ?? "")) return ALL_EFFORT_LEVELS;
  return ANTHROPIC_EFFORT_CONTRACTS.find(row => row.pattern.test(familySpelling(model)))?.levels ?? [];
}

export function anthropicAcceptsEffort(model: string): boolean {
  if (anthropicThinkingControl(model) !== "budget") return true;
  return /opus-4[.-]5(?!\d)/.test(familySpelling(model));
}

/** The API's effort ladder; `minimal` rounds up to `low`, `none` sends nothing. */
export function anthropicEffort(
  effort: string | undefined,
): AnthropicEffort | undefined {
  switch (effort) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

const ANTHROPIC_MIN_MANUAL_BUDGET_TOKENS = 1024;

export function anthropicManualBudgetTokens(
  effort: string | undefined,
  maxTokens: number,
): number {
  const requested = effort === "high" || effort === "xhigh" ? 4096 : 2048;
  const budget = Math.min(requested, maxTokens - 1);
  if (budget < ANTHROPIC_MIN_MANUAL_BUDGET_TOKENS) {
    throw new Error(
      `Anthropic manual thinking requires budget_tokens >= ${ANTHROPIC_MIN_MANUAL_BUDGET_TOKENS} and below max_tokens (${maxTokens})`,
    );
  }
  return budget;
}
