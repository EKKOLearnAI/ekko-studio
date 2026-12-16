import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { detectCodingAgentAccount } from '../../packages/server/src/modules/coding-agents/services/runtime/account-discovery'
import {
  getCachedCodingAgentTelemetry,
  getCodingAgentTelemetry,
  invalidateCodingAgentTelemetryCache,
} from '../../packages/server/src/modules/coding-agents/services/runtime/account-quota'

let home: string
const past = '2020-01-01T00:00:00Z'
const future = '2099-01-01T00:00:00Z'
const session = { key: 'fixture-key', email: 'one@example.invalid', expires_at: past, refresh_token: 'fixture-refresh' }
const unsupported = "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead."
const usage = JSON.stringify({ plan: 'pro', remaining_percent: 100 })
const save = (entry = session) => writeFile(join(home, 'custom.json'), JSON.stringify({ default: entry }))
const options = (runGrokUsage: () => Promise<string>) => ({
  home, command: 'grok', env: { GROK_AUTH_PATH: join(home, 'custom.json') }, runGrokUsage,
})

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'grok-quota-'))
  await save()
})
afterEach(async () => {
  invalidateCodingAgentTelemetryCache()
  vi.useRealTimers()
  await rm(home, { recursive: true, force: true })
})

it('does not equate access token expiry with a revoked login when native usage is unavailable', async () => {
  const input = options(async () => { throw Object.assign(new Error(), { code: 1, stderr: unsupported }) })
  expect(await detectCodingAgentAccount('grok', input)).toMatchObject({ signedIn: true, expired: false })
  const result = await getCodingAgentTelemetry('grok', input)
  expect(result.account.expired).toBe(false)
  expect(result.quota.supported).toBe(false)
  expect(result.quota.errorCode).toBeUndefined()
  expect(JSON.stringify(result)).not.toContain('fixture-')
  await save({ ...session, refresh_token: ' ' })
  expect((await getCodingAgentTelemetry('grok', input)).account.expired).toBe(true)
})

it.each(['grok', 'cursor'] as const)('accepts verified usage over a stale timestamp on %s', async id => {
  await save({ ...session, refresh_token: '' })
  const result = await getCodingAgentTelemetry(id, {
    ...options(async () => usage), cursorCli: id === 'cursor' ? 'grok-build' : undefined,
  })
  expect(result.account).toMatchObject({ expired: false, plan: 'Pro', label: session.email })
  expect(result.quota.windows[0].usedPercent).toBe(0)
})

it('distinguishes rejected refreshes, temporary failures and recovery without leaking diagnostics', async () => {
  const runner = vi.fn()
    .mockRejectedValueOnce({ code: 1, stderr: 'invalid_grant fixture-secret', stdout: usage })
    .mockRejectedValueOnce({ killed: true, stderr: 'not authenticated fixture-secret' })
    .mockResolvedValueOnce(usage)
  const read = () => getCachedCodingAgentTelemetry('grok', async () => options(runner))
  const rejected = await read()
  expect(rejected).toMatchObject({ account: { expired: true }, quota: { errorCode: 'reauth_required', windows: [] } })
  const timeout = await read()
  expect(timeout).toMatchObject({ account: { expired: false }, quota: { errorCode: 'query_failed', windows: [] } })
  expect(JSON.stringify([rejected, timeout])).not.toContain('fixture-')
  expect((await read()).quota.windows).toHaveLength(1)
})

it('rechecks credentials after CLI renewal and shares only matching cached readings', async () => {
  const updated = { ...session, key: 'fixture-new', expires_at: future }
  const runner = vi.fn(async () => unsupported).mockImplementationOnce(async () => {
    await save(updated)
    return usage
  })
  const read = () => getCachedCodingAgentTelemetry('grok', async () => options(runner))
  const [first, concurrent] = await Promise.all([read(), read()])
  expect(first).toEqual(concurrent)
  expect(first.account.expired).toBe(false)
  expect(await read()).toEqual(first)
  expect(runner).toHaveBeenCalledTimes(1)
  await save({ ...updated, email: 'two@example.invalid', key: 'fixture-other' })
  expect(await read()).toMatchObject({ account: { label: 'two@example.invalid' }, quota: { windows: [] } })
  await rm(join(home, 'custom.json'))
  expect((await read()).account.signedIn).toBe(false)
})

it('does not let a dead login hide an active profile, API key or unified Cursor login', async () => {
  const input = options(async () => unsupported)
  const expired = { ...session, refresh_token: '' }
  await writeFile(input.env.GROK_AUTH_PATH, JSON.stringify({
    archived: expired, default: { ...session, expires_at: future, email: 'active@example.invalid' },
  }))
  expect((await detectCodingAgentAccount('grok', input)).label).toBe('active@example.invalid')
  await save(expired)
  expect((await detectCodingAgentAccount('grok', { ...input, env: { ...input.env, XAI_API_KEY: 'fixture-api' } })).source).toBe('grok-env')
  const cursor = await detectCodingAgentAccount('cursor', {
    ...input, cursorCli: 'grok-build', execJson: async () => ({ isAuthenticated: true, userEmail: 'cursor@example.invalid' }),
  })
  expect(cursor).toMatchObject({ signedIn: true, label: 'cursor@example.invalid', source: 'cursor-cli' })
})

it('bounds the cache by expiry, labels stale quota on failure and retries immediately', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const now = Date.now()
  await save({ ...session, expires_at: new Date(now + 1_000).toISOString() })
  const runner = vi.fn().mockResolvedValueOnce(usage).mockResolvedValueOnce('malformed').mockResolvedValueOnce(usage)
  const read = () => getCachedCodingAgentTelemetry('grok', async () => options(runner))
  const first = await read()
  vi.setSystemTime(now + 1_000)
  const stale = await read()
  expect(stale.account.expired).toBe(false)
  expect(stale.quota).toMatchObject({ errorCode: 'query_failed', asOf: first.quota.checkedAt, windows: first.quota.windows })
  expect((await read()).quota.errorCode).toBeUndefined()
  expect(runner).toHaveBeenCalledTimes(3)
})

it('retries an unavailable service and rejects error payloads containing usage data', async () => {
  const runner = vi.fn().mockResolvedValueOnce(unsupported)
    .mockResolvedValueOnce('{"error":"invalid_grant","plan":"pro","used_percent":10}')
    .mockResolvedValueOnce(usage)
  const read = () => getCachedCodingAgentTelemetry('grok', async () => options(runner))
  expect((await read()).quota.supported).toBe(false)
  expect(await read()).toMatchObject({ account: { expired: true }, quota: { windows: [], errorCode: 'reauth_required' } })
  expect((await read()).account.expired).toBe(false)
})

it('discards quota if the CLI changes accounts or signs out during a probe', async () => {
  const switched = await getCodingAgentTelemetry('grok', options(async () => {
    await save({ ...session, email: 'two@example.invalid', key: 'fixture-other' })
    return usage
  }))
  expect(switched).toMatchObject({ account: { label: 'two@example.invalid' }, quota: { windows: [], errorCode: 'query_failed' } })
  const loggedOut = await getCodingAgentTelemetry('grok', options(async () => {
    await rm(join(home, 'custom.json'))
    return usage
  }))
  expect(loggedOut).toMatchObject({ account: { signedIn: false }, quota: { windows: [] } })
})
