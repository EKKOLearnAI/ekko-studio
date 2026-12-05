import { describe, expect, it, vi } from 'vitest'
import { terminalCommand } from '../../packages/plugin-sdk/harness/agent-account.mjs'
import {
  agentAccount,
  agentLoginSession,
  agentQuota,
} from '../../packages/server/src/modules/studio/services/plugins/agent-contracts'
import {
  PluginAgentRuntime,
  validateAgent,
} from '../../packages/server/src/modules/studio/services/plugins/agent-runtime'
import type { AgentDefinition, PluginIdentity } from '../../packages/server/src/modules/studio/contracts/plugins'

const identity: PluginIdentity = { userId: 1, profile: 'default', surface: 'ui' }

function makeMockOwner() {
  return {
    record: { manifest: { id: 'acme-plugin', icon: '' } },
    context: () => ({ log: { info: () => {}, warn: () => {}, error: () => {} } }),
    withIdentity: async (_id: unknown, signal: AbortSignal, fn: (s: AbortSignal) => Promise<unknown>) => fn(signal),
  } as any
}

function makeAgentDefinition(overrides: Partial<AgentDefinition['management']> = {}): AgentDefinition {
  return {
    id: 'demo',
    name: 'Demo Plugin Agent',
    vendor: 'Acme',
    agentApiVersion: 1,
    getStatus: async () => ({ installed: true, version: '1.0.0' }),
    management: {
      ...overrides,
    },
    modes: { scoped: { protocols: ['chat_completions'] } },
    features: { surfaces: ['chat'], streaming: true, resume: false },
    runtime: {
      createSession: async () => ({
        run: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' }),
        dispose: () => {},
      }),
    },
  }
}

describe('studio plugin agent account, quota, and login contracts', () => {
  it('validates account, quota, and login session payloads strictly', () => {
    expect(agentAccount({
      signedIn: true,
      label: 'alice@acme.dev',
      plan: 'Pro',
      canLogin: true,
      loginMode: 'device',
    })).toMatchObject({ signedIn: true, label: 'alice@acme.dev' })

    expect(agentQuota({
      windows: [{ id: 'w5h', label: '5h', usedPercent: 42, resetsAt: '2026-11-30T15:00:00Z' }],
      plan: 'Pro',
    }).windows).toHaveLength(1)

    expect(agentLoginSession({
      id: 'sess-1',
      mode: 'device',
      state: 'waiting',
      url: 'https://acme.dev/device',
      code: 'ACME-1234',
    })).toMatchObject({ id: 'sess-1', code: 'ACME-1234' })

    expect(agentQuota({ windows: [], dashboardUrl: 'https://example.test/usage', terminalCommand: 'fixture', terminalHint: '/usage' }))
      .toMatchObject({ terminalHint: '/usage' })
    expect(() => agentQuota({ windows: [], dashboardUrl: 'javascript:void(0)' })).toThrow()
    expect(() => agentQuota({ windows: [], dashboardUrl: 'https://name:password@example.test' })).toThrow()
    expect(() => agentQuota({ windows: [{ id: 'bad', label: '5h', usedPercent: 150 }] })).toThrow()
    expect(() => agentLoginSession({ id: 's', mode: 'oauth', state: 'waiting', url: 'javascript:alert(1)' })).toThrow()
  })

  it('rejects malformed management.login definitions', () => {
    expect(() => validateAgent(makeAgentDefinition({ login: {} as any }))).toThrow(/start and poll/)
  })

  it('shares account and quota hooks across refreshes while isolating users and profiles', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const getAccount = vi.fn<NonNullable<AgentDefinition['management']['getAccount']>>(async ctx => ({
        signedIn: true, label: ctx.identity.userId + '/' + ctx.identity.profile,
      }))
      const getQuota = vi.fn(async () => ({ windows: [] }))
      const runtime = new PluginAgentRuntime(makeMockOwner(), makeAgentDefinition({ getAccount, getQuota }))
      const now = Date.now()
      const [first, second] = await Promise.all([runtime.telemetry(identity), runtime.telemetry(identity, true)])
      expect(first).toEqual(second)
      vi.setSystemTime(now + 299_999)
      expect(await runtime.telemetry(identity, true)).toEqual(first)
      expect(getAccount).toHaveBeenCalledTimes(1)
      expect(getQuota).toHaveBeenCalledTimes(1)
      expect((await runtime.telemetry({ ...identity, userId: 2 })).account.label).toBe('2/default')
      expect((await runtime.telemetry({ ...identity, profile: 'work' })).account.label).toBe('1/work')
      vi.setSystemTime(now + 300_000)
      expect((await runtime.telemetry(identity)).account.checkedAt).not.toBe(first.account.checkedAt)
      expect(getQuota).toHaveBeenCalledTimes(4)
      await runtime.telemetry(identity, 'after-login')
      expect(getAccount).toHaveBeenCalledTimes(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes actions flags, telemetry, and full login lifecycle on PluginAgentRuntime', async () => {
    let signedIn = false
    let submitted = ''
    let canceled = false

    const runtime = new PluginAgentRuntime(makeMockOwner(), makeAgentDefinition({
      getAccount: async () => ({
        signedIn,
        ...(signedIn ? { label: 'alice@acme.dev', plan: 'Team' } : {}),
        loginMode: 'device',
      }),
      getQuota: async ({ refresh }) => ({
        windows: [{ id: '5h', label: '5h', usedPercent: refresh ? 55 : 40 }],
        plan: 'Team',
      }),
      login: {
        start: async () => ({
          id: 'plg-login-1',
          mode: 'device',
          state: 'waiting',
          url: 'https://acme.dev/device',
          code: 'PLG-9999',
          pasteCallback: true,
        }),
        poll: async (sessionId) => {
          signedIn = true
          return { id: sessionId, mode: 'device', state: 'done', user: 'alice@acme.dev', plan: 'Team' }
        },
        submitInput: async (sessionId, value) => {
          submitted = value
          return { id: sessionId, mode: 'device', state: 'waiting', code: 'PLG-9999' }
        },
        cancel: async () => {
          canceled = true
        },
      },
    }))

    expect(runtime.descriptor().actions).toMatchObject({
      account: true,
      quota: true,
      login: true,
    })

    const before = await runtime.telemetry(identity, false)
    expect(before.account).toMatchObject({ supported: true, signedIn: false, canLogin: true, loginMode: 'device' })
    expect(before.quota.windows).toEqual([])

    const started = await runtime.startLogin(identity)
    expect(started).toMatchObject({ id: 'plg-login-1', code: 'PLG-9999', state: 'waiting' })

    const colleague = { ...identity, userId: identity.userId + 1 }
    await expect(runtime.startLogin(colleague)).rejects.toMatchObject({ status: 409 })
    await expect(runtime.pollLogin(colleague, started.id)).rejects.toMatchObject({ status: 404 })
    await expect(runtime.cancelLogin(colleague, started.id)).rejects.toMatchObject({ status: 404 })
    await runtime.submitLoginInput(identity, 'plg-login-1', 'callback-123')
    expect(submitted).toBe('callback-123')

    const done = await runtime.pollLogin(identity, 'plg-login-1')
    expect(done).toMatchObject({ state: 'done', user: 'alice@acme.dev', plan: 'Team' })

    const after = await runtime.telemetry(identity, true)
    expect(after.account).toMatchObject({ signedIn: true, label: 'alice@acme.dev', plan: 'Team' })
    expect((await runtime.telemetry(colleague)).account).toMatchObject({ signedIn: true, label: 'alice@acme.dev' })
    expect(after.quota.windows[0]).toMatchObject({ id: '5h', usedPercent: 55 })

    await runtime.cancelLogin(identity, 'plg-login-1')
    expect(canceled).toBe(true)
    expect(await runtime.startLogin(colleague)).toMatchObject({ state: 'waiting' })
  })
})

it('quotes executable paths and profile names for the native terminal', () => {
  const path = "Agent tools/O’Neil's CLI"
  expect(terminalCommand([path, 'login'], { PROFILE: "Liv’s" }, 'win32'))
    .toBe("$env:PROFILE = 'Liv’’s'; & 'Agent tools/O’’Neil''s CLI' 'login'")
  expect(terminalCommand([path, 'login'], {}, 'darwin'))
    .toBe(`'Agent tools/O’Neil'"'"'s CLI' 'login'`)
})
