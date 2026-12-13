<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NAlert, NButton, NEmpty, NForm, NFormItem, NInput, NModal, NTag, useDialog, useMessage } from 'naive-ui'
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
const netBusy = ref(false)
const opening = ref('')
const rows = computed(() => studioDevices(state.value?.devices ?? [], net.value.peers))
const running = computed(() => !['off', 'failed'].includes(net.value.phase))
let revision = 0
let poll: ReturnType<typeof setTimeout> | undefined
const loading = ref(true)
const busy = ref(false)
const switching = ref(false)
const showAdd = ref(false)
const error = ref('')
const formError = ref('')
const form = ref({ name: '', serverUrl: '' })
const disabled = computed(() => loading.value || busy.value || switching.value)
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

async function updateNetwork(action: 'state' | 'start' | 'login' | 'stop' = 'state', silent = false) {
  if (!network) return
  clearTimeout(poll)
  const request = ++revision
  netBusy.value = !silent
  try {
    const result = await network[action]()
    if (request !== revision) return
    net.value = result
    netError.value = ''
  } catch (cause) {
    if (request !== revision) return
    netError.value = t(String(cause).includes('NETWORK_PASSWORD') ? 'studioNetwork.password' : 'studioNetwork.failed')
    // Keep the disconnect action available across transient IPC/auth failures.
    if (action === 'state' && !running.value) net.value = { phase: 'failed', peers: [] }
  } finally {
    if (request === revision) {
      netBusy.value = false
      if (running.value) poll = setTimeout(() => updateNetwork('state', true), net.value.phase === 'online' ? 10000 : 2000)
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

async function openWindow(row: StudioDeviceRow) {
  opening.value = row.key
  error.value = ''
  try {
    if (row.peer && network) await network.open(row.peer.id)
    else if (row.saved && bridge.open) await bridge.open(row.saved.id)
  } catch (cause) {
    error.value = row.peer ? t('remoteDevices.unreachable') : errorMessage(cause)
  } finally { opening.value = '' }
}

function openAdd() {
  form.value = { name: '', serverUrl: '' }
  formError.value = ''
  showAdd.value = true
}

async function add() {
  formError.value = ''
  if (!form.value.name.trim()) { formError.value = t('remoteDevices.invalidName'); return }
  busy.value = true
  try {
    state.value = await bridge.add({ ...form.value })
    showAdd.value = false
    message.success(t('remoteDevices.saved'))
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

function switchTo(device: DesktopRemoteDevice | null) {
  dialog.create({
    title: t('remoteDevices.switchTitle', { name: device?.name || t('studioNetwork.local') }),
    content: t('remoteDevices.switchHint'),
    positiveText: t('remoteDevices.restart'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      switching.value = true
      error.value = ''
      try {
        await bridge.switchTo(device?.id ?? null)
        switching.value = false
      }
      catch (cause) {
        error.value = errorMessage(cause)
        switching.value = false
      }
    },
  })
}

onMounted(refresh)
onUnmounted(() => {
  revision++
  clearTimeout(poll)
})
</script>

<template>
  <section class="remote-devices-panel" data-testid="remote-devices-panel" :aria-busy="disabled">
    <div class="remote-toolbar">
      <h3>{{ t('studioNetwork.devices') }}</h3>
      <div class="remote-actions">
        <NButton :disabled="disabled || netBusy" @click="refresh">{{ t('remoteDevices.refresh') }}</NButton>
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
        <p v-else-if="net.phase !== 'failed'" class="remote-hint">{{ t('studioNetwork.hint') }}</p>
      </div>
      <div class="remote-actions">
        <NButton v-if="!running" :disabled="disabled || netBusy" :loading="netBusy" @click="updateNetwork('start')">
          {{ t('studioNetwork.start') }}
        </NButton>
        <template v-else>
          <NButton v-if="net.phase === 'login'" type="primary" :disabled="netBusy" @click="updateNetwork('login')">
            {{ t('studioNetwork.loginAction') }}
          </NButton>
          <NButton :disabled="netBusy" @click="stopNetwork">{{ t('studioNetwork.stop') }}</NButton>
        </template>
      </div>
    </section>

    <NAlert v-if="netError" type="warning" role="alert">{{ netError }}</NAlert>
    <NAlert v-if="error" type="error" role="alert">{{ error }}</NAlert>
    <NAlert v-if="switching" type="info" role="status">{{ t('remoteDevices.switching') }}</NAlert>

    <div v-if="state || rows.length" class="device-list" data-theme-surface="card">
      <article v-if="state" class="remote-device" data-testid="remote-device-local">
        <div class="remote-device-info">
          <strong>{{ net.self?.name || t('studioNetwork.local') }}</strong>
          <p v-if="net.self" class="remote-url" dir="ltr">{{ net.self.ip }} · Tailscale</p>
          <p v-else class="remote-hint">{{ t('remoteDevices.localHint') }}</p>
        </div>
        <NTag v-if="!state.activeServerUrl" type="success" :bordered="false">{{ t('remoteDevices.current') }}</NTag>
        <NButton v-else :disabled="disabled" @click="switchTo(null)">{{ t('remoteDevices.connect') }}</NButton>
      </article>

      <article v-for="row in rows" :key="row.key" class="remote-device" :data-testid="row.saved ? 'remote-device-' + row.saved.id : row.key">
        <div class="remote-device-info">
          <div class="device-title">
            <strong>{{ row.name }}</strong>
            <NTag v-if="row.saved" size="small" :bordered="false">{{ t('studioNetwork.manual') }}</NTag>
            <NTag v-if="row.peer" size="small" :bordered="false" :type="row.peer.online ? 'success' : 'default'">
              Tailscale · {{ t(row.peer.online ? 'connections.app.online' : 'connections.app.offline') }}
            </NTag>
          </div>
          <p class="remote-url" dir="ltr">{{ row.address }}</p>
          <p v-if="row.saved && state?.activeDeviceId === row.saved.id" class="remote-hint">{{ t('remoteDevices.activeHint') }}</p>
        </div>
        <div class="remote-actions">
          <NTag v-if="row.saved && state?.activeDeviceId === row.saved.id" type="success" :bordered="false">{{ t('remoteDevices.current') }}</NTag>
          <template v-else>
            <NButton v-if="row.peer || bridge.open" :loading="opening === row.key" :disabled="disabled || !!opening || row.peer?.online === false" @click="openWindow(row)">
              {{ t('studioNetwork.open') }}
            </NButton>
            <NButton v-if="row.saved && !row.peer" :disabled="disabled" @click="switchTo(row.saved)">{{ t('remoteDevices.connect') }}</NButton>
          </template>
          <NButton v-if="row.saved" secondary :disabled="disabled || state?.activeDeviceId === row.saved.id" :aria-label="t('remoteDevices.deleteTitle') + ' ' + row.name" @click="remove(row.saved)">{{ t('common.delete') }}</NButton>
        </div>
      </article>

      <NEmpty v-if="!rows.length" :description="t('studioNetwork.empty')" class="remote-empty" />
    </div>

    <NModal
      v-model:show="showAdd"
      preset="card"
      :title="t('remoteDevices.add')"
      style="width: 480px; max-width: calc(100vw - 32px)"
      :mask-closable="!busy"
      :close-on-esc="!busy"
      :closable="!busy"
    >
      <NForm @submit.prevent="add">
        <NFormItem :label="t('remoteDevices.name')" :label-props="{ for: 'remote-device-name' }">
          <NInput v-model:value="form.name" :input-props="{ id: 'remote-device-name' }" :placeholder="t('remoteDevices.namePlaceholder')" :maxlength="80" :disabled="busy" autofocus />
        </NFormItem>
        <NFormItem :label="t('remoteDevices.url')" :label-props="{ for: 'remote-device-url' }">
          <NInput v-model:value="form.serverUrl" :input-props="{ id: 'remote-device-url' }" placeholder="http://192.168.1.20:8748" :maxlength="2048" :disabled="busy" />
        </NFormItem>
        <p class="remote-hint">{{ t('remoteDevices.urlHint') }}</p>
        <NAlert v-if="formError" type="error" role="alert">{{ formError }}</NAlert>
        <div class="remote-form-actions">
          <NButton :disabled="busy" @click="showAdd = false">{{ t('common.cancel') }}</NButton>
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
.remote-empty { padding: 32px 0; }
.remote-form-actions { justify-content: flex-end; margin-top: 20px; }

@container studio-devices (max-width: 700px) {
  .remote-toolbar, .remote-device { align-items: flex-start; flex-direction: column; }
}
@media (max-width: $breakpoint-mobile) {
  .remote-devices-panel { padding: 12px; }
  .remote-toolbar, .remote-device { align-items: flex-start; flex-direction: column; }
}
</style>
