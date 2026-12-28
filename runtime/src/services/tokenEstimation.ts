/**
 * Source-aligned with `src/services/tokenEstimation.ts` at donor commit
 * 0ca43335375beec6e58711b797d5b0c4bb5019b8.
 *
 * Shape differences:
 *   - AgenC keeps deterministic local estimators in `llm/token-estimation.ts`
 *     and layers provider API counting here.
 *   - Provider clients and optional VCR-style caching are injected so this
 *     service does not read API keys or import an SDK until a caller
 *     explicitly chooses that path.
 */

import type {
  BetaMessageParam,
  BetaToolUnion,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs";

import {
  BUILT_IN_PROVIDER_DEFAULT_MODELS,
} from "../llm/registry/provider-info.js";
import {
  createTokenAccountingConfigurationRevision,
  createTokenAccountingRequest,
  estimateTokenAccountingRequest,
  tokenAccountingService,
  type ProviderTokenCountCapability,
} from "../llm/token-accounting.js";
import {
  roughTokenCountEstimationForMessages,
  type TokenEstimationContent,
  type TokenEstimationMessage,
  type TokenizerProviderHint,
} from "../llm/token-estimation.js";
import type { LLMMessage, LLMTool } from "../llm/types.js";
import { isRecord } from "../utils/record.js";

export {
  bytesPerTokenForFileType,
  detectContentType,
  estimateWithBounds,
  getBytesPerTokenForModel,
  getBytesPerTokenForProvider,
  getCompressionRatio,
  getTokenizerConfig,
  getTokenizerConfigForProvider,
  roughTokenCountEstimation,
  roughTokenCountEstimationForContent,
  roughTokenCountEstimationForFileType,
  roughTokenCountEstimationForMessage,
  roughTokenCountEstimationForMessages,
  roughTokenCountEstimationForProvider,
} from "../llm/token-estimation.js";
export type {
  ContentType,
  ModelTokenizerConfig,
  TokenEstimateBounds,
  TokenEstimationContent,
  TokenEstimationMessage,
  TokenizerProviderHint,
} from "../llm/token-estimation.js";

export type TokenCountProvider = "anthropic" | "vertex";

type AnthropicCountTokensClient = {
  readonly beta: {
    readonly messages: {
      readonly countTokens: (
        input: Record<string, unknown>,
      ) => Promise<{ readonly input_tokens?: number }>;
      readonly create?: (
        input: Record<string, unknown>,
      ) => Promise<{
        readonly usage?: {
          readonly input_tokens?: number;
          readonly cache_creation_input_tokens?: number;
          readonly cache_read_input_tokens?: number;
        };
      }>;
    };
  };
};

export type TokenCountCacheWrapper = <T>(
  messages: readonly BetaMessageParam[],
  tools: readonly BetaToolUnion[],
  run: () => Promise<T>,
) => Promise<T>;

export interface CountMessagesTokensOptions {
  readonly provider?: TokenCountProvider;
  readonly model?: string;
  readonly betas?: readonly string[];
  readonly apiKey?: string;
  readonly baseURL?: string;
  readonly timeoutMs?: number;
  readonly anthropicClient?: AnthropicCountTokensClient;
  readonly createAnthropicClient?: (
    options: CountMessagesTokensOptions,
  ) => AnthropicCountTokensClient | Promise<AnthropicCountTokensClient>;
  readonly withTokenCountCache?: TokenCountCacheWrapper;
  readonly logError?: (error: unknown) => void;
}

export interface CountTokensViaSmallModelOptions extends CountMessagesTokensOptions {
  readonly fallbackModel?: string;
}

const TOKEN_COUNT_THINKING_BUDGET = 1024;
const TOKEN_COUNT_SMALL_MODEL =
  "claude-haiku-4-5"; // branding-scan: allow documented Anthropic API model identifier

const ANTHROPIC_CLI_20250219_BETA_HEADER =
  "claude-code-20250219"; // branding-scan: allow provider-defined Anthropic beta header
const INTERLEAVED_THINKING_BETA_HEADER = "interleaved-thinking-2025-05-14";
const CONTEXT_MANAGEMENT_BETA_HEADER = "context-management-2025-06-27";

export const VERTEX_COUNT_TOKENS_ALLOWED_BETAS = new Set([
  ANTHROPIC_CLI_20250219_BETA_HEADER,
  INTERLEAVED_THINKING_BETA_HEADER,
  CONTEXT_MANAGEMENT_BETA_HEADER,
]);

const defaultCacheWrapper: TokenCountCacheWrapper = async (
  _messages,
  _tools,
  run,
) => run();

const compatibilityObjectIds = new WeakMap<object, number>();
let nextCompatibilityObjectId = 1;

function compatibilityObjectIdentity(value: object | undefined): string {
  if (value === undefined) return "default";
  const existing = compatibilityObjectIds.get(value);
  if (existing !== undefined) return `object-${existing}`;
  const created = nextCompatibilityObjectId++;
  compatibilityObjectIds.set(value, created);
  return `object-${created}`;
}

function compatibilityCountCapability({
  provider,
  model,
  messages,
  tools,
  options,
}: {
  readonly provider: TokenCountProvider;
  readonly model: string;
  readonly messages: readonly BetaMessageParam[];
  readonly tools: readonly BetaToolUnion[];
  readonly options: CountMessagesTokensOptions;
}): ProviderTokenCountCapability {
  const clientIdentity = compatibilityObjectIdentity(
    options.anthropicClient ??
      options.createAnthropicClient,
  );
  return {
    capabilityVersion: `legacy-${provider}-complete-count-v1`,
    adapterRevision: "legacy-token-estimation-adapter-v1",
    configurationRevision: createTokenAccountingConfigurationRevision({
      provider,
      model,
      betas: options.betas ?? [],
      baseURL: options.baseURL ?? null,
      clientIdentity,
      credentialRevision: createTokenAccountingConfigurationRevision(
        options.apiKey ?? "",
      ),
    }),
    countTokens: async () => {
      const containsThinking = hasThinkingBlocks(messages);
      const inputTokens = await countTokensWithAnthropicCompatibility({
        provider,
        model,
        messages,
        tools,
        containsThinking,
        options,
      });
      if (inputTokens === null) {
        throw new Error(`${provider} token-count capability unavailable`);
      }
      return {
        inputTokens,
        complete: true,
        confidence: "high",
        countedComponents: ["messages", "tools", "provider_framing"],
      };
    },
  };
}

async function countTokensWithAnthropicCompatibility({
  provider,
  model,
  messages,
  tools,
  containsThinking,
  options,
}: {
  readonly provider: TokenCountProvider;
  readonly model: string;
  readonly messages: readonly BetaMessageParam[];
  readonly tools: readonly BetaToolUnion[];
  readonly containsThinking: boolean;
  readonly options: CountMessagesTokensOptions;
}): Promise<number | null> {
  try {
    const client = await resolveAnthropicClient(options);
    if (!client) return null;
    const betas = options.betas ?? [];
    const filteredBetas =
      provider === "vertex"
        ? betas.filter((beta) => VERTEX_COUNT_TOKENS_ALLOWED_BETAS.has(beta))
        : betas;
    const response = await client.beta.messages.countTokens({
      model,
      messages:
        messages.length > 0 ? messages : [{ role: "user", content: "foo" }],
      ...(tools.length > 0 ? { tools } : {}),
      ...(filteredBetas.length > 0 ? { betas: filteredBetas } : {}),
      ...(containsThinking
        ? {
            thinking: {
              type: "enabled",
              budget_tokens: TOKEN_COUNT_THINKING_BUDGET,
            },
          }
        : {}),
    });
    return typeof response.input_tokens === "number"
      ? response.input_tokens
      : null;
  } catch (error) {
    options.logError?.(error);
    return null;
  }
}

function toAccountingMessages(
  messages: readonly BetaMessageParam[],
): readonly LLMMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content as LLMMessage["content"],
  }));
}

function toAccountingTools(tools: readonly BetaToolUnion[]): readonly LLMTool[] {
  return tools.map((tool, index) => {
    const record = tool as unknown as Record<string, unknown>;
    const name =
      typeof record.name === "string" && record.name.length > 0
        ? record.name
        : `provider_tool_${index}`;
    const description =
      typeof record.description === "string" ? record.description : "";
    const parameters = isRecord(record.input_schema)
      ? record.input_schema
      : { providerTool: record };
    return {
      type: "function",
      function: { name, description, parameters },
    };
  });
}

/** @deprecated Use `TokenAccountingService.count` and its structured result. */
export async function countTokensWithAPI(
  content: string,
  options: CountMessagesTokensOptions = {},
): Promise<number | null> {
  return countMessagesTokensWithAPI(
    [{ role: "user", content }],
    [],
    options,
  );
}

/** @deprecated Use `TokenAccountingService.count` and provider capabilities. */
export async function countMessagesTokensWithAPI(
  messages: readonly BetaMessageParam[],
  tools: readonly BetaToolUnion[],
  options: CountMessagesTokensOptions = {},
): Promise<number | null> {
  const withTokenCountCache =
    options.withTokenCountCache ?? defaultCacheWrapper;
  return withTokenCountCache(messages, tools, async () => {
    const provider = options.provider ?? "anthropic";
    const model = options.model ?? BUILT_IN_PROVIDER_DEFAULT_MODELS.anthropic;
    const request = createTokenAccountingRequest({
      provider,
      model,
      messages: toAccountingMessages(messages),
      options: { tools: toAccountingTools(tools) },
      endpointIdentity: options.baseURL,
      reservedOutputTokens: 0,
    });
    const capability = compatibilityCountCapability({
      provider,
      model,
      messages,
      tools,
      options,
    });
    const result = await tokenAccountingService.count(request, { capability });
    return result.admissible ? result.inputTokens : null;
  });
}

/** @deprecated Use `estimateTokenAccountingRequest` for local fallback. */
export async function countTokensViaHaikuFallback(
  messages: readonly BetaMessageParam[],
  tools: readonly BetaToolUnion[],
  _options: CountTokensViaSmallModelOptions = {},
): Promise<number | null> {
  // Historical callers use this as a last-resort estimate. A small-model
  // completion would be a paid provider wire call without a Session/run
  // identity, so M3 replaces it with a deterministic local estimate. The
  // provider count-tokens endpoint remains the authoritative first choice.
  const normalizedMessages = stripHistoricalToolReferenceFields(messages);
  return estimateTokenAccountingRequest(
    createTokenAccountingRequest({
      provider: "compatibility-local",
      model: "complete-request-fallback",
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            messages: normalizedMessages,
            tools,
          }),
        },
      ],
      options: {},
      reservedOutputTokens: 0,
    }),
  ).inputTokens;
}

export function roughTokenCountEstimationForServiceMessages(
  messages: readonly TokenEstimationMessage[],
  hint: TokenizerProviderHint = {},
): number {
  return roughTokenCountEstimationForMessages(
    normalizeAttachmentsForTokenEstimation(messages),
    hint,
  );
}

export function normalizeAttachmentsForTokenEstimation(
  messages: readonly TokenEstimationMessage[],
): readonly TokenEstimationMessage[] {
  return messages.map((message) => {
    if (message.type !== "attachment" || message.attachment === undefined) {
      return message;
    }
    const { attachment: _attachment, ...rest } = message;
    return {
      ...rest,
      content: normalizeAttachmentContent(_attachment),
    };
  });
}

function normalizeAttachmentContent(
  attachment: unknown,
): TokenEstimationContent {
  if (!isRecord(attachment)) {
    return attachment as TokenEstimationContent;
  }
  if (attachment.kind === "image_mention" && Array.isArray(attachment.images)) {
    return attachment.images.map(() => ({ type: "image" }));
  }
  if (attachment.kind === "pdf_mention" && Array.isArray(attachment.pdfs)) {
    return attachment.pdfs.map(() => ({ type: "document" }));
  }
  if (
    attachment.type === "edited_image_file" ||
    attachment.kind === "edited_image_file" ||
    attachment.kind === "image"
  ) {
    return { type: "image" };
  }
  if (
    attachment.type === "pdf" ||
    attachment.kind === "pdf"
  ) {
    return { type: "document" };
  }
  if (attachment.kind === "edited_text_file" && typeof attachment.snippet === "string") {
    return attachment.snippet;
  }
  if (attachment.kind === "file_mention" && Array.isArray(attachment.files)) {
    return attachment.files
      .map((file) => isRecord(file) && typeof file.content === "string" ? file.content : "")
      .filter((content) => content.length > 0)
      .join("\n\n");
  }
  if ("content" in attachment) {
    return attachment.content as TokenEstimationContent;
  }
  if ("message" in attachment && isRecord(attachment.message)) {
    return attachment.message.content as TokenEstimationContent;
  }
  return attachment as TokenEstimationContent;
}

export function hasThinkingBlocks(
  messages: readonly BetaMessageParam[],
): boolean {
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (
          isRecord(block) &&
          (block.type === "thinking" || block.type === "redacted_thinking")
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function stripHistoricalToolReferenceFields(
  messages: readonly BetaMessageParam[],
): BetaMessageParam[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) {
      return message;
    }

    return {
      ...message,
      content: message.content.map((block) => {
        if (isRecord(block) && block.type === "tool_use") {
          return {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.input,
          } as unknown;
        }

        if (isRecord(block) && block.type === "tool_result") {
          const content = block.content;
          if (Array.isArray(content)) {
            const filteredContent = content.filter(
              (entry) => !isToolReferenceBlock(entry),
            );
            if (filteredContent.length === 0) {
              return {
                ...block,
                content: [{ type: "text", text: "[tool references]" }],
              };
            }
            if (filteredContent.length !== content.length) {
              return {
                ...block,
                content: filteredContent,
              };
            }
          }
        }

        return block;
      }) as BetaMessageParam["content"],
    } as BetaMessageParam;
  });
}

export function isToolReferenceBlock(value: unknown): boolean {
  return isRecord(value) && value.type === "tool_reference";
}

export function resolveFallbackTokenCountModel(
  options: CountTokensViaSmallModelOptions,
  containsThinking: boolean,
): string {
  if (options.fallbackModel) {
    return options.fallbackModel;
  }
  if (containsThinking && options.provider === "vertex") {
    return options.model ?? BUILT_IN_PROVIDER_DEFAULT_MODELS.anthropic;
  }
  return TOKEN_COUNT_SMALL_MODEL;
}

async function resolveAnthropicClient(
  options: CountMessagesTokensOptions,
): Promise<AnthropicCountTokensClient | null> {
  if (options.anthropicClient) {
    return options.anthropicClient;
  }
  if (options.createAnthropicClient) {
    return options.createAnthropicClient(options);
  }
  if (!options.apiKey) {
    return null;
  }
  const { default: ProviderSdk } = await import("@anthropic-ai/sdk");
  return new ProviderSdk({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    maxRetries: 1,
    timeout: options.timeoutMs,
  }) as unknown as AnthropicCountTokensClient;
}
