import { mkdtempSync, readFileSync, rmSync, existsSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import { accountToken, bindPeerLogin, peerIdentity, PeerLogins } from '../../packages/desktop/src/main/peer-login'
import { DesktopHost } from '../../packages/desktop/src/main/desktop-link'
import { desktopCommand } from '../../packages/desktop/src/main/desktop-input'

const ticket = (type = 'access', purpose = 'interactive', offset = 3600) =>
  'fixture.' + Buffer.from(JSON.stringify({ type, purpose, exp: Math.floor(Date.now() / 1000) + offset })).toString('base64url') + '.test'

it('isolates saved sessions by local account and both node identities, and clears on logout', async ({ onTestFinished }) => {
  const home = mkdtempSync(join(tmpdir(), 'studio-peer-login-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (plain: string) => Buffer.from(plain).reverse(),
    decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.reverse().toString() }),
  }
  const cache = () => new PeerLogins(home, storage as any)
  const id = peerIdentity(1, 'here', 'other')
  const file = join(home, 'desktop-peer-sessions', id)
  const token = ticket()
  await cache().write(id, token)
  expect(readFileSync(file).includes(token)).toBe(false)
  expect(await cache().read(id)).toBe(token)
  for (const other of [peerIdentity(2, 'here', 'other'), peerIdentity(1, 'changed', 'other'), peerIdentity(1, 'here', 'different')]) {
    copyFileSync(file, join(home, 'desktop-peer-sessions', other))
    expect(await cache().read(other)).toBe('')
  }
  const current = cache()
  const pending = current.write(id, token)
  current.write(id, '')
  await pending
  expect(await cache().read(id)).toBe('')
  storage.isAsyncEncryptionAvailable = async () => false
  await current.write(id, token)
  expect(await current.read(id)).toBe(token)
  expect(existsSync(file)).toBe(false)
  expect(await cache().read(id)).toBe('')
})

it('only restores or changes a login in the bound top frame and can invalidate an open window', () => {
  const origin = 'http://127.0.0.1:40100'
  const mainFrame = { url: origin + '/#/login' }
  const ipc = new EventEmitter()
  const send = vi.fn()
  const changed = vi.fn()
  const token = ticket()
  const reset = bindPeerLogin({ mainFrame, ipc, send } as any, origin, token, changed)
  const restore = (senderFrame: typeof mainFrame) => {
    const event = { senderFrame, returnValue: undefined }
    ipc.emit('peer-login:restore', event)
    return event.returnValue
  }
  expect(restore(mainFrame)).toBe(token)
  expect(restore({ ...mainFrame })).toBe('')
  ipc.emit('peer-login:update', { senderFrame: { ...mainFrame } }, '')
  mainFrame.url = 'http://127.0.0.1:40101'
  expect(restore(mainFrame)).toBe('')
  ipc.emit('peer-login:update', { senderFrame: mainFrame }, '')
  expect(changed).not.toHaveBeenCalled()
  mainFrame.url = origin
  reset()
  expect(send).toHaveBeenCalledWith('peer-login:clear')
  expect(restore(mainFrame)).toBe('')
  ipc.emit('peer-login:update', { senderFrame: mainFrame }, token)
  expect(changed).toHaveBeenCalledWith(token)
  ipc.emit('peer-login:update', { senderFrame: mainFrame }, '')
  expect(changed).toHaveBeenLastCalledWith('')
  expect(restore(mainFrame)).toBe('')
})

it('never admits passwords, expired sessions, phone or model credentials as desktop logins', () => {
  for (const value of ['', 'secret', ticket('app_access'), ticket('access', 'model_run'), ticket('access', 'interactive', -2)]) {
    expect(accountToken(value)).toBe(false)
  }
})

it('applies bounded coordinates and only accepts the desktop input vocabulary', () => {
  expect(desktopCommand({ kind: 'drag', fromX: 0, fromY: 0.5, x: 1, y: 1 }, 2000, 1000)).toMatchObject({
    name: 'drag', args: { from_x: 0, from_y: 500, to_x: 1999, to_y: 999 },
  })
  expect(desktopCommand({ kind: 'key', key: 'Enter', mods: ['ctrl'] }, 10, 10)).toMatchObject({ args: { key: 'return' } })
  for (const invalid of [{ kind: 'click', x: Infinity, y: 1 }, { kind: 'click', x: -1, y: 0 },
    { kind: 'launch_app', x: 0, y: 0 }, { kind: 'key', key: 'a', mods: ['untrusted'] }, { kind: 'text', text: 'hello\n' }]) {
    expect(() => desktopCommand(invalid, 1920, 1080)).toThrow()
  }
})

it('requires the private bridge, an interactive login validated by the host and a non-default admin account', async ({ onTestFinished }) => {
  let role = 'admin', ready = true
  const auth = createServer((req, res) => {
    if (req.url !== '/api/auth/private-network' || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    res.end(JSON.stringify({ user: { role }, ready }))
  })
  const token = ticket()
  auth.listen(0, '127.0.0.1')
  await once(auth, 'listening')
  const port = (auth.address() as { port: number }).port
  let url = '', key = ''
  const incoming = vi.fn()
  const host = new DesktopHost({ registerHost: async (address: number, secret: string) => {
    url = 'ws://127.0.0.1:' + address + '/_ekko/desktop/v1'
    key = secret
  } } as any, 'http://127.0.0.1:' + port, () => true, incoming)
  onTestFinished(() => { host.stop(); auth.close() })
  await host.start(resolve('.'))
  const dial = async (secret = key, origin?: string, login = token) => {
    const socket = new WebSocket(url, { origin, headers: {
      'X-Ekko-Host': secret, 'X-Ekko-Source': '100.88.0.1', 'X-Ekko-Name': 'mac', 'X-Ekko-Device': 'device',
      Authorization: 'Bearer ' + login,
    } })
    await once(socket, 'open')
    return socket
  }
  await expect(dial()).rejects.toThrow('403')
  role = 'super_admin'
  ready = false
  await expect(dial()).rejects.toThrow('403')
  ready = true
  await expect(dial('a'.repeat(64))).rejects.toThrow('403')
  await expect(dial(key, 'https://example.invalid')).rejects.toThrow('403')
  await expect(dial(key, undefined, token + 'bad')).rejects.toThrow('403')
  expect(incoming).not.toHaveBeenCalled()
  const client = await dial()
  expect(incoming).toHaveBeenCalledTimes(1)
  const revalidate = incoming.mock.calls[0][2]
  expect(await revalidate()).toBe(true)
  role = 'admin'
  expect(await revalidate()).toBe(false)
  role = 'super_admin'
  await expect(dial()).rejects.toThrow('403')
  host.stop()
  await once(client, 'close')
})
