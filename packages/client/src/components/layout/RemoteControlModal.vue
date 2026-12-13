<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NModal, NPopconfirm, NSelect, NTag } from 'naive-ui'
import RemotePairingForm from './RemotePairingForm.vue'
import { useI18n } from 'vue-i18n'
import { useRemoteControlStore } from '@/stores/remote-control'
import { useWebsiteAccountStore } from '@/stores/website-account'

const { t } = useI18n()
const remote = useRemoteControlStore()
const website = useWebsiteAccountStore()
const show = defineModel<boolean>('show', { required: true })
const busy = computed(() => remote.entering || !['idle', 'connected'].includes(remote.state))
const profile = ref('')
watch(() => remote.profiles, names => {
  profile.value = names.includes('default') ? 'default' : names[0] || ''
}, { immediate: true })

watch([show, () => website.hasViewer], ([visible, signedIn]) => {
  if (visible && signedIn && !busy.value) void remote.refresh()
}, { immediate: true })
</script>

<template>
  <NModal v-model:show="show" preset="card" :title="t('sidebar.remoteDevicesTitle')" class="studio-remote-modal"
    :closable="!remote.entering" :mask-closable="!remote.entering" :close-on-esc="!remote.entering"
    style="width: min(510px, 94vw)">
    <template v-if="website.hasViewer" #header-extra>
      <NButton text :loading="remote.loading" :disabled="busy" @click="remote.refresh">{{ t('common.refresh') }}</NButton>
    </template>
    <div class="remote-devices">
      <div v-if="remote.devices.length" class="device-list">
        <div v-for="device in remote.devices" :key="device.connectionId" class="device">
          <div class="identity">
            <bdi :title="device.machineId">{{ device.name }} <small>· {{ device.machineId.slice(-6) }}</small></bdi>
            <template v-if="remote.windowProfile(device.connectionId)">
              <NTag :type="remote.windowState(device.connectionId) === 'connected' ? 'success' : 'warning'" size="small">
                {{ t(remote.windowState(device.connectionId) === 'connected' ? 'sidebar.connected' : 'sidebar.remoteReconnecting') }}
              </NTag>
              <span>{{ remote.windowProfile(device.connectionId) }}</span>
            </template>
            <template v-else-if="remote.target === device.machineId && remote.state === 'connected'">
              <NTag type="success" size="small">{{ t('sidebar.connected') }}</NTag>
              <span v-if="remote.account">{{ remote.account.username }}</span>
            </template>
            <span v-else-if="remote.windowError(device.connectionId)" role="alert">
              {{ t(remote.windowError(device.connectionId)!) }}
            </span>
            <span v-else>{{ t(device.online ? 'connections.app.online' : 'connections.app.offline') }}</span>
          </div>
          <template v-if="remote.windowProfile(device.connectionId)">
            <NButton size="small" type="primary" secondary @click="remote.connect(device)">{{ t('remoteDevices.focus') }}</NButton>
            <NButton size="small" @click="remote.closeWindow(device.connectionId)">{{ t('sidebar.remoteStop') }}</NButton>
          </template>
          <NButton v-else-if="remote.target === device.machineId && remote.state === 'connected'" size="small"
            :disabled="busy" @click="remote.stop()">{{ t('sidebar.remoteStop') }}</NButton>
          <NButton v-else size="small" type="primary" secondary :disabled="busy || remote.loading || !device.online"
            @click="remote.connect(device)">{{ t('sidebar.remoteConnectDevice') }}</NButton>
          <NPopconfirm :positive-text="t('common.remove')" :negative-text="t('common.cancel')" @positive-click="remote.remove(device)">
            <template #trigger>
              <NButton text :disabled="busy || remote.loading">{{ t('common.remove') }}</NButton>
            </template>
            {{ t('sidebar.remoteRemove', { name: device.name }) }}
          </NPopconfirm>
          <div v-if="remote.target === device.machineId && remote.account" class="enter">
            <NSelect v-model:value="profile" :disabled="busy" :aria-label="t('sidebar.profiles')"
              :options="remote.profiles.map(value => ({ label: value, value }))" />
            <NButton type="primary" :disabled="busy || !profile || remote.loading" @click="remote.enter(profile)">
              {{ t('remoteDevices.connect') }}
            </NButton>
          </div>
        </div>
      </div>
      <header v-if="busy">
        <span>{{ t(remote.state === 'reconnecting' ? 'sidebar.remoteReconnecting' : 'common.loading') }}</span>
        <NButton size="small" @click="remote.entering ? remote.leave() : remote.stop()">{{ t('common.cancel') }}</NButton>
      </header>
      <span v-if="remote.error && website.hasViewer" role="alert">{{ t(remote.error) }}</span>
      <RemotePairingForm v-if="!busy && !remote.account && (!website.hasViewer || remote.error !== 'sidebar.remoteLogin')" inline />
    </div>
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
  bdi { color: $text-primary; }
  .device-list { max-height: 42vh; overflow-y: auto; }
  .device { padding: 12px 0; border-bottom: 1px solid var(--border-color); flex-wrap: wrap; }
  .enter { display: flex; gap: 8px; flex-basis: 100%; min-width: 0; }
  .identity { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 112px; }
  [role="alert"] { color: $error; }
}
</style>
