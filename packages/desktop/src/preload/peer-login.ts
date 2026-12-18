import { ipcRenderer } from 'electron'

// No local Studio credentials, Node APIs or desktop capabilities are exposed.
if (process.isMainFrame && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const key = 'hermes_api_key'
  let previous: string = ipcRenderer.sendSync('peer-login:restore')
  if (previous) localStorage.setItem(key, previous)
  ipcRenderer.on('peer-login:clear', () => {
    previous = ''
    localStorage.removeItem(key)
    location.reload()
  })
  const sync = () => {
    const token = localStorage.getItem(key) || ''
    if (previous !== token) {
      previous = token
      ipcRenderer.send('peer-login:update', token)
    }
  }
  window.addEventListener('ekko-account-changed', sync)
  window.addEventListener('hashchange', sync)
  window.addEventListener('pagehide', sync)
  // Older peers don't emit the account event.
  setInterval(sync, 750)
}
