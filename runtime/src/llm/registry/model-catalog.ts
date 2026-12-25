import { KIMI_CHAT_MODEL_SPECS } from "./kimi-models.js";
/**
 * Model catalog for AgenC's provider-neutral registry.
 *
 * Design notes:
 *   - AgenC keeps full prompt text in the prompt layer. This catalog carries
 *     only the per-model personality template surface needed to splice the
 *     current prompt into model-specific instructions.
 */

import {
  BASE_INSTRUCTIONS_PLACEHOLDER,
  PERSONALITY_PLACEHOLDER,
  type ModelMessages,
} from "../../context/personality-spec-instructions.js";
import type { ReasoningEffort, ReasoningSummary } from "../../session/turn-context.js";
import { normalizeProviderIdentity } from "../../provider-identity.js";
import { oneShotFastModeActive } from "../../one-shot-fast-mode.js";
import { MISTRAL_MODEL_CATALOG, MISTRAL_RETIRING_VERSION_CATALOG, resolveMistralChatModel } from "./mistral-models.js";
import { BEDROCK_CONVERSE_MODELS } from "./bedrock-converse-models.js";
import { VENICE_MODELS, veniceCatalogEntry } from "./venice-models.js";
import { ABLITERATION_MODELS, abliterationCatalogEntry } from "./abliteration-models.js";
import { GROQ_MODELS } from "./groq-models.js";
import { OLLAMA_CLOUD_MODELS, ollamaCloudCatalogEntry } from "./ollama-cloud-models.js";
import {
  PUBLISHED_CATALOG_PROVIDERS,
  publishedModelCatalogEntry,
} from "./published-model-catalog.js";
import { NVIDIA_CURRENT_MODEL_CATALOG, NVIDIA_ENDED_MODEL_CATALOG } from "./nvidia-current-models.js";
import { OPENAI_CURRENT_MODEL_CATALOG, OPENAI_SHUT_DOWN_SNAPSHOT_CATALOG, openAiModelIsSnapshotOf } from "./openai-current-models.js";
import { OPENAI_REASONING_MODELS } from "./openai-reasoning-models.js";
import { OPENROUTER_MODELS, openRouterCatalogEntry } from "./openrouter-models.js";
import { OPENROUTER_MODEL_IDS } from "./openrouter-model-ids.js";
import { OPENROUTER_RETIRED_MODEL_CATALOG } from "./openrouter-retired-models.js";
import { GITHUB_COPILOT_RETIRED_MODEL_CATALOG } from "./github-copilot-models.js";
import { frozenLazyArray } from "./catalog-array.js";
import { DEEPSEEK_MODELS, DEEPSEEK_MODEL_ALIASES } from "./deepseek-api.js";
import { QWEN_FLASH_NEXT_MODEL } from "./qwen-flash-next.js";
import { QWEN_CODER_30B_MODEL } from "./qwen-coder-30b.js";
import { QWEN_CURRENT_MODEL_CATALOG } from "./qwen-current-models.js";
import { QWEN_TOKEN_PLAN_HOSTED_CATALOG, QWEN_TOKEN_PLAN_PREVIEW_CATALOG, QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS, QWEN_TOKEN_PLAN_QWEN4_MAX_CATALOG } from "./qwen-token-plan-models.js";
import { AGENC_DEEPSEEK_MODELS, AGENC_DEEPSEEK_REASONING_LEVELS } from "./agenc-deepseek.js";
import {
  GEMINI_THINKING_MODELS,
  resolveGeminiThinkingModel,
} from "./gemini-thinking-models.js";
import { parseClaudeModelId } from "../../utils/model/claudeModelId.js";
import { isAlwaysOnThinkingAnthropicModel } from "../../utils/model/alwaysOnThinking.js";
import { anthropicSupportsBetweenToolsThinking } from "../../utils/model/anthropicThinkingControl.js";

export type ModelInputModality = "text" | "image" | "audio";
export type ModelWebSearchToolType = "none" | "text" | "text_and_image";

export interface RegisteredModelCatalogEntry {
  readonly provider: string;
  readonly model: string;
  readonly displayName: string;
  readonly contextWindow?: number;
  readonly maxContextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputTokensUpperLimit?: number;
  readonly maxOutputTokensCappedDefault?: boolean;
  readonly inputModalities: readonly ModelInputModality[];
  readonly supportsToolUse: boolean;
  /**
   * The model thinks (returns reasoning) whether or not its effort can be
   * chosen. Rows that leave it out fall back to the provider's own rule.
   */
  readonly supportsThinking?: boolean;
  readonly isFree?: boolean;
  /** The provider has announced this model's retirement (YYYY-MM-DD). */
  readonly retiresOn?: string;
  /** The model the provider names to take instead of a retired one. */
  readonly replacedBy?: string;
  readonly supportsParallelToolCalls: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly supportsStructuredOutputWithTools?: boolean;
  readonly supportsSearchTool: boolean;
  readonly supportsVerbosity: boolean;
  readonly modelMessages?: ModelMessages;
  readonly webSearchToolType: ModelWebSearchToolType;
  readonly supportsReasoningSummaries: boolean;
  readonly defaultReasoningSummary: ReasoningSummary;
  readonly supportedReasoningLevels: readonly ReasoningEffort[];
  readonly defaultReasoningLevel?: ReasoningEffort;
  readonly additionalSpeedTiers: readonly string[];
  readonly priority: number;
  readonly visibility: "list" | "hide" | "none";
}

export interface ModelCatalogMetadata {
  readonly contextWindow?: number;
  readonly maxContextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputTokensUpperLimit?: number;
  readonly maxOutputTokensCappedDefault?: boolean;
}

export interface ModelCapabilityHints {
  readonly supportsToolUse?: boolean;
  readonly supportsImageInput?: boolean;
  readonly supportsStructuredOutput?: boolean;
  readonly supportsStructuredOutputWithTools?: boolean;
  readonly supportsProviderNativeWebSearch?: boolean;
  readonly acceptsImageHistory?: boolean;
  readonly acceptsReasoningEffort?: boolean;
}

const OPENAI_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
] as const satisfies readonly ReasoningEffort[]);
// GPT-5 predates the xhigh tier: the Responses API answers "'xhigh' is not
// supported with the 'gpt-5' model. Supported values are: 'minimal', 'low',
// 'medium', 'high'" (probed 2026-09-11; developers.openai.com/api/docs/models/gpt-5).
const OPENAI_GPT5_REASONING_LEVELS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
] as const satisfies readonly ReasoningEffort[]);
const TEXT_IMAGE_MODALITIES = Object.freeze([
  "text",
  "image",
] as const satisfies readonly ModelInputModality[]);
const TEXT_MODALITIES = Object.freeze(
  ["text"] as const satisfies readonly ModelInputModality[],
);
const FAST_SPEED_TIER = Object.freeze(["fast"] as const);
const NO_ADDITIONAL_SPEED_TIERS = Object.freeze([] as const);
const NO_REASONING_LEVELS = Object.freeze(
  [] as const satisfies readonly ReasoningEffort[],
);
const META_REASONING_LEVELS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const satisfies readonly ReasoningEffort[]);
// Muse Spark 1.3 adds a distinct tier above xhigh. Do not extend older models.
const META_SPARK_13_REASONING_LEVELS = Object.freeze([
  ...META_REASONING_LEVELS,
  "max",
] as const satisfies readonly ReasoningEffort[]);
// Muse Wonder takes every level from minimal to max and rejects none.
// https://dev.meta.ai/docs/reasoning
const META_WONDER_REASONING_LEVELS = META_SPARK_13_REASONING_LEVELS;
const QWEN_38_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "xhigh",
] as const satisfies readonly ReasoningEffort[]);
// Qwen3.8 Max and Flash also take `none`, which turns thinking off
// (reasoning_effort none = enable_thinking false; live on the Token Plan,
// 2026-10-31). The thinking-only 2.4T and the 27B keep the three levels.
const QWEN_38_MAX_FLASH_REASONING_LEVELS = Object.freeze([
  "none",
  ...QWEN_38_REASONING_LEVELS,
] as const satisfies readonly ReasoningEffort[]);
const CEREBRAS_QWEN_GEMMA_REASONING_LEVELS = Object.freeze([
  "none",
  "low",
  "medium",
  "high",
] as const satisfies readonly ReasoningEffort[]);
const CEREBRAS_INKLING_REASONING_LEVELS = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[]);
const CEREBRAS_GPT_OSS_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
] as const satisfies readonly ReasoningEffort[]);
const ZAI_GLM_53_REASONING_LEVELS = Object.freeze([
  "low",
  "high",
  "max",
] as const satisfies readonly ReasoningEffort[]);
const ZAI_PROVIDER_IDS = Object.freeze([
  "zai",
  "zai-coding-plan",
] as const);
const KIMI_K3_REASONING_LEVELS = Object.freeze([
  "low",
  "high",
  "max",
] as const satisfies readonly ReasoningEffort[]);


interface ZaiChatModelSpec {
  readonly model: string;
  readonly displayName: string;
  readonly vision: boolean;
  readonly payGoOnly?: boolean;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningLevels?: readonly ReasoningEffort[];
  readonly defaultReasoningLevel?: ReasoningEffort;
  readonly priority: number;
}

const ZAI_CHAT_MODELS: readonly ZaiChatModelSpec[] = Object.freeze([
  {
    model: "glm-5.3",
    displayName: "GLM-5.3",
    vision: false,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    priority: 0,
  },
  // docs.z.ai/guides/llm/glm-5.4.md, pricing.md and thinking-mode.md, read
  // 2026-12-25: on the API and in every Coding Plan, always thinking, at max
  // when no effort is sent. The three effort names are from models.dev.
  {
    model: "glm-5.4",
    displayName: "GLM-5.4",
    vision: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    priority: 1,
  },
  {
    model: "glm-5.3-flash",
    displayName: "GLM-5.3 Flash",
    vision: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    priority: 2,
  },
  {
    model: "glm-5.3-flashx",
    displayName: "GLM-5.3 FlashX",
    vision: true,
    payGoOnly: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    priority: 3,
  },
  // Older canonical PAYG deployments remain in the live model list. Coding Plan
  // aliases instead route to 5.3/5.3-Flash; do not advertise the old metadata there.
  // Sources: docs.z.ai/guides/llm/glm-4.5 through glm-5.2 (2026-09-29).
  // Rounded 128K/200K contexts and 96K outputs have no exact hosted integer;
  // leave those fields absent rather than infer decimal or binary ceilings.
  {
    model: "glm-5.2",
    displayName: "GLM-5.2",
    vision: false,
    payGoOnly: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoningLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultReasoningLevel: "max",
    priority: 4,
  },
  {
    model: "glm-5.1",
    displayName: "GLM-5.1",
    vision: false,
    payGoOnly: true,
    maxOutputTokens: 131_072,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 5,
  },
  {
    model: "glm-5-turbo",
    displayName: "GLM-5 Turbo",
    vision: false,
    payGoOnly: true,
    maxOutputTokens: 131_072,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 6,
  },
  {
    model: "glm-5",
    displayName: "GLM-5",
    vision: false,
    payGoOnly: true,
    maxOutputTokens: 131_072,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 7,
  },
  {
    model: "glm-4.7",
    displayName: "GLM-4.7",
    vision: false,
    payGoOnly: true,
    maxOutputTokens: 131_072,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 8,
  },
  {
    model: "glm-4.6",
    displayName: "GLM-4.6",
    vision: false,
    payGoOnly: true,
    maxOutputTokens: 131_072,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 9,
  },
  {
    model: "glm-4.5",
    displayName: "GLM-4.5",
    vision: false,
    payGoOnly: true,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 10,
  },
  {
    model: "glm-4.5-air",
    displayName: "GLM-4.5 Air",
    vision: false,
    payGoOnly: true,
    reasoningLevels: NO_REASONING_LEVELS,
    priority: 11,
  },
] as const satisfies readonly ZaiChatModelSpec[]);

interface MinimaxChatModelSpec {
  readonly model: string;
  readonly displayName: string;
  readonly contextWindow: number;
  readonly vision: boolean;
  /** Only MiniMax-M3 exposes the `thinking` switch; every other model always thinks. */
  readonly thinkingSwitch: boolean;
  /** The most one answer may have. Absent: 204,800, the limit of every M2 model. */
  readonly maxOutputTokensUpperLimit?: number;
  /** Effort levels of a model that always thinks. */
  readonly reasoningLevels?: readonly ReasoningEffort[];
  readonly priority: number;
}

/**
 * MiniMax-M3's `thinking` control on the OpenAI-compatible route has two
 * positions, `disabled` and `adaptive` (adaptive when the field is omitted).
 * The effort dial spells them `low` and `high`; there is no depth between.
 */
const MINIMAX_M3_REASONING_LEVELS = Object.freeze([
  "low",
  "high",
] as const satisfies readonly ReasoningEffort[]);

/** M4 and M3.1 Flash always think and run at max when no effort is sent. */
const MINIMAX_ALWAYS_THINKING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[]);

const MINIMAX_MAX_OUTPUT_TOKENS = 131_072;

/**
 * The chat models MiniMax documents for its OpenAI-compatible route
 * (platform.minimax.io, 2026-09-11). M3 takes image input and has the
 * thinking switch; the M2 generations are text-only and always think.
 *
 * M4, M4 Highspeed and M3.1 Flash: docs/guides/text-models-matrix.md,
 * docs/api-reference/text-anthropic-api.md and docs/pricing/overview.md, read
 * 2026-12-25. Images, tools with `tool_choice` auto only, thinking always on
 * (switching it off is refused), five efforts. The pages round the limits to
 * 1M, 128K, 256K and 512K; the exact numbers are from models.dev.
 */
const MINIMAX_CHAT_MODELS: readonly MinimaxChatModelSpec[] = Object.freeze([
  {
    model: "MiniMax-M3",
    displayName: "MiniMax M3",
    contextWindow: 1_000_000,
    vision: true,
    thinkingSwitch: true,
    maxOutputTokensUpperLimit: 524_288,
    priority: 0,
  },
  {
    model: "MiniMax-M4",
    displayName: "MiniMax M4",
    contextWindow: 1_000_000,
    vision: true,
    thinkingSwitch: false,
    maxOutputTokensUpperLimit: 262_144,
    reasoningLevels: MINIMAX_ALWAYS_THINKING_LEVELS,
    priority: 1,
  },
  {
    model: "MiniMax-M4-Highspeed",
    displayName: "MiniMax M4 Highspeed",
    contextWindow: 1_000_000,
    vision: true,
    thinkingSwitch: false,
    maxOutputTokensUpperLimit: 262_144,
    reasoningLevels: MINIMAX_ALWAYS_THINKING_LEVELS,
    priority: 2,
  },
  {
    model: "MiniMax-M3.1-Flash",
    displayName: "MiniMax M3.1 Flash",
    contextWindow: 1_000_000,
    vision: true,
    thinkingSwitch: false,
    maxOutputTokensUpperLimit: 524_288,
    reasoningLevels: MINIMAX_ALWAYS_THINKING_LEVELS,
    priority: 3,
  },
  {
    model: "MiniMax-M2.7",
    displayName: "MiniMax M2.7",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 4,
  },
  {
    model: "MiniMax-M2.7-highspeed",
    displayName: "MiniMax M2.7 Highspeed",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 5,
  },
  {
    model: "MiniMax-M2.5",
    displayName: "MiniMax M2.5",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 6,
  },
  {
    model: "MiniMax-M2.5-highspeed",
    displayName: "MiniMax M2.5 Highspeed",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 7,
  },
  {
    model: "MiniMax-M2.1",
    displayName: "MiniMax M2.1",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 8,
  },
  {
    model: "MiniMax-M2.1-highspeed",
    displayName: "MiniMax M2.1 Highspeed",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 9,
  },
  {
    model: "MiniMax-M2",
    displayName: "MiniMax M2",
    contextWindow: 204_800,
    vision: false,
    thinkingSwitch: false,
    priority: 10,
  },
] as const satisfies readonly MinimaxChatModelSpec[]);

const QWEN_CLOUD_PROVIDER_IDS = Object.freeze([
  "qwen",
  "qwen-token-plan",
] as const);

interface QwenCloudChatModelSpec {
  readonly model: string;
  readonly displayName: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly vision: boolean;
  readonly payGoOnly?: boolean;
  readonly priority: number;
}

const QWEN_CLOUD_CHAT_MODELS = Object.freeze([
  {
    model: "qwen3.8-max",
    displayName: "Qwen3.8 Max",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    priority: 0,
  },
  {
    model: "qwen3.8-flash",
    displayName: "Qwen3.8 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    priority: 1,
  },
  {
    model: "qwen3.7-max",
    displayName: "Qwen3.7 Max",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: false,
    priority: 2,
  },
  {
    model: "qwen3.7-plus",
    displayName: "Qwen3.7 Plus",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    priority: 3,
  },
  {
    model: "qwen3.7-flash",
    displayName: "Qwen3.7 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    payGoOnly: true,
    priority: 4,
  },
  {
    model: "qwen3.6-plus",
    displayName: "Qwen3.6 Plus",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    payGoOnly: true,
    priority: 5,
  },
  {
    model: "qwen3.6-flash",
    displayName: "Qwen3.6 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    priority: 6,
  },
  {
    model: "qwen3-coder-plus",
    displayName: "Qwen3 Coder Plus",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    vision: false,
    payGoOnly: true,
    priority: 7,
  },
  {
    model: "qwen3-coder-next",
    displayName: "Qwen3 Coder Next",
    contextWindow: 262_144,
    maxOutputTokens: 65_536,
    vision: false,
    payGoOnly: true,
    priority: 8,
  },
  {
    model: "qwen3.8-27b",
    displayName: "Qwen3.8 27B",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    payGoOnly: true,
    priority: 9,
  },
  {
    model: "qwen3.8-2.4t-a95b",
    displayName: "Qwen3.8 2.4T A95B",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: false,
    payGoOnly: true,
    priority: 10,
  },
  {
    model: "qwen3.8-omni-flash",
    displayName: "Qwen3.8 Omni Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    vision: true,
    payGoOnly: true,
    priority: 11,
  },
] as const satisfies readonly QwenCloudChatModelSpec[]);

function qwenCloudCatalogEntries(): readonly RegisteredModelCatalogEntry[] {
  return QWEN_CLOUD_PROVIDER_IDS.flatMap((provider) =>
    QWEN_CLOUD_CHAT_MODELS
      // Token Plan has an exact, smaller allowlist than Pay-As-You-Go.
      .filter(
        (model) =>
          provider === "qwen" ||
          !("payGoOnly" in model) ||
          model.payGoOnly !== true,
      )
      .map((model) => {
        const supportsReasoningEffort = /^qwen3\.8-(?:max|flash|omni-flash|27b|2\.4t-a95b)$/i.test(
          model.model,
        );
        return Object.freeze({
          provider,
          model: model.model,
          displayName: model.displayName,
          contextWindow: model.contextWindow,
          maxContextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          inputModalities: model.vision
            ? TEXT_IMAGE_MODALITIES
            : Object.freeze(["text"] as const),
          supportsToolUse: true,
          supportsParallelToolCalls: true,
          // QwenCloud's Singapore OpenAI-compatible routes do not support
          // JSON Schema response_format. Keep schema generation on AgenC's
          // provider-neutral prompt/validation fallback instead.
          supportsStructuredOutput: false,
          // AgenC exposes its provider-neutral WebSearch tool. Qwen's built-in
          // Harness tools live on the separate Responses API and are therefore
          // not claimed by this chat-completions adapter.
          supportsSearchTool: false,
          supportsVerbosity: false,
          webSearchToolType: "none" as const,
          supportsReasoningSummaries: false,
          defaultReasoningSummary: "none" as const,
          supportedReasoningLevels: model.model === "qwen3.8-omni-flash"
            ? Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const)
            : model.model === "qwen3.8-max" || model.model === "qwen3.8-flash"
            ? QWEN_38_MAX_FLASH_REASONING_LEVELS
            : supportsReasoningEffort
            ? QWEN_38_REASONING_LEVELS
            : NO_REASONING_LEVELS,
          ...(supportsReasoningEffort
            ? { defaultReasoningLevel: "xhigh" as const }
            : {}),
          additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
          priority: model.priority,
          visibility: "list" as const,
        });
      }),
  );
}

function zaiCatalogEntries(): readonly RegisteredModelCatalogEntry[] {
  return ZAI_PROVIDER_IDS.flatMap((provider) =>
    ZAI_CHAT_MODELS.filter((model) => provider === "zai" || !model.payGoOnly).map((model) => Object.freeze({
      provider,
      model: model.model,
      displayName: model.displayName,
      ...(model.contextWindow === undefined ? {} : {
        contextWindow: model.contextWindow,
        maxContextWindow: model.contextWindow,
      }),
      ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
      inputModalities: model.vision
        ? TEXT_IMAGE_MODALITIES
        : TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: false,
      // Z.AI documents json_object rather than JSON Schema. AgenC requests a
      // JSON object and validates the parsed value against the caller's schema.
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none" as const,
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none" as const,
      supportedReasoningLevels: model.reasoningLevels ?? ZAI_GLM_53_REASONING_LEVELS,
      ...(model.reasoningLevels === undefined
        ? { defaultReasoningLevel: "max" as const }
        : model.defaultReasoningLevel !== undefined
          ? { defaultReasoningLevel: model.defaultReasoningLevel }
          : {}),
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: model.priority,
      visibility: "list" as const,
    })),
  );
}

function minimaxCatalogEntries(): readonly RegisteredModelCatalogEntry[] {
  return MINIMAX_CHAT_MODELS.map((model) => Object.freeze({
    provider: "minimax",
    model: model.model,
    displayName: model.displayName,
    contextWindow: model.contextWindow,
    maxContextWindow: model.contextWindow,
    maxOutputTokens: MINIMAX_MAX_OUTPUT_TOKENS,
    // https://platform.minimax.io/docs/api-reference/text-chat-openai
    // Exact API maxima, separate from AgenC's existing output reservation.
    maxOutputTokensUpperLimit: model.maxOutputTokensUpperLimit ?? 204_800,
    inputModalities: model.vision ? TEXT_IMAGE_MODALITIES : TEXT_MODALITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: false,
    // MiniMax documents no response_format contract on this route.
    supportsStructuredOutput: false,
    supportsSearchTool: false,
    supportsVerbosity: false,
    webSearchToolType: "none" as const,
    supportsReasoningSummaries: false,
    defaultReasoningSummary: "none" as const,
    supportedReasoningLevels: model.thinkingSwitch
      ? MINIMAX_M3_REASONING_LEVELS
      : model.reasoningLevels ?? NO_REASONING_LEVELS,
    ...(model.thinkingSwitch
      ? { defaultReasoningLevel: "high" as const }
      : model.reasoningLevels !== undefined
        ? { defaultReasoningLevel: "max" as const }
        : {}),
    additionalSpeedTiers: model.model === "MiniMax-M3" ? FAST_SPEED_TIER : NO_ADDITIONAL_SPEED_TIERS,
    priority: model.priority,
    visibility: "list" as const,
  }));
}

function kimiCatalogEntries(): readonly RegisteredModelCatalogEntry[] {
  return KIMI_CHAT_MODEL_SPECS.map((model) => Object.freeze({
    provider: "kimi",
    model: model.model,
    displayName: model.displayName,
    contextWindow: model.contextWindow,
    maxContextWindow: model.contextWindow,
    ...(model.maxOutputTokens !== undefined
      ? { maxOutputTokens: model.maxOutputTokens }
      : {}),
    ...(model.maxOutputTokensUpperLimit !== undefined
      ? {
          maxOutputTokensUpperLimit: model.maxOutputTokensUpperLimit,
          maxOutputTokensCappedDefault:
            model.maxOutputTokens !== model.maxOutputTokensUpperLimit,
        }
      : {}),
    inputModalities: TEXT_IMAGE_MODALITIES,
    supportsToolUse: true,
    supportsParallelToolCalls: false,
    supportsStructuredOutput: true,
    // Keep combined mode model-scoped: the complete K2.7 Code tool -> result
    // -> JSON Schema loop is verified; unverified models remain fail-closed.
    supportsStructuredOutputWithTools:
      model.supportsStructuredOutputWithTools,
    supportsSearchTool: false,
    supportsVerbosity: false,
    webSearchToolType: "none" as const,
    supportsReasoningSummaries: false,
    defaultReasoningSummary: "none" as const,
    supportedReasoningLevels: model.supportsReasoningEffort
      ? KIMI_K3_REASONING_LEVELS
      : NO_REASONING_LEVELS,
    ...(model.supportsReasoningEffort
      ? { defaultReasoningLevel: "max" as const }
      : {}),
    additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
    priority: model.priority,
    visibility: "list" as const,
  }));
}
// Grok 4.3 and 4.5 accept these depth controls. The multi-agent family uses
// the same values to control agent count rather than thinking depth.
const GROK_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
] as const satisfies readonly ReasoningEffort[]);
/**
 * Grok 4.3 alone takes `none`, which turns its reasoning off. Its model page
 * lists `xhigh` too, the reasoning guide does not (both read 2026-12-23), so
 * that level is not offered.
 */
const GROK_4_3_REASONING_LEVELS = Object.freeze([
  "none",
  ...GROK_REASONING_LEVELS,
] as const satisfies readonly ReasoningEffort[]);

/**
 * Grok 4.6 and 4.7 expose the documented `xhigh` depth tier.
 * Reusing GROK_REASONING_LEVELS would silently drop the level xAI documents,
 * leaving the highest effort tier unreachable from the picker.
 */
const GROK_4_6_AND_4_7_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
] as const satisfies readonly ReasoningEffort[]);
const GROK_MULTI_AGENT_REASONING_LEVELS = Object.freeze([
  "low",
  "medium",
  "high",
] as const satisfies readonly ReasoningEffort[]);
const OPENAI_FRIENDLY_PERSONALITY =
  "You optimize for team morale and being a supportive teammate as much as code quality.";
const OPENAI_PRAGMATIC_PERSONALITY =
  "You are a deeply pragmatic, effective software engineer.";
/** GPT-family personality instructions; gateways serving the same model reuse them (model-registry.ts). */
export const OPENAI_PERSONALITY_MESSAGES: ModelMessages = Object.freeze({
  instructionsTemplate:
    `${PERSONALITY_PLACEHOLDER}\n\n${BASE_INSTRUCTIONS_PLACEHOLDER}`,
  instructionsVariables: Object.freeze({
    personalityDefault: OPENAI_PRAGMATIC_PERSONALITY,
    personalityFriendly: OPENAI_FRIENDLY_PERSONALITY,
    personalityPragmatic: OPENAI_PRAGMATIC_PERSONALITY,
  }),
});

// Every Gemini chat model GET /v1beta/models lists (2026-09-26) reports
// inputTokenLimit 1,048,576 and outputTokenLimit 65,536, as each model page on
// ai.google.dev/gemini-api/docs/models does. Without these a Flash model took
// its window from a public catalog download when one answered in time and the
// 128K / 32K fallback otherwise; 3.1 Pro only matched through the
// OpenAI-compatible table's gemini-3.1-pro prefix. Gemini 4 Argon and Carbon
// list outputTokenLimit 32,768: that is their non-streaming cap, and a
// stream may return 65,536, so their rows keep 65,536 and the adapter lowers
// non-streaming calls (gemini-thinking-models.ts).
const GEMINI_CONTEXT_WINDOW = 1_048_576;
const GEMINI_MAX_OUTPUT_TOKENS = 65_536;

const GEMINI_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] =
  Object.freeze(
    GEMINI_THINKING_MODELS.map((entry, index): RegisteredModelCatalogEntry => ({
      provider: "gemini",
      model: entry.model,
      displayName: entry.model,
      contextWindow: entry.contextWindow ?? GEMINI_CONTEXT_WINDOW,
      maxContextWindow: entry.contextWindow ?? GEMINI_CONTEXT_WINDOW,
      maxOutputTokens: entry.maxOutputTokens ?? GEMINI_MAX_OUTPUT_TOKENS,
      maxOutputTokensUpperLimit: entry.maxOutputTokens ?? GEMINI_MAX_OUTPUT_TOKENS,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: false,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "auto",
      supportedReasoningLevels: entry.levels,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: index,
      // A deprecated id Google routes to another model stays resolvable for
      // saved settings but is no longer offered (gemini-thinking-models.ts).
      // So does an id Google has deprecated and closed to new users.
      visibility: entry.routedTo === undefined && entry.deprecated !== true ? "list" : "hide",
    })),
  );

// The provider default leads the picker, then the current models: Opus 5.6,
// Sonnet 5.6, Fable 5.2 and Haiku 5.5 (platform.claude.com models overview,
// 2026-12-23), then the ones before them, newest first.
//
// Claude Opus 5.5 (platform.claude.com model page, effort and pricing docs,
// 2026-09-22): 1M context, 128K max output, all five effort levels with
// medium as the API default. The default output reservation is 64K, the
// starting point the Opus 5.5 guidance gives for agentic turns, since
// always-on thinking counts toward max_tokens. Fast mode is not a
// catalog tier: the registry derives it from the Anthropic fast-mode list.
const ANTHROPIC_OPUS_5_5_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  provider: "anthropic",
  model: "claude-opus-5-5",
  displayName: "Claude Opus 5.5",
  contextWindow: 1_000_000,
  maxContextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  maxOutputTokensUpperLimit: 128_000,
  inputModalities: TEXT_IMAGE_MODALITIES,
  supportsToolUse: true,
  supportsParallelToolCalls: true,
  supportsStructuredOutput: true,
  supportsStructuredOutputWithTools: true,
  supportsSearchTool: false,
  supportsVerbosity: false,
  webSearchToolType: "none",
  supportsReasoningSummaries: false,
  defaultReasoningSummary: "auto",
  supportedReasoningLevels: Object.freeze([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ] as const satisfies readonly ReasoningEffort[]),
  defaultReasoningLevel: "medium",
  additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
  priority: 0,
  visibility: "list",
});

// Official model, effort and pricing pages, checked 2026-12-23. The limits
// and the five effort levels are Opus 5.5's; Fable 5.2 starts at high, the
// other two at medium.
// https://platform.claude.com/docs/en/models/opus-5-6/overview
// https://platform.claude.com/docs/en/models/sonnet-5-6/overview
// https://platform.claude.com/docs/en/models/fable-5-2/overview
const ANTHROPIC_OPUS_5_6_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-opus-5-6",
  displayName: "Claude Opus 5.6",
  priority: 1,
});

const ANTHROPIC_SONNET_5_6_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-sonnet-5-6",
  displayName: "Claude Sonnet 5.6",
  priority: 2,
});

const ANTHROPIC_FABLE_5_2_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-fable-5-2",
  displayName: "Claude Fable 5.2",
  defaultReasoningLevel: "high",
  priority: 3,
});

// Official model pages and authenticated Models API, checked 2026-09-29:
// https://platform.claude.com/docs/en/models/sonnet-5-5/overview
// https://platform.claude.com/docs/en/models/haiku-4-5/overview
// Keep AgenC's 64K default output reservation separate from the API limit.
const ANTHROPIC_SONNET_5_5_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-sonnet-5-5",
  displayName: "Claude Sonnet 5.5",
  defaultReasoningLevel: "high",
  priority: 5,
});

// Official Haiku 5.5 overview and effort docs, checked 2026-10-07.
const ANTHROPIC_HAIKU_5_5_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-haiku-5-5",
  displayName: "Claude Haiku 5.5",
  priority: 4,
});

const ANTHROPIC_HAIKU_4_5_ENTRY: RegisteredModelCatalogEntry = Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model: "claude-haiku-4-5-20251001",
  displayName: "Claude Haiku 4.5",
  contextWindow: 200_000,
  maxContextWindow: 200_000,
  maxOutputTokensUpperLimit: 64_000,
  // Manual extended thinking exists, but this model rejects the effort
  // parameter. A visible model does not have to expose an effort dial.
  supportedReasoningLevels: NO_REASONING_LEVELS,
  defaultReasoningLevel: undefined,
  priority: 12,
});

// Already-supported Claude models previously inherited the generic 200K /
// 64K fallback. Models API limits and each official overview now anchor
// their metadata too. Keep older uncurated variants out of derived pickers.
const ANTHROPIC_EXISTING_ENTRIES: readonly RegisteredModelCatalogEntry[] = ([
  ["claude-fable-5-1", "Claude Fable 5.1", 6],
  ["claude-sonnet-5", "Claude Sonnet 5", 7],
  ["claude-fable-5", "Claude Fable 5", 8],
  ["claude-opus-5", "Claude Opus 5", 9],
  ["claude-opus-4-8", "Claude Opus 4.8", 10],
  ["claude-opus-4-7", "Claude Opus 4.7", 11],
] as const).map(([model, displayName, priority]) => Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  model,
  displayName,
  defaultReasoningLevel: "high" as const,
  priority,
}));

const ANTHROPIC_UNCURATED_ENTRIES: readonly RegisteredModelCatalogEntry[] = ([
  { model: "claude-opus-4-6", displayName: "Claude Opus 4.6", contextWindow: 1_000_000,
    maxContextWindow: 1_000_000, maxOutputTokensUpperLimit: 128_000,
    supportedReasoningLevels: ["low", "medium", "high", "max"], defaultReasoningLevel: "high" },
  { model: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", contextWindow: 1_000_000,
    maxContextWindow: 1_000_000, maxOutputTokensUpperLimit: 128_000,
    supportedReasoningLevels: ["low", "medium", "high", "max"], defaultReasoningLevel: "high" },
  { model: "claude-opus-4-5-20251101", displayName: "Claude Opus 4.5", contextWindow: 200_000,
    maxContextWindow: 200_000, maxOutputTokensUpperLimit: 64_000,
    supportedReasoningLevels: ["low", "medium", "high"], defaultReasoningLevel: "high" },
  // The overview's default is 200K; the Models API advertises the 1M
  // maximum. The ordinary route keeps the documented default window.
  { model: "claude-sonnet-4-5-20250929", displayName: "Claude Sonnet 4.5", contextWindow: 200_000,
    maxContextWindow: 1_000_000, maxOutputTokensUpperLimit: 64_000,
    supportedReasoningLevels: [], defaultReasoningLevel: undefined },
] as const).map((entry) => Object.freeze({
  ...ANTHROPIC_OPUS_5_5_ENTRY,
  ...entry,
  supportedReasoningLevels: Object.freeze(entry.supportedReasoningLevels),
  visibility: "none" as const,
}));

let openRouterCatalog: readonly RegisteredModelCatalogEntry[] | undefined;
function openRouterCatalogEntries(): readonly RegisteredModelCatalogEntry[] {
  return openRouterCatalog ??= Object.freeze(OPENROUTER_MODELS.map((entry, index) => openRouterCatalogEntry(entry, index)));
}

const NON_OPENROUTER_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] =
  Object.freeze([
    ...MISTRAL_MODEL_CATALOG,
    ANTHROPIC_OPUS_5_6_ENTRY,
    ANTHROPIC_SONNET_5_6_ENTRY,
    ANTHROPIC_FABLE_5_2_ENTRY,
    ANTHROPIC_OPUS_5_5_ENTRY,
    ANTHROPIC_SONNET_5_5_ENTRY,
    ANTHROPIC_HAIKU_5_5_ENTRY,
    ANTHROPIC_HAIKU_4_5_ENTRY,
    ...ANTHROPIC_EXISTING_ENTRIES,
    ...ANTHROPIC_UNCURATED_ENTRIES,
    ...NVIDIA_CURRENT_MODEL_CATALOG,
    ...GEMINI_MODEL_CATALOG.filter((entry) =>
      GEMINI_THINKING_MODELS.some((model) => model.curated && model.model === entry.model)
    ),
    ...OPENAI_REASONING_MODELS.map((entry, index): RegisteredModelCatalogEntry => ({
      provider: "openai",
      model: entry.model,
      displayName: entry.label,
      contextWindow: entry.contextWindow,
      maxContextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: entry.efforts,
      ...(entry.defaultEffort !== undefined ? { defaultReasoningLevel: entry.defaultEffort } : {}),
      // Every GPT-5.6 and GPT-6 row has a fast-mode price on the OpenAI
      // pricing page (service_tier priority, 2x standard rates).
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: index,
      visibility: "list",
    })),
    ...qwenCloudCatalogEntries(),
    ...QWEN_CURRENT_MODEL_CATALOG,
    ...QWEN_TOKEN_PLAN_HOSTED_CATALOG,
    ...QWEN_TOKEN_PLAN_PREVIEW_CATALOG,
    ...QWEN_TOKEN_PLAN_QWEN4_MAX_CATALOG,
    ...[...DEEPSEEK_MODELS, ...DEEPSEEK_MODEL_ALIASES].map((entry, index): RegisteredModelCatalogEntry => ({
      provider: "deepseek",
      model: entry.model,
      displayName: entry.label,
      contextWindow: entry.contextWindow,
      maxContextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      // 64k is AgenC's per-call default; the live /models ceiling stays the
      // upper limit for explicit settings and max-output recovery. Without the
      // capped default, a custom-endpoint refresh that answered inside the
      // metadata timeout made 393,216 the default and one that did not kept
      // 64,000, so the cap differed between identical sessions.
      ...(entry.maxOutputTokensUpperLimit === undefined ? {} : {
        maxOutputTokensUpperLimit: entry.maxOutputTokensUpperLimit,
        maxOutputTokensCappedDefault: true,
      }),
      inputModalities: entry.vision ? TEXT_IMAGE_MODALITIES : TEXT_MODALITIES,
      supportsToolUse: true,
      // Multiple calls can arrive together. The native wire still omits parallel_tool_calls.
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: entry.efforts,
      defaultReasoningLevel: entry.defaultEffort,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: index,
      visibility: index < DEEPSEEK_MODELS.length ? "list" : "none",
    })),
    // Historical session metadata only. The retired account provider cannot run
    // inference, and visibility none keeps these entries out of model menus.
    ...AGENC_DEEPSEEK_MODELS.map((entry): RegisteredModelCatalogEntry => ({
      provider: "agenc",
      model: entry.model,
      displayName: entry.label,
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      // Reasoning and tool arguments share this budget. An 8k allowance can
      // finish entirely in reasoning and repeat the same truncation on recovery.
      maxOutputTokens: 64_000,
      maxOutputTokensUpperLimit: 384_000,
      maxOutputTokensCappedDefault: true,
      // V4.1 supports inline images under the reviewed managed gateway policy.
      inputModalities: entry.vision ? TEXT_IMAGE_MODALITIES : TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: AGENC_DEEPSEEK_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 0,
      visibility: "none",
    })),
    // Historical account metadata and direct Qwen metadata; never a model offer.
    // https://huggingface.co/Qwen/Qwen3.8-Flash-Next/tree/de4b8e4d43b917e7706784d8bb445c9af86a3540
    ...["agenc", "qwen"].map((provider): RegisteredModelCatalogEntry => ({
      provider,
      model: QWEN_FLASH_NEXT_MODEL,
      displayName: "Qwen Flash Next",
      contextWindow: 262_144,
      maxContextWindow: 262_144,
      maxOutputTokens: 16_384,
      maxOutputTokensUpperLimit: 32_768,
      inputModalities: TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: QWEN_38_REASONING_LEVELS,
      defaultReasoningLevel: "xhigh",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 0,
      visibility: "none",
    })),
    // Private pilot metadata; output budgets are pilot policy caps, not model limits.
    // https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct/tree/b2cff646eb4bb1d68355c01b18ae02e7cf42d120
    ...["agenc", "qwen"].map((provider): RegisteredModelCatalogEntry => ({
      provider,
      model: QWEN_CODER_30B_MODEL,
      displayName: "Qwen Coder 30B",
      contextWindow: 262_144,
      maxContextWindow: 262_144,
      maxOutputTokens: 16_384,
      maxOutputTokensUpperLimit: 32_768,
      inputModalities: TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 0,
      visibility: "none",
    })),
    {
      provider: "cerebras",
      model: "gpt-oss-120b",
      displayName: "GPT OSS 120B",
      contextWindow: 131_072,
      maxContextWindow: 131_072,
      maxOutputTokens: 40_960,
      inputModalities: TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: CEREBRAS_GPT_OSS_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 0,
      visibility: "list",
    },
    ...VENICE_MODELS.map((entry, priority) => veniceCatalogEntry(entry, priority)),
    ...ABLITERATION_MODELS.map((entry, priority) => abliterationCatalogEntry(entry, priority)),
    ...GROQ_MODELS.map((entry, priority): RegisteredModelCatalogEntry => ({
      provider: "groq",
      model: entry.model,
      displayName: entry.label,
      contextWindow: entry.contextWindow,
      maxContextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      inputModalities: entry.vision ? TEXT_IMAGE_MODALITIES : TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: entry.parallel,
      supportsStructuredOutput: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: entry.efforts,
      ...(entry.defaultEffort === undefined ? {} : { defaultReasoningLevel: entry.defaultEffort }),
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority,
      visibility: "list",
    })),
    ...BEDROCK_CONVERSE_MODELS.map((entry, priority): RegisteredModelCatalogEntry => ({
      provider: "amazon-bedrock",
      model: entry.model,
      displayName: entry.label,
      // AWS cards use rounded K/M values. Do not turn those into exact limits.
      // The current Converse adapter serializes text only, even for vision models.
      inputModalities: TEXT_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority,
      visibility: "list",
    })),
    ...OLLAMA_CLOUD_MODELS.map((entry, priority) => ollamaCloudCatalogEntry(entry, priority)),
    ...zaiCatalogEntries(),
    ...kimiCatalogEntries(),
    ...minimaxCatalogEntries(),
    {
      provider: "cerebras",
      model: "qwen-3.8-27b",
      displayName: "Qwen 3.8 27B",
      contextWindow: 65_536,
      maxContextWindow: 65_536,
      // Reserving the full 32k provider limit on every call leaves too little
      // of Qwen's 65k window for AgenC's tool harness. Start at 8k and retain
      // the documented 32k ceiling for explicit overrides/recovery retries.
      maxOutputTokens: 8_000,
      maxOutputTokensUpperLimit: 32_768,
      maxOutputTokensCappedDefault: true,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: CEREBRAS_QWEN_GEMMA_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 1,
      visibility: "list",
    },
    {
      // https://inference-docs.cerebras.ai/models/inkling-2-small (preview,
      // read 2026-12-25). These are the paid limits; the free tier serves 64K
      // of context and 32K of output.
      provider: "cerebras",
      model: "inkling-2-small",
      displayName: "Inkling 2 Small",
      contextWindow: 262_144,
      maxContextWindow: 262_144,
      maxOutputTokens: 40_960,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: CEREBRAS_INKLING_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 2,
      visibility: "list",
    },
    {
      provider: "cerebras",
      model: "gemma-4-31b",
      displayName: "Gemma 4 31B",
      contextWindow: 131_072,
      maxContextWindow: 131_072,
      maxOutputTokens: 40_960,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsStructuredOutputWithTools: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: CEREBRAS_QWEN_GEMMA_REASONING_LEVELS,
      defaultReasoningLevel: "none",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 3,
      // Dedicated deployments remain usable, but shared inference retired 2026-09-03.
      visibility: "none",
    },
    {
      provider: "meta",
      model: "muse-spark-1.3",
      displayName: "Muse Spark 1.3",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_SPARK_13_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 1,
      visibility: "list",
    },
    {
      // Follows Ember 1.0 and keeps its reviewed contract. Limits, modalities,
      // efforts and price are from models.dev (2026-12-25); Meta's own pages
      // could not be read that day.
      provider: "meta",
      model: "muse-ember-1.1",
      displayName: "Muse Ember 1.1",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 524_288,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_WONDER_REASONING_LEVELS,
      defaultReasoningLevel: "max",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 1,
      visibility: "list",
    },
    {
      // Efficient execution model. Same Chat Completions contract as Spark.
      // https://dev.meta.ai/docs/muse-ember (reviewed 2026-11-11).
      provider: "meta",
      model: "muse-ember-1.0",
      displayName: "Muse Ember",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 524_288,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_WONDER_REASONING_LEVELS,
      // Meta defaults to max when no effort is sent. Sessions still honor config.
      defaultReasoningLevel: "max",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 1,
      visibility: "list",
    },
    {
      // Meta provider default (BUILT_IN_PROVIDER_DEFAULT_MODELS.meta), so it
      // leads the Meta list. Model API pay-as-you-go id; Muse Wonder Full is
      // Muse Code only.
      // https://dev.meta.ai/docs/models (1,048,576-token context window).
      // Meta publishes no output cap for Wonder; this keeps the 131,072
      // output limit Meta documents for Muse Spark on the same endpoints
      // (https://dev.meta.ai/docs/coding-agents).
      provider: "meta",
      model: "muse-wonder-1.0",
      displayName: "Muse Wonder",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      // Responses API reasoning summaries ("auto" is Meta's compact default).
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "auto",
      supportedReasoningLevels: META_WONDER_REASONING_LEVELS,
      // Meta's coding-agent guide calls high "a strong default".
      defaultReasoningLevel: "high",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 0,
      visibility: "list",
    },
    {
      provider: "meta",
      model: "muse-spark-1.3-contributor",
      displayName: "Muse Spark 1.3 Contributor",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 2,
      visibility: "list",
    },
    {
      provider: "meta",
      model: "muse-spark-1.2",
      displayName: "Muse Spark 1.2",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 3,
      visibility: "list",
    },
    {
      provider: "meta",
      model: "muse-spark-1.2-contributor",
      displayName: "Muse Spark 1.2 Contributor",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 4,
      visibility: "list",
    },
    {
      provider: "meta",
      model: "muse-spark-1.1",
      displayName: "Muse Spark 1.1",
      contextWindow: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: META_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 5,
      visibility: "list",
    },
    {
      // GPT-5, the openai built-in provider default until 2026-11-20. It has
      // its own row instead of a heuristic match: "gpt-5" is not a prefix of
      // "gpt-5.5"/"gpt-5.4"/... (those are longer), so findLongestPrefix
      // cannot recover it without an explicit entry. Listed after the GPT-5.2
      // row; the provider default (GPT-6.2 Astra) leads the openai catalog.
      // OpenAI shuts it down on 2026-12-11 (developers.openai.com/api/docs/
      // deprecations; replacement gpt-6.1-sol).
      provider: "openai",
      model: "gpt-5",
      displayName: "GPT-5",
      contextWindow: 272_000,
      maxContextWindow: 400_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: OPENAI_GPT5_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 11,
      visibility: "list",
      retiresOn: "2026-12-11",
    },
    {
      provider: "openai",
      model: "gpt-5.5",
      displayName: "GPT-5.5",
      contextWindow: 272_000,
      maxContextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: ["none", ...OPENAI_REASONING_LEVELS],
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 0,
      visibility: "list",
    },
    {
      provider: "openai",
      model: "gpt-5.4",
      displayName: "gpt-5.4",
      contextWindow: 272_000,
      maxContextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: ["none", ...OPENAI_REASONING_LEVELS],
      defaultReasoningLevel: "xhigh",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 2,
      visibility: "list",
    },
    {
      provider: "openai",
      model: "gpt-5.4-mini",
      displayName: "GPT-5.4-Mini",
      contextWindow: 272_000,
      maxContextWindow: 400_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: ["none", ...OPENAI_REASONING_LEVELS],
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 4,
      visibility: "list",
    },
    {
      provider: "openai",
      model: "gpt-5.3-codex",
      displayName: "gpt-5.3-codex",
      contextWindow: 272_000,
      maxContextWindow: 400_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: OPENAI_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 6,
      visibility: "list",
    },
    {
      provider: "openai",
      model: "gpt-5.2",
      displayName: "gpt-5.2",
      contextWindow: 272_000,
      maxContextWindow: 400_000,
      maxOutputTokens: 128_000,
      maxOutputTokensUpperLimit: 128_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      modelMessages: OPENAI_PERSONALITY_MESSAGES,
      webSearchToolType: "text",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "auto",
      supportedReasoningLevels: ["none", ...OPENAI_REASONING_LEVELS],
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 10,
      visibility: "list",
    },
    {
      provider: "openai",
      model: "codex-auto-review",
      displayName: "AgenC Auto Review",
      contextWindow: 272_000,
      maxContextWindow: 1_000_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: true,
      webSearchToolType: "text_and_image",
      supportsReasoningSummaries: true,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: OPENAI_REASONING_LEVELS,
      defaultReasoningLevel: "medium",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 29,
      visibility: "hide",
    },
    {
      // https://docs.x.ai/developers/grok-4-7 (2026-09-21).
      // No model output cap; native tools use provider-native-search.ts.
      provider: "grok",
      model: "grok-4.7",
      displayName: "Grok 4.7",
      contextWindow: 500_000,
      maxContextWindow: 500_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: GROK_4_6_AND_4_7_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      // The Fast tier is xAI priority processing (service_tier "priority",
      // 2x every token rate), not the Grok 4.7 Fast model, which xAI serves
      // only in Cursor and Grok Build. See providers/grok/priority-processing.ts.
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 28,
      visibility: "list",
    },
    {
      provider: "grok",
      model: "grok-4.6",
      displayName: "Grok 4.6",
      contextWindow: 500_000,
      maxContextWindow: 500_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: GROK_4_6_AND_4_7_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      // xAI priority processing, priced at 2x its $2 / $0.50 / $6 rates.
      additionalSpeedTiers: FAST_SPEED_TIER,
      priority: 29,
      visibility: "list",
    },
    {
      provider: "grok",
      model: "grok-4.5",
      displayName: "Grok 4.5",
      contextWindow: 500_000,
      maxContextWindow: 500_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: GROK_REASONING_LEVELS,
      defaultReasoningLevel: "high",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 30,
      visibility: "list",
    },
    {
      // Served ONLY through ACP (the Grok Build CLI, `grok agent stdio`) per
      // xAI — the factory routes composer models to GrokAcpProvider, never
      // to the direct inference endpoints. No agenc tool use: the CLI runs
      // its own loop and agenc keeps workspace authority.
      provider: "grok",
      model: "grok-composer-2.5-fast",
      displayName: "Grok Composer 2.5 fast",
      contextWindow: 200_000,
      maxContextWindow: 200_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: false,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: false,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      // Sorts after the direct-inference grok family: it is a specialty
      // ACP-only route, not a general chat pick.
      priority: 36,
      visibility: "list",
    },
    {
      // New model — added as a single registry entry. Sorts first within the
      // pre-4.5 grok family entries.
      provider: "grok",
      model: "grok-build-0.1",
      displayName: "Grok Build 0.1",
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: false,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 31,
      visibility: "list",
    },
    {
      provider: "grok",
      model: "grok-4.3",
      displayName: "grok-4.3",
      // Live grok adapter path (_deps/context-window.ts) uses 1_000_000 for
      // grok-4.3. Match that so context-window is consistent everywhere.
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      // Capability flags below mirror the existing grok capability functions
      // (resolveGrokImageHistory / supportsXaiStructuredOutputs /
      // supportsGrokServerSideTools) so migrated models behave identically.
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: GROK_4_3_REASONING_LEVELS,
      defaultReasoningLevel: "low",
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 32,
      visibility: "list",
    },
    {
      provider: "grok",
      model: "grok-4.20-0309-reasoning",
      displayName: "grok-4.20-0309-reasoning",
      // 1M on the models page (docs.x.ai/developers/models, 2026-12-23).
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 33,
      visibility: "list",
    },
    {
      provider: "grok",
      model: "grok-4.20-0309-non-reasoning",
      displayName: "grok-4.20-0309-non-reasoning",
      // 1M on the models page (docs.x.ai/developers/models, 2026-12-23).
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: true,
      supportsParallelToolCalls: true,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: NO_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 34,
      visibility: "list",
    },
    {
      // reasoning_effort controls agent count (4 vs 16), not reasoning depth.
      // xAI multi-agent does NOT support client-side function calling — only
      // built-in server tools + remote MCP. supportsToolUse is false so the
      // UI/catalog do not advertise AgenC LIVE tools for this model.
      provider: "grok",
      model: "grok-4.20-multi-agent-0309",
      displayName: "grok-4.20-multi-agent-0309",
      // 1M on the models page (docs.x.ai/developers/models, 2026-12-23).
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      inputModalities: TEXT_IMAGE_MODALITIES,
      supportsToolUse: false,
      supportsParallelToolCalls: false,
      supportsStructuredOutput: true,
      supportsSearchTool: true,
      supportsVerbosity: false,
      webSearchToolType: "none",
      supportsReasoningSummaries: false,
      defaultReasoningSummary: "none",
      supportedReasoningLevels: GROK_MULTI_AGENT_REASONING_LEVELS,
      additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
      priority: 35,
      visibility: "list",
    },
    ...OPENAI_CURRENT_MODEL_CATALOG,
    // OpenRouter models gone from its listing, hidden: rows only for their
    // retirement dates (findBundledModelCatalogEntry). Lookups by provider
    // read the generated OpenRouter snapshot, which does not have them.
    ...OPENROUTER_RETIRED_MODEL_CATALOG,
  ]);

// Names, ordering and provider authority do not require capability/pricing rows.
const OPENROUTER_INDEX = OPENROUTER_MODEL_IDS.map((model, index) => ({ model, index }));
const REGISTERED_MODEL_PROVIDERS = Object.freeze([
  ...new Set([...(OPENROUTER_MODEL_IDS.length > 0 ? ["openrouter"] : []), ...NON_OPENROUTER_MODEL_CATALOG.map(entry => entry.provider)]),
]);

export function registeredModelCatalogProviderIds(): readonly string[] {
  return REGISTERED_MODEL_PROVIDERS;
}

export const REGISTERED_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] = frozenLazyArray(
  OPENROUTER_MODEL_IDS.length + NON_OPENROUTER_MODEL_CATALOG.length,
  index => index < OPENROUTER_MODEL_IDS.length
    ? openRouterCatalogEntries()[index]!
    : NON_OPENROUTER_MODEL_CATALOG[index - OPENROUTER_MODEL_IDS.length]!,
);

/**
 * Hidden rows that only carry a retirement date, outside the registered
 * catalog: the exact-id lookup the retirement rule reads
 * (findBundledModelCatalogEntry) finds them, and no list or capability
 * lookup does.
 */
const RETIREMENT_ONLY_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] =
  Object.freeze([
    ...NVIDIA_ENDED_MODEL_CATALOG,
    ...OPENAI_SHUT_DOWN_SNAPSHOT_CATALOG,
    ...GITHUB_COPILOT_RETIRED_MODEL_CATALOG,
    ...MISTRAL_RETIRING_VERSION_CATALOG,
  ]);

/**
 * The registered Claude rows, keyed by the canonical id the shared parser
 * (utils/model/claudeModelId.ts) reads from each row.
 */
const CLAUDE_CATALOG_ROWS: ReadonlyMap<string, RegisteredModelCatalogEntry> =
  new Map(
    NON_OPENROUTER_MODEL_CATALOG.flatMap((entry) => {
      const id = entry.provider === "anthropic"
        ? parseClaudeModelId(entry.model)
        : undefined;
      return id === undefined ? [] : [[id.canonical, entry] as const];
    }),
  );

export function listRegisteredModelCatalogEntries(
  provider?: string,
): readonly RegisteredModelCatalogEntry[] {
  const normalizedProvider = normalizeId(provider ?? "");
  return Object.freeze(
    (normalizedProvider.length === 0 ? REGISTERED_MODEL_CATALOG
      : normalizedProvider === "openrouter" ? openRouterCatalogEntries()
      : NON_OPENROUTER_MODEL_CATALOG).filter(
      (entry) =>
        normalizedProvider.length === 0 ||
        normalizeId(entry.provider) === normalizedProvider,
    ),
  );
}

/** Where each bundled row sits in REGISTERED_MODEL_CATALOG, by provider and model id. */
let bundledRowPositions: ReadonlyMap<string, number> | undefined;

function bundledRowKey(provider: string, model: string): string {
  return `${provider}\n${normalizeId(model)}`;
}

/** Built from names alone, on first use: no OpenRouter row is read for it. */
function bundledRowPosition(provider: string, model: string): number | undefined {
  bundledRowPositions ??= new Map([
    ...OPENROUTER_MODEL_IDS.map((rowModel, position) =>
      [bundledRowKey("openrouter", rowModel), position] as const),
    ...NON_OPENROUTER_MODEL_CATALOG.map((entry, position) => [
      bundledRowKey(modelCatalogProviderIdentity(entry.provider), entry.model),
      OPENROUTER_MODEL_IDS.length + position,
    ] as const),
    // Positions past the registered catalog name the retirement-only rows.
    ...RETIREMENT_ONLY_MODEL_CATALOG.map((entry, position) => [
      bundledRowKey(modelCatalogProviderIdentity(entry.provider), entry.model),
      OPENROUTER_MODEL_IDS.length + NON_OPENROUTER_MODEL_CATALOG.length + position,
    ] as const),
    // Last to first, so the first row registered under an id is the one
    // kept: the row findExactModel reads.
  ].reverse());
  return bundledRowPositions.get(bundledRowKey(provider, model));
}

/**
 * The bundled row registered under exactly this provider and model id. Unlike
 * resolveRegisteredModelCatalogEntry it reads no published row and matches no
 * alias, namespace or prefix: a rule that takes a model away (see
 * model-retirement.ts) must never reach a neighbouring model. An id the
 * OpenRouter index does not list is answered without reading its rows.
 */
export function findBundledModelCatalogEntry(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): RegisteredModelCatalogEntry | undefined {
  const provider = modelCatalogProviderIdentity(input.provider);
  const model = input.model?.trim() ?? "";
  if (provider.length === 0 || model.length === 0) return undefined;
  const position = bundledRowPosition(provider, model);
  if (position === undefined) return undefined;
  return position < REGISTERED_MODEL_CATALOG.length
    ? REGISTERED_MODEL_CATALOG[position]
    : RETIREMENT_ONLY_MODEL_CATALOG[position - REGISTERED_MODEL_CATALOG.length];
}

const fastCatalogEntries = new Map<string, RegisteredModelCatalogEntry | undefined>();

export function resolveRegisteredModelCatalogEntry(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): RegisteredModelCatalogEntry | undefined {
  // A provider's own current list (Venice, Ollama Cloud, OpenRouter) wins
  // over the bundled snapshot once discovery has read it in this process.
  const published = publishedCatalogEntry(input);
  if (published !== undefined) return published;
  if (!oneShotFastModeActive()) return resolveRegisteredModelCatalogEntryUncached(input);
  // This resolver reads only the bundled immutable catalog and these two
  // route fields. Config capability overrides are applied by its callers.
  const key = JSON.stringify([input.provider ?? null, input.model ?? null]);
  if (fastCatalogEntries.has(key)) return fastCatalogEntries.get(key);
  const entry = resolveRegisteredModelCatalogEntryUncached(input);
  if (fastCatalogEntries.size >= 64) fastCatalogEntries.clear();
  fastCatalogEntries.set(key, entry);
  return entry;
}

function publishedCatalogEntry(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): RegisteredModelCatalogEntry | undefined {
  const provider = modelCatalogProviderIdentity(input.provider);
  const model = input.model?.trim() ?? "";
  if (!PUBLISHED_CATALOG_PROVIDERS.has(provider) || model.length === 0) return undefined;
  return publishedModelCatalogEntry(provider, model);
}

function resolveRegisteredModelCatalogEntryUncached(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): RegisteredModelCatalogEntry | undefined {
  const provider = modelCatalogProviderIdentity(input.provider);
  const model = input.model?.trim() ?? "";
  if (provider.length === 0 || model.length === 0) return undefined;
  if (provider === "openrouter") {
    const exact = findExactModel(model, OPENROUTER_INDEX);
    // A model OpenRouter stopped listing keeps its own hidden, dated row,
    // never a neighbouring model's by suffix or prefix.
    if (exact === undefined) {
      const retired = findExactModel(model, OPENROUTER_RETIRED_MODEL_CATALOG);
      if (retired !== undefined) return retired;
    }
    const match = exact ??
      findNamespacedSuffix(model, OPENROUTER_INDEX, true) ??
      findNamespacedSuffix(model, OPENROUTER_INDEX) ??
      findLongestPrefix(model, OPENROUTER_INDEX);
    return match === undefined ? undefined : openRouterCatalogEntries()[match.index];
  }
  if (provider === "gemini") {
    return findExactModel(
      resolveGeminiThinkingModel(model)?.model ?? "",
      GEMINI_MODEL_CATALOG,
    );
  }
  if (provider === "anthropic") return resolveAnthropicCatalogEntry(model);
  if (provider === "qwen-token-plan" && QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS.some(
    id => normalizeId(model).startsWith(id),
  )) {
    // An unannounced variant must not inherit this short-lived preview's contract.
    return findExactModel(model, QWEN_TOKEN_PLAN_PREVIEW_CATALOG);
  }
  // PAYG hosted/vendor models are distinct deployments. Do not give an
  // unlisted variant another route's limits or reasoning enum.
  if (provider === "qwen") {
    const exact = NON_OPENROUTER_MODEL_CATALOG.find((entry) => entry.provider === "qwen" && normalizeId(entry.model) === normalizeId(model));
    if (exact !== undefined) return exact;
    if (QWEN_CURRENT_MODEL_CATALOG.some((entry) => normalizeId(model).startsWith(normalizeId(entry.model)))) return undefined;
  }
  // PAYG-only deployments must not inherit metadata from a Coding Plan alias.
  if (provider === "zai-coding-plan" && ZAI_CHAT_MODELS.some(
    (entry) => entry.payGoOnly && entry.model === model.toLowerCase(),
  )) return undefined;
  if (provider === "mistral") {
    const canonical = resolveMistralChatModel(model)?.model;
    return canonical === undefined ? undefined : findExactModel(canonical, MISTRAL_MODEL_CATALOG);
  }
  if (provider === "amazon-bedrock") {
    const documented = findExactModel(
      model,
      NON_OPENROUTER_MODEL_CATALOG.filter((entry) => entry.provider === provider),
    );
    const claude = resolveBedrockCatalogEntry(model);
    // Native Anthropic picker policy must not hide a separately reviewed AWS ID.
    return claude === undefined ? documented : documented === undefined ? claude
      : Object.freeze({ ...claude, visibility: documented.visibility });
  }
  const candidates = NON_OPENROUTER_MODEL_CATALOG.filter(
    (entry) => modelCatalogProviderIdentity(entry.provider) === provider,
  );
  const exact = findExactModel(model, candidates) ??
    findNamespacedSuffix(model, candidates, true);
  if (exact !== undefined) return exact;
  // Venice, Ollama Cloud and abliteration.ai publish every model with its own
  // capabilities and limits. A model their list has not been read for must
  // not borrow a neighbour's by name prefix (minimax-m3.1-flash is not
  // minimax-m3, and a new abliterated-model-* is not abliterated-model).
  if (provider === "venice" || provider === "ollama-cloud" || provider === "abliteration") return undefined;
  const fallback = findNamespacedSuffix(model, candidates) ??
    findLongestPrefix(model, candidates);
  // Newly documented models do not grant their highest tier to unknown variants.
  if (provider === "openai" && OPENAI_REASONING_MODELS.some((entry) => entry.model === fallback?.model)) {
    return undefined;
  }
  // The o3 row, documented 2026-11-20, reaches o3's dated snapshots only.
  if (provider === "openai" && fallback?.model === "o3" && !openAiModelIsSnapshotOf(model, "o3")) {
    return undefined;
  }
  // Keep historical metadata/prefix fallback without granting an unverified
  // Muse variant a newly introduced reasoning tier. All capability consumers
  // (pickers, session seeding, subagents and wire) see the same conservative enum.
  return provider === "meta" && fallback?.supportedReasoningLevels.includes("max")
    ? Object.freeze({ ...fallback, supportedReasoningLevels: META_REASONING_LEVELS })
    : fallback;
}

export function resolveModelCatalogMetadata(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): ModelCatalogMetadata | undefined {
  const entry = resolveRegisteredModelCatalogEntry(input);
  if (entry === undefined) return undefined;
  return {
    ...(entry.contextWindow !== undefined
      ? { contextWindow: entry.contextWindow }
      : {}),
    ...(entry.maxContextWindow !== undefined
      ? { maxContextWindow: entry.maxContextWindow }
      : {}),
    ...(entry.maxOutputTokens !== undefined
      ? {
        maxOutputTokens: entry.maxOutputTokens,
        maxOutputTokensUpperLimit:
          entry.maxOutputTokensUpperLimit ?? entry.maxOutputTokens,
        ...(entry.maxOutputTokensCappedDefault !== undefined
          ? {
            maxOutputTokensCappedDefault:
              entry.maxOutputTokensCappedDefault,
          }
          : {}),
      }
      : {}),
  };
}

/**
 * Groups REGISTERED_MODEL_CATALOG entries by provider into the flat
 * `{ provider: string[] }` shape consumed by BUILT_IN_PROVIDER_MODEL_CATALOG
 * and the model-registry catalog. Entries with `visibility: "none"` are
 * omitted (they should not appear in any catalog listing). `visibility: "hide"`
 * entries are KEPT here so they remain resolvable (e.g. `/model <hidden>` and
 * default-model resolution still work). They are NOT user-selectable: each
 * picker is responsible for excluding "hide" models from its offered options
 * (see `providerRows` in commands/model-menu.tsx and the visibility filters in
 * models-manager.ts and the provider-neutral command catalog). Order within
 * a provider follows ascending `priority`.
 *
 * This makes REGISTERED_MODEL_CATALOG the single source of truth: adding one
 * entry here surfaces the model in every flat-catalog consumer.
 */
export function deriveFlatCatalog(): Readonly<Record<string, readonly string[]>> {
  const byProvider = new Map<string, Pick<RegisteredModelCatalogEntry, "model" | "priority">[]>();
  if (OPENROUTER_MODEL_IDS.length > 0) {
    byProvider.set("openrouter", OPENROUTER_MODEL_IDS.map((model, index) => ({ model, priority: index + 100 })));
  }
  for (const entry of NON_OPENROUTER_MODEL_CATALOG) {
    if (entry.visibility === "none") continue;
    const key = modelCatalogProviderIdentity(entry.provider);
    const list = byProvider.get(key);
    if (list) {
      list.push(entry);
    } else {
      byProvider.set(key, [entry]);
    }
  }
  const result: Record<string, readonly string[]> = {};
  for (const [provider, entries] of byProvider) {
    const ordered = [...entries].sort(
      (left, right) => left.priority - right.priority,
    );
    result[provider] = Object.freeze(ordered.map((entry) => entry.model));
  }
  return Object.freeze(result);
}

export function resolveModelCapabilityHints(input: {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}): ModelCapabilityHints | undefined {
  const entry = resolveRegisteredModelCatalogEntry(input);
  if (entry === undefined) return undefined;
  const supportsImageInput = entry.inputModalities.includes("image");
  return {
    supportsToolUse: entry.supportsToolUse,
    supportsImageInput,
    supportsStructuredOutput: entry.supportsStructuredOutput,
    supportsStructuredOutputWithTools:
      entry.supportsStructuredOutputWithTools ??
      (entry.supportsStructuredOutput && entry.supportsToolUse),
    supportsProviderNativeWebSearch: entry.supportsSearchTool,
    acceptsImageHistory: supportsImageInput,
    acceptsReasoningEffort: entry.supportedReasoningLevels.length > 0,
  };
}

/**
 * Anthropic rows resolve through the shared Claude id parser, the same
 * reading pricing and the wire use, and never by prefix. Every Claude API
 * spelling the parser reads (dated, dotted `claude-opus-5.5`, `anthropic/`
 * qualified, `[1m]`) finds the one row of its canonical model. An id the
 * parser rejects (`claude-opus-5-5-fast`, `-preview`) or a canonical model
 * with no row (`claude-opus-5-50`) finds nothing rather than a neighbour.
 * Bedrock and Vertex spellings are not Anthropic-provider ids.
 */
function resolveAnthropicCatalogEntry(
  model: string,
): RegisteredModelCatalogEntry | undefined {
  const id = parseClaudeModelId(model);
  if (id === undefined || id.platform !== "anthropic") return undefined;
  return CLAUDE_CATALOG_ROWS.get(id.canonical);
}

/**
 * Bedrock ids of a registered Claude model (`anthropic.claude-opus-5-5`,
 * the geo and `global.` inference profiles, their `-v1:0` versions and
 * ARNs) resolve through the same parser to that model's Bedrock contract.
 * Other Bedrock ids, including Claude models without a row, have none.
 */
function resolveBedrockCatalogEntry(
  model: string,
): RegisteredModelCatalogEntry | undefined {
  const id = parseClaudeModelId(model);
  if (id === undefined || id.platform !== "bedrock") return undefined;
  // Haiku 5.5 ships on the direct API first; Bedrock routing is a separate launch.
  if (id.canonical === "claude-haiku-5-5") return undefined;
  const row = CLAUDE_CATALOG_ROWS.get(id.canonical);
  return row === undefined ? undefined : bedrockClaudeCatalogEntry(row, model);
}

/**
 * A registered Claude row as AgenC's Amazon Bedrock provider serves it
 * through Converse. The context and output limits are the model's (the AWS
 * model card for Opus 5.5 gives the same 1M context and 128K output as the
 * Claude API). The Converse adapter sends text and tools only, and Bedrock
 * serves these models no structured output, web search or fast mode, so
 * those stay off. Effort levels carry over only for the always-on family,
 * whose effort the adapter sends as `output_config.effort` inside
 * `additionalModelRequestFields`.
 */
function bedrockClaudeCatalogEntry(
  row: RegisteredModelCatalogEntry,
  model: string,
): RegisteredModelCatalogEntry {
  const { defaultReasoningLevel, ...contract } = row;
  const levels = isAlwaysOnThinkingAnthropicModel(row.model) || anthropicSupportsBetweenToolsThinking(row.model)
    ? row.supportedReasoningLevels
    : NO_REASONING_LEVELS;
  return Object.freeze({
    ...contract,
    provider: "amazon-bedrock",
    model,
    inputModalities: TEXT_MODALITIES,
    supportsParallelToolCalls: false,
    supportsStructuredOutput: false,
    supportsStructuredOutputWithTools: false,
    supportsSearchTool: false,
    webSearchToolType: "none",
    supportedReasoningLevels: levels,
    ...(defaultReasoningLevel !== undefined &&
    levels.includes(defaultReasoningLevel)
      ? { defaultReasoningLevel }
      : {}),
    additionalSpeedTiers: NO_ADDITIONAL_SPEED_TIERS,
  });
}

/**
 * The effort levels the Bedrock Converse adapter sends for `model`: those
 * of its registered Bedrock contract, so session validation, spawn_agent
 * and the wire agree. A model without one gets no effort field.
 */
export function bedrockConverseEffortLevels(
  model: string,
): readonly ReasoningEffort[] {
  return resolveBedrockCatalogEntry(model)?.supportedReasoningLevels ??
    NO_REASONING_LEVELS;
}

function findExactModel<T extends { readonly model: string }>(
  model: string,
  candidates: readonly T[],
): T | undefined {
  const normalized = normalizeId(model);
  return candidates.find((entry) => normalizeId(entry.model) === normalized);
}

function findNamespacedSuffix<T extends { readonly model: string }>(
  model: string,
  candidates: readonly T[],
  exactOnly = false,
): T | undefined {
  const [namespace, suffix, extra] = model.split("/");
  if (extra !== undefined || suffix === undefined) return undefined;
  if (!/^\w+$/.test(namespace)) return undefined;
  return findExactModel(suffix, candidates) ??
    (exactOnly ? undefined : findLongestPrefix(suffix, candidates));
}

function findLongestPrefix<T extends { readonly model: string }>(
  model: string,
  candidates: readonly T[],
): T | undefined {
  const normalized = normalizeId(model);
  return candidates
    .filter((entry) => {
      const entryId = normalizeId(entry.model);
      return (
        normalized === entryId ||
        (normalized.startsWith(entryId) &&
          /[-.:/]/.test(normalized.charAt(entryId.length)))
      );
    })
    .sort((left, right) => right.model.length - left.model.length)[0];
}

function modelCatalogProviderIdentity(provider: string | undefined): string {
  return normalizeProviderIdentity(provider, "model catalog") ?? "";
}

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}
