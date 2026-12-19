import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DeviceLogins } from './device-login'
import { peerServerUrl } from './studio-network'
import { normalizeRemoteServerUrl, requireRemoteServerRootUrl, REMOTE_SERVER_SETTINGS_NAME } from './remote-server'

export interface DesktopRemoteDevice {
  id: string
  name: string
  serverUrl: string
  hasLogin?: boolean
}

export interface DesktopRemoteDevicesState {
  devices: DesktopRemoteDevice[]
  localName?: string
  activeDeviceId: string | null
  activeServerUrl: string | null
}

interface Settings {
  localName?: string
  peerNames?: Record<string, string>
  networkUserId?: number
  serverUrl: string | null
  devices: DesktopRemoteDevice[]
}

interface Options {
  logins?: DeviceLogins
  home: string
  onNamesChanged?: () => void
  activeServerUrl: string | null
  checkReady: (url: string) => Promise<void>
  focusInstance: (serverUrl: string | null) => Promise<boolean>
  openInstance: (serverUrl: string | null, devices: DesktopRemoteDevice[]) => Promise<void>
}

function fail(code: string): never {
  throw new Error(`REMOTE_DEVICE_${code}`)
}

function deviceName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > 80 || /[\r\n\t]/.test(name)) return fail('INVALID_NAME')
  return name
}

type Peer = { id: string; ip: string; name: string }

// Desktop-owned state: never store this list or local credentials on a remote server.
export class DesktopRemoteDevices {
  private readonly file: string
  private settings: Settings
  private readonly pending = new Map<string | null, Promise<void>>()

  constructor(private readonly options: Options) {
    this.file = join(options.home, REMOTE_SERVER_SETTINGS_NAME)
    this.settings = this.read()
    // Import legacy startup addresses without changing the launch preference.
    for (const url of [this.settings.serverUrl, options.activeServerUrl]) {
      if (url && !this.settings.devices.some(device => device.serverUrl === url)) {
        this.settings.devices.push({ id: randomUUID(), name: new URL(url).host, serverUrl: url })
      }
    }
  }

  private read(file = this.file): Settings {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { serverUrl: null, devices: [] }
      return fail('LOAD_FAILED')
    }
    try {
      const data = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('LOAD_FAILED')
      const devices: DesktopRemoteDevice[] = []
      if (data.devices !== undefined && !Array.isArray(data.devices)) return fail('LOAD_FAILED')
      for (const device of data.devices || []) {
        const serverUrl = normalizeRemoteServerUrl(device?.serverUrl)
        if (!serverUrl || typeof device.id !== 'string' || !device.id
          || typeof device.name !== 'string' || !device.name.trim()
          || devices.some(row => row.id === device.id || row.serverUrl === serverUrl)) return fail('LOAD_FAILED')
        devices.push({ id: device.id, name: device.name, serverUrl })
      }
      const settings: Settings = { devices, serverUrl: normalizeRemoteServerUrl(data.serverUrl) }
      if (Number.isSafeInteger(data.networkUserId) && data.networkUserId > 0) settings.networkUserId = data.networkUserId
      if (data.localName !== undefined) settings.localName = deviceName(data.localName)
      if (data.peerNames !== undefined) {
        if (!data.peerNames || typeof data.peerNames !== 'object' || Array.isArray(data.peerNames)) return fail('LOAD_FAILED')
        settings.peerNames = Object.fromEntries(Object.entries(data.peerNames).map(([id, value]) => [id, deviceName(value)]))
      }
      return settings
    } catch {
      return fail('LOAD_FAILED')
    }
  }

  // Manual devices run in separate processes. Observe only the matching label
  // from the launching desktop, never its credentials or connection settings.
  followActiveName(root: string): () => void {
    const file = join(root, REMOTE_SERVER_SETTINGS_NAME)
    const sync = () => {
      const active = this.settings.devices.find(device => device.serverUrl === this.options.activeServerUrl)
      if (!active) return
      let source: Settings
      try { source = this.read(file) } catch { return }
      const name = source.devices.find(device => device.serverUrl === active.serverUrl)?.name
      if (name && name !== active.name) {
        active.name = name
        this.options.onNamesChanged?.()
      }
    }
    watchFile(file, { persistent: false, interval: 1000 }, sync)
    sync()
    return () => unwatchFile(file, sync)
  }

  private persist(settings: Settings): void {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(temporary, this.file)
      this.settings = settings
    } catch {
      return fail('SAVE_FAILED')
    } finally {
      try { rmSync(temporary, { force: true }) } catch { /* preserve the original persistence error */ }
    }
  }

  // Only the local main process can change the reconnect preference. A saved
  // tsnet identity alone also exists after a deliberate disconnect.
  get networkUserId() { return this.settings.networkUserId }

  set networkUserId(networkUserId: number | undefined) {
    if (networkUserId !== this.settings.networkUserId) this.persist({ ...this.settings, networkUserId })
  }

  state(): DesktopRemoteDevicesState {
    return {
      devices: this.settings.devices.map(device => this.options.logins?.has(device)
        ? { ...device, hasLogin: true } : { ...device }),
      localName: this.settings.localName,
      activeDeviceId: this.settings.devices.find(device => device.serverUrl === this.options.activeServerUrl)?.id ?? null,
      activeServerUrl: this.options.activeServerUrl,
    }
  }

  add(input: unknown): DesktopRemoteDevicesState {
    const value = input as (Partial<DesktopRemoteDevice> & { login?: unknown }) | null
    const name = deviceName(value?.name)
    const serverUrl = normalizeRemoteServerUrl(value?.serverUrl)
    if (!serverUrl || serverUrl.length > 2048) return fail('INVALID_URL')
    const parsed = new URL(value!.serverUrl!)
    if (parsed.username || parsed.password) return fail('INVALID_URL')
    requireRemoteServerRootUrl(serverUrl)
    if (this.settings.devices.some(device => device.serverUrl === serverUrl)) return fail('DUPLICATE')
    if (this.settings.devices.length >= 50) return fail('LIMIT')
    const device = { id: randomUUID(), name, serverUrl }
    if (value?.login !== undefined) {
      if (!this.options.logins) return fail('FORBIDDEN')
      this.options.logins.save(device, value.login)
    }
    try { this.persist({ ...this.settings, devices: [...this.settings.devices, device] }) }
    catch (error) {
      if (value?.login !== undefined) this.options.logins?.save(device, null)
      throw error
    }
    return this.state()
  }

  saveLogin(id: unknown, login: unknown): DesktopRemoteDevicesState {
    const device = this.settings.devices.find(row => row.id === id)
    if (!device) return fail('NOT_FOUND')
    if (!this.options.logins) return fail('FORBIDDEN')
    if (this.pending.has(device.id)) return fail('BUSY')
    this.options.logins.save(device, login)
    return this.state()
  }

  rename(id: unknown, value: unknown): DesktopRemoteDevicesState {
    const name = deviceName(value)
    if (id === null) {
      this.persist({ ...this.settings, localName: name })
    } else {
      if (!this.settings.devices.some(device => device.id === id)) return fail('NOT_FOUND')
      const devices = this.settings.devices.map(device => device.id === id ? { ...device, name } : device)
      this.persist({ ...this.settings, devices })
    }
    this.options.onNamesChanged?.()
    return this.state()
  }

  private savedPeer(peer: Peer) {
    const url = peerServerUrl(peer.ip)
    return this.settings.devices.find(device => device.serverUrl === url)
  }

  peerAlias(peer: Peer): string {
    const names = this.settings.peerNames
    return names && Object.hasOwn(names, peer.id) ? names[peer.id] : peer.name || peer.ip
  }

  peerName(peer: Peer): string {
    return this.savedPeer(peer)?.name || this.peerAlias(peer)
  }

  // The caller resolves the peer from the current tailnet, including offline nodes.
  // Keep a merged manual entry and stable node alias in the same atomic write.
  renamePeer(peer: Peer, value: unknown, savedId?: unknown): void {
    const name = deviceName(value)
    const saved = this.savedPeer(peer)
    if (saved?.id !== savedId) return fail('NOT_FOUND')
    const devices = this.settings.devices.map(device => device === saved ? { ...device, name } : device)
    this.persist({ ...this.settings, devices, peerNames: { ...this.settings.peerNames, [peer.id]: name } })
    this.options.onNamesChanged?.()
  }

  remove(id: unknown): DesktopRemoteDevicesState {
    const device = this.settings.devices.find(row => row.id === id)
    if (!device) return fail('NOT_FOUND')
    if (device.serverUrl === this.options.activeServerUrl) return fail('ACTIVE')
    if (this.pending.has(device.id)) return fail('BUSY')
    if (this.options.logins?.has(device)) this.options.logins.save(device, null)
    const devices = this.settings.devices.filter(row => row !== device)
    this.persist({ ...this.settings, devices, serverUrl: this.settings.serverUrl === device.serverUrl ? null : this.settings.serverUrl })
    return this.state()
  }

  get openingIds(): (string | null)[] {
    return [...this.pending.keys()]
  }

  async openInNewInstance(id: unknown): Promise<void> {
    const device = id === null ? null : this.settings.devices.find(row => row.id === id)
    if (device === undefined) return fail('NOT_FOUND')
    const url = device?.serverUrl ?? null
    if (url === this.options.activeServerUrl) return
    // The toolbar and the Studio list can request the same target together.
    // Only that device waits for its health check. Never change the source URL.
    const key = device?.id ?? null
    const existing = this.pending.get(key)
    if (existing) return existing
    const request = this.openWindow(url)
    this.pending.set(key, request)
    try { await request } finally { this.pending.delete(key) }
  }

  private async openWindow(url: string | null) {
    if (await this.options.focusInstance(url)) return
    if (url) {
      requireRemoteServerRootUrl(url)
      try { await this.options.checkReady(url) } catch { return fail('UNREACHABLE') }
    }
    try { await this.options.openInstance(url, this.settings.devices.map(device => ({ ...device }))) }
    catch { return fail('OPEN_FAILED') }
  }
}
