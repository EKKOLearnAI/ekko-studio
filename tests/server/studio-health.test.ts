import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readGatewayHealthStatus,
  readProcessStartTime,
  type GatewayHealthProbe,
} from '../../packages/server/src/modules/hermes/services/gateway/health'
import { StudioHealthService } from '../../packages/server/src/modules/studio/services/health'

const dirs: string[] = []

function profileWithState(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ekko-health-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'gateway_state.json'), content)
  return dir
}

const aliveProbe = (startTime: number | null = 4242): GatewayHealthProbe => ({
  checkProcess: () => 'alive',
  readProcessStartTime: () => startTime,
})

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('readGatewayHealthStatus', () => {
  it('reports running when state, live pid and start-time identity agree', () => {
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
      start_time: 4242,
    }))
    expect(readGatewayHealthStatus(dir, aliveProbe())).toBe('running')
  })

  it('accepts a positive decimal pid string and matching start-time string', () => {
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'starting',
      pid: String(process.pid),
      start_time: '4242',
    }))
    expect(readGatewayHealthStatus(dir, aliveProbe())).toBe('running')
  })

  it('reports stopped for explicit stopped states without requiring a pid', () => {
    const dir = profileWithState(JSON.stringify({ gateway_state: 'stopped' }))
    expect(readGatewayHealthStatus(dir)).toBe('stopped')
    expect(readGatewayHealthStatus(profileWithState(JSON.stringify({
      gateway_state: 'failed',
      pid: [process.pid],
    })))).toBe('stopped')
  })

  it('reports stopped only when the recorded process is confirmed dead', () => {
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
      start_time: 4242,
    }))
    expect(readGatewayHealthStatus(dir, { checkProcess: () => 'dead' })).toBe('stopped')
    expect(readGatewayHealthStatus(dir, { checkProcess: () => 'unknown' })).toBe('unknown')
  })

  it.each([
    ['array state', { gateway_state: ['running'], pid: process.pid, start_time: 4242 }],
    ['numeric state', { gateway_state: 1, pid: process.pid, start_time: 4242 }],
    ['empty state', { gateway_state: '   ', pid: process.pid, start_time: 4242 }],
  ])('reports unknown for invalid state field: %s', (_name, state) => {
    const dir = profileWithState(JSON.stringify(state))
    expect(readGatewayHealthStatus(dir, aliveProbe())).toBe('unknown')
  })

  it.each([
    ['missing pid', undefined],
    ['zero pid', 0],
    ['negative pid', -5],
    ['fractional pid', 12.5],
    ['suffixed pid string', '4242garbage'],
    ['array pid', [process.pid]],
    ['out-of-range pid', 2147483648],
  ])('reports unknown for running state with invalid pid: %s', (_name, pid) => {
    const dir = profileWithState(JSON.stringify({ gateway_state: 'running', pid, start_time: 4242 }))
    expect(readGatewayHealthStatus(dir, aliveProbe())).toBe('unknown')
  })

  it('does not report a recycled pid as running when start-time identity conflicts', () => {
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
      start_time: 1000,
    }))
    expect(readGatewayHealthStatus(dir, aliveProbe(100000))).toBe('stopped')
    expect(readGatewayHealthStatus(dir, aliveProbe(100000))).not.toBe('running')
  })

  it('returns unknown when the process identity fingerprint is unavailable', () => {
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
      start_time: 4242,
    }))
    expect(readGatewayHealthStatus(dir, aliveProbe(null))).toBe('unknown')
    expect(readGatewayHealthStatus(profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
    })), aliveProbe())).toBe('unknown')
  })

  it('reports unknown when the state file is missing or unreadable', () => {
    const empty = mkdtempSync(join(tmpdir(), 'ekko-health-'))
    dirs.push(empty)
    expect(readGatewayHealthStatus(empty)).toBe('unknown')
    expect(readGatewayHealthStatus(profileWithState('not json'))).toBe('unknown')
    expect(readGatewayHealthStatus(profileWithState(JSON.stringify([])))).toBe('unknown')
  })

  it.runIf(process.platform === 'linux')('matches the real Linux process start time', () => {
    const startTime = readProcessStartTime(process.pid)
    expect(startTime).not.toBeNull()
    const dir = profileWithState(JSON.stringify({
      gateway_state: 'running',
      pid: process.pid,
      start_time: startTime,
    }))
    expect(readGatewayHealthStatus(dir)).toBe('running')
  })
})

describe('StudioHealthService gateway field', () => {
  function serviceWithGateway(status?: 'running' | 'stopped' | 'unknown') {
    return new StudioHealthService({
      platform: 'hermes-agent',
      getPrimaryAgentVersion: async () => 'Hermes Agent 1.2.3',
      getPrimaryAgentBridgeHealth: async () => ({ status: 'ready', reachable: true }),
      isDockerContainer: () => false,
      ...(status ? { getGatewayStatus: async () => status } : {}),
    })
  }

  it.each(['running', 'stopped', 'unknown'] as const)('reports the injected gateway status: %s', async (status) => {
    const snapshot = await serviceWithGateway(status).snapshot()
    expect(snapshot.status).toBe('ok')
    expect(snapshot.gateway).toBe(status)
  })

  it('reports unknown without falling back to the Hermes module when no probe is injected', async () => {
    const snapshot = await serviceWithGateway().snapshot()
    expect(snapshot.gateway).toBe('unknown')
  })
})