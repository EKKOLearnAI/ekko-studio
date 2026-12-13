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

/** Keep the device identifiable in the OS window picker when the page title changes. */
export function labelDeviceWindow(window: BrowserWindow, deviceName: string) {
  const name = deviceName.replace(/[\r\n\t]/g, ' ').trim()
  const update = (title: string) => window.setTitle(`${name} · ${title.trim() || 'Ekko Studio'}`)
  update('')
  window.on('page-title-updated', (event, title) => {
    event.preventDefault()
    update(title)
  })
}
