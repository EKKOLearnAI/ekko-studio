import type { PageSnapshot, PageScriptInfo, TrustedPageModule } from '../../../plugin-sdk/src/page-script'
import type { PageNodes } from './page-nodes'

/** A same-origin execution realm for enabled, installed page modules. DOM authority is unrestricted. */
export function startTrusted(nodes: PageNodes, info: PageScriptInfo, source: string, sessionId: string, signal: AbortSignal, fail: () => void) {
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.title = info.id
  const owned = new Set<Node>()
  const listeners = new Set<(snapshot: PageSnapshot) => void>()
  let latest: PageSnapshot | undefined
  let dispose: void | (() => void)
  let unsubscribe: (() => void) | undefined
  function publish(snapshot: PageSnapshot) {
    latest = snapshot
    try { for (const listener of listeners) listener(snapshot) } catch { fail() }
  }
  const sourceUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  const bootstrap = 'import * as plugin from ' + JSON.stringify(sourceUrl) + '; window.studioMount(plugin.mountPage)'
  const bootstrapUrl = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }))
  const deadline = window.setTimeout(fail, 5000)
  signal.addEventListener('abort', () => {
    clearTimeout(deadline)
    unsubscribe?.(); listeners.clear()
    try { dispose?.() } catch { /* Always release host-owned resources. */ }
    for (const node of owned) node.parentNode?.removeChild(node)
    owned.clear(); frame.remove()
    URL.revokeObjectURL(bootstrapUrl); URL.revokeObjectURL(sourceUrl)
  }, { once: true })
  document.body.append(frame)
  const realm = frame.contentWindow as (Window & { studioMount: (mount: TrustedPageModule['mountPage']) => void }) | null
  if (!realm) { fail(); return }
  realm.studioMount = mount => {
    if (signal.aborted) return
    try {
      const result = mount(nodes.root, {
        page: info.page, sessionId, signal,
        own(node) { if (signal.aborted) node.parentNode?.removeChild(node); else owned.add(node); return node },
        subscribe(listener) {
          if (signal.aborted) return () => {}
          listeners.add(listener)
          unsubscribe ??= nodes.subscribe(info.id, info.targets, publish)
          if (latest) listener(latest)
          return () => {
            listeners.delete(listener)
            if (!listeners.size) { unsubscribe?.(); unsubscribe = undefined; latest = undefined }
          }
        },
      })
      if (result !== undefined && typeof result !== 'function') throw new Error('Invalid page disposer')
      if (signal.aborted) result?.()
      else dispose = result
      clearTimeout(deadline)
    } catch { fail() }
  }
  realm.addEventListener('error', fail, { signal })
  realm.addEventListener('unhandledrejection', fail, { signal })
  const script = realm.document.createElement('script')
  script.type = 'module'
  script.onerror = fail
  script.src = bootstrapUrl
  realm.document.head.append(script)
}
