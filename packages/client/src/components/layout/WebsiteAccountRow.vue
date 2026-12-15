<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useWebsiteAccountStore } from '@/stores/website-account'

const { t, locale } = useI18n()
const account = useWebsiteAccountStore()

const appStatus = computed(() => {
  const access = account.entitlements
  if (!access?.hstudio.active) return t('sidebar.accessInactive')
  if (access.hstudio.permanent) return t('sidebar.accessPermanent')
  if (access.mode === 'internal') return t('sidebar.accessInternal')
  if (access.mode === 'public_beta') return t('sidebar.accessBeta')
  return t('sidebar.accessIncluded')
})

const approvalCode = computed(() =>
  account.pending?.approval.slice(0, 8).toUpperCase() || '',
)

const isBusy = computed(() => account.starting || (account.hasViewer && !account.failed))
const disconnectLabel = computed(() =>
  account.pending
    ? t('common.cancel')
    : t(account.cloud ? 'sidebar.cloudLogout' : 'sidebar.websiteForget'),
)

function formatExpiry(timestamp: number, showTime = false) {
  return new Intl.DateTimeFormat(locale.value, showTime
    ? { dateStyle: 'medium', timeStyle: 'short' }
    : { year: 'numeric', month: 'numeric', day: 'numeric' }).format(timestamp)
}

onMounted(() => {
  void account.refresh()
  window.addEventListener('focus', account.refresh)
})
onUnmounted(() => window.removeEventListener('focus', account.refresh))
</script>

<template>
  <div class="website-row" aria-live="polite">
    <!-- Pending browser confirmation -->
    <template v-if="account.pending">
      <div class="website-header">
        <span class="website-badge" aria-hidden="true">
          <svg class="website-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6.5 19a5.5 5.5 0 0 1-.9-10.93A7 7 0 0 1 19 10a4.5 4.5 0 0 1-.5 9Z" />
          </svg>
          <span class="website-status-dot is-pending" />
        </span>
        <div class="website-meta">
          <span class="website-title">{{ t('sidebar.websitePendingTitle') }}</span>
          <span class="website-sub">{{ t('sidebar.websitePendingHint') }}</span>
        </div>
        <button type="button" class="website-cancel" :aria-label="disconnectLabel" :title="disconnectLabel"
          @click="account.disconnect">
          {{ t('common.cancel') }}
        </button>
      </div>
      <a class="website-code-card" data-theme-surface="input" :href="account.href" target="_blank" rel="noopener noreferrer">
        <span class="website-code-meta">
          <span class="website-code-label">{{ t('sidebar.websiteCode') }}</span>
          <bdi class="website-code">{{ approvalCode }}</bdi>
        </span>
        <svg class="website-ext-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7 17 17 7" />
          <path d="M7 7h10v10" />
        </svg>
      </a>
    </template>

    <!-- Signed in -->
    <template v-else-if="account.label">
      <div class="website-header">
        <a class="website-account-link" :href="account.href" target="_blank" rel="noopener noreferrer">
          <span class="website-badge" aria-hidden="true">
            <svg class="website-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6.5 19a5.5 5.5 0 0 1-.9-10.93A7 7 0 0 1 19 10a4.5 4.5 0 0 1-.5 9Z" />
            </svg>
            <span class="website-status-dot" :class="account.entitlementsFailed || account.failed ? 'is-error' : 'is-active'" />
          </span>
          <span class="website-meta">
            <bdi class="website-name" :title="account.label">{{ account.label }}</bdi>
            <span class="website-label">
              <span class="website-label-text">{{ t('sidebar.websiteAccount') }}</span>
              <svg class="website-ext-icon" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M7 17 17 7" />
                <path d="M7 7h10v10" />
              </svg>
            </span>
          </span>
        </a>
        <button v-if="account.hasViewer" type="button" class="website-forget"
          :aria-label="disconnectLabel" :title="disconnectLabel" @click="account.disconnect">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
        </button>
      </div>

      <dl v-if="account.entitlements" class="website-entitlements" :aria-label="t('sidebar.accountEntitlements')">
        <dt>{{ t('sidebar.appAccess') }}</dt>
        <dd :class="{ active: account.entitlements.hstudio.active }"
          :title="account.entitlements.hstudio.expiresAt ? formatExpiry(account.entitlements.hstudio.expiresAt, true) : undefined">
          {{ appStatus }}
        </dd>
        <dt>{{ t('sidebar.cloudAccess') }}</dt>
        <dd :class="{ active: account.entitlements.cloud.active }">
          <template v-if="!account.entitlements.cloud.active">{{ t('sidebar.accessInactive') }}</template>
          <time v-else-if="account.entitlements.cloud.expiresAt"
            :datetime="new Date(account.entitlements.cloud.expiresAt).toISOString()"
            :title="formatExpiry(account.entitlements.cloud.expiresAt, true)">
            {{ t('sidebar.accessUntil', { date: formatExpiry(account.entitlements.cloud.expiresAt) }) }}
          </time>
          <template v-else>{{ t('sidebar.accessActive') }}</template>
        </dd>
      </dl>

      <button v-else-if="account.entitlementsFailed" type="button" class="website-retry" @click="account.refresh">
        <span class="website-retry-msg">{{ t('sidebar.accessUnavailable') }}</span>
        <span class="website-retry-cta">{{ t('common.retry') }}</span>
      </button>
    </template>

    <!-- Signed out / loading / unreachable -->
    <template v-else>
      <div class="website-header">
        <span class="website-badge" aria-hidden="true">
          <svg class="website-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6.5 19a5.5 5.5 0 0 1-.9-10.93A7 7 0 0 1 19 10a4.5 4.5 0 0 1-.5 9Z" />
          </svg>
          <span v-if="account.failed" class="website-status-dot is-error" />
        </span>
        <div class="website-meta">
          <div class="website-title-row">
            <span class="website-title">EkkoCloud</span>
            <span v-if="!isBusy && !account.failed" class="website-state-chip">{{ t('sidebar.websiteNotSignedIn') }}</span>
          </div>
          <span class="website-sub">{{ t('sidebar.websiteHint') }}</span>
        </div>
        <button v-if="account.hasViewer" type="button" class="website-forget"
          :aria-label="disconnectLabel" :title="disconnectLabel" @click="account.disconnect">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
        </button>
      </div>

      <button class="website-cta" type="button" :disabled="isBusy"
        @click="account.hasViewer ? account.refresh() : account.signIn()">
        <span>{{ account.failed ? t('common.retry') : isBusy ? t('common.loading') : t('sidebar.websiteLogin') }}</span>
        <svg v-if="!account.failed && !isBusy" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7 17 17 7" />
          <path d="M7 7h10v10" />
        </svg>
      </button>
    </template>

    <span v-if="account.failed" class="website-error" role="alert">{{ t('sidebar.websiteFailed') }}</span>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.website-row {
  display: flex;
  flex-direction: column;
  gap: calc(9px * var(--spacing-scale, 1));
  padding: calc(10px * var(--spacing-scale, 1));
  background: rgba(var(--text-primary-rgb), 0.045);
  border: var(--border-width, 1px) solid $border-light;
  border-radius: $radius-md;
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  min-width: 0;
}

.website-header {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  min-width: 0;
}

.website-account-link {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  color: inherit;
  text-decoration: none;
  border-radius: $radius-sm;
  transition: color $transition-fast;

  &:hover {
    .website-name,
    .website-label {
      color: $accent-primary;
    }

    .website-ext-icon {
      transform: translate(1px, -1px);
    }
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }
}

.website-badge {
  position: relative;
  width: 26px;
  height: 26px;
  border-radius: $radius-sm;
  background: var(--theme-input-bg, $bg-input);
  border: var(--border-width, 1px) solid $border-color;
  color: $text-primary;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.website-status-dot {
  position: absolute;
  inset-inline-end: -2px;
  bottom: -2px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1.5px solid $bg-secondary;

  &.is-active {
    background: $success;
  }

  &.is-pending {
    background: $warning;
    animation: website-pending-pulse 1.8s ease-in-out infinite;
  }

  &.is-error {
    background: $error;
  }
}

@keyframes website-pending-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

@media (prefers-reduced-motion: reduce) {
  .website-status-dot.is-pending {
    animation: none;
  }
}

.website-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.website-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.website-title,
.website-name {
  min-width: 0;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  font-weight: 600;
  line-height: 1.3;
  color: $text-primary;
}

.website-state-chip {
  flex-shrink: 0;
  font-size: calc(var(--font-size-base, 14px) * 10.5 / 14);
  color: $text-secondary;
  line-height: 1.2;
}

.website-sub,
.website-label {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  max-width: 100%;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: 1.35;
  color: $text-secondary;
  transition: color $transition-fast;
}

.website-sub,
.website-label-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.website-ext-icon {
  flex-shrink: 0;
  transition: transform $transition-fast;
}

.website-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 30px;
  padding: 5px 10px;
  border: none;
  border-radius: $radius-sm;
  background: $accent-primary;
  color: var(--text-on-accent);
  font: inherit;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  font-weight: 500;
  cursor: pointer;
  transition: background-color $transition-fast, opacity $transition-fast;

  &:hover:not(:disabled) {
    background: $accent-hover;
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }

  &:disabled {
    opacity: 0.6;
    cursor: wait;
  }
}

.website-code-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  background: var(--theme-input-bg, $bg-input);
  border: var(--border-width, 1px) solid $border-color;
  border-radius: $radius-sm;
  color: $text-primary;
  text-decoration: none;
  transition: border-color $transition-fast;

  &:hover {
    border-color: $accent-muted;

    .website-ext-icon {
      transform: translate(1px, -1px);
    }
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }
}

.website-code-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.website-code-label {
  font-size: calc(var(--font-size-base, 14px) * 10.5 / 14);
  color: $text-secondary;
  line-height: 1.25;
}

.website-code {
  font-family: var(--font-code, $font-code);
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 600;
  letter-spacing: 0.08em;
  font-variant-numeric: tabular-nums;
  color: $text-primary;
}

.website-cancel {
  flex-shrink: 0;
  padding: 3px 6px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: $text-secondary;
  font: inherit;
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  cursor: pointer;
  transition: background-color $transition-fast, color $transition-fast;

  &:hover {
    background: rgba(var(--accent-primary-rgb), 0.08);
    color: $text-primary;
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }
}

.website-forget {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: $text-muted;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color $transition-fast, color $transition-fast;

  &:hover {
    background: rgba(var(--error-rgb), 0.1);
    color: $error;
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }
}

.website-entitlements {
  display: grid;
  grid-template-columns: fit-content(45%) minmax(0, 1fr);
  gap: 5px 8px;
  align-items: baseline;
  margin: 0;
  padding-top: calc(8px * var(--spacing-scale, 1));
  border-top: var(--border-width, 1px) solid $border-color;
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  overflow-wrap: anywhere;
  text-wrap: pretty;

  dt {
    color: $text-secondary;
  }

  dd {
    margin: 0;
    text-align: end;
    color: $text-muted;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  dd.active {
    color: $success;

    &::before {
      content: '';
      display: inline-block;
      width: 5.5px;
      height: 5.5px;
      margin-inline-end: 5px;
      border-radius: 50%;
      background: currentColor;
      vertical-align: 1px;
    }
  }
}

.website-retry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: $radius-sm;
  background: rgba(var(--error-rgb), 0.1);
  color: $error;
  font: inherit;
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  text-align: start;
  cursor: pointer;
  transition: background-color $transition-fast;

  &:hover {
    background: rgba(var(--error-rgb), 0.16);
  }

  &:focus-visible {
    outline: 2px solid $error;
    outline-offset: 2px;
  }
}

.website-retry-msg {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.website-retry-cta {
  flex-shrink: 0;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.website-error {
  padding: 5px 8px;
  border-radius: $radius-sm;
  background: rgba(var(--error-rgb), 0.1);
  color: $error;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: 1.4;
}
</style>
