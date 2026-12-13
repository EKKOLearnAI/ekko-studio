import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch } from 'vue'
import { defineStore } from 'pinia'
import { onAuthInvalidated } from '@/api/auth-invalidation'
import { getStoredUserId } from '@/api/client'
import { CloudChatChannel, type ChatCommand, type WorkspaceInfo } from '@/api/studio/cloud-chat'
import { desktopBridge } from '@/utils/desktop-bridge'
import { uiLocale } from '@/i18n/locale-state'
import { cloudViewerPrefix, getCloudAccess, resetCloudAccess, viewerStorageKey } from '@/api/studio/website-account'
import {
  connectDevice, createRemoteSocket, listDevices, pairDevice, readCloudPairing, relayRequest, removeDevice,
  type CloudDevice, type RemoteRequest,
} from '@/api/studio/remote-control'

function explain(error: unknown) {
  switch (error instanceof Error ? error.message : '') {
    case 'cloud_login_required': return 'sidebar.remoteLogin'
    case 'cloud_subscription_required': return 'connections.app.accessFailures.cloudSubscriptionRequired'
    case 'app_access_expired': return 'connections.app.accessFailures.appAccessExpired'
    case 'invalid_or_expired_preconnection': return 'sidebar.remoteInvalid'
    case 'remote_replaced': return 'remoteDevices.replaced'
    case 'remote_incompatible': return 'remoteDevices.incompatible'
    default: return 'sidebar.remoteFailed'
  }
}

function createConnection(mounted: (id: string) => void, failed: (id: string) => void) {
  const state = ref<'idle' | 'pairing' | 'connecting' | 'connected' | 'reconnecting'>('idle')
  const target = shallowRef<CloudDevice>()
  const error = ref('')
  const profiles = ref<string[]>([])
  const account = ref<Pick<WorkspaceInfo, 'userId' | 'username' | 'files' | 'mediaLimit' | 'terminal' | 'globalAgent'> | null>(null)
  const entering = ref(false)
  const host = desktopBridge()?.cloudWorkspace
  let workspace: { id: string; info: WorkspaceInfo; mounted: boolean } | undefined
  let channel: CloudChatChannel | undefined
  let connectedDevice: CloudDevice | undefined
  let reconnect: (() => void) | undefined
  let expiresAt = 0
  let socket: ReturnType<typeof createRemoteSocket> | undefined
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function leave() {
    const previous = workspace
    workspace = undefined
    entering.value = false
    channel?.close()
    channel = undefined
    if (previous) host?.update(previous.id, null)
  }

  function receive(id: string, command: ChatCommand) {
    if (id !== workspace?.id) return
    if (command.type === 'ready') channel?.sync()
    else if (state.value === 'connected') void channel?.command(command)
  }

  async function attach() {
    const view = workspace
    const transport = socket
    if (!host || !view || !transport || !connectedDevice || account.value?.userId !== view.info.userId
      || connectedDevice.connectionId !== view.info.connectionId || connectedDevice.machineId !== view.info.machineId
      || getStoredUserId() !== view.info.localUserId || !profiles.value.includes(view.info.profile)) {
      throw new Error('remote_incompatible')
    }
    const current = () => workspace === view && socket === transport && expiresAt > Date.now()
    Object.assign(view.info, account.value)
    const chat = channel = new CloudChatChannel(transport, view.info, current,
      update => host.update(view.id, update), () => reconnect?.())
    await chat.open()
    if (!current()) return
    if (view.mounted) chat.sync()
    else {
      await host.open(view.id, view.info)
      if (!current()) return
      view.mounted = true
      entering.value = false
      mounted(view.info.connectionId)
    }
  }

  async function enter(profile: string) {
    const localUserId = getStoredUserId()
    if (workspace || !host || !connectedDevice || !localUserId || !account.value ||
      state.value !== 'connected' || !profiles.value.includes(profile)) {
      error.value = 'remoteDevices.incompatible'
      return
    }
    const { machineId, connectionId, name } = connectedDevice
    const info = { machineId, connectionId, name, profile, localUserId, ...account.value,
      dark: document.documentElement.classList.contains('dark'), locale: uiLocale.value }
    const view = workspace = { id: crypto.randomUUID(), info, mounted: false }
    error.value = ''
    entering.value = true
    try { await attach() }
    catch (cause) {
      if (workspace !== view) return
      leave()
      error.value = explain(cause)
      failed(view.info.connectionId)
    }
  }

  function closeSocket() {
    clearTimeout(timer)
    if (workspace?.mounted) host?.update(workspace.id, { type: 'offline' })
    else leave()
    channel?.close()
    channel = undefined
    account.value = null
    connectedDevice = undefined
    reconnect = undefined
    socket?.removeAllListeners()
    socket?.disconnect()
    socket = undefined
    expiresAt = 0
    profiles.value = []
  }

  function stop(reason = '') {
    revision++
    leave()
    closeSocket()
    state.value = 'idle'
    target.value = undefined
    error.value = reason
  }

  async function request<T>(machineId: string, path: string, options?: RemoteRequest) {
    const transport = socket
    if (!transport || state.value !== 'connected' || machineId !== target.value?.machineId || expiresAt <= Date.now()) {
      throw new Error('remote_unavailable')
    }
    const result = await relayRequest<T>(transport, path, options)
    if (transport !== socket) throw new Error('remote_unavailable')
    return result
  }

  async function connect(device: CloudDevice, attempt = 0) {
    if (!attempt) leave()
    const current = ++revision
    closeSocket()
    state.value = attempt ? 'reconnecting' : 'connecting'
    target.value = device
    error.value = ''
    const fail = (err?: unknown) => {
      if (current !== revision) return
      stop(explain(err))
      failed(device.connectionId)
    }
    const retry = () => {
      if (current !== revision) return
      if (attempt >= 5) return fail()
      revision++
      closeSocket()
      state.value = 'reconnecting'
      timer = setTimeout(() => void connect(device, attempt + 1), 1000 * 2 ** attempt)
    }
    reconnect = retry
    try {
      const grant = await connectDevice(device)
      if (current !== revision) return
      expiresAt = grant.expiresAt
      const transport = socket = createRemoteSocket(device.machineId, grant.ticket)
      let renewing = false
      const schedule = () => {
        clearTimeout(timer)
        timer = setTimeout(renew, Math.max(1000, expiresAt - Date.now() - 90000))
      }
      async function renew() {
        if (current !== revision || renewing) return
        renewing = true
        try {
          const token = await getCloudAccess(true)
          if (current !== revision) return
          const result = await transport.timeout(40000).emitWithAck('studio.renew', { token })
          if (current !== revision) return
          if (!result?.ok || !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) return retry()
          expiresAt = result.expiresAt
          schedule()
        } catch (err) {
          if (explain(err) === 'sidebar.remoteLogin') fail(err)
          else retry()
        } finally { renewing = false }
      }
      timer = setTimeout(retry, 40000)
      transport.on('connect_error', retry).on('disconnect', retry)
        .on('relay.auth.refresh_required', renew)
        .on('relay.access.revoked', e => e?.reason === 'token_expired' ? retry() : fail())
        .on('relay.connection.deleted', fail).on('relay.replaced', () => fail(new Error('remote_replaced')))
        .on('relay.host.status', e => { if (e?.connected === false) retry() })
      transport.once('relay.ready', async ready => {
        if (current !== revision) return
        if (ready?.machineId !== target.value?.machineId || (ready.connectionId && ready.connectionId !== device.connectionId)) return fail()
        if (!ready.hostConnected) return retry()
        try {
          const result = await relayRequest<{
            profiles: { name: string }[]
            workspace?: { version: number; userId: number; username: string; files?: boolean; terminal?: boolean; globalAgent?: boolean }
          }>(transport, '/api/app/profiles?workspace=chat')
          if (current !== revision) return
          if (!Array.isArray(result?.profiles) || Date.now() >= expiresAt) return fail()
          profiles.value = result.profiles.map(p => p.name).filter(name => typeof name === 'string' && name.trim())
          const user = result.workspace
          if (user?.version === 1 && Number.isSafeInteger(user.userId) && user.userId > 0
            && typeof user.username === 'string' && user.username.trim() && ready.connectionId === device.connectionId
            && Array.isArray(ready.capabilities) && ready.capabilities.includes('socket.chat-run') && profiles.value.length) {
            const mb = Number(ready.limits?.mediaMaxMegabytes)
            account.value = { userId: user.userId, username: user.username, files: user.files === true,
              terminal: user.terminal === true, globalAgent: user.globalAgent === true && ready.capabilities.includes('socket.global-agent'),
              mediaLimit: (Number.isSafeInteger(mb) && mb > 0 ? Math.min(mb, 200) : 30) * 1024 * 1024 }
          } else {
            error.value = 'remoteDevices.incompatible'
            if (workspace) return fail(new Error('remote_incompatible'))
          }
          connectedDevice = device
          state.value = 'connected'
          attempt = 0
          schedule()
          if (workspace) await attach()
        } catch (err) { fail(err) }
      })
      transport.connect()
    } catch (err) {
      if (err instanceof TypeError || (err instanceof Error && ['TimeoutError', 'studio_remote_unavailable'].includes(err.message))) retry()
      else fail(err)
    }
  }

  return { state, target, profiles, account, entering, error, connect, enter, leave, stop, request, receive,
    viewId: () => workspace?.id, profile: () => workspace?.info.profile }
}

export const useRemoteControlStore = defineStore('studio-remote-control', () => {
  const host = desktopBridge()?.cloudWorkspace
  const picker = ref(false)
  const devices = ref<CloudDevice[]>([])
  const loading = ref(false)
  let listVersion = 0
  type Connection = ReturnType<typeof createConnection>
  // A pairing has one controller grant. Keep mounted connections alive while
  // the picker negotiates the next one, and reuse an existing grant on reopen.
  const windows = shallowReactive(new Map<string, Connection>())
  const windowErrors = shallowReactive(new Map<string, string>())
  const current = shallowRef(makeConnection())

  function makeConnection(): Connection {
    const owner = createConnection(id => {
      if (owner !== current.value) return
      windows.set(id, owner)
      current.value = makeConnection()
      picker.value = false
    }, id => {
      if (windows.get(id) === owner) {
        // Keep background failures visible on the right device after the next
        // list refresh, without interrupting a different connection attempt.
        windows.delete(id)
        windowErrors.set(id, owner.error.value)
      } else if (owner === current.value && owner.error.value === 'sidebar.remoteLogin') {
        devices.value = []
      }
    })
    return owner
  }

  function closeWindow(id: string) {
    const active = windows.get(id)
    if (!active) return
    windows.delete(id)
    active.stop()
  }

  function stop() {
    current.value.stop()
    if (loading.value) {
      listVersion++
      loading.value = false
    }
  }

  watch(picker, show => { if (!show) stop() }, { flush: 'sync' })

  async function refresh() {
    const version = ++listVersion
    loading.value = true
    current.value.error.value = ''
    try {
      const list = await listDevices()
      if (version !== listVersion) return
      const removed = (device?: CloudDevice) => device && !list.some(d =>
        d.machineId === device.machineId && d.connectionId === device.connectionId)
      for (const [id, active] of windows) {
        if (removed(active.target.value)) closeWindow(id)
      }
      for (const id of windowErrors.keys()) {
        if (!list.some(device => device.connectionId === id)) windowErrors.delete(id)
      }
      const owner = current.value
      if (removed(owner.target.value)) owner.stop()
      if (owner.state.value === 'connected' && !owner.account.value) owner.error.value = 'remoteDevices.incompatible'
      devices.value = list
    } catch (err) {
      if (version !== listVersion) return
      if (explain(err) === 'sidebar.remoteLogin') reset()
      current.value.error.value = explain(err)
    } finally {
      if (version === listVersion) loading.value = false
    }
  }

  async function remove(device: CloudDevice) {
    const version = ++listVersion
    loading.value = true
    try {
      await removeDevice(device.connectionId)
      closeWindow(device.connectionId)
      if (current.value.target.value?.connectionId === device.connectionId) current.value.stop()
      if (version === listVersion) await refresh()
    } catch (err) {
      if (version === listVersion) current.value.error.value = explain(err)
    } finally {
      if (version === listVersion) loading.value = false
    }
  }

  async function connect(device: CloudDevice) {
    const id = windows.get(device.connectionId)?.viewId()
    if (id) {
      host?.focus(id)
      picker.value = false
      return
    }
    windowErrors.delete(device.connectionId)
    await current.value.connect(device)
  }

  async function start(text: string) {
    const pairing = readCloudPairing(text)
    if (!pairing) { current.value.error.value = 'sidebar.remoteInvalid'; return }
    stop()
    const owner = current.value = makeConnection()
    owner.state.value = 'pairing'
    const pending = () => current.value === owner && owner.state.value === 'pairing'
    try {
      const id = await pairDevice(pairing)
      if (!pending()) return
      await refresh()
      if (!pending()) return
      const device = devices.value.find(d => d.connectionId === id && d.machineId === pairing.machineId)
      if (device) await connect(device)
      else owner.stop(owner.error.value || 'sidebar.remoteFailed')
    } catch (err) { if (pending()) owner.stop(explain(err)) }
  }

  const unsubscribeView = host?.onCommand((id, command) => {
    // ready can arrive before open() resolves. A late close from an old view
    // must never tear down a newer window for the same device.
    const owner = current.value.viewId() === id ? current.value
      : [...windows.values()].find(active => active.viewId() === id)
    if (!owner) return
    if (command.type === 'closed') {
      if (owner === current.value) owner.stop()
      else closeWindow(owner.target.value!.connectionId)
    } else if (command.type === 'devices') picker.value = true
    else owner.receive(id, command)
  })

  function reset() {
    for (const id of windows.keys()) closeWindow(id)
    windowErrors.clear()
    stop()
    devices.value = []
    picker.value = false
    resetCloudAccess()
  }
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key.startsWith(cloudViewerPrefix) || [viewerStorageKey, 'hermes_api_key', 'hermes_server_url'].includes(e.key)) reset()
  }
  const unsubscribe = onAuthInvalidated(reset)
  window.addEventListener('pagehide', reset)
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => {
    reset()
    unsubscribeView?.()
    unsubscribe()
    window.removeEventListener('pagehide', reset)
    window.removeEventListener('storage', onStorage)
  })
  return {
    picker, reset, devices, loading, refresh, start, connect, remove, stop, closeWindow,
    windowError: (id: string) => windowErrors.get(id),
    windowProfile: (id: string) => windows.get(id)?.profile(),
    windowState: (id: string) => windows.get(id)?.state.value,
    state: computed(() => current.value.state.value), target: computed(() => current.value.target.value?.machineId || ''),
    error: computed(() => current.value.error.value),
    profiles: computed(() => current.value.profiles.value), account: computed(() => current.value.account.value),
    entering: computed(() => current.value.entering.value),
    enter: (profile: string) => current.value.enter(profile),
    leave: () => current.value.leave(),
    request: <T>(machineId: string, path: string, options?: RemoteRequest) => {
      const owner = [...windows.values()].find(active => active.target.value?.machineId === machineId) ?? current.value
      return owner.request<T>(machineId, path, options)
    },
  }
})
