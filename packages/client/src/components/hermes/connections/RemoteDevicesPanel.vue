<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { NAlert, NButton, NCheckbox, NEmpty, NForm, NFormItem, NInput, NModal, NTag, useDialog, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { usePageLoadingTask } from '@/composables/usePageLoading'
import { desktopBridge, type DesktopRemoteDevice, type DesktopRemoteDevicesState, type StudioNetworkState } from '@/utils/desktop-bridge'
import { isStoredSuperAdmin } from '@/api/client'
import { studioDevices, type StudioDeviceRow } from './studio-devices'

const { t } = useI18n()
const dialog = useDialog()
const message = useMessage()
const bridge = desktopBridge()!.remoteDevices!
const state = ref<DesktopRemoteDevicesState | null>(null)
const network = isStoredSuperAdmin() ? desktopBridge()?.studioNetwork : undefined
const net = ref<StudioNetworkState>({ phase: 'off', peers: [] })
const netError = ref('')
type NetworkAction = 'state' | 'start' | 'login' | 'stop'
const netAction = ref<NetworkAction>()
const netBusy = computed(() => !!netAction.value)
const opening = ref(new Set<string>())
const openErrors = ref(new Map<string, string>())
const rows = computed(() => studioDevices(state.value?.devices ?? [], net.value.peers))
const running = computed(() => !['off', 'failed', 'timeout'].includes(net.value.phase))
let revision = 0
let poll: ReturnType<typeof setTimeout> | undefined
const loading = ref(true)
const busy = ref(false)
const showForm = ref(false)
const editing = ref<{ id: string | null; peerId?: string }>()
const form = ref({ name: '', serverUrl: '' })
const loginRow = ref<StudioDeviceRow>()
const remember = ref(false)
const credentials = ref({ username: '', password: '' })
const showLogin = computed(() => !!loginRow.value || remember.value)
const plainHttp = computed(() => {
  if (loginRow.value?.peer) return false
  try { return new URL(loginRow.value?.address || form.value.serverUrl).protocol === 'http:' }
  catch { return false }
})
watch(showForm, visible => {
  if (!visible) {
    credentials.value = { username: '', password: '' }
    remember.value = false
  }
})
const localName = computed(() => state.value?.localName || net.value.self?.name || t('studioNetwork.local'))
const error = ref('')
const formError = ref('')
const disabled = computed(() => loading.value || busy.value)
usePageLoadingTask(() => loading.value)

function errorMessage(cause: unknown): string {
  const code = (cause instanceof Error ? cause.message : String(cause)).match(/REMOTE_DEVICE_([A-Z_]+)/)?.[1]
  const keys: Record<string, string> = {
    INVALID_NAME: 'invalidName', INVALID_URL: 'invalidUrl', DUPLICATE: 'duplicate',
    ACTIVE: 'activeHint', UNREACHABLE: 'unreachable', LIMIT: 'limit',
    UNSUPPORTED_PATH: 'unsupportedPath',
  }
  return t(`remoteDevices.${keys[code || ''] || 'failed'}`)
}

async function load() {
  loading.value = true
  error.value = ''
  try { state.value = await bridge.list() } catch (cause) { error.value = errorMessage(cause) }
  finally { loading.value = false }
}

function scheduleNetworkPoll() {
  if (running.value) poll = setTimeout(() => updateNetwork('state', true), net.value.phase === 'online' ? 10000 : 2000)
}

async function updateNetwork(action: NetworkAction = 'state', silent = false) {
  if (!network) return
  clearTimeout(poll)
  const request = ++revision
  netAction.value = silent ? undefined : action
  try {
    const result = await network[action]()
    if (request !== revision) return
    net.value = result
    netError.value = ''
    if (action === 'state' && !silent) {
      for (const row of rows.value) if (row.peer) openErrors.value.delete(row.key)
    }
  } catch (cause) {
    if (request !== revision) return
    netError.value = t(String(cause).includes('NETWORK_PASSWORD') ? 'studioNetwork.password' : 'studioNetwork.failed')
    // Keep the disconnect action available across transient IPC/auth failures.
    if (action === 'state' && !running.value) net.value = { phase: 'failed', peers: [] }
  } finally {
    if (request === revision) {
      netAction.value = undefined
      scheduleNetworkPoll()
    }
  }
}

function refresh() {
  void load()
  void updateNetwork()
}

function stopNetwork() {
  if (net.value.phase !== 'online') return updateNetwork('stop')
  dialog.create({
    title: t('studioNetwork.stop'), content: t('studioNetwork.stopHint'),
    positiveText: t('studioNetwork.stop'), negativeText: t('common.cancel'),
    onPositiveClick: () => updateNetwork('stop'),
  })
}

async function openWindow(row?: StudioDeviceRow) {
  const key = row?.key ?? 'local'
  if (opening.value.has(key)) return
  opening.value.add(key)
  openErrors.value.delete(key)
  try {
    if (row?.peer && network) await network.open(row.peer.id)
    else if (bridge.open) await bridge.open(row?.saved?.id ?? null)
  } catch (cause) {
    openErrors.value.set(key, row?.peer ? t('remoteDevices.unreachable') : errorMessage(cause))
  } finally { opening.value.delete(key) }
}

function openRename(row?: StudioDeviceRow) {
  loginRow.value = undefined
  editing.value = { id: row?.saved?.id ?? null, peerId: row?.peer?.id }
  form.value = { name: row?.name ?? localName.value, serverUrl: '' }
  formError.value = ''
  showForm.value = true
}

function openAdd() {
  loginRow.value = undefined
  editing.value = undefined
  form.value = { name: '', serverUrl: '' }
  formError.value = ''
  showForm.value = true
}

function openLogin(row: StudioDeviceRow) {
  editing.value = undefined
  loginRow.value = row
  formError.value = ''
  showForm.value = true
}

function hasLogin(row: StudioDeviceRow) {
  return (row.peer ?? row.saved)?.hasLogin
}

function terminalDevice(row: StudioDeviceRow) {
  return row.peer ? 'peer:' + row.peer.id : 'manual:' + row.saved?.id
}

function terminalEnabled(row: StudioDeviceRow) {
  return !!net.value.terminalDevices?.includes(terminalDevice(row))
}

function toggleTerminal(row: StudioDeviceRow) {
  const id = terminalDevice(row)
  const enabled = !terminalEnabled(row)
  const update = async () => {
    if (!network?.setTerminal) return
    clearTimeout(poll)
    const request = ++revision
    busy.value = true
    openErrors.value.delete(row.key)
    try {
      const result = await network.setTerminal(id, enabled)
      if (request === revision) net.value = result
    } catch (cause) {
      openErrors.value.set(row.key, errorMessage(cause))
    } finally {
      busy.value = false
      if (request === revision) scheduleNetworkPoll()
    }
  }
  if (!enabled) return update()
  dialog.create({
    showIcon: false,
    title: t('studioNetwork.terminal') + ' · ' + row.name,
    content: t('studioNetwork.terminalHint') + (row.saved?.serverUrl.startsWith('http:') && !row.peer
      ? ' ' + t('studioNetwork.httpWarning') : ''),
    positiveText: t('studioNetwork.allowTerminal'), negativeText: t('common.cancel'),
    onPositiveClick: update,
  })
}

async function save(forget = false) {
  formError.value = ''
  const row = loginRow.value
  const name = form.value.name.trim()
  if (!row && (!name || name.length > 80)) { formError.value = t('remoteDevices.invalidName'); return }
  const login = showLogin.value && !forget
    ? { username: credentials.value.username.trim(), password: credentials.value.password } : null
  if (login && (!login.username || !login.password)) { formError.value = t('login.credentialsRequired'); return }
  busy.value = true
  try {
    const target = editing.value
    if (row?.peer && network?.saveLogin) {
      clearTimeout(poll)
      const request = ++revision
      try {
        const result = await network.saveLogin(row.peer.id, login)
        if (request === revision) net.value = result
      } finally {
        if (request === revision) scheduleNetworkPoll()
      }
    } else if (row?.saved && !row.peer && bridge.saveLogin) {
      state.value = await bridge.saveLogin(row.saved.id, login)
      net.value.terminalDevices = net.value.terminalDevices?.filter(id => id !== terminalDevice(row))
    } else if (row) {
      throw new Error('REMOTE_DEVICE_NOT_FOUND')
    } else if (target?.peerId && network?.rename) {
      // A poll already in flight may still contain the old alias.
      clearTimeout(poll)
      const request = ++revision
      try {
        const result = await network.rename(target.peerId, name, target.id ?? undefined)
        if (request === revision) net.value = result
        if (target.id) state.value = await bridge.list()
      } finally {
        if (request === revision) scheduleNetworkPoll()
      }
    } else if (target && bridge.rename) {
      state.value = await bridge.rename(target.id, name)
    } else if (!target) {
      state.value = await bridge.add({ ...form.value, name, ...(login ? { login } : {}) })
    } else {
      throw new Error('REMOTE_DEVICE_NOT_FOUND')
    }
    showForm.value = false
    if (row) message.success(t(forget ? 'studioNetwork.forgotLogin' : 'studioNetwork.savedLogin'))
    else if (!target) message.success(t('remoteDevices.saved'))
  } catch (cause) { formError.value = errorMessage(cause) }
  finally { busy.value = false }
}

function remove(device: DesktopRemoteDevice) {
  dialog.create({
    title: t('remoteDevices.deleteTitle'),
    content: t('remoteDevices.deleteConfirm', { name: device.name }),
    positiveText: t('common.delete'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      busy.value = true
      error.value = ''
      try { state.value = await bridge.remove(device.id) }
      catch (cause) { error.value = errorMessage(cause) }
      finally { busy.value = false }
    },
  })
}

const unsubscribeNames = bridge.onNamesChanged?.(() => { if (!busy.value) void load() })
onMounted(refresh)
onUnmounted(() => {
  unsubscribeNames?.()
  revision++
  clearTimeout(poll)
})
</script>

<template>
  <section class="remote-devices-panel" data-testid="remote-devices-panel" :aria-busy="disabled">
    <div class="remote-toolbar">
      <h3>{{ t('studioNetwork.devices') }}</h3>
      <div class="remote-actions">
        <NButton :disabled="disabled || netBusy" :loading="loading || netAction === 'state'" @click="refresh">{{ t('remoteDevices.refresh') }}</NButton>
        <NButton type="primary" :disabled="disabled || !state" @click="openAdd">{{ t('studioNetwork.add') }}</NButton>
      </div>
    </div>

    <section v-if="network" class="remote-device" data-theme-surface="card" data-testid="studio-network">
      <div class="remote-device-info">
        <div class="device-title">
          <strong>{{ t('studioNetwork.network') }}</strong>
          <NTag size="small" :bordered="false" :type="net.phase === 'online' ? 'success' : 'default'" role="status">
            {{ net.phase === 'online' ? t('connections.app.online') : t('studioNetwork.' + net.phase) }}
          </NTag>
        </div>
        <p v-if="net.phase === 'online'" class="remote-hint"><template v-if="net.network">{{ net.network }} · </template>{{ t('studioNetwork.onlineHint') }}</p>
        <p v-else-if="net.phase === 'timeout'" class="remote-hint">{{ t('studioNetwork.timeoutHint') }}</p>
        <p v-else-if="net.phase !== 'failed'" class="remote-hint">{{ t('studioNetwork.hint') }}</p>
        <p v-if="net.reconnect || (network.resume && !running)" class="remote-hint">{{ t('studioNetwork.reconnectHint') }}</p>
      </div>
      <div class="remote-actions">
        <NButton v-if="!running" :disabled="disabled || netBusy" :loading="netAction === 'start'" @click="updateNetwork('start')">
          {{ t(net.phase === 'timeout' || net.phase === 'failed' ? 'common.retry' : 'studioNetwork.start') }}
        </NButton>
        <NButton v-if="net.phase === 'login'" type="primary" :disabled="netBusy" @click="updateNetwork('login')">
          {{ t('studioNetwork.loginAction') }}
        </NButton>
        <NButton v-if="running || net.reconnect" :disabled="netBusy" @click="stopNetwork">
          {{ t(running ? 'studioNetwork.stop' : 'studioNetwork.cancelReconnect') }}
        </NButton>
      </div>
    </section>

    <NAlert v-if="netError" type="warning" role="alert">{{ netError }}</NAlert>
    <NAlert v-if="error" type="error" role="alert">{{ error }}</NAlert>

    <div v-if="state || rows.length" class="device-list" data-theme-surface="card">
      <article v-if="state" class="remote-device" data-testid="remote-device-local">
        <div class="remote-device-info">
          <div class="device-title">
            <strong>{{ localName }}</strong>
            <NButton v-if="bridge.rename" size="small" quaternary :disabled="disabled" :aria-label="t('studioNetwork.rename') + ' ' + localName" @click="openRename()">
              {{ t('studioNetwork.rename') }}
            </NButton>
          </div>
          <p v-if="net.self" class="remote-url" dir="ltr">{{ net.self.ip }} · Tailscale</p>
          <p v-else class="remote-hint">{{ t('remoteDevices.localHint') }}</p>
          <p v-if="openErrors.has('local')" role="alert" class="open-error">{{ openErrors.get('local') }}</p>
        </div>
        <NTag v-if="!state.activeServerUrl" type="success" :bordered="false">{{ t('remoteDevices.current') }}</NTag>
        <NButton v-else-if="bridge.open" :loading="opening.has('local')" :disabled="disabled" @click="openWindow()">{{ t('studioNetwork.open') }}</NButton>
      </article>

      <article v-for="row in rows" :key="row.key" class="remote-device" :data-testid="row.saved ? 'remote-device-' + row.saved.id : row.key">
        <div class="remote-device-info">
          <div class="device-title">
            <strong>{{ row.name }}</strong>
            <NButton
              v-if="row.peer ? network?.rename : bridge.rename"
              size="small" quaternary :disabled="disabled || netBusy || opening.has(row.key)"
              :aria-label="t('studioNetwork.rename') + ' ' + row.name" @click="openRename(row)"
            >
              {{ t('studioNetwork.rename') }}
            </NButton>
            <NTag v-if="row.saved" size="small" :bordered="false">{{ t('studioNetwork.manual') }}</NTag>
            <NTag v-if="row.peer" size="small" :bordered="false" :type="row.peer.online ? 'success' : 'default'">
              Tailscale · {{ t(row.peer.unreachable ? 'studioNetwork.unreachable' : row.peer.online ? 'connections.app.online' : 'connections.app.offline') }}
            </NTag>
          </div>
          <p class="remote-url" dir="ltr">{{ row.address }}</p>
          <NCheckbox
            v-if="network?.setTerminal && hasLogin(row)"
            :checked="terminalEnabled(row)" :disabled="disabled || netBusy || (!terminalEnabled(row) && row.peer?.online === false)"
            @update:checked="toggleTerminal(row)"
          >{{ t('studioNetwork.terminal') }}</NCheckbox>
          <p v-if="openErrors.has(row.key)" role="alert" class="open-error">{{ openErrors.get(row.key) }}</p>
          <p v-if="row.saved && state?.activeDeviceId === row.saved.id" class="remote-hint">{{ t('remoteDevices.activeHint') }}</p>
        </div>
        <div class="remote-actions">
          <NButton
            v-if="row.peer ? network?.saveLogin : bridge.saveLogin"
            secondary :type="hasLogin(row) ? 'success' : 'default'"
            :disabled="disabled || netBusy || opening.has(row.key)"
            @click="openLogin(row)"
          >
            {{ t(hasLogin(row) ? 'studioNetwork.autoLoginOn' : 'studioNetwork.autoLogin') }}
          </NButton>
          <NTag v-if="row.saved && state?.activeDeviceId === row.saved.id" type="success" :bordered="false">{{ t('remoteDevices.current') }}</NTag>
          <NButton v-else-if="row.peer || bridge.open" :loading="opening.has(row.key)" :disabled="disabled || row.peer?.online === false" @click="openWindow(row)">
            {{ t('studioNetwork.open') }}
          </NButton>
          <NButton v-if="row.saved" secondary :disabled="disabled || opening.has(row.key) || state?.activeDeviceId === row.saved.id" :aria-label="t('remoteDevices.deleteTitle') + ' ' + row.name" @click="remove(row.saved)">{{ t('common.delete') }}</NButton>
        </div>
      </article>

      <NEmpty v-if="!rows.length" :description="t('studioNetwork.empty')" class="remote-empty" />
    </div>

    <NModal
      v-model:show="showForm"
      preset="card"
      :title="loginRow ? t('studioNetwork.autoLogin') + ' · ' + loginRow.name : t(editing ? 'studioNetwork.rename' : 'remoteDevices.add')"
      style="width: 480px; max-width: calc(100vw - 32px)"
      :mask-closable="!busy"
      :close-on-esc="!busy"
      :closable="!busy"
    >
      <NForm @submit.prevent="save()">
        <NFormItem v-if="!loginRow" :label="t('remoteDevices.name')" :label-props="{ for: 'remote-device-name' }">
          <NInput v-model:value="form.name" :input-props="{ id: 'remote-device-name' }" :placeholder="t('remoteDevices.namePlaceholder')" :maxlength="80" :disabled="busy" autofocus />
        </NFormItem>
        <NFormItem v-if="!editing && !loginRow" :label="t('remoteDevices.url')" :label-props="{ for: 'remote-device-url' }">
          <NInput v-model:value="form.serverUrl" :input-props="{ id: 'remote-device-url' }" placeholder="http://192.168.1.20:8748" :maxlength="2048" :disabled="busy" />
        </NFormItem>
        <p v-if="loginRow" class="remote-url" dir="ltr">{{ loginRow.peer ? 'Tailscale · ' : '' }}{{ loginRow.address }}</p>
        <p v-else class="remote-hint">{{ t(editing ? 'studioNetwork.renameHint' : 'remoteDevices.urlHint') }}</p>
        <NCheckbox v-if="!editing && !loginRow && bridge.saveLogin" v-model:checked="remember" class="login-option" :disabled="busy">
          {{ t('studioNetwork.autoLogin') }}
        </NCheckbox>
        <template v-if="showLogin">
          <p class="remote-hint login-hint">{{ t('studioNetwork.loginHint') }}</p>
          <NAlert v-if="plainHttp" type="warning" class="login-hint">{{ t('studioNetwork.httpWarning') }}</NAlert>
          <NFormItem :label="t('login.usernamePlaceholder')" :label-props="{ for: 'device-login-username' }">
            <NInput v-model:value="credentials.username" :input-props="{ id: 'device-login-username', autocomplete: 'off' }" :maxlength="256" :disabled="busy" />
          </NFormItem>
          <NFormItem :label="t('login.passwordPlaceholder')" :label-props="{ for: 'device-login-password' }">
            <NInput v-model:value="credentials.password" type="password" show-password-on="click" :input-props="{ id: 'device-login-password', autocomplete: 'new-password' }" :maxlength="4096" :disabled="busy" />
          </NFormItem>
        </template>
        <NAlert v-if="formError" type="error" role="alert">{{ formError }}</NAlert>
        <div class="remote-form-actions">
          <NButton v-if="loginRow && hasLogin(loginRow)" type="error" text :disabled="busy" @click="save(true)">{{ t('studioNetwork.forgetLogin') }}</NButton>
          <NButton :disabled="busy" @click="showForm = false">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" attr-type="submit" :loading="busy" :disabled="busy">{{ t('common.save') }}</NButton>
        </div>
      </NForm>
    </NModal>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.remote-devices-panel {
  container: studio-devices / inline-size;
  height: 100%;
  box-sizing: border-box;
  overflow-y: auto;
  padding: calc(20px * var(--spacing-scale, 1));
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.remote-toolbar, .remote-device, .remote-actions, .remote-form-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.remote-toolbar, .remote-device { justify-content: space-between; }
.remote-toolbar h3 { margin: 0; font-size: 16px; }
.remote-device { padding: 16px; }
.device-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.device-list, .remote-device[data-theme-surface] {
  flex-shrink: 0;
  background: $bg-card;
  color: $text-primary;
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 8px);
}
.device-list > * + * { border-top: var(--border-width, 1px) solid $border-light; }
.remote-device-info { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.remote-url { font-family: $font-code; font-size: 13px; }
.remote-actions { max-width: 100%; }
.remote-hint, .remote-url { margin: 6px 0 0; color: $text-secondary; line-height: 1.6; overflow-wrap: anywhere; }
.remote-actions { flex-wrap: wrap; }
.open-error { margin: 6px 0 0; color: $error; }
.remote-empty { padding: 32px 0; }
.remote-form-actions { justify-content: flex-end; margin-top: 20px; }
.login-option { margin-top: 16px; }
.login-hint { margin-bottom: 16px; }

@container studio-devices (max-width: 700px) {
  .remote-toolbar, .remote-device { align-items: flex-start; flex-direction: column; }
}
@media (max-width: $breakpoint-mobile) {
  .remote-devices-panel { padding: 12px; }
  .remote-toolbar, .remote-device { align-items: flex-start; flex-direction: column; }
}
</style>
