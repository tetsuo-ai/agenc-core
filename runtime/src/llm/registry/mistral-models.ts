/**
 * Mistral's distinct chat/tool deployments verified on 2026-09-29 against
 * GET /v1/models and official hosted model cards. Account-specific endpoint
 * omissions do not exclude a documented current API route. Alias groups and
 * exact served context lengths come from the endpoint where present.
 * Prices: https://docs.mistral.ai/inference/pricing and
 * https://docs.mistral.ai/models/voxtral-small-25-07.
 * Output is intentionally unspecified when Mistral publishes only a shared
 * input/output context window. Leanstral says 128k without an exact integer.
 *
 * Large 4, Mistral 5 Nano and Flash, GLM 5.4 and GLM 5.3 Flash, and the
 * retirement dates: docs.mistral.ai/models/<slug>, inference/pricing and the
 * release notes, read 2026-12-25. The pages round the limits to 1M, 256K and
 * 128K: the exact numbers are from models.dev, as are the efforts of Mistral 5
 * and of the GLM deployments and the images those two take.
 */
import type { RegisteredModelCatalogEntry } from "./model-catalog.js";
import type { ReasoningEffort } from "../../session/turn-context.js";

export interface MistralChatModel {
  readonly model: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** The most one answer may have. AgenC reserves 64K a call. */
  readonly maxOutputTokensUpperLimit?: number;
  readonly vision: boolean;
  readonly audio?: boolean;
  /** Reasoning is off by default and `high` turns it on. */
  readonly adjustableReasoning?: boolean;
  /** Effort levels of a model that always reasons, at its own default when none is sent. */
  readonly reasoningLevels?: readonly ReasoningEffort[];
  /** The day Mistral has announced for the end of the model (YYYY-MM-DD). */
  readonly retiresOn?: string;
  /** The model Mistral names in its place. */
  readonly replacedBy?: string;
  /** Standard text rates per million tokens, including cached input. */
  readonly rates: readonly [input: number, output: number, cached?: number];
  readonly free?: boolean;
}

/** Mistral Large 4 as `mistral-large-4-0`, and under the alias that follows the newest Large. */
const LARGE_4 = {
  contextWindow: 1_048_576, maxOutputTokensUpperLimit: 262_144, vision: true,
  reasoningLevels: ["low", "medium", "high"], rates: [0.7, 2.1, 0.07],
} as const satisfies Partial<MistralChatModel>;
/** Public preview since 2026-12-17. */
const MISTRAL_5 = {
  contextWindow: 1_048_576, maxOutputTokensUpperLimit: 256_000, vision: true, reasoningLevels: ["low", "high", "max"],
} as const satisfies Partial<MistralChatModel>;

export const MISTRAL_CHAT_MODELS: readonly MistralChatModel[] = Object.freeze([
  { model: "mistral-large-4-0", displayName: "Mistral Large 4", aliases: ["mistral-large-4"], ...LARGE_4 },
  { model: "mistral-medium-latest", displayName: "Mistral Medium 3.5", aliases: ["mistral-medium", "mistral-medium-3-5", "mistral-medium-3.5", "mistral-medium-3", "mistral-medium-2604", "mistral-vibe-cli-latest", "mistral-vibe-cli-with-tools", "magistral-medium-latest"], contextWindow: 262_144, vision: true, adjustableReasoning: true, rates: [1.5, 7.5, 0.15], retiresOn: "2027-04-30", replacedBy: "mistral-large-4-0" },
  { model: "mistral-5-flash", displayName: "Mistral 5 Flash", aliases: [], ...MISTRAL_5, rates: [0.21, 0.6, 0.025] },
  { model: "mistral-5-nano", displayName: "Mistral 5 Nano", aliases: [], ...MISTRAL_5, rates: [0.105, 0.3, 0.0125] },
  { model: "mistral-small-latest", displayName: "Mistral Small 4", aliases: ["mistral-small-2603", "mistral-vibe-cli-fast", "magistral-small-latest"], contextWindow: 262_144, vision: true, adjustableReasoning: true, rates: [0.15, 0.6, 0.015] },
  // The live endpoint serves 256000, while the Codestral model card still says
  // 128k. Prefer deployment metadata over the older static card.
  { model: "codestral-latest", displayName: "Codestral", aliases: ["codestral-2508", "mistral-code-latest", "mistral-code-fim-latest"], contextWindow: 256_000, vision: false, rates: [0.3, 0.9, 0.03], retiresOn: "2026-12-31" },
  { model: "ministral-14b-latest", displayName: "Ministral 3 14B", aliases: ["ministral-14b-2512"], contextWindow: 262_144, vision: true, rates: [0.2, 0.2, 0.02] },
  { model: "ministral-8b-latest", displayName: "Ministral 3 8B", aliases: ["ministral-8b-2512"], contextWindow: 262_144, vision: true, rates: [0.15, 0.15, 0.015] },
  { model: "ministral-3b-latest", displayName: "Ministral 3 3B", aliases: ["ministral-3b-2512"], contextWindow: 131_072, vision: true, rates: [0.1, 0.1, 0.01] },
  { model: "voxtral-small-latest", displayName: "Voxtral Small", aliases: ["voxtral-small-2507"], contextWindow: 32_768, vision: false, audio: true, rates: [0.1, 0.4] },
  { model: "labs-leanstral-1-5", displayName: "Leanstral 1.5", aliases: ["labs-leanstral-1-5-1"], contextWindow: 262_144, vision: true, rates: [0, 0, 0], free: true },
  // Current hosted routes documented in /vibe/code/cli/configuration and
  // their model cards, but omitted by the audit account's /models response.
  // Cards give only 256k or 1M context and 128k GLM output shorthand, so no
  // exact token count or native ZAI effort enum is borrowed for this host.
  // The alias serves Large 4 since its release (models.dev, 2026-12-25).
  { model: "mistral-large-latest", displayName: "Mistral Large (latest: 4)", aliases: [], ...LARGE_4 },
  { model: "mistral-large-2512", displayName: "Mistral Large 3", aliases: [], vision: true, rates: [0.5, 1.5, 0.05] },
  { model: "zai-glm-5-4", displayName: "Z.ai GLM 5.4 (Mistral)", aliases: [], contextWindow: 1_048_576, maxOutputTokensUpperLimit: 128_000, vision: true, reasoningLevels: ["low", "high", "max"], rates: [1.4, 4.4, 0.18] },
  { model: "zai-glm-5-3-flash", displayName: "Z.ai GLM 5.3 Flash (Mistral)", aliases: [], contextWindow: 1_048_576, maxOutputTokensUpperLimit: 131_072, vision: true, reasoningLevels: ["low", "high", "max"], rates: [0.15, 0.5, 0.03] },
  { model: "zai-glm-5-3", displayName: "Z.ai GLM 5.3 (Mistral)", aliases: ["zai-glm-5", "zai-glm-latest"], vision: false, rates: [1.4, 4.4, 0.14] },
  { model: "zai-glm-5-2", displayName: "Z.ai GLM 5.2 (Mistral)", aliases: [], vision: false, rates: [1.4, 4.4, 0.14] },
]);

/** AgenC's output reservation for one call; reasoning and the answer share it. */
const OUTPUT_RESERVATION_TOKENS = 65_536;

export function resolveMistralChatModel(model: string | undefined): MistralChatModel | undefined {
  const normalized = model?.trim().toLowerCase();
  return MISTRAL_CHAT_MODELS.find((entry) => entry.model === normalized || entry.aliases.includes(normalized ?? ""));
}

export const MISTRAL_MODEL_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze(
  MISTRAL_CHAT_MODELS.map((entry, priority) => Object.freeze({
    provider: "mistral", model: entry.model, displayName: entry.displayName,
    ...(entry.contextWindow === undefined ? {} : {contextWindow: entry.contextWindow, maxContextWindow: entry.contextWindow}),
    ...(entry.maxOutputTokens === undefined ? {} : {maxOutputTokens: entry.maxOutputTokens}),
    ...(entry.maxOutputTokensUpperLimit === undefined ? {} : {
      maxOutputTokens: OUTPUT_RESERVATION_TOKENS, maxOutputTokensUpperLimit: entry.maxOutputTokensUpperLimit, maxOutputTokensCappedDefault: true,
    }),
    // The Core message envelope currently has no audio part, so Voxtral's
    // audio API remains outside the exposed chat capability surface.
    inputModalities: entry.vision ? ["text", "image"] as const : ["text"] as const,
    supportsToolUse: true, supportsParallelToolCalls: true,
    supportsStructuredOutput: true, supportsSearchTool: false,
    supportsVerbosity: false, webSearchToolType: "none" as const,
    supportsReasoningSummaries: false, defaultReasoningSummary: "none" as const,
    supportedReasoningLevels: entry.adjustableReasoning ? ["none", "high"] as const : entry.reasoningLevels ?? [],
    ...(entry.adjustableReasoning ? {defaultReasoningLevel: "none" as const} : {}),
    additionalSpeedTiers: [], priority, visibility: "list" as const,
    ...(entry.retiresOn === undefined ? {} : {retiresOn: entry.retiresOn}),
    ...(entry.replacedBy === undefined ? {} : {replacedBy: entry.replacedBy}),
  })),
);

/**
 * The version ids behind the `-latest` names that end on the same day:
 * date-only rows for the exact-id retirement lookup (model-catalog.ts).
 */
export const MISTRAL_RETIRING_VERSION_CATALOG: readonly RegisteredModelCatalogEntry[] = Object.freeze(
  ([["codestral-2508", "codestral-latest"], ["mistral-medium-2604", "mistral-medium-latest"], ["mistral-medium-3-5", "mistral-medium-latest"]] as const)
    .map(([model, latest]) => Object.freeze({
      ...MISTRAL_MODEL_CATALOG.find((entry) => entry.model === latest)!, model, visibility: "none" as const,
    })),
);
