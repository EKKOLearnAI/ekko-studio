<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { NAlert, NButton, NModal, NTag, useDialog } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { desktopBridge } from '@/utils/desktop-bridge'
import ComputerUsePermissions from '@/components/ekko/ComputerUsePermissions.vue'

const desktop = desktopBridge()!
const vnc = desktop.studioNetwork!.vnc!
type Action = Parameters<typeof vnc>[0]
const dialog = useDialog()
const { t } = useI18n()
const mac = desktop.platform === 'darwin'
const visible = ref(false)
const status = ref<Awaited<ReturnType<typeof vnc>>>()
const busy = ref<Action>()
const error = ref('')
const locked = computed(() => !!busy.value && busy.value !== 'state')
const actionLabel = computed(() => t(status.value?.enabled ? 'common.disable' : 'common.enable') + ' VNC')
let disposed = false

async function run(action: Action) {
  if (!visible.value || disposed || busy.value) return
  busy.value = action
  error.value = ''
  try {
    const result = await vnc(action)
    if (result && !disposed) status.value = result
  } catch (cause) {
    if (action === 'state') status.value = undefined
    const message = String(cause)
    if (message.includes('NETWORK_PASSWORD')) error.value = t('studioNetwork.password')
    else if (message.includes('VNC_BUNDLE_INVALID')) error.value = t('studioNetwork.vncBundleError')
    else error.value = t(action === 'install' || action === 'install-local' ? 'studioNetwork.installVncError' : 'studioNetwork.vncError')
  } finally {
    busy.value = undefined
  }
}

function refresh() {
  if (!document.hidden) void run('state')
}

function confirm(action: 'install' | 'install-local' | 'enable' | 'disable') {
  const install = action === 'install' || action === 'install-local'
  const label = install ? t(action === 'install' ? 'studioNetwork.installVnc' : 'studioNetwork.localVnc') : actionLabel.value
  dialog.create({
    title: label,
    content: t(install ? 'studioNetwork.windowsService' : 'studioNetwork.vncChange'),
    positiveText: label,
    negativeText: t('common.cancel'),
    onPositiveClick: () => run(action),
  })
}

function detach() {
  window.removeEventListener('focus', refresh)
  document.removeEventListener('visibilitychange', refresh)
}
watch(visible, open => {
  if (!open) return detach()
  refresh()
  window.addEventListener('focus', refresh)
  document.addEventListener('visibilitychange', refresh)
})
onBeforeUnmount(() => { disposed = true; detach() })
</script>

<template>
  <NButton secondary data-testid="remote-control-setup" @click="visible = true">
    {{ t('studioNetwork.controlSetup') }}
  </NButton>
  <NModal v-model:show="visible" preset="card" :title="t('studioNetwork.controlSetup')"
    style="width: 636px; max-width: calc(100vw - 32px)" :mask-closable="!locked" :close-on-esc="!locked" :closable="!locked">
    <div class="setup-content" data-testid="remote-control-guide">
      <p class="intro">{{ t('studioNetwork.controlIntro') }}</p>
      <section class="vnc-service" data-theme-surface="card" aria-labelledby="vnc-title">
        <div class="setup-line">
          <div class="title">
            <h3 id="vnc-title">{{ mac ? t('studioNetwork.macSharing') + ' · VNC' : 'VNC' }}</h3>
            <NTag v-if="status" size="small" :bordered="false" :type="status.available ? 'success' : 'warning'" role="status">
              {{ t(status.available ? 'studioNetwork.vncDetected' : 'studioNetwork.vncMissing') }}
            </NTag>
          </div>
          <NButton size="small" quaternary :loading="busy === 'state'" :disabled="locked" data-testid="vnc-refresh" @click="refresh">
            {{ t('computerUsePermissions.refresh') }}
          </NButton>
        </div>
        <template v-if="mac">
          <ol>
            <li>{{ t('studioNetwork.macSharingStep') }}</li>
            <li>{{ t('studioNetwork.macPassword') }}</li>
          </ol>
          <p>{{ t('studioNetwork.macSharingRisk') }}</p>
        </template>
        <p v-else>{{ t(desktop.platform === 'win32' ? 'studioNetwork.windowsService' : 'studioNetwork.linuxService') }}</p>
        <div class="setup-actions">
          <NButton v-if="mac" size="small" :disabled="!!busy" :loading="busy === 'settings'" data-testid="vnc-settings" @click="run('settings')">
            {{ t('studioNetwork.macOpen') }}
          </NButton>
          <template v-if="status?.canInstall && !status.available">
            <NButton size="small" type="primary" :disabled="!!busy" :loading="busy === 'install'"
              data-testid="vnc-install" @click="confirm('install')">{{ t('studioNetwork.installVnc') }}</NButton>
            <NButton size="small" :disabled="!!busy" :loading="busy === 'install-local'"
              data-testid="vnc-install-local" @click="confirm('install-local')">{{ t('studioNetwork.localVnc') }}</NButton>
          </template>
          <NButton size="small" :type="status?.enabled ? 'default' : 'primary'" :disabled="!!busy || (!status?.available && !status?.enabled)"
            data-testid="vnc-toggle" @click="confirm(status?.enabled ? 'disable' : 'enable')">{{ actionLabel }}</NButton>
        </div>
        <NAlert v-if="error" type="warning" role="alert">{{ error }}</NAlert>
      </section>
      <ComputerUsePermissions v-if="mac" remote-desktop />
    </div>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.setup-content { max-height: calc(100dvh - 128px); overflow: auto; overflow-wrap: anywhere; }
.vnc-service {
  padding: 16px;
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 8px);
  background: $bg-card;
  color: $text-primary;
}
.setup-line, .title, .setup-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.setup-line { justify-content: space-between; }
.setup-actions { justify-content: flex-end; margin-top: 14px; }
h3 { margin: 0; font-size: 14px; font-weight: 600; }
p, ol { font-size: 13px; line-height: 1.65; margin: 10px 0 0; }
ol { padding-inline-start: 1.4em; }
li + li { margin-top: 4px; }
p { color: $text-secondary; }
.intro { margin: 0 0 14px; }
.setup-actions + * { margin-top: 12px; }
</style>
