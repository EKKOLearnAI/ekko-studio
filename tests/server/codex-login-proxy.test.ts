import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../packages/server/src/modules/hermes/services/profiles/profile', () => ({ getActiveProfileName: () => 'default' }))
vi.mock('../../packages/server/src/modules/studio/public/provider-config', () => ({ getProfileDir: (name: string) => `/profiles/${name}` }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('../../packages/server/src/modules/hermes/services/providers/authorized-provider-credentials', () => ({ resolveAuthorizedProviderRuntimeCredentials: vi.fn() }))

import { start } from '../../packages/server/src/modules/hermes/controllers/codex-auth'

const TARGET = 'auth.openai.com:443'
const direct = vi.fn()
const send = Object.getOwnPropertyDescriptor(process, 'send')
const connected = Object.getOwnPropertyDescriptor(process, 'connected')
let proxy: ReturnType<typeof createServer>
let proxyUrl: string
let tunnels: string[]

function restore(key: 'send' | 'connected', descriptor?: PropertyDescriptor) {
  if (descriptor) Object.defineProperty(process, key, descriptor)
  else delete (process as any)[key]
}

// Stands in for the Desktop process at the other end of the IPC channel.
function desktopAnswers(systemProxy?: string) {
  vi.stubEnv('HERMES_DESKTOP', 'true')
  Object.defineProperty(process, 'connected', { configurable: true, value: true })
  Object.defineProperty(process, 'send', { configurable: true, value: (query: { id: string; url: string }) => {
    expect(new URL(query.url).host).toBe('auth.openai.com')
    process.listeners('message').at(-1)!({ type: 'system-proxy-result', id: query.id, proxy: systemProxy }, undefined)
    return true
  } })
}

async function login() {
  const ctx = { state: {}, body: null } as any
  await start(ctx)
  return ctx
}

beforeEach(async () => {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'HERMES_DESKTOP']) vi.stubEnv(key, undefined)
  direct.mockReset().mockRejectedValue(new Error('direct connection'))
  vi.stubGlobal('fetch', direct)
  tunnels = []
  // Refuses the tunnel once it is recorded, so nothing leaves this machine.
  proxy = createServer().on('connect', (req, socket) => {
    tunnels.push(req.url!)
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  await once(proxy.listen(0, '127.0.0.1'), 'listening')
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
})

afterEach(() => {
  proxy.close()
  restore('send', send)
  restore('connected', connected)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY'])('sends the device login through %s', async key => {
  vi.stubEnv(key, proxyUrl)
  expect((await login()).status).toBe(500)
  expect(tunnels).toEqual([TARGET])
  expect(direct).not.toHaveBeenCalled()
})

it('sends the device login through the system proxy Desktop reports', async () => {
  desktopAnswers(proxyUrl)
  await login()
  expect(tunnels).toEqual([TARGET])
  expect(direct).not.toHaveBeenCalled()
})

it('prefers a proxy variable over the system proxy', async () => {
  desktopAnswers('http://127.0.0.1:1')
  vi.stubEnv('HTTPS_PROXY', proxyUrl)
  await login()
  expect(tunnels).toEqual([TARGET])
})

it('connects directly when there is no usable proxy', async () => {
  await login()
  desktopAnswers(undefined)
  await login()
  vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080')
  await login()
  expect(direct).toHaveBeenCalledTimes(3)
  expect(tunnels).toEqual([])
})
