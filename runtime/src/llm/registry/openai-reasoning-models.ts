/**
 * Verified reasoning models missing from the legacy registry snapshot.
 * Source: https://developers.openai.com/api/docs/models/<model>, 2026-09-06
 * (GPT-5.6 and GPT-6 Astra) and 2026-09-22 (GPT-6 Sol and GPT-6 Luna).
 * GPT-6 Sol and Luna also document `none`, which the turn pipeline sends on
 * the wire for them (omitting the field would run their `medium` default).
 * Astra and GPT-6.1 Sol take no `none`. GPT-5.6 now documents it (2026-09-29).
 * GPT-6.1 Terra documents and accepts `none` (2026-10-28).
 * GPT-6.3 Astra takes no `none` and runs `medium` by default (its model page
 * and the reasoning guide, 2026-12-23).
 * Desktop generates its matching rows from this module, not a second enum.
 */
const POSITIVE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORTS_WITH_NONE = ["none", ...POSITIVE_EFFORTS] as const;

/** Rows whose model page names `medium` as the default effort. */
const DEFAULTS_TO_MEDIUM: ReadonlySet<string> = new Set(["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6.1-terra"]);

/**
 * OpenAI's default model, chosen by the owner on 2026-11-20: the former
 * default gpt-5 shuts down on 2026-12-11. It is the first row below.
 */
export const OPENAI_DEFAULT_MODEL = "gpt-6.2-astra";

/**
 * The rows in the order a default is taken from them: the default first,
 * then the strongest tier to the lightest (the tiers in
 * agents/provider-selector-profiles.ts), the newer generation first within a
 * tier. A ChatGPT plan that does not offer the default gets the first row its
 * account lists (openai-chatgpt-default.ts), and Desktop shows the rows in
 * this order.
 */
export const OPENAI_REASONING_MODELS = [
  // The GPT-6.2 model pages publish the same limits. Codex Ultra uses
  // subagents. The highest single-model API effort is max.
  { model: OPENAI_DEFAULT_MODEL, label: "GPT-6.2 Astra", efforts: POSITIVE_EFFORTS },
  // /api/docs/models/gpt-6.3-astra (2026-12-23): the limits below, audio input
  // that Core does not send, Fast mode but no Ultrafast and no pro mode.
  { model: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: POSITIVE_EFFORTS },
  { model: "gpt-6-astra", label: "GPT-6 Astra", efforts: POSITIVE_EFFORTS },
  { model: "gpt-5.6-sol", label: "GPT-5.6 Sol", efforts: EFFORTS_WITH_NONE },
  { model: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: POSITIVE_EFFORTS },
  // /api/docs/models/gpt-6.1-sol independently verifies the limits below
  // (2026-09-29); live Responses verifies low..max and rejects none/minimal.
  { model: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: POSITIVE_EFFORTS },
  // /api/docs/models/gpt-6.1-terra verifies the limits below and none..max
  // with a medium default (2026-10-28); live Responses accepts all six
  // efforts, runs medium when the effort is omitted, and rejects minimal.
  { model: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: EFFORTS_WITH_NONE },
  { model: "gpt-6-sol", label: "GPT-6 Sol", efforts: EFFORTS_WITH_NONE },
  { model: "gpt-5.6-terra", label: "GPT-5.6 Terra", efforts: EFFORTS_WITH_NONE },
  { model: "gpt-6-luna", label: "GPT-6 Luna", efforts: EFFORTS_WITH_NONE },
  { model: "gpt-5.6-luna", label: "GPT-5.6 Luna", efforts: EFFORTS_WITH_NONE },
].map(({ model, label, efforts }) => ({
  model,
  label,
  contextWindow: 1_050_000,
  maxOutputTokens: 128_000,
  efforts,
  ...(DEFAULTS_TO_MEDIUM.has(model) ? { defaultEffort: "medium" as const } : {}),
  vision: true,
  chatgpt: true,
}));

export function isVerifiedOpenAiReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^openai[/:]/, "");
  return OPENAI_REASONING_MODELS.some((entry) => entry.model === normalized);
}

const OPENAI_REASONING_FAMILY =
  /(?:^|[/:])(?:gpt-5|o1|o3|o4|codex|chatgpt-5)(?:$|[-_.:])/i;

/**
 * OpenAI's reasoning family: the verified rows above plus the GPT-5, o1, o3,
 * o4, Codex and chatgpt-5 families. Capability gating, the effort resolver
 * and the Responses wire all read this one definition.
 */
export function isOpenAiReasoningFamilyModel(model: string): boolean {
  return (
    isVerifiedOpenAiReasoningModel(model) ||
    OPENAI_REASONING_FAMILY.test(model.trim())
  );
}

/**
 * Models whose model page documents `reasoning.effort` none as the default
 * (developers.openai.com, 2026-09-22). A request that omits the effort runs
 * these without reasoning; every other reasoning model defaults to a
 * reasoning tier or has no `none` at all.
 */
const OPENAI_MODELS_DEFAULTING_TO_NO_REASONING = Object.freeze([
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
]);

/** The model itself or one of its dated snapshots, never a sibling like `-pro`. */
function isModelOrDatedSnapshot(candidate: string, model: string): boolean {
  return (
    candidate === model ||
    (candidate.startsWith(`${model}-`) &&
      /^\d{4}-\d{2}-\d{2}$/u.test(candidate.slice(model.length + 1)))
  );
}

export function openAiModelDefaultsToNoReasoning(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^openai[/:]/, "");
  return OPENAI_MODELS_DEFAULTING_TO_NO_REASONING.some((entry) =>
    isModelOrDatedSnapshot(normalized, entry)
  );
}

/**
 * OpenAI's reasoning models take `temperature` only when the effective
 * reasoning effort is `none` (developers.openai.com: GPT-5.4 parameter
 * compatibility and the GPT-6 migration notes); gpt-6-luna answers anything
 * else with 400 "Unsupported parameter: 'temperature' is not supported with
 * this model". An omitted effort runs the model's documented default, which
 * is `none` only for GPT-5.1, 5.2 and the 5.4 line. A caller's temperature
 * (MCP sampling, a programmatic provider default) is dropped otherwise, on
 * the Responses and the Chat Completions wire alike.
 */
export function openAiAcceptsSamplingTemperature(
  model: string,
  reasoningEffort: string | undefined,
): boolean {
  if (!isOpenAiReasoningFamilyModel(model)) return true;
  return reasoningEffort === undefined
    ? openAiModelDefaultsToNoReasoning(model)
    : reasoningEffort === "none";
}

/**
 * GPT-5.6 and later (the verified rows above and their dated snapshots) route
 * the prompt cache themselves, and `prompt_cache_key` only separates cache
 * scopes: a request reads no entry that a request with another key, or with
 * no key, wrote (developers.openai.com prompt-caching guide, and a gpt-6-luna
 * probe through the oa recorder, 2026-10-20). A key per conversation
 * therefore keeps every session from reading the prefix the previous session
 * of the same user wrote.
 */
export function openAiModelScopesPromptCacheByKey(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^openai[/:]/, "");
  return OPENAI_REASONING_MODELS.some((entry) =>
    isModelOrDatedSnapshot(normalized, entry.model)
  );
}

/**
 * Chat Completions rejects function tools on GPT-6 Sol, GPT-6 Luna and
 * GPT-6.1 Terra unless `reasoning_effort` is `none` (their default is
 * medium), and never accepts them on GPT-6 Astra (Using GPT-6 guide,
 * 2026-09-22; live: "Function tools with reasoning_effort are not supported
 * for gpt-6-sol in /v1/chat/completions"). The Responses API takes them at
 * every effort.
 */
export function openAiChatCompletionsRejectsFunctionTools(
  model: string,
  reasoningEffort: string | undefined,
): boolean {
  const normalized = model.trim().toLowerCase().replace(/^openai[/:]/, "");
  // GPT-6.1 Sol never accepts function tools on Chat Completions, including
  // when the effort is omitted (official guide and live 400, 2026-09-29).
  // The GPT-6.2 migration guide requires Responses for tool calling too, and
  // the reasoning guide (2026-12-23) names it for all function calling.
  if (normalized === "gpt-6-astra" || normalized === "gpt-6.1-sol" || normalized === "gpt-6.2-astra" ||
      normalized === "gpt-6.2-sol" || normalized === "gpt-6.3-astra") return true;
  // The guide says Terra's tool calls need Responses. The live API
  // (2026-10-28) answers 400 when the effort is omitted or is not none
  // ("use /v1/responses or set reasoning_effort to 'none'") and returns the
  // tool call at none: the same contract as GPT-6 Sol and Luna.
  if (normalized === "gpt-6-sol" || normalized === "gpt-6-luna" || normalized === "gpt-6.1-terra") {
    return reasoningEffort !== "none";
  }
  return false;
}

/**
 * GPT-6.3 Astra takes the effort `max` on the Responses API. Chat Completions
 * may answer 400 (`unsupported_value`) to it (reasoning guide, 2026-12-23).
 */
export function openAiChatCompletionsRejectsEffort(model: string, reasoningEffort: string | undefined): boolean {
  return reasoningEffort === "max" &&
    isModelOrDatedSnapshot(model.trim().toLowerCase().replace(/^openai[/:]/, ""), "gpt-6.3-astra");
}
