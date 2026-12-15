import { describe, expect, it } from 'vitest'
import { agentSupportsSessionModelSwitching, setPluginAgentMetadata } from '../../packages/client/src/utils/agent-catalog'

describe('agentSupportsSessionModelSwitching', () => {
  it('enables session model switching by default for built-in agents and plugins unless opted out', () => {
    setPluginAgentMetadata([
      {
        id: 'plugin:acme/default-plugin',
        name: 'Default Plugin',
        vendor: 'Acme',
        description: '',
        icon: '',
        origin: 'plugin',
        pluginId: 'acme',
        modes: ['global'],
        surfaces: ['chat'],
        actions: { settings: false, checkUpdate: false, upgrade: false },
        status: { installed: true, version: '1.0.0' },
      },
      {
        id: 'plugin:acme/locked-plugin',
        name: 'Locked Plugin',
        vendor: 'Acme',
        description: '',
        icon: '',
        origin: 'plugin',
        pluginId: 'acme',
        modes: ['global'],
        modelSwitching: false,
        surfaces: ['chat'],
        actions: { settings: false, checkUpdate: false, upgrade: false },
        status: { installed: true, version: '1.0.0' },
      },
    ])

    expect(agentSupportsSessionModelSwitching('claude-code')).toBe(true)
    expect(agentSupportsSessionModelSwitching('codex')).toBe(true)
    expect(agentSupportsSessionModelSwitching('zcode')).toBe(true)
    expect(agentSupportsSessionModelSwitching('plugin:acme/default-plugin')).toBe(true)
    expect(agentSupportsSessionModelSwitching('plugin:acme/locked-plugin')).toBe(false)
  })
})
