<script setup lang="ts">
import { computed, useSlots } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton } from 'naive-ui'
import type { AgentAccountSummary, AgentQuotaSummary, AgentQuotaWindow } from './agent-manager-types'

const props = defineProps<{
  name: string
  logo: string
  vendor?: string
  version?: string
  description?: string
  installed?: boolean
  builtIn?: boolean
  account?: AgentAccountSummary
  quota?: AgentQuotaSummary
}>()

defineEmits<{
  'sign-in': []
  'open-quota': []
}>()

const slots = useSlots()
const { t } = useI18n()

const hasTelemetry = computed(() =>
  Boolean(props.account || props.quota || slots.account || slots.quota),
)

const statusTone = computed<'active' | 'idle'>(() =>
  props.builtIn || props.installed ? 'active' : 'idle',
)

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

const peakWindow = computed<AgentQuotaWindow | null>(() => {
  const list = props.quota?.windows || []
  if (!list.length) return null
  return list.reduce((best, item) => (item.usedPercent > best.usedPercent ? item : best), list[0]!)
})

const quotaSummaryText = computed<string>(() => {
  if (peakWindow.value) {
    return peakWindow.value.displayText || `${clampPercent(peakWindow.value.usedPercent)}%`
  }
  if (props.quota?.balanceText) return props.quota.balanceText
  return ''
})

const quotaTone = computed<'normal' | 'warning' | 'danger'>(() => {
  if (peakWindow.value) {
    if (peakWindow.value.usedPercent >= 90) return 'danger'
    if (peakWindow.value.usedPercent >= 75) return 'warning'
    return 'normal'
  }
  if (props.quota?.error) return 'warning'
  return 'normal'
})

const quotaTooltip = computed<string | undefined>(() => {
  const list = props.quota?.windows || []
  if (list.length) {
    return list
      .map(win => `${win.label} ${win.displayText || `${clampPercent(win.usedPercent)}%`}`)
      .join(' · ')
  }
  if (props.quota?.balanceText) return props.quota.balanceText
  if (props.quota?.error) return props.quota.error
  return undefined
})
</script>

<template>
  <section
    class="agent-card coding-agent-card"
    :class="{
      'agent-card--installed': builtIn || installed,
      'agent-card--absent': !builtIn && !installed,
      'agent-card--with-telemetry': hasTelemetry,
    }"
  >
    <div class="agent-row-main">
      <div class="agent-identity">
        <img :src="logo" alt="" class="agent-logo" />
        <div class="agent-identity-text">
          <div class="agent-name-row">
            <h3>{{ name }}</h3>
            <span v-if="vendor" class="agent-vendor">{{ vendor }}</span>
            <span v-if="$slots.badges" class="agent-badges">
              <slot name="badges" />
            </span>
          </div>

          <div v-if="version || description || $slots.summary" class="agent-meta-row">
            <span
              class="agent-status-dot"
              :class="`agent-status-dot--${statusTone}`"
              aria-hidden="true"
            />
            <span v-if="version" class="agent-version">{{ version }}</span>
            <p v-else-if="description" class="agent-description">{{ description }}</p>
            <slot name="summary" />
          </div>
        </div>
      </div>

      <div v-if="hasTelemetry" class="agent-telemetry" data-slot="agent-telemetry">
        <slot name="account">
          <div v-if="account" class="agent-account-line">
            <span
              class="agent-account-dot"
              :class="{
                'agent-account-dot--signed': account.signedIn && !account.expired,
                'agent-account-dot--expired': account.expired,
              }"
              aria-hidden="true"
            />
            <span class="agent-account-label" :title="account.label">
              {{ account.signedIn ? (account.label || t('agentManager.accountSignIn')) : t('agentManager.accountNotSignedIn') }}
            </span>
            <span v-if="account.plan" class="agent-plan-chip">{{ account.plan }}</span>
            <span v-if="account.expired" class="agent-account-expired">
              {{ t('agentManager.accountExpired') }}
            </span>
          </div>
        </slot>

        <div class="agent-telemetry-actions">
          <NButton
            v-if="account && account.canSignIn !== false && (!account.signedIn || account.expired)"
            quaternary
            size="tiny"
            type="primary"
            class="agent-account-action"
            data-testid="agent-sign-in-btn"
            @click="$emit('sign-in')"
          >
            {{ account.actionLabel || (account.expired ? t('agentManager.accountReSignIn') : t('agentManager.accountSignIn')) }}
          </NButton>

          <slot name="quota">
            <button
              v-if="quota"
              type="button"
              class="agent-quota-trigger"
              :class="`agent-quota-trigger--${quotaTone}`"
              :title="quotaTooltip"
              data-testid="agent-quota-btn"
              @click="$emit('open-quota')"
            >
              <span
                class="agent-quota-trigger-dot"
                :class="`agent-quota-trigger-dot--${quotaTone}`"
                aria-hidden="true"
              />
              <span class="agent-quota-trigger-label">{{ t('agentManager.quotaUsage') }}</span>
              <span v-if="quotaSummaryText" class="agent-quota-trigger-value">{{ quotaSummaryText }}</span>
              <svg
                class="agent-quota-trigger-chevron"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          </slot>
        </div>
      </div>

      <div class="agent-row-end">
        <div v-if="$slots.controls" class="agent-controls">
          <slot name="controls" />
        </div>
        <div v-if="$slots.actions" class="agent-actions">
          <slot name="actions" />
        </div>
      </div>
    </div>

    <div v-if="$slots.default" class="agent-row-extra">
      <slot />
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.agent-card {
  container-type: inline-size;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(13px * var(--spacing-scale, 1)) calc(18px * var(--spacing-scale, 1));
  color: $text-primary;
  transition: background-color 150ms ease;

  &:hover {
    background: rgba(var(--text-primary-rgb), 0.025);
  }
}

.agent-card--absent .agent-logo {
  filter: saturate(0.7);
}

.agent-row-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1));
}

.agent-card--with-telemetry .agent-row-main {
  grid-template-columns: minmax(200px, 1fr) minmax(200px, 1.15fr) auto;
}

.agent-identity {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1));
}

.agent-logo {
  width: 36px;
  height: 36px;
  flex: 0 0 auto;
  padding: calc(4px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-light;
  border-radius: calc(var(--radius-component, 10px) * 0.85);
  /* theme-exception: artwork -- A light backplate preserves the existing Agent logos in both brightness presets. */
  background: rgba(255, 255, 255, 0.92);
  object-fit: contain;
}

.agent-identity-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: calc(3px * var(--spacing-scale, 1));
}

.agent-name-row {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(5px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));

  h3 {
    margin: 0;
    font-size: calc(var(--font-size-base, 14px) * 14.5 / 14);
    font-weight: 600;
    letter-spacing: -0.01em;
    line-height: 1.3;
    color: $text-primary;
  }
}

.agent-status-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
}

.agent-status-dot--active {
  background: $success;
}

.agent-status-dot--idle {
  border: 1.5px solid $text-muted;
  background: transparent;
}

.agent-vendor {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  line-height: 1.3;
}

.agent-badges {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-meta-row {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(4px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
  line-height: 1.4;
}

.agent-version {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: $text-secondary;
}

.agent-description {
  margin: 0;
  min-width: 0;
  max-width: 58ch;
  color: $text-secondary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-telemetry {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
}

.agent-account-line {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
}

.agent-account-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: $text-muted;
}

.agent-account-dot--signed {
  background: $success;
}

.agent-account-dot--expired {
  background: $warning;
}

.agent-account-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: $text-primary;
  font-weight: 500;
}

.agent-plan-chip {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  border: var(--border-width, 1px) solid $border-light;
  background: rgba(var(--text-primary-rgb), 0.04);
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;
  line-height: 1.4;
}

.agent-account-expired {
  flex: 0 0 auto;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $warning;
}

.agent-telemetry-actions {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-quota-trigger {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: calc(5px * var(--spacing-scale, 1));
  padding: calc(3px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-light;
  border-radius: 999px;
  background: rgba(var(--text-primary-rgb), 0.035);
  color: $text-primary;
  font-family: inherit;
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease, color 150ms ease;

  &:hover {
    border-color: $border-color;
    background: rgba(var(--text-primary-rgb), 0.065);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }
}

.agent-quota-trigger--warning {
  border-color: rgba(var(--warning-rgb), 0.35);
  background: rgba(var(--warning-rgb), 0.08);
}

.agent-quota-trigger--danger {
  border-color: rgba(var(--error-rgb), 0.35);
  background: rgba(var(--error-rgb), 0.08);
}

.agent-quota-trigger-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: $accent-primary;
}

.agent-quota-trigger-dot--warning {
  background: $warning;
}

.agent-quota-trigger-dot--danger {
  background: $error;
}

.agent-quota-trigger-label {
  color: $text-secondary;
}

.agent-quota-trigger-value {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: $text-primary;
}

.agent-quota-trigger--warning .agent-quota-trigger-value {
  color: $warning;
}

.agent-quota-trigger--danger .agent-quota-trigger-value {
  color: $error;
}

.agent-quota-trigger-chevron {
  flex: 0 0 auto;
  color: $text-muted;
}

.agent-row-end {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: calc(8px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));

  &:not(:has(button, a, .n-switch)) {
    display: none;
  }
}

.agent-controls {
  display: flex;
  align-items: center;
  padding-right: calc(4px * var(--spacing-scale, 1));
}

.agent-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-row-extra {
  padding-left: calc(48px * var(--spacing-scale, 1));
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));

  &:empty {
    display: none;
  }
}

@container (max-width: 720px) {
  .agent-row-main,
  .agent-card--with-telemetry .agent-row-main {
    grid-template-columns: minmax(0, 1fr);
    align-items: stretch;
    gap: calc(10px * var(--spacing-scale, 1));
  }

  .agent-telemetry {
    padding: calc(6px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
    border-radius: calc(var(--radius-component, 10px) * 0.8);
    background: rgba(var(--text-primary-rgb), 0.03);
  }

  .agent-description {
    white-space: normal;
  }

  .agent-row-end {
    justify-content: space-between;
    padding-top: calc(6px * var(--spacing-scale, 1));
    border-top: var(--border-width, 1px) solid $border-light;
  }

  .agent-controls {
    padding-right: 0;
  }

  .agent-row-extra {
    padding-left: 0;
  }
}
</style>
