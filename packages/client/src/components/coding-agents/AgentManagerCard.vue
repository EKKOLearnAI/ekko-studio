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
}>()

const slots = useSlots()
const { t } = useI18n()

const hasTelemetry = computed(() =>
  Boolean(props.account || props.quota || slots.account || slots.quota),
)

const statusTone = computed<'active' | 'idle'>(() =>
  props.builtIn || props.installed ? 'active' : 'idle',
)

const quotaWindows = computed<AgentQuotaWindow[]>(() =>
  (props.quota?.windows || []).slice(0, 2),
)

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function quotaTone(value: number): 'normal' | 'warning' | 'danger' {
  if (value >= 90) return 'danger'
  if (value >= 75) return 'warning'
  return 'normal'
}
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
            <span class="agent-account-label">
              {{ account.signedIn ? (account.label || t('agentManager.accountSignIn')) : t('agentManager.accountNotSignedIn') }}
            </span>
            <span v-if="account.plan" class="agent-plan-chip">{{ account.plan }}</span>
            <span v-if="account.expired" class="agent-account-expired">
              {{ t('agentManager.accountExpired') }}
            </span>
            <NButton
              v-if="!account.signedIn || account.expired"
              quaternary
              size="tiny"
              type="primary"
              class="agent-account-action"
              @click="$emit('sign-in')"
            >
              {{ account.actionLabel || t('agentManager.accountSignIn') }}
            </NButton>
          </div>
        </slot>

        <slot name="quota">
          <div v-if="quota" class="agent-quota-strip">
            <div v-if="quotaWindows.length" class="agent-quota-windows">
              <div
                v-for="win in quotaWindows"
                :key="win.id"
                class="agent-quota-item"
                :title="win.resetText ? `${win.label} · ${win.displayText || `${clampPercent(win.usedPercent)}%`} · ${win.resetText}` : undefined"
              >
                <div class="agent-quota-head">
                  <span class="agent-quota-label">{{ win.label }}</span>
                  <span class="agent-quota-value">{{ win.displayText || `${clampPercent(win.usedPercent)}%` }}</span>
                </div>
                <div class="agent-quota-track" aria-hidden="true">
                  <span
                    class="agent-quota-fill"
                    :class="`agent-quota-fill--${quotaTone(win.usedPercent)}`"
                    :style="{ width: `${clampPercent(win.usedPercent)}%` }"
                  />
                </div>
                <span v-if="win.resetText" class="agent-quota-reset">{{ win.resetText }}</span>
              </div>
            </div>
            <span v-else-if="quota.balanceText" class="agent-quota-balance">
              {{ quota.balanceText }}
            </span>
            <span v-else-if="quota.error" class="agent-quota-error" :title="quota.error">
              {{ quota.error }}
            </span>
          </div>
        </slot>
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
  grid-template-columns: minmax(210px, 1.15fr) minmax(180px, 1.1fr) auto;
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
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-account-line {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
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
  padding: 1px 6px;
  border-radius: 999px;
  border: var(--border-width, 1px) solid $border-light;
  background: rgba(var(--text-primary-rgb), 0.04);
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;
  line-height: 1.4;
}

.agent-account-expired {
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $warning;
}

.agent-quota-strip {
  min-width: 0;
}

.agent-quota-windows {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: calc(10px * var(--spacing-scale, 1));
}

.agent-quota-item {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.agent-quota-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: 1.2;
}

.agent-quota-label {
  color: $text-muted;
}

.agent-quota-value {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: $text-primary;
}

.agent-quota-track {
  height: 4px;
  width: 100%;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(var(--text-primary-rgb), 0.1);
}

.agent-quota-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  transition: width 200ms ease;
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

.agent-quota-reset {
  font-size: calc(var(--font-size-base, 14px) * 10.5 / 14);
  color: $text-muted;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-quota-balance {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: $text-primary;
}

.agent-quota-error {
  display: block;
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  color: $warning;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
