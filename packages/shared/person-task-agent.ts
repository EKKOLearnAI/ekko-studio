const selectionKeys = ['runtime', 'mode', 'profile', 'provider', 'model', 'apiMode', 'reasoningEffort'] as const
type Preset = { id: string; selection: Partial<Record<typeof selectionKeys[number], string>> }

/** A preset can change after dispatch. Only describe the Agent recorded on this task or run. */
export function recordedPersonAgent(raw: unknown, presets?: readonly Preset[]) {
  if (typeof raw !== 'string' || !raw) return
  let saved: Record<string, unknown>
  try { saved = JSON.parse(raw) } catch { return }
  if (typeof saved?.runtime !== 'string' || !saved.runtime) return

  const text = (key: string) => typeof saved[key] === 'string' ? saved[key] : undefined
  const agentId = text('agentId')
  let preset_status: 'current' | 'changed' | 'removed' | undefined
  // Historical records without an ID cannot be matched reliably by display name.
  if (agentId && presets) {
    const preset = presets.find(item => item.id === agentId)
    if (!preset) preset_status = 'removed'
    else preset_status = selectionKeys.every(key => (text(key) || '') === (preset.selection[key] || ''))
      ? 'current' : 'changed'
  }
  return {
    agentId, agentName: text('agentName'), runtime: saved.runtime, mode: text('mode'),
    provider: text('provider'), model: text('model'), preset_status,
  }
}
