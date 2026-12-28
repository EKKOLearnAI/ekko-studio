import { describe, expect, it, vi } from 'vitest'

vi.mock('../../packages/server/src/modules/studio/public/config', () => ({ config: { port: 8648, lanAdvertiseUrl: '' } }))
vi.mock('../../packages/server/src/modules/studio/public/logging', () => ({ logger: {} }))
vi.mock('../../packages/server/src/modules/studio/public/system-info', () => ({ getPublicSystemInfo: vi.fn() }))

import { getLanBackendUrlForRequest } from '../../packages/server/src/modules/studio/services/network/lan-discovery'

const interfaces = [{ name: 'eth0', address: '192.168.1.20', netmask: '255.255.255.0' }]
const resolve = (origin: string, advertised = '') => getLanBackendUrlForRequest('', origin, 8648, advertised, interfaces)

describe('LAN backend URL for app connections', () => {
  it.each([
    'http://localhost:8648',
    'http://127.0.0.1:8648',
    'http://0.0.0.0:8648',
    'http://[::1]:8648',
    'http://[::]:8648',
    'http://[::ffff:127.0.0.1]:8648',
  ])('replaces the unreachable request origin %s with the LAN address', origin => {
    expect(resolve(origin)).toBe('http://192.168.1.20:8648')
  })

  it('keeps reachable request origins, including IPv6 ones', () => {
    expect(resolve('http://192.168.1.20:9000')).toBe('http://192.168.1.20:9000')
    expect(resolve('http://[fd00::20]:8648')).toBe('http://[fd00::20]:8648')
  })
})
