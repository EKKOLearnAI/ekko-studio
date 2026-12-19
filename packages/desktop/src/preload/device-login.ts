import { ipcRenderer } from 'electron'

// Runs before the remote router reads its existing login cache. No bridge is
// exposed to the page, including in sandboxed Tailscale windows.
if (process.isMainFrame && /^https?:$/.test(location.protocol)) {
  const result = ipcRenderer.sendSync('hermes-desktop:take-device-login') as { token?: string } | null
  if (result) {
    const key = 'hermes_api_key'
    const managed = 'ekko_device_auto_login'
    // Forgetting a device must not silently reuse its previous automatic login.
    // Preserve unrelated, manually created sessions on unconfigured devices.
    if (result.token !== undefined || localStorage.getItem(managed)) {
      if (localStorage.getItem(key) !== result.token) localStorage.removeItem('hermes_active_profile_name')
      if (result.token) {
        localStorage.setItem(managed, '1')
        localStorage.setItem(key, result.token)
      } else {
        localStorage.removeItem(key)
        localStorage.removeItem(managed)
      }
    }
  }
}
