import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { DeviceLogins } from '../../packages/desktop/src/main/device-login'
import { DeviceTerminals, type TerminalQuery } from '../../packages/desktop/src/main/device-terminals'
import { setupTerminalWebSocket } from '../../packages/server/src/modules/hermes/sockets/terminal'

const state = vi.hoisted(() => ({ allowed: true, cwd: '' }))
vi.mock('../../packages/server/src/modules/studio/public/auth', () => ({
  isAuthEnabled: async () => true,
  authenticateUserToken: async (token: string, interactive: boolean) =>
    interactive && token === 'fixture' ? { role: state.allowed ? 'super_admin' : 'user' } : null,
}))
vi.mock('../../packages/server/src/modules/hermes/services/terminal/runtime', () => ({
  pty: {}, findShell: () => '/bin/sh', resolveTerminalCwd: () => state.cwd,
  canOpenTerminal: (user: any) => user?.role === 'super_admin',
}))

async function fixture(cleanup: (cb: () => Promise<void>) => void) {
  const home = state.cwd = mkdtempSync(join(tmpdir(), 'studio-terminal-'))
  state.allowed = true
  const server = createServer((req, res) => {
    if (req.url === '/api/auth/login') return res.end(JSON.stringify({ token: 'fixture' }))
    if (req.url === '/api/auth/me') return res.end(JSON.stringify({ user: { id: 1 } }))
    res.writeHead(404).end()
  })
  const upgrades: string[] = []
  server.on('upgrade', req => upgrades.push(req.url!))
  const terminal = setupTerminalWebSocket(server)!
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const serverUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const login = { id: 'one', serverUrl }
  const logins = new DeviceLogins(home, home)
  const lifetime = new AbortController()
  const release = vi.fn()
  const pool = new DeviceTerminals(logins, { acquire: async () => ({ url: serverUrl, key: 'fixture', release }) })
  cleanup(async () => {
    pool.reset()
    await terminal.close()
    server.closeAllConnections()
    server.close()
    rmSync(home, { force: true, recursive: true })
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })
  const device_id = 'manual:one'
  const base = { device_id, scope: 'chat-a', userId: 1 }
  const call = (action: TerminalQuery['action'], extra: Partial<TerminalQuery> = {}, signal = new AbortController().signal) =>
    pool.request({ action, ...base, timeout_ms: 5000, ...extra }, signal)
  logins.save(login, { username: 'user', password: 'fixture' })
  const enable = () => pool.allow(device_id, 1, login, lifetime.signal)
  return { upgrades, call, enable, pool, logins, login, device_id, lifetime, release }
}

it('requires explicit consent and shares a single socket for racing opens, then releases it on revoke', async ({ onTestFinished }) => {
  const { call, enable, pool, device_id, upgrades, login, logins } = await fixture(onTestFinished)
  expect(await call('terminal_open')).toEqual({ terminal_error: 'disabled' })
  enable()
  expect(await call('terminal_open', { userId: 2 })).toEqual({ terminal_error: 'disabled' })
  const [first, second] = await Promise.all([call('terminal_open'), call('terminal_open')])
  expect(first).toMatchObject({ reused: false })
  expect(second).toMatchObject({ reused: true, terminal_id: first.terminal_id })
  expect(upgrades).toEqual(['/api/hermes/terminal'])
  expect(await call('terminal_close', { scope: 'chat-b', terminal_id: first.terminal_id })).toMatchObject({ terminal_error: 'stale' })
  pool.revoke(device_id)
  expect(await call('terminal_open')).toMatchObject({ terminal_error: 'disabled' })
  enable()
  logins.save(login, null)
  expect(pool.enabled(1)).toEqual([])
})

it('bounds concurrent sessions locally and on the destination, including aliases', async ({ onTestFinished }) => {
  const { call, enable, pool, upgrades, login, lifetime } = await fixture(onTestFinished)
  enable()
  await Promise.all([1, 2, 3, 4].map(async n => expect(await call('terminal_open', { scope: 'chat' + n })).toMatchObject({ reused: false })))
  expect(await call('terminal_open')).toEqual({ terminal_error: 'limit' })
  expect(upgrades).toHaveLength(4)
  pool.allow('alias', 1, login, lifetime.signal)
  expect(await call('terminal_open', { device_id: 'alias' })).toEqual({ terminal_error: 'limit' })
  expect(upgrades).toHaveLength(5)
})

it.runIf(process.platform !== 'win32')('exec opens on demand, preserves cwd and environment, bounds output and returns exit status', async ({ onTestFinished }) => {
  const { call, enable } = await fixture(onTestFinished)
  enable()
  vi.stubEnv('EKKO_TEST_SERVER_ONLY', 'private')
  const exec = (command: string) => call('terminal_exec', { command })
  const first = await exec("cd / && export HELLO='new value'")
  expect(first).toMatchObject({ reused: false, exit_code: 0 })
  expect(await exec('test -z "$EKKO_TEST_SERVER_ONLY"')).toMatchObject({ exit_code: 0 })
  expect(await exec('pwd; echo "$HELLO"; echo error >&2; false')).toMatchObject({
    terminal_id: first.terminal_id, reused: true, exit_code: 1, output: '/\nnew value\nerror\n', truncated: false,
  })
  expect(await exec("printf '%070000d' 1")).toMatchObject({ truncated: true, exit_code: 0 })
  expect(await exec('echo clean')).toMatchObject({ output: 'clean\n' })
  expect(await call('terminal_close')).toMatchObject({ closed: true })
  expect(await call('terminal_close')).toMatchObject({ closed: false })
  expect(await call('terminal_exec', { command: 'true', terminal_id: first.terminal_id })).toMatchObject({ terminal_error: 'stale' })
})

it.runIf(process.platform !== 'win32')('rejects overlapping commands and terminates on timeout, cancellation and privilege loss', async ({ onTestFinished }) => {
  const { call, enable } = await fixture(onTestFinished)
  enable()
  await call('terminal_open')
  const running = call('terminal_exec', { command: 'sleep 30', timeout_ms: 1000 })
  expect(await call('terminal_exec', { command: 'pwd' })).toEqual({ terminal_error: 'busy' })
  expect(await running).toEqual({ terminal_error: 'timeout' })
  expect(await call('terminal_open')).toMatchObject({ reused: false })
  const controller = new AbortController()
  const cancel = call('terminal_exec', { command: 'sleep 30 & echo $! > pid; wait' }, controller.signal)
  const pidFile = join(state.cwd, 'pid')
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true))
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  expect(pid).toBeGreaterThan(1)
  expect(process.kill(pid, 0)).toBe(true)
  controller.abort()
  expect(await cancel).toEqual({ terminal_error: 'cancelled' })
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  expect(await call('terminal_open')).toMatchObject({ reused: false })
  state.allowed = false
  expect(await call('terminal_exec', { command: 'pwd' })).toEqual({ terminal_error: 'forbidden' })
})

it.runIf(process.platform !== 'win32')('does not reap a busy shell or interrupt it when a duplicate open is cancelled', async ({ onTestFinished }) => {
  const { call, enable } = await fixture(onTestFinished)
  enable()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const opened = await call('terminal_open')
  const running = call('terminal_exec', {
    command: 'touch started; while [ ! -f finish ]; do sleep 0.05; done; echo done',
    timeout_ms: 420000,
  })
  await vi.waitFor(() => expect(existsSync(join(state.cwd, 'started'))).toBe(true))
  const controller = new AbortController()
  const duplicate = call('terminal_open', {}, controller.signal)
  controller.abort()
  expect(await duplicate).toEqual({ terminal_error: 'cancelled' })
  vi.advanceTimersByTime(300001)
  writeFileSync(join(state.cwd, 'finish'), '')
  expect(await running).toMatchObject({ terminal_id: opened.terminal_id, output: 'done\n' })
  expect(await call('terminal_open')).toMatchObject({ reused: true, terminal_id: opened.terminal_id })
})

it('closes idle sessions after five minutes and releases a peer on disconnect', async ({ onTestFinished }) => {
  const { call, pool, lifetime, release, logins } = await fixture(onTestFinished)
  const peer = { peerId: 'fixture' }
  const device_id = 'peer:fixture'
  logins.save(peer, { username: 'user', password: 'fixture' })
  pool.allow(device_id, 1, peer, lifetime.signal)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  expect(await call('terminal_open', { device_id })).toMatchObject({ reused: false })
  vi.advanceTimersByTime(299999)
  expect(release).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(release).toHaveBeenCalledOnce()
  vi.useRealTimers()
  expect(await call('terminal_open', { device_id })).toMatchObject({ reused: false })
  lifetime.abort()
  expect(release).toHaveBeenCalledTimes(2)
  expect(pool.enabled(1)).toEqual([])
})
