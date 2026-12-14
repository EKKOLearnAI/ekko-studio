export type AgentFilterMode = 'all' | 'installed' | 'uninstalled'

export interface AgentAccountSummary {
  signedIn: boolean
  label?: string
  plan?: string
  expired?: boolean
  canSignIn?: boolean
  loginMode?: 'oauth' | 'device' | 'cli' | 'terminal'
  actionLabel?: string
}

export interface AgentQuotaWindow {
  id: string
  label: string
  usedPercent: number
  resetText?: string
  displayText?: string
}

export interface AgentQuotaSummary {
  dashboardUrl?: string
  hasTerminal?: boolean
  windows?: AgentQuotaWindow[]
  balanceText?: string
  extraUsageText?: string
  asOfText?: string
  statusText?: string
  error?: string
}
