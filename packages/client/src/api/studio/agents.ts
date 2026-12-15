import { agentLoginRequest } from '@/api/agent-login'
import { request } from '@/api/client'
import type { CodingAgentLoginMode, CodingAgentQuotaStatus } from '@/api/coding-agents'

export type PluginAgentId = `plugin:${string}/${string}`
export type AgentPermissionMode = 'full_access' | 'ask'
export interface StudioAgent {
  installGuideUrl?: string
  id: string; name: string; vendor: string; description: string; icon: string; origin: 'builtin' | 'plugin'; pluginId?: string
  modes: Array<'scoped' | 'global'>; permissionModes?: AgentPermissionMode[]; modelSwitching?: boolean; surfaces: string[]
  actions: {
    settings: boolean
    checkUpdate: boolean
    upgrade: boolean
    remove?: boolean
    autoUpdate?: boolean
    account?: boolean
    quota?: boolean
    login?: boolean
  }
  status: { installed: boolean; version: string; source?: string; error?: string }
}
export interface AgentUpdate { currentVersion: string; latestVersion: string; updateAvailable: boolean; message?: string }
export const listStudioAgents = () => request<{ agents: StudioAgent[] }>('/api/studio/agents')
export function studioAgentAction<T>(id: string, action: 'settings' | 'check-update' | 'upgrade' | 'remove', input?: object) {
  return request<T>(`/api/studio/agents/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(input || {}) })
}
export type AgentUpdatePolicyState = import('@/api/coding-agents').AgentUpdatePolicyState
export const getStudioAgentUpdatePolicy = (id: string) => request<AgentUpdatePolicyState>(`/api/studio/agents/${encodeURIComponent(id)}/update-policy`)
export const setStudioAgentUpdatePolicy = (id: string, autoUpdate: boolean) => request<AgentUpdatePolicyState>(`/api/studio/agents/${encodeURIComponent(id)}/update-policy`, { method: 'PUT', body: JSON.stringify({ autoUpdate }) })

export interface StudioAgentAccountStatus {
  supported: boolean
  signedIn: boolean
  label?: string
  plan?: string
  expired?: boolean
  canLogin?: boolean
  loginMode?: CodingAgentLoginMode
  terminalCommand?: string
  terminalHint?: string
  source?: string
  checkedAt: string
}

export interface StudioAgentTelemetryEntry {
  id: string
  account: StudioAgentAccountStatus
  quota: CodingAgentQuotaStatus & {
    dashboardUrl?: string
    terminalCommand?: string
    terminalHint?: string
  }
}

export interface StudioAgentLoginSession {
  id: string
  agentId?: string
  mode: CodingAgentLoginMode
  state: 'waiting' | 'done' | 'failed' | 'canceled'
  url?: string
  code?: string
  pasteCallback?: boolean
  instructions?: string
  user?: string
  plan?: string
  error?: string
}

export const getStudioAgentTelemetry = (id: string, options: { refresh?: boolean | 'after-login' } = {}) => {
  const query = options.refresh === 'after-login' ? '?afterLogin=true' : options.refresh ? '?refresh=true' : ''
  return request<StudioAgentTelemetryEntry>(`/api/studio/agents/${encodeURIComponent(id)}/telemetry${query}`)
}
export const startStudioAgentLogin = (id: string) =>
  agentLoginRequest<StudioAgentLoginSession>(`/api/studio/agents/${encodeURIComponent(id)}/login`, { method: 'POST' })
export const pollStudioAgentLogin = (id: string, sessionId: string) =>
  agentLoginRequest<StudioAgentLoginSession>(`/api/studio/agents/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}`)
export const submitStudioAgentLoginInput = (id: string, sessionId: string, value: string) =>
  agentLoginRequest<StudioAgentLoginSession>(`/api/studio/agents/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}/input`, {
    method: 'POST',
    body: JSON.stringify({ value }),
  })
export const cancelStudioAgentLogin = (id: string, sessionId: string) =>
  agentLoginRequest<{ canceled: boolean }>(`/api/studio/agents/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  })
