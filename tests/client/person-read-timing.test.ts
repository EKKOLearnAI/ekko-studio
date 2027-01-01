import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { request } from '@/api/client'

vi.mock('@/router', () => ({ default: {} }))
const detail = '/api/studio/person/tasks/private-task/chat?execution_id=private-run'
const list = '/api/studio/person/conversations?search=private-search'

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('correlates a slow read and separates client setup, response headers and body time', async () => {
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('window', { hermesDesktop: { isDesktop: true, ensureAuth: async () => { clock = 15 } } })
  let id: string | null = null
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    id = new Headers(init.headers).get('x-request-id')
    clock = 1015
    return { ok: true, status: 200, json: async () => { clock = 1020; return { data: 'private-data' } } }
  })
  await expect(request(detail)).resolves.toEqual({ data: 'private-data' })
  expect(id).toBeTruthy()
  expect(console.warn).toHaveBeenCalledWith('[person-read]', expect.objectContaining({
    requestId: id, operation: 'taskChat', outcome: 'slow', status: 200,
    authMs: 15, fetchMs: 1000, bodyMs: 5, totalMs: 1020,
  }))
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-')
})

it('logs a timeout once even when auth is still pending and never sends the expired request', async () => {
  let release!: () => void
  const auth = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('window', { hermesDesktop: { isDesktop: true, ensureAuth: () => auth } })
  vi.stubGlobal('fetch', vi.fn())
  const controller = new AbortController()
  const read = request(list, { signal: controller.signal })
  controller.abort(new DOMException('deadline', 'TimeoutError'))
  expect(console.warn).toHaveBeenCalledWith('[person-read]', expect.objectContaining({ stage: 'auth', outcome: 'timeout' }))
  release()
  await expect(read).rejects.toMatchObject({ name: 'TimeoutError' })
  expect(fetch).not.toHaveBeenCalled()
  expect(console.warn).toHaveBeenCalledTimes(1)
})

it('preserves HTTP and parse errors, omits raw details and ignores normal cancellation and writes', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('private-error', { status: 503 }))
    .mockResolvedValueOnce(new Response('private-invalid-json'))
    .mockResolvedValueOnce(new Response('{}')))
  await expect(request(list)).rejects.toMatchObject({ status: 503 })
  await expect(request(detail)).rejects.toThrow()
  await expect(request(detail, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  await request(detail, { method: 'POST' })
  expect(new Headers(vi.mocked(fetch).mock.calls[2][1]?.headers).has('x-request-id')).toBe(false)
  const logs = vi.mocked(console.warn).mock.calls
  expect(logs).toHaveLength(2)
  expect(logs[0][1]).toMatchObject({ operation: 'conversations', outcome: 'error', status: 503 })
  expect(logs[1][1]).toMatchObject({ operation: 'taskChat', stage: 'body', outcome: 'error', status: 200 })
  expect(JSON.stringify(logs)).not.toContain('private-')
})
