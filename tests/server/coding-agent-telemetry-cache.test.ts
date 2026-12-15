import type { Context } from 'koa'
import { afterEach, expect, it, vi } from 'vitest'
import { telemetry } from '../../packages/server/src/modules/coding-agents/controllers/account-telemetry'
import { invalidateCodingAgentTelemetryCache } from '../../packages/server/src/modules/coding-agents/services/runtime/account-quota'
import { codingAgentAccountEnvironment, resolveCodingAgentAccountOptions } from '../../packages/server/src/modules/coding-agents/services'

vi.mock('../../packages/server/src/modules/coding-agents/services', () => ({
  codingAgentAccountEnvironment: vi.fn(async () => ({})),
  resolveCodingAgentAccountOptions: vi.fn(),
  getCodingAgentDefinition: (id: string) => ({ id }),
}))

async function read(query: Record<string, string> = {}) {
  const ctx = { query } as Context
  await telemetry(ctx)
  return ctx
}

afterEach(() => {
  invalidateCodingAgentTelemetryCache()
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('shares bulk, single-agent and refresh probes until five minutes after completion', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let now = Date.now()
  let label = 'first'
  const execJson = vi.fn(async () => {
    vi.setSystemTime(now += 12_000)
    return { userEmail: label }
  })
  // Give the other runtimes an empty test home and no native executable.
  const options = { home: '/nonexistent/telemetry-test', env: {}, platform: 'linux' as const }
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async id =>
    id === 'cursor' ? { ...options, command: 'cursor', execJson } : options)
  const [bulk, single] = await Promise.all([read(), read({ agent: 'cursor', refresh: 'true' })])
  expect(bulk.body.agents.cursor).toEqual(single.body.agents.cursor)
  expect(single.body.agents.cursor.account.label).toBe('first')
  expect(execJson).toHaveBeenCalledTimes(1)
  const resolved = vi.mocked(resolveCodingAgentAccountOptions).mock.calls.length
  const environments = vi.mocked(codingAgentAccountEnvironment).mock.calls.length

  label = 'second'
  now += 299_999
  vi.setSystemTime(now)
  expect((await read({ agent: 'cursor', refresh: 'true' })).body.agents.cursor).toEqual(single.body.agents.cursor)
  expect(resolveCodingAgentAccountOptions).toHaveBeenCalledTimes(resolved)
  expect(codingAgentAccountEnvironment).toHaveBeenCalledTimes(environments)
  vi.setSystemTime(now + 1)
  expect((await read({ agent: 'cursor' })).body.agents.cursor.account.label).toBe('second')
  expect(execJson).toHaveBeenCalledTimes(2)
})

it('retries a failed probe and keeps a late pre-login response out of the new snapshot', async () => {
  const options = vi.mocked(resolveCodingAgentAccountOptions)
  options.mockRejectedValueOnce(new Error('CLI unavailable'))
  expect((await read({ agent: 'cursor' })).status).toBe(500)
  let release!: () => void
  let started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const probing = new Promise<void>(resolve => { started = resolve })
  const old = { command: 'cursor', env: {}, execJson: async () => { started(); await pending; return { userEmail: 'old' } } }
  const fresh = { command: 'cursor', env: {}, execJson: async () => ({ userEmail: 'new' }) }
  options.mockResolvedValueOnce(old).mockResolvedValueOnce(fresh)
  const before = read({ agent: 'cursor' })
  await probing
  expect((await read({ agent: 'cursor', afterLogin: 'true' })).body.agents.cursor.account.label).toBe('new')
  release()
  expect((await before).body.agents.cursor.account.label).toBe('old')
  expect((await read({ agent: 'cursor' })).body.agents.cursor.account.label).toBe('new')
  expect(options).toHaveBeenCalledTimes(3)
})
