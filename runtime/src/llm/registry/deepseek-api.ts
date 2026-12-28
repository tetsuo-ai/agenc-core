/**
 * Live API releases and peak USD per 1K tokens, checked 2026-12-14.
 * https://api-docs.deepseek.com/quick_start/pricing/
 * Keep the rolling release separate from the stable model IDs, limits and
 * reasoning levels used by replay and token accounting. Desktop imports
 * this catalog too. Gateway snapshots have their own release schedules.
 */
import {
  DEEPSEEK_FLASH_MODEL,
  DEEPSEEK_MODELS as nativeModels,
  DEEPSEEK_MODEL_ALIASES as nativeAliases,
} from "./deepseek-models.js";

const flashLabel = "DeepSeek V4.1 Flash-1214";
export const DEEPSEEK_MODELS = nativeModels.map(entry =>
  entry.model === DEEPSEEK_FLASH_MODEL ? { ...entry, label: flashLabel } : entry,
);
export const DEEPSEEK_MODEL_ALIASES = nativeAliases.map(entry => ({ ...entry, label: flashLabel }));

export const DEEPSEEK_API_RATES = {
  [DEEPSEEK_FLASH_MODEL]: { inputUsdPer1K: 0.0003, cachedInputUsdPer1K: 0.000006, outputUsdPer1K: 0.0012 },
  "deepseek-v4-pro": { inputUsdPer1K: 0.00132, cachedInputUsdPer1K: 0.000044, outputUsdPer1K: 0.00396 },
} as const;
