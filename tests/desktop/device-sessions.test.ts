import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DeviceLogins } from '../../packages/desktop/src/main/device-login'
import { readDeviceSessions, type DeviceQuery } from '../../packages/desktop/src/main/device-sessions'

it('checks saved logins and session access, reads only a clean context and releases temporary peer bridges', async ({ onTestFinished }) => {
  const home = mkdtempSync(join(tmpdir(), 'device-sessions-'))
  const logins = new DeviceLogins(home, home)
  const seen: string[] = []
  let deny = false
  const remote = createServer((req, res) => {
    const path = req.url!
    seen.push(path)
    const send = (data: unknown) => res.end(JSON.stringify(data))
    if (path === '/health/ready') return send({ status: 'ready' })
    if (path === '/api/auth/login') return send({ token: req.headers['x-ekko-window'] === 'key' ? 'peer-secret' : 'manual-secret' })
    if (req.headers.authorization !== (req.headers['x-ekko-window'] ? 'Bearer peer-secret' : 'Bearer manual-secret') || deny) {
      res.statusCode = 403
      return send({ error: 'secret' })
    }
    if (path === '/api/auth/me') return send({ user: { id: 1 } })
    if (path.startsWith('/api/studio/sessions?')) return send({ sessions: [{ id: 'abc', title: 'Hello', workspace: 'secret' }], total: 1 })
    if (path === '/api/studio/sessions/abc/context') return send({ session_id: 'abc', title: 'Hello', messages: [
      { role: 'system', content: 'secret' }, { role: 'user', content: '[{"type":"text","text":"hi"},{"type":"file","path":"secret"}]' },
      { role: 'assistant', content: '', tool_calls: ['secret'] }, { role: 'tool', content: 'secret' },
      { role: 'assistant', content: 'hello', reasoning: 'secret', timestamp: 10 },
    ] })
    return send({ session_id: 'wrong', messages: [] })
  })
  onTestFinished(() => { remote.close(); remote.closeAllConnections(); rmSync(home, { recursive: true, force: true }) })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + (remote.address() as { port: number }).port
  const manual = { id: 'a', name: 'Home', serverUrl: url }
  const devices = { state: () => ({ devices: [manual, { ...manual, id: 'unsaved', serverUrl: 'https://unused.invalid' }],
    activeDeviceId: null, activeServerUrl: null, localName: '' }), peerName: () => 'Office' }
  const release = vi.fn()
  const network = {
    state: async () => ({ phase: 'online' as const, peers: ['b', 'c', 'd'].map(id => ({ id, name: id, ip: '100.64.0.2', online: id !== 'c' })) }),
    acquire: vi.fn(async () => ({ url, key: 'key', release })),
  }
  const run = (query: DeviceQuery) => readDeviceSessions(query, devices, logins, network, new AbortController().signal, 'http://localhost')
  const login = { username: 'test', password: 'test' }
  logins.save(manual, login)
  logins.save({ peerId: 'b' }, login)
  logins.save({ peerId: 'c' }, login)
  expect(await run({ action: 'list' })).toEqual({ count: 2, devices: [
    { device_id: 'peer:b', name: 'Office', connection: 'tailscale' },
    { device_id: 'manual:a', name: 'Home', connection: 'manual' },
  ] })
  expect(network.acquire).toHaveBeenCalledTimes(1)
  expect(release).toHaveBeenCalledOnce()
  const page = await run({ action: 'sessions', device_id: 'manual:a', offset: 2, limit: 5, remote_profile: 'work & home' })
  expect(page).toMatchObject({ sessions: [{ session_id: 'abc' }] })
  expect(JSON.stringify(page)).not.toContain('secret')
  expect(seen).toContain('/api/studio/sessions?limit=5&offset=2&profile=work+%26+home')
  const query = { action: 'context', device_id: 'peer:b', remote_session_id: 'abc' } as const
  const detail = await run(query)
  expect(detail).toMatchObject({ message_count: 2, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] })
  expect(JSON.stringify(detail)).not.toContain('secret')
  await expect(run({ ...query, remote_session_id: 'other' })).rejects.toThrow('DEVICE_INVALID_SESSION')
  expect(release).toHaveBeenCalledTimes(3)
  await expect(run({ ...query, device_id: 'peer:c' })).rejects.toThrow('DEVICE_UNAVAILABLE')
  await expect(run({ ...query, device_id: 'manual:unsaved' })).rejects.toThrow('DEVICE_UNAVAILABLE')
  deny = true
  expect(await run({ action: 'list' })).toEqual({ count: 0, devices: [] })
  expect(release).toHaveBeenCalledTimes(4)
})
