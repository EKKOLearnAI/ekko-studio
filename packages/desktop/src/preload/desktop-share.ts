import type { VncState } from '../main/desktop-vnc'
import { contextBridge, ipcRenderer as ipc } from 'electron'
import type { LoginState } from '../main/desktop-rdp'
import type { shareLabels } from '../main/desktop-share-messages'

type Settings = { host: boolean; labels: ReturnType<typeof shareLabels>; name: string; ip: string; locale: string }
const byId = (id: string) => document.getElementById(id)!
let interactive = false
let ended = false
let generation = 0

type Viewer = (id: string, data?: Uint8Array) => void
let viewer: Viewer | undefined
let offered = false
let vncId = ''
// Only the packaged file can subscribe. The endpoint and the Studio token
// always remain in the main process.
contextBridge.exposeInMainWorld('studioVnc', {
  subscribe(callback: Viewer) {
    if (viewer || typeof callback !== 'function') return
    viewer = callback
    if (offered && !ended) ipc.send('share:vnc-start')
  },
  reply(id: string, data: unknown) {
    if (id && id === vncId && !ended) ipc.send('share:vnc-reply', id, data)
  },
})

ipc.once('share:init', (_, { host, labels, name, ip, locale }: Settings) => {
  document.documentElement.lang = locale
  document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr'
  const title = document.querySelector('strong')!
  const detail = document.querySelector('small')!
  const status = document.querySelector('p')!
  const canvas = document.querySelector('canvas')!
  const mode = byId('mode')
  document.body.classList.toggle('host', host)
  document.querySelector('main')!.hidden = host
  title.textContent = name
  detail.textContent = ip
  mode.textContent = host ? labels.sharing : labels.waiting
  status.textContent = labels.waiting
  byId('stop').textContent = labels.stop
  byId('stop').onclick = () => ipc.send('share:stop')
  byId('full').hidden = host
  byId('full').textContent = labels.full
  byId('full').onclick = () => { ipc.send('share:full'); canvas.focus() }
  ipc.on('share:mode', (_, enabled: boolean) => {
    interactive = enabled
    const title = enabled ? labels.control : labels.view
    if (host) detail.textContent = ip + ' · ' + title
    else mode.textContent = title
  })
  const login = byId('login') as HTMLButtonElement
  login.textContent = labels.signIn
  login.onclick = () => { login.disabled = true; ipc.send('share:login') }
  const resetInput = host ? () => {} : setupControls(canvas)
  let paused = false
  ipc.on('share:login', (_, state: LoginState) => {
    if (!paused) generation++
    paused = true
    interactive = false
    resetInput()
    canvas.width = 0
    canvas.hidden = true
    detail.textContent = ip
    mode.textContent = state === 'rdp' ? labels.native : labels.locked
    status.hidden = false
    status.textContent = labels[state === 'locked' ? 'lockHint' : state]
    login.hidden = host || state === 'rdp'
    login.disabled = state === 'connecting'
    byId('full').hidden = true
  })
  ipc.on('share:resume', () => {
    generation++
    paused = false
    login.hidden = true
    byId('full').hidden = host
    mode.textContent = host ? labels.sharing : labels.waiting
    status.textContent = labels.waiting
  })
  if (host) {
    let session: AbortController | undefined
    ipc.on('share:pause', () => session?.abort())
    ipc.on('share:source', (_, source: { id: string; generation: number }) => {
      session?.abort()
      session = new AbortController()
      const signal = session.signal
      void capture(source.id, source.generation, signal).catch(() => {
        if (!signal.aborted) ipc.send('share:failed', source.generation)
      })
    })
    return
  }
  const retry = byId('vnc') as HTMLButtonElement
  const form = byId('credential') as HTMLFormElement
  form.querySelector('button')!.textContent = labels.vncConnect
  form.querySelector('input')!.setAttribute('aria-label', labels.vncPassword)
  retry.textContent = labels.vncRetry
  retry.onclick = () => { retry.hidden = true; ipc.send('share:vnc-start') }
  ipc.on('share:vnc-ready', (_, windows: boolean) => {
    document.body.classList.toggle('windows-peer', windows)
    offered = true
    if (viewer) ipc.send('share:vnc-start')
  })
  ipc.on('share:vnc-open', (_, id: string) => {
    vncId = id
    viewer?.(id)
  })
  ipc.on('share:vnc-data', (_, { id, data }: { id: string; data: Uint8Array }) => {
    if (id === vncId && !ended) viewer?.(id, data)
  })
  ipc.on('share:vnc-state', (_, state: VncState) => {
    if (ended) return
    vncId = ''
    viewer?.('')
    mode.textContent = 'VNC'
    retry.hidden = state !== 'vncFailed'
    status.textContent = state === 'vncActive' ? labels.vncPassword : state === 'vncFailed' ? labels.vncFailed : labels.waiting
  })
  let render = Promise.resolve()
  let frames = 0, last = performance.now()
  const ctx = canvas.getContext('2d', { alpha: false })!
  ipc.on('share:image', (_, { data, generation: attempt }: { data: Uint8Array; generation: number }) => {
    render = render.then(async () => {
      if (ended || paused || attempt !== generation) return
      const image = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }))
      try {
        if (ended || paused || attempt !== generation || image.width > 1280 || image.height > 720) return
        if (canvas.width !== image.width || canvas.height !== image.height) {
          canvas.width = image.width
          canvas.height = image.height
        }
        ctx.drawImage(image, 0, 0)
        if (canvas.hidden) {
          status.hidden = true
          canvas.hidden = false
          canvas.focus()
        }
        frames++
        const now = performance.now()
        if (now - last > 1000) {
          detail.textContent = ip + ' · ' + image.width + ' × ' + image.height + ' · ' + Math.round(frames * 1000 / (now - last)) + ' fps'
          last = now
          frames = 0
        }
      } finally { image.close(); ipc.send('share:ack', attempt) }
    }).catch(() => { if (generation === attempt) ipc.send('share:stop') })
  })
  ipc.once('share:ended', (_, denied) => {
    ended = true
    vncId = ''
    viewer?.('')
    retry.hidden = true
    login.hidden = true
    interactive = false
    canvas.width = 0
    canvas.hidden = true
    byId('full').hidden = true
    detail.textContent = ip
    mode.textContent = labels.ended
    status.textContent = denied ? labels.denied : labels.ended
    status.hidden = false
  })
})

async function capture(id: string, attempt: number, signal: AbortSignal) {
  // The main process selects only the primary display or the PipeWire picker result.
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = await navigator.mediaDevices.getUserMedia({
    video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: 15 } } as MediaTrackConstraints,
    audio: false,
  })
  const track = video.srcObject.getVideoTracks()[0]
  if (signal.aborted) { track.stop(); return }
  signal.addEventListener('abort', () => track.stop(), { once: true })
  track.onended = () => { if (!signal.aborted) ipc.send('share:failed', attempt) }
  await video.play()
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })!
  let quality = 0.72
  while (!signal.aborted && track.readyState === 'live') {
    const start = performance.now()
    const factor = Math.min(1, 1280 / video.videoWidth, 720 / video.videoHeight)
    const width = Math.round(video.videoWidth * factor), height = Math.round(video.videoHeight * factor)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    context.drawImage(video, 0, 0, width, height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (signal.aborted) return
    if (!blob) throw new Error('Frame unavailable')
    const sent = await ipc.invoke('share:frame', new Uint8Array(await blob.arrayBuffer()), attempt)
    quality = Math.max(0.4, Math.min(0.77, quality + (sent ? 0.01 : -0.08)))
    await new Promise(resolve => setTimeout(resolve, Math.max(0, (sent ? 67 : 100) - (performance.now() - start))))
  }
}

function setupControls(canvas: HTMLCanvasElement) {
  const send = (payload: unknown) => { if (interactive && !ended) ipc.send('share:input', payload, generation) }
  const at = (e: MouseEvent) => {
    const rect = canvas.getBoundingClientRect()
    const clamp = (x: number) => Math.max(0, Math.min(1, x))
    return { x: clamp((e.clientX - rect.x) / rect.width), y: clamp((e.clientY - rect.y) / rect.height) }
  }
  let down: { x: number; y: number } | undefined
  let moved = 0
  canvas.oncontextmenu = e => e.preventDefault()
  canvas.onpointerdown = e => {
    if (!interactive || ![0, 2].includes(e.button)) return
    canvas.focus()
    down = at(e)
    canvas.setPointerCapture(e.pointerId)
  }
  canvas.onpointercancel = () => { down = undefined }
  canvas.onpointerup = e => {
    if (!down) return
    const { x, y } = at(e)
    if (e.button === 0 && Math.hypot(x - down.x, y - down.y) > 0.005) {
      send({ kind: 'drag', x, y, fromX: down.x, fromY: down.y })
    } else send({ kind: 'click', x, y, right: e.button === 2 })
    down = undefined
  }
  canvas.onpointermove = e => {
    if (!down && performance.now() - moved > 55) {
      moved = performance.now()
      send({ kind: 'move', ...at(e) })
    }
  }
  canvas.onwheel = e => {
    e.preventDefault()
    send({ kind: 'wheel', ...at(e), up: e.deltaY < 0 })
  }
  canvas.onkeydown = e => {
    if (!interactive || e.isComposing || ['Shift', 'Control', 'Meta', 'Alt'].includes(e.key)) return
    e.preventDefault()
    if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) return send({ kind: 'text', text: e.key })
    if (!/^(Enter|Escape|Tab| |Backspace|Delete|Arrow(Up|Down|Left|Right)|PageUp|PageDown|Home|End|F[1-9]|F1[0-2]|[A-Za-z0-9])$/.test(e.key)) return
    const mods = [e.ctrlKey && 'ctrl', e.shiftKey && 'shift', e.metaKey && 'cmd', e.altKey && 'alt'].filter(Boolean)
    send({ kind: 'key', key: e.key, mods })
  }
  return () => { down = undefined }
}
