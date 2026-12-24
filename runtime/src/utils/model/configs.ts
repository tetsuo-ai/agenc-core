import type { ModelName } from './model.js'
import { isModelAlias } from './aliases.js'

export type ModelConfig = {
  readonly [provider: string]: ModelName
}

// ---------------------------------------------------------------------------
// OpenAI model mappings
// Every AgenC model tier maps to OpenAI's default, GPT-6.2 Astra (owner,
// 2026-11-20; gpt-5 shuts down on 2026-12-11, gpt-4o and gpt-4o-mini on
// 2027-01-14).
// Resolve through the canonical session model selection.
// ---------------------------------------------------------------------------
export const OPENAI_MODEL_DEFAULTS = {
  opus: 'gpt-6.2-astra',
  sonnet: 'gpt-6.2-astra',
  haiku: 'gpt-6.2-astra',
} as const

// ---------------------------------------------------------------------------
// Gemini model mappings
// Maps AgenC model tiers to Google Gemini equivalents.
// Resolve through the canonical session model selection.
// ---------------------------------------------------------------------------
export const GEMINI_MODEL_DEFAULTS = {
  opus: 'gemini-3.1-pro-preview',   // most capable
  sonnet: 'gemini-3.8-flash',              // balanced
  haiku: 'gemini-3.5-flash-lite',          // fast & cheap
} as const

// @[MODEL LAUNCH]: Add a new AGENC_*_CONFIG constant here. Double check the correct model strings
// here since the pattern may change.
//
// `openai` is OpenAI's own column: GPT-6.2 Astra for every tier.
// `openaiCompatible` keeps the names the OpenAI column held before, for the
// providers without a column of their own (LM Studio, OpenAI-compatible
// servers, Ollama, OpenRouter, Groq, DeepSeek, Meta and the rest), so the
// OpenAI default does not change what an alias means on them.

export const AGENC_3_7_SONNET_CONFIG = {
  firstParty: 'claude-3-7-sonnet-20250219',
  bedrock: 'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
  vertex: 'claude-3-7-sonnet@20250219',
  foundry: 'claude-3-7-sonnet',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o-mini',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_3_5_V2_SONNET_CONFIG = {
  firstParty: 'claude-3-5-sonnet-20241022',
  bedrock: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  vertex: 'claude-3-5-sonnet-v2@20241022',
  foundry: 'claude-3-5-sonnet',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o-mini',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_3_5_HAIKU_CONFIG = {
  firstParty: 'claude-3-5-haiku-20241022',
  bedrock: 'us.anthropic.claude-3-5-haiku-20241022-v1:0',
  vertex: 'claude-3-5-haiku@20241022',
  foundry: 'claude-3-5-haiku',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o-mini',
  gemini: 'gemini-3.5-flash-lite',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_HAIKU_4_5_CONFIG = {
  firstParty: 'claude-haiku-4-5-20251001',
  bedrock: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  vertex: 'claude-haiku-4-5@20251001',
  foundry: 'claude-haiku-4-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o-mini',
  gemini: 'gemini-3.5-flash-lite',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_SONNET_4_CONFIG = {
  firstParty: 'claude-sonnet-4-20250514',
  bedrock: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
  vertex: 'claude-sonnet-4@20250514',
  foundry: 'claude-sonnet-4',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o-mini',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_SONNET_4_5_CONFIG = {
  firstParty: 'claude-sonnet-4-5-20250929',
  bedrock: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  vertex: 'claude-sonnet-4-5@20250929',
  foundry: 'claude-sonnet-4-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_CONFIG = {
  firstParty: 'claude-opus-4-20250514',
  bedrock: 'us.anthropic.claude-opus-4-20250514-v1:0',
  vertex: 'claude-opus-4@20250514',
  foundry: 'claude-opus-4',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_1_CONFIG = {
  firstParty: 'claude-opus-4-1-20250805',
  bedrock: 'us.anthropic.claude-opus-4-1-20250805-v1:0',
  vertex: 'claude-opus-4-1@20250805',
  foundry: 'claude-opus-4-1',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_5_CONFIG = {
  firstParty: 'claude-opus-4-5-20251101',
  bedrock: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
  vertex: 'claude-opus-4-5@20251101',
  foundry: 'claude-opus-4-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_6_CONFIG = {
  firstParty: 'claude-opus-4-6',
  bedrock: 'us.anthropic.claude-opus-4-6-v1',
  vertex: 'claude-opus-4-6',
  foundry: 'claude-opus-4-6',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
  xai: 'grok-4.3',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_7_CONFIG = {
  firstParty: 'claude-opus-4-7',
  bedrock: 'us.anthropic.claude-opus-4-7-v1',
  vertex: 'claude-opus-4-7',
  foundry: 'claude-opus-4-7',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_OPUS_4_8_CONFIG = {
  firstParty: 'claude-opus-4-8',
  bedrock: 'us.anthropic.claude-opus-4-8-v1',
  vertex: 'claude-opus-4-8',
  foundry: 'claude-opus-4-8',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

// Claude Fable 5: most capable widely released model (GA, $10/$50 per MTok,
// 1M context default, 128K max output; verified against provider docs
// 2026-07-08). Bedrock/Vertex/Foundry ids follow the family convention (the
// migration docs confirm the family is served on those platforms, but the
// exact provider id strings are not published — mirror of the opus48
// convention).
export const AGENC_FABLE_5_CONFIG = {
  firstParty: 'claude-fable-5',
  bedrock: 'us.anthropic.claude-fable-5-v1',
  vertex: 'claude-fable-5',
  foundry: 'claude-fable-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

export const AGENC_SONNET_4_6_CONFIG = {
  firstParty: 'claude-sonnet-4-6',
  bedrock: 'us.anthropic.claude-sonnet-4-6',
  vertex: 'claude-sonnet-4-6',
  foundry: 'claude-sonnet-4-6',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M2.5',
} as const satisfies ModelConfig

// The current lineup on platform.claude.com (2026-09-11). Provider ids on
// Bedrock/Vertex/Foundry follow the documented spellings on the models
// overview (Bedrock `anthropic.claude-<model>`, the others the API id).
export const AGENC_FABLE_5_1_CONFIG = {
  firstParty: 'claude-fable-5-1',
  bedrock: 'us.anthropic.claude-fable-5-1-v1',
  vertex: 'claude-fable-5-1',
  foundry: 'claude-fable-5-1',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M3',
} as const satisfies ModelConfig

// Claude Opus 5.6 and Sonnet 5.6 (released 2026-12-21) and Fable 5.2
// (2026-11-09): 1M context, 128K max output, always-on adaptive thinking.
// Every platform takes the API id but Amazon Bedrock, whose documented ids
// carry the `global.` inference profile. The other columns keep the mappings
// of the tier.
export const AGENC_OPUS_5_6_CONFIG = {
  firstParty: 'claude-opus-5-6',
  bedrock: 'global.anthropic.claude-opus-5-6',
  vertex: 'claude-opus-5-6',
  foundry: 'claude-opus-5-6',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M3',
} as const satisfies ModelConfig

export const AGENC_FABLE_5_2_CONFIG = {
  ...AGENC_FABLE_5_1_CONFIG,
  firstParty: 'claude-fable-5-2',
  bedrock: 'global.anthropic.claude-fable-5-2',
  vertex: 'claude-fable-5-2',
  foundry: 'claude-fable-5-2',
} as const satisfies ModelConfig

// Claude Opus 5.5 (released 2026-09-22): $4/$20 per MTok, 1M context, 128K
// max output, always-on adaptive thinking with effort defaulting to medium.
// The API, Google Cloud, Foundry and Claude Platform on AWS all use the API
// id; the documented Bedrock id is `anthropic.claude-opus-5-5`, which the
// bedrock value below spells in this file's inference-profile convention.
export const AGENC_OPUS_5_5_CONFIG = {
  firstParty: 'claude-opus-5-5',
  bedrock: 'us.anthropic.claude-opus-5-5-v1',
  vertex: 'claude-opus-5-5',
  foundry: 'claude-opus-5-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M3',
} as const satisfies ModelConfig

export const AGENC_OPUS_5_CONFIG = {
  firstParty: 'claude-opus-5',
  bedrock: 'us.anthropic.claude-opus-5-v1',
  vertex: 'claude-opus-5',
  foundry: 'claude-opus-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.1-pro-preview',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M3',
} as const satisfies ModelConfig

export const AGENC_SONNET_5_CONFIG = {
  firstParty: 'claude-sonnet-5',
  bedrock: 'us.anthropic.claude-sonnet-5-v1',
  vertex: 'claude-sonnet-5',
  foundry: 'claude-sonnet-5',
  openai: 'gpt-6.2-astra',
  openaiCompatible: 'gpt-4o',
  gemini: 'gemini-3.8-flash',
  github: 'github:copilot',
  agenc: 'gpt-5.5',
  'nvidia-nim': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  minimax: 'MiniMax-M3',
} as const satisfies ModelConfig

// Official Sonnet 5.5 platform IDs (2026-09-29). Preserve the existing
// cross-provider tier mappings and defaults; only Claude identities change.
export const AGENC_SONNET_5_5_CONFIG = {
  ...AGENC_SONNET_5_CONFIG,
  firstParty: 'claude-sonnet-5-5',
  bedrock: 'anthropic.claude-sonnet-5-5',
  vertex: 'claude-sonnet-5-5',
  foundry: 'claude-sonnet-5-5',
} as const satisfies ModelConfig

export const AGENC_SONNET_5_6_CONFIG = {
  ...AGENC_SONNET_5_CONFIG,
  firstParty: 'claude-sonnet-5-6',
  bedrock: 'global.anthropic.claude-sonnet-5-6',
  vertex: 'claude-sonnet-5-6',
  foundry: 'claude-sonnet-5-6',
} as const satisfies ModelConfig

// @[MODEL LAUNCH]: Register the new config here.
export const ALL_MODEL_CONFIGS = {
  haiku35: AGENC_3_5_HAIKU_CONFIG,
  haiku45: AGENC_HAIKU_4_5_CONFIG,
  sonnet35: AGENC_3_5_V2_SONNET_CONFIG,
  sonnet37: AGENC_3_7_SONNET_CONFIG,
  sonnet40: AGENC_SONNET_4_CONFIG,
  sonnet45: AGENC_SONNET_4_5_CONFIG,
  sonnet46: AGENC_SONNET_4_6_CONFIG,
  opus40: AGENC_OPUS_4_CONFIG,
  opus41: AGENC_OPUS_4_1_CONFIG,
  opus45: AGENC_OPUS_4_5_CONFIG,
  opus46: AGENC_OPUS_4_6_CONFIG,
  opus47: AGENC_OPUS_4_7_CONFIG,
  opus48: AGENC_OPUS_4_8_CONFIG,
  opus56: AGENC_OPUS_5_6_CONFIG,
  opus55: AGENC_OPUS_5_5_CONFIG,
  opus5: AGENC_OPUS_5_CONFIG,
  sonnet5: AGENC_SONNET_5_CONFIG,
  sonnet55: AGENC_SONNET_5_5_CONFIG,
  sonnet56: AGENC_SONNET_5_6_CONFIG,
  fable52: AGENC_FABLE_5_2_CONFIG,
  fable51: AGENC_FABLE_5_1_CONFIG,
  fable5: AGENC_FABLE_5_CONFIG,
} as const satisfies Record<string, ModelConfig>

export type ModelKey = keyof typeof ALL_MODEL_CONFIGS

/** Resolve one canonical tier mapping without consulting runtime/session state. */
export function modelConfigIdForProvider(
  provider: string,
  key: ModelKey,
): ModelName {
  const providerKey = (() => {
    switch (provider) {
      case 'grok':
        return 'xai'
      case 'anthropic':
        return 'firstParty'
      case 'amazon-bedrock':
        return 'bedrock'
      case 'ollama':
      case 'lmstudio':
      case 'openai-compatible':
      case 'openrouter':
      case 'groq':
      case 'deepseek':
      case 'meta':
        return 'openaiCompatible'
      default:
        return provider
    }
  })()
  const config = ALL_MODEL_CONFIGS[key]
  const lookup = config as Readonly<Record<string, ModelName | undefined>>
  // Providers without a column of their own keep the OpenAI-style names the
  // OpenAI column held before it moved to GPT-6.2 Astra.
  return lookup[providerKey] ?? lookup.openaiCompatible ?? config.firstParty
}

/**
 * Project a user-facing model alias to the one provider-local model that may
 * be persisted and sent at runtime. Managed overrides are applied here so
 * policy matching and provider binding observe the same identifier.
 */
export function resolveProviderModelAlias(
  provider: string,
  modelInput: string,
  overrides?: Readonly<Record<string, string>>,
): ModelName {
  const trimmed = modelInput.trim()
  const has1mTag = trimmed.toLowerCase().endsWith('[1m]')
  const base = has1mTag ? trimmed.slice(0, -4).trim().toLowerCase() : trimmed.toLowerCase()
  if (!isModelAlias(base)) return trimmed

  const key: ModelKey =
    base === 'sonnet'
      ? 'sonnet46'
      : base === 'haiku'
        ? 'haiku45'
        : 'opus47'
  const canonicalId = ALL_MODEL_CONFIGS[key].firstParty
  const override = overrides?.[canonicalId]?.trim()
  const projected = override || modelConfigIdForProvider(provider, key)
  return has1mTag ? `${projected}[1m]` : projected
}

/** Reverse one configured provider ID to its canonical model ID. */
export function resolveConfiguredModelOverride(
  modelId: string,
  overrides: Readonly<Record<string, string>> | undefined,
): string {
  if (!overrides) return modelId
  for (const [canonicalId, override] of Object.entries(overrides)) {
    if (override === modelId) return canonicalId
  }
  return modelId
}

/** Union of all canonical first-party model IDs, e.g. 'claude-opus-4-6' | 'claude-sonnet-4-5-20250929' | … */
export type CanonicalModelId =
  (typeof ALL_MODEL_CONFIGS)[ModelKey]['firstParty']

/** Runtime list of canonical model IDs — used by comprehensiveness tests. */
export const CANONICAL_MODEL_IDS = Object.values(ALL_MODEL_CONFIGS).map(
  c => c.firstParty,
) as [CanonicalModelId, ...CanonicalModelId[]]

/** Map canonical ID → internal short key. Used to apply settings-based modelOverrides. */
export const CANONICAL_ID_TO_KEY: Record<CanonicalModelId, ModelKey> =
  Object.fromEntries(
    (Object.entries(ALL_MODEL_CONFIGS) as [ModelKey, ModelConfig][]).map(
      ([key, cfg]) => [cfg.firstParty, key],
    ),
  ) as Record<CanonicalModelId, ModelKey>
