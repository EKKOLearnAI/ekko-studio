import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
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

it('keeps a renewable login when access expires without a CLI probe, then picks up external renewal', async () => {
  expect((await read()).account.signedIn).toBe(false)
  await writeFile(legacy, JSON.stringify(profile('old', new Date(now).toISOString())))
  const expired = await read()
  expect(expired.account).toMatchObject({ signedIn: true, expired: false })
  expect(expired.quota).toMatchObject({ errorCode: 'query_failed', windows: [] })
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

const nativeUsage = {
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-20T00:00:00Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0 },
    { id: 'unknown', window: '5h' },
  ] }] } },
}

it.each(['expired', 'refresh-only', '401'])('recovers quota through native usage on %s', async scenario => {
  const saved = profile('fixture-access', scenario === 'expired' ? now : now + 3600_000)
  if (scenario === 'refresh-only') saved.token.access_token = ''
  await writeFile(legacy, JSON.stringify(saved))
  fetchImpl.mockResolvedValueOnce(failure())
  const antigravityUsage = vi.fn(async () => ({ state: 'ok' as const, data: nativeUsage.command.data }))
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => ({ ...options(), antigravityUsage }))
  const entry = await read()
  expect(entry.account).toMatchObject({ signedIn: true, expired: false })
  expect(entry.quota.errorCode).toBeUndefined()
  expect(entry.quota.windows).toEqual([
    { id: 'agy-0-gemini-weekly', label: 'Gemini Models · 7d', usedPercent: 25, resetsAt: '2026-12-20T00:00:00.000Z' },
    { id: 'agy-0-gemini-5h', label: 'Gemini Models · 5h', usedPercent: 100 },
  ])
  expect(await read()).toEqual(entry)
  expect(antigravityUsage).toHaveBeenCalledOnce()
  expect(fetchImpl).toHaveBeenCalledTimes(scenario === '401' ? 1 : 0)
  expect(JSON.stringify(entry)).not.toContain('fixture-')
})

it('caches native quota under the renewed credential and forgets it when agy signs out', async () => {
  await writeFile(legacy, JSON.stringify(profile('old', now)))
  const antigravityUsage = vi.fn(async () => {
    await writeFile(legacy, JSON.stringify(profile('renewed')))
    return { state: 'ok' as const, data: nativeUsage.command.data }
  })
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => ({ ...options(), antigravityUsage }))
  const first = await read()
  expect(first.quota.windows).toHaveLength(2)
  expect(await read()).toEqual(first)
  await rm(legacy)
  expect(await read()).toMatchObject({ account: { signedIn: false }, quota: { windows: [] } })
  expect(antigravityUsage).toHaveBeenCalledOnce()
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('does not attribute a native reading to the previous account during a switch', async () => {
  await writeFile(legacy, JSON.stringify(profile('old', now)))
  const result = await getCodingAgentTelemetry(agent, { ...options(), antigravityUsage: async () => {
    await writeFile(legacy, JSON.stringify({ ...profile('new'), id_token_email: 'another@example.invalid' }))
    return { state: 'ok', data: nativeUsage.command.data }
  } })
  expect(result.quota.windows).toEqual([])
  expect(result.quota.errorCode).toBe('query_failed')
  expect(JSON.stringify(result)).not.toContain('demo@example.invalid')
  expect((await read()).account.label).toBe('another@example.invalid')
})

it.each([1, 2, 3])('stops at 401 on request %i and only retries with a replacement token', async step => {
  vi.mocked(resolveCodingAgentAccountOptions).mockImplementation(async () => ({
    ...options(), antigravityUsage: async () => ({ state: 'reauth' as const }),
  }))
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
  expect(stale.quota).toMatchObject({ asOf: first.quota.checkedAt, errorCode: 'query_failed', windows: first.quota.windows })
  expect(stale.account.expired).toBe(false)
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

it('prefers the matching keychain slot and lets agy renew access without prompting for login', async () => {
  await writeFile(cliMarker, '')
  const readKeychain = vi.fn(async () => 'go-keyring-base64:' + Buffer.from(JSON.stringify(profile('expired', now - 1))).toString('base64'))
  const local = {
    ...options(), platform: 'darwin' as const, env: { AGY_UNIFIED_LOGIN: '1' }, readKeychain,
    antigravityUsage: async () => ({ state: 'ok' as const, data: nativeUsage.command.data }),
  }
  await getCodingAgentTelemetry(agent, local)
  expect(readKeychain).toHaveBeenLastCalledWith('gemini', 'antigravity')
  await writeFile(rootMarker, '')
  const result = await getCodingAgentTelemetry(agent, local)
  expect(readKeychain).toHaveBeenLastCalledWith('gemini', 'antigravity-unified')
  expect(result.account.source).toBe('antigravity-keychain-unified')
  expect(result.account.expired).toBe(false)
  expect(result.quota.windows).toHaveLength(2)
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('keeps stale quota marked after a 401 and does not expose it to a new account', async () => {
  await writeFile(legacy, JSON.stringify(profile()))
  const fresh = await read()
  vi.setSystemTime(now + 300_000)
  fetchImpl.mockResolvedValueOnce(failure())
  const rejected = await read()
  expect(rejected.quota).toMatchObject({ asOf: fresh.quota.checkedAt, windows: fresh.quota.windows, errorCode: 'query_failed' })
  expect(rejected.account.expired).toBe(false)
  expect((await read({})).quota.asOf).toBe(fresh.quota.checkedAt)
  expect(fetchImpl).toHaveBeenCalledTimes(3)
  await writeFile(legacy, JSON.stringify({ ...profile('rotated'), id_token_email: 'new@example.invalid' }))
  fetchImpl.mockResolvedValueOnce(failure())
  const other = await read()
  expect(other.quota.windows).toEqual([])
  expect(other.quota.asOf).toBeUndefined()
})

it('requires login only for non-renewable legacy credentials and preserves the API key path', async () => {
  await writeFile(legacy, JSON.stringify({ access_token: 'old', expiry_date: String(now - 1) }))
  expect((await read()).quota.errorCode).toBe('reauth_required')
  await writeFile(legacy, JSON.stringify({ token: { refresh_token: 'fixture-refresh' } }))
  expect((await read()).quota.errorCode).toBe('query_failed')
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

it.skipIf(process.platform === 'win32')('uses only read-only agy commands and distinguishes an outage from a lost session', async () => {
  vi.stubEnv('HERMES_WEB_UI_HOME', home)
  vi.stubEnv('HERMES_WEBUI_STATE_DIR', home)
  vi.stubEnv('HERMES_HOME', join(home, 'hermes'))
  vi.stubEnv('HERMES_CODING_AGENT_GLOBAL_HOME', home)
  const services = await vi.importActual<typeof import('../../packages/server/src/modules/coding-agents/services')>(
    '../../packages/server/src/modules/coding-agents/services',
  )
  await writeFile(legacy, JSON.stringify(profile('expired', now - 1)))
  await writeFile(join(home, 'agy'), `#!/bin/sh
case "$*" in
  --version) echo "$FIXTURE_VERSION" ;;
  "usage --json")
    if [ "$SCENARIO" = success ]; then echo '${JSON.stringify(nativeUsage)}'; exit 0; fi
    if [ "$SCENARIO" = revoked ]; then echo "invalid_grant fixture-secret" >&2; exit 1; fi
    echo "network unavailable fixture-secret" >&2; exit 1 ;;
  "login --status")
    if [ "$SCENARIO" = logout ]; then echo "Error: not signed in; run 'agy login' to sign in" >&2; exit 1; fi
    echo "Signed in as demo@example.invalid (Google OAuth)." ;;
  *) touch "$HOME/unexpected-command"; exit 2 ;;
esac
`, { mode: 0o700 })
  const probe = async (scenario: string, version = '1.5.31') => {
    const resolved = await services.resolveCodingAgentAccountOptions(agent, {
      PATH: home + ':/usr/bin:/bin', HOME: home, FIXTURE_VERSION: version, SCENARIO: scenario,
    })
    const result = await getCodingAgentTelemetry(agent, { ...options(), ...resolved, refresh: true })
    expect(JSON.stringify(result)).not.toContain('fixture-secret')
    return result
  }
  const ok = await probe('success')
  expect(ok.account.expired).toBe(false)
  expect(ok.quota.windows).toHaveLength(2)
  const offline = await probe('offline')
  expect(offline.account.expired).toBe(false)
  expect(offline.quota).toMatchObject({ errorCode: 'query_failed', asOf: ok.quota.checkedAt })
  for (const scenario of ['logout', 'revoked']) {
    expect(await probe(scenario)).toMatchObject({ account: { expired: true }, quota: { errorCode: 'reauth_required' } })
  }
  expect((await probe('logout', '1.5.27')).quota.errorCode).toBe('query_failed')
  expect((await probe('success', '1.5.21')).quota.errorCode).toBe('query_failed')
  expect(fetchImpl).not.toHaveBeenCalled()
  await expect(stat(join(home, 'unexpected-command'))).rejects.toMatchObject({ code: 'ENOENT' })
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
