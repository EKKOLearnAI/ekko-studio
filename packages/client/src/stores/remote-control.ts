import { onScopeDispose, ref } from 'vue'
import { defineStore } from 'pinia'
import { onAuthInvalidated } from '@/api/auth-invalidation'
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
    default: return 'sidebar.remoteFailed'
  }
}

export const useRemoteControlStore = defineStore('studio-remote-control', () => {
  const state = ref<'idle' | 'pairing' | 'connecting' | 'connected' | 'reconnecting'>('idle')
  const target = ref('')
  const devices = ref<CloudDevice[]>([])
  const loading = ref(false)
  const error = ref('')
  const profiles = ref<string[]>([])
  let expiresAt = 0
  let socket: ReturnType<typeof createRemoteSocket> | undefined
  let revision = 0
  let listVersion = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function closeSocket() {
    clearTimeout(timer)
    socket?.removeAllListeners()
    socket?.disconnect()
    socket = undefined
    expiresAt = 0
    profiles.value = []
  }

  function stop(reason = '') {
    revision++
    closeSocket()
    state.value = 'idle'
    target.value = ''
    error.value = reason
  }

  function reset() {
    stop()
    resetCloudAccess()
    listVersion++
    devices.value = []
    loading.value = false
  }

  async function refresh() {
    const version = ++listVersion
    loading.value = true
    error.value = ''
    try {
      const list = await listDevices()
      if (version === listVersion) devices.value = list
    } catch (err) {
      if (version !== listVersion) return
      if (explain(err) === 'sidebar.remoteLogin') reset()
      error.value = explain(err)
    } finally {
      if (version === listVersion) loading.value = false
    }
  }

  async function remove(device: CloudDevice) {
    if (target.value === device.machineId) stop()
    const version = ++listVersion
    loading.value = true
    try {
      await removeDevice(device.connectionId)
      if (version === listVersion) await refresh()
    } catch (err) {
      if (version === listVersion) error.value = explain(err)
    } finally {
      if (version === listVersion) loading.value = false
    }
  }

  async function request<T>(machineId: string, path: string, options?: RemoteRequest) {
    const transport = socket
    if (!transport || state.value !== 'connected' || machineId !== target.value || expiresAt <= Date.now()) {
      throw new Error('remote_unavailable')
    }
    const result = await relayRequest<T>(transport, path, options)
    if (transport !== socket) throw new Error('remote_unavailable')
    return result
  }

  async function connect(device: CloudDevice, attempt = 0) {
    const current = ++revision
    closeSocket()
    state.value = attempt ? 'reconnecting' : 'connecting'
    target.value = device.machineId
    error.value = ''
    const fail = (err?: unknown) => {
      if (current !== revision) return
      stop(explain(err))
      if (explain(err) === 'sidebar.remoteLogin') devices.value = []
    }
    const retry = () => {
      if (current !== revision) return
      if (attempt >= 5) return fail()
      revision++
      closeSocket()
      state.value = 'reconnecting'
      timer = setTimeout(() => void connect(device, attempt + 1), 1000 * 2 ** attempt)
    }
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
        .on('relay.connection.deleted', fail).on('relay.replaced', fail)
        .on('relay.host.status', e => { if (e?.connected === false) retry() })
      transport.once('relay.ready', async ready => {
        if (current !== revision) return
        if (ready?.machineId !== target.value) return fail()
        if (!ready.hostConnected) return retry()
        try {
          const result = await relayRequest<{ profiles: { name: string }[] }>(transport, '/api/app/profiles')
          if (current !== revision) return
          if (!Array.isArray(result?.profiles) || Date.now() >= expiresAt) return fail()
          profiles.value = result.profiles.map(p => p.name).filter(Boolean)
          state.value = 'connected'
          attempt = 0
          schedule()
        } catch (err) { fail(err) }
      })
      transport.connect()
    } catch (err) {
      if (err instanceof TypeError || (err instanceof Error && ['TimeoutError', 'studio_remote_unavailable'].includes(err.message))) retry()
      else fail(err)
    }
  }

  async function start(text: string) {
    const pairing = readCloudPairing(text)
    if (!pairing) { error.value = 'sidebar.remoteInvalid'; return }
    stop()
    const current = revision
    state.value = 'pairing'
    target.value = pairing.machineId
    try {
      const id = await pairDevice(pairing)
      if (current !== revision) return
      await refresh()
      if (current !== revision) return
      const device = devices.value.find(d => d.connectionId === id && d.machineId === pairing.machineId)
      if (device) await connect(device)
      else stop(error.value || 'sidebar.remoteFailed')
    } catch (err) { if (current === revision) stop(explain(err)) }
  }

  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key.startsWith(cloudViewerPrefix) || [viewerStorageKey, 'hermes_api_key', 'hermes_server_url'].includes(e.key)) reset()
  }
  const unsubscribe = onAuthInvalidated(reset)
  window.addEventListener('pagehide', reset)
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => {
    reset()
    unsubscribe()
    window.removeEventListener('pagehide', reset)
    window.removeEventListener('storage', onStorage)
  })
  return { state, target, devices, loading, profiles, error, refresh, start, connect, remove, stop, reset, request }
})
