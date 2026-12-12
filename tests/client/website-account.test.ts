import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { useWebsiteAccountStore } from '../../packages/client/src/stores/website-account'
import { invalidateAuth } from '../../packages/client/src/api/auth-invalidation'
import { cloudViewerKey, viewerStorageKey } from '../../packages/client/src/api/studio/website-account'

let userId = 1
vi.mock('@/api/client', () => ({ getBaseUrl: () => '', getStoredUserId: () => userId }))
vi.mock('@/api/studio/cloud-key', () => ({ newCloudKey: async () => null, signCloudChallenge: async () => 'proof' }))

const viewer = 'b'.repeat(64)
const approval = 'a'.repeat(64)
const api = vi.fn()
const open = vi.fn()
const storage = new Map<string, string>()
let pinia: ReturnType<typeof createPinia>

beforeEach(() => {
  vi.useFakeTimers()
  pinia = createPinia()
  setActivePinia(pinia)
  userId = 1
  storage.clear()
  storage.set('hermes_api_key', 'local-account')
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    hermesDesktop: { isDesktop: true, openExternalUrl: open },
  }))
  vi.stubGlobal('fetch', api)
  api.mockReset()
  open.mockReset()
})

afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function reply(data: object) {
  return { ok: true, json: async () => ({ ok: true, ...data }) }
}

it('opens only the public challenge and keeps the website display independent from local authentication', async () => {
  const store = useWebsiteAccountStore()
  api.mockResolvedValueOnce(reply({ approval, viewer, expiresAt: Date.now() + 300_000 }))
    .mockResolvedValueOnce(reply({ status: 'pending' }))
    .mockResolvedValueOnce(reply({ status: 'active', label: 'Ada' }))
    .mockResolvedValueOnce(reply({ status: 'expired' }))
  await Promise.all([store.signIn(), store.signIn()])
  expect(open).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledWith('https://ekkostudio.xyz/#studio-login=' + approval)
  await vi.advanceTimersByTimeAsync(3000)
  expect(storage.has(viewerStorageKey)).toBe(false)
  await vi.advanceTimersByTimeAsync(3000)
  expect(store.label).toBe('Ada')
  expect(storage.get(viewerStorageKey)).toBe(viewer)
  for (const [, init] of api.mock.calls) {
    expect(init.credentials).toBe('omit')
    expect(JSON.stringify(init)).not.toContain('local-account')
    expect(init.headers.Authorization).toBeUndefined()
  }
  await store.refresh()
  expect(store.label).toBe('')
  expect(storage.has(viewerStorageKey)).toBe(false)
  expect(storage.get('hermes_api_key')).toBe('local-account')
})

it('ignores a stale response after removing a website account', async () => {
  storage.set(viewerStorageKey, viewer)
  const store = useWebsiteAccountStore()
  let resolve!: (value: unknown) => void
  api.mockImplementationOnce(() => new Promise(done => { resolve = done })).mockResolvedValueOnce(reply({}))
  const read = store.refresh()
  store.disconnect()
  resolve(reply({ status: 'active', label: 'Previous user' }))
  await read
  expect(store.label).toBe('')
  expect(storage.has(viewerStorageKey)).toBe(false)
  expect(api.mock.calls[1][0]).toMatch(/\/remove$/)
  expect(storage.get('hermes_api_key')).toBe('local-account')
})

it('does not open an invalid approval link and can retry after a network failure', async () => {
  const store = useWebsiteAccountStore()
  api.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(reply({ viewer, approval: viewer, expiresAt: Date.now() + 5000 }))
    .mockResolvedValueOnce(reply({ viewer, approval, expiresAt: Date.now() + 5000 }))
    .mockResolvedValueOnce(reply({}))
  await store.signIn()
  expect(store.failed).toBe(true)
  await store.signIn()
  expect(open).not.toHaveBeenCalled()
  await store.signIn()
  expect(store.failed).toBe(false)
  store.disconnect()
  await vi.advanceTimersByTimeAsync(6000)
  expect(api).toHaveBeenCalledTimes(4)
})

const access = {
  mode: 'public_beta',
  hstudio: { active: true, permanent: false, expiresAt: null },
  cloud: { active: true, expiresAt: null, kind: 'preview' },
}

function cloudAccount() {
  storage.set(cloudViewerKey(), viewer)
  api.mockResolvedValueOnce(reply({ status: 'active', cloud: true, label: 'Ada' }))
    .mockResolvedValueOnce(reply({ cloud: true, nonce: 'c'.repeat(64) }))
    .mockResolvedValueOnce(reply({ accessToken: 'd'.repeat(64), expiresAt: Date.now() + 3600000 }))
  return useWebsiteAccountStore()
}

it('renews a rejected token once for account benefits and clears them when the grant is revoked', async () => {
  const store = cloudAccount()
  const denied = { ok: false, status: 401, json: async () => ({ ok: false }) }
  const accessToken = 'e'.repeat(64)
  api.mockResolvedValueOnce(denied)
    .mockResolvedValueOnce(reply({ cloud: true, nonce: 'f'.repeat(64) }))
    .mockResolvedValueOnce(reply({ accessToken, expiresAt: Date.now() + 3600000 }))
    .mockResolvedValueOnce(reply({ access }))
  await store.refresh()
  expect(store.entitlements).toEqual(access)
  expect(api.mock.calls.at(-1)?.[0]).toMatch(/\/entitlements$/)
  expect(JSON.parse(api.mock.calls.at(-1)?.[1].body)).toEqual({ accessToken })
  expect([...storage.values()]).not.toContain(accessToken)

  api.mockResolvedValueOnce(reply({ status: 'active', cloud: true, label: 'Ada' }))
    .mockResolvedValueOnce(denied)
    .mockResolvedValueOnce(reply({ cloud: true, nonce: 'c'.repeat(64) }))
    .mockResolvedValueOnce(reply({ accessToken: 'a'.repeat(64), expiresAt: Date.now() + 3600000 }))
    .mockResolvedValueOnce(denied)
  await store.refresh()
  expect(store.hasViewer).toBe(false)
  expect(store.entitlements).toBeNull()
  expect(storage.get('hermes_api_key')).toBe('local-account')
})

it('ignores late entitlement results after a local account switch', async () => {
  const store = cloudAccount()
  let complete!: (value: unknown) => void
  api.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const pending = store.refresh()
  await vi.waitFor(() => expect(api.mock.calls.at(-1)?.[0]).toMatch(/\/entitlements$/))
  expect(store.label).toBe('Ada')
  userId = 2
  invalidateAuth()
  complete(reply({ access }))
  await pending
  expect(store.label).toBe('')
  expect(store.entitlements).toBeNull()
  expect(store.hasViewer).toBe(false)
  expect(store.entitlementsFailed).toBe(false)
})

it('keeps the login and offers a retry instead of showing invalid benefits as inactive', async () => {
  const store = cloudAccount()
  api.mockResolvedValueOnce(reply({ access: { ...access, cloud: { active: true, expiresAt: 'invalid' } } }))
  await store.refresh()
  expect(store.label).toBe('Ada')
  expect(store.entitlements).toBeNull()
  expect(store.entitlementsFailed).toBe(true)
  expect(store.failed).toBe(false)
  api.mockResolvedValueOnce(reply({ status: 'active', cloud: true, label: 'Ada' }))
    .mockResolvedValueOnce(reply({ access }))
  await store.refresh()
  expect(store.entitlements).toEqual(access)
  expect(store.entitlementsFailed).toBe(false)
})
