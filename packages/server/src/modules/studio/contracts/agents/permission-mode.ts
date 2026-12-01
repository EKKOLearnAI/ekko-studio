import type { AgentPermissionMode } from '../plugins'

export type { AgentPermissionMode }

export const AGENT_PERMISSION_MODES: readonly AgentPermissionMode[] = ['full_access', 'ask'] as const
export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = 'full_access'

const DIRECT_CHAT_ONLY_SOURCES = new Set(['', 'api_server', 'cli', 'builtin_agent', 'coding_agent', 'chat'])

const ASK_CAPABLE_BUILTIN_AGENTS = new Set([
  'ekko-agent',
  'ekko',
  'hermes',
  'dsh',
  'qwen',
  'kimi',
  'codebuddy',
  'qoder',
  'copilot',
  'claude-code',
  'claude',
  'codex',
  'pi',
  'opencode',
  'antigravity',
  'grok',
  'cursor',
  'zcode',
])

export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return value === 'full_access' || value === 'ask'
}

export function normalizeAgentPermissionMode(
  value: unknown,
  fallback: AgentPermissionMode = DEFAULT_AGENT_PERMISSION_MODE,
): AgentPermissionMode {
  return isAgentPermissionMode(value) ? value : fallback
}

export function builtinAgentPermissionModes(agentId: string): AgentPermissionMode[] {
  const normalized = String(agentId || '').trim().toLowerCase()
  return ASK_CAPABLE_BUILTIN_AGENTS.has(normalized)
    ? ['full_access', 'ask']
    : ['full_access']
}

export function isDirectChatPermissionSurface(source?: string | null): boolean {
  const normalized = String(source || '').trim().toLowerCase()
  return DIRECT_CHAT_ONLY_SOURCES.has(normalized)
}

export function resolveEffectiveAgentPermissionMode(input: {
  requested?: unknown
  stored?: unknown
  source?: string | null
  supportedModes?: readonly AgentPermissionMode[]
  isBot?: boolean
}): AgentPermissionMode {
  if (input.isBot || !isDirectChatPermissionSurface(input.source)) {
    return DEFAULT_AGENT_PERMISSION_MODE
  }
  const desired = isAgentPermissionMode(input.requested)
    ? input.requested
    : isAgentPermissionMode(input.stored)
      ? input.stored
      : DEFAULT_AGENT_PERMISSION_MODE
  if (input.supportedModes && input.supportedModes.length > 0 && !input.supportedModes.includes(desired)) {
    return input.supportedModes.includes(DEFAULT_AGENT_PERMISSION_MODE)
      ? DEFAULT_AGENT_PERMISSION_MODE
      : input.supportedModes[0]
  }
  return desired
}
