<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { desktopBridge } from '@/utils/desktop-bridge'
import { useRemoteControlStore } from '@/stores/remote-control'
import { useWebsiteAccountStore } from '@/stores/website-account'

const { t } = useI18n()
const account = useWebsiteAccountStore()
const remote = useRemoteControlStore()
const emit = defineEmits<{ remote: [] }>()
const localView = !desktopBridge()?.remoteMode

onMounted(() => {
  void account.refresh()
  window.addEventListener('focus', account.refresh)
})
onUnmounted(() => window.removeEventListener('focus', account.refresh))
</script>

<template>
  <div class="website-row" aria-live="polite">
    <svg class="website-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M6.5 19a5.5 5.5 0 0 1-.9-10.93A7 7 0 0 1 19 10a4.5 4.5 0 0 1-.5 9Z" />
    </svg>
    <a v-if="account.pending || account.label" class="website-entry" :href="account.href" target="_blank" rel="noopener noreferrer">
      <span v-if="account.pending">{{ t('sidebar.websiteCode') }} <bdi class="website-code">{{ account.pending.approval.slice(0, 8).toUpperCase() }}</bdi></span>
      <template v-else>
        <bdi class="website-name" :title="account.label">{{ account.label }}</bdi>
        <span class="website-label">{{ t('sidebar.websiteAccount') }}</span>
      </template>
    </a>
    <button v-else class="website-entry" type="button" :disabled="account.starting || (account.hasViewer && !account.failed)"
      @click="account.hasViewer ? account.refresh() : account.signIn()">
      {{ account.failed ? t('common.retry') : account.starting || account.hasViewer ? t('common.loading') : t('sidebar.websiteLogin') }}
    </button>
    <button v-if="account.pending || account.hasViewer" type="button" class="website-forget"
      :aria-label="account.pending ? t('common.cancel') : t(account.cloud ? 'sidebar.cloudLogout' : 'sidebar.websiteForget')"
      :title="account.pending ? t('common.cancel') : t(account.cloud ? 'sidebar.cloudLogout' : 'sidebar.websiteForget')" @click="account.disconnect">
      <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
        <path d="m6 6 12 12M18 6 6 18" />
      </svg>
    </button>
    <button v-if="localView && account.label && (!account.failed || remote.state !== 'idle')" type="button" class="website-remote"
      @click="emit('remote')">
      {{ t('sidebar.remoteControl') }}<span v-if="remote.state === 'connected'"> · {{ t('sidebar.connected') }}</span>
    </button>
    <span v-if="account.failed" class="website-error">{{ t('sidebar.websiteFailed') }}</span>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.website-row {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 2px calc(10px * var(--spacing-scale, 1));
  padding-inline: calc(12px * var(--spacing-scale, 1));
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
}
.website-icon { justify-self: center; }
.website-entry, .website-forget {
  display: flex;
  align-items: center;
  min-height: 32px;
  padding: 0;
  background: none;
  border: none;
  border-radius: $radius-sm;
  color: inherit;
  font: inherit;
  text-align: start;
  text-decoration: none;
  cursor: pointer;
  &:hover, &:focus-visible { color: $accent-primary; }
  &:focus-visible { outline: 2px solid $accent-primary; outline-offset: 2px; }
  &:disabled { color: $text-muted; cursor: wait; }
}
.website-entry { flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; }
.website-name { max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
.website-label, .website-remote {
  grid-column: 2 / -1;
  justify-self: start;
  padding: 3px 0;
  background: transparent;
  border: none;
  font: inherit;
  color: $accent-primary;
  text-align: start;
  cursor: pointer;
  &:hover { text-decoration: underline; }
}
.website-error { color: $text-muted; font-size: calc(var(--font-size-base, 14px) * 11 / 14); }
.website-code { font-family: monospace; color: $accent-primary; }
.website-forget { justify-content: center; width: 26px; color: $text-muted; }
.website-error { grid-column: 2 / -1; color: $error; }
</style>
