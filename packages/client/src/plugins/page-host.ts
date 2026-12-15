import { computed, inject, onBeforeUnmount, provide, ref, watch, type Ref, type InjectionKey } from 'vue'
import { onAuthInvalidated } from '@/api/auth-invalidation'
import { getStoredUserId } from '@/api/client'
import { pluginRequest } from '@/api/studio/plugins'
import type { PluginPage, PageScriptInfo } from '../../../plugin-sdk/src/page-script'
import { PageNodes } from './page-nodes'
import { startTrusted } from './trusted-page'

/** Private and embedded session surfaces retain their native display policy even at a copied chat URL. */
export function supportsPageSession(session: { id: string; source?: string }) {
  return !/^person-(main|task)-/.test(session.id) && !['global_agent', 'group_chat', 'workflow'].includes(session.source || '')
}

export interface PageScope { page: PluginPage; profile: string; sessionId: string; route: string }
const scopeKey: InjectionKey<() => PageScope | null> = Symbol('Studio plugin page')
export const providePageScripts = (scope: () => PageScope | null) => provide(scopeKey, scope)

/** Release the previous scope synchronously, then bind the new rendered message root. */
export function usePageScriptRoot(page: PluginPage, root: Readonly<Ref<HTMLElement | null>>) {
  const scope = inject(scopeKey, null)
  if (!scope) return
  const identity = computed(() => {
    const value = scope()
    return value && value.page === page ? JSON.stringify(value) : ''
  })
  let release: (() => void) | undefined
  const generation = ref(0)
  watch([root, identity], () => { release?.(); release = undefined; generation.value++ }, { flush: 'sync' })
  const bind = () => {
    const el = root.value, value = scope()
    if (!el || !identity.value || !value || release) return
    release = bindPageScripts(el, value)
  }
  watch(generation, bind, { flush: 'post', immediate: true })
  onBeforeUnmount(() => { release?.(); release = undefined })
}

function bindPageScripts(root: HTMLElement, scope: PageScope) {
  const { profile, page, sessionId } = scope
  const user = getStoredUserId()
  if (!user) return () => {}
  const lifetime = new AbortController()
  const { signal } = lifetime
  let nodes: PageNodes | undefined
  let discovery: AbortController | undefined
  let timer: number | undefined
  const running = new Map<string, { instance: string; controller: AbortController }>()
  const failed = new Map<string, string>()

  function stop(id: string) {
    const record = running.get(id)
    running.delete(id)
    record?.controller.abort()
    if (!running.size) {
      nodes?.close()
      nodes = undefined
      clearTimeout(timer)
    }
  }

  function clear() {
    discovery?.abort()
    clearTimeout(timer)
    for (const id of running.keys()) stop(id)
  }

  async function launch(info: PageScriptInfo) {
    const controller = new AbortController()
    running.set(info.id, { controller, instance: info.instance })
    function fail() {
      if (controller.signal.aborted) return
      failed.set(info.id, info.instance)
      stop(info.id)
      console.warn('Studio page script stopped:', info.id)
    }
    const stopDownload = () => { if (!controller.signal.aborted) stop(info.id) }
    const deadline = window.setTimeout(stopDownload, 12000)
    try {
      const bundle = await pluginRequest<PageScriptInfo & { source: string }>(profile,
        '/' + encodeURIComponent(info.id) + '/page-bundle', { page, instance: info.instance }, 'POST', controller.signal)
      if (controller.signal.aborted) return
      if (bundle.instance !== info.instance || bundle.page !== page || bundle.id !== info.id
        || getStoredUserId() !== user || !root.isConnected) { fail(); return }
      nodes ??= new PageNodes(root, page)
      startTrusted(nodes, info, bundle.source, sessionId, controller.signal, fail)
    } catch { stopDownload() }
    finally { clearTimeout(deadline) }
  }

  async function refresh() {
    discovery?.abort()
    clearTimeout(timer)
    if (signal.aborted || document.hidden || getStoredUserId() !== user) { clear(); return }
    const request = discovery = new AbortController()
    const deadline = window.setTimeout(() => {
      if (request === discovery && !request.signal.aborted) clear()
    }, 12000)
    try {
      const { scripts } = await pluginRequest<{ scripts: PageScriptInfo[] }>(profile, '/page-scripts?page=' + page, undefined, 'GET', request.signal)
      if (request.signal.aborted) return
      const active = new Map(scripts.filter(item => item.page === page).map(item => [item.id, item]))
      for (const [id, record] of running) if (active.get(id)?.instance !== record.instance) stop(id)
      for (const [id, instance] of failed) if (active.get(id)?.instance !== instance) failed.delete(id)
      for (const info of active.values()) if (!running.has(info.id) && !failed.has(info.id)) void launch(info)
      // Also detect remote disable/reload in standalone windows without plugin notifications.
      if (running.size) timer = window.setTimeout(refresh, 8000)
    } catch { if (!request.signal.aborted) clear() }
    finally { clearTimeout(deadline) }
  }

  function dispose() {
    lifetime.abort()
    releaseAuth()
    clear()
  }
  const releaseAuth = onAuthInvalidated(dispose)
  window.addEventListener('storage', event => {
    if (event.key === 'hermes_api_key' || event.key === 'hermes_server_url' || event.key === null) dispose()
  }, { signal })
  window.addEventListener('studio.plugins.changed', refresh, { signal })
  window.addEventListener('online', refresh, { signal })
  document.addEventListener('visibilitychange', refresh, { signal })
  void refresh()
  return dispose
}
