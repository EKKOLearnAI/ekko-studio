import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface DeviceCredentials { username: string; password: string }
export type LoginTarget = { id: string; serverUrl: string } | { peerId: string }

function identity(target: LoginTarget) {
  // Peer IPs (and especially their loopback bridge ports) can be reassigned.
  const fields = 'peerId' in target ? ['peer', target.peerId] : ['manual', target.id, target.serverUrl]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function credentials(value: unknown): DeviceCredentials {
  const input = value as Partial<DeviceCredentials> | null
  if (typeof input?.username !== 'string' || !input.username.trim() || input.username.length > 256
    || typeof input.password !== 'string' || !input.password || input.password.length > 4096) {
    throw new Error('REMOTE_DEVICE_INVALID_LOGIN')
  }
  return { username: input.username.trim(), password: input.password }
}

// The Studio data directory can be backed up separately from Electron userData.
// Programs that can read both files can recover the credentials.
export class DeviceLogins {
  private readonly directory: string
  private readonly keyFile: string
  private readonly tokens = new Map<string, string>()
  private readonly lifetimes = new Map<string, AbortController>()

  constructor(home: string, userData: string) {
    this.directory = join(home, 'desktop-device-logins')
    this.keyFile = join(userData, 'studio-device-logins.key')
  }

  private key() {
    if (!existsSync(this.keyFile)) {
      mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 })
      writeFileSync(this.keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
    }
    return readFileSync(this.keyFile)
  }

  has(target: LoginTarget) {
    return existsSync(join(this.directory, identity(target)))
  }

  save(target: LoginTarget, input: unknown) {
    const id = identity(target)
    const file = join(this.directory, id)
    const value = input === null ? null : credentials(input)
    const temporary = file + '.' + randomUUID()
    try {
      if (!value) {
        rmSync(file, { force: true })
      } else {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', this.key(), iv)
        cipher.setAAD(Buffer.from(id))
        const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
        mkdirSync(this.directory, { recursive: true, mode: 0o700 })
        writeFileSync(temporary, Buffer.concat([iv, cipher.getAuthTag(), data]), { mode: 0o600, flag: 'wx' })
        renameSync(temporary, file)
      }
      this.lifetimes.get(id)?.abort()
      this.lifetimes.delete(id)
      this.tokens.delete(id)
    } catch {
      try { rmSync(temporary, { force: true }) } catch { /* keep errors generic across IPC */ }
      throw new Error('REMOTE_DEVICE_SAVE_FAILED')
    }
  }

  private read(id: string) {
    const data = readFileSync(join(this.directory, id))
    const cipher = createDecipheriv('aes-256-gcm', readFileSync(this.keyFile), data.subarray(0, 12))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(data.subarray(12, 28))
    return credentials(JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()))
  }

  // Reads and interactive logins can overlap. Saving or removing credentials
  // revokes every outstanding request for the previous login.
  lifetime(target: LoginTarget) {
    const id = identity(target)
    let controller = this.lifetimes.get(id)
    if (!controller) {
      controller = new AbortController()
      this.lifetimes.set(id, controller)
    }
    return controller.signal
  }

  // Only main-process callers can supply a resolved origin or a bridge key.
  // undefined leaves ordinary login alone. An empty token forces the login page.
  async prelogin(target: LoginTarget, bridge?: { url: string; key: string; signal?: AbortSignal }, requestSignal?: AbortSignal): Promise<string | undefined> {
    if (!this.has(target)) return
    const id = identity(target)
    const origin = 'peerId' in target ? bridge?.url : target.serverUrl
    if (!origin || ('peerId' in target) !== !!bridge) return ''
    const signal = AbortSignal.any([this.lifetime(target), AbortSignal.timeout(15_000),
      ...(bridge?.signal ? [bridge.signal] : []), ...(requestSignal ? [requestSignal] : [])])
    const options: RequestInit = { redirect: 'error', cache: 'no-store', signal }
    const headers: Record<string, string> = bridge ? { 'X-Ekko-Window': bridge.key } : {}
    try {
      const cached = this.tokens.get(id)
      if (cached) {
        const check = await fetch(origin + '/api/auth/me', {
          ...options, headers: { ...headers, Authorization: 'Bearer ' + cached },
        })
        if (check.ok) {
          const { user } = await check.json() as { user?: { id?: number } }
          return user?.id && !signal.aborted ? cached : ''
        }
        signal.throwIfAborted()
        if (check.status !== 401 && check.status !== 403) return ''
        if (this.tokens.get(id) === cached) this.tokens.delete(id)
      }
      signal.throwIfAborted()
      const response = await fetch(origin + '/api/auth/login', {
        ...options, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(this.read(id)),
      })
      if (!response.ok) return ''
      const { token } = await response.json() as { token?: unknown }
      if (typeof token !== 'string' || !token || token.length > 8192 || signal.aborted) return ''
      this.tokens.set(id, token)
      return token
    } catch {
      // Never surface a response body or a local key error to a renderer.
      return ''
    }
  }
}
