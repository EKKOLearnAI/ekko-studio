import type { PersonAgentPreset, PersonTask } from '@/api/person'
import { agentRuntimeAvatar } from './chat-agent-avatar'

function readSelection(raw?: string | null): Record<string, unknown> | undefined {
  if (!raw) return
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Older executions can have an incomplete selection. */ }
}

export function personTaskIdentity(task: Pick<PersonTask, 'selection_json' | 'execution_selection_json'>, agents: PersonAgentPreset[] = []) {
  const execution = readSelection(task.execution_selection_json)
  const executionRuntime = typeof execution?.runtime === 'string' ? execution.runtime.trim() : ''
  const original = !executionRuntime ? readSelection(task.selection_json) : undefined
  const selection = execution && (executionRuntime || execution.agentId) ? execution : original ?? {}
  const runtime = typeof selection.runtime === 'string' ? selection.runtime.trim() : ''
  const name = execution?.agentName ?? selection.agentName
  const snapshotName = typeof name === 'string' ? name.trim() : ''
  // Old tasks have no preset identity. Only a unique complete match is safe.
  const keys = ['runtime', 'mode', 'profile', 'provider', 'model', 'apiMode', 'reasoningEffort'] as const
  const matches = agents.filter(agent => selection.agentId
    ? agent.id === selection.agentId
    : keys.every(key => (agent.selection[key] || '') === (selection[key] || '')))
  const preset = matches.length === 1 ? matches[0] : undefined
  // The execution owns its identity. Only use the task's original configuration
  // when the execution did not specify a runtime or an identifiable preset.
  const fallback = typeof original?.runtime === 'string' ? original.runtime : undefined
  const avatar = agentRuntimeAvatar(runtime || preset?.selection.runtime || fallback)
  return { avatar, name: snapshotName || preset?.name || avatar?.label || runtime }
}
