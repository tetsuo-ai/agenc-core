import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type {
  Resource,
  ServerCapabilities,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import type { HomeContext } from '../../config/home.js'
import type { ConfigScope as RepositoryConfigScope } from '../../config/repository.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { urlSchema } from '../../utils/urlSchema.js'

// Configuration schemas and types
export const ConfigScopeSchema = lazySchema(() =>
  z.enum([
    'local',
    'user',
    'project',
    'dynamic',
    'enterprise',
    'agencai',
    'managed',
  ]),
)
export type ConfigScope = z.infer<ReturnType<typeof ConfigScopeSchema>>

const PermissionDefaultModeSchema = lazySchema(() =>
  z.enum(['untrusted', 'on-failure', 'on-request', 'never']),
)

const NonEmptyStringSchema = lazySchema(() => z.string().min(1))

const PerToolConfigSchema = lazySchema(() =>
  z.object({
    default_permission_mode: PermissionDefaultModeSchema().optional(),
  }).strict(),
)

const McpToolCatalogPolicyConfigSchema = lazySchema(() =>
  z.object({
    enabled: z.boolean().optional(),
    required: z.boolean().optional(),
    timeout: z.number().int().positive().optional(),
    default_tools_approval_mode: PermissionDefaultModeSchema().optional(),
    enabled_tools: z.array(NonEmptyStringSchema()).optional(),
    disabled_tools: z.array(NonEmptyStringSchema()).optional(),
    virtual_no_fs_write_tools: z.array(NonEmptyStringSchema()).optional(),
    tools: z.record(z.string(), PerToolConfigSchema()).optional(),
    pinnedCatalogSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    supplyChain: z
      .object({
        catalogSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
      })
      .optional(),
  }),
)

export const McpStdioServerConfigSchema = lazySchema(() =>
  McpToolCatalogPolicyConfigSchema().extend({
    type: z.literal('stdio').optional(), // Optional for backwards compatibility
    command: z.string().min(1, 'Command cannot be empty'),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    env_vars: z.array(NonEmptyStringSchema()).optional(),
    cwd: NonEmptyStringSchema().optional(),
  }),
)

// Cross-App Access (XAA / SEP-990): just a per-server flag. IdP connection
// details (issuer, client_id, callback_port) come from canonical xaa_idp TOML — configured
// once, shared across all XAA-enabled servers. clientId/clientSecret (parent
// oauth config + native secure-storage slot) are for the MCP server's AS.
const McpXaaConfigSchema = lazySchema(() => z.boolean())

const McpOAuthConfigSchema = lazySchema(() =>
  z.object({
    clientId: z.string().optional(),
    scopes: z.array(z.string().min(1)).optional(),
    callbackPort: z.number().int().min(1024).max(65535).optional(),
    authServerMetadataUrl: urlSchema()
      .startsWith('https://', {
        message: 'authServerMetadataUrl must use https://',
      })
      .optional(),
    xaa: McpXaaConfigSchema().optional(),
  }),
)

export const McpSSEServerConfigSchema = lazySchema(() =>
  McpToolCatalogPolicyConfigSchema().extend({
    type: z.literal('sse'),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    headersHelper: z.string().optional(),
    oauth: McpOAuthConfigSchema().optional(),
  }),
)

// Internal-only server type for IDE extensions
export const McpSSEIDEServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('sse-ide'),
    url: z.string(),
    ideName: z.string(),
    ideRunningInWindows: z.boolean().optional(),
  }),
)

// Internal-only server type for IDE extensions
export const McpWebSocketIDEServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('ws-ide'),
    url: z.string(),
    ideName: z.string(),
    authToken: z.string().optional(),
    ideRunningInWindows: z.boolean().optional(),
  }),
)

export const McpHTTPServerConfigSchema = lazySchema(() =>
  McpToolCatalogPolicyConfigSchema().extend({
    type: z.literal('http'),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    headersHelper: z.string().optional(),
    oauth: McpOAuthConfigSchema().optional(),
  }),
)

export const McpWebSocketServerConfigSchema = lazySchema(() =>
  McpToolCatalogPolicyConfigSchema().extend({
    type: z.literal('ws'),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    headersHelper: z.string().optional(),
  }),
)

// Config type for AgenC.ai proxy servers
export const McpAgenCAIProxyServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('agencai-proxy'),
    url: z.string(),
    id: z.string(),
  }),
)

export const McpServerConfigSchema = lazySchema(() =>
  z.union([
    McpStdioServerConfigSchema(),
    McpSSEServerConfigSchema(),
    McpSSEIDEServerConfigSchema(),
    McpWebSocketIDEServerConfigSchema(),
    McpHTTPServerConfigSchema(),
    McpWebSocketServerConfigSchema(),
    McpAgenCAIProxyServerConfigSchema(),
  ]),
)

export type McpStdioServerConfig = z.infer<
  ReturnType<typeof McpStdioServerConfigSchema>
>
export type McpSSEServerConfig = z.infer<
  ReturnType<typeof McpSSEServerConfigSchema>
>
export type McpSSEIDEServerConfig = z.infer<
  ReturnType<typeof McpSSEIDEServerConfigSchema>
>
export type McpWebSocketIDEServerConfig = z.infer<
  ReturnType<typeof McpWebSocketIDEServerConfigSchema>
>
export type McpHTTPServerConfig = z.infer<
  ReturnType<typeof McpHTTPServerConfigSchema>
>
export type McpWebSocketServerConfig = z.infer<
  ReturnType<typeof McpWebSocketServerConfigSchema>
>
export type McpAgenCAIProxyServerConfig = z.infer<
  ReturnType<typeof McpAgenCAIProxyServerConfigSchema>
>
export type McpServerConfig = z.infer<ReturnType<typeof McpServerConfigSchema>>

export type PluginMcpServerIdentity = {
  pluginName: string
  serverName: string
  version?: string
  digest?: string
  pluginRoot?: string
  snapshotRoot?: string
  snapshotLaunch?: {
    command?: string
    args?: readonly string[]
    cwd?: string
    env?: Readonly<Record<string, string>>
  }
  userConfigDigest?: string
  eager?: boolean
  idleTimeoutMs?: number
  maxProcesses?: number
}

export type ScopedMcpServerConfig = McpServerConfig & {
  scope: ConfigScope
  /** Decoded saved plugin credentials for redacting this connection's output. */
  pluginSecretValues?: readonly string[]
  /** Exact canonical repository authority that supplied the winning definition. */
  authoritySource?: RepositoryConfigScope | 'session'
  // For plugin-provided servers: the providing plugin's LoadedPlugin.source
  // (e.g. 'slack@anthropic'). Stashed at config-build time so the channel
  // gate doesn't have to race AppState.plugins.enabled hydration.
  pluginSource?: string
  // Raw plugin/server identity for diagnostics. Scoped map keys are normalized
  // and may differ from manifest server names.
  pluginServer?: PluginMcpServerIdentity
}

export const McpJsonConfigSchema = lazySchema(() =>
  z.object({
    mcpServers: z.record(z.string(), McpServerConfigSchema()),
  }),
)

export type McpJsonConfig = z.infer<ReturnType<typeof McpJsonConfigSchema>>

// Server connection types
export type ConnectedMCPServer = {
  client: Client
  name: string
  type: 'connected'
  capabilities: ServerCapabilities
  serverInfo?: {
    name: string
    version: string
  }
  instructions?: string
  config: ScopedMcpServerConfig
  cleanup: () => Promise<void>
  /** Captured credential authority for reconnects; set for remote OAuth servers. */
  homeContext?: HomeContext
}

export type FailedMCPServer = {
  name: string
  type: 'failed'
  config: ScopedMcpServerConfig
  error?: string
}

export type NeedsAuthMCPServer = {
  name: string
  type: 'needs-auth'
  config: ScopedMcpServerConfig
  /** Present for live remote connections; synthetic UI projections omit it. */
  homeContext?: HomeContext
}

export type PendingMCPServer = {
  name: string
  type: 'pending'
  config: ScopedMcpServerConfig
  reconnectAttempt?: number
  maxReconnectAttempts?: number
}

export type StoppedMCPServer = {
  name: string
  type: 'stopped'
  config: ScopedMcpServerConfig
}

export type DisabledMCPServer = {
  name: string
  type: 'disabled'
  config: ScopedMcpServerConfig
}

export type MCPServerConnection =
  | ConnectedMCPServer
  | FailedMCPServer
  | NeedsAuthMCPServer
  | PendingMCPServer
  | StoppedMCPServer
  | DisabledMCPServer

// Resource types
export type ServerResource = Resource & { server: string }

// MCP CLI State types
export interface SerializedTool {
  name: string
  description: string
  inputJSONSchema?: {
    [x: string]: unknown
    type: 'object'
    properties?: {
      [x: string]: unknown
    }
  }
  isMcp?: boolean
  originalToolName?: string // Original unnormalized tool name from MCP server
}

export interface SerializedClient {
  name: string
  type: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  capabilities?: ServerCapabilities
}

export interface MCPCliState {
  clients: SerializedClient[]
  configs: Record<string, ScopedMcpServerConfig>
  tools: SerializedTool[]
  resources: Record<string, ServerResource[]>
  normalizedNames?: Record<string, string> // Maps normalized names to original names
}
