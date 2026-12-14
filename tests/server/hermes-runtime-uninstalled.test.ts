import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const home = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'hermes-uninstalled-'))
  vi.stubEnv('HERMES_RUNTIME_SOURCE', 'none')
  vi.stubEnv('HERMES_HOME', home)
  vi.stubEnv('HERMES_WEB_UI_HOME', home)
  vi.stubEnv('HERMES_WEBUI_STATE_DIR', home)
  vi.stubEnv('HERMES_AGENT_BRIDGE_ENDPOINT', 'ipc://fixture-only')
  return {
    home,
    profiles: ['default', 'second'].map(name => ({ name, active: name === 'default', model: '', alias: '' })),
    ping: vi.fn(),
    destroy: vi.fn(),
    gateway: vi.fn(),
    restartGateway: vi.fn(),
    list: vi.fn(),
  }
})

// Exercise the actual performance adapter and manager without a socket, CLI or real service.
vi.mock('../../packages/server/src/modules/hermes/services/bridge', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/hermes/services/bridge')>(),
  AgentBridgeClient: class {
    constructor(private readonly options: { endpoint?: string } = {}) {}
    ping() { return fixture.ping(this.options.endpoint) }
    destroyProfile(name: string) { return fixture.destroy(name) }
  },
}))
vi.mock('../../packages/server/src/modules/hermes/services/gateway/autostart', () => ({
  getGatewayRuntimeStatusForProfile: fixture.gateway,
  restartGatewayForProfile: fixture.restartGateway,
}))
vi.mock('../../packages/server/src/modules/hermes/services/runtime/discovery', () => ({
  discoverHermesCliInstallations: async () => [],
}))
vi.mock('../../packages/server/src/modules/hermes/services/runtime/cli', () => ({ listProfiles: fixture.list }))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/catalog', () => ({
  listProfilesFromDisk: () => fixture.profiles,
}))
vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/hermes/services/profiles/profile')>(),
  getActiveProfileName: () => 'default',
  listProfileNamesFromDisk: () => fixture.profiles.map(p => p.name),
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'second' }],
}))

import '../../packages/server/src/bootstrap/hermes-ops-adapter'
import { getRuntimeVersionStatus } from '../../packages/server/src/modules/hermes/services/runtime/version-manager'
import { runtimeStatus, runtimeStatuses, restartProfileRuntime, restartGatewayForProfile } from '../../packages/server/src/modules/hermes/controllers/profiles'
import { runtime as performanceRuntime } from '../../packages/server/src/modules/studio/controllers/performance-monitor'
import { resetAgentStatusRegistryForTests, updateAgentStatus } from '../../packages/server/src/modules/studio/public/agent-status-registry'

const installed = { installed: true, source: 'user-cli', path: '/fixture/bin/hermes' } as const
const missingSocket = Object.assign(new Error('connect ENOENT /fixture/bridge.sock'), { code: 'ENOENT' })

async function call(controller: (ctx: any) => Promise<void>, query = {}, state = {}, name = 'default') {
  const ctx: any = { params: { name }, state, query, get: () => '' }
  await controller(ctx)
  return ctx
}

beforeEach(() => {
  resetAgentStatusRegistryForTests()
  vi.resetAllMocks()
  fixture.ping.mockResolvedValue({ workers: { default: true } })
  fixture.destroy.mockResolvedValue({ destroyed: 2 })
  fixture.gateway.mockImplementation(async profile => ({ running: true, profile }))
  fixture.restartGateway.mockResolvedValue({ running: true, profile: 'default' })
  fixture.list.mockResolvedValue(fixture.profiles)
})

afterAll(() => {
  resetAgentStatusRegistryForTests()
  vi.unstubAllEnvs()
  rmSync(fixture.home, { recursive: true, force: true })
})

it.each([
  ['HERMES_NOT_INSTALLED', { installed: false }],
  ['HERMES_PATH_MISSING', { ...installed, path: '' }],
  ['HERMES_ACTIVATION_FAILED', { installed: false, error: 'private activation details' }],
  ['HERMES_INVENTORY_FAILED', { installed: false, inventoryFailed: true }],
] as const)('reports %s without probing or restarting either service', async (code, record) => {
  updateAgentStatus('hermes', record)
  const snapshot = (await call(performanceRuntime)).body
  const single = (await call(runtimeStatus)).body
  const batch = (await call(runtimeStatuses)).body
  expect(batch.refreshing).toBe(false)
  expect(batch.profiles.map((p: any) => p.profile)).toEqual(['default', 'second'])
  for (const result of [snapshot, single, ...batch.profiles]) {
    expect(result.bridge).toMatchObject({ installed: record.installed, reachable: false, unavailableReason: code })
    expect(result.bridge.error).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('private activation details')
  }
  for (const profile of [single, ...batch.profiles]) {
    expect(profile.bridge.running).toBe(false)
    expect(profile.gateway.running).toBe(false)
  }
  for (const action of [restartProfileRuntime, restartGatewayForProfile]) {
    expect(await call(action)).toMatchObject({ status: 409, body: { success: false, code, error: expect.any(String) } })
  }
  for (const op of [fixture.list, fixture.ping, fixture.gateway, fixture.destroy, fixture.restartGateway]) {
    expect(op).not.toHaveBeenCalled()
  }
})

it('does not lose a failed activation on a Web UI-only version read', async () => {
  const dir = join(fixture.home, 'desktop-runtime')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'active-version.json'), JSON.stringify({ schema: 1, runtimeActivationError: 'failure' }))
  await getRuntimeVersionStatus({ includeRemote: false })
  await getRuntimeVersionStatus({ probeRuntime: false })
  expect((await call(performanceRuntime)).body.bridge.unavailableReason).toBe('HERMES_ACTIVATION_FAILED')
  expect(fixture.ping).not.toHaveBeenCalled()
})

it('keeps access and name checks ahead of unavailable responses', async () => {
  const user = { user: { id: 1, role: 'user' } }
  const batch = await call(runtimeStatuses, {}, user)
  expect(batch.body.profiles.map((p: any) => p.profile)).toEqual(['second'])
  for (const action of [restartProfileRuntime, restartGatewayForProfile]) {
    expect((await call(action, {}, user)).status).toBe(403)
    expect((await call(action, {}, {}, 'hermes')).status).toBe(400)
  }
})

it('preserves connection diagnostics and drops stale errors after uninstall, including cache-only reads', async () => {
  updateAgentStatus('hermes', installed)
  fixture.ping.mockRejectedValue(missingSocket)
  fixture.destroy.mockRejectedValue(missingSocket)
  const snapshot = (await call(performanceRuntime)).body
  expect(fixture.ping).toHaveBeenCalledTimes(1)
  expect(fixture.ping).toHaveBeenCalledWith(snapshot.bridge.endpoint)
  const single = (await call(runtimeStatus)).body
  expect(fixture.ping).toHaveBeenCalledTimes(2)
  for (const { bridge } of [snapshot, single]) {
    expect(bridge).toMatchObject({ installed: true, reachable: false, error: missingSocket.message })
    expect(bridge.unavailableReason).toBeUndefined()
  }
  expect(single.gateway.running).toBe(true)
  await call(runtimeStatuses)
  await vi.waitFor(async () => {
    const { body } = await call(runtimeStatuses, { refresh: '0' })
    expect(body.refreshing).toBe(false)
    expect(body.profiles.map((p: any) => p.bridge.error)).toEqual([missingSocket.message, missingSocket.message])
  })
  expect(await call(restartProfileRuntime)).toMatchObject({
    status: 503, body: { success: false, code: 'HERMES_BRIDGE_UNREACHABLE', error: missingSocket.message },
  })
  resetAgentStatusRegistryForTests()
  const cached = (await call(runtimeStatuses, { refresh: '0' })).body.profiles[0]
  expect(cached.bridge.installed).toBe(false)
  expect(cached.bridge.error).toBeUndefined()
  expect(fixture.ping).toHaveBeenCalledTimes(3)
})

it('shares a successful ping between profiles and retains normal performance and restart behavior', async () => {
  updateAgentStatus('hermes', installed)
  expect((await call(runtimeStatuses)).body.refreshing).toBe(true)
  await vi.waitFor(async () => {
    const batch = (await call(runtimeStatuses, { refresh: '0' })).body
    expect(batch.refreshing).toBe(false)
    expect(batch.profiles.map((p: any) => p.bridge.running)).toEqual([true, false])
  })
  expect(fixture.ping).toHaveBeenCalledTimes(1)
  expect(fixture.gateway).toHaveBeenCalledTimes(2)
  expect((await call(performanceRuntime)).body.bridge).toMatchObject({ installed: true, reachable: true })
  fixture.list.mockResolvedValueOnce([{ ...fixture.profiles[0], gatewayStatus: 'running' }])
  const direct = (await call(runtimeStatus)).body
  expect(direct.bridge).toMatchObject({ installed: true, running: true, reachable: true })
  expect(direct.gateway.running).toBe(true)
  expect(fixture.gateway).toHaveBeenCalledTimes(2)
  expect((await call(restartProfileRuntime)).body).toMatchObject({
    success: true, destroyed: 2, status: { bridge: { installed: true, reachable: true, running: true } },
  })
  expect((await call(restartGatewayForProfile)).body).toMatchObject({ success: true, gateway: { running: true } })
  expect(fixture.restartGateway).toHaveBeenCalledWith('default')
  expect(fixture.destroy.mock.calls).toEqual([['default'], ['default']])
})
