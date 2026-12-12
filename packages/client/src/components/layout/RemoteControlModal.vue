<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NInput, NModal, NPopconfirm, NTag } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { useRemoteControlStore } from '@/stores/remote-control'

const { t } = useI18n()
const remote = useRemoteControlStore()
const show = defineModel<boolean>('show', { required: true })
const pairing = ref('')
const busy = computed(() => !['idle', 'connected'].includes(remote.state))

watch(show, value => {
  pairing.value = ''
  if (value && !busy.value) void remote.refresh()
}, { immediate: true })

function start() {
  if (busy.value || remote.loading || !pairing.value.trim()) return
  void remote.start(pairing.value.trim())
  pairing.value = ''
}
</script>

<template>
  <NModal v-model:show="show" preset="card" :title="t('sidebar.remoteControl')" class="studio-remote-modal"
    style="width: min(510px, 94vw)">
    <form class="remote-devices" @submit.prevent="start">
      <header>
        <strong>{{ t('sidebar.remoteDevicesTitle') }}</strong>
        <NButton text :loading="remote.loading" :disabled="busy" @click="remote.refresh">{{ t('common.refresh') }}</NButton>
      </header>
      <div v-if="remote.devices.length" class="device-list">
        <div v-for="device in remote.devices" :key="device.connectionId" class="device">
          <div class="identity">
            <bdi :title="device.machineId">{{ device.name }}</bdi>
            <template v-if="remote.target === device.machineId && remote.state === 'connected'">
              <NTag type="success" size="small">{{ t('sidebar.connected') }}</NTag>
              <span>{{ t('sidebar.profiles') }} · {{ remote.profiles.join(', ') || '—' }}</span>
            </template>
            <span v-else>{{ t(device.online ? 'connections.app.online' : 'connections.app.offline') }}</span>
          </div>
          <NButton v-if="remote.target === device.machineId && remote.state === 'connected'" size="small"
            @click="remote.stop()">{{ t('sidebar.remoteStop') }}</NButton>
          <NButton v-else size="small" type="primary" secondary :disabled="busy || remote.loading || !device.online"
            @click="remote.connect(device)">{{ t('sidebar.remoteConnectDevice') }}</NButton>
          <NPopconfirm :positive-text="t('common.remove')" :negative-text="t('common.cancel')" @positive-click="remote.remove(device)">
            <template #trigger>
              <NButton text :disabled="busy || remote.loading">{{ t('common.remove') }}</NButton>
            </template>
            {{ t('sidebar.remoteRemove', { name: device.name }) }}
          </NPopconfirm>
        </div>
      </div>
      <header v-if="busy">
        <span>{{ t(remote.state === 'reconnecting' ? 'sidebar.remoteReconnecting' : 'common.loading') }}</span>
        <NButton size="small" @click="remote.stop()">{{ t('common.cancel') }}</NButton>
      </header>
      <span v-if="remote.error" role="alert">{{ t(remote.error) }}</span>
      <template v-if="remote.error !== 'sidebar.remoteLogin'">
        <span>{{ t('sidebar.remoteHint') }}</span>
        <NInput v-model:value="pairing" type="password" autocomplete="off" :maxlength="1024"
          :placeholder="t('sidebar.remoteCode')" :aria-label="t('sidebar.remoteCode')" />
        <NButton type="primary" attr-type="submit" :disabled="busy || remote.loading || !pairing.trim()">
          {{ t('sidebar.remoteAuthorize') }}
        </NButton>
      </template>
    </form>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.remote-devices {
  display: grid;
  gap: 14px;
  overflow-wrap: anywhere;
  color: $text-secondary;
  header, .device { display: flex; align-items: center; gap: 12px; justify-content: space-between; }
  strong, bdi { color: $text-primary; }
  .device-list { max-height: 42vh; overflow-y: auto; }
  .device { padding: 12px 0; border-bottom: 1px solid var(--border-color); flex-wrap: wrap; }
  .identity { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 112px; }
  [role="alert"] { color: $error; }
}
</style>
