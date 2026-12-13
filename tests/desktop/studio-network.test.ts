import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { StudioNetwork, loginURL, networkEnvironment } from '../../packages/desktop/src/main/studio-network'
import { studioDevices } from '../../packages/client/src/components/hermes/connections/studio-devices'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('Studio devices', () => {
  const saved = { id: 'desk', name: 'Office', serverUrl: 'http://100.122.3.4:8748' }
  const peer = { id: 'remote', name: 'Linux', ip: '100.122.3.4', online: true }

  it('keeps a saved alias and switches the same row to the private dialer while connected', () => {
    const devices = [saved, { ...saved, id: 'lan', serverUrl: 'https://100.122.3.4:8748' }]
    const rows = studioDevices(devices, [peer, { ...peer, id: 'v6', ip: 'fd7a:115c:a1e0::1' }])
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({ name: 'Office', saved, peer })
    expect(rows[1].peer).toBeUndefined()
    expect(rows[2].address).toBe('[fd7a:115c:a1e0::1]:8748')
    const offline = studioDevices(devices, [])
    expect(offline.map(row => row.saved)).toEqual(devices)
    expect(offline[0].key).toBe(rows[0].key)
    expect(offline[0].peer).toBeUndefined()
  })

  it('keeps host credentials out of the helper and only opens the official sign-in origin', () => {
    for (const key of ['TS_AUTHKEY', 'TS_CONTROL_URL', 'AUTH_TOKEN']) vi.stubEnv(key, 'secret')
    expect(Object.values(networkEnvironment())).not.toContain('secret')
    for (const url of ['http://login.tailscale.com', 'https://login.tailscale.com.example', 'https://user@login.tailscale.com', 'invalid']) {
      expect(loginURL(url)).toBeUndefined()
    }
    expect(loginURL('https://login.tailscale.com/a/test')).toBe('https://login.tailscale.com/a/test')
  })

  it('starts only once, handles sign-in outside the renderer, and releases pending calls on exit', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: vi.fn(),
    })
    vi.mocked(spawn).mockReturnValue(proc as any)
    const stopped = vi.fn()
    const network = new StudioNetwork('helper', '/test', stopped)
    expect(() => network.start(0)).toThrow('NETWORK_PORT')
    network.start(8748)
    network.start(8748)
    expect(spawn).toHaveBeenCalledTimes(1)
    const launch = vi.fn()
    const response = network.state(launch)
    const request = JSON.parse(proc.stdin.read().toString())
    const authURL = 'https://login.tailscale.com/a/fixture'
    proc.stdout.write(JSON.stringify({ id: request.id, result: { phase: 'login', peers: [], authURL } }) + '\n')
    expect(await response).toEqual({ phase: 'login', peers: [] })
    expect(launch).toHaveBeenCalledWith(authURL)
    const open = network.open('peer')
    proc.emit('exit', 1)
    await expect(open).rejects.toThrow('NETWORK_OFF')
    expect(await network.state()).toEqual({ phase: 'failed', peers: [] })
    expect(stopped).toHaveBeenCalledTimes(1)
  })
})
