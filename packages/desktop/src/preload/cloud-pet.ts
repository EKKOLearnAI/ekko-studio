import { ipcRenderer } from 'electron'

// This window has no general desktop bridge and no command channel to a device.
let row = 0
ipcRenderer.on('cloud-pet:row', (_event, value) => { row = Number.isInteger(value) ? value : 0 })
ipcRenderer.once('cloud-pet:show', (_event, { sprite, columns, rows, period, label }) => {
  document.body.style.cssText = 'margin:0;display:grid;place-items:center;background:transparent'
  const button = document.createElement('button')
  button.style.cssText = 'border:0;width:118px;height:124px;background:transparent;cursor:pointer'
  button.title = label
  button.onclick = () => ipcRenderer.send('cloud-pet:focus')
  const handle = document.createElement('div')
  handle.textContent = label
  handle.style.cssText = '-webkit-app-region:drag;max-width:126px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;border-radius:12px;background:#20242be8;color:white;font:12px/22px system-ui;padding:0 8px'
  document.body.append(button, handle)
  button.style.backgroundImage = 'url(' + sprite + ')'
  button.style.backgroundSize = columns * 100 + '% ' + rows * 100 + '%'
  let current = 0
  const draw = () => {
    const y = row > 0 && row < rows ? row : 0
    button.style.backgroundPosition = -118 * current + 'px ' + -124 * y + 'px'
    current = (current + 1) % columns
  }
  draw()
  setInterval(draw, Math.max(60, Math.min(500, Number(period) / columns || 120)))
})
