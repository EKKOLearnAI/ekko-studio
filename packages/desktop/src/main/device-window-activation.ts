import type { BrowserWindow } from 'electron'

/** User-requested activation only. Never leave a normal window always-on-top. */
export function activateDeviceWindow(window: BrowserWindow, platform: NodeJS.Platform = process.platform): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  if (platform !== 'win32') { window.focus();return }
  const pinned = window.isAlwaysOnTop()
  try {
    if (!pinned) window.setAlwaysOnTop(true)
    window.moveTop()
    window.focus()
  } finally {
    if (!pinned && !window.isDestroyed()) window.setAlwaysOnTop(false)
  }
}

// Keep a single listener per window and preserve the page title across renames.
const labels = new WeakMap<BrowserWindow, { name: string; title: string }>()

export function labelDeviceWindow(window: BrowserWindow, deviceName: string) {
  const name = deviceName.replace(/[\r\n\t]/g, ' ').trim()
  const current = labels.get(window)
  if (current) {
    current.name = name
    window.setTitle(`${name} · ${current.title}`)
    return
  }
  const label = { name, title: window.webContents?.getTitle() || 'Ekko Studio' }
  labels.set(window, label)
  window.setTitle(`${name} · ${label.title}`)
  window.on('page-title-updated', (event, title) => {
    event.preventDefault()
    label.title = title.trim() || 'Ekko Studio'
    window.setTitle(`${label.name} · ${label.title}`)
  })
}
