/**
 * Third-party chat deployments the QwenCloud Token Plan serves beside its
 * Qwen models (live Models API on a Token Plan key, 2026-10-31). Each keeps
 * the wire contract Core already uses for the same DashScope deployment on
 * Pay-As-You-Go (qwen-current-models.ts): limits, thinking mode, effort enum,
 * tool streaming and output field. `deepseek-v4.1-flash-1017` is the dated
 * deployment of `deepseek-v4.1-flash` and shares its limits and controls.
 * Every id answered a parallel two-tool call and its tool-result round trip on
 * the Token Plan endpoint. The plan's `auto` router publishes no limits or
 * controls and is not listed.
 * The separate Qwen4 preview contract below is documentation-only and has no
 * PAYG route; the released Qwen4 Max shares its PAYG contract. Sources:
 * docs/models/qwen-token-plan-2026-10-31.md, docs/models/qwen4-max-preview-2026-11.md
 * and docs/models/qwen4-max-2026-11.md. That the plan serves Qwen4 35B A3B,
 * Kimi K3.1 Pro, DeepSeek V4.1 Flash 1214 and GLM-5.4 is from models.dev only
 * (2026-12-25), and so is the plan's smaller output limit for DeepSeek 1214.
 */
import type { RegisteredModelCatalogEntry } from "./model-catalog.js";
import {
  isQwen4MaxModel,
  QWEN4_MAX_MODEL,
  QWEN4_MAX_PICKER_PRIORITY,
  qwenCurrentCatalogEntry,
  resolveQwenCurrentModel,
  type QwenCurrentModel,
} from "./qwen-current-models.js";

/** Plan-only preview, documented 2026-11-13. Never inherit a PAYG contract. */
export const QWEN4_MAX_PREVIEW_MODEL = Object.freeze({
  model: "qwen4-max-preview",
  displayName: "Qwen4 Max Preview",
  contextWindow: 1_000_000,
  // The xhigh thinking budget is 262,144; leave 131,072 for the answer.
  maxOutputTokens: 393_216,
  vision: true,
  thinking: "hybrid",
  totalOutputCap: true,
  // Keep the documented off switch and the minimal compatibility alias in
  // saved/session choices. The chat wire sends minimal as low.
  reasoningLevels: Object.freeze(["none", "minimal", "low", "medium", "xhigh"] as const),
  defaultReasoningLevel: "xhigh",
  // Singapore JSON Schema support is unverified and the structured-output
  // guide still excludes the region. Keep the Token Plan's local refusal.
  supportsStructuredOutput: false,
  // Alibaba closes at 2026-11-25 16:00 UTC. Core only supports UTC dates,
  // so retire at the start of that day, 16 hours before the provider closes.
  retiresOn: "2026-11-25",
} satisfies QwenCurrentModel);

export const QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS: readonly string[] = Object.freeze([
  QWEN4_MAX_PREVIEW_MODEL.model,
  "qwen4.0-max-preview",
]);

export function isQwen4MaxPreviewModel(model: string | undefined): boolean {
  return QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS.includes(model?.trim().toLowerCase() ?? "");
}

/** Resolve the billing alias too, without adding a second picker choice. */
export const QWEN_TOKEN_PLAN_PREVIEW_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze(
  QWEN_TOKEN_PLAN_PREVIEW_MODEL_IDS.map((model, index) => qwenCurrentCatalogEntry(
    "qwen-token-plan", { ...QWEN4_MAX_PREVIEW_MODEL, model }, -1,
    index === 0 ? "list" : "none",
  )),
);

/**
 * The released Qwen4 Max on the Token Plan: the same id and wire contract as Pay-As-You-Go (the plan's
 * supported-models table and its live Models API list `qwen4-max`, 2026-11-16). Billed in Credits.
 */
export const QWEN_TOKEN_PLAN_QWEN4_MAX_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze([
  qwenCurrentCatalogEntry("qwen-token-plan", QWEN4_MAX_MODEL, QWEN4_MAX_PICKER_PRIORITY, "list"),
]);

const TOKEN_PLAN_HOSTED_CONTRACTS: Readonly<Record<string, string>> = Object.freeze({
  "deepseek-v4.1-flash": "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017": "deepseek-v4.1-flash",
  "deepseek-v4-pro": "deepseek-v4-pro",
  "deepseek-v4-pro-0813": "deepseek-v4-pro-0813",
  "deepseek-v4-flash-0731": "deepseek-v4-flash-0731",
  "glm-5.3": "glm-5.3",
  "glm-5.2": "glm-5.2",
  "qwen4-35b-a3b": "qwen4-35b-a3b",
  "glm-5.4": "glm-5.4",
  "deepseek-v4.1-flash-1214": "deepseek-v4.1-flash-1214",
  "kimi-k3.1-pro": "kimi-k3.1-pro",
});
const DEEPSEEK_1214_PLAN_OUTPUT_TOKENS = 384_000;

/** Token Plan chat ids beyond its Qwen models, in picker order. */
export const QWEN_TOKEN_PLAN_HOSTED_MODEL_IDS: readonly string[] = Object.freeze(
  Object.keys(TOKEN_PLAN_HOSTED_CONTRACTS),
);

/** The reviewed Token Plan deployment contract, including its plan-only preview. */
export function resolveQwenTokenPlanHostedModel(
  model: string | undefined,
): QwenCurrentModel | undefined {
  const id = model?.trim().toLowerCase();
  if (id === undefined) return undefined;
  if (isQwen4MaxModel(id)) return QWEN4_MAX_MODEL;
  if (isQwen4MaxPreviewModel(id)) {
    return id === QWEN4_MAX_PREVIEW_MODEL.model ? QWEN4_MAX_PREVIEW_MODEL
      : Object.freeze({ ...QWEN4_MAX_PREVIEW_MODEL, model: id });
  }
  const source = Object.hasOwn(TOKEN_PLAN_HOSTED_CONTRACTS, id) ? TOKEN_PLAN_HOSTED_CONTRACTS[id] : undefined;
  const contract = source === undefined ? undefined : resolveQwenCurrentModel(source);
  if (contract === undefined) return undefined;
  if (id === "deepseek-v4.1-flash-1214") return Object.freeze({ ...contract, maxOutputTokens: DEEPSEEK_1214_PLAN_OUTPUT_TOKENS });
  return contract.model === id
    ? contract
    : Object.freeze({ ...contract, model: id, displayName: `${contract.displayName} (1017 snapshot)` });
}

/** Picker rows for the hosted models, after the plan's Qwen models. */
export const QWEN_TOKEN_PLAN_HOSTED_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze(
  QWEN_TOKEN_PLAN_HOSTED_MODEL_IDS.flatMap((id, index) => {
    const entry = resolveQwenTokenPlanHostedModel(id);
    return entry === undefined ? [] : [qwenCurrentCatalogEntry("qwen-token-plan", entry, 12 + index, "list")];
  }),
);
