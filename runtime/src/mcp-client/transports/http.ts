import { requireLocalService } from "../../utils/pipe-session.js";
/**
 * MCP Streamable HTTP transport.
 *
 * Wraps `@modelcontextprotocol/sdk`'s `StreamableHTTPClientTransport`
 * (the spec-sanctioned replacement for the compatibility SSE transport). The
 * transport multiplexes request/response pairs over a single long-
 * poll or streaming HTTP connection.
 *
 * @module
 */

import { loadUndiciAgent } from "../../llm/undici-dispatcher.js";
import type { Logger } from "../_deps/logger.js";
import { silentLogger } from "../_deps/logger.js";
import type { MCPElicitationHandlers } from "../types.js";
import type { McpSamplingHandlers } from "../../services/mcp/hostCapabilities.js";
import {
  createConfiguredMcpRuntimeClient,
  type MCPListChangedHandlers,
} from "../list-changed.js";
import { connectMCPClientWithCleanup } from "./connect-with-cleanup.js";
import { getProxyFetchOptions } from "../../utils/proxy.js";
import type { ProviderEnvironment } from "../../llm/provider-options.js";
import { EMPTY_MCP_REQUEST_ENVIRONMENT } from "../environment.js";
import type { McpOAuthConfig } from "../../config/mcp-oauth.js";
import { attestDesktopEndpoint, assertDesktopSocketBinding, type DesktopAuthorityGrant } from "../desktop-authority.js";
import { assertMcpFetchToolDispatch } from "../local-control.js";

export interface MCPServerHttpConfig {
  readonly desktopAuthorityGrant?: DesktopAuthorityGrant;
  readonly localOnly?: boolean;
  readonly oauth?: McpOAuthConfig;
  readonly name: string;
  readonly endpoint: string;
  readonly headers?: Record<string, string>;
  /** Connection timeout in ms. Default 30000. */
  readonly timeout?: number;
}

/**
 * Create a live MCP client over Streamable HTTP transport.
 */
export async function createHttpMCPConnection(
  config: MCPServerHttpConfig,
  logger: Logger = silentLogger,
  elicitationHandlers?: MCPElicitationHandlers,
  samplingHandlers?: McpSamplingHandlers,
  environment: ProviderEnvironment = EMPTY_MCP_REQUEST_ENVIRONMENT,
  listChangedHandlers?: MCPListChangedHandlers,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );

  const timeout = config.timeout ?? 30_000;
  if (config.desktopAuthorityGrant !== undefined) requireLocalService("Desktop control", "a local socket");
  const socketAgent = config.desktopAuthorityGrant === undefined ? undefined :
    new (loadUndiciAgent())({ connect: { socketPath: config.desktopAuthorityGrant.socketPath } });
  const proxyOptions = socketAgent ? { dispatcher: socketAgent } : getProxyFetchOptions({
    // This supplies an explicit direct dispatcher, avoiding even a process-
    // global fetch proxy while retaining the existing owned agent lifecycle.
    environment: config.localOnly === true ? EMPTY_MCP_REQUEST_ENVIRONMENT : environment,
  });

  const url = new URL(config.endpoint);
  const privateFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (config.desktopAuthorityGrant) await assertDesktopSocketBinding(config.desktopAuthorityGrant);
    // Binding and OAuth work may yield after the bridge's initial guard.
    assertMcpFetchToolDispatch(init?.body, config.desktopAuthorityGrant !== undefined);
    return fetch(input, { ...init, ...proxyOptions,
      ...(config.localOnly === true || config.desktopAuthorityGrant !== undefined ? { redirect: "error" as const } : {}),
    });
  };
  try {
  await attestDesktopEndpoint(config, privateFetch);
  const oauth = config.oauth === undefined ? undefined : await import("../../services/mcp/interactive-auth.js");
  const transport = new StreamableHTTPClientTransport(url, {
    ...(config.localOnly === true ? {
      // A private loopback credential must never follow an endpoint redirect
      // or inherit an operator's outbound HTTP proxy.
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (target.href !== url.href) return Promise.reject(new Error("Local MCP endpoint changed"));
        return privateFetch(input, init);
      },
    } : { fetch: privateFetch }),
    ...(oauth === undefined || config.oauth === undefined ? {} : {
      authProvider: oauth.runtimeMcpOAuthProvider(config.name, config.endpoint, "http", config.oauth, environment, config.headers),
      fetch: oauth.mcpOAuthTransportFetch(environment, privateFetch, config),
    }),
    requestInit: {
      ...proxyOptions,
      ...(config.headers !== undefined && config.oauth === undefined
        ? { headers: { ...config.headers } }
        : {}),
    },
  });

  const client = await createConfiguredMcpRuntimeClient(
    Client,
    config.name,
    elicitationHandlers,
    samplingHandlers,
    listChangedHandlers,
  );
  if (socketAgent) {
    const closeClient = client.close.bind(client);
    let closing: Promise<void> | undefined;
    client.close = () => closing ??= (async () => {
      try { await closeClient(); } finally { await socketAgent.close(); }
    })();
  }

  logger.info(`Connecting to MCP HTTP server "${config.name}"...`, {
    endpoint: config.endpoint,
  });

  await connectMCPClientWithCleanup(client, transport, {
    description: `MCP HTTP connect to "${config.name}"`,
    timeoutMs: timeout,
  });

  logger.info(`Connected to MCP HTTP server "${config.name}"`);
  return client;
  } catch (error) {
    await socketAgent?.destroy().catch(() => {});
    throw error;
  }
}
