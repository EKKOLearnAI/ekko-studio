import type { AgentPermissionMode } from '../plugins'
import { isDirectChatPermissionSurface } from '../../../../../../shared/agent-permission'

export type { AgentPermissionMode }
export { isDirectChatPermissionSurface }

export const AGENT_PERMISSION_MODES: readonly AgentPermissionMode[] = ['full_access', 'ask'] as const
export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = 'full_access'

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
  // A queued message or an older client may still carry the previous setting.
  const desired = normalizeAgentPermissionMode(input.stored, normalizeAgentPermissionMode(input.requested))
  if (input.supportedModes && input.supportedModes.length > 0 && !input.supportedModes.includes(desired)) {
    return input.supportedModes.includes(DEFAULT_AGENT_PERMISSION_MODE)
      ? DEFAULT_AGENT_PERMISSION_MODE
      : input.supportedModes[0]
  }
  return desired
}
