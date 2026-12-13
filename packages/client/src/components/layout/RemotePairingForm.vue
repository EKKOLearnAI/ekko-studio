<script setup lang="ts">
import { computed, ref } from 'vue'
import { NAlert, NButton, NInput } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { readCloudPairing } from '@/api/studio/remote-control'
import { useRemoteControlStore } from '@/stores/remote-control'
import { useWebsiteAccountStore } from '@/stores/website-account'
import WebsiteAccountRow from './WebsiteAccountRow.vue'

defineProps<{ inline?: boolean }>()
const emit = defineEmits<{ started: []; cancel: [] }>()
const { t } = useI18n()
const remote = useRemoteControlStore()
const website = useWebsiteAccountStore()
const code = ref('')
const invalid = ref(false)
const busy = computed(() => remote.loading || remote.entering || !['idle', 'connected'].includes(remote.state))

function start() {
  if (busy.value || !website.hasViewer || !code.value.trim()) return
  const text = code.value.trim()
  code.value = ''
  invalid.value = !readCloudPairing(text)
  if (invalid.value) return
  void remote.start(text)
  emit('started')
}
</script>

<template>
  <WebsiteAccountRow v-if="website.pending" />
  <form v-else class="pairing-form" @submit.prevent="start">
    <span>{{ t('sidebar.remoteHint') }}</span>
    <NInput v-model:value="code" type="password" autocomplete="off" :maxlength="1024"
      :placeholder="t('sidebar.remoteCode')" :aria-label="t('sidebar.remoteCode')"
      :disabled="busy || !website.hasViewer" @update:value="invalid = false" />
    <NAlert v-if="website.failed && !website.hasViewer" type="error" role="alert">{{ t('sidebar.websiteFailed') }}</NAlert>
    <NAlert v-if="invalid" type="error" role="alert">{{ t('sidebar.remoteInvalid') }}</NAlert>
    <div class="pairing-actions">
      <NButton v-if="!inline" @click="emit('cancel')">{{ t('common.cancel') }}</NButton>
      <NButton v-if="!website.hasViewer" type="primary" :loading="website.starting" @click="website.signIn()">{{ t('sidebar.websiteLogin') }}</NButton>
      <NButton v-else type="primary" attr-type="submit" :disabled="busy || !code.trim()">{{ t('sidebar.remoteAuthorize') }}</NButton>
    </div>
  </form>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.pairing-form { display: grid; gap: 14px; color: $text-secondary; overflow-wrap: anywhere; }
.pairing-actions { display: flex; flex-wrap: wrap; gap: 12px; justify-content: flex-end; }
</style>
