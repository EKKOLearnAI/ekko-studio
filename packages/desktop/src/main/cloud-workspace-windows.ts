import { BrowserWindow, Notification, type WebContents } from 'electron'
import { join } from 'node:path'
import type { CloudWorkspaceIdentity } from './desktop-device-storage'

// Notifications and the pet belong to exactly one device window.
export function workspaceWindows(window: BrowserWindow, identity: CloudWorkspaceIdentity, active: () => boolean) {
  const child = window.webContents
  const label = [identity.machineId.slice(-6), identity.profile].join(' · ')
  const preferences = { session: child.session, contextIsolation: true, sandbox: true, nodeIntegration: false }
  let pet: BrowserWindow | undefined
  let notification: Notification | undefined
  let generation = ''
  const valid = () => active() && !window.isDestroyed() && !child.isDestroyed()
  function focus() {
    if (!valid()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    child.focus()
  }

  function closePet() {
    if (pet && !pet.isDestroyed()) pet.destroy()
    pet = undefined
  }
  async function showPet(sprite: string, columns: number, rows: number, period: number) {
    if (typeof sprite !== 'string' || sprite.length > 8 * 1024 * 1024 ||
      !/^data:image\/(png|webp|gif);base64,[a-zA-Z\d+/]+=*$/.test(sprite)
      || ![columns, rows].every(n => Number.isInteger(n) && n > 0 && n <= 64)) return false
    closePet()
    const window = pet = new BrowserWindow({ width: 148, height: 154, frame: false, show: false,
      transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, title: label,
      webPreferences: { ...preferences, preload: join(__dirname, '..', 'preload', 'cloud-pet.js') } })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', e => e.preventDefault())
    window.once('closed', () => {
      if (pet !== window) return
      pet = undefined
      if (valid()) child.send('cloud-workspace:update', { type: 'petClosed' })
    })
    try {
      await window.loadURL('about:blank')
      if (pet !== window || !valid()) return false
      window.webContents.send('cloud-pet:show', { sprite, columns, rows, period, label })
      window.showInactive()
      return true
    } catch {
      if (pet === window) closePet()
      return false
    }
  }

  function dismiss() {
    const current = notification
    notification = undefined
    current?.close()
  }
  function notify(sessionId: string, body: string) {
    if (!Notification.isSupported() || typeof body !== 'string' || !sessionId || window.isFocused()) return false
    dismiss()
    const source = generation
    const current = notification = new Notification({ title: 'Ekko Studio · ' + label, body: body.slice(0, 100) })
    const release = () => { if (current === notification) notification = undefined }
    current.once('close', release)
    current.once('failed', release)
    current.once('click', () => {
      if (notification !== current || generation !== source || !valid()) return
      release()
      focus()
      child.send('cloud-workspace:update', { type: 'jump', generation: source, sessionId })
    })
    current.show()
    return true
  }

  function reset() {
    dismiss()
    closePet()
  }
  return {
    focus, dispose: reset,
    update(value: { type: string; generation?: string }) {
      if (value.type === 'connected' || value.type === 'offline') {
        reset()
        generation = value.generation || ''
      }
    },
    focusPet(sender: WebContents) {
      if (generation && pet?.webContents === sender) focus()
    },
    action(command: { kind: string; generation: string; sessionId: string; text: string
      sprite: string; columns: number; rows: number; period: number; row: number }) {
      if (!valid() || !command) return false
      if (!generation || generation !== command.generation) return false
      switch (command.kind) {
        case 'notify': return notify(command.sessionId, command.text)
        case 'pet': return showPet(command.sprite, command.columns, command.rows, command.period)
        case 'hidePet': closePet(); return true
        case 'petState': pet?.webContents.send('cloud-pet:row', command.row); return true
        default: return false
      }
    },
  }
}
