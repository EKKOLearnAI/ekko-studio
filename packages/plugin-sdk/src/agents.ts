import type { Json, PluginIdentity, RunContext, PluginLifecycle, PluginState, PluginStorage } from './index'

export type PluginAgentId = `plugin:${string}/${string}`
export type AgentMode = 'scoped' | 'global'
export type AgentPermissionMode = 'full_access' | 'ask'
export type AgentApiMode = 'chat_completions' | 'codex_responses' | 'anthropic_messages'
export interface AgentLog {
  info(message: string, data?: Json): void
  warn(message: string, data?: Json): void
  error(message: string, data?: Json): void
}
export interface AgentManagementContext {
  readonly identity: PluginIdentity & { readonly agentId: string }
  readonly mode?: AgentMode
  readonly signal: AbortSignal
  readonly log: AgentLog
  readonly lifecycle: PluginLifecycle
  progress(input: { message: string; percent?: number }): void
}
export interface AgentStatus { installed: boolean; version: string; source?: string; path?: string; error?: string }
export interface AgentSettingsTarget { viewId: string; query?: Record<string, string> }
export interface AgentUpdateInfo { currentVersion: string; latestVersion: string; updateAvailable: boolean; message?: string }
export interface AgentUpgradeRequest { version: string; expectedVersion: string }
export type AgentLoginMode = 'oauth' | 'device' | 'cli' | 'terminal'
export interface AgentAccountInfo {
  signedIn: boolean
  label?: string
  plan?: string
  expired?: boolean
  canLogin?: boolean
  loginMode?: AgentLoginMode
  /** Initial CLI command executed in Studio's embedded terminal when loginMode is 'terminal'. */
  terminalCommand?: string
  /** Optional hint displayed above the terminal drawer when loginMode is 'terminal'. */
  terminalHint?: string
  source?: string
  checkedAt?: string
}
export interface AgentQuotaWindow {
  id: string
  label: string
  usedPercent: number
  resetsAt?: string
  displayText?: string
}
export interface AgentQuotaInfo {
  dashboardUrl?: string
  terminalCommand?: string
  terminalHint?: string
  windows: AgentQuotaWindow[]
  balanceText?: string
  plan?: string
  asOf?: string
  checkedAt?: string
  error?: string
}
export interface AgentLoginSession {
  id: string
  mode: AgentLoginMode
  state: 'waiting' | 'done' | 'failed' | 'canceled'
  url?: string
  code?: string
  pasteCallback?: boolean
  instructions?: string
  user?: string
  plan?: string
  error?: string
}
export interface AgentLoginHandler {
  start(ctx: AgentManagementContext): Promise<AgentLoginSession>
  poll(sessionId: string, ctx: AgentManagementContext): Promise<AgentLoginSession>
  submitInput?(sessionId: string, value: string, ctx: AgentManagementContext): Promise<AgentLoginSession>
  cancel?(sessionId: string, ctx: AgentManagementContext): Promise<void>
}
export interface AgentModel {
  id: string; name: string; provider?: string; resolvedModel?: string; isDefault?: boolean; hidden?: boolean
  contextWindow?: number; maxOutputTokens?: number; reasoningEfforts?: string[]
}
export interface AgentModelCatalog {
  status: 'ready' | 'empty' | 'not_installed' | 'auth_required' | 'unsupported' | 'timeout' | 'error'
  source: string; scope: 'available' | 'configured' | 'builtin'; models: AgentModel[]; message?: string
}
export interface AgentScopedModel {
  provider: string; model: string
  /** Protocol spoken by the plugin to Studio, independently of the upstream protocol. */
  apiMode: AgentApiMode
  baseUrl: string
  /** Studio proxy credential, never the upstream provider key. */
  token: string
  reasoningEffort?: string
  contextWindow: number | null; outputLimit: number | null
}
export type AgentContent = { type: 'text'; text: string }
  | { type: 'image' | 'file'; assetId: string; name: string; mediaType: string }
export interface AgentMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: AgentContent[]; toolCallId?: string }
export interface AgentRunInput {
  input: AgentContent[]
  /** Does not include this turn's input. */
  history: AgentMessage[]
  instructions: Array<{ kind: 'system' | 'role' | 'task' | 'workspace'; text: string }>
  options: Record<string, Json>
}
export type AgentEvent = { type: 'text.delta' | 'reasoning.summary.delta'; text: string }
  | { type: 'status'; phase: 'thinking' | 'working' | 'compressing'; message?: string }
  | { type: 'tool.started'; callId: string; name: string; input: Record<string, Json> }
  | { type: 'tool.completed'; callId: string; result: Json }
  | { type: 'tool.failed'; callId: string; error: string }
export interface AgentCheckpoint { schemaVersion: number; data: Json }
export interface AgentSessionContext {
  readonly identity: PluginIdentity & { readonly agentId: string; readonly sessionId: string }
  readonly mode: AgentMode
  readonly permissionMode?: AgentPermissionMode
  readonly paths: { runtimeDir: string; workspaceDir: string }
  readonly resumeState?: AgentCheckpoint
  readonly signal: AbortSignal
  readonly log: AgentLog
  readonly lifecycle: PluginLifecycle
}
export type AgentRunContext = Omit<RunContext, 'identity' | 'state'> & {
  readonly identity: AgentSessionContext['identity'] & { readonly runId: string }
  readonly state: PluginState & { readonly agentSession: PluginStorage }
  readonly paths: AgentSessionContext['paths']
  readonly permissionMode: AgentPermissionMode
  readonly deadlineAt: number
  readonly log: AgentLog
  readonly lifecycle: PluginLifecycle
  readonly output: { emit(event: AgentEvent): Promise<void> }
  /**
   * Single-chat only. Register once the engine's native post-batch hook is ready.
   * Call the returned function only after flushing all tool results and before
   * starting the next model call. On true, finish this run normally with its
   * partial output and checkpoint. Studio starts the queued message separately.
   */
  readonly queueInsertion?: {
    registerToolBoundary(): () => boolean
    /** Register while the native prompt is live. Release in finally. Never retry an unknown outcome. */
    registerSteering?(send: (text: string, settle: (outcome: 'injected' | 'rejected' | 'unknown') => void) => void): () => void
    /** The host checks initialize._meta.steering.supported and sends text only, scoped to this session. */
    registerAcpSteering?(initialized: unknown, sessionId: string, request: (method: string, params: Record<string, unknown>) => Promise<unknown>): (() => void) | undefined
  }
  /** Run-scoped Studio transports; the plugin writes its engine's native MCP configuration. */
  readonly mcpServers: Readonly<Record<string, Record<string, Json>>>
  readonly interactions: {
    approve(input: { operationId: string; title: string; details: string; scopeKey?: string; input?: Json }): Promise<{ outcome: 'approved' | 'denied' | 'cancelled' | 'timeout' }>
    clarify(input: { question: string; choices?: string[] }): Promise<{ outcome: 'answered'; text: string } | { outcome: 'dismissed' | 'cancelled' | 'timeout' }>
  }
  /** Text, images and files are baseline inputs for every runtime. */
  readonly attachments: {
    resolve(assetId: string): Promise<{ assetId: string; name: string; mediaType: string; localPath: string; size: number }>
    read(assetId: string): Promise<Uint8Array>
  }
} & ({ readonly mode: 'scoped'; readonly model: Readonly<AgentScopedModel> }
  | { readonly mode: 'global'; readonly model: Readonly<{ model?: string; reasoningEffort?: string }> })
export interface AgentRunResult {
  /** Final complete reply, committed once; deltas are its live preview. */
  content: AgentContent[]
  finishReason: 'stop' | 'length' | 'tool_limit'
  usage?: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens?: number | null; costUsd?: number | null; isEstimated: boolean }
  checkpoint?: AgentCheckpoint
}
export interface AgentSession {
  run(input: AgentRunInput, ctx: AgentRunContext): Promise<AgentRunResult>
  checkpoint?(): Promise<AgentCheckpoint>
  dispose(): void | Promise<void>
}
export interface AgentDefinition {
  id: string; name: string; vendor: string; description?: string; icon?: string; agentApiVersion: 1
  getStatus(ctx: AgentManagementContext): Promise<AgentStatus>
  management: {
    /** HTTP(S) documentation for a manually installed engine. Use status source 'not-installed' when it is missing. */
    installGuideUrl?: string
    settings?(ctx: AgentManagementContext): AgentSettingsTarget | Promise<AgentSettingsTarget>
    checkUpdate?(ctx: AgentManagementContext): Promise<AgentUpdateInfo>
    upgrade?(input: AgentUpgradeRequest, ctx: AgentManagementContext): Promise<{ installedVersion: string; message?: string }>
    /** Remove only the managed engine; retain plugin settings and conversation data. */
    remove?(ctx: AgentManagementContext): Promise<void>
    /** Whether this installation can be updated without external setup or user interaction. Defaults to false. */
    supportsAutoUpdate?(ctx: AgentManagementContext): boolean | Promise<boolean>
    /** Optional native account status (never include raw tokens or API keys). */
    getAccount?(ctx: AgentManagementContext): Promise<AgentAccountInfo>
    /** Optional subscription or plan quota usage snapshot. */
    getQuota?(ctx: AgentManagementContext & { refresh: boolean }): Promise<AgentQuotaInfo>
    /** Optional interactive login flow (device/cli/oauth). Terminal logins can instead return loginMode:'terminal' and terminalCommand from getAccount. */
    login?: AgentLoginHandler
  }
  modes: {
    global?: { listModels(ctx: AgentManagementContext & { refresh: boolean }): Promise<AgentModelCatalog> }
    scoped?: { protocols: AgentApiMode[] }
  }
  features: {
    surfaces: Array<'chat' | 'group-chat' | 'workflow' | 'api'>
    streaming: boolean
    resume: boolean
    permissionModes?: AgentPermissionMode[]
    /** Whether active Global-mode sessions allow switching model or reasoning effort mid-conversation. Defaults to true. */
    modelSwitching?: boolean
  }
  runtime: { createSession(ctx: AgentSessionContext): AgentSession | Promise<AgentSession> }
}
export interface AgentRegistration { readonly id: PluginAgentId; dispose(): Promise<void> }
