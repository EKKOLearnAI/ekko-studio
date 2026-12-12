import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref } from 'vue'
import { useRemoteControlStore } from './remote-control'
import { onAuthInvalidated } from '@/api/auth-invalidation'
import { desktopBridge } from '@/utils/desktop-bridge'
import {
  cloudViewerKey, forgetCloudKey, getCloudEntitlements, getWebsiteDisplay, removeWebsiteDisplay, startWebsiteSignIn, validDisplayKey,
  viewerStorageKey, websiteAccountUrl, type CloudEntitlements, type WebsiteSignIn,
} from '@/api/studio/website-account'

function storedViewer() {
  try {
    const value = localStorage.getItem(cloudViewerKey()) || localStorage.getItem(viewerStorageKey)
    return validDisplayKey(value) ? value : ''
  } catch { return '' }
}

export const useWebsiteAccountStore = defineStore('website-account', () => {
  const remote = useRemoteControlStore()
  const viewer = ref(storedViewer())
  const pending = ref<WebsiteSignIn | null>(null)
  const label = ref('')
  const cloud = ref(false)
  const entitlements = ref<CloudEntitlements | null>(null)
  const entitlementsFailed = ref(false)
  const starting = ref(false)
  const failed = ref(false)
  const href = computed(() => pending.value
    ? 'https://ekkostudio.xyz/#studio-login=' + (pending.value.cloud ? 'cloud.' : '') + pending.value.approval
    : websiteAccountUrl)
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let checking = false
  let owner = cloudViewerKey()

  function reset() {
    remote.reset()
    revision++
    clearTimeout(timer)
    checking = false
    pending.value = null
    cloud.value = false
    entitlements.value = null
    entitlementsFailed.value = false
    label.value = ''
    viewer.value = ''
    failed.value = false
  }

  function forget() {
    const key = pending.value?.viewer || viewer.value
    reset()
    try {
      if (key) forgetCloudKey(key)
      for (const name of [viewerStorageKey, cloudViewerKey()]) {
        if (localStorage.getItem(name) === key) localStorage.removeItem(name)
      }
    } catch { /* Storage may be disabled. */ }
    return key
  }

  function disconnect() {
    const key = forget()
    if (key) void removeWebsiteDisplay(key).catch(() => { /* The private key has already been discarded. */ })
  }

  async function refresh() {
    const key = pending.value?.viewer || viewer.value
    if (!key || checking) return
    const current = revision
    checking = true
    let loadingEntitlements = false
    clearTimeout(timer)
    try {
      const display = await getWebsiteDisplay(key)
      if (current !== revision) return
      failed.value = false
      if (display.status === 'active') {
        if (pending.value) {
          if (pending.value.cloud !== display.cloud) return disconnect()
          localStorage.setItem(display.cloud ? cloudViewerKey() : viewerStorageKey, key)
          viewer.value = key
          pending.value = null
        }
        cloud.value = display.cloud
        label.value = display.label
        if (display.cloud) {
          loadingEntitlements = true
          const access = await getCloudEntitlements()
          if (current !== revision) return
          entitlements.value = access
          entitlementsFailed.value = false
        }
      } else if (display.status === 'expired' || !pending.value) {
        forget()
      }
    } catch (err) {
      if (current === revision) {
        if (err instanceof Error && err.message === 'cloud_login_required') forget()
        else {
          entitlements.value = null
          entitlementsFailed.value = loadingEntitlements
          failed.value = !loadingEntitlements
        }
      }
    } finally {
      if (current === revision) {
        checking = false
        if (pending.value) {
          if (Date.now() >= pending.value.expiresAt) forget()
          else timer = setTimeout(refresh, failed.value ? 6000 : 3000)
        }
      }
    }
  }

  async function signIn() {
    if (starting.value || pending.value || viewer.value) return
    starting.value = true
    failed.value = false
    const current = ++revision
    const desktop = desktopBridge()
    // Reserve a browser tab during the click so popup blockers don't eat the
    // asynchronous navigation. Desktop opens the same URL in the system browser.
    const tab = desktop?.isDesktop ? null : window.open('about:blank', '_blank')
    if (tab) tab.opener = null
    try {
      const request = await startWebsiteSignIn(!desktop?.remoteMode)
      if (current !== revision) {
        tab?.close()
        forgetCloudKey(request.viewer)
        return
      }
      pending.value = request
      timer = setTimeout(refresh, 3000)
      if (desktop?.openExternalUrl) await desktop.openExternalUrl(href.value)
      else if (tab && !tab.closed) tab.location.replace(href.value)
      // The code is also a link, so a blocked popup can be opened manually.
    } catch {
      tab?.close()
      if (current === revision) failed.value = true
    } finally {
      starting.value = false
    }
  }

  function syncAccount() {
    const key = storedViewer()
    const scope = cloudViewerKey()
    if (viewer.value === key && scope === owner) return
    if (pending.value) forgetCloudKey(pending.value.viewer)
    reset()
    owner = scope
    viewer.value = key
    void refresh()
  }
  function syncStorage(event: StorageEvent) {
    if (!event.key || [viewerStorageKey, cloudViewerKey(), 'hermes_api_key', 'hermes_server_url'].includes(event.key)) syncAccount()
  }
  const unsubscribe = onAuthInvalidated(syncAccount)
  window.addEventListener('storage', syncStorage)
  onScopeDispose(() => {
    unsubscribe()
    reset()
    window.removeEventListener('storage', syncStorage)
  })
  return { label, cloud, entitlements, entitlementsFailed, starting, failed, pending,
    hasViewer: computed(() => !!viewer.value), href, signIn, refresh, disconnect }
})
