import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

type Driver = import('@trycua/cua-driver').CuaDriverLike
type Command = { name: string; args: Record<string, unknown> }
const keys: Record<string, string> = {
  Enter: 'return', Escape: 'escape', Backspace: 'delete', Delete: 'forwarddelete', Tab: 'tab', ' ': 'space',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown',
}

function pixel(value: unknown, size: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Invalid position')
  return Math.round(value * (size - 1))
}

// Never accept a tool name, target, file path or raw driver arguments from the wire.
export function desktopCommand(value: unknown, width: number, height: number): Command {
  if (!value || typeof value !== 'object') throw new Error('Invalid input')
  const v = value as Record<string, unknown>
  if (v.kind === 'text' && typeof v.text === 'string' && v.text.length <= 256 && !/[\x00-\x1f]/.test(v.text)) {
    return { name: 'type_text', args: { text: v.text } }
  }
  if (v.kind === 'key' && typeof v.key === 'string' && Array.isArray(v.mods)
    && v.mods.length <= 4 && v.mods.every(m => ['cmd', 'shift', 'alt', 'ctrl'].includes(m))) {
    const key = Object.hasOwn(keys, v.key) ? keys[v.key] : v.key.toLowerCase()
    if (Object.hasOwn(keys, v.key) || /^(?:[a-z0-9]|f[1-9]|f1[0-2])$/.test(key)) {
      return { name: 'press_key', args: { key, modifiers: v.mods } }
    }
  }
  const x = pixel(v.x, width), y = pixel(v.y, height)
  switch (v.kind) {
    case 'click': return { name: 'click', args: { x, y, button: v.right === true ? 'right' : 'left' } }
    case 'move': return { name: 'move_cursor', args: { x, y } }
    case 'wheel': return { name: 'scroll', args: { x, y, direction: v.up === true ? 'up' : 'down', amount: 3 } }
    case 'drag': return { name: 'drag', args: {
      from_x: pixel(v.fromX, width), from_y: pixel(v.fromY, height), to_x: x, to_y: y, duration_ms: 180, steps: 10,
    } }
    default: throw new Error('Unsupported input')
  }
}

export class DesktopInput {
  private readonly id = 'remote-' + randomUUID()
  private readonly lifetime = new AbortController()
  private driver?: Driver
  private width = 0
  private height = 0
  private pending: Command[] = []
  private busy = false
  constructor(private readonly downgrade: () => void) {}

  async start(root: string) {
    // Load the existing platform package outside ASAR, without a daemon or an agent.
    const url = pathToFileURL(join(root, 'node_modules', '@trycua', 'cua-driver', 'dist', 'index.js'))
    const sdk: typeof import('@trycua/cua-driver') = await new Function('url', 'return import(url)')(url.href)
    this.lifetime.signal.throwIfAborted()
    const mode = sdk.SessionPermissionMode.Standard
    const driver = this.driver = sdk.CuaDriver.createConfigured({
      claudeCodeCompatibility: false, authorization: {
        allowedModes: [mode], compatibilityMode: mode, unrestrictedAcknowledged: false,
        maxSessionTtlSeconds: 3600n, maxIdleTtlSeconds: 300n,
      },
    })
    // Cua expects screenshot pixels, which can differ from Electron screen DIPs.
    // Use one in-memory reference capture and discard it immediately.
    const state = await driver.getDesktopState({ session: this.id }, { signal: this.signal() })
    const image = state.images[0]
    if (state.isError || !image || image.mimeType !== 'image/png') throw new Error('No desktop coordinates')
    const header = Buffer.from(image.dataBase64.slice(0, 40), 'base64')
    this.width = header.readUInt32BE(16)
    this.height = header.readUInt32BE(20)
    if (!this.width || !this.height) throw new Error('Empty desktop')
    this.lifetime.signal.throwIfAborted()
  }

  private signal() {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)])
  }

  enqueue(value: unknown) {
    if (!this.driver || !this.width || this.lifetime.signal.aborted) return
    const command = desktopCommand(value, this.width, this.height)
    if (this.pending.at(-1)?.name === 'move_cursor') this.pending.pop()
    if (this.pending.length >= 24) throw new Error('Input overflow')
    this.pending.push(command)
    if (!this.busy) void this.flush()
  }

  private async flush() {
    this.busy = true
    try {
      while (this.driver && this.pending.length) {
        const { name, args } = this.pending.shift()!
        const result = await this.driver.callTool(name, JSON.stringify({
          ...args, target: { kind: 'desktop', display_id: 'primary' }, delivery_mode: 'foreground', session: this.id,
        }), { signal: this.signal() })
        if (result.isError || result.action?.error) throw new Error('Input refused')
      }
    } catch {
      if (!this.lifetime.signal.aborted) this.downgrade()
      this.stop()
    } finally { this.busy = false }
  }

  stop() {
    this.lifetime.abort()
    this.pending.length = 0
    const driver = this.driver
    this.driver = undefined
    if (driver) void driver.shutdown({ signal: AbortSignal.timeout(3000) }).finally(() => {
      const native = driver as Driver & { uniffiDestroy?: () => void }
      native.uniffiDestroy?.()
    }).catch(() => {})
  }
}
