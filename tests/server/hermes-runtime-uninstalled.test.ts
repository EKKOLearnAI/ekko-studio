import { rmSync } from 'node:fs'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const home = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'hermes-uninstalled-'))
  process.env.HERMES_HOME = home
  process.env.HERMES_WEB_UI_HOME = home
  delete process.env.HERMES_AGENT_BRIDGE_ENDPOINT
  return { home, pings: 0, endpoints: [] as string[] }
})

function missingSocket(): Error {
  return Object.assign(new Error('connect ENOENT /tmp/hermes-agent-bridge.sock'), { code: 'ENOENT' })
}

// Keep the real bridge manager singleton; only the socket client is synthetic.
vi.mock('../../packages/server/src/modules/hermes/services/bridge', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/hermes/services/bridge')>(),
  AgentBridgeClient: class {
    constructor(private readonly options: { endpoint?: string } = {}) {}
    async ping() {
      fixture.pings += 1
      if (this.options.endpoint) fixture.endpoints.push(this.options.endpoint)
      throw missingSocket()
    }
  },
}))
vi.mock('../../packages/server/src/modules/hermes/services/gateway/autostart', () => ({
  getGatewayRuntimeStatusForProfile: async (profile: string) => ({ running: false, profile, unified: false }),
  prepareGatewayForProfileDelete: async () => {},
  restartGatewayForProfile: async () => ({ running: false }),
}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/catalog', () => ({
  listProfilesFromDisk: () => [{ name: 'default', active: true, model: '', alias: '' }],
}))

// Production wiring for the performance page: the same adapter bootstrap/routes.ts imports.
import '../../packages/server/src/bootstrap/hermes-ops-adapter'
import { runtimeStatus } from '../../packages/server/src/modules/hermes/controllers/profiles'
import { runtime as performanceRuntime } from '../../packages/server/src/modules/studio/controllers/performance-monitor'
import { resetAgentStatusRegistryForTests, updateAgentStatus } from '../../packages/server/src/modules/studio/public/agent-status-registry'

function setHermesInstalled(installed: boolean): void {
  resetAgentStatusRegistryForTests()
  if (installed) updateAgentStatus('hermes', { installed: true, source: 'user-cli', path: '/fixture/bin/hermes', version: '0.0.0' })
}

async function getRuntimeStatus(): Promise<any> {
  const ctx: any = { params: { name: 'default' }, state: {}, get: () => '' }
  await runtimeStatus(ctx)
  return ctx.body
}

// PerformanceView -> fetchPerformanceRuntime -> GET /api/studio/performance/runtime -> this controller.
async function getPerformanceRuntime(): Promise<any> {
  const ctx: any = { state: {} }
  await performanceRuntime(ctx)
  return ctx.body
}

beforeEach(() => {
  fixture.pings = 0
  fixture.endpoints = []
})

afterAll(() => {
  rmSync(fixture.home, { recursive: true, force: true })
})

it('profile runtime-status reports an uninstalled Hermes bridge without probing the socket', async () => {
  setHermesInstalled(false)

  const status = await getRuntimeStatus()
  expect(status.bridge.error).toBeUndefined()
  expect(status.bridge).toMatchObject({ installed: false, reachable: false, running: false })
  expect(fixture.pings).toBe(0)
})

it('performance runtime reports an uninstalled Hermes bridge without probing the socket', async () => {
  setHermesInstalled(false)

  const snapshot = await getPerformanceRuntime()
  expect(snapshot.bridge.error).toBeUndefined()
  expect(snapshot.bridge).toMatchObject({ installed: false, reachable: false })
  expect(fixture.pings).toBe(0)
})

it('profile runtime-status keeps the connection diagnostic when Hermes is installed but unreachable', async () => {
  setHermesInstalled(true)

  const status = await getRuntimeStatus()
  expect(status.bridge.error).toContain('ENOENT')
  expect(status.bridge).toMatchObject({ installed: true, reachable: false })
  expect(fixture.pings).toBe(1)
})

it('performance runtime keeps the connection diagnostic when Hermes is installed but unreachable', async () => {
  setHermesInstalled(true)

  const snapshot = await getPerformanceRuntime()
  expect(snapshot.bridge.error).toContain('ENOENT')
  expect(snapshot.bridge).toMatchObject({ installed: true, reachable: false })
  expect(fixture.pings).toBe(1)
  expect(fixture.endpoints).toEqual([snapshot.bridge.endpoint])
})
