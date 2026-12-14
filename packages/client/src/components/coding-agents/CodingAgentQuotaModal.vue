<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NModal } from 'naive-ui'
import type { AgentAccountSummary, AgentQuotaSummary } from './agent-manager-types'
import { useAgentQuotaWindows } from './use-agent-quota-windows'

const props = defineProps<{
  agentName: string
  agentLogo: string
  vendor?: string
  account?: AgentAccountSummary
  quota?: AgentQuotaSummary
  loading?: boolean
}>()

const emit = defineEmits<{
  close: []
  refresh: []
  'sign-in': []
  'open-terminal': []
}>()

const { t } = useI18n()
const showModal = ref(true)

const title = computed(() => t('agentManager.quotaModalTitle', { name: props.agentName }))
const windows = useAgentQuotaWindows(() => props.quota?.windows)
const hasContent = computed(() => windows.value.length > 0 || Boolean(props.quota?.balanceText || props.quota?.extraUsageText))
</script>

<template>
  <NModal
    v-model:show="showModal"
    preset="card"
    class="coding-agent-quota-modal"
    :title="title"
    :style="{ width: 'min(460px, calc(100vw - 32px))' }"
    data-testid="agent-quota-modal"
    @after-leave="emit('close')"
  >
    <div class="agent-quota-modal-body">
      <div class="agent-quota-identity" data-theme-surface="input">
        <div class="agent-quota-identity-left">
          <img :src="agentLogo" alt="" class="agent-quota-logo" />
          <div class="agent-quota-identity-meta">
            <div class="agent-quota-account-row">
              <span
                class="agent-quota-account-dot"
                :class="{
                  'agent-quota-account-dot--signed': account?.signedIn && !account?.expired,
                  'agent-quota-account-dot--expired': account?.expired,
                }"
                aria-hidden="true"
              />
              <strong class="agent-quota-account-name">
                {{ account && !account.signedIn ? t('agentManager.accountNotSignedIn') : (account?.label || agentName) }}
              </strong>
              <span v-if="account?.plan" class="agent-quota-plan-chip">{{ account.plan }}</span>
            </div>
            <span v-if="account?.expired" class="agent-quota-expired-text">
              {{ t('agentManager.accountExpired') }}
            </span>
            <span v-else-if="vendor" class="agent-quota-vendor">{{ vendor }}</span>
          </div>
        </div>

        <NButton
          v-if="account && account.canSignIn !== false && (!account.signedIn || account.expired)"
          size="tiny"
          type="primary"
          secondary
          @click="emit('sign-in')"
        >
          {{ account.expired ? t('agentManager.accountReSignIn') : t('agentManager.accountSignIn') }}
        </NButton>
      </div>

      <p v-if="quota?.asOfText && hasContent" class="agent-quota-stale" :title="quota.error">
        {{ quota.asOfText }}
      </p>

      <div v-if="windows.length" class="agent-quota-list">
        <div
          v-for="win in windows"
          :key="win.id"
          class="agent-quota-window-card"
          data-testid="agent-quota-window"
        >
          <div class="agent-quota-window-head">
            <span class="agent-quota-window-label">{{ win.label }}</span>
            <span
              class="agent-quota-window-value"
              :class="`agent-quota-window-value--${win.tone}`"
            >
              {{ win.remainingText }}
            </span>
          </div>
          <div
            class="agent-quota-track"
            role="meter"
            :aria-label="win.label"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="win.remaining"
            :aria-valuetext="win.remainingText"
          >
            <span
              class="agent-quota-fill"
              :class="`agent-quota-fill--${win.tone}`"
              :style="{ width: `${win.remaining}%` }"
            />
          </div>
          <div class="agent-quota-window-foot">
            <span>{{ win.usedText }}<template v-if="win.displayText"> · {{ win.displayText }}</template></span>
            <span v-if="win.resetText" class="agent-quota-reset">{{ win.resetText }}</span>
          </div>
        </div>
      </div>

      <div v-if="quota?.balanceText" class="agent-quota-balance-row" data-theme-surface="input">
        <span class="agent-quota-balance-label">{{ t('agentManager.quotaBalance') }}</span>
        <strong class="agent-quota-balance-value">{{ quota.balanceText }}</strong>
      </div>

      <div v-if="quota?.extraUsageText" class="agent-quota-balance-row" data-theme-surface="input">
        <span class="agent-quota-balance-label">{{ t('agentManager.quotaExtraUsage') }}</span>
        <strong class="agent-quota-balance-value">{{ quota.extraUsageText }}</strong>
      </div>

      <div v-if="quota?.error && (!hasContent || quota.statusText)" class="agent-quota-error-box" role="alert">
        <p class="agent-quota-error-text">{{ quota.error }}</p>
      </div>

      <p v-else-if="!hasContent && !quota?.dashboardUrl && !quota?.hasTerminal" class="agent-quota-empty">
        {{ t('agentManager.quotaUnavailable') }}
      </p>

      <NButton v-if="quota?.dashboardUrl" tag="a" :href="quota.dashboardUrl" target="_blank" rel="noopener noreferrer" secondary>
        {{ t('agentManager.providerUsage') }}
      </NButton>
      <NButton v-if="quota?.hasTerminal" secondary @click="emit('open-terminal')">
        {{ t('agentManager.nativeUsage') }}
      </NButton>
    </div>

    <template #footer>
      <div class="agent-quota-footer">
        <NButton
          size="small"
          secondary
          :loading="loading"
          data-testid="agent-quota-refresh"
          @click="emit('refresh')"
        >
          {{ t('agentManager.refresh') }}
        </NButton>
        <NButton size="small" @click="showModal = false">
          {{ t('common.close') }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.agent-quota-modal-body {
  display: flex;
  flex-direction: column;
  gap: calc(14px * var(--spacing-scale, 1));
}

.agent-quota-identity {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(10px * var(--spacing-scale, 1));
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 10px);
  background: $bg-input;
}

.agent-quota-identity-left {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(10px * var(--spacing-scale, 1));
}

.agent-quota-logo {
  width: 32px;
  height: 32px;
  flex: 0 0 auto;
  padding: calc(4px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-light;
  border-radius: calc(var(--radius-component, 10px) * 0.8);
  /* theme-exception: artwork -- A light backplate preserves the existing Agent logos in both brightness presets. */
  background: rgba(255, 255, 255, 0.92);
  object-fit: contain;
}

.agent-quota-identity-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.agent-quota-account-row {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-quota-account-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: $text-muted;
}

.agent-quota-account-dot--signed {
  background: $success;
}

.agent-quota-account-dot--expired {
  background: $warning;
}

.agent-quota-account-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 600;
  color: $text-primary;
}

.agent-quota-plan-chip {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: 999px;
  border: var(--border-width, 1px) solid $border-light;
  background: rgba(var(--text-primary-rgb), 0.04);
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;
  line-height: 1.4;
}

.agent-quota-vendor {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  color: $text-muted;
}

.agent-quota-expired-text {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  color: $warning;
}

.agent-quota-list {
  display: flex;
  flex-direction: column;
  gap: calc(14px * var(--spacing-scale, 1));
}

.agent-quota-window-card {
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-quota-window-head {
  overflow-wrap: anywhere;
  flex-wrap: wrap;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
}

.agent-quota-window-label {
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 500;
  color: $text-secondary;
}

.agent-quota-window-value {
  font-variant-numeric: tabular-nums;
  font-size: calc(var(--font-size-base, 14px) * 13.5 / 14);
  font-weight: 650;
  color: $text-primary;
}

.agent-quota-window-value--warning {
  color: $warning;
}

.agent-quota-window-value--danger {
  color: $error;
}

.agent-quota-track {
  height: 6px;
  width: 100%;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(var(--text-primary-rgb), 0.1);
}

.agent-quota-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  transition: width 220ms ease;
}

.agent-quota-fill--normal {
  background: $accent-primary;
}

.agent-quota-fill--warning {
  background: $warning;
}

.agent-quota-fill--danger {
  background: $error;
}

.agent-quota-window-foot {
  font-variant-numeric: tabular-nums;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
  overflow-wrap: anywhere;
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
}

.agent-quota-reset {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  color: $text-muted;
}

.agent-quota-balance-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(10px * var(--spacing-scale, 1));
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 10px);
  background: $bg-input;
}

.agent-quota-balance-label {
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $text-secondary;
}

.agent-quota-balance-value {
  font-variant-numeric: tabular-nums;
  font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  font-weight: 650;
  color: $text-primary;
}

.agent-quota-error-box {
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--warning-rgb), 0.35);
  border-radius: var(--radius-component, 10px);
  background: rgba(var(--warning-rgb), 0.08);
}

.agent-quota-error-text {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $warning;
  overflow-wrap: anywhere;
}

.agent-quota-empty,
.agent-quota-stale {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
}

.agent-quota-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: calc(8px * var(--spacing-scale, 1));
}
</style>
