import { VENICE_MODELS } from "../llm/registry/venice-models.js";
import { ABLITERATION_MODELS } from "../llm/registry/abliteration-models.js";
/**
 * Cost sidecar — session cost tracking + formatting.
 *
 * Responsibilities:
 *   - Subscribe to `token_count` events and tally cumulative
 *     input/output/cache/reasoning tokens plus web search requests per
 *     provider + model.
 *   - Maintain a provider-aware model cost registry (USD/1K input +
 *     USD/1K output + USD/1K cache + USD/search request). Ships
 *     sensible defaults for hosted third-party and local providers;
 *     callers can override the registry.
 *   - Format cumulative cost for `/status` and status-line display.
 *   - Provide an exit-summary hook equivalent to upstream's React hook,
 *     but as a plain process listener so the runtime can install or skip
 *     it without depending on React.
 *   - Emit `token_budget_exceeded` warnings via the session-level
 *     BudgetTracker (integrates with conversation/token-budget.ts per I-22).
 *
 * @module
 */

import { MISTRAL_CHAT_MODELS } from "../llm/registry/mistral-models.js";
import { QWEN_CURRENT_MODELS, QWEN_EXISTING_RATE_ROWS, type QwenCurrentRate } from "../llm/registry/qwen-current-models.js";
import { QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS } from "../llm/registry/qwen-token-plan-models.js";
import { join } from "node:path";
import { promises as fsp } from "node:fs";
import { monotonicMs } from "./_deps/utils.js";
import type { BudgetTracker } from "../conversation/token-budget.js";
import type { Event } from "./event-log.js";
import type { Sidecar } from "./sidecar.js";
import { normalizeProviderMetadataIdentity } from "../provider-identity.js";
import { parseClaudeModelId } from "../utils/model/claudeModelId.js";
import { OPENROUTER_PRICING } from "../llm/registry/openrouter-pricing.js";
import { DEEPSEEK_API_RATES } from "../llm/registry/deepseek-api.js";
import { publishedModelCost } from "../llm/registry/published-model-costs.js";
import {
  AGENC_DEEPSEEK_V41_GENERATION,
  AGENC_DEEPSEEK_V41_MODEL,
} from "../llm/registry/agenc-deepseek.js";

// ─────────────────────────────────────────────────────────────────────
// Cost registry — USD per 1K tokens.
// ─────────────────────────────────────────────────────────────────────

export interface ModelCostEntry {
  readonly inputUsdPer1K: number;
  readonly outputUsdPer1K: number;
  readonly cachedInputUsdPer1K?: number;
  /**
   * Some providers report cached input as a subset of input tokens.
   * When true, cached tokens are subtracted from the full-rate input
   * portion before applying cached-input pricing.
   */
  readonly cachedInputIncludedInInputTokens?: boolean;
  readonly cacheCreationUsdPer1K?: number;
  /** One-hour cache writes, a subset of cacheCreationInputTokens. */
  readonly cacheCreation1hUsdPer1K?: number;
  /**
   * OpenAI reports cache writes as a subset of input tokens
   * (`input_tokens_details.cache_write_tokens`). When true, they are
   * subtracted from the full-rate input portion and billed at
   * cacheCreationUsdPer1K instead.
   */
  readonly cacheCreationIncludedInInputTokens?: boolean;
  /**
   * Per-1K rate for reasoning output tokens. Reasoning tokens are reported as
   * a SUBSET of output tokens (OpenAI/xAI Responses convention), so when this
   * is set computeUsdCost charges the full output rate only on the
   * non-reasoning portion (outputTokens − reasoningOutputTokens) and bills the
   * reasoning portion here — avoiding double-charging. (gaphunt3 #12)
   */
  readonly reasoningOutputUsdPer1K?: number;
  readonly webSearchUsdPerRequest?: number;
  /**
   * Rates for calls the provider reports as served in fast mode (Anthropic
   * `usage.speed: "fast"`, an OpenAI or xAI `service_tier` of "priority" or
   * "fast"). Absent when the model has no fast mode; a fast call on such a
   * model is billed at the entry's own rates.
   */
  readonly fastMode?: Readonly<ModelCostEntry>;
  /**
   * True when a fast-served call on a tier without `fastMode` rates has no
   * documented price (OpenAI lists Fast rates per model and context length).
   * Without it a fast call on such a tier bills at the tier's own rates.
   */
  readonly fastModeRequiresOwnRate?: boolean;
  /**
   * Rates for one request whose input exceeds `aboveInputTokens` (OpenAI
   * long context: the whole request moves to these rates). They may carry
   * their own `fastMode`. Applied only to usage marked `singleCall`, because
   * the threshold is per request, not per session.
   */
  readonly longContext?: Readonly<{
    readonly aboveInputTokens: number;
    readonly rates: Readonly<ModelCostEntry>;
  }>;
  /**
   * A price change the provider has announced: tokens billed at or after
   * `effectiveFromMs` (epoch milliseconds) use `rates`, which may announce a
   * later change of their own. `resolveModelCostEntry` returns the rates in
   * effect, so every caller prices with the rates of the moment it asks for.
   */
  readonly priceChange?: Readonly<{
    readonly effectiveFromMs: number;
    readonly rates: Readonly<ModelCostEntry>;
  }>;
  /** Free-form label for display. */
  readonly label?: string;
  /**
   * Explicitly declares a zero-rate entry as genuinely free (local runtime,
   * no metered billing). Budget admission treats such entries as priced at
   * $0 instead of estimated cost; zero-rate entries WITHOUT this flag use
   * a conservative estimate for admission.
   */
  readonly localZeroCost?: boolean;
  /** A policy estimate, never a published provider price. */
  readonly costEstimated?: boolean;
  /** Published catalog rates used until the provider reports the actual charge. */
  readonly catalogEstimate?: boolean;
}

export interface CostSummaryProcessLike {
  readonly stdout: { write: (value: string) => unknown };
  on(event: "exit", listener: () => void): unknown;
  off(event: "exit", listener: () => void): unknown;
}

/** Alibaba's pricing tiers use decimal K and bill the entire request. */
function qwenCurrentRates(rows: readonly QwenCurrentRate[]): Readonly<ModelCostEntry> {
  const [row, ...rest] = rows;
  if (row === undefined) throw new Error("Qwen pricing requires a rate row");
  return Object.freeze({
    inputUsdPer1K: row.input / 1000,
    outputUsdPer1K: row.output / 1000,
    ...(row.cached === undefined ? {} : {
      cachedInputUsdPer1K: row.cached / 1000,
      cachedInputIncludedInInputTokens: true,
    }),
    ...(rest[0] === undefined ? {} : {
      longContext: { aboveInputTokens: rest[0].aboveInputTokens, rates: qwenCurrentRates(rest) },
    }),
  });
}

export interface CostSummaryExitHookOptions {
  readonly processLike?: CostSummaryProcessLike;
  readonly shouldPrint?: () => boolean;
  readonly getSummary?: () => string;
}

export interface CostFpsMetrics {
  readonly averageFps?: number;
  readonly low1PctFps?: number;
}

export const DEFAULT_UNKNOWN_MODEL_COST: Readonly<ModelCostEntry> =
  Object.freeze({
    inputUsdPer1K: 0.005,
    outputUsdPer1K: 0.025,
    cachedInputUsdPer1K: 0.0005,
    cacheCreationUsdPer1K: 0.00625,
    webSearchUsdPerRequest: 0.01,
    label: "fallback",
    costEstimated: true,
  });

function openAiCostAliases(
  model: string,
  entry: ModelCostEntry,
): Record<string, ModelCostEntry> {
  return {
    [`openai:${model}`]: entry,
    [model]: entry,
    [`openai/${model}`]: entry,
    [`openrouter:openai/${model}`]: entry,
    [`openrouter:${model}`]: entry,
  };
}

/** Per 1M tokens: input, output, cached input, cache writes. */
type OpenAiRateRow = readonly [
  input: number,
  output: number,
  cachedInput?: number,
  cacheWrite?: number,
];

/**
 * Amazon Bedrock on-demand Standard prices in US East (N. Virginia), per 1M
 * tokens: input, output, then cache read and cache write where published.
 * Read 2026-10-17 from https://aws.amazon.com/bedrock/pricing/ and the AWS
 * Price List API (AmazonBedrock and AmazonBedrockFoundationModels offers for
 * us-east-1). Models with no in-region invoke there carry the US cross-region
 * rate, 10% above the global profile. Other regions can differ slightly.
 * Bedrock reports cache reads and writes apart from input tokens.
 */
const BEDROCK_ON_DEMAND_RATES: Readonly<Record<string, readonly number[]>> = Object.freeze({
  "amazon.nova-2-lite-v1:0": [0.33, 2.75, 0.0825, 0],
  "amazon.nova-lite-v1:0": [0.06, 0.24, 0.015, 0],
  "amazon.nova-micro-v1:0": [0.035, 0.14, 0.00875, 0],
  "amazon.nova-pro-v1:0": [0.8, 3.2, 0.2, 0],
  "anthropic.claude-sonnet-4-6": [3.3, 16.5, 0.33, 4.125],
  "deepseek.v3-v1:0": [0.58, 1.68],
  "deepseek.v3.2": [0.62, 1.85],
  "google.gemma-3-12b-it": [0.09, 0.29],
  "google.gemma-3-27b-it": [0.23, 0.38],
  "google.gemma-3-4b-it": [0.04, 0.08],
  "meta.llama3-1-70b-instruct-v1:0": [0.72, 0.72],
  "meta.llama3-1-8b-instruct-v1:0": [0.22, 0.22],
  "meta.llama4-maverick-17b-instruct-v1:0": [0.24, 0.97],
  "minimax.minimax-m2.1": [0.3, 1.2],
  "minimax.minimax-m2.5": [0.3, 1.2],
  "minimax.minimax-m2": [0.3, 1.2],
  "mistral.devstral-2-123b": [0.4, 2],
  "mistral.magistral-small-2509": [0.5, 1.5],
  "mistral.ministral-3-14b-instruct": [0.2, 0.2],
  "mistral.ministral-3-8b-instruct": [0.15, 0.15],
  "mistral.ministral-3-3b-instruct": [0.1, 0.1],
  "mistral.mistral-large-3-675b-instruct": [0.5, 1.5],
  "mistral.mistral-large-2402-v1:0": [4, 12],
  "mistral.mistral-small-2402-v1:0": [1, 3],
  "mistral.pixtral-large-2502-v1:0": [2, 6],
  "moonshotai.kimi-k2.5": [0.6, 3],
  "moonshot.kimi-k2-thinking": [0.6, 2.5],
  "moonshotai.kimi-k3": [3.3, 16.5, 0.33, 4.125],
  "nvidia.nemotron-nano-3-30b": [0.06, 0.24],
  "nvidia.nemotron-super-3-120b": [0.15, 0.65],
  "nvidia.nemotron-nano-12b-v2": [0.2, 0.6],
  "nvidia.nemotron-nano-9b-v2": [0.06, 0.23],
  "openai.gpt-oss-120b-1:0": [0.15, 0.6],
  "openai.gpt-oss-20b-1:0": [0.07, 0.3],
  "qwen.qwen3-235b-a22b-2507-v1:0": [0.22, 0.88],
  "qwen.qwen3-32b-v1:0": [0.15, 0.6],
  "qwen.qwen3-coder-30b-a3b-v1:0": [0.15, 0.6],
  "qwen.qwen3-coder-480b-a35b-v1:0": [0.45, 1.8],
  "qwen.qwen3-coder-next": [0.5, 1.2],
  "qwen.qwen3-next-80b-a3b": [0.15, 1.2],
  "qwen.qwen3-vl-235b-a22b": [0.53, 2.66],
  "writer.palmyra-vision-7b": [0.15, 0.6],
  "writer.palmyra-x4-v1:0": [2.5, 10],
  "writer.palmyra-x5-v1:0": [0.6, 6],
  "xai.grok-4.6": [2.2, 6.6, 0.55],
  "zai.glm-4.7-flash": [0.07, 0.4],
  "zai.glm-4.7": [0.6, 2.2],
  "zai.glm-5": [1, 3.2],
});

function bedrockCostEntries(): Record<string, ModelCostEntry> {
  return Object.fromEntries(Object.entries(BEDROCK_ON_DEMAND_RATES).map(([model, [input, output, cacheRead, cacheWrite]]) => [
    `amazon-bedrock:${model}`,
    Object.freeze({
      inputUsdPer1K: input! / 1000,
      outputUsdPer1K: output! / 1000,
      ...(cacheRead === undefined ? {} : { cachedInputUsdPer1K: cacheRead / 1000 }),
      ...(cacheWrite === undefined ? {} : { cacheCreationUsdPer1K: cacheWrite / 1000 }),
    }),
  ]));
}

/**
 * Calls a flat subscription or a free tier already covers: nothing is billed
 * per token, so a call's marginal cost is a known $0.
 */
const PLAN_INCLUDED: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0, outputUsdPer1K: 0, label: "plan", localZeroCost: true,
});
const FREE_TIER: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0, outputUsdPer1K: 0, label: "free", localZeroCost: true,
});

/**
 * Ollama Cloud per-token rates (input, cached input, output per 1M), read
 * 2026-10-20 from https://ollama.com/pricing (the Inkling, Kimi K3.1 Pro and
 * MiMo rows 2026-11-20; on that day Beam had a row of its own and Mistral
 * Large 4 had moved; Ergo, GLM 5.4, Hy4 and Nemotron 3.5 Super from models.dev,
 * 2026-12-25). Cloud usage bills per token
 * since 2026-08-31; plan credits pay for it first. The DeepSeek rows are the
 * peak rate, off-peak costs half. The price list names a family once
 * (deepseek-v4.1-flash covers its dated :1017 and :1214 snapshots).
 */
const OLLAMA_CLOUD_RATES: Readonly<Record<string, readonly [number, number | undefined, number]>> = Object.freeze({
  "beam": [0.125, 0.015, 0.4],
  "deepseek-v4.1-flash:1017": [0.3, 0.006, 1.2],
  "deepseek-v4.1-flash:1214": [0.3, 0.006, 1.2],
  "deepseek-v4-pro:0813": [1.32, 0.044, 3.96],
  "ergo": [1.1, 0.033, 3.3],
  "gemma4:31b": [0.14, 0.05, 0.4],
  "glm-5.2": [1.4, 0.26, 4.4],
  "glm-5.3": [1.4, 0.26, 4.4],
  "glm-5.3-flash": [0.15, 0.03, 0.5],
  "glm-5.4": [1.4, 0.26, 4.4],
  "hy4": [0.834, 0.042, 2.501],
  "gpt-oss:120b": [0.15, 0.014, 0.6],
  "gpt-oss:20b": [0.07, 0.035, 0.3],
  "inkling-2-small": [0.3, 0.03, 1],
  "kimi-k2.6": [0.95, 0.16, 4],
  "kimi-k2.7-code": [0.95, 0.19, 4],
  "kimi-k3": [3, 0.3, 15],
  "kimi-k3.1-pro": [2, 0.2, 10],
  "mimo-v2.6-flash": [0.14, 0.0028, 0.28],
  "mimo-v2.6-pro": [0.435, 0.0036, 0.87],
  "minimax-m2.7": [0.3, 0.06, 1.2],
  "minimax-m3": [0.6, 0.12, 2.4],
  "minimax-m3.1-flash": [0.15, 0.015, 0.6],
  "mistral-large-3:675b": [0.5, undefined, 1.5],
  "mistral-large-4": [0.7, 0.07, 2.1],
  "muse-spark-open": [1.25, 0.15, 4.25],
  "nemotron-3-nano:30b": [0.06, undefined, 0.24],
  "nemotron-3-super": [0.015, 0.015, 0.6],
  "nemotron-3-ultra": [0.1, 0.1, 3],
  "nemotron-3.5-super": [0.19, 0.025, 0.63],
});

function ollamaCloudCostEntries(): Record<string, ModelCostEntry> {
  return Object.fromEntries(Object.entries(OLLAMA_CLOUD_RATES).map(([model, [input, cached, output]]) => [
    `ollama-cloud:${model}`,
    Object.freeze({
      inputUsdPer1K: input / 1000,
      outputUsdPer1K: output / 1000,
      ...(cached === undefined ? {} : { cachedInputUsdPer1K: cached / 1000, cachedInputIncludedInInputTokens: true }),
    }),
  ]));
}

/** Copilot rates are independent of direct-provider fast/search charges.
 * https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
 * Reviewed 2026-09-29. Published long-context billing threshold: 272K inputs.
 */
function copilotCostAliases(
  model: string,
  [input, output, cachedInput, cacheWrite]: readonly [number, number, number, number],
  longContext?: readonly [number, number, number, number],
  longContextAboveInputTokens = 272_000,
): Readonly<Record<string, ModelCostEntry>> {
  const rates = ([i, o, c, w]: readonly [number, number, number, number]): ModelCostEntry => ({
    inputUsdPer1K: i / 1000, outputUsdPer1K: o / 1000,
    cachedInputUsdPer1K: c / 1000, cacheCreationUsdPer1K: w / 1000,
    cachedInputIncludedInInputTokens: true, cacheCreationIncludedInInputTokens: true,
  });
  const entry: ModelCostEntry = {
    ...rates([input, output, cachedInput, cacheWrite]),
    ...(longContext === undefined ? {} : { longContext: { aboveInputTokens: longContextAboveInputTokens, rates: rates(longContext) } }),
  };
  return Object.fromEntries([
    `github:${model}`, `github:copilot:${model}`, `github:github:copilot:${model}`,
  ].map(key => [key, entry]));
}

/** OpenAI bills a request over this many input tokens at long-context rates. */
const OPENAI_LONG_CONTEXT_ABOVE_INPUT_TOKENS = 272_000;

function openAiRates(
  [input, output, cachedInput, cacheWrite]: OpenAiRateRow,
  fast?: OpenAiRateRow,
): Readonly<ModelCostEntry> {
  return Object.freeze({
    inputUsdPer1K: input / 1000,
    outputUsdPer1K: output / 1000,
    ...(cachedInput !== undefined
      ? {
          cachedInputUsdPer1K: cachedInput / 1000,
          cachedInputIncludedInInputTokens: true,
        }
      : {}),
    ...(cacheWrite !== undefined
      ? {
          cacheCreationUsdPer1K: cacheWrite / 1000,
          cacheCreationIncludedInInputTokens: true,
        }
      : {}),
    webSearchUsdPerRequest: 0.01,
    ...(fast !== undefined ? { fastMode: openAiRates(fast) } : {}),
    fastModeRequiresOwnRate: true,
  });
}

/**
 * One OpenAI model's rows from the Standard and Fast tables of
 * developers.openai.com/api/docs/pricing. A missing Fast row, or a missing
 * Fast long-context row, is a tier OpenAI publishes no price for: a call
 * served there has no published price and uses the conservative estimate.
 */
function openAiTier(spec: {
  readonly standard: OpenAiRateRow;
  readonly fast?: OpenAiRateRow;
  readonly longContext?: {
    readonly standard: OpenAiRateRow;
    readonly fast?: OpenAiRateRow;
  };
}): Readonly<ModelCostEntry> {
  return Object.freeze({
    ...openAiRates(spec.standard, spec.fast),
    ...(spec.longContext !== undefined
      ? {
          longContext: Object.freeze({
            aboveInputTokens: OPENAI_LONG_CONTEXT_ABOVE_INPUT_TOKENS,
            rates: openAiRates(
              spec.longContext.standard,
              spec.longContext.fast,
            ),
          }),
        }
      : {}),
  });
}

// OpenAI rows from the Standard and Fast tables of
// developers.openai.com/api/docs/pricing, read 2026-09-23. A prompt over 272K
// input tokens bills the whole request at the long-context rates, cache
// writes on GPT-5.6 and later cost 1.25x input, and Fast mode (formerly
// priority processing) has its own table. GPT-5.3 Codex is in the grouped
// Codex table. o1-mini is no longer on the page and keeps its old rate.
// GPT-5.6 Sol left its promotional $4 / $20 for $5 / $30 (read 2026-12-23).
const COST_TIER_GPT_6_ASTRA = openAiTier({
  standard: [10, 50, 1, 12.5],
  fast: [20, 100, 2, 25],
  longContext: { standard: [20, 75, 2, 25], fast: [40, 150, 4, 50] },
});
const COST_TIER_GPT_6_SOL = openAiTier({
  standard: [2, 10, 0.2, 2.5],
  fast: [4, 20, 0.4, 5],
  longContext: { standard: [4, 15, 0.4, 5], fast: [8, 30, 0.8, 10] },
});
// GPT-6.2 Standard and Fast prices from developers.openai.com/api/docs/pricing.
// GPT-6.3 Astra has the same ones (2026-12-23).
const COST_TIER_GPT_6_2_ASTRA = openAiTier({
  standard: [8, 40, 0.4, 10],
  fast: [16, 80, 0.8, 20],
  longContext: { standard: [16, 60, 0.8, 20], fast: [32, 120, 1.6, 40] },
});
// Independently verified against /api/docs/models/gpt-6.1-sol and
// /api/docs/pricing on 2026-09-29. Cache reads are 5% of input, not 10%.
const COST_TIER_GPT_6_1_SOL = openAiTier({
  standard: [2, 10, 0.1, 2.5],
  fast: [4, 20, 0.2, 5],
  longContext: { standard: [4, 15, 0.2, 5], fast: [8, 30, 0.4, 10] },
});
// Verified against /api/docs/models/gpt-6.1-terra and /api/docs/pricing on
// 2026-10-28. Cache reads are 5% of input. Cache writes use the 30-minute
// rate: the Responses wire sends no prompt_cache_options, so the default
// 30m retention applies and the 12h write rate ($2.50) is never billed.
const COST_TIER_GPT_6_1_TERRA = openAiTier({
  standard: [1, 5, 0.05, 1.25],
  fast: [2, 10, 0.1, 2.5],
  longContext: { standard: [2, 7.5, 0.1, 2.5], fast: [4, 15, 0.2, 5] },
});
const COST_TIER_GPT_6_LUNA = openAiTier({
  standard: [0.1, 0.5, 0.01, 0.125],
  fast: [0.2, 1, 0.02, 0.25],
  longContext: { standard: [0.2, 0.75, 0.02, 0.25], fast: [0.4, 1.5, 0.04, 0.5] },
});
const COST_TIER_GPT_5_6_SOL = openAiTier({
  standard: [5, 30, 0.5, 6.25],
  fast: [10, 60, 1, 12.5],
  longContext: { standard: [10, 45, 1, 12.5], fast: [20, 90, 2, 25] },
});
const COST_TIER_GPT_5_6_TERRA = openAiTier({
  standard: [2, 12, 0.2, 2.5],
  fast: [4, 24, 0.4, 5],
  longContext: { standard: [4, 18, 0.4, 5], fast: [8, 36, 0.8, 10] },
});
const COST_TIER_GPT_5_6_LUNA = openAiTier({
  standard: [0.2, 1.2, 0.02, 0.25],
  fast: [0.4, 2.4, 0.04, 0.5],
  longContext: { standard: [0.4, 1.8, 0.04, 0.5], fast: [0.8, 3.6, 0.08, 1] },
});
const COST_TIER_GPT_5_5 = openAiTier({
  standard: [5, 30, 0.5],
  fast: [12.5, 75, 1.25],
  longContext: { standard: [10, 45, 1] },
});
const COST_TIER_GPT_5_5_PRO = openAiTier({
  standard: [30, 180],
  longContext: { standard: [60, 270] },
});
const COST_TIER_GPT_5_3_CODEX = openAiTier({
  standard: [1.75, 14, 0.175],
  fast: [3.5, 28, 0.35],
});
const COST_TIER_GPT_5_4 = openAiTier({
  standard: [2.5, 15, 0.25],
  fast: [5, 30, 0.5],
  longContext: { standard: [5, 22.5, 0.5] },
});
const COST_TIER_GPT_5_4_MINI = openAiTier({
  standard: [0.75, 4.5, 0.075],
  fast: [1.5, 9, 0.15],
});
const COST_TIER_GPT_5_4_NANO = openAiTier({ standard: [0.2, 1.25, 0.02] });
const COST_TIER_GPT_5_4_PRO = openAiTier({
  standard: [30, 180],
  longContext: { standard: [60, 270] },
});
const COST_TIER_GPT_5_2 = openAiTier({
  standard: [1.75, 14, 0.175],
  fast: [3.5, 28, 0.35],
});
const COST_TIER_GPT_5_2_PRO = openAiTier({ standard: [21, 168] });
const COST_TIER_GPT_5_1 = openAiTier({
  standard: [1.25, 10, 0.125],
  fast: [2.5, 20, 0.25],
});
const COST_TIER_GPT_5 = openAiTier({
  standard: [1.25, 10, 0.125],
  fast: [2.5, 20, 0.25],
});
const COST_TIER_GPT_5_MINI = openAiTier({
  standard: [0.25, 2, 0.025],
  fast: [0.45, 3.6, 0.045],
});
const COST_TIER_GPT_5_NANO = openAiTier({ standard: [0.05, 0.4, 0.005] });
const COST_TIER_GPT_5_PRO = openAiTier({ standard: [15, 120] });
const COST_TIER_GPT_4_1 = openAiTier({
  standard: [2, 8, 0.5],
  fast: [3.5, 14, 0.875],
});
const COST_TIER_GPT_4_1_MINI = openAiTier({
  standard: [0.4, 1.6, 0.1],
  fast: [0.7, 2.8, 0.175],
});
const COST_TIER_GPT_4_1_NANO = openAiTier({
  standard: [0.1, 0.4, 0.025],
  fast: [0.2, 0.8, 0.05],
});
const COST_TIER_GPT_4_TURBO = openAiTier({ standard: [10, 30] });
const COST_TIER_CHAT_LATEST = openAiTier({ standard: [5, 30, 0.5] });
const COST_TIER_GPT_4O = openAiTier({
  standard: [2.5, 10, 1.25],
  fast: [4.25, 17, 2.125],
});
const COST_TIER_GPT_4O_2024_05_13 = openAiTier({
  standard: [5, 15],
  fast: [8.75, 26.25],
});
const COST_TIER_GPT_4O_MINI = openAiTier({
  standard: [0.15, 0.6, 0.075],
  fast: [0.25, 1, 0.125],
});
const COST_TIER_O1 = openAiTier({ standard: [15, 60, 7.5] });
const COST_TIER_O1_MINI = openAiTier({ standard: [1.1, 4.4, 0.55] });
const COST_TIER_O1_PRO = openAiTier({ standard: [150, 600] });
const COST_TIER_O3 = openAiTier({
  standard: [2, 8, 0.5],
  fast: [3.5, 14, 0.875],
});
const COST_TIER_O3_PRO = openAiTier({ standard: [20, 80] });
const COST_TIER_O3_MINI = openAiTier({ standard: [1.1, 4.4, 0.55] });
const COST_TIER_O4_MINI = openAiTier({
  standard: [1.1, 4.4, 0.275],
  fast: [2, 8, 0.5],
});

/** A Gemini row in USD per 1M tokens: input, output, cached input. */
type GeminiRateRow = readonly [input: number, output: number, cachedInput: number];

/** Gemini Pro models bill a prompt over this many tokens at the long rates. */
const GEMINI_LONG_CONTEXT_ABOVE_INPUT_TOKENS = 200_000;

function geminiRates(
  [input, output, cachedInput]: GeminiRateRow,
): Readonly<ModelCostEntry> {
  return Object.freeze({
    inputUsdPer1K: input / 1000,
    outputUsdPer1K: output / 1000,
    // promptTokenCount includes the cachedContentTokenCount share
    // (ai.google.dev/api/generate-content#UsageMetadata).
    cachedInputUsdPer1K: cachedInput / 1000,
    cachedInputIncludedInInputTokens: true,
  });
}

function geminiTier(
  standard: GeminiRateRow,
  longContext?: GeminiRateRow,
): Readonly<ModelCostEntry> {
  return Object.freeze({
    ...geminiRates(standard),
    ...(longContext !== undefined
      ? {
          longContext: Object.freeze({
            aboveInputTokens: GEMINI_LONG_CONTEXT_ABOVE_INPUT_TOKENS,
            rates: geminiRates(longContext),
          }),
        }
      : {}),
  });
}

/**
 * A Gemini row the pricing page lists with an end date: `current` through the
 * day before `laterFrom` (YYYY-MM-DD), `later` from that day on. The page
 * gives no time zone, so the change applies from 00:00 UTC. That comes before
 * midnight Pacific, the zone of the Gemini API's daily quotas, so an estimate
 * around the change errs high, not low.
 */
function geminiDatedTier(
  current: GeminiRateRow,
  later: GeminiRateRow,
  laterFrom: string,
): Readonly<ModelCostEntry> {
  const effectiveFromMs = Date.parse(`${laterFrom}T00:00:00Z`);
  if (!Number.isFinite(effectiveFromMs)) {
    throw new Error(`Invalid Gemini price change date: ${laterFrom}`);
  }
  return Object.freeze({
    ...geminiRates(current),
    priceChange: Object.freeze({ effectiveFromMs, rates: geminiRates(later) }),
  });
}

// Gemini rows from the paid Standard table of
// ai.google.dev/gemini-api/docs/pricing, read 2026-10-28. Implicit caching
// is on by default for Gemini 2.5 and newer, so a repeated prefix bills at the
// cached rate. Text and image input rates only; audio input costs more on the
// Flash-Lite and 2.5 Flash rows.
// - Gemini 4 Argon and Carbon: $2 / $10 / $0.10 through 2026-11-30,
//   then $4 / $20 / $0.20. Carbon pricing verified 2026-11-11.
//   Implicit caching only; no free tier; no long-context tier.
// - 3.8 and 3.6 Flash: $0.75 / $3.75 / $0.075 through 2026-12-31, then
//   $1.50 / $7.50 / $0.15.
// - 3.7 Flash and 3.5 Flash are deprecated and served by 3.8 Flash and
//   3.6 Flash (changelog 2026-10-08), so they bill as those models. The page
//   no longer lists a 3.5 Flash price.
const COST_TIER_GEMINI_4_ARGON = geminiDatedTier([2, 10, 0.1], [4, 20, 0.2], "2026-12-01");
// Gemini 4 Hydrogen (pricing page, read 2026-11-15): $1.50 / $7.50 / $0.075,
// no end date, no long-context tier, implicit caching only; has a free tier.
const COST_TIER_GEMINI_4_HYDROGEN = geminiTier([1.5, 7.5, 0.075]);
// Gemini Neon (pricing page, read 2026-12-23): $3 / $15 / $0.15. Gemini Helium
// costs what Hydrogen costs. Implicit caching only, no long-context tier.
const COST_TIER_GEMINI_4_NEON = geminiTier([3, 15, 0.15]);
const COST_TIER_GEMINI_3_1_PRO = geminiTier([2, 12, 0.2], [4, 18, 0.4]);
const COST_TIER_GEMINI_3_FLASH = geminiDatedTier([0.75, 3.75, 0.075], [1.5, 7.5, 0.15], "2027-01-01");
const COST_TIER_GEMINI_3_FLASH_LITE = geminiTier([0.3, 2.5, 0.03]);
const COST_TIER_GEMINI_3_1_FLASH_LITE = geminiTier([0.25, 1.5, 0.025]);
const COST_TIER_GEMINI_3_FLASH_PREVIEW = geminiTier([0.5, 3, 0.05]);
const COST_TIER_GEMINI_2_5_PRO = geminiTier([1.25, 10, 0.125], [2.5, 15, 0.25]);
// Deprecated 2026-11-02: from 2026-12-01 the Gemini API answers requests for
// gemini-2.5-pro with gemini-3.8-flash and bills them at its rates
// (deprecations page). The new rates are lower and the page names no hour, so
// the row switches at 08:00 UTC on 2026-12-02, after December 1 has ended in
// every time zone Google could mean: an estimate around the change errs
// high, not low. Only the gemini: key carries the date; the bare id, which
// other routes can fall back to, keeps the 2.5 Pro rates. The gemini: key
// also prices Vertex AI, whose schedule for 2.5 Pro was not checked.
// gemini-2.5-flash goes to gemini-3.5-flash-lite the same day, whose rates
// equal the 2.5 Flash row, so that row needs no date.
const COST_TIER_GEMINI_2_5_PRO_ROUTED = Object.freeze({
  ...COST_TIER_GEMINI_2_5_PRO,
  priceChange: Object.freeze({
    effectiveFromMs: Date.parse("2026-12-02T08:00:00Z"),
    rates: COST_TIER_GEMINI_3_FLASH,
  }),
});
const COST_TIER_GEMINI_2_5_FLASH = geminiTier([0.3, 2.5, 0.03]);
const COST_TIER_GEMINI_2_5_FLASH_LITE = geminiTier([0.1, 0.4, 0.01]);

function geminiCostAliases(
  model: string,
  entry: Readonly<ModelCostEntry>,
): Record<string, Readonly<ModelCostEntry>> {
  return { [`gemini:${model}`]: entry, [model]: entry };
}

// Official DeepSeek API prices retrieved 2026-08-24:
// https://api-docs.deepseek.com/quick_start/pricing/
const COST_TIER_DEEPSEEK_V4_FLASH: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00014,
  outputUsdPer1K: 0.00028,
  cachedInputUsdPer1K: 0.0000028,
  cachedInputIncludedInInputTokens: true,
});
const COST_TIER_DEEPSEEK_V4_PRO: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.000435,
  outputUsdPer1K: 0.00087,
  cachedInputUsdPer1K: 0.000003625,
  cachedInputIncludedInInputTokens: true,
});

// Native estimates use peak rates. The display applies the off-peak discount.
// https://api-docs.deepseek.com/quick_start/pricing/
const COST_TIER_DEEPSEEK_V41_FLASH_NATIVE: Readonly<ModelCostEntry> = Object.freeze({
  ...DEEPSEEK_API_RATES["deepseek-flash"],
  // Since 2026-11-18 server web tools cost tokens only. Standalone Search/Fetch bill separately.
  webSearchUsdPerRequest: 0,
  cachedInputIncludedInInputTokens: true,
});
// A provider without its own rate can fall back to a bare Flash ID.
// Its web search fee did not change with the native API.
const COST_TIER_DEEPSEEK_FLASH_FALLBACK: Readonly<ModelCostEntry> = Object.freeze({
  ...COST_TIER_DEEPSEEK_V41_FLASH_NATIVE,
  webSearchUsdPerRequest: 0.00075,
});
const COST_TIER_DEEPSEEK_V4_PRO_NATIVE: Readonly<ModelCostEntry> = Object.freeze({
  ...DEEPSEEK_API_RATES["deepseek-v4-pro"],
  cachedInputIncludedInInputTokens: true,
});

// Managed AgenC route, at the rates the AgenC gateway reviewed for it on
// 2026-09-11 (agenc-backend operations record). The gateway pins one
// OpenRouter endpoint for this exact model, with fallback disabled, and
// charges AgenC credits (1,000,000 microunits per USD) at that endpoint's
// actual cost for each request. That charge can be lower than these rates, so
// the figure is an upper estimate of a call's credits. The account's credit
// usage is authoritative. Raise these rates if the gateway's review does.
const COST_TIER_AGENC_DEEPSEEK_V41_FLASH: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0003,
  outputUsdPer1K: 0.0012,
  cachedInputUsdPer1K: 0.00003,
  cachedInputIncludedInInputTokens: true,
});

// Official Mistral API prices retrieved 2026-08-24:
// https://docs.mistral.ai/inference/pricing
const COST_TIER_MISTRAL_MEDIUM_3_5: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0015,
  outputUsdPer1K: 0.0075,
  cachedInputUsdPer1K: 0.00015,
  cachedInputIncludedInInputTokens: true,
});

// Official Cerebras model/pricing pages retrieved 2026-09-04.
// Qwen's Developer rate is authoritative over the public endpoint's transient
// zero-price catalog value.
// https://inference-docs.cerebras.ai/models/qwen-3.8-27b
const COST_TIER_CEREBRAS_GPT_OSS_120B: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00035,
  outputUsdPer1K: 0.00075,
});
const COST_TIER_CEREBRAS_QWEN_38_27B: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00099,
  outputUsdPer1K: 0.00149,
});
const COST_TIER_CEREBRAS_GEMMA_4_31B: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00099,
  outputUsdPer1K: 0.00149,
});

// Official Z.AI list prices retrieved 2026-09-04. GLM-5.3-Flash has a
// temporary 50% launch discount; use the stable list rate so persisted budget
// estimates do not understate cost after the promotion ends.
// https://docs.z.ai/guides/overview/pricing
const COST_TIER_ZAI_GLM_53: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0014,
  outputUsdPer1K: 0.0044,
  cachedInputUsdPer1K: 0.00026,
  cachedInputIncludedInInputTokens: true,
});
const COST_TIER_ZAI_GLM_53_FLASH: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00015,
  outputUsdPer1K: 0.0005,
  cachedInputUsdPer1K: 0.00003,
  cachedInputIncludedInInputTokens: true,
});

// Official Moonshot global API prices rechecked 2026-10-23, including the
// newly published K3.1 rows: https://platform.kimi.ai/docs/pricing/chat
const COST_TIER_KIMI_K31_PRO: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.002,
  outputUsdPer1K: 0.01,
  cachedInputUsdPer1K: 0.0002,
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.002,
  cacheCreation1hUsdPer1K: 0.004,
  cacheCreationIncludedInInputTokens: true,
});
const COST_TIER_KIMI_K31_PRO_HIGHSPEED: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.004,
  outputUsdPer1K: 0.02,
  cachedInputUsdPer1K: 0.0002,
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.004,
  cacheCreation1hUsdPer1K: 0.008,
  cacheCreationIncludedInInputTokens: true,
});
const COST_TIER_KIMI_K3: Readonly<ModelCostEntry> = Object.freeze({
  // Automatic 5m cache writes are included in prompt_tokens, at the input rate.
  cacheCreationUsdPer1K: 0.003,
  cacheCreation1hUsdPer1K: 0.006,
  cacheCreationIncludedInInputTokens: true,
  inputUsdPer1K: 0.003,
  outputUsdPer1K: 0.015,
  cachedInputUsdPer1K: 0.0003,
  cachedInputIncludedInInputTokens: true,
});
const COST_TIER_KIMI_K27_CODE: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00095,
  outputUsdPer1K: 0.004,
  cachedInputUsdPer1K: 0.00019,
  cachedInputIncludedInInputTokens: true,
});
const COST_TIER_KIMI_K27_CODE_HIGHSPEED: Readonly<ModelCostEntry> =
  Object.freeze({
    inputUsdPer1K: 0.0019,
    outputUsdPer1K: 0.008,
    cachedInputUsdPer1K: 0.00038,
    cachedInputIncludedInInputTokens: true,
  });
const COST_TIER_KIMI_K26: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.00095,
  outputUsdPer1K: 0.004,
  cachedInputUsdPer1K: 0.00016,
  cachedInputIncludedInInputTokens: true,
});

const COST_TIER_SONNET: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.003,
  outputUsdPer1K: 0.015,
  cachedInputUsdPer1K: 0.0003,
  cacheCreationUsdPer1K: 0.00375,
  webSearchUsdPerRequest: 0.01,
});

// Legacy Opus tier ($15/$75 per Mtok) — applies ONLY to Opus 4.0 / 4.1.
const COST_TIER_OPUS_LEGACY: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.015,
  outputUsdPer1K: 0.075,
  cachedInputUsdPer1K: 0.0015,
  cacheCreationUsdPer1K: 0.01875,
  webSearchUsdPerRequest: 0.01,
});

// Current Opus tier ($5/$25 per Mtok) — Opus dropped to $5/$25 with 4.5, so 4.5
// through 4.8 (and later) bill here. Mirrors utils/modelCost.ts COST_TIER_5_25
// (the canonical AgenC pricing source of truth), expressed per-1K.
// MiniMax defines 512K as 524288 tokens in the Chat Completions reference.
// Its current rate card doubles the entire request above that input boundary.
// https://platform.minimax.io/docs/guides/pricing-paygo (2026-09-29)
const COST_TIER_MINIMAX_M3: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0003,
  outputUsdPer1K: 0.0012,
  cachedInputUsdPer1K: 0.00006,
  cachedInputIncludedInInputTokens: true,
  fastMode: Object.freeze({
    inputUsdPer1K: 0.00045,
    outputUsdPer1K: 0.0018,
    cachedInputUsdPer1K: 0.00009,
    cachedInputIncludedInInputTokens: true,
  }),
  longContext: Object.freeze({
    aboveInputTokens: 524_288,
    rates: Object.freeze({
      inputUsdPer1K: 0.0006,
      outputUsdPer1K: 0.0024,
      cachedInputUsdPer1K: 0.00012,
      cachedInputIncludedInInputTokens: true,
      fastMode: Object.freeze({
        inputUsdPer1K: 0.0009,
        outputUsdPer1K: 0.0036,
        cachedInputUsdPer1K: 0.00018,
        cachedInputIncludedInInputTokens: true,
      }),
    }),
  }),
});
const COST_TIER_MINIMAX_M2_7: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0003,
  outputUsdPer1K: 0.0012,
  cachedInputUsdPer1K: 0.00006,
  // MiniMax is served over Chat Completions, whose prompt_tokens include the
  // cached_tokens it also reports, as for the other Chat Completions tiers.
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.000375,
  webSearchUsdPerRequest: 0,
});
const COST_TIER_MINIMAX_M2_7_HIGHSPEED: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0006,
  outputUsdPer1K: 0.0024,
  cachedInputUsdPer1K: 0.00006,
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.000375,
  webSearchUsdPerRequest: 0,
});
const COST_TIER_MINIMAX_M2: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0003,
  outputUsdPer1K: 0.0012,
  cachedInputUsdPer1K: 0.00003,
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.000375,
  webSearchUsdPerRequest: 0,
});
const COST_TIER_MINIMAX_M2_HIGHSPEED: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0006,
  outputUsdPer1K: 0.0024,
  cachedInputUsdPer1K: 0.00003,
  cachedInputIncludedInInputTokens: true,
  cacheCreationUsdPer1K: 0.000375,
  webSearchUsdPerRequest: 0,
});

/** USD per million tokens: input, cached input, output. */
function minimaxRates(input: number, cached: number, output: number): Readonly<ModelCostEntry> {
  return Object.freeze({
    inputUsdPer1K: input / 1000, outputUsdPer1K: output / 1000,
    cachedInputUsdPer1K: cached / 1000, cachedInputIncludedInInputTokens: true,
  });
}

function minimaxCostAliases(
  model: string,
  entry: Readonly<ModelCostEntry>,
): Record<string, Readonly<ModelCostEntry>> {
  return { [`minimax:${model}`]: entry, [model]: entry };
}

const COST_TIER_OPUS_5_25: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.005,
  outputUsdPer1K: 0.025,
  cachedInputUsdPer1K: 0.0005,
  cacheCreationUsdPer1K: 0.00625,
  webSearchUsdPerRequest: 0.01,
});

// Fast mode (platform.claude.com fast-mode and pricing docs, 2026-09-22):
// Claude Opus 5 and Opus 4.8 at $10/$50, Opus 5.5 at $8/$40, each 2x its
// standard price. Prompt-caching multipliers apply on top, so cache reads
// and 5-minute writes keep each model's ratio to base input.
const COST_TIER_OPUS_5_25_FAST_10_50: Readonly<ModelCostEntry> = Object.freeze({
  ...COST_TIER_OPUS_5_25,
  fastMode: Object.freeze({
    inputUsdPer1K: 0.01,
    outputUsdPer1K: 0.05,
    cachedInputUsdPer1K: 0.001,
    cacheCreationUsdPer1K: 0.0125,
    webSearchUsdPerRequest: 0.01,
  }),
});

// Claude Opus 5.5 at $4/$20 (platform.claude.com pricing, 2026-09-22). Cache
// reads cost 0.05x base input ($0.20/MTok), not the usual 0.1x; the 5-minute
// cache write is the standard 1.25x ($5/MTok). Like the other tiers, the
// 1-hour write ($8/MTok) has no separate rate here.
const COST_TIER_OPUS_5_5_4_20: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.004,
  outputUsdPer1K: 0.02,
  cachedInputUsdPer1K: 0.0002,
  cacheCreationUsdPer1K: 0.005,
  webSearchUsdPerRequest: 0.01,
  fastMode: Object.freeze({
    inputUsdPer1K: 0.008,
    outputUsdPer1K: 0.04,
    cachedInputUsdPer1K: 0.0004,
    cacheCreationUsdPer1K: 0.01,
    webSearchUsdPerRequest: 0.01,
  }),
});

// Claude Opus 5.6 at Opus 5.5's standard prices (platform.claude.com pricing,
// 2026-12-23). The Claude API has no fast mode for it.
const COST_TIER_OPUS_5_6: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.004,
  outputUsdPer1K: 0.02,
  cachedInputUsdPer1K: 0.0002,
  cacheCreationUsdPer1K: 0.005,
  webSearchUsdPerRequest: 0.01,
});

// Claude Fable 5 / 5.1 at $10/$50 and Claude Sonnet 5 at $2/$10
// (platform.claude.com models overview, 2026-09-11).
const COST_TIER_FABLE_10_50: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.01,
  outputUsdPer1K: 0.05,
  cachedInputUsdPer1K: 0.001,
  cacheCreationUsdPer1K: 0.0125,
  webSearchUsdPerRequest: 0.01,
});
// Fable 5.1 discounts cache reads to $0.25/MTok; Fable 5 stays $1/MTok.
// Official per-model pricing pages checked 2026-09-29.
const COST_TIER_FABLE_5_1: Readonly<ModelCostEntry> = Object.freeze({
  ...COST_TIER_FABLE_10_50,
  cachedInputUsdPer1K: 0.00025,
});
// Fable 5.2 at $8/$40, cache reads at 0.025x base input ($0.20/MTok) and
// 5-minute writes at $10/MTok (platform.claude.com pricing, 2026-12-23).
const COST_TIER_FABLE_5_2: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.008,
  outputUsdPer1K: 0.04,
  cachedInputUsdPer1K: 0.0002,
  cacheCreationUsdPer1K: 0.01,
  webSearchUsdPerRequest: 0.01,
});
// Haiku 5.5 prices the whole request by total prompt tokens, including
// cache reads and both cache-write TTLs (official pricing, 2026-10-07).
const COST_TIER_HAIKU_5_5: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.0001, outputUsdPer1K: 0.0005,
  cachedInputUsdPer1K: 0.00001, cacheCreationUsdPer1K: 0.000125,
  cacheCreation1hUsdPer1K: 0.0002, webSearchUsdPerRequest: 0.01,
  longContext: Object.freeze({
    aboveInputTokens: 100_000,
    rates: Object.freeze({
      inputUsdPer1K: 0.0005, outputUsdPer1K: 0.0025,
      cachedInputUsdPer1K: 0.00005, cacheCreationUsdPer1K: 0.000625,
      cacheCreation1hUsdPer1K: 0.001, webSearchUsdPerRequest: 0.01,
    }),
  }),
});

const COST_TIER_SONNET_2_10: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.002,
  outputUsdPer1K: 0.01,
  cachedInputUsdPer1K: 0.0002,
  cacheCreationUsdPer1K: 0.0025,
  webSearchUsdPerRequest: 0.01,
});
// Sonnet 5.5 and 5.6 read the cache at 0.05x base input ($0.10/MTok)
// (platform.claude.com pricing, 2026-12-23); Sonnet 5 stays at 0.1x.
const COST_TIER_SONNET_5_5: Readonly<ModelCostEntry> = Object.freeze({
  ...COST_TIER_SONNET_2_10,
  cachedInputUsdPer1K: 0.0001,
});

/** grok-build-0.1 is on no price page: an illustrative rate, on the high side. */
const COST_TIER_GROK_BUILD: Readonly<ModelCostEntry> = Object.freeze({
  inputUsdPer1K: 0.003,
  outputUsdPer1K: 0.012,
  webSearchUsdPerRequest: 0.01,
});

/**
 * A Grok row of the text price table (docs.x.ai/developers/models, read
 * 2026-12-23) in USD per 1M tokens: input, cached input, output. Reasoning
 * bills at the output rate. xAI counts cached tokens inside the prompt tokens
 * it reports (its prompt caching docs: "prompt_tokens: 125 with
 * cached_tokens: 98"), so the cached part is billed at the cached rate only,
 * not also at the input rate. A request whose prompt reaches 200K tokens pays
 * twice as much for all of its tokens.
 *
 * `priority`: the Fast tier, service_tier "priority", bills every token type
 * at 2x, with the cache discount applied first, and only when the response
 * reports "priority" (docs.x.ai/developers/pricing, Priority Processing
 * Pricing, 2026-09-24). Server-side tool calls are not tokens and keep their
 * own rate.
 */
function grokTier([input, cached, output]: readonly [number, number, number], priority = false): Readonly<ModelCostEntry> {
  const rates = (times: number): Readonly<ModelCostEntry> => Object.freeze({
    inputUsdPer1K: input * times / 1000,
    outputUsdPer1K: output * times / 1000,
    cachedInputUsdPer1K: cached * times / 1000,
    cachedInputIncludedInInputTokens: true,
    webSearchUsdPerRequest: 0.01,
  });
  const at = (times: number): Readonly<ModelCostEntry> => priority ? { ...rates(times), fastMode: rates(times * 2) } : rates(times);
  return Object.freeze({ ...at(1), longContext: Object.freeze({ aboveInputTokens: 199_999, rates: Object.freeze(at(2)) }) });
}
const COST_TIER_GROK_4_6_AND_4_7 = grokTier([2, 0.5, 6], true);
const COST_TIER_GROK_45 = grokTier([2, 0.3, 6]);
/** Grok 4.3 and every Grok 4.20 model. */
const COST_TIER_GROK_4_3 = grokTier([1.25, 0.2, 2.5]);

/** Register a grok model under both its `xai:`-qualified and bare slug. */
function grokCostAliases(
  model: string,
  entry: ModelCostEntry,
): Record<string, ModelCostEntry> {
  return {
    [`xai:${model}`]: entry,
    [model]: entry,
  };
}

/**
 * Default model cost registry. Values are best-available public
 * pricing plus reasonable defaults for local providers (zero cost).
 *
 * Prices here are illustrative; override via `registerModelCost()`.
 */
export const DEFAULT_MODEL_COSTS: Readonly<Record<string, ModelCostEntry>> =
  Object.freeze({
    ...Object.fromEntries(QWEN_CURRENT_MODELS.flatMap((entry) => entry.rates === undefined
      ? [] : [[`qwen:${entry.model}`, qwenCurrentRates(entry.rates)]])),
    ...Object.fromEntries(Object.entries(QWEN_EXISTING_RATE_ROWS).map(([model, rates]) =>
      [`qwen:${model}`, qwenCurrentRates(rates)])),
    // Meta Model API USD/1M: standard 1.25 / 4.25 / 0.15 cached;
    // Contributor 0.10 / 0.20 / 0.002 cached. Verified 2026-09-27:
    // https://dev.meta.ai/docs/pricing-rate-limits
    // https://dev.meta.ai/models/muse-spark-1-2
    // Only exact released IDs: discovery of a future version uses an estimate.
    ...Object.fromEntries(["1.1", "1.2", "1.3"].flatMap(version =>
      (version === "1.1" ? [false] : [false, true]).map(contributor => [
        `meta:muse-spark-${version}${contributor ? "-contributor" : ""}`,
        {
          inputUsdPer1K: contributor ? 0.0001 : 0.00125,
          outputUsdPer1K: contributor ? 0.0002 : 0.00425,
          cachedInputUsdPer1K: contributor ? 0.000002 : 0.00015,
          cachedInputIncludedInInputTokens: true,
          webSearchUsdPerRequest: 0.0025,
        },
      ]),
    )),
    // Muse Ember 1.1, from models.dev (2026-12-25), which gives no higher rate
    // for long inputs. Web search as on every Muse model.
    "meta:muse-ember-1.1": {
      inputUsdPer1K: 0.00007,
      outputUsdPer1K: 0.00035,
      cachedInputUsdPer1K: 0.000002,
      cachedInputIncludedInInputTokens: true,
      webSearchUsdPerRequest: 0.0025,
    },
    // Muse Ember USD/1M: 0.10 input, 0.004 cached, 0.50 output up to 200K.
    // Above 200K input (including cache hits), the entire request costs 3x.
    // Standard mode only. Reviewed 2026-11-11:
    // https://dev.meta.ai/docs/pricing-rate-limits
    "meta:muse-ember-1.0": {
      inputUsdPer1K: 0.0001,
      outputUsdPer1K: 0.0005,
      cachedInputUsdPer1K: 0.000004,
      cachedInputIncludedInInputTokens: true,
      webSearchUsdPerRequest: 0.0025,
      longContext: {
        aboveInputTokens: 200_000,
        rates: {
          inputUsdPer1K: 0.0003,
          outputUsdPer1K: 0.0015,
          cachedInputUsdPer1K: 0.000012,
          cachedInputIncludedInInputTokens: true,
          webSearchUsdPerRequest: 0.0025,
        },
      },
    },
    // Muse Wonder USD/1M: 4.00 input, 0.20 cached input, 20.00 output; no
    // Contributor mode on the Model API. Verified 2026-10-12:
    // https://dev.meta.ai/docs/pricing-rate-limits
    "meta:muse-wonder-1.0": {
      inputUsdPer1K: 0.004,
      outputUsdPer1K: 0.02,
      cachedInputUsdPer1K: 0.0002,
      cachedInputIncludedInInputTokens: true,
      webSearchUsdPerRequest: 0.0025,
    },
    // Ollama peak rate (off-peak is cheaper), verified 2026-09-27:
    // https://www.ollama.com/pricing
    "ollama-cloud:deepseek-v4.1-flash": {
      inputUsdPer1K: 0.0003, outputUsdPer1K: 0.0012,
      cachedInputUsdPer1K: 0.000006, cachedInputIncludedInInputTokens: true,
    },
    // QwenCloud international/Singapore endpoint, verified 2026-09-27:
    // https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max
    "qwen:qwen3.8-max": {
      inputUsdPer1K: 0.002, outputUsdPer1K: 0.006,
      cachedInputUsdPer1K: 0.00025, cachedInputIncludedInInputTokens: true,
      cacheCreationUsdPer1K: 0.0025, cacheCreationIncludedInInputTokens: true,
    },
    "xai:grok-4-fast": {
      inputUsdPer1K: 0.002,
      outputUsdPer1K: 0.01,
      webSearchUsdPerRequest: 0.01,
    },
    "grok-4-fast": {
      inputUsdPer1K: 0.002,
      outputUsdPer1K: 0.01,
      webSearchUsdPerRequest: 0.01,
    },
    "xai:grok-4-1-fast-non-reasoning": {
      inputUsdPer1K: 0.002,
      outputUsdPer1K: 0.01,
      webSearchUsdPerRequest: 0.01,
    },
    "grok-4-1-fast-non-reasoning": {
      inputUsdPer1K: 0.002,
      outputUsdPer1K: 0.01,
      webSearchUsdPerRequest: 0.01,
    },
    // The grok catalog, each by name, so that no variant takes the price of
    // another through the prefix routes below.
    ...grokCostAliases("grok-4.7", COST_TIER_GROK_4_6_AND_4_7),
    ...grokCostAliases("grok-4.6", COST_TIER_GROK_4_6_AND_4_7),
    ...grokCostAliases("grok-4.5", COST_TIER_GROK_45),
    ...grokCostAliases("grok-4.3", COST_TIER_GROK_4_3),
    ...grokCostAliases("grok-4.20-0309-reasoning", COST_TIER_GROK_4_3),
    ...grokCostAliases("grok-4.20-0309-non-reasoning", COST_TIER_GROK_4_3),
    ...grokCostAliases("grok-4.20-multi-agent-0309", COST_TIER_GROK_4_3),
    ...grokCostAliases("grok-build-0.1", COST_TIER_GROK_BUILD),
    ...openAiCostAliases("gpt-6-astra", COST_TIER_GPT_6_ASTRA),
    ...openAiCostAliases("gpt-6-sol", COST_TIER_GPT_6_SOL),
    "openai:gpt-6.3-astra": COST_TIER_GPT_6_2_ASTRA,
    "openai:gpt-6.2-astra": COST_TIER_GPT_6_2_ASTRA,
    // GPT-6.2 Sol has the same Standard, Fast and long-context rates as 6.1 Sol.
    "openai:gpt-6.2-sol": COST_TIER_GPT_6_1_SOL,
    ...openAiCostAliases("gpt-6.1-sol", COST_TIER_GPT_6_1_SOL),
    ...openAiCostAliases("gpt-6.1-terra", COST_TIER_GPT_6_1_TERRA),
    ...openAiCostAliases("gpt-6-luna", COST_TIER_GPT_6_LUNA),
    ...openAiCostAliases("gpt-5.6-sol", COST_TIER_GPT_5_6_SOL),
    ...openAiCostAliases("gpt-5.6-terra", COST_TIER_GPT_5_6_TERRA),
    ...openAiCostAliases("gpt-5.6-luna", COST_TIER_GPT_5_6_LUNA),
    ...openAiCostAliases("gpt-5.5", COST_TIER_GPT_5_5),
    ...openAiCostAliases("gpt-5.5-pro", COST_TIER_GPT_5_5_PRO),
    ...openAiCostAliases("gpt-5.3-codex", COST_TIER_GPT_5_3_CODEX),
    ...openAiCostAliases("gpt-5.4", COST_TIER_GPT_5_4),
    // OpenAI publishes no rate for the auto-review model; its 2026-04-30
    // alignment post names GPT-5.4 Thinking as the reviewer.
    ...openAiCostAliases("codex-auto-review", COST_TIER_GPT_5_4),
    ...openAiCostAliases("gpt-5.4-mini", COST_TIER_GPT_5_4_MINI),
    ...openAiCostAliases("gpt-5.4-nano", COST_TIER_GPT_5_4_NANO),
    ...openAiCostAliases("gpt-5.4-pro", COST_TIER_GPT_5_4_PRO),
    ...openAiCostAliases("gpt-5.2", COST_TIER_GPT_5_2),
    ...openAiCostAliases("gpt-5.2-pro", COST_TIER_GPT_5_2_PRO),
    ...openAiCostAliases("gpt-5.1", COST_TIER_GPT_5_1),
    ...openAiCostAliases("gpt-5", COST_TIER_GPT_5),
    ...openAiCostAliases("gpt-5-mini", COST_TIER_GPT_5_MINI),
    ...openAiCostAliases("gpt-5-nano", COST_TIER_GPT_5_NANO),
    ...openAiCostAliases("gpt-5-pro", COST_TIER_GPT_5_PRO),
    ...openAiCostAliases("gpt-4.1", COST_TIER_GPT_4_1),
    ...openAiCostAliases("gpt-4.1-mini", COST_TIER_GPT_4_1_MINI),
    ...openAiCostAliases("gpt-4.1-nano", COST_TIER_GPT_4_1_NANO),
    ...openAiCostAliases("gpt-4-turbo", COST_TIER_GPT_4_TURBO),
    ...openAiCostAliases("chat-latest", COST_TIER_CHAT_LATEST),
    ...openAiCostAliases("gpt-4o", COST_TIER_GPT_4O),
    ...openAiCostAliases("gpt-4o-2024-05-13", COST_TIER_GPT_4O_2024_05_13),
    ...openAiCostAliases("gpt-4o-mini", COST_TIER_GPT_4O_MINI),
    ...openAiCostAliases("o1", COST_TIER_O1),
    ...openAiCostAliases("o1-preview", COST_TIER_O1),
    ...openAiCostAliases("o1-mini", COST_TIER_O1_MINI),
    ...openAiCostAliases("o1-pro", COST_TIER_O1_PRO),
    ...openAiCostAliases("o3", COST_TIER_O3),
    ...openAiCostAliases("o3-pro", COST_TIER_O3_PRO),
    ...openAiCostAliases("o3-mini", COST_TIER_O3_MINI),
    ...openAiCostAliases("o4-mini", COST_TIER_O4_MINI),
    "anthropic:claude-fable-5-2": COST_TIER_FABLE_5_2,
    "claude-fable-5-2": COST_TIER_FABLE_5_2,
    "anthropic:claude-fable-5-1": COST_TIER_FABLE_5_1,
    "claude-fable-5-1": COST_TIER_FABLE_5_1,
    "anthropic:claude-fable-5": COST_TIER_FABLE_10_50,
    "claude-fable-5": COST_TIER_FABLE_10_50,
    "anthropic:claude-opus-5-6": COST_TIER_OPUS_5_6,
    "claude-opus-5-6": COST_TIER_OPUS_5_6,
    "anthropic:claude-opus-5-5": COST_TIER_OPUS_5_5_4_20,
    "claude-opus-5-5": COST_TIER_OPUS_5_5_4_20,
    "anthropic:claude-opus-5": COST_TIER_OPUS_5_25_FAST_10_50,
    "claude-opus-5": COST_TIER_OPUS_5_25_FAST_10_50,
    "anthropic:claude-sonnet-5-6": COST_TIER_SONNET_5_5,
    "claude-sonnet-5-6": COST_TIER_SONNET_5_5,
    "anthropic:claude-sonnet-5-5": COST_TIER_SONNET_5_5,
    "claude-sonnet-5-5": COST_TIER_SONNET_5_5,
    "anthropic:claude-sonnet-5": COST_TIER_SONNET_2_10,
    "claude-sonnet-5": COST_TIER_SONNET_2_10,
    "anthropic:claude-sonnet-4-6": COST_TIER_SONNET,
    "claude-sonnet-4-6": COST_TIER_SONNET,
    "anthropic:claude-sonnet-4-5": COST_TIER_SONNET,
    "claude-sonnet-4-5": COST_TIER_SONNET,
    // Current Opus generation (4.5-4.8) at $5/$25. canonicalModel routes the
    // whole modern family to claude-opus-4-8; the explicit slugs below keep the
    // exact-match lookup (which precedes canonical) on the same tier.
    "anthropic:claude-opus-4-8": COST_TIER_OPUS_5_25_FAST_10_50,
    "claude-opus-4-8": COST_TIER_OPUS_5_25_FAST_10_50,
    "anthropic:claude-opus-4-7": COST_TIER_OPUS_5_25,
    "claude-opus-4-7": COST_TIER_OPUS_5_25,
    "anthropic:claude-opus-4-7-1m": COST_TIER_OPUS_5_25,
    "claude-opus-4-7-1m": COST_TIER_OPUS_5_25,
    "anthropic:claude-opus-4-6": COST_TIER_OPUS_5_25,
    "claude-opus-4-6": COST_TIER_OPUS_5_25,
    "anthropic:claude-opus-4-5": COST_TIER_OPUS_5_25,
    "claude-opus-4-5": COST_TIER_OPUS_5_25,
    // Legacy Opus (4.0 / 4.1) remain $15/$75.
    "anthropic:claude-opus-4-1": COST_TIER_OPUS_LEGACY,
    "claude-opus-4-1": COST_TIER_OPUS_LEGACY,
    "anthropic:claude-opus-4": COST_TIER_OPUS_LEGACY,
    "claude-opus-4": COST_TIER_OPUS_LEGACY,
    "anthropic:claude-haiku-5-5": COST_TIER_HAIKU_5_5,
    "claude-haiku-5-5": COST_TIER_HAIKU_5_5,
    "anthropic:claude-haiku-4-5": {
      inputUsdPer1K: 0.001,
      outputUsdPer1K: 0.005,
      cachedInputUsdPer1K: 0.0001,
      cacheCreationUsdPer1K: 0.00125,
      webSearchUsdPerRequest: 0.01,
    },
    "claude-haiku-4-5": {
      inputUsdPer1K: 0.001,
      outputUsdPer1K: 0.005,
      cachedInputUsdPer1K: 0.0001,
      cacheCreationUsdPer1K: 0.00125,
      webSearchUsdPerRequest: 0.01,
    },
    ...copilotCostAliases("gpt-6-astra", [10, 50, 1, 12.5], [20, 75, 2, 25]),
    ...copilotCostAliases("gpt-6-sol", [2, 10, 0.2, 2.5], [4, 15, 0.4, 5]),
    ...copilotCostAliases("gpt-6-luna", [0.1, 0.5, 0.01, 0.125], [0.2, 0.75, 0.02, 0.25]),
    ...copilotCostAliases("claude-opus-5.5", [4, 20, 0.2, 5]),
    // The other models of today's list, from models.dev (`github-copilot`,
    // 2026-12-25). Rows without a cache-write price bill writes as input.
    ...copilotCostAliases("gpt-5.3-codex", [1.75, 14, 0.175, 1.75]),
    ...copilotCostAliases("gpt-5.4-nano", [0.2, 1.25, 0.02, 0.2]),
    ...copilotCostAliases("gpt-5.6-luna", [0.2, 1.2, 0.02, 0.25], [0.4, 1.8, 0.04, 0.5], 200_000),
    ...copilotCostAliases("gpt-5.6-sol", [4, 20, 0.4, 5], [8, 30, 0.8, 10]),
    ...copilotCostAliases("gpt-6.1-sol", [2, 10, 0.1, 2.5], [4, 15, 0.2, 5]),
    ...copilotCostAliases("gpt-6.1-terra", [1, 5, 0.05, 1.25], [2, 7.5, 0.1, 2.5]),
    ...copilotCostAliases("gpt-6.2-astra", [8, 40, 0.4, 10], [16, 60, 0.8, 20]),
    ...copilotCostAliases("gpt-6.2-sol", [2, 10, 0.1, 2.5], [4, 15, 0.2, 5]),
    ...copilotCostAliases("gpt-6.3-astra", [8, 40, 0.4, 10], [16, 60, 0.8, 20]),
    ...copilotCostAliases("claude-fable-5.1", [10, 50, 0.25, 12.5]),
    ...copilotCostAliases("claude-fable-5.2", [8, 40, 0.2, 10]),
    ...copilotCostAliases("claude-haiku-5.5", [0.1, 0.5, 0.01, 0.125], [0.5, 2.5, 0.05, 0.625], 100_000),
    ...copilotCostAliases("claude-opus-5.6", [4, 20, 0.2, 5]),
    ...copilotCostAliases("claude-sonnet-5", [2, 10, 0.2, 2.5]),
    ...copilotCostAliases("claude-sonnet-5.5", [2, 10, 0.1, 2.5]),
    ...copilotCostAliases("claude-sonnet-5.6", [2, 10, 0.1, 2.5]),
    ...copilotCostAliases("gemini-4-carbon", [4, 20, 0.2, 4]),
    ...copilotCostAliases("gemini-4-hydrogen", [1.5, 7.5, 0.075, 1.5]),
    ...copilotCostAliases("gemini-4-neon", [3, 15, 0.15, 3]),
    ...copilotCostAliases("gemini-helium", [1.5, 7.5, 0.075, 1.5]),
    ...copilotCostAliases("mai-code-2", [1, 5, 0.05, 1]),
    ...copilotCostAliases("mai-code-2-flash", [0.1, 0.5, 0.01, 0.1]),
    ...copilotCostAliases("kimi-k3.1-pro", [2, 10, 0.2, 2]),
    ...copilotCostAliases("grok-4.5", [2, 6, 0.5, 2], [4, 12, 1, 4], 200_000),
    ...copilotCostAliases("grok-4.7", [2, 6, 0.5, 2], [4, 12, 1, 4], 200_000),
    // Retired from Copilot, kept for the cost of older sessions (read
    // 2026-10-17). Grok 4.6 bills above 200K input at its long-context rate.
    ...copilotCostAliases("claude-haiku-4.5", [1, 5, 0.1, 1.25]),
    ...copilotCostAliases("gemini-3.7-flash", [0.75, 3.75, 0.075, 0.75]),
    ...copilotCostAliases("mai-code-1.1-flash", [0.2, 1.2, 0.02, 0.2]),
    ...copilotCostAliases("kimi-k3", [3, 15, 0.3, 3]),
    ...copilotCostAliases("grok-4.6", [2, 6, 0.5, 2], [4, 12, 1, 4], 200_000),
    // docs.abliteration.ai/pricing, 2026-10-22: cache reads at 10% of input,
    // no cache-write premium. A key's live list replaces these
    // (published-model-costs).
    ...Object.fromEntries(ABLITERATION_MODELS.flatMap(model => model.cost ? [[`abliteration:${model.model}`, model.cost]] : [])),
    // Groq published per-token prices, checked 2026-09-29.
    ...Object.fromEntries(VENICE_MODELS.flatMap(model => model.cost ? [[`venice:${model.model}`, model.cost]] : [])),
    // https://console.groq.com/docs/models
    // Retired shared Llama and enterprise-preview MiniMax prices are unknown.
    "groq:openai/gpt-oss-120b": { inputUsdPer1K: 0.00015, outputUsdPer1K: 0.0006 },
    "groq:openai/gpt-oss-20b": { inputUsdPer1K: 0.000075, outputUsdPer1K: 0.0003 },
    "groq:qwen/qwen3.8-27b": { inputUsdPer1K: 0.0008, outputUsdPer1K: 0.004 },
    "deepseek:deepseek-flash": COST_TIER_DEEPSEEK_V41_FLASH_NATIVE,
    "deepseek-flash": COST_TIER_DEEPSEEK_FLASH_FALLBACK,
    "deepseek:deepseek-v4-flash": COST_TIER_DEEPSEEK_V41_FLASH_NATIVE,
    "deepseek-v4-flash": COST_TIER_DEEPSEEK_FLASH_FALLBACK,
    "deepseek:deepseek-v4-flash-vision-exp": COST_TIER_DEEPSEEK_V41_FLASH_NATIVE,
    "deepseek-v4-flash-vision-exp": COST_TIER_DEEPSEEK_FLASH_FALLBACK,
    "deepseek/deepseek-v4-flash": COST_TIER_DEEPSEEK_V4_FLASH,
    "openrouter:deepseek/deepseek-v4-flash": COST_TIER_DEEPSEEK_V4_FLASH,
    "deepseek:deepseek-v4-pro": COST_TIER_DEEPSEEK_V4_PRO_NATIVE,
    "deepseek-v4-pro": COST_TIER_DEEPSEEK_V4_PRO_NATIVE,
    "deepseek/deepseek-v4-pro": COST_TIER_DEEPSEEK_V4_PRO,
    "openrouter:deepseek/deepseek-v4-pro": COST_TIER_DEEPSEEK_V4_PRO,
    "cerebras:gpt-oss-120b": COST_TIER_CEREBRAS_GPT_OSS_120B,
    "cerebras:qwen-3.8-27b": COST_TIER_CEREBRAS_QWEN_38_27B,
    "cerebras:gemma-4-31b": COST_TIER_CEREBRAS_GEMMA_4_31B,
    // https://inference-docs.cerebras.ai/models/inkling-2-small (2026-12-25)
    "cerebras:inkling-2-small": { inputUsdPer1K: 0.00019, outputUsdPer1K: 0.0015 },
    // https://docs.z.ai/guides/overview/pricing (2026-09-29).
    // Z.AI's pricing page has no GLM-5-Turbo row; this is the price OpenRouter
    // lists for z-ai/glm-5-turbo, served by Z.AI (checked 2026-10-17).
    "zai:glm-5-turbo": {
      inputUsdPer1K: 0.0012, outputUsdPer1K: 0.004,
      cachedInputUsdPer1K: 0.00024, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-5.2": {
      inputUsdPer1K: 0.0014, outputUsdPer1K: 0.0044,
      cachedInputUsdPer1K: 0.00026, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-5.1": {
      inputUsdPer1K: 0.0014, outputUsdPer1K: 0.0044,
      cachedInputUsdPer1K: 0.00026, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-5": {
      inputUsdPer1K: 0.001, outputUsdPer1K: 0.0032,
      cachedInputUsdPer1K: 0.0002, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-4.7": {
      inputUsdPer1K: 0.0006, outputUsdPer1K: 0.0022,
      cachedInputUsdPer1K: 0.00011, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-4.6": {
      inputUsdPer1K: 0.0006, outputUsdPer1K: 0.0022,
      cachedInputUsdPer1K: 0.00011, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-4.5": {
      inputUsdPer1K: 0.0006, outputUsdPer1K: 0.0022,
      cachedInputUsdPer1K: 0.00011, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-4.5-air": {
      inputUsdPer1K: 0.0002, outputUsdPer1K: 0.0011,
      cachedInputUsdPer1K: 3e-05, cachedInputIncludedInInputTokens: true,
    },
    // https://docs.z.ai/guides/overview/pricing (2026-12-25)
    "zai:glm-5.4": {
      inputUsdPer1K: 0.0014, outputUsdPer1K: 0.0044,
      cachedInputUsdPer1K: 0.00026, cachedInputIncludedInInputTokens: true,
    },
    "zai:glm-5.3": COST_TIER_ZAI_GLM_53,
    "zai:glm-5.3-flash": COST_TIER_ZAI_GLM_53_FLASH,
    // https://docs.z.ai/guides/overview/pricing (2026-09-29)
    "zai:glm-5.3-flashx": {
      inputUsdPer1K: 0.00037,
      outputUsdPer1K: 0.00125,
      cachedInputUsdPer1K: 0.000075,
      cachedInputIncludedInInputTokens: true,
    },
    // Singapore Pay-As-You-Go model pages, retrieved 2026-09-29.
    "qwen:qwen3.8-27b": {
      inputUsdPer1K: 0.0005, outputUsdPer1K: 0.003,
      cachedInputUsdPer1K: 0.0001, cachedInputIncludedInInputTokens: true,
    },
    // https://www.alibabacloud.com/help/en/model-studio/model-pricing
    "qwen:qwen3.8-omni-flash": {
      inputUsdPer1K: 0.00015, outputUsdPer1K: 0.00047,
      cachedInputUsdPer1K: 0.000016, cachedInputIncludedInInputTokens: true,
    },
    "qwen:qwen3.8-2.4t-a95b": {
      inputUsdPer1K: 0.002, outputUsdPer1K: 0.006,
      cachedInputUsdPer1K: 0.00025, cachedInputIncludedInInputTokens: true,
    },
    "kimi:kimi-k3": COST_TIER_KIMI_K3,
    "kimi:kimi-k3.1-pro": COST_TIER_KIMI_K31_PRO,
    "kimi:kimi-k3.1-pro-highspeed": COST_TIER_KIMI_K31_PRO_HIGHSPEED,
    "kimi:kimi-k2.7-code": COST_TIER_KIMI_K27_CODE,
    "kimi:kimi-k2.7-code-highspeed": COST_TIER_KIMI_K27_CODE_HIGHSPEED,
    "kimi:kimi-k2.6": COST_TIER_KIMI_K26,
    // Gemini rates and sources sit with the COST_TIER_GEMINI_* rows above.
    ...geminiCostAliases("gemini-4-argon", COST_TIER_GEMINI_4_ARGON),
    ...geminiCostAliases("gemini-4-carbon", COST_TIER_GEMINI_4_ARGON),
    ...geminiCostAliases("gemini-4-neon", COST_TIER_GEMINI_4_NEON),
    ...geminiCostAliases("gemini-helium", COST_TIER_GEMINI_4_HYDROGEN),
    ...geminiCostAliases("gemini-4-hydrogen", COST_TIER_GEMINI_4_HYDROGEN),
    ...geminiCostAliases("gemini-3.1-pro-preview", COST_TIER_GEMINI_3_1_PRO),
    ...geminiCostAliases("gemini-3.1-pro-preview-customtools", COST_TIER_GEMINI_3_1_PRO),
    // Gemma is free-only on the Gemini API pricing page (2026-09-29).
    ...geminiCostAliases("gemma-4-31b-it", geminiTier([0, 0, 0])),
    ...geminiCostAliases("gemma-4-26b-a4b-it", geminiTier([0, 0, 0])),
    // Standard launch rates through 2026-12-31, then $2 / $10 / $0.20.
    ...geminiCostAliases("gemini-robotics-er-2-preview", geminiDatedTier([1, 5, 0.1], [2, 10, 0.2], "2027-01-01")),
    ...geminiCostAliases("gemini-3.8-flash", COST_TIER_GEMINI_3_FLASH),
    ...geminiCostAliases("gemini-3.7-flash", COST_TIER_GEMINI_3_FLASH),
    ...geminiCostAliases("gemini-3.6-flash", COST_TIER_GEMINI_3_FLASH),
    ...geminiCostAliases("gemini-3.5-flash", COST_TIER_GEMINI_3_FLASH),
    ...geminiCostAliases("gemini-3.5-flash-lite", COST_TIER_GEMINI_3_FLASH_LITE),
    ...geminiCostAliases("gemini-3.1-flash-lite", COST_TIER_GEMINI_3_1_FLASH_LITE),
    // Shut down as a model; the id is still answered by gemini-3.1-flash-lite.
    ...geminiCostAliases("gemini-3.1-flash-lite-preview", COST_TIER_GEMINI_3_1_FLASH_LITE),
    ...geminiCostAliases("gemini-3-flash-preview", COST_TIER_GEMINI_3_FLASH_PREVIEW),
    ...geminiCostAliases("gemini-2.5-pro", COST_TIER_GEMINI_2_5_PRO),
    "gemini:gemini-2.5-pro": COST_TIER_GEMINI_2_5_PRO_ROUTED,
    ...geminiCostAliases("gemini-2.5-flash", COST_TIER_GEMINI_2_5_FLASH),
    ...geminiCostAliases("gemini-2.5-flash-lite", COST_TIER_GEMINI_2_5_FLASH_LITE),
    ...Object.fromEntries(MISTRAL_CHAT_MODELS.flatMap((entry) => {
      const rates: ModelCostEntry = {
        inputUsdPer1K: entry.rates[0] / 1000,
        outputUsdPer1K: entry.rates[1] / 1000,
        ...(entry.free ? { localZeroCost: true } : {}),
        ...(entry.rates[2] === undefined ? {} : {cachedInputUsdPer1K: entry.rates[2] / 1000, cachedInputIncludedInInputTokens: true}),
      };
      return [entry.model, ...entry.aliases].map((model) => [`mistral:${model}`, rates]);
    })),
    "mistral-medium-latest": COST_TIER_MISTRAL_MEDIUM_3_5,
    // NVIDIA's hosted NIM endpoints are free to Developer Program members;
    // production use is licensed per GPU, never billed per token.
    // https://docs.api.nvidia.com/nim/docs/product (checked 2026-10-17)
    "nvidia-nim": FREE_TIER,
    "nvidia/llama-3.1-nemotron-70b-instruct": DEFAULT_UNKNOWN_MODEL_COST,
    // Flat subscriptions with no per-token overage, checked 2026-10-17:
    // https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
    // https://docs.z.ai/devpack/overview
    "qwen-token-plan": PLAN_INCLUDED,
    // Credits still accrue, including thinking; $0 denotes no per-call USD
    // overage, not free usage. Alibaba publishes no fixed Credits/token rate.
    ...Object.fromEntries(QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS.map(model => [`qwen-token-plan:${model}`, PLAN_INCLUDED])),
    "zai-coding-plan": PLAN_INCLUDED,
    // Served only through the Grok Build CLI, billed to the user's Grok plan.
    "grok:grok-composer-2.5-fast": PLAN_INCLUDED,
    ...ollamaCloudCostEntries(),
    // MiniMax pay-as-you-go (platform.minimax.io/docs/guides/pricing-paygo,
    // 2026-09-29, standard tier, prompts up to 512k): M3 $0.30/$1.20 per M
    // with $0.06 cache reads; M2.7 the same; the other M2 generations read
    // cache at $0.03; every highspeed variant doubles input and output.
    // M2 cache writes are $0.375 per M. M3 has no published write fee.
    ...minimaxCostAliases("MiniMax-M3", COST_TIER_MINIMAX_M3),
    // platform.minimax.io/docs/pricing/overview.md, 2026-12-25.
    ...minimaxCostAliases("MiniMax-M4", minimaxRates(0.8, 0.05, 3.1)),
    ...minimaxCostAliases("MiniMax-M4-Highspeed", minimaxRates(1.6, 0.1, 6.2)),
    ...minimaxCostAliases("MiniMax-M3.1-Flash", minimaxRates(0.15, 0.015, 0.6)),
    ...minimaxCostAliases("MiniMax-M2.7", COST_TIER_MINIMAX_M2_7),
    ...minimaxCostAliases("MiniMax-M2.7-highspeed", COST_TIER_MINIMAX_M2_7_HIGHSPEED),
    ...minimaxCostAliases("MiniMax-M2.5", COST_TIER_MINIMAX_M2),
    ...minimaxCostAliases("MiniMax-M2.5-highspeed", COST_TIER_MINIMAX_M2_HIGHSPEED),
    ...minimaxCostAliases("MiniMax-M2.1", COST_TIER_MINIMAX_M2),
    ...minimaxCostAliases("MiniMax-M2.1-highspeed", COST_TIER_MINIMAX_M2_HIGHSPEED),
    ...minimaxCostAliases("MiniMax-M2", COST_TIER_MINIMAX_M2),
    ...bedrockCostEntries(),
    "amazon.nova-pro-v1:0": DEFAULT_UNKNOWN_MODEL_COST,
    "agenc:agenc": DEFAULT_UNKNOWN_MODEL_COST,
    agenc: DEFAULT_UNKNOWN_MODEL_COST,
    // Managed routes price under their own identity, never the public
    // `openrouter:` row for the same id. The gateway passes the upstream
    // response model through, which can be OpenRouter's dated generation id.
    [`agenc:${AGENC_DEEPSEEK_V41_MODEL}`]: COST_TIER_AGENC_DEEPSEEK_V41_FLASH,
    [`agenc:${AGENC_DEEPSEEK_V41_GENERATION}`]: COST_TIER_AGENC_DEEPSEEK_V41_FLASH,
    ollama: {
      inputUsdPer1K: 0,
      outputUsdPer1K: 0,
      label: "local",
      localZeroCost: true,
    },
    lmstudio: {
      inputUsdPer1K: 0,
      outputUsdPer1K: 0,
      label: "local",
      localZeroCost: true,
    },
    "openai-compatible": {
      inputUsdPer1K: 0,
      outputUsdPer1K: 0,
      label: "local",
      localZeroCost: true,
    },
    // OpenRouter catalog prices do not bound the endpoint selected by routing.
    // Retain paid rates in the conservative registry ceiling, but never settle
    // them as a known bill or use them directly for admission. Only explicit
    // free routes with no additional charges are known zero. The charge
    // OpenRouter reports with each response (`providerCostUsd`) is the price.
    // https://openrouter.ai/docs/guides/routing/provider-selection
    ...Object.fromEntries(OPENROUTER_PRICING.flatMap((model) => {
      const input = Number(model.pricing.prompt);
      const output = Number(model.pricing.completion);
      if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0 ||
        Number(model.pricing.request ?? 0) !== 0 || (model.priceOverrides?.length ?? 0) > 1 ||
        model.priceOverrides?.some(rate => rate.min_prompt_tokens === undefined)) {
        return [[`openrouter:${model.model}`, DEFAULT_UNKNOWN_MODEL_COST]];
      }
      const cacheRead = Number(model.pricing.input_cache_read);
      const cacheWrite = Number(model.pricing.input_cache_write);
      const long = model.priceOverrides?.[0];
      return [[`openrouter:${model.model}`, {
        inputUsdPer1K: input * 1000,
        outputUsdPer1K: output * 1000,
        ...(Number.isFinite(cacheRead) && cacheRead >= 0 ? { cachedInputUsdPer1K: cacheRead * 1000 } : {}),
        ...(Number.isFinite(cacheWrite) && cacheWrite >= 0 ? { cacheCreationUsdPer1K: cacheWrite * 1000 } : {}),
        cachedInputIncludedInInputTokens: Number.isFinite(cacheRead) && cacheRead >= 0,
        cacheCreationIncludedInInputTokens: Number.isFinite(cacheWrite) && cacheWrite >= 0,
        ...(long !== undefined ? { longContext: {
          aboveInputTokens: long.min_prompt_tokens! - 1,
          rates: {
            inputUsdPer1K: Number(long.prompt) * 1000,
            outputUsdPer1K: Number(long.completion) * 1000,
            ...(long.input_cache_read !== undefined ? { cachedInputUsdPer1K: Number(long.input_cache_read) * 1000 } : {}),
            ...(long.input_cache_write !== undefined ? { cacheCreationUsdPer1K: Number(long.input_cache_write) * 1000 } : {}),
            cachedInputIncludedInInputTokens: true,
            cacheCreationIncludedInInputTokens: true,
          },
        } } : {}),
        ...(model.model.endsWith(":free") && input === 0 && output === 0 &&
          long === undefined && Object.values(model.pricing).every(value => Number(value) === 0)
          ? { localZeroCost: true }
          : { costEstimated: true, label: "unverified routed price" }),
      } satisfies ModelCostEntry]];
    })),
  });

// ─────────────────────────────────────────────────────────────────────
// Per-model usage accumulator
// ─────────────────────────────────────────────────────────────────────

export interface ModelUsage {
  readonly model: string;
  readonly provider?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreation1hInputTokens?: number;
  reasoningOutputTokens: number;
  webSearchRequests: number;
  totalTokens: number;
  /** Number of completed turns attributed to this model. */
  turns: number;
  /**
   * Set when every token here was served in fast mode, so the entry's
   * `fastMode` rates apply. Accumulated per-model usage leaves it unset and
   * records fast turns as explicit cost instead.
   */
  readonly speed?: "fast";
  /**
   * Set when these tokens are one provider request, so per-request pricing
   * (OpenAI long context above 272K input) can apply. Accumulated usage
   * leaves it unset and records such requests as explicit cost instead.
   */
  readonly singleCall?: true;
  /**
   * What the provider charged for these tokens in USD (OpenRouter
   * `usage.cost`). When set it is the cost, and no rate card is consulted.
   */
  readonly providerCostUsd?: number;
  /** Accounting annotation only, recorded after a ChatGPT sign-in response. */
  readonly billingMode?: "plan";
  /**
   * When these tokens were billed (epoch milliseconds), for a model whose
   * price changes on an announced date. Unset means now.
   */
  readonly pricedAtMs?: number;
}

export interface TokenUsageDelta {
  readonly model: string;
  readonly provider?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheCreation1hInputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly webSearchRequests?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
}

/** A provider's reported charge for one call, when it is a usable amount. */
function chargedUsd(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function emptyModelUsage(model: string, provider?: string): ModelUsage {
  return {
    model,
    ...(provider !== undefined ? { provider } : {}),
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    webSearchRequests: 0,
    totalTokens: 0,
    turns: 0,
  };
}

function subtractModelUsage(
  a: ModelUsage,
  b: ModelUsage,
): ModelUsage {
  return {
    model: a.model,
    ...(a.provider !== undefined ? { provider: a.provider } : {}),
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
    cacheCreationInputTokens: Math.max(
      0,
      a.cacheCreationInputTokens - b.cacheCreationInputTokens,
    ),
    ...(a.cacheCreation1hInputTokens !== undefined || b.cacheCreation1hInputTokens !== undefined
      ? { cacheCreation1hInputTokens: Math.max(0, (a.cacheCreation1hInputTokens ?? 0) - (b.cacheCreation1hInputTokens ?? 0)) }
      : {}),
    reasoningOutputTokens: Math.max(
      0,
      a.reasoningOutputTokens - b.reasoningOutputTokens,
    ),
    webSearchRequests: Math.max(0, a.webSearchRequests - b.webSearchRequests),
    totalTokens: Math.max(0, a.totalTokens - b.totalTokens),
    turns: Math.max(0, a.turns - b.turns),
  };
}

// ─────────────────────────────────────────────────────────────────────
// Cost computation
// ─────────────────────────────────────────────────────────────────────

export function computeUsdCost(
  usage: ModelUsage,
  registry: Readonly<Record<string, ModelCostEntry>>,
): number {
  return computeUsdCostWithResolution(usage, registry).costUsd;
}

/** Component-wise registry ceiling, including fast and long-context tiers.
 * This bounds known rates, not an unknown provider's actual invoice.
 */
export function conservativeModelCost(registry: Readonly<Record<string, ModelCostEntry>> = DEFAULT_MODEL_COSTS): ModelCostEntry {
  let input = 0, output = 0, search = 0;
  const seen = new Set<ModelCostEntry>();
  const visit = (entry: ModelCostEntry): void => {
    if (seen.has(entry)) return;
    seen.add(entry);
    input = Math.max(input, entry.inputUsdPer1K, entry.cachedInputUsdPer1K ?? 0, entry.cacheCreationUsdPer1K ?? 0, entry.cacheCreation1hUsdPer1K ?? 0);
    output = Math.max(output, entry.outputUsdPer1K, entry.reasoningOutputUsdPer1K ?? 0);
    search = Math.max(search, entry.webSearchUsdPerRequest ?? 0);
    if (entry.fastMode) visit(entry.fastMode);
    if (entry.longContext) visit(entry.longContext.rates);
    if (entry.priceChange) visit(entry.priceChange.rates);
  };
  visit(DEFAULT_UNKNOWN_MODEL_COST);
  Object.values(registry).forEach(visit);
  return { inputUsdPer1K: input, outputUsdPer1K: output,
    cachedInputUsdPer1K: input, cacheCreationUsdPer1K: input,
    reasoningOutputUsdPer1K: output, webSearchUsdPerRequest: search,
    costEstimated: true, label: "conservative estimate" };
}

/** Anthropic and Bedrock report cache reads and writes separately from input. */
export function reportsCacheOutsideInput(provider: string | undefined): boolean {
  const id = normalizeProviderMetadataIdentity(provider);
  return id === "anthropic" || id === "bedrock" || id === "amazon-bedrock";
}

export interface CostResolution {
  readonly costUsd: number;
  readonly known: boolean;
  readonly matchedKey?: string;
  readonly costEstimated?: boolean;
}

export function computeUsdCostWithResolution(
  usage: ModelUsage,
  registry: Readonly<Record<string, ModelCostEntry>>,
): CostResolution {
  if (usage.provider === "openai" && usage.billingMode === "plan") return { costUsd: 0, known: true };
  const match = resolveModelCostEntry(usage, registry);
  const charged = usage.providerCostUsd;
  if (charged !== undefined && Number.isFinite(charged) && charged >= 0) {
    return { costUsd: charged, known: true, ...(match ? { matchedKey: match.key } : {}) };
  }
  const standardEntry = match?.entry ?? conservativeModelCost(registry);
  const { rates: selected, documented } = selectCallRates(
    standardEntry,
    callPricingOf(usage, standardEntry),
  );
  const estimated = standardEntry.costEstimated === true || !documented;
  const entry = estimated ? conservativeModelCost(registry) : selected;
  if (estimated) {
    const outputTokens = Math.max(usage.outputTokens, usage.reasoningOutputTokens);
    // Preserve matched entries' cache semantics when only the call tier is unpriced.
    const separateCacheTokens = reportsCacheOutsideInput(usage.provider);
    const useProviderCacheSemantics = match === null || standardEntry.costEstimated === true;
    const cacheReadsIncluded = match?.entry.cachedInputIncludedInInputTokens ??
      (useProviderCacheSemantics && !separateCacheTokens);
    const cacheWritesIncluded = match?.entry.cacheCreationIncludedInInputTokens ??
      (useProviderCacheSemantics && !separateCacheTokens);
    const inputTokens = Math.max(usage.inputTokens +
      (cacheReadsIncluded ? 0 : usage.cachedInputTokens) +
      (cacheWritesIncluded ? 0 : usage.cacheCreationInputTokens),
      usage.cachedInputTokens + usage.cacheCreationInputTokens,
      usage.totalTokens - outputTokens);
    return { costUsd: inputTokens / 1000 * entry.inputUsdPer1K +
      outputTokens / 1000 * entry.outputUsdPer1K +
      usage.webSearchRequests * (entry.webSearchUsdPerRequest ?? 0),
      known: false, costEstimated: true,
      ...(match ? { matchedKey: match.key } : {}) };
  }
  const fullRateInputTokens = Math.max(
    0,
    usage.inputTokens -
      (entry.cachedInputIncludedInInputTokens ? usage.cachedInputTokens : 0) -
      (entry.cacheCreationIncludedInInputTokens
        ? usage.cacheCreationInputTokens
        : 0),
  );
  const inputCost = (fullRateInputTokens / 1000) * entry.inputUsdPer1K;
  // gaphunt3 #12: reasoning tokens are reported as a SUBSET of output tokens
  // (OpenAI/xAI Responses convention: output_tokens_details.reasoning_tokens
  // ⊆ output_tokens). When a separate reasoning rate is defined, charge the
  // full output rate only on the non-reasoning portion and bill the reasoning
  // portion at reasoningOutputUsdPer1K — otherwise the reasoning tokens are
  // double-charged (once at the output rate, once at the reasoning rate).
  const fullRateOutputTokens =
    entry.reasoningOutputUsdPer1K !== undefined
      ? Math.max(0, usage.outputTokens - usage.reasoningOutputTokens)
      : usage.outputTokens;
  const outputCost = (fullRateOutputTokens / 1000) * entry.outputUsdPer1K;
  const cachedCost =
    entry.cachedInputUsdPer1K !== undefined
      ? (usage.cachedInputTokens / 1000) * entry.cachedInputUsdPer1K
      : 0;
  const oneHourWrites = Math.min(usage.cacheCreationInputTokens, Math.max(0, usage.cacheCreation1hInputTokens ?? 0));
  const cacheCreationCost =
    entry.cacheCreationUsdPer1K !== undefined
      ? ((usage.cacheCreationInputTokens - oneHourWrites) / 1000) * entry.cacheCreationUsdPer1K +
        (oneHourWrites / 1000) * (entry.cacheCreation1hUsdPer1K ?? entry.cacheCreationUsdPer1K)
      : 0;
  const reasoningCost =
    entry.reasoningOutputUsdPer1K !== undefined
      ? (usage.reasoningOutputTokens / 1000) * entry.reasoningOutputUsdPer1K
      : 0;
  const webSearchCost =
    entry.webSearchUsdPerRequest !== undefined
      ? usage.webSearchRequests * entry.webSearchUsdPerRequest
      : 0;
  const tokenCostUsd = inputCost + outputCost + cachedCost + cacheCreationCost + reasoningCost + webSearchCost;
  // Ollama's account ledger rounds each request up to $0.00001 (verified
  // against /api/usage and /api/balance, 2026-10-21). Do this before requests
  // are accumulated; rounding a session total would lose the per-call charge.
  // The epsilon removes floating-point dust at an exact billing boundary.
  const costUsd = tokenCostUsd > 0 && usage.singleCall === true && normalizeProviderMetadataIdentity(usage.provider) === "ollama-cloud"
    ? Math.ceil(tokenCostUsd * 100_000 - 1e-9) / 100_000
    : tokenCostUsd;
  return {
    costUsd,
    known: match !== null && documented && !estimated && !standardEntry.catalogEstimate,
    ...(estimated || standardEntry.catalogEstimate ? { costEstimated: true } : {}),
    ...(match ? { matchedKey: match.key } : {}),
  };
}

/** What one call's price depends on besides its token counts. */
export interface CallPricing {
  /** The call was served in fast mode. */
  readonly speed?: "fast";
  /** Input tokens of this one request; absent for accumulated usage. */
  readonly singleCallInputTokens?: number;
}

function callPricingOf(usage: ModelUsage, entry?: ModelCostEntry): CallPricing {
  return {
    ...(usage.speed === "fast" ? { speed: "fast" as const } : {}),
    ...(usage.singleCall === true
      ? { singleCallInputTokens: usage.inputTokens +
          (entry?.cachedInputIncludedInInputTokens ? 0 : usage.cachedInputTokens) +
          (entry?.cacheCreationIncludedInInputTokens ? 0 : usage.cacheCreationInputTokens) }
      : {}),
  };
}

/**
 * The rates one call bills at: the long-context rates when a single
 * request's input passes the entry's threshold, then that tier's fast-mode
 * rates when the call was served fast. `documented` is false when the
 * provider publishes no rate for the combination (for example GPT-5.5 Fast
 * above 272K input), so callers can treat the call as unpriced.
 */
export function selectCallRates(
  entry: Readonly<ModelCostEntry>,
  call: CallPricing,
): { readonly rates: Readonly<ModelCostEntry>; readonly documented: boolean } {
  let tier = entry;
  while (
    tier.longContext !== undefined &&
    call.singleCallInputTokens !== undefined &&
    call.singleCallInputTokens > tier.longContext.aboveInputTokens
  ) {
    tier = tier.longContext.rates;
  }
  if (call.speed !== "fast") return { rates: tier, documented: true };
  if (tier.fastMode !== undefined) {
    return { rates: tier.fastMode, documented: true };
  }
  return { rates: tier, documented: tier.fastModeRequiresOwnRate !== true };
}

/** The rates an entry bills at `atMs`, after any announced price changes. */
export function costEntryInEffect(
  entry: Readonly<ModelCostEntry>,
  atMs: number,
): Readonly<ModelCostEntry> {
  let current = entry;
  while (current.priceChange !== undefined && atMs >= current.priceChange.effectiveFromMs) {
    current = current.priceChange.rates;
  }
  return current;
}

export function resolveModelCostEntry(
  usage: Pick<ModelUsage, "model" | "provider" | "pricedAtMs">,
  registry: Readonly<Record<string, ModelCostEntry>>,
): {
  readonly key: string;
  readonly entry: ModelCostEntry;
  /** The registry row announces a price change, so the date matters. */
  readonly dated?: true;
} | null {
  // A price published with the provider's live model list (Venice) is the
  // price of record for that provider's model, whatever registry is passed.
  const provider = normalizeProviderMetadataIdentity(usage.provider);
  if (provider !== undefined) {
    const model = usage.model.startsWith(`${provider}:`) ? usage.model.slice(provider.length + 1) : usage.model;
    const published = publishedModelCost(provider, model);
    if (published !== undefined) return { key: `${provider}:${model}`, entry: published };
  }
  for (const key of costLookupKeys(usage.model, usage.provider, registry)) {
    const entry = registry[key];
    if (!entry) continue;
    // A foreign model slug can itself include the native "deepseek:" prefix.
    if (entry === COST_TIER_DEEPSEEK_V41_FLASH_NATIVE && provider !== undefined && provider !== "deepseek") {
      return { key, entry: COST_TIER_DEEPSEEK_FLASH_FALLBACK };
    }
    if (entry.priceChange === undefined) return { key, entry };
    return {
      key,
      entry: costEntryInEffect(entry, usage.pricedAtMs ?? Date.now()),
      dated: true,
    };
  }
  return null;
}

/**
 * True when a managed AgenC route has a price of its own. Only an
 * `agenc:<model>` entry counts: the bare `agenc` entry is the unknown-price
 * fallback that every other managed route resolves to.
 */
export function hasManagedRoutePrice(
  model: string,
  registry: Readonly<Record<string, ModelCostEntry>> = DEFAULT_MODEL_COSTS,
): boolean {
  const match = resolveModelCostEntry({ model, provider: "agenc" }, registry);
  return match !== null && match.key.startsWith("agenc:") &&
    match.entry.costEstimated !== true;
}

/**
 * OpenAI models priced by exact id: the id itself or one of its dated
 * snapshots (`<id>-YYYY-MM-DD`) share its price, but a sibling such as
 * gpt-5.4-pro or gpt-5.6-cyber does not. Every GPT-5 and GPT-6 model is here,
 * because a Pro sibling costs many times its base model.
 */
const OPENAI_EXACTLY_PRICED_MODELS = Object.freeze([
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.3-codex",
  "gpt-5.2",
  "gpt-5.2-pro",
  "gpt-5.1",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-pro",
  "gpt-4o-2024-05-13",
  "gpt-4-turbo",
  "chat-latest",
  "o1-pro",
  "o3-pro",
]);

function isModelOrDatedSnapshot(candidate: string, model: string): boolean {
  return (
    candidate === model ||
    (candidate.startsWith(`${model}-`) &&
      /^\d{4}-\d{2}-\d{2}$/u.test(candidate.slice(model.length + 1)))
  );
}

/**
 * Normalize model slug to a canonical key present in the registry.
 */
let lastCanonicalModelInput: string | undefined;
let lastCanonicalModelResult: string;

function canonicalModel(model: string): string {
  if (model === lastCanonicalModelInput) return lastCanonicalModelResult;
  const result = canonicalModelUncached(model);
  // Only this pure slug normalization is reused. Provider and live registry
  // lookups still run on every reservation/settlement, including price edits.
  // One bounded entry avoids retaining arbitrary model identities indefinitely.
  if (model.length <= 256) {
    lastCanonicalModelInput = model;
    lastCanonicalModelResult = result;
  }
  return result;
}

function canonicalModelUncached(model: string): string {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("ollama:")) return "ollama";
  if (normalized.startsWith("lmstudio:")) return "lmstudio";
  const pathUnqualified = normalized.includes("/")
    ? normalized.slice(normalized.lastIndexOf("/") + 1)
    : normalized;
  const unqualified = pathUnqualified.includes(":")
    ? pathUnqualified.slice(pathUnqualified.lastIndexOf(":") + 1)
    : pathUnqualified;
  // The Claude 5 generation prices by exact identity through the shared
  // parser, tried on the whole id first because a Bedrock `-v1:0` suffix
  // would otherwise be cut at its colon. Opus 5 and Opus 5.5 bill
  // differently, so an unknown minor (claude-opus-5-50) stays unpriced
  // rather than inheriting either one.
  const claude =
    parseClaudeModelId(normalized) ??
    parseClaudeModelId(pathUnqualified) ??
    parseClaudeModelId(unqualified);
  if (claude !== undefined && claude.major >= 5) return claude.canonical;
  if (unqualified.startsWith("grok-4-fast")) return "grok-4-fast";
  // Non-reasoning grok-4.x variants are priced explicitly below; route them to
  // their own keys so they are NOT collapsed onto the reasoning entry (which
  // would wrongly add the reasoning surcharge and skew dollar_cap budgets).
  if (unqualified.startsWith("grok-4.5")) return "grok-4.5";
  if (unqualified.startsWith("grok-4.3")) return "grok-4.3";
  if (unqualified.startsWith("grok-4.20-0309-non-reasoning")) {
    return "grok-4.20-0309-non-reasoning";
  }
  if (unqualified.startsWith("grok-4.20-multi-agent")) {
    return "grok-4.20-multi-agent-0309";
  }
  // Only collapse remaining grok-4.x slugs to the reasoning entry when they are
  // a reasoning variant; otherwise leave unmatched so unknown variants surface
  // as unknown-cost rather than silently inheriting the reasoning surcharge.
  if (unqualified.startsWith("grok-4") && unqualified.includes("reasoning")) {
    return "grok-4.20-0309-reasoning";
  }
  const exactlyPricedOpenAiModel = OPENAI_EXACTLY_PRICED_MODELS.find(
    (priced) => isModelOrDatedSnapshot(unqualified, priced),
  );
  if (exactlyPricedOpenAiModel !== undefined) return exactlyPricedOpenAiModel;
  // Any other OpenAI Pro variant stays unpriced instead of reaching a cheaper
  // base model through the prefix routes below.
  if (/^(?:gpt-|o\d)[^/]*-pro(?:$|-)/u.test(unqualified)) return normalized;
  // OpenAI documents the gpt-5.6 alias as routing to gpt-5.6-sol.
  if (unqualified === "gpt-5.6") return "gpt-5.6-sol";
  // gpt-5 itself, its dated snapshots and gpt-5-codex, which OpenAI prices
  // the same. A dotted minor (gpt-5.5, gpt-5.6-sol) is another model and
  // stays unpriced unless it has its own entry above.
  if (
    unqualified === "gpt-5-codex" ||
    isModelOrDatedSnapshot(unqualified, "gpt-5")
  ) {
    return "gpt-5";
  }
  if (unqualified.startsWith("o1-mini")) return "o1-mini";
  if (unqualified.startsWith("o1-preview")) return "o1-preview";
  if (unqualified.startsWith("o1")) return "o1";
  if (unqualified.startsWith("o3-mini")) return "o3-mini";
  if (unqualified.startsWith("o3")) return "o3";
  if (unqualified.startsWith("o4-mini")) return "o4-mini";
  if (unqualified.startsWith("gpt-4.1-mini")) return "gpt-4.1-mini";
  if (unqualified.startsWith("gpt-4.1-nano")) return "gpt-4.1-nano";
  if (unqualified.startsWith("gpt-4.1")) return "gpt-4.1";
  if (unqualified.startsWith("gpt-4o-mini")) return "gpt-4o-mini";
  if (unqualified.startsWith("gpt-4o")) return "gpt-4o";
  if (unqualified.startsWith("claude-haiku-4-5")) return "claude-haiku-4-5";
  if (unqualified.startsWith("claude-sonnet-4")) return "claude-sonnet-4-6";
  // Opus 4.5+ bills at $5/$25, Opus 4.0/4.1 at $15/$75. Parse the minor version
  // from a delimited group (not startsWith) so opus-4-1 is not confused with a
  // future opus-4-10+, and route each family to its representative priced slug.
  const opusMinor = /^claude-opus-4(?:-(\d+))?/u.exec(unqualified);
  if (opusMinor) {
    const minor = opusMinor[1] !== undefined ? Number.parseInt(opusMinor[1], 10) : 0;
    return minor >= 5 ? "claude-opus-4-8" : "claude-opus-4-1";
  }
  return normalized;
}

function usageKey(model: string, provider: string | undefined): string {
  const normalizedProvider = normalizeProviderMetadataIdentity(provider);
  return normalizedProvider ? `${normalizedProvider}:${model}` : model;
}

function costLookupKeys(
  model: string,
  provider: string | undefined,
  registry: Readonly<Record<string, ModelCostEntry>>,
): string[] {
  const normalizedProvider = normalizeProviderMetadataIdentity(provider);
  const canonical = canonicalModel(model);
  const keys: string[] = [];
  if (normalizedProvider) {
    keys.push(`${normalizedProvider}:${model}`);
    if (canonical !== model) keys.push(`${normalizedProvider}:${canonical}`);
    keys.push(normalizedProvider);
  }
  // The provider-less fallbacks below exist so a bare model slug still prices.
  // They must not hand a hosted provider the LOCAL free-inference entry:
  // canonicalModel collapses every `ollama:`/`lmstudio:` slug onto a bare local
  // key, and a bare `openai-compatible` slug already is one, so an ollama-cloud
  // model would otherwise resolve as a KNOWN zero cost instead of unknown,
  // hiding real spend. `localZeroCost` is the registry's own mark for those
  // entries, so this reads the flag rather than naming the keys: a fourth local
  // entry cannot silently reopen the hole. A different provider therefore skips
  // that collapse; the local provider itself, and an unattributed slug, still
  // reach it.
  const collapsesToLocalZero = registry[canonical]?.localZeroCost === true;
  const foreignProvider =
    normalizedProvider !== undefined && normalizedProvider !== canonical;
  // Venice sells many vendors' models at its own published prices: a bare ID
  // that names another provider's model (deepseek-v4-flash) must not borrow
  // that provider's price. Without a Venice price the model is unpriced.
  const ownPricesOnly = normalizedProvider === "venice";
  if (!(collapsesToLocalZero && foreignProvider) && !ownPricesOnly) {
    keys.push(model);
    if (canonical !== model) keys.push(canonical);
  }
  return [...new Set(keys)];
}

// ─────────────────────────────────────────────────────────────────────
// Per-agent cost estimation (D7 fleet-panel spend column)
// ─────────────────────────────────────────────────────────────────────

/**
 * Default split assumption used when only a TOTAL token count is known for a
 * spawned agent. The TUI fan-out rail surfaces `progress.tokenCount`
 * (= `live.tokenUsage.totalTokens`) but NOT the input/output breakdown, so a
 * single rate can't be applied directly. A 3:1 input:output ratio is the
 * conventional shape of a tool-using coding turn (large prompt + context,
 * smaller completion). The resulting figure is always surfaced as an
 * ESTIMATE — never presented as a billed amount.
 */
const AGENT_COST_ESTIMATE_INPUT_SHARE = 0.75;

export interface AgentCostEstimate {
  readonly costUsd: number;
  /** True only when the model resolved to a known registry entry. */
  readonly known: boolean;
}

/**
 * Estimate the USD cost of a spawned agent from its total token count and
 * model slug, reusing the same {@link computeUsdCostWithResolution} machinery
 * the live cost sidecar and per-agent dollar caps use. Returns `null` when no
 * usable token count is available (so the caller renders a dash rather than a
 * fabricated `$0.00`).
 *
 * The split between input/output tokens is unknown on the TUI side, so this
 * applies {@link AGENT_COST_ESTIMATE_INPUT_SHARE} and flags the result as an
 * estimate. Honesty contract: callers MUST label the output (e.g. trailing
 * "est.") and MUST dash when this returns `null`.
 */
export function estimateAgentCostUsd(params: {
  readonly totalTokens: number | undefined;
  readonly model: string | undefined;
  readonly provider?: string;
  readonly registry?: Readonly<Record<string, ModelCostEntry>>;
}): AgentCostEstimate | null {
  const total = params.totalTokens;
  if (total === undefined || !Number.isFinite(total) || total <= 0) return null;
  const model = params.model?.trim();
  if (model === undefined || model.length === 0) return null;
  const inputTokens = Math.round(total * AGENT_COST_ESTIMATE_INPUT_SHARE);
  const outputTokens = Math.max(0, total - inputTokens);
  const usage: ModelUsage = {
    model,
    ...(params.provider !== undefined ? { provider: params.provider } : {}),
    inputTokens,
    outputTokens,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    webSearchRequests: 0,
    totalTokens: total,
    turns: 0,
  };
  const resolved = computeUsdCostWithResolution(
    usage,
    params.registry ?? DEFAULT_MODEL_COSTS,
  );
  return { costUsd: resolved.costUsd, known: resolved.known };
}

// ─────────────────────────────────────────────────────────────────────
// Formatting helpers
// ─────────────────────────────────────────────────────────────────────

export function formatUsdCost(cost: number): string {
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 1) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return `${mins}m${secs}s`;
  }
  const hrs = Math.floor(ms / 3_600_000);
  const mins = Math.round((ms % 3_600_000) / 60_000);
  return `${hrs}h${mins}m`;
}

// ─────────────────────────────────────────────────────────────────────
// Cross-session persistence (T6 gap: cost totals survive resume).
//
// Layout: ~/.agenc/projects/<slug>/cost-totals.json
//
//   {
//     "version": 1,
//     "totalUsage": { inputTokens, outputTokens, cacheReadTokens, ... },
//     "totalCostUsd": N,
//     "sessions": [
//       { sessionId, startedAtMs, endedAtMs, usage, modelUsage, costUsd }
//     ],
//     "updatedAtMs": N
//   }
//
// Writes are atomic via tmp+fsync+rename so a crash mid-save leaves
// either the previous or the new file intact.
// ─────────────────────────────────────────────────────────────────────

export const COST_TOTALS_FILENAME = "cost-totals.json";
export const COST_TOTALS_SCHEMA_VERSION = 1;

/** Aggregate token totals used by lifetime totals and per-session records. */
export interface CostTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningOutputTokens: number;
  readonly webSearchRequests?: number;
  readonly totalTokens: number;
}

export interface SessionCostRecord {
  readonly sessionId: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly usage: CostTotals;
  readonly costUsd: number;
  readonly modelUsage?: ReadonlyArray<SessionCostModelUsage>;
  readonly durationMs?: number;
  readonly apiDurationMs?: number;
  readonly apiDurationWithoutRetriesMs?: number;
  readonly toolDurationMs?: number;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly fpsAverage?: number;
  readonly fpsLow1Pct?: number;
}

export interface SessionCostModelUsage {
  /** Conservative pre-plan accounting retained only for existing budget guards. */
  readonly planAccountingCostUsd?: number;
  readonly planCalls?: number;
  readonly apiEquivalentUsd?: number;
  readonly apiEquivalentUnknown?: boolean;
  readonly model: string;
  readonly provider?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly reasoningOutputTokens: number;
  readonly webSearchRequests: number;
  readonly totalTokens: number;
  readonly turns: number;
  readonly costUsd: number;
  /**
   * False when part of `costUsd` is an estimate. Records written before this
   * field existed leave it out, and restore re-derives it from the registry.
   */
  readonly costKnown?: boolean;
}

export interface CostTotalsFile {
  readonly version: number;
  readonly totalUsage: CostTotals;
  readonly totalCostUsd: number;
  readonly sessions: ReadonlyArray<SessionCostRecord>;
  readonly updatedAtMs: number;
}

function emptyTotals(): CostTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningOutputTokens: 0,
    webSearchRequests: 0,
    totalTokens: 0,
  };
}

function coerceTotals(raw: Partial<CostTotals> | undefined): CostTotals {
  return {
    inputTokens: normalizeCounter(raw?.inputTokens),
    outputTokens: normalizeCounter(raw?.outputTokens),
    cacheReadTokens: normalizeCounter(raw?.cacheReadTokens),
    cacheCreationTokens: normalizeCounter(raw?.cacheCreationTokens),
    reasoningOutputTokens: normalizeCounter(raw?.reasoningOutputTokens),
    webSearchRequests: normalizeCounter(raw?.webSearchRequests),
    totalTokens: normalizeCounter(raw?.totalTokens),
  };
}

function coerceSessionModelUsage(
  raw: unknown,
): SessionCostModelUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.model !== "string" || row.model.length === 0) return null;
  return {
    model: row.model,
    ...(typeof row.provider === "string" && row.provider.length > 0
      ? { provider: row.provider }
      : {}),
    inputTokens: normalizeCounter(row.inputTokens as number | undefined),
    outputTokens: normalizeCounter(row.outputTokens as number | undefined),
    cacheReadTokens: normalizeCounter(row.cacheReadTokens as number | undefined),
    cacheCreationTokens: normalizeCounter(
      row.cacheCreationTokens as number | undefined,
    ),
    reasoningOutputTokens: normalizeCounter(
      row.reasoningOutputTokens as number | undefined,
    ),
    webSearchRequests: normalizeCounter(
      row.webSearchRequests as number | undefined,
    ),
    totalTokens: normalizeCounter(row.totalTokens as number | undefined),
    turns: normalizeCounter(row.turns as number | undefined),
    costUsd: normalizeCost(row.costUsd as number | undefined),
    ...(typeof row.costKnown === "boolean" ? { costKnown: row.costKnown } : {}),
    ...(typeof row.planCalls === "number" ? { planCalls: normalizeCounter(row.planCalls) } : {}),
    ...(typeof row.planAccountingCostUsd === "number" ? { planAccountingCostUsd: normalizeCost(row.planAccountingCostUsd) } : {}),
    ...(row.apiEquivalentUnknown === true ? { apiEquivalentUnknown: true } : {}),
    ...(typeof row.apiEquivalentUsd === "number" ? { apiEquivalentUsd: normalizeCost(row.apiEquivalentUsd) } : {}),
  };
}

function coerceSessionRecord(raw: unknown): SessionCostRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== "string" || record.sessionId.length === 0) {
    return null;
  }
  if (!record.usage || typeof record.usage !== "object") return null;
  const startedAtMs = normalizeWallMs(record.startedAtMs as number | undefined);
  const endedAtMs = normalizeWallMs(record.endedAtMs as number | undefined);
  if (startedAtMs === null || endedAtMs === null) return null;
  const modelUsage = Array.isArray(record.modelUsage)
    ? record.modelUsage
      .map((row) => coerceSessionModelUsage(row))
      .filter((row): row is SessionCostModelUsage => row !== null)
    : undefined;
  const durationMs = normalizeDuration(record.durationMs as number | undefined);
  const apiDurationMs = normalizeDuration(
    record.apiDurationMs as number | undefined,
  );
  const apiDurationWithoutRetriesMs = normalizeDuration(
    record.apiDurationWithoutRetriesMs as number | undefined,
  );
  const toolDurationMs = normalizeDuration(
    record.toolDurationMs as number | undefined,
  );
  return {
    sessionId: record.sessionId,
    startedAtMs,
    endedAtMs,
    usage: coerceTotals(record.usage as Partial<CostTotals>),
    costUsd: normalizeCost(record.costUsd as number | undefined),
    ...(modelUsage !== undefined ? { modelUsage } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    ...(apiDurationMs !== null ? { apiDurationMs } : {}),
    ...(apiDurationWithoutRetriesMs !== null
      ? { apiDurationWithoutRetriesMs }
      : {}),
    ...(toolDurationMs !== null ? { toolDurationMs } : {}),
    linesAdded: normalizeCounter(record.linesAdded as number | undefined),
    linesRemoved: normalizeCounter(record.linesRemoved as number | undefined),
    ...(typeof record.fpsAverage === "number" && Number.isFinite(record.fpsAverage)
      ? { fpsAverage: record.fpsAverage }
      : {}),
    ...(typeof record.fpsLow1Pct === "number" && Number.isFinite(record.fpsLow1Pct)
      ? { fpsLow1Pct: record.fpsLow1Pct }
      : {}),
  };
}

function addTotals(a: CostTotals, b: CostTotals): CostTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
    cacheCreationTokens:
      (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0),
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    webSearchRequests: (a.webSearchRequests ?? 0) + (b.webSearchRequests ?? 0),
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function subtractTotals(a: CostTotals, b: CostTotals): CostTotals {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
    cacheReadTokens: Math.max(
      0,
      (a.cacheReadTokens ?? 0) - (b.cacheReadTokens ?? 0),
    ),
    cacheCreationTokens: Math.max(
      0,
      (a.cacheCreationTokens ?? 0) - (b.cacheCreationTokens ?? 0),
    ),
    reasoningOutputTokens: Math.max(
      0,
      a.reasoningOutputTokens - b.reasoningOutputTokens,
    ),
    webSearchRequests: Math.max(
      0,
      (a.webSearchRequests ?? 0) - (b.webSearchRequests ?? 0),
    ),
    totalTokens: Math.max(0, a.totalTokens - b.totalTokens),
  };
}

function normalizeDuration(durationMs: number | undefined): number | null {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return null;
  return Math.max(0, Math.trunc(durationMs));
}

function normalizeCounter(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function normalizeCost(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

function normalizeWallMs(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, Math.trunc(value));
}

function validateTotalsFile(raw: unknown): CostTotalsFile | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Partial<CostTotalsFile>;
  if (typeof f.version !== "number") return null;
  if (!f.totalUsage || typeof f.totalUsage !== "object") return null;
  if (typeof f.totalCostUsd !== "number") return null;
  if (!Array.isArray(f.sessions)) return null;
  if (typeof f.updatedAtMs !== "number") return null;
  return f as CostTotalsFile;
}

/**
 * Atomic write helper — write to `<path>.tmp`, fsync, rename over
 * `path`. Mirrors the pattern used by `session-store.ts`
 * `writeIndexSnapshot` but self-contained so cost.ts has no dep on
 * SessionStore. Uses node:fs/promises so the CostSidecar save path
 * is async and doesn't block the event loop.
 */
export async function atomicWriteJson(
  path: string,
  content: string,
): Promise<void> {
  const tmp = `${path}.tmp`;
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = await fsp.open(
    tmp,
    "w",
    0o600,
  );
  try {
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(tmp, path);
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // best effort; preserve the original write/rename failure
      }
    }
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────
// CostSidecar
// ─────────────────────────────────────────────────────────────────────

export interface CostSidecarOpts {
  readonly registry?: Readonly<Record<string, ModelCostEntry>>;
  /** Initial model when sidecar registration starts after session setup. */
  readonly defaultModel?: string;
  /** Initial provider when sidecar registration starts after session setup. */
  readonly defaultProvider?: string;
  /**
   * Install the cost summary process-exit hook while the sidecar is
   * running. Disabled by default for unit fixtures; the live CLI
   * enables it during bootstrap.
   */
  readonly exitSummary?: CostSummaryExitHookOptions | false;
  /** Optional BudgetTracker to receive token totals (I-22 integration). */
  readonly budgetTracker?: BudgetTracker | null;
  /**
   * Project directory for cross-session persistence. When set, the
   * sidecar loads/saves `cost-totals.json` under this directory. When
   * unset, the sidecar is in-memory only (compatibility behavior, tests).
   */
  readonly projectDir?: string;
  /** Session id stamped onto the per-session record on save. */
  readonly sessionId?: string;
  /**
   * Optional diagnostic sink for load/save failures. Matches the
   * sidecar-manager `SidecarDiagnostic` shape but stays a plain
   * callback so cost.ts stays UI-layer agnostic.
   */
  readonly onDiagnostic?: (d: {
    readonly level: "warning" | "error";
    readonly cause: string;
    readonly message: string;
  }) => void;
  /**
   * Test-only seam — override the atomic write implementation to
   * simulate disk failures. Falls back to `atomicWriteJson`.
   */
  readonly writeImpl?: (path: string, content: string) => Promise<void>;
}

export class CostSidecar implements Sidecar {
  readonly name = "cost";
  private readonly registry: Readonly<Record<string, ModelCostEntry>>;
  private readonly budgetTracker: BudgetTracker | null;
  private readonly perModel = new Map<string, ModelUsage>();
  private totalApiDurationMs = 0;
  private totalApiDurationWithoutRetriesMs = 0;
  private totalToolDurationMs = 0;
  private readonly toolStartedAtByCallId = new Map<string, number>();
  private readonly startedAtMs = monotonicMs();
  private lastTurnStartMs: number | null = null;
  private currentModel: string | null = null;
  private currentProvider: string | null = null;
  private lastUsageKey: string | null = null;
  private readonly unknownCostModels = new Set<string>();
  private readonly exitSummaryOpts: CostSummaryExitHookOptions | false;
  private disposeExitSummary: (() => void) | null = null;
  private exitSummaryPrinted = false;

  // ── cross-session persistence state ──
  private projectDir: string | null;
  private sessionId: string | null;
  private readonly onDiagnostic?: (d: {
    readonly level: "warning" | "error";
    readonly cause: string;
    readonly message: string;
  }) => void;
  private readonly writeImpl: (path: string, content: string) => Promise<void>;
  private sessionStartedAtWallMs = Date.now();
  /** Lifetime snapshot from disk (does not include current session). */
  private loadedTotalUsage: CostTotals = emptyTotals();
  private loadedTotalCostUsd = 0;
  private loadedSessions: SessionCostRecord[] = [];
  /**
   * Aggregate restored baseline used only when an older session record has
   * no per-model buckets. Records with modelUsage are restored into
   * `perModel` so model/provider attribution remains inspectable.
   */
  private restoredAggregateBaseline: CostTotals = emptyTotals();
  private restoredCostAdjustmentUsd = 0;
  private restoredPerModelBaselines = new Map<string, ModelUsage>();
  private restoredPerModelCostUsd = new Map<string, number>();
  private explicitPerModelUsage = new Map<string, ModelUsage>();
  private planUsage = new Map<string, { planCalls: number; apiEquivalentUsd: number; planAccountingCostUsd: number; apiEquivalentUnknown?: boolean }>();
  private explicitPerModelCostUsd = new Map<string, number>();
  private restoredSessionId: string | null = null;
  /** `getSessionTotals()` right after a restore; null when nothing was restored. */
  private restoredSessionTotals: CostTotals | null = null;
  private restoredWallDurationMs = 0;
  private restoredApiDurationMs = 0;
  private restoredApiDurationWithoutRetriesMs = 0;
  private restoredToolDurationMs = 0;
  private restoredLinesAdded = 0;
  private restoredLinesRemoved = 0;
  private currentLinesAdded = 0;
  private currentLinesRemoved = 0;
  private apiDurationObservedThisTurn = false;
  private fpsAverage: number | undefined;
  private fpsLow1Pct: number | undefined;
  private fpsMetricsProvider: (() => CostFpsMetrics | undefined) | null = null;
  /** True once loadFromDisk has run (success or absent-file). */
  private loaded = false;
  private saveDegraded = false;

  constructor(opts: CostSidecarOpts = {}) {
    this.registry = opts.registry ?? DEFAULT_MODEL_COSTS;
    this.budgetTracker = opts.budgetTracker ?? null;
    this.currentModel = opts.defaultModel ?? null;
    this.currentProvider = normalizeProviderMetadataIdentity(opts.defaultProvider) ?? null;
    this.exitSummaryOpts = opts.exitSummary ?? false;
    this.projectDir = opts.projectDir ?? null;
    this.sessionId = opts.sessionId ?? null;
    this.onDiagnostic = opts.onDiagnostic;
    this.writeImpl = opts.writeImpl ?? atomicWriteJson;
  }

  onEvent(event: Event): void {
    const msg = event.msg;
    switch (msg.type) {
      case "turn_started": {
        this.lastTurnStartMs = monotonicMs();
        this.lastUsageKey = null;
        this.apiDurationObservedThisTurn = false;
        break;
      }
      case "turn_context": {
        this.currentModel = msg.payload.model;
        if (msg.payload.modelProviderId) {
          this.currentProvider = normalizeProviderMetadataIdentity(msg.payload.modelProviderId) ?? null;
        }
        break;
      }
      case "session_configured": {
        this.currentModel = msg.payload.model;
        this.currentProvider = normalizeProviderMetadataIdentity(msg.payload.modelProviderId) ?? null;
        break;
      }
      case "session_meta": {
        if (msg.payload.model) this.currentModel = msg.payload.model;
        if (msg.payload.modelProvider) {
          this.currentProvider = normalizeProviderMetadataIdentity(msg.payload.modelProvider) ?? null;
        }
        break;
      }
      case "token_count": {
        const model = msg.payload.model ?? this.currentModel ?? "unknown";
        const provider =
          normalizeProviderMetadataIdentity(msg.payload.provider) ?? this.currentProvider ?? undefined;
        const key = usageKey(model, provider);
        const usage = this.perModel.get(key) ?? emptyModelUsage(model, provider);
        usage.inputTokens += msg.payload.promptTokens ?? 0;
        usage.outputTokens += msg.payload.completionTokens ?? 0;
        usage.cachedInputTokens += msg.payload.cachedInputTokens ?? 0;
        usage.cacheCreationInputTokens += msg.payload.cacheCreationInputTokens ?? 0;
        if (msg.payload.cacheCreation1hInputTokens !== undefined) {
          usage.cacheCreation1hInputTokens = (usage.cacheCreation1hInputTokens ?? 0) + msg.payload.cacheCreation1hInputTokens;
        }
        usage.reasoningOutputTokens += msg.payload.reasoningOutputTokens ?? 0;
        usage.webSearchRequests += msg.payload.webSearchRequests ?? 0;
        usage.totalTokens += msg.payload.totalTokens ?? 0;
        this.perModel.set(key, usage);
        this.currentModel = model;
        this.currentProvider = provider ?? null;
        this.lastUsageKey = key;
        {
          // Per-request rates and Ollama billing precision are recorded as
          // explicit call costs. The per-model bucket must not reprice their
          // combined tokens or count them a second time.
          const callDelta: ModelUsage = {
            model,
            ...(provider !== undefined ? { provider } : {}),
            inputTokens: msg.payload.promptTokens ?? 0,
            outputTokens: msg.payload.completionTokens ?? 0,
            cachedInputTokens: msg.payload.cachedInputTokens ?? 0,
            cacheCreationInputTokens: msg.payload.cacheCreationInputTokens ?? 0,
            cacheCreation1hInputTokens: msg.payload.cacheCreation1hInputTokens,
            reasoningOutputTokens: msg.payload.reasoningOutputTokens ?? 0,
            webSearchRequests: msg.payload.webSearchRequests ?? 0,
            totalTokens: msg.payload.totalTokens ?? 0,
            turns: 0,
            singleCall: true,
            ...(msg.payload.billingMode === "plan" ? { billingMode: "plan" as const } : {}),
            ...(msg.payload.speed === "fast" ? { speed: "fast" as const } : {}),
            ...(chargedUsd(msg.payload.providerCostUsd) !== undefined
              ? { providerCostUsd: chargedUsd(msg.payload.providerCostUsd) }
              : {}),
          };
          const resolvedEntry = resolveModelCostEntry(callDelta, this.registry);
          const standardEntry = resolvedEntry?.entry;
          const callCost = computeUsdCostWithResolution(callDelta, this.registry);
          if (callDelta.billingMode === "plan") {
            const equivalent = computeUsdCostWithResolution({ ...callDelta, billingMode: undefined, providerCostUsd: undefined }, this.registry);
            const before = this.planUsage.get(key);
            this.planUsage.set(key, { planCalls: (before?.planCalls ?? 0) + 1,
              apiEquivalentUsd: (before?.apiEquivalentUsd ?? 0) + (equivalent.known ? equivalent.costUsd : 0),
              planAccountingCostUsd: (before?.planAccountingCostUsd ?? 0) +
                computeUsdCostWithResolution({ ...callDelta, billingMode: undefined }, this.registry).costUsd,
              ...(!equivalent.known || before?.apiEquivalentUnknown ? { apiEquivalentUnknown: true } : {}),
            });
          }
          if (
            callDelta.billingMode === "plan" || callDelta.providerCostUsd !== undefined || provider === "ollama-cloud" ||
            !callCost.known || (callDelta.cacheCreation1hInputTokens ?? 0) > 0 ||
            // A dated price is fixed when the call bills, so a session that
            // crosses the change keeps each call at the rate of its moment.
            resolvedEntry?.dated === true ||
            (standardEntry !== undefined &&
              selectCallRates(standardEntry, callPricingOf(callDelta, standardEntry)).rates !== standardEntry)
          ) {
            this.recordExplicitCost(key, callDelta, callCost.costUsd);
          }
          if (!callCost.known) {
            this.unknownCostModels.add(key);
          }
        }
        if (this.registryPricedCostUnknown(key, usage)) {
          this.unknownCostModels.add(key);
        }
        if (this.budgetTracker) {
          // Reasoning already inside completion is not added again. Providers
          // that leave the flag unset still add reasoning on top, matching main.
          const reasoningOutsideCompletion =
            msg.payload.reasoningIncludedInCompletion === true
              ? 0
              : (msg.payload.reasoningOutputTokens ?? 0);
          this.budgetTracker.addEmitted(
            (msg.payload.completionTokens ?? 0) + reasoningOutsideCompletion,
          );
        }
        break;
      }
      case "tool_call_started": {
        this.toolStartedAtByCallId.set(msg.payload.callId, monotonicMs());
        break;
      }
      case "tool_call_completed": {
        this.addCompletedToolDuration(msg.payload.callId);
        break;
      }
      case "turn_complete": {
        const model = this.currentModel ?? "unknown";
        const key = this.lastUsageKey ?? usageKey(model, this.currentProvider ?? undefined);
        const usage = this.perModel.get(key);
        if (usage) usage.turns += 1;
        if (!this.apiDurationObservedThisTurn) {
          const duration = normalizeDuration(msg.payload.durationMs);
          if (duration !== null) {
            this.totalApiDurationMs += duration;
            this.totalApiDurationWithoutRetriesMs += duration;
          } else if (this.lastTurnStartMs !== null) {
            const elapsed = monotonicMs() - this.lastTurnStartMs;
            this.totalApiDurationMs += elapsed;
            this.totalApiDurationWithoutRetriesMs += elapsed;
          }
        }
        this.lastTurnStartMs = null;
        break;
      }
      default:
        break;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Accessors (consumed by /status command + T12 TUI status line)
  // ─────────────────────────────────────────────────────────────────

  getTotalCostUsd(): number {
    let total = 0;
    for (const usage of this.perModel.values()) {
      total += this.getModelUsageCostUsd(usage);
    }
    return total + this.restoredCostAdjustmentUsd;
  }

  /** Existing budget guards keep their pre-plan accounting, separate from billed display. */
  getTotalAccountingCostUsd(): number {
    let cost = this.getTotalCostUsd();
    for (const plan of this.planUsage.values()) cost += plan.planAccountingCostUsd;
    return cost;
  }

  getPerModelUsage(): ReadonlyArray<ModelUsage> {
    return Array.from(this.perModel.values());
  }

  getSessionModelUsage(): ReadonlyArray<SessionCostModelUsage> {
    return this.getPerModelUsage().map((usage) => ({
      model: usage.model,
      ...(usage.provider !== undefined ? { provider: usage.provider } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cachedInputTokens,
      cacheCreationTokens: usage.cacheCreationInputTokens,
      reasoningOutputTokens: usage.reasoningOutputTokens,
      webSearchRequests: usage.webSearchRequests,
      totalTokens: usage.totalTokens,
      turns: usage.turns,
      costUsd: this.getModelUsageCostUsd(usage),
      costKnown: !this.unknownCostModels.has(usageKey(usage.model, usage.provider)),
      ...this.planUsage.get(usageKey(usage.model, usage.provider)),
    }));
  }

  private getModelUsageCostUsd(usage: ModelUsage): number {
    const key = usageKey(usage.model, usage.provider);
    const restoredBaseline = this.restoredPerModelBaselines.get(key);
    const restoredCostUsd = this.restoredPerModelCostUsd.get(key);
    const explicitUsage = this.explicitPerModelUsage.get(key);
    const explicitCostUsd = this.explicitPerModelCostUsd.get(key) ?? 0;
    let computedUsage = usage;
    let total = explicitCostUsd;
    if (restoredBaseline !== undefined && restoredCostUsd !== undefined) {
      total += restoredCostUsd;
      computedUsage = subtractModelUsage(computedUsage, restoredBaseline);
    }
    if (explicitUsage !== undefined) {
      computedUsage = subtractModelUsage(computedUsage, explicitUsage);
    }
    return total + computeUsdCost(computedUsage, this.registry);
  }

  hasUnknownModelCost(): boolean {
    return this.unknownCostModels.size > 0;
  }

  getUnknownCostModels(): ReadonlyArray<string> {
    return Array.from(this.unknownCostModels).sort();
  }

  getTotalInputTokens(): number {
    let total = this.restoredAggregateBaseline.inputTokens;
    for (const usage of this.perModel.values()) total += usage.inputTokens;
    return total;
  }

  getTotalOutputTokens(): number {
    let total = this.restoredAggregateBaseline.outputTokens;
    for (const usage of this.perModel.values()) total += usage.outputTokens;
    return total;
  }

  getTotalCachedInputTokens(): number {
    let total = this.restoredAggregateBaseline.cacheReadTokens;
    for (const usage of this.perModel.values()) total += usage.cachedInputTokens;
    return total;
  }

  getTotalCacheCreationInputTokens(): number {
    let total = this.restoredAggregateBaseline.cacheCreationTokens ?? 0;
    for (const usage of this.perModel.values())
      total += usage.cacheCreationInputTokens;
    return total;
  }

  getTotalReasoningOutputTokens(): number {
    let total = this.restoredAggregateBaseline.reasoningOutputTokens;
    for (const usage of this.perModel.values())
      total += usage.reasoningOutputTokens;
    return total;
  }

  getTotalWebSearchRequests(): number {
    let total = this.restoredAggregateBaseline.webSearchRequests ?? 0;
    for (const usage of this.perModel.values()) total += usage.webSearchRequests;
    return total;
  }

  getTotalTurns(): number {
    let total = 0;
    for (const usage of this.perModel.values()) total += usage.turns;
    return total;
  }

  getTotalDurationMs(): number {
    return this.restoredWallDurationMs + monotonicMs() - this.startedAtMs;
  }

  getTotalApiDurationMs(): number {
    return this.restoredApiDurationMs + this.totalApiDurationMs;
  }

  getTotalApiDurationWithoutRetriesMs(): number {
    return (
      this.restoredApiDurationWithoutRetriesMs +
      this.totalApiDurationWithoutRetriesMs
    );
  }

  getTotalToolDurationMs(): number {
    return this.restoredToolDurationMs + this.totalToolDurationMs;
  }

  addToTotalApiDuration(durationMs: number): void {
    const duration = normalizeDuration(durationMs);
    if (duration === null) return;
    this.totalApiDurationMs += duration;
    this.apiDurationObservedThisTurn = true;
  }

  addToTotalApiDurationWithoutRetries(durationMs: number): void {
    const duration = normalizeDuration(durationMs);
    if (duration !== null) this.totalApiDurationWithoutRetriesMs += duration;
  }

  addToTotalToolDuration(durationMs: number): void {
    const duration = normalizeDuration(durationMs);
    if (duration !== null) this.totalToolDurationMs += duration;
  }

  private addCompletedToolDuration(callId: string): void {
    const startedAt = this.toolStartedAtByCallId.get(callId);
    if (startedAt === undefined) return;
    this.toolStartedAtByCallId.delete(callId);
    this.addToTotalToolDuration(monotonicMs() - startedAt);
  }

  addToTotalLinesChanged(added: number, removed: number): void {
    if (Number.isFinite(added)) {
      this.currentLinesAdded += Math.max(0, Math.trunc(added));
    }
    if (Number.isFinite(removed)) {
      this.currentLinesRemoved += Math.max(0, Math.trunc(removed));
    }
  }

  addTokenUsage(delta: TokenUsageDelta): void {
    const provider =
      normalizeProviderMetadataIdentity(delta.provider) ?? this.currentProvider ?? undefined;
    const key = usageKey(delta.model, provider);
    const usage = this.perModel.get(key) ?? emptyModelUsage(delta.model, provider);
    const promptTokens = normalizeCounter(delta.promptTokens);
    const completionTokens = normalizeCounter(delta.completionTokens);
    const reasoningOutputTokens = normalizeCounter(delta.reasoningOutputTokens);
    const totalTokens =
      delta.totalTokens === undefined
        ? promptTokens + completionTokens + reasoningOutputTokens
        : normalizeCounter(delta.totalTokens);
    usage.inputTokens += promptTokens;
    usage.outputTokens += completionTokens;
    usage.cachedInputTokens += normalizeCounter(delta.cachedInputTokens);
    usage.cacheCreationInputTokens += normalizeCounter(
      delta.cacheCreationInputTokens,
    );
    if (delta.cacheCreation1hInputTokens !== undefined) {
      usage.cacheCreation1hInputTokens = (usage.cacheCreation1hInputTokens ?? 0) + normalizeCounter(delta.cacheCreation1hInputTokens);
    }
    usage.reasoningOutputTokens += reasoningOutputTokens;
    usage.webSearchRequests += normalizeCounter(delta.webSearchRequests);
    usage.totalTokens += totalTokens;
    this.perModel.set(key, usage);
    this.currentModel = delta.model;
    this.currentProvider = provider ?? null;
    this.lastUsageKey = key;

    const costUsd = normalizeCost(delta.costUsd);
    if (costUsd > 0) {
      this.recordExplicitCost(
        key,
        {
          model: delta.model,
          ...(provider !== undefined ? { provider } : {}),
          inputTokens: promptTokens,
          outputTokens: completionTokens,
          cachedInputTokens: normalizeCounter(delta.cachedInputTokens),
          cacheCreationInputTokens: normalizeCounter(
            delta.cacheCreationInputTokens,
          ),
          cacheCreation1hInputTokens: delta.cacheCreation1hInputTokens,
          reasoningOutputTokens,
          webSearchRequests: normalizeCounter(delta.webSearchRequests),
          totalTokens,
          turns: 0,
        },
        costUsd,
      );
    }

    if (this.registryPricedCostUnknown(key, usage)) {
      this.unknownCostModels.add(key);
    }
  }

  /**
   * True when the tokens priced from the registry (those without an explicit
   * or restored cost) have no known price. A model whose every call carried
   * the provider's charge is fully known even when its rate card is not.
   */
  private registryPricedCostUnknown(key: string, usage: ModelUsage): boolean {
    let rest = usage;
    const restoredBaseline = this.restoredPerModelBaselines.get(key);
    if (restoredBaseline !== undefined && this.restoredPerModelCostUsd.has(key)) {
      rest = subtractModelUsage(rest, restoredBaseline);
    }
    const explicitUsage = this.explicitPerModelUsage.get(key);
    if (explicitUsage !== undefined) rest = subtractModelUsage(rest, explicitUsage);
    const used = rest.inputTokens + rest.outputTokens + rest.cachedInputTokens +
      rest.cacheCreationInputTokens + rest.reasoningOutputTokens + rest.webSearchRequests + rest.totalTokens;
    return used > 0 && !computeUsdCostWithResolution(rest, this.registry).known;
  }

  /**
   * Attribute `costUsd` to these tokens directly: getModelUsageCostUsd adds
   * it and prices only the model's remaining tokens from the registry.
   */
  private recordExplicitCost(
    key: string,
    delta: ModelUsage,
    costUsd: number,
  ): void {
    const explicit =
      this.explicitPerModelUsage.get(key) ??
      emptyModelUsage(delta.model, delta.provider);
    explicit.inputTokens += delta.inputTokens;
    explicit.outputTokens += delta.outputTokens;
    explicit.cachedInputTokens += delta.cachedInputTokens;
    explicit.cacheCreationInputTokens += delta.cacheCreationInputTokens;
    if (delta.cacheCreation1hInputTokens !== undefined) {
      explicit.cacheCreation1hInputTokens = (explicit.cacheCreation1hInputTokens ?? 0) + delta.cacheCreation1hInputTokens;
    }
    explicit.reasoningOutputTokens += delta.reasoningOutputTokens;
    explicit.webSearchRequests += delta.webSearchRequests;
    explicit.totalTokens += delta.totalTokens;
    this.explicitPerModelUsage.set(key, explicit);
    this.explicitPerModelCostUsd.set(
      key,
      (this.explicitPerModelCostUsd.get(key) ?? 0) + costUsd,
    );
  }

  getTotalLinesAdded(): number {
    return this.restoredLinesAdded + this.currentLinesAdded;
  }

  getTotalLinesRemoved(): number {
    return this.restoredLinesRemoved + this.currentLinesRemoved;
  }

  setFpsMetrics(metrics: CostFpsMetrics | undefined): void {
    this.fpsAverage = metrics?.averageFps;
    this.fpsLow1Pct = metrics?.low1PctFps;
  }

  setFpsMetricsProvider(
    provider: (() => CostFpsMetrics | undefined) | null,
  ): () => void {
    this.fpsMetricsProvider = provider;
    return () => {
      if (this.fpsMetricsProvider === provider) {
        this.fpsMetricsProvider = null;
      }
    };
  }

  /** One-line session cost summary for `/status`. */
  formatSummary(): string {
    const cost = this.getTotalCostUsd();
    const input = this.getTotalInputTokens();
    const output = this.getTotalOutputTokens();
    const turns = this.getTotalTurns();
    const duration = formatDuration(this.getTotalDurationMs());
    const unknown = this.hasUnknownModelCost() ? " • unknown-cost" : "";
    return `${formatUsdCost(cost)} • in=${formatTokenCount(input)} out=${formatTokenCount(output)} • turns=${turns} • ${duration}${unknown}`;
  }

  /** Multi-line summary equivalent to the upstream exit cost summary. */
  formatTotalCost(): string {
    const modelLines = this.getPerModelUsage().map((usage) => {
      const cost = this.getModelUsageCostUsd(usage);
      const label = usage.provider
        ? `${usage.provider}/${usage.model}`
        : usage.model;
      const usageParts = [
        `${formatTokenCount(usage.inputTokens)} input`,
        `${formatTokenCount(usage.outputTokens)} output`,
      ];
      if (usage.cachedInputTokens > 0) {
        usageParts.push(`${formatTokenCount(usage.cachedInputTokens)} cache read`);
      }
      if (usage.cacheCreationInputTokens > 0) {
        usageParts.push(
          `${formatTokenCount(usage.cacheCreationInputTokens)} cache write`,
        );
      }
      if (usage.webSearchRequests > 0) {
        usageParts.push(
          `${formatTokenCount(usage.webSearchRequests)} ${usage.provider === "deepseek" ? "web tools" : "web search"}`,
        );
      }
      return `${label}: ${usageParts.join(", ")} (${formatUsdCost(cost)})`;
    });
    const unknownSuffix = this.hasUnknownModelCost()
      ? " (costs may be inaccurate due to unknown model pricing)"
      : "";
    return [
      `Total cost: ${formatUsdCost(this.getTotalCostUsd())}${unknownSuffix}`,
      `Total duration (API): ${formatDuration(this.getTotalApiDurationMs())}`,
      `Total duration (wall): ${formatDuration(this.getTotalDurationMs())}`,
      `Total code changes: ${formatTokenCount(this.getTotalLinesAdded())} lines added, ${formatTokenCount(this.getTotalLinesRemoved())} lines removed`,
      modelLines.length > 0
        ? "Usage by model:"
        : `Usage: ${formatTokenCount(this.getTotalInputTokens())} input, ${formatTokenCount(this.getTotalOutputTokens())} output`,
      ...modelLines.map((line) => `  ${line}`),
    ].join("\n");
  }

  /** Reset state (for `/clear` and tests). */
  reset(): void {
    this.perModel.clear();
    this.totalApiDurationMs = 0;
    this.totalApiDurationWithoutRetriesMs = 0;
    this.totalToolDurationMs = 0;
    this.toolStartedAtByCallId.clear();
    this.lastTurnStartMs = null;
    this.currentModel = null;
    this.currentProvider = null;
    this.lastUsageKey = null;
    this.unknownCostModels.clear();
    this.restoredAggregateBaseline = emptyTotals();
    this.restoredCostAdjustmentUsd = 0;
    this.restoredPerModelBaselines = new Map();
    this.restoredPerModelCostUsd = new Map();
    this.explicitPerModelUsage = new Map();
    this.planUsage.clear();
    this.explicitPerModelCostUsd = new Map();
    this.restoredSessionId = null;
    this.restoredSessionTotals = null;
    this.restoredWallDurationMs = 0;
    this.restoredApiDurationMs = 0;
    this.restoredApiDurationWithoutRetriesMs = 0;
    this.restoredToolDurationMs = 0;
    this.restoredLinesAdded = 0;
    this.restoredLinesRemoved = 0;
    this.currentLinesAdded = 0;
    this.currentLinesRemoved = 0;
    this.apiDurationObservedThisTurn = false;
    this.fpsAverage = undefined;
    this.fpsLow1Pct = undefined;
  }

  isDegraded(): boolean {
    return this.saveDegraded;
  }

  // ─────────────────────────────────────────────────────────────────
  // Cross-session persistence
  // ─────────────────────────────────────────────────────────────────

  /**
   * Configure (or reconfigure) the persistence target. Useful when the
   * sidecar is constructed before the project dir / session id are
   * known (e.g., tests mutate it later).
   */
  setPersistenceContext(opts: {
    readonly projectDir: string;
    readonly sessionId: string;
  }): void {
    this.projectDir = opts.projectDir;
    this.sessionId = opts.sessionId;
  }

  setCurrentSessionId(sessionId: string): void {
    this.sessionId = sessionId;
    this.sessionStartedAtWallMs = Date.now();
  }

  private get totalsPath(): string | null {
    return this.projectDir
      ? join(this.projectDir, COST_TOTALS_FILENAME)
      : null;
  }

  /**
   * Load lifetime totals from disk. Missing file → empty state (no
   * warning). Malformed JSON or bad schema → empty state + warning
   * diagnostic. Safe to call before the sidecar is wired into the
   * event log.
   */
  async loadFromDisk(): Promise<void> {
    this.loaded = true;
    const path = this.totalsPath;
    if (!path) return;
    let raw: string;
    try {
      raw = await fsp.readFile(path, "utf8");
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") return; // first-run, start empty
      this.onDiagnostic?.({
        level: "warning",
        cause: "cost_load_failed",
        message: `cost-totals read failed: ${code ?? (err as Error).message}`,
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.onDiagnostic?.({
        level: "warning",
        cause: "cost_load_corrupt",
        message: `cost-totals JSON parse failed: ${(err as Error).message}`,
      });
      return;
    }
    const validated = validateTotalsFile(parsed);
    if (!validated) {
      this.onDiagnostic?.({
        level: "warning",
        cause: "cost_load_corrupt",
        message: "cost-totals schema invalid",
      });
      return;
    }
    // Coerce partial totalUsage (forward-compat: missing fields → 0).
    this.loadedTotalUsage = coerceTotals(validated.totalUsage);
    this.loadedTotalCostUsd = normalizeCost(validated.totalCostUsd);
    this.loadedSessions = validated.sessions
      .map((record) => coerceSessionRecord(record))
      .filter((record): record is SessionCostRecord => record !== null);
  }

  /** Current session's in-memory totals, in `CostTotals` shape. */
  getSessionTotals(): CostTotals {
    return addTotals(this.restoredAggregateBaseline, this.getPerModelTotals());
  }

  private getPerModelTotals(): CostTotals {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let reasoningOutputTokens = 0;
    let webSearchRequests = 0;
    let totalTokens = 0;
    for (const usage of this.perModel.values()) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      cacheReadTokens += usage.cachedInputTokens;
      cacheCreationTokens += usage.cacheCreationInputTokens;
      reasoningOutputTokens += usage.reasoningOutputTokens;
      webSearchRequests += usage.webSearchRequests;
      totalTokens += usage.totalTokens;
    }
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      reasoningOutputTokens,
      webSearchRequests,
      totalTokens,
    };
  }

  private buildSessionRecord(): SessionCostRecord | null {
    if (!this.projectDir || !this.sessionId) return null;
    return {
      sessionId: this.sessionId,
      startedAtMs: this.sessionStartedAtWallMs,
      endedAtMs: Date.now(),
      usage: this.getSessionTotals(),
      costUsd: this.getTotalCostUsd(),
      modelUsage: this.getSessionModelUsage(),
      durationMs: this.getTotalDurationMs(),
      apiDurationMs: this.getTotalApiDurationMs(),
      apiDurationWithoutRetriesMs: this.getTotalApiDurationWithoutRetriesMs(),
      toolDurationMs: this.getTotalToolDurationMs(),
      linesAdded: this.getTotalLinesAdded(),
      linesRemoved: this.getTotalLinesRemoved(),
      ...(this.fpsAverage !== undefined ? { fpsAverage: this.fpsAverage } : {}),
      ...(this.fpsLow1Pct !== undefined ? { fpsLow1Pct: this.fpsLow1Pct } : {}),
    };
  }

  /**
   * Lifetime totals — loaded-from-disk totals plus the current
   * session's in-memory tally. Returned values are tokens, not cost.
   */
  getLifetimeTotals(): CostTotals {
    return addTotals(this.loadedTotalUsage, this.getSessionTotals());
  }

  getLifetimeCostUsd(): number {
    return this.loadedTotalCostUsd + this.getTotalCostUsd();
  }

  /**
   * Append a finished session's totals to the sessions[] array. Does
   * not itself write to disk — call `saveToDisk()` afterward.
   */
  appendSessionRecord(summary: SessionCostRecord): void {
    this.loadedSessions.push(summary);
    this.loadedTotalUsage = addTotals(this.loadedTotalUsage, summary.usage);
    this.loadedTotalCostUsd += summary.costUsd;
  }

  replaceSessionRecord(summary: SessionCostRecord): void {
    const index = this.loadedSessions.findIndex(
      (record) => record.sessionId === summary.sessionId,
    );
    if (index >= 0) {
      const previous = this.loadedSessions[index]!;
      this.loadedTotalUsage = subtractTotals(
        this.loadedTotalUsage,
        coerceTotals(previous.usage),
      );
      this.loadedTotalCostUsd = Math.max(
        0,
        this.loadedTotalCostUsd - previous.costUsd,
      );
      this.loadedSessions[index] = summary;
    } else {
      this.loadedSessions.push(summary);
    }
    this.loadedTotalUsage = addTotals(this.loadedTotalUsage, summary.usage);
    this.loadedTotalCostUsd += summary.costUsd;
  }

  restoreSessionCostsForSession(sessionId: string): boolean {
    if (this.restoredSessionId === sessionId) {
      return true;
    }
    if (this.hasCurrentSessionCostState()) {
      return false;
    }
    if (!this.loaded) {
      return false;
    }

    const index = this.loadedSessions.findIndex(
      (record) => record.sessionId === sessionId,
    );
    if (index < 0) {
      return false;
    }
    const [record] = this.loadedSessions.splice(index, 1);
    if (!record) {
      return false;
    }

    const restoredUsage = coerceTotals(record.usage);
    this.loadedTotalUsage = subtractTotals(this.loadedTotalUsage, restoredUsage);
    this.loadedTotalCostUsd = Math.max(
      0,
      this.loadedTotalCostUsd - record.costUsd,
    );
    this.sessionId = sessionId;
    this.sessionStartedAtWallMs = record.startedAtMs;
    this.restoredSessionId = sessionId;
    this.restoredWallDurationMs =
      record.durationMs ?? Math.max(0, record.endedAtMs - record.startedAtMs);
    this.restoredApiDurationMs = record.apiDurationMs ?? 0;
    this.restoredApiDurationWithoutRetriesMs =
      record.apiDurationWithoutRetriesMs ?? record.apiDurationMs ?? 0;
    this.restoredToolDurationMs = record.toolDurationMs ?? 0;
    this.restoredLinesAdded = record.linesAdded ?? 0;
    this.restoredLinesRemoved = record.linesRemoved ?? 0;
    this.fpsAverage = record.fpsAverage;
    this.fpsLow1Pct = record.fpsLow1Pct;

    const modelUsage = (record.modelUsage ?? [])
      .map((row) => coerceSessionModelUsage(row))
      .filter((row): row is SessionCostModelUsage => row !== null);
    if (modelUsage.length === 0) {
      this.restoredAggregateBaseline = restoredUsage;
      this.restoredCostAdjustmentUsd = record.costUsd;
      this.restoredSessionTotals = this.getSessionTotals();
      return true;
    }

    let restoredModelCostUsd = 0;
    for (const row of modelUsage) {
      const usage: ModelUsage = {
        model: row.model,
        ...(row.provider !== undefined ? { provider: row.provider } : {}),
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedInputTokens: row.cacheReadTokens,
        cacheCreationInputTokens: row.cacheCreationTokens,
        reasoningOutputTokens: row.reasoningOutputTokens,
        webSearchRequests: row.webSearchRequests,
        totalTokens: row.totalTokens,
        turns: row.turns,
      };
      const key = usageKey(usage.model, usage.provider);
      if (row.planCalls !== undefined) this.planUsage.set(key, {
        planCalls: row.planCalls, apiEquivalentUsd: row.apiEquivalentUsd ?? 0,
        planAccountingCostUsd: row.planAccountingCostUsd ?? row.apiEquivalentUsd ?? 0,
        ...(row.apiEquivalentUnknown ? { apiEquivalentUnknown: true } : {}),
      });
      this.perModel.set(key, usage);
      this.restoredPerModelBaselines.set(key, { ...usage });
      this.restoredPerModelCostUsd.set(key, row.costUsd);
      if (!(row.costKnown ?? computeUsdCostWithResolution(usage, this.registry).known)) {
        this.unknownCostModels.add(key);
      }
      restoredModelCostUsd += row.costUsd;
    }
    this.restoredAggregateBaseline = emptyTotals();
    this.restoredCostAdjustmentUsd = record.costUsd - restoredModelCostUsd;
    this.restoredSessionTotals = this.getSessionTotals();
    return true;
  }

  /**
   * The usage this session's persisted record carried into the current
   * totals on resume, or null when nothing was restored. Everything
   * `getSessionTotals()` reports beyond it was observed by this process.
   */
  getRestoredSessionTotals(): CostTotals | null {
    return this.restoredSessionTotals;
  }

  getStoredSessionRecord(sessionId: string): SessionCostRecord | undefined {
    return this.loadedSessions.find((record) => record.sessionId === sessionId);
  }

  private hasCurrentSessionCostState(): boolean {
    return (
      this.perModel.size > 0 ||
      this.restoredSessionId !== null ||
      this.currentLinesAdded > 0 ||
      this.currentLinesRemoved > 0 ||
      this.totalApiDurationMs > 0 ||
      this.totalApiDurationWithoutRetriesMs > 0 ||
      this.totalToolDurationMs > 0 ||
      this.toolStartedAtByCallId.size > 0
    );
  }

  async saveCurrentSessionCosts(): Promise<void> {
    if (!this.projectDir || !this.sessionId) return;
    this.setFpsMetrics(this.fpsMetricsProvider?.());
    if (!this.loaded) await this.loadFromDisk();
    const record = this.buildSessionRecord();
    if (!record) return;
    this.replaceSessionRecord(record);
    await this.saveToDisk();
  }

  /**
   * Atomically write the current lifetime totals to disk. Tolerates
   * disk failure: emits `cost_save_failed` warning and flags the
   * sidecar degraded but keeps the in-memory totals intact so the
   * next save attempt can succeed.
   */
  async saveToDisk(): Promise<void> {
    const path = this.totalsPath;
    if (!path) return;
    if (!this.loaded) await this.loadFromDisk();
    const payload: CostTotalsFile = {
      version: COST_TOTALS_SCHEMA_VERSION,
      totalUsage: this.loadedTotalUsage,
      totalCostUsd: this.loadedTotalCostUsd,
      sessions: this.loadedSessions,
      updatedAtMs: Date.now(),
    };
    try {
      await fsp.mkdir(this.projectDir!, { recursive: true });
      await this.writeImpl(path, JSON.stringify(payload));
      this.saveDegraded = false;
    } catch (err) {
      this.saveDegraded = true;
      this.onDiagnostic?.({
        level: "warning",
        cause: "cost_save_failed",
        message: `cost-totals atomic write failed: ${(err as { code?: string }).code ?? (err as Error).message}`,
      });
    }
  }

  /**
   * Sidecar lifecycle hook invoked by `SidecarManager.stop()` during
   * session shutdown. Finalizes the current session into `sessions[]`
   * and flushes to disk. Called before the event-log is closed so
   * any diagnostic emissions still land in the rollout.
   */
  async stop(): Promise<void> {
    this.disposeExitSummary?.();
    this.disposeExitSummary = null;
    this.writeExitSummary();
    await this.saveCurrentSessionCosts();
  }

  start(): void {
    if (this.exitSummaryOpts === false || this.disposeExitSummary) return;
    const processLike = this.exitSummaryOpts.processLike ?? process;
    const onExit = (): void => {
      this.writeExitSummary();
    };
    processLike.on("exit", onExit);
    this.disposeExitSummary = () => {
      processLike.off("exit", onExit);
    };
  }

  private writeExitSummary(): void {
    if (this.exitSummaryOpts === false || this.exitSummaryPrinted) return;
    const shouldPrint = this.exitSummaryOpts.shouldPrint ?? (() => true);
    if (!shouldPrint()) return;
    const processLike = this.exitSummaryOpts.processLike ?? process;
    const getSummary =
      this.exitSummaryOpts.getSummary ?? (() => this.formatTotalCost());
    processLike.stdout.write(`\n${getSummary()}\n`);
    this.exitSummaryPrinted = true;
  }
}

export function registerCostSummaryOnExit(
  sidecar: CostSidecar,
  opts: CostSummaryExitHookOptions = {},
): () => void {
  const processLike = opts.processLike ?? process;
  const shouldPrint = opts.shouldPrint ?? (() => true);
  const getSummary = opts.getSummary ?? (() => sidecar.formatTotalCost());
  const onExit = (): void => {
    if (!shouldPrint()) return;
    processLike.stdout.write(`\n${getSummary()}\n`);
  };
  processLike.on("exit", onExit);
  return () => {
    processLike.off("exit", onExit);
  };
}
