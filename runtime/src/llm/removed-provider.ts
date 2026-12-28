/**
 * What a session holds while it is still on a provider AgenC no longer has.
 *
 * Such a session opens and can be read. Every model request is refused with
 * the notice before anything is sent, until its owner chooses another
 * provider. Nothing is chosen for them.
 *
 * @module
 */

import { removedProviderNotice, type RemovedProviderSlug } from "../provider-identity.js";
import { LLMModelRetiredError, markLLMPreGenerationRejection } from "./errors.js";
import type { LLMProvider } from "./types.js";

export function createRemovedProvider(
  provider: RemovedProviderSlug,
  model: string,
): LLMProvider {
  const refuse = (): never => {
    throw markLLMPreGenerationRejection(
      new LLMModelRetiredError(provider, model, removedProviderNotice(provider)),
      provider,
    );
  };
  return {
    name: provider,
    chat: async () => refuse(),
    chatStream: async () => refuse(),
    healthCheck: async () => false,
    getExecutionProfile: async () => ({
      provider, model, usageReporting: "unavailable", supportsMaxOutputTokens: false,
    }),
  };
}
