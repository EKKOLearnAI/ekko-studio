<script setup lang="ts">
import { computed, useSlots } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentAccountSummary, AgentQuotaSummary } from './agent-manager-types'
import { useAgentQuotaWindows } from './use-agent-quota-windows'

const props = defineProps<{
  name: string
  logo: string
  vendor?: string
  version?: string
  description?: string
  installed?: boolean
  builtIn?: boolean
  aligned?: boolean
  account?: AgentAccountSummary
  quota?: AgentQuotaSummary
}>()

defineEmits<{
  'sign-in': []
  'open-quota': []
}>()

const slots = useSlots()
const { t } = useI18n()

const displayVendor = computed(() => {
  const v = props.vendor?.trim()
  if (!v) return ''
  return v.toLowerCase() === props.name.trim().toLowerCase() ? '' : v
})

const IGNORED_PLAN_LABELS = new Set(['none', 'null', 'undefined', 'unknown', 'n/a', 'default'])

const displayPlan = computed(() => {
  const p = props.account?.plan?.trim()
  if (!p) return ''
  return IGNORED_PLAN_LABELS.has(p.toLowerCase()) ? '' : p
})

const hasTelemetry = computed(() =>
  Boolean(props.account || props.quota || slots.account || slots.quota),
)

const statusTone = computed<'active' | 'idle'>(() =>
  props.builtIn || props.installed ? 'active' : 'idle',
)

const windows = useAgentQuotaWindows(() => props.quota?.windows)
const limitingWindow = computed(() => {
  if (!windows.value.length) return undefined
  return windows.value.reduce((least, win) => win.usedPercent > least.usedPercent ? win : least)
})
const quotaTone = computed(() => {
  if (props.quota?.statusText) return 'warning'
  return limitingWindow.value?.tone || (props.quota?.error ? 'warning' : 'normal')
})
const quotaTooltip = computed(() => {
  if (props.quota?.statusText) return props.quota.error
  if (windows.value.length) return windows.value.map(win => `${win.label} ${win.remainingText}`).join(' · ')
  return props.quota?.error || props.quota?.balanceText || props.quota?.extraUsageText
})

const showSignInButton = computed(() =>
  // Recoverable quota failures keep the modal reachable for both refresh and sign-in.
  Boolean(!props.quota?.statusText && props.account && props.account.canSignIn !== false && (!props.account.signedIn || props.account.expired)),
)
</script>

<template>
  <section
    class="agent-card coding-agent-card"
    :class="{
      'agent-card--installed': builtIn || installed,
      'agent-card--absent': !builtIn && !installed,
      'agent-card--aligned': aligned,
      'agent-card--with-telemetry': hasTelemetry,
    }"
  >
    <div class="agent-row-main">
      <div class="agent-identity">
        <img :src="logo" alt="" class="agent-logo" />
        <div class="agent-identity-text">
          <div class="agent-name-row">
            <h3>{{ name }}</h3>
            <span v-if="displayVendor" class="agent-vendor">{{ displayVendor }}</span>
            <span v-if="$slots.badges" class="agent-badges">
              <slot name="badges" />
            </span>
          </div>

          <div v-if="version || description || $slots.summary" class="agent-meta-row">
            <span
              v-if="!builtIn && !installed"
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

      <div
        v-if="aligned || hasTelemetry"
        class="agent-telemetry"
        :class="{ 'agent-telemetry--empty': !hasTelemetry }"
        data-slot="agent-telemetry"
      >
        <div class="agent-col-account">
          <slot name="account">
            <div v-if="account" class="agent-account-line">
              <span class="agent-account-user">
                <span
                  class="agent-account-dot"
                  :class="{
                    'agent-account-dot--signed': account.signedIn && !account.expired,
                    'agent-account-dot--expired': account.expired,
                  }"
                  aria-hidden="true"
                />
                <span
                  class="agent-account-label"
                  :class="{ 'agent-account-label--muted': !account.signedIn }"
                  :title="account.label"
                >
                  {{ account.signedIn ? (account.label || t('agentManager.accountSignIn')) : t('agentManager.accountNotSignedIn') }}
                </span>
              </span>
              <span v-if="displayPlan" class="agent-plan-chip" :title="displayPlan">{{ displayPlan }}</span>
              <span v-if="account.expired" class="agent-account-expired">
                {{ t('agentManager.accountExpired') }}
              </span>
            </div>
          </slot>
        </div>

        <div class="agent-col-quota">
          <button
            v-if="showSignInButton"
            type="button"
            class="agent-signin-pill"
            data-testid="agent-sign-in-btn"
            @click="$emit('sign-in')"
          >
            {{ account?.actionLabel || (account?.expired ? t('agentManager.accountReSignIn') : t('agentManager.accountSignIn')) }}
          </button>

          <slot name="quota">
            <button
              v-if="quota && !showSignInButton"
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
              <span class="agent-quota-trigger-text">
                <span v-if="quota.statusText" class="agent-quota-trigger-label">{{ quota.statusText }}</span>
                <template v-else-if="limitingWindow">
                  <span class="agent-quota-trigger-label">{{ limitingWindow.label }}</span>
                  <span class="agent-quota-trigger-value">{{ limitingWindow.remainingText }}</span>
                </template>
                <template v-else-if="quota.balanceText">
                  <span class="agent-quota-trigger-label">{{ t('agentManager.quotaBalance') }}</span>
                  <span class="agent-quota-trigger-value">{{ quota.balanceText }}</span>
                </template>
                <span v-else class="agent-quota-trigger-label">
                  {{ quota.dashboardUrl || quota.hasTerminal || quota.extraUsageText ? t('agentManager.quotaUsage') : t('agentManager.quotaNoReading') }}
                </span>
              </span>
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
@use '@/styles/agent-list-layout' as agent-list;

.agent-card {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(12px * var(--spacing-scale, 1)) calc(18px * var(--spacing-scale, 1));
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
  gap: calc(10px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1));
}

.agent-card--with-telemetry .agent-row-main {
  grid-template-columns: minmax(190px, 1.05fr) minmax(240px, 1.25fr) auto;
}

.agent-card--aligned .agent-row-main {
  grid-template-columns: agent-list.$columns;
}

.agent-identity {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1));
}

.agent-logo {
  width: 34px;
  height: 34px;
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
  gap: calc(2px * var(--spacing-scale, 1));
}

.agent-name-row {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(5px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1));

  h3 {
    margin: 0;
    font-size: calc(var(--font-size-base, 14px) * 14 / 14);
    font-weight: 600;
    letter-spacing: -0.01em;
    line-height: 1.3;
    color: $text-primary;
  }
}

.agent-status-dot {
  width: 6px;
  height: 6px;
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
  gap: calc(5px * var(--spacing-scale, 1));
}

.agent-meta-row {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(4px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  line-height: 1.35;
}

.agent-version {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: $text-muted;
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
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: center;
  gap: calc(10px * var(--spacing-scale, 1));
}

.agent-col-account {
  min-width: 0;
  max-width: 100%;
}

.agent-col-quota {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  min-width: 0;
}

.agent-account-line {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: calc(6px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $text-secondary;
}

.agent-account-user {
  display: inline-flex;
  align-items: center;
  gap: inherit;
  max-width: 100%;
  min-width: 0;
}

.agent-account-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: $text-muted;
  opacity: 0.55;
}

.agent-account-dot--signed {
  background: $success;
  opacity: 1;
}

.agent-account-dot--expired {
  background: $warning;
  opacity: 1;
}

.agent-account-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: $text-primary;
  font-weight: 500;
}

.agent-account-label--muted {
  color: $text-muted;
  font-weight: 400;
}

.agent-plan-chip {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

.agent-signin-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: calc(3px * var(--spacing-scale, 1)) calc(11px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: 999px;
  background: transparent;
  color: $text-primary;
  font-family: inherit;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease;

  &:hover {
    border-color: $accent-primary;
    background: rgba(var(--text-primary-rgb), 0.05);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }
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
  max-width: 100%;
  text-align: start;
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

.agent-quota-trigger-text {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  min-width: 0;
  column-gap: inherit;
}

.agent-quota-trigger-label,
.agent-quota-trigger-value {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  flex-wrap: nowrap;
  gap: calc(6px * var(--spacing-scale, 1));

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
  justify-content: flex-end;
  gap: calc(6px * var(--spacing-scale, 1));
}

.agent-row-extra {
  padding-left: calc(46px * var(--spacing-scale, 1));
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));

  &:empty {
    display: none;
  }
}

@container (max-width: #{agent-list.$stack-at}) {
  .agent-row-main,
  .agent-card--with-telemetry .agent-row-main,
  .agent-card--aligned .agent-row-main {
    grid-template-columns: minmax(0, 1fr);
    align-items: stretch;
    gap: calc(10px * var(--spacing-scale, 1));
  }

  .agent-telemetry {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    padding: calc(6px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
    border-radius: calc(var(--radius-component, 10px) * 0.8);
    background: rgba(var(--text-primary-rgb), 0.03);
  }

  .agent-telemetry--empty {
    display: none;
  }

  .agent-col-quota {
    max-width: 100%;
  }

  .agent-description {
    white-space: normal;
  }

  .agent-row-end {
    justify-content: space-between;
    flex-wrap: wrap;
    padding-top: calc(6px * var(--spacing-scale, 1));
    border-top: var(--border-width, 1px) solid $border-light;
  }

  .agent-controls {
    padding-right: 0;
  }

  .agent-actions {
    justify-content: flex-start;
  }

  .agent-row-extra {
    padding-left: 0;
  }
}
</style>
