import type { CodingAgentRuntime } from '../../studio/contracts/agents/runtime'

export type CodingAgentLoginMode = 'oauth' | 'device' | 'cli' | 'terminal'

export interface CodingAgentAccountStatus {
  supported: boolean
  signedIn: boolean
  label?: string
  plan?: string
  expired?: boolean
  canLogin?: boolean
  loginMode?: CodingAgentLoginMode
  source?: string
  checkedAt: string
}

export interface CodingAgentQuotaWindow {
  id: string
  label: string
  usedPercent: number
  resetsAt?: string
  displayText?: string
}

export interface CodingAgentQuotaStatus {
  supported: boolean
  windows: CodingAgentQuotaWindow[]
  balanceText?: string
  extraUsageText?: string
  plan?: string
  asOf?: string
  checkedAt: string
  error?: string
  errorCode?: 'reauth_required' | 'query_failed'
}

export interface CodingAgentTelemetryEntry {
  id: CodingAgentRuntime
  account: CodingAgentAccountStatus
  quota: CodingAgentQuotaStatus
}

export interface CodingAgentLoginSession {
  id: string
  agentId: CodingAgentRuntime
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
