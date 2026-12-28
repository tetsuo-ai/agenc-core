/**
 * GitHub Copilot's models. The names and the retirement dates are the ones of
 * GitHub's supported models page (read 2026-12-25), which gives no ids: the
 * ids come from models.dev (`github-copilot`, 2026-12-25). Which of them an
 * account can use depends on its plan.
 * https://docs.github.com/en/copilot/reference/ai-models/supported-models
 */
import type { RegisteredModelCatalogEntry } from "./model-catalog.js";

export const GITHUB_COPILOT_MODEL_IDS = Object.freeze([
  "gpt-6.2-sol",
  "gpt-5.3-codex",
  "gpt-5.4-nano",
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "claude-fable-5.1",
  "claude-fable-5.2",
  "claude-haiku-5.5",
  "claude-opus-5.5",
  "claude-opus-5.6",
  "claude-sonnet-5",
  "claude-sonnet-5.5",
  "claude-sonnet-5.6",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-helium",
  "mai-code-2",
  "mai-code-2-flash",
  "kimi-k3.1-pro",
  "grok-4.5",
  "grok-4.7",
] as const);

type CopilotModelId = typeof GITHUB_COPILOT_MODEL_IDS[number];

/**
 * The page's retirement table: the day each model left Copilot and the model
 * to take instead, the latest one of the same line. GPT-5.4 and GPT-5.5 went
 * on as Sol and the minis as Terra, as in OpenAI's own deprecations. Google
 * answers Argon with Carbon, and Helium is the current small, fast Gemini.
 */
const RETIRED: readonly (readonly [model: string, retiresOn: string, replacedBy: CopilotModelId])[] = [
  ["claude-sonnet-4.6", "2026-09-01", "claude-sonnet-5.6"],
  ["claude-opus-4.7", "2026-10-02", "claude-opus-5.6"],
  ["gemini-3.5-flash", "2026-10-02", "gemini-helium"],
  ["gemini-3.6-flash", "2026-10-02", "gemini-helium"],
  ["kimi-k2.7-code", "2026-10-02", "kimi-k3.1-pro"],
  ["gemini-3.7-flash", "2026-10-19", "gemini-helium"],
  ["gpt-5-mini", "2026-10-19", "gpt-6.1-terra"],
  ["gpt-5.4", "2026-10-19", "gpt-6.2-sol"],
  ["gpt-5.4-mini", "2026-10-19", "gpt-6.1-terra"],
  ["gpt-5.5", "2026-10-19", "gpt-6.2-sol"],
  ["claude-opus-4.8", "2026-11-16", "claude-opus-5.6"],
  ["claude-opus-5", "2026-11-16", "claude-opus-5.6"],
  ["gpt-5.6-terra", "2026-11-16", "gpt-6.1-terra"],
  ["claude-fable-5", "2026-12-14", "claude-fable-5.2"],
  ["claude-haiku-4.5", "2026-12-14", "claude-haiku-5.5"],
  ["gemini-3.8-flash", "2026-12-14", "gemini-helium"],
  ["gemini-4-argon", "2026-12-14", "gemini-4-carbon"],
  ["grok-4.6", "2026-12-14", "grok-4.7"],
  ["kimi-k3", "2026-12-18", "kimi-k3.1-pro"],
  ["mai-code-1.1-flash", "2026-12-18", "mai-code-2-flash"],
];

/**
 * Date-only rows, found by the exact-id retirement lookup and by no list: a
 * saved or typed choice of one is answered with its date and its replacement
 * before anything is sent (model-retirement.ts).
 */
export const GITHUB_COPILOT_RETIRED_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze(
  RETIRED.map(([model, retiresOn, replacedBy], index) => Object.freeze({
    provider: "github",
    model,
    displayName: model,
    inputModalities: Object.freeze(["text"] as const),
    supportsToolUse: true,
    supportsParallelToolCalls: false,
    supportsStructuredOutput: false,
    supportsSearchTool: false,
    supportsVerbosity: false,
    webSearchToolType: "none" as const,
    supportsReasoningSummaries: false,
    defaultReasoningSummary: "none" as const,
    supportedReasoningLevels: Object.freeze([]),
    additionalSpeedTiers: Object.freeze([]),
    priority: 400 + index,
    visibility: "none" as const,
    retiresOn,
    replacedBy,
  })),
);
