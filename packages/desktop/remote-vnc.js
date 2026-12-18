// This local document has no network access. Only the scoped desktop preload
// can deliver bytes from the current, authenticated Studio desktop session.
import RFB from './node_modules/@novnc/novnc/core/rfb.js'

const target = document.getElementById('console')
const form = document.getElementById('credential')
const password = form.querySelector('input')
const sas = document.getElementById('sas')
let current

function reset() {
  const previous = current
  current = undefined
  password.value = ''
  form.hidden = sas.hidden = target.hidden = true
  previous?.rfb?.disconnect()
  target.replaceChildren()
}

function open(id) {
  reset()
  const channel = {
    readyState: 'open', binaryType: 'arraybuffer', protocol: '',
    onopen: null, onmessage: null, onerror: null, onclose: null,
    send(data) { if (current?.id === id) window.studioVnc.reply(id, data) },
    close() {
      if (channel.readyState === 'closed') return
      channel.readyState = 'closed'
      queueMicrotask(() => channel.onclose?.({ wasClean: true, code: 1000, reason: '' }))
    },
  }
  current = { id, channel }
  const rfb = current.rfb = new RFB(target, channel, { shared: true })
  rfb.scaleViewport = true
  rfb.resizeSession = false
  rfb.addEventListener('credentialsrequired', event => {
    if (current?.id !== id) return
    const types = event.detail.types
    if (types.length !== 1 || types[0] !== 'password') return rfb.disconnect()
    form.hidden = false
    password.focus()
  })
  rfb.addEventListener('connect', () => {
    if (current?.id !== id) return
    form.hidden = true
    target.hidden = false
    sas.hidden = !document.body.classList.contains('windows-peer')
    rfb.focus()
  })
  rfb.addEventListener('disconnect', () => {
    if (current?.id === id) window.studioVnc.reply(id, 'close')
  })
}

form.onsubmit = event => {
  event.preventDefault()
  if (!current?.rfb || form.hidden) return
  const value = password.value
  password.value = ''
  form.hidden = true
  current.rfb.sendCredentials({ password: value })
}
document.getElementById('full').addEventListener('click', () => current?.rfb?.focus())
sas.onclick = () => { current?.rfb?.sendCtrlAltDel(); current?.rfb?.focus() }

window.studioVnc.subscribe((id, data) => {
  try {
    if (!id) return reset()
    if (!data) return open(id)
    if (current?.id !== id) return
    current.channel.onmessage({ data })
    window.studioVnc.reply(id, 'ack')
  } catch {
    window.studioVnc.reply(id, 'close')
    reset()
  }
})
