import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'koa'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { telemetry } from '../../packages/server/src/modules/coding-agents/controllers/account-telemetry'
import { resolveCodingAgentAccountOptions } from '../../packages/server/src/modules/coding-agents/services'
import {
  getCodingAgentTelemetry,
  invalidateCodingAgentTelemetryCache,
} from '../../packages/server/src/modules/coding-agents/services/runtime/account-quota'

vi.mock('../../packages/server/src/modules/coding-agents/services', () => ({
  getCodingAgentDefinition: (id: string) => ({ id }),
  codingAgentAccountEnvironment: async () => ({}),
  resolveCodingAgentAccountOptions: vi.fn(),
}))

let home: string
let legacy: string
let cliMarker: string
let rootMarker: string
const agent = 'antigravity'
const now = Date.parse('2026-12-14T00:00:00Z')
const summary = { groups: [{ buckets: [{ window: '5h', remainingFraction: 0.75 }] }] }
const fetchImpl = vi.fn<typeof fetch>()
const options = () => ({ home, env: {}, platform: 'linux' as const, fetchImpl })
function profile(access = 'fixture-access', expiry: string | number = now + 3600_000) {
  return {
    auth_method: 'consumer', id_token_email: 'demo@example.invalid',
    token: { access_token: access, refresh_token: 'fixture-refresh', expiry },
  }
}
async function read(query: Record<string, string> = { refresh: 'true' }) {
  const ctx = { query: { agent, ...query } } as Context
  await telemetry(ctx)
  return ctx.body.agents.antigravity
}
function failure(status = 401) {
  return Response.json({ error: { message: 'fixture-access must not be disclosed' } }, { status })
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  home = await mkdtemp(join(tmpdir(), 'studio-agy-'))
  const dir = join(home, '.gemini', 'antigravity-cli')
  await mkdir(dir, { recursive: true })
  legacy = join(dir, 'antigravity-oauth-token')
  cliMarker = legacy + '-unified-session'
  rootMarker = join(home, '.gemini', 'antigravity-unified-session')
  fetchImpl.mockReset().mockImplementation(async url =>
    Response.json(String(url).includes(':loadCodeAssist') ? {} : summary))
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => options())
})

afterEach(async () => {
  invalidateCodingAgentTelemetryCache()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

it('distinguishes sign-out, expired access with refresh token, and external renewal without waiting for cache expiry', async () => {
  expect((await read()).account.signedIn).toBe(false)
  await writeFile(legacy, JSON.stringify(profile('old', new Date(now).toISOString())))
  const expired = await read()
  expect(expired.account).toMatchObject({ signedIn: true, expired: true })
  expect(expired.quota).toMatchObject({ errorCode: 'reauth_required', windows: [] })
  expect(JSON.stringify(expired)).not.toContain('fixture-refresh')
  expect(fetchImpl).not.toHaveBeenCalled()

  await writeFile(legacy, JSON.stringify(profile()))
  const [a, b] = await Promise.all([read(), read()])
  expect(a).toEqual(b)
  expect(a.account.expired).toBe(false)
  expect(a.quota.windows[0].usedPercent).toBe(25)
  expect(a.quota.error).toBeUndefined()
  vi.setSystemTime(now + 299_999)
  expect(await read()).toEqual(a)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  vi.setSystemTime(now + 300_000)
  await read()
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})

it.each([1, 2, 3])('stops at 401 on request %i and only retries with a replacement token', async step => {
  await writeFile(legacy, JSON.stringify(profile()))
  for (let i = 1; i < step; i++) fetchImpl.mockResolvedValueOnce(Response.json({}))
  fetchImpl.mockResolvedValueOnce(failure())
  const rejected = await read()
  expect(rejected.quota.errorCode).toBe('reauth_required')
  expect(rejected.account.expired).toBe(true)
  expect(JSON.stringify(rejected)).not.toContain('fixture-')
  await read()
  await read({ afterLogin: 'true' }) // Closing the terminal without signing in.
  expect(fetchImpl).toHaveBeenCalledTimes(step)
  await writeFile(legacy, JSON.stringify(profile('new-access')))
  const fresh = await read()
  expect(fresh.quota.windows[0].usedPercent).toBe(25)
  expect(fresh.quota.errorCode).toBeUndefined()
  expect(fetchImpl.mock.calls[step][1]?.headers).toMatchObject({ Authorization: 'Bearer new-access' })
})

it('bounds both success caches by token expiry and keeps only same-identity stale readings', async () => {
  await writeFile(legacy, JSON.stringify(profile('first', (now + 2_000) / 1000)))
  const first = await read({})
  vi.setSystemTime(now + 2_000)
  const stale = await read({})
  expect(stale.quota).toMatchObject({ asOf: first.quota.checkedAt, errorCode: 'reauth_required', windows: first.quota.windows })
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  await writeFile(legacy, JSON.stringify(profile('different')))
  fetchImpl.mockImplementation(async () => failure(503))
  const failed = await read()
  expect(failed.account.expired).toBe(false)
  expect(failed.quota).toMatchObject({ errorCode: 'query_failed', windows: [] })
  expect(failed.quota.asOf).toBeUndefined()
  expect(JSON.stringify(failed)).not.toContain('fixture-')
})

it('retains non-auth fallback and recovers after closing the login terminal', async () => {
  await writeFile(legacy, JSON.stringify(profile()))
  fetchImpl.mockResolvedValueOnce(failure(503)).mockResolvedValueOnce(failure(429))
    .mockResolvedValueOnce(Response.json({ models: { gemini: { quotaInfo: { remainingFraction: 0.8 } } } }))
  expect((await read()).quota.windows[0].usedPercent).toBe(20)
  await writeFile(legacy, JSON.stringify(profile('replacement')))
  expect((await read({ afterLogin: 'true' })).quota.windows[0].usedPercent).toBe(25)
  expect(fetchImpl.mock.calls[3][1]?.headers).toMatchObject({ Authorization: 'Bearer replacement' })
})

it.each(['linux', 'darwin'] as const)('uses only the active session for agy 1.5.29 and 1.5.30 on %s', async platform => {
  await writeFile(legacy, JSON.stringify(profile('legacy')))
  await writeFile(legacy + '-unified', JSON.stringify(profile('unified')))
  const local = { ...options(), platform, readKeychain: async () => null }
  const probe = (defaultsOn: boolean, flag?: string) => getCodingAgentTelemetry(agent, {
    ...local, env: { AGY_UNIFIED_LOGIN: flag }, antigravityUnifiedDefault: async () => defaultsOn, refresh: true,
  })
  await probe(true, 'true') // No marker.
  await writeFile(platform === 'linux' ? cliMarker : rootMarker, '')
  await probe(false)
  await probe(true)
  await probe(false, 'on')
  await probe(true, 'false')
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes(':loadCodeAssist'))
    .map(([, init]) => new Headers(init?.headers).get('Authorization'))).toEqual([
    'Bearer legacy', 'Bearer legacy', 'Bearer unified', 'Bearer unified', 'Bearer legacy',
  ])
  await rm(legacy + '-unified')
  expect((await probe(true)).account.signedIn).toBe(false)
  expect((await getCodingAgentTelemetry(agent, local)).quota.errorCode).toBe('query_failed')
  await writeFile(legacy + '-unified', JSON.stringify(profile().token))
  expect((await probe(true)).quota.errorCode).toBe('query_failed')
  expect(fetchImpl).toHaveBeenCalledTimes(10)
})

it('reads a CLI-only login and drops cached quota when Linux logs out with a unified file left behind', async () => {
  const antigravityUnifiedDefault = vi.fn(async () => true)
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => ({ ...options(), antigravityUnifiedDefault }))
  await writeFile(legacy + '-unified', JSON.stringify(profile('unified')))
  expect((await read()).account.signedIn).toBe(false)
  expect(antigravityUnifiedDefault).not.toHaveBeenCalled()
  await writeFile(cliMarker, '')
  const active = await read({ afterLogin: 'true' })
  expect(active.account).toMatchObject({ signedIn: true, label: 'demo@example.invalid', source: 'antigravity-token-file-unified' })
  expect(active.quota.windows[0].usedPercent).toBe(25)
  expect(antigravityUnifiedDefault).toHaveBeenCalledOnce()
  await rm(cliMarker)
  for (const query of [{ refresh: 'true' }, { afterLogin: 'true' }] as const) {
    const gone = await read(query)
    expect(gone.account.signedIn).toBe(false)
    expect(gone.quota.windows).toEqual([])
    expect(gone.quota.errorCode).toBeUndefined()
  }
  expect(antigravityUnifiedDefault).toHaveBeenCalledOnce()
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})

it('keeps Linux account labels and quota requests together through switches, even with a leftover root marker', async () => {
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => ({
    ...options(), env: { AGY_UNIFIED_LOGIN: 'true' },
  }))
  const account = (name: string) => JSON.stringify({ ...profile(name), id_token_email: name + '@example.invalid' })
  await writeFile(legacy, account('legacy'))
  await writeFile(legacy + '-unified', account('first'))
  await writeFile(rootMarker, '') // Linux agy does not remove this on logout.
  const expectAccount = async (name: string) => {
    fetchImpl.mockClear()
    const entry = await read()
    expect(entry.account.label).toBe(name + '@example.invalid')
    expect(entry.quota.windows[0].usedPercent).toBe(25)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchImpl.mock.calls) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + name)
    }
  }
  await expectAccount('legacy')
  await writeFile(cliMarker, '')
  await expectAccount('first')
  await writeFile(legacy + '-unified', account('second'))
  await expectAccount('second')
  await rm(legacy + '-unified')
  const missing = await read()
  expect(missing.account.signedIn).toBe(false)
  expect(missing.quota.windows).toEqual([])
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  await writeFile(legacy + '-unified', account('second'))
  await rm(cliMarker)
  await expectAccount('legacy')
  await rm(legacy)
  expect((await read({})).account.signedIn).toBe(false)
})

it.skipIf(process.platform === 'win32')('does not guess a Linux session on marker errors or follow a dangling workaround', async () => {
  await writeFile(legacy + '-unified', JSON.stringify(profile('inactive')))
  await symlink('antigravity-cli/antigravity-oauth-token-unified-session', rootMarker)
  const local = { ...options(), env: { AGY_UNIFIED_LOGIN: 'on' } }
  expect((await getCodingAgentTelemetry(agent, local)).account.signedIn).toBe(false)
  await rm(rootMarker)
  await writeFile(legacy, JSON.stringify(profile('legacy')))
  await symlink(cliMarker, cliMarker)
  expect((await getCodingAgentTelemetry(agent, local)).quota.errorCode).toBe('query_failed')
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('prefers the matching keychain slot and handles an expired profile without attempting login', async () => {
  await writeFile(cliMarker, '')
  const readKeychain = vi.fn(async () => 'go-keyring-base64:' + Buffer.from(JSON.stringify(profile('expired', now - 1))).toString('base64'))
  const local = { ...options(), platform: 'darwin' as const, env: { AGY_UNIFIED_LOGIN: '1' }, readKeychain }
  await getCodingAgentTelemetry(agent, local)
  expect(readKeychain).toHaveBeenLastCalledWith('gemini', 'antigravity')
  await writeFile(rootMarker, '')
  const result = await getCodingAgentTelemetry(agent, local)
  expect(readKeychain).toHaveBeenLastCalledWith('gemini', 'antigravity-unified')
  expect(result.account.source).toBe('antigravity-keychain-unified')
  expect(result.quota.errorCode).toBe('reauth_required')
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('keeps stale quota marked after a 401 and does not expose it to a new account', async () => {
  await writeFile(legacy, JSON.stringify(profile()))
  const fresh = await read()
  vi.setSystemTime(now + 300_000)
  fetchImpl.mockResolvedValueOnce(failure())
  const rejected = await read()
  expect(rejected.quota).toMatchObject({ asOf: fresh.quota.checkedAt, windows: fresh.quota.windows, errorCode: 'reauth_required' })
  expect((await read({})).quota.asOf).toBe(fresh.quota.checkedAt)
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  await writeFile(legacy, JSON.stringify({ ...profile('rotated'), id_token_email: 'new@example.invalid' }))
  fetchImpl.mockResolvedValueOnce(failure())
  const other = await read()
  expect(other.quota.windows).toEqual([])
  expect(other.quota.asOf).toBeUndefined()
})

it('preserves legacy flat expiry handling, refresh-only profiles and the API key path', async () => {
  for (const payload of [
    { access_token: 'old', expiry_date: String(now - 1) },
    { token: { refresh_token: 'fixture-refresh' } },
  ]) {
    await writeFile(legacy, JSON.stringify(payload))
    expect((await read()).quota.errorCode).toBe('reauth_required')
  }
  const result = await getCodingAgentTelemetry(agent, { ...options(), env: { GEMINI_API_KEY: 'fixture-key' } })
  expect(result.account.source).toBe('antigravity-env')
  expect(result.quota.supported).toBe(false)
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('does not guess a session on failed version checks or invalid unified profiles', async () => {
  await writeFile(legacy, JSON.stringify(profile('inactive')))
  await writeFile(cliMarker, '')
  const result = await getCodingAgentTelemetry(agent, {
    ...options(), antigravityUnifiedDefault: async () => { throw new Error('timeout') },
  })
  expect(result.quota.errorCode).toBe('query_failed')
  for (const payload of ['{', JSON.stringify({ token: profile().token }), JSON.stringify({ ...profile(), auth_method: 'other' })]) {
    await writeFile(legacy + '-unified', payload)
    const entry = await getCodingAgentTelemetry(agent, { ...options(), env: { AGY_UNIFIED_LOGIN: 'true' } })
    expect(entry.quota.errorCode).toBe('query_failed')
  }
  await writeFile(legacy + '-unified', JSON.stringify({ ...profile(), token: { access_token: 'incomplete' } }))
  const missing = await getCodingAgentTelemetry(agent, { ...options(), env: { AGY_UNIFIED_LOGIN: 'on' } })
  expect(missing.account.signedIn).toBe(false)
  expect(fetchImpl).not.toHaveBeenCalled()
})

it.skipIf(process.platform === 'win32')('only probes --version when a marker needs the CLI default', async () => {
  vi.stubEnv('HERMES_WEB_UI_HOME', home)
  vi.stubEnv('HERMES_WEBUI_STATE_DIR', home)
  vi.stubEnv('HERMES_HOME', join(home, 'hermes'))
  vi.stubEnv('HERMES_CODING_AGENT_GLOBAL_HOME', home)
  const services = await vi.importActual<typeof import('../../packages/server/src/modules/coding-agents/services')>(
    '../../packages/server/src/modules/coding-agents/services',
  )
  await writeFile(legacy, JSON.stringify(profile('legacy')))
  await writeFile(legacy + '-unified', JSON.stringify(profile('unified')))
  await writeFile(cliMarker, '')
  const command = join(home, 'agy')
  await writeFile(command, '#!/bin/sh\n[ "$*" = "--version" ] || exit 1\necho "$FIXTURE_VERSION"\n', { mode: 0o700 })
  for (const [version, expected] of [['1.5.29', 'legacy'], ['1.5.30', 'unified'], ['unknown', '']]) {
    const resolved = await services.resolveCodingAgentAccountOptions(agent, {
      PATH: home + ':/usr/bin:/bin', HOME: home, FIXTURE_VERSION: version,
    })
    const result = await getCodingAgentTelemetry(agent, { ...options(), ...resolved, refresh: true })
    if (!expected) expect(result.quota.errorCode).toBe('query_failed')
    else expect(fetchImpl.mock.lastCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + expected })
  }
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})
