import { OpenAIProvider } from "../openai/adapter.js";
import type { OpenAIProviderConfig } from "../openai/types.js";

export type TrustedRouterProviderConfig = OpenAIProviderConfig;

/** TrustedRouter adapter over its OpenAI-compatible chat wire. */
export class TrustedRouterProvider extends OpenAIProvider {
  constructor(config: TrustedRouterProviderConfig) {
    super({
      ...config,
      providerName: "trustedrouter",
      useResponsesApi: false,
    });
  }
}
