import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { AgentToolError, type AgentTool, type AgentToolContentPart, type AgentToolContext, type AgentToolProvider, type AgentToolResult } from './types'

const MCP_SCOPE_ENDED = 'MCP_SCOPE_ENDED'

function scopeEndedResult(): AgentToolResult {
  const message = 'This turn\'s MCP lease has ended; its tools cannot be retried. Start a new turn to restore them.'
  return { ok: false, content: message, error: message, data: { code: MCP_SCOPE_ENDED } }
}

interface StdioMcpServerConfig {
  type: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
  supportsParallelToolCalls: boolean
  requestTimeoutMs?: number
}

interface StreamableHttpMcpServerConfig {
  type: 'streamable_http'
  url: string
  headers: Record<string, string>
  supportsParallelToolCalls: boolean
  requestTimeoutMs?: number
}

type McpServerConfig = StdioMcpServerConfig | StreamableHttpMcpServerConfig
type McpClientTransport = StdioClientTransport | StreamableHTTPClientTransport

const DEFAULT_MCP_TIMEOUT_MS = 30_000
const MODEL_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const MCP_PROXY_PREFIX = 'mcp__'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeServerType(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (
    normalized === 'http'
    || normalized === 'streamable-http'
    || normalized === 'streamablehttp'
  ) {
    return 'streamable_http'
  }
  return normalized
}

function normalizeServerConfig(value: unknown): McpServerConfig | null {
  if (!isRecord(value) || value.enabled === false) return null
  const supportsParallelToolCalls = value.supports_parallel_tool_calls === true
  const requestTimeoutMs = typeof value.requestTimeoutMs === 'number'
    && Number.isInteger(value.requestTimeoutMs) && value.requestTimeoutMs > 0 ? value.requestTimeoutMs : undefined
  const configuredType = normalizeServerType(value.type)
  const command = typeof value.command === 'string' ? value.command.trim() : ''
  const rawUrl = typeof value.url === 'string' ? value.url.trim() : ''
  const isHttp = configuredType === 'streamable_http' || (!configuredType && !command && !!rawUrl)

  if (isHttp) {
    try {
      const url = new URL(rawUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      return {
        type: 'streamable_http',
        url: url.toString(),
        headers: normalizeStringRecord(value.headers),
        supportsParallelToolCalls,
        requestTimeoutMs,
      }
    } catch {
      return null
    }
  }

  if (configuredType && configuredType !== 'stdio') return null
  if (!command) return null
  return {
    type: 'stdio',
    command,
    args: Array.isArray(value.args) ? value.args.map(arg => String(arg)) : [],
    env: normalizeProcessEnv(value.env),
    supportsParallelToolCalls,
    requestTimeoutMs,
  }
}

function normalizeStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function normalizeProcessEnv(value: unknown): Record<string, string> {
  const normalized = Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  for (const [key, item] of Object.entries(normalizeStringRecord(value))) normalized[key] = item
  return normalized
}

function responseContentToText(result: any): string {
  const content = Array.isArray(result?.content) ? result.content : []
  const text = content
    .map((item: any) => {
      if (item?.type === 'text') return String(item.text ?? '')
      if (item?.type === 'image') return `[Image: ${String(item.mimeType || 'image/png')}]`
      return JSON.stringify(item)
    })
    .filter(Boolean)
    .join('\n')
  return text || JSON.stringify(result ?? {})
}

function responseContentParts(result: any): AgentToolContentPart[] | undefined {
  if (!Array.isArray(result?.content)) return undefined
  const parts: AgentToolContentPart[] = []
  for (const item of result.content) {
    if (item?.type === 'text') parts.push({ type: 'text', text: String(item.text ?? '') })
    if (item?.type === 'image' && typeof item.data === 'string' && /^image\/(?:png|jpeg|webp|gif)$/i.test(String(item.mimeType || ''))) {
      parts.push({ type: 'image', data: item.data, mimeType: String(item.mimeType).toLowerCase() })
    }
  }
  return parts.some(part => part.type === 'image') ? parts : undefined
}

function responseDataWithoutImagePayloads(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(responseDataWithoutImagePayloads)
  if (!isRecord(value)) return value
  if (value.type === 'image' && typeof value.data === 'string') {
    return {
      ...value,
      data: `[image payload forwarded separately: ${String(value.mimeType || 'image/png')}]`,
    }
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, responseDataWithoutImagePayloads(child)]))
}

class McpClientSession {
  private disposed = false
  private client: Client | null = null
  private transport: McpClientTransport | null = null
  private initialized: Promise<void> | null = null

  constructor(readonly fingerprint: string, private readonly server: McpServerConfig) {}

  async listTools(timeoutMs: number): Promise<any[]> {
    const client = await this.ensureConnected(timeoutMs)
    const result = await client.listTools(undefined, { timeout: timeoutMs, cacheMode: 'refresh' })
    return result.tools
  }

  async callTool(name: string, input: Record<string, unknown>, timeoutMs: number): Promise<AgentToolResult> {
    try {
      const client = await this.ensureConnected(timeoutMs)
      const result = await client.callTool({ name, arguments: input }, { timeout: this.server.requestTimeoutMs ?? timeoutMs })
      const content = responseContentToText(result)
      return {
        ok: result.isError !== true,
        content,
        contentParts: responseContentParts(result),
        data: responseDataWithoutImagePayloads(result),
        error: result.isError === true ? content : undefined,
      }
    } catch (error) {
      if (error instanceof AgentToolError && error.code === MCP_SCOPE_ENDED) return scopeEndedResult()
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, content: message, error: message }
    }
  }

  dispose(): void {
    this.disposed = true
    const client = this.client
    const transport = this.transport
    this.client = null
    this.transport = null
    this.initialized = null
    if (!client) return
    void (async () => {
      try {
        if (transport instanceof StreamableHTTPClientTransport) await transport.terminateSession()
      } catch {
        // Session termination is optional and some servers return 405.
      } finally {
        await client.close().catch(() => undefined)
      }
    })()
  }

  private async ensureConnected(timeoutMs: number): Promise<Client> {
    if (this.disposed) throw new AgentToolError('MCP connection scope has ended', MCP_SCOPE_ENDED)
    if (!this.client) {
      const client = new Client({ name: 'ekko-agent', version: '0.1.0' })
      const transport = this.server.type === 'streamable_http'
        ? new StreamableHTTPClientTransport(new URL(this.server.url), {
            requestInit: Object.keys(this.server.headers).length
              ? { headers: this.server.headers }
              : undefined,
          })
        : new StdioClientTransport({
            command: this.server.command,
            args: this.server.args,
            env: this.server.env,
            stderr: 'ignore',
          })
      this.client = client
      this.transport = transport
      this.initialized = client.connect(transport, { timeout: timeoutMs }).catch(async error => {
        if (this.client === client) {
          this.client = null
          this.transport = null
          this.initialized = null
        }
        await client.close().catch(() => undefined)
        throw error
      })
    }
    await this.initialized
    if (this.disposed) throw new AgentToolError('MCP connection scope has ended', MCP_SCOPE_ENDED)
    return this.client!
  }
}

class McpTool implements AgentTool {
  readonly definition: AgentTool['definition']
  readonly concurrency: AgentTool['concurrency']

  constructor(
    serverName: string,
    private readonly remoteName: string,
    tool: any,
    private readonly session: McpClientSession,
    supportsParallelToolCalls: boolean,
  ) {
    this.concurrency = supportsParallelToolCalls ? 'parallel' : 'serial'
    this.definition = {
      name: String(tool.name || remoteName),
      description: String(tool.description || `MCP tool ${remoteName} from ${serverName}`),
      parameters: isRecord(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
    }
  }

  async execute(input: Record<string, unknown>, context: AgentToolContext = {}): Promise<AgentToolResult> {
    return await this.session.callTool(this.remoteName, input, context.timeoutMs || DEFAULT_MCP_TIMEOUT_MS)
  }
}

class McpProxyTool implements AgentTool {
  readonly definition: AgentTool['definition']
  readonly concurrency: AgentTool['concurrency']
  private readonly remoteTools: Map<string, any>

  constructor(
    proxyName: string,
    serverName: string,
    tools: any[],
    private readonly session: McpClientSession,
    supportsParallelToolCalls: boolean,
  ) {
    this.concurrency = supportsParallelToolCalls ? 'parallel' : 'serial'
    this.remoteTools = new Map(tools.map(tool => [String(tool.name), tool]))
    this.definition = {
      name: proxyName,
      description: [
        `Call a tool from the ${serverName} MCP server.`,
        'Pass the exact remote MCP tool name in "tool"; it will be preserved unchanged.',
        ...tools.map(tool => `${String(tool.name)}: ${String(tool.description || 'No description provided.')}`),
      ].join(' '),
      parameters: {
        type: 'object',
        anyOf: tools.map(tool => ({
          type: 'object',
          title: String(tool.name),
          description: String(tool.description || `Call ${String(tool.name)}.`),
          properties: {
            tool: {
              type: 'string',
              enum: [String(tool.name)],
              description: 'Exact remote MCP tool name.',
            },
            arguments: isRecord(tool.inputSchema)
              ? tool.inputSchema
              : { type: 'object', properties: {} },
          },
          required: ['tool', 'arguments'],
          additionalProperties: false,
        })),
      },
    }
  }

  async execute(input: Record<string, unknown>, context: AgentToolContext = {}): Promise<AgentToolResult> {
    const remoteName = typeof input.tool === 'string' ? input.tool : ''
    if (!this.remoteTools.has(remoteName)) {
      const error = `Unknown remote MCP tool: ${remoteName || '(missing)'}`
      return { ok: false, content: error, error }
    }
    const remoteInput = isRecord(input.arguments) ? input.arguments : {}
    return await this.session.callTool(remoteName, remoteInput, context.timeoutMs || DEFAULT_MCP_TIMEOUT_MS)
  }
}

function modelSafeToolName(name: string): boolean {
  return MODEL_TOOL_NAME_PATTERN.test(name)
}

function proxyToolName(serverName: string, usedNames: Set<string>): string {
  const readable = serverName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'server'
  const base = `${MCP_PROXY_PREFIX}${readable}`.slice(0, 64)
  if (!usedNames.has(base)) return base
  const hash = stableNameHash(serverName)
  for (let attempt = 1; ; attempt += 1) {
    const suffix = `_${hash}${attempt === 1 ? '' : `_${attempt}`}`
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`
    if (!usedNames.has(candidate)) return candidate
  }
}

function stableNameHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

export function createMcpToolProvider(): AgentToolProvider {
  const sharedSessions = new Map<string, McpClientSession>()
  const scopedSessions = new WeakMap<AbortSignal, Map<string, McpClientSession>>()
  return {
    id: 'mcp',
    async listTools(context?: AgentToolContext): Promise<AgentTool[]> {
      const scope = context?.mcpSessionSignal
      scope?.throwIfAborted()
      let sessions = scope ? scopedSessions.get(scope) : sharedSessions
      if (!sessions) {
        sessions = new Map()
        scopedSessions.set(scope!, sessions)
        const owned = sessions
        scope!.addEventListener('abort', () => {
          for (const session of owned.values()) session.dispose()
          owned.clear()
        }, { once: true })
      }
      const timeoutMs = context?.timeoutMs || DEFAULT_MCP_TIMEOUT_MS
      const tools: AgentTool[] = []
      const usedNames = new Set<string>()
      const configuredServerNames = new Set<string>()

      for (const [serverName, rawConfig] of Object.entries(context?.mcpServers || {})) {
        scope?.throwIfAborted()
        const server = normalizeServerConfig(rawConfig)
        if (!server) continue
        configuredServerNames.add(serverName)
        const fingerprint = JSON.stringify(server)
        let session = sessions.get(serverName)
        if (!session || session.fingerprint !== fingerprint) {
          session?.dispose()
          session = new McpClientSession(fingerprint, server)
          sessions.set(serverName, session)
        }

        try {
          const remoteTools = (await session.listTools(timeoutMs))
            .filter(tool => !!tool?.name)
          scope?.throwIfAborted()
          const requiresProxy = remoteTools.some(tool => {
            const name = String(tool.name)
            return !modelSafeToolName(name) || usedNames.has(name)
          })

          if (requiresProxy && remoteTools.length) {
            const proxyName = proxyToolName(serverName, usedNames)
            usedNames.add(proxyName)
            tools.push(new McpProxyTool(
              proxyName,
              serverName,
              remoteTools,
              session,
              server.supportsParallelToolCalls,
            ))
            continue
          }

          for (const tool of remoteTools) {
            usedNames.add(String(tool.name))
            tools.push(new McpTool(
              serverName,
              String(tool.name),
              tool,
              session,
              server.supportsParallelToolCalls,
            ))
          }
        } catch {
          scope?.throwIfAborted()
          // A broken MCP server should not prevent the rest of the agent run.
        }
      }

      for (const [serverName, session] of sessions) {
        if (configuredServerNames.has(serverName)) continue
        session.dispose()
        sessions.delete(serverName)
      }

      return tools
    },
  }
}
