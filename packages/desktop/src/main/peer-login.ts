import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SafeStorage, WebContents } from 'electron'
import { isTrustedDesktopAppUrl } from './window-open-policy'

// JWT claims here are a cache filter only. The peer verifies the signature,
// account and role again for every connection.
export function accountToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) return false
  try {
    const { type, purpose, exp } = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString())
    return type === 'access' && purpose === 'interactive' && Number.isSafeInteger(exp) && exp * 1000 > Date.now()
  } catch { return false }
}

export function peerIdentity(user: number, self: string, peer: string) {
  return createHash('sha256').update(JSON.stringify([user, self, peer])).digest('hex')
}

export class PeerLogins {
  private readonly memory = new Map<string, string>()
  private readonly root: string
  constructor(home: string, private readonly storage: SafeStorage) {
    this.root = join(home, 'desktop-peer-sessions')
  }

  private async secure() {
    if (!await this.storage.isAsyncEncryptionAvailable()) return false
    return process.platform !== 'linux' || !['basic_text', 'unknown'].includes(this.storage.getSelectedStorageBackend())
  }

  async read(id: string) {
    if (!this.memory.has(id)) {
      try {
        const bytes = readFileSync(join(this.root, id))
        if (bytes.length > 32768 || !await this.secure()) return ''
        const data = JSON.parse((await this.storage.decryptStringAsync(bytes)).result)
        if (data.id === id && !this.memory.has(id)) this.memory.set(id, data.token)
      } catch { return '' }
    }
    const token = this.memory.get(id)
    if (accountToken(token)) return token
    if (token) this.write(id, '')
    return ''
  }

  // Invalidate synchronously, including while an earlier encryption is pending.
  // Without an OS credential store only the in-memory session survives.
  write(id: string, value: unknown) {
    const token = accountToken(value) ? value : ''
    this.memory.set(id, token)
    try { rmSync(join(this.root, id), { force: true }) } catch { /* no writable store */ }
    if (token) return this.save(id, token)
  }

  private async save(id: string, token: string) {
    const temp = join(this.root, randomUUID())
    try {
      if (!await this.secure()) return
      const bytes = await this.storage.encryptStringAsync(JSON.stringify({ id, token }))
      if (this.memory.get(id) !== token) return
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
      renameSync(temp, join(this.root, id))
    } catch {
      try { rmSync(temp, { force: true }) } catch { /* unavailable */ }
    }
  }
}

// The sandboxed preload has no contextBridge. Bind to this one WebContents,
// top frame and exact ephemeral bridge origin, including on reload.
export function bindPeerLogin(contents: WebContents, origin: string, initial: string, changed: (token: string) => void) {
  let token = initial
  contents.ipc.on('peer-login:restore', event => {
    event.returnValue = event.senderFrame === contents.mainFrame && isTrustedDesktopAppUrl(event.senderFrame.url, origin)
      && accountToken(token) ? token : ''
  })
  contents.ipc.on('peer-login:update', (event, value) => {
    if (event.senderFrame !== contents.mainFrame || !isTrustedDesktopAppUrl(event.senderFrame.url, origin)) return
    const next = accountToken(value) ? value : ''
    if (next !== token) {
      token = next
      changed(token)
    }
  })
  return () => {
    if (!token) return
    token = ''
    contents.send('peer-login:clear')
  }
}
