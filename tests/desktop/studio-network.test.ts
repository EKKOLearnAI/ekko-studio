import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { StudioNetwork, controlProxies, loginURL, networkEnvironment } from '../../packages/desktop/src/main/studio-network'
import { studioDevices } from '../../packages/client/src/components/hermes/connections/studio-devices'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
afterEach(() => {
  vi.useRealTimers()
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

  it('resolves the system proxy per scheme without inheriting secrets or overriding DIRECT', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://user:secret@untrusted.example')
    const rules = await controlProxies(async url => {
      expect(new URL(url).hostname).toBe('controlplane.tailscale.com')
      return url.startsWith('https:') ? 'PROXY proxy.example:8080; DIRECT' : 'DIRECT; PROXY proxy.example:8080'
    })
    const env = networkEnvironment(rules)
    expect(env.STUDIO_CONTROL_HTTPS_PROXY).toBe('http://proxy.example:8080')
    expect(env.STUDIO_CONTROL_HTTP_PROXY).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()
    expect((await controlProxies(async () => 'HTTPS [::1]:4443')).https).toBe('https://[::1]:4443')
    for (const rule of ['PROXY user:secret@host:80', 'PROXY host:99999', 'PROXY host:80/path', 'SOCKS host:1080']) {
      expect((await controlProxies(async () => rule)).https).toBeUndefined()
    }
    vi.useFakeTimers()
    const stalled = controlProxies(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(3000)
    expect(await stalled).toEqual({ http: undefined, https: undefined })
  })

  it('times out a missing login link, retries, and lets login, approval and reconnection take their time', async () => {
    vi.useFakeTimers()
    const helper = () => Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: vi.fn(),
    })
    const first = helper()
    const second = helper()
    vi.mocked(spawn).mockReturnValueOnce(first as any).mockReturnValueOnce(second as any)
    const network = new StudioNetwork('helper', '/test', vi.fn())
    async function report(proc: typeof first, phase: string, authURL?: string) {
      const pending = network.state()
      const { id } = JSON.parse(proc.stdin.read().toString())
      proc.stdout.write(JSON.stringify({ id, result: { phase, authURL, peers: [] } }) + '\n')
      return (await pending).phase
    }
    network.start(8748)
    expect(await report(first, 'login')).toBe('starting')
    vi.advanceTimersByTime(29_999)
    expect(await report(first, 'starting')).toBe('starting')
    vi.advanceTimersByTime(1)
    expect(await report(first, 'login')).toBe('timeout')
    expect(first.kill).toHaveBeenCalledOnce()
    expect((await network.state()).phase).toBe('timeout')
    network.start(8748)
    expect(await report(second, 'login')).toBe('starting')
    expect(await report(second, 'login', 'https://login.tailscale.com/a/test')).toBe('login')
    vi.advanceTimersByTime(90_000)
    expect(await report(second, 'approval')).toBe('approval')
    vi.advanceTimersByTime(90_000)
    expect(await report(second, 'starting')).toBe('starting')
    expect(await report(second, 'online')).toBe('online')
    expect(await report(second, 'starting')).toBe('starting')
    vi.advanceTimersByTime(90_000)
    expect(await report(second, 'starting')).toBe('starting')
    expect(second.kill).not.toHaveBeenCalled()
    network.stop()
  })

  it('keeps the shared peer bridge until the last window or MCP reader releases it', async () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: vi.fn(),
    })
    vi.mocked(spawn).mockReturnValue(proc as any)
    const network = new StudioNetwork('helper', '/test', vi.fn())
    network.start(8748)
    const first = network.acquire('peer')
    const second = network.acquire('peer')
    const { id, op } = JSON.parse(proc.stdin.read().toString())
    expect(op).toBe('open')
    proc.stdout.write(JSON.stringify({ id, result: { url: 'http://127.0.0.1:8888', key: 'a'.repeat(64) } }) + '\n')
    const [window, reader] = await Promise.all([first, second])
    reader.release()
    reader.release()
    expect(proc.stdin.read()).toBeNull()
    window.release()
    expect(JSON.parse(proc.stdin.read().toString())).toMatchObject({ op: 'close', peer: 'peer' })
    network.stop()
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
