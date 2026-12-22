import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioHealthService, readGatewayHealthStatus } from '../../packages/server/src/modules/studio/services/health'

const dirs: string[] = []

function profileWithState(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-health-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'gateway_state.json'), content)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('readGatewayHealthStatus', () => {
  it('reports running when the recorded state and live pid agree', () => {
    const dir = profileWithState(JSON.stringify({ gateway_state: 'running', pid: process.pid }))
    expect(readGatewayHealthStatus(dir)).toBe('running')
  })

  it('reports stopped for a stopped state or a dead recorded pid', () => {
    const stopped = profileWithState(JSON.stringify({ gateway_state: 'stopped', pid: process.pid }))
    const dead = profileWithState(JSON.stringify({ gateway_state: 'running', pid: 2147483646 }))
    expect(readGatewayHealthStatus(stopped)).toBe('stopped')
    expect(readGatewayHealthStatus(dead)).toBe('stopped')
  })

  it('reports unknown when the state file is missing or unreadable', () => {
    const empty = mkdtempSync(join(tmpdir(), 'ekko-health-'))
    dirs.push(empty)
    expect(readGatewayHealthStatus(empty)).toBe('unknown')
    expect(readGatewayHealthStatus(profileWithState('not json'))).toBe('unknown')
  })
})

describe('StudioHealthService gateway field', () => {
  function serviceWithGateway(status: 'running' | 'stopped' | 'unknown') {
    return new StudioHealthService({
      platform: 'hermes-agent',
      getPrimaryAgentVersion: async () => 'Hermes Agent 1.2.3',
      getPrimaryAgentBridgeHealth: async () => ({ status: 'ready', reachable: true }),
      isDockerContainer: () => false,
      getGatewayStatus: async () => status,
    })
  }

  it.each(['running', 'stopped', 'unknown'] as const)('reports the real gateway status: %s', async (status) => {
    const snapshot = await serviceWithGateway(status).snapshot()
    expect(snapshot.status).toBe('ok')
    expect(snapshot.gateway).toBe(status)
  })
})
