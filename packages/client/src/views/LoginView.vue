<script setup lang="ts">
import { deploymentUrl } from '@/utils/deployment-url'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { clearApiKey, hasApiKey, setApiKey } from '@/api/client'
import { fetchAuthStatus, loginWithPassword } from '@/api/studio/auth'
import LanguageSwitch from '@/components/layout/LanguageSwitch.vue'
import ThemeSwitch from '@/components/layout/ThemeSwitch.vue'
import { useTheme } from '@/composables/useTheme'
import { copyToClipboard } from '@/utils/clipboard'
import { desktopBridge, isDesktopShell } from '@/utils/desktop-bridge'
import { resolveLoginRedirect } from '@/utils/login-redirect'

const LOCK_CLEAR_COMMAND = 'hermes-web-ui clear-login-locks --restart'
const PASSWORD_RESET_COMMAND = 'hermes-web-ui reset-default-login'

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const { activateUserTheme, isComic } = useTheme()

const username = ref('')
const password = ref('')
const showPassword = ref(false)
const loading = ref(false)
const errorMsg = ref('')
const showLockResetHint = ref(false)
const copiedCommand = ref('')

let copyTimer: ReturnType<typeof setTimeout> | null = null

const bridge = desktopBridge()
const desktopShell = isDesktopShell() && bridge?.remoteMode !== true
const hasDesktopWindowButtons = computed(
  () => isDesktopShell() && (bridge?.platform === 'win32' || bridge?.platform === 'linux'),
)

if (desktopShell) {
  // Desktop login is a recovery path. Drop stale JWTs before any background
  // request can reuse them and show an unrelated expiry notice.
  clearApiKey()
} else if (hasApiKey()) {
  router.replace(resolveLoginRedirect(route.query.redirect))
}

onMounted(async () => {
  try {
    await fetchAuthStatus()
  } catch {
    // Login remains available; the submit request will surface connection errors.
  }
})

onBeforeUnmount(() => {
  if (copyTimer) clearTimeout(copyTimer)
})

function clearError() {
  if (errorMsg.value) errorMsg.value = ''
}

function togglePasswordVisibility() {
  showPassword.value = !showPassword.value
}

async function copyCommand(command: string) {
  const ok = await copyToClipboard(command)
  if (!ok) return
  copiedCommand.value = command
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    if (copiedCommand.value === command) copiedCommand.value = ''
  }, 2000)
}

async function handleLogin() {
  await handlePasswordLogin()
}

async function handlePasswordLogin() {
  if (loading.value) return
  if (!username.value.trim() || !password.value) {
    errorMsg.value = t('login.credentialsRequired')
    return
  }

  loading.value = true
  errorMsg.value = ''
  showLockResetHint.value = false

  try {
    const session = await loginWithPassword(username.value.trim(), password.value)
    setApiKey(session.token)
    activateUserTheme(session.userId, session.theme)
    await router.replace(resolveLoginRedirect(route.query.redirect))
  } catch (err: any) {
    if (err.status === 429 || err.status === 503) {
      errorMsg.value = t('login.tooManyAttempts')
      showLockResetHint.value = true
    } else {
      errorMsg.value = err.message || t('login.invalidCredentials')
    }
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="login-view" :class="{ 'login-view--comic': isComic }">
    <div class="login-backdrop" aria-hidden="true">
      <div class="login-backdrop__wash" />
      <div class="login-backdrop__grid" />
      <svg class="login-backdrop__dial" viewBox="0 0 600 600" fill="none">
        <circle cx="300" cy="300" r="212" stroke="currentColor" stroke-width="1" stroke-dasharray="3 11" />
        <circle cx="300" cy="300" r="256" stroke="currentColor" stroke-width="1" opacity="0.55" />
        <circle cx="300" cy="300" r="292" stroke="currentColor" stroke-width="0.75" stroke-dasharray="1 9" opacity="0.4" />
        <line x1="300" y1="26" x2="300" y2="54" stroke="currentColor" stroke-width="1.2" />
        <line x1="574" y1="300" x2="546" y2="300" stroke="currentColor" stroke-width="1.2" />
        <line x1="300" y1="574" x2="300" y2="546" stroke="currentColor" stroke-width="1.2" />
        <line x1="26" y1="300" x2="54" y2="300" stroke="currentColor" stroke-width="1.2" />
      </svg>
    </div>

    <div
      class="login-toolbar"
      :class="{ 'login-toolbar--desktop-offset': hasDesktopWindowButtons }"
      data-theme-surface="card"
    >
      <ThemeSwitch />
      <span class="login-toolbar__divider" aria-hidden="true" />
      <LanguageSwitch size="small" />
    </div>

    <main class="login-stage">
      <section class="login-card" data-theme-surface="card" aria-labelledby="login-heading">
        <header class="login-header">
          <div class="login-emblem">
            <svg class="login-emblem__orbit" viewBox="0 0 96 96" fill="none" aria-hidden="true">
              <circle cx="48" cy="48" r="45" stroke="currentColor" stroke-width="1" stroke-dasharray="2 6" />
              <path d="M48 3v5M93 48h-5M48 93v-5M3 48h5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </svg>
            <div class="login-emblem__frame">
              <img
                class="login-emblem__img"
                :src="deploymentUrl('/logo.png')"
                alt="Ekko Studio"
                width="60"
                height="60"
                draggable="false"
              />
            </div>
          </div>

          <p class="login-kicker">{{ t('login.workspaceTagline') }}</p>
          <h1 id="login-heading" class="login-title">{{ t('login.title') }}</h1>
          <p class="login-desc">{{ t('login.description') }}</p>
        </header>

        <form class="login-form" novalidate @submit.prevent="handleLogin">
          <div class="login-field">
            <label class="login-label" for="login-username">{{ t('login.username') }}</label>
            <div
              class="login-input-wrap"
              :class="{ 'login-input-wrap--error': !!errorMsg && !username.trim() }"
              data-theme-surface="input"
            >
              <span class="login-input-icon" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M20 21a8 8 0 0 0-16 0" />
                  <circle cx="12" cy="8" r="4" />
                </svg>
              </span>
              <input
                id="login-username"
                v-model="username"
                type="text"
                class="login-input"
                :placeholder="t('login.usernamePlaceholder')"
                autocomplete="username"
                autocapitalize="none"
                spellcheck="false"
                autofocus
                :disabled="loading"
                @input="clearError"
              />
            </div>
          </div>

          <div class="login-field">
            <label class="login-label" for="login-password">{{ t('login.passwordPlaceholder') }}</label>
            <div
              class="login-input-wrap"
              :class="{ 'login-input-wrap--error': !!errorMsg && !password }"
              data-theme-surface="input"
            >
              <span class="login-input-icon" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="4" y="11" width="16" height="10" rx="2" />
                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                </svg>
              </span>
              <input
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                class="login-input"
                :placeholder="t('login.passwordPlaceholder')"
                autocomplete="current-password"
                :disabled="loading"
                @input="clearError"
              />
              <button
                type="button"
                class="login-visibility-btn"
                :aria-label="showPassword ? t('login.hidePassword') : t('login.showPassword')"
                :aria-pressed="showPassword"
                :title="showPassword ? t('login.hidePassword') : t('login.showPassword')"
                :disabled="loading"
                @click="togglePasswordVisibility"
              >
                <svg v-if="showPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-10-8-10-8a18.45 18.45 0 0 1 5.06-5.94" />
                  <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19" />
                  <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
                  <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M2 12s3-8 10-8 10 8 10 8-3 8-10 8-10-8-10-8Z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </button>
            </div>
          </div>

          <div v-if="errorMsg" class="login-error" role="alert">
            <svg class="login-error__icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{{ errorMsg }}</span>
          </div>

          <div v-if="showLockResetHint" class="login-lock-hint">
            <template v-if="desktopShell">
              <p class="login-lock-hint__text">{{ t('login.desktopLockResetHint') }}</p>
            </template>
            <template v-else>
              <p class="login-lock-hint__text">{{ t('login.lockResetHint') }}</p>
              <div class="login-lock-cmd">
                <code>{{ LOCK_CLEAR_COMMAND }}</code>
                <button
                  type="button"
                  class="login-copy-btn"
                  :aria-label="copiedCommand === LOCK_CLEAR_COMMAND ? t('common.copied') : t('common.copy')"
                  :title="copiedCommand === LOCK_CLEAR_COMMAND ? t('common.copied') : t('common.copy')"
                  @click="copyCommand(LOCK_CLEAR_COMMAND)"
                >
                  <svg v-if="copiedCommand === LOCK_CLEAR_COMMAND" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                  <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </div>
              <p class="login-lock-hint__text">{{ t('login.defaultLoginResetHint') }}</p>
              <div class="login-lock-cmd">
                <code>{{ PASSWORD_RESET_COMMAND }}</code>
                <button
                  type="button"
                  class="login-copy-btn"
                  :aria-label="copiedCommand === PASSWORD_RESET_COMMAND ? t('common.copied') : t('common.copy')"
                  :title="copiedCommand === PASSWORD_RESET_COMMAND ? t('common.copied') : t('common.copy')"
                  @click="copyCommand(PASSWORD_RESET_COMMAND)"
                >
                  <svg v-if="copiedCommand === PASSWORD_RESET_COMMAND" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                  <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </div>
            </template>
          </div>

          <button type="submit" class="login-btn" :disabled="loading">
            <span v-if="loading" class="login-spinner" aria-hidden="true" />
            <span>{{ loading ? t('login.signingIn') : t('login.submit') }}</span>
            <svg
              v-if="!loading"
              class="login-btn__arrow"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="13 6 19 12 13 18" />
            </svg>
          </button>
        </form>

        <footer class="login-footer">
          <svg class="login-footer__icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="16" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12.01" y2="8" />
          </svg>
          <p class="login-default-hint">{{ t('login.defaultCredentialsHint') }}</p>
        </footer>
      </section>
    </main>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.login-view {
  position: relative;
  isolation: isolate;
  width: 100%;
  height: calc(100 * var(--vh));
  overflow-x: hidden;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.login-backdrop {
  position: fixed;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  overflow: hidden;
}

.login-backdrop__wash {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(circle at 18% 18%, rgba(var(--accent-primary-rgb), 0.085), transparent 44%),
    radial-gradient(circle at 84% 82%, rgba(var(--accent-primary-rgb), 0.07), transparent 42%),
    radial-gradient(circle at 50% 0%, rgba(var(--text-primary-rgb), 0.035), transparent 55%);
}

.login-backdrop__grid {
  position: absolute;
  inset: 0;
  background-image: radial-gradient(rgba(var(--text-primary-rgb), 0.075) 1px, transparent 1px);
  background-size: 24px 24px;
  -webkit-mask-image: radial-gradient(ellipse 68% 68% at 50% 48%, rgba(var(--text-primary-rgb), 0.9), transparent 82%);
  mask-image: radial-gradient(ellipse 68% 68% at 50% 48%, rgba(var(--text-primary-rgb), 0.9), transparent 82%);
}

.login-backdrop__dial {
  position: absolute;
  top: 50%;
  left: 50%;
  width: min(860px, 120vmin);
  height: min(860px, 120vmin);
  transform: translate(-50%, -50%);
  color: rgba(var(--text-primary-rgb), 0.065);
}

.login-toolbar {
  position: fixed;
  top: 18px;
  inset-inline-end: 20px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px 4px 6px;
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 999px);
  background: $bg-card;
  box-shadow: var(--composer-shadow);
  -webkit-app-region: no-drag;

  &--desktop-offset {
    top: 54px;
  }

  :deep(.language-switch) {
    min-width: 112px;
  }

  :deep(.n-base-selection) {
    border-radius: 999px;
  }

  :deep(.n-base-selection:not(.n-base-selection--active) .n-base-selection__border) {
    border-color: transparent;
  }

  @media (max-width: $breakpoint-mobile) {
    top: 12px;
    inset-inline-end: 12px;
  }
}

.login-toolbar__divider {
  width: 1px;
  height: 16px;
  background: $border-light;
}

.login-stage {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(72px * var(--spacing-scale, 1)) calc(18px * var(--spacing-scale, 1)) calc(32px * var(--spacing-scale, 1));
}

.login-card {
  position: relative;
  width: min(100%, 416px);
  padding: calc(36px * var(--spacing-scale, 1)) calc(34px * var(--spacing-scale, 1)) calc(26px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 20px);
  background: $bg-card;
  box-shadow: var(--overlay-shadow);
  animation: login-card-enter 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;

  @media (max-width: $breakpoint-mobile) {
    padding: calc(28px * var(--spacing-scale, 1)) calc(22px * var(--spacing-scale, 1)) calc(22px * var(--spacing-scale, 1));
  }
}

.login-header {
  text-align: center;
  margin-bottom: calc(26px * var(--spacing-scale, 1));
}

.login-emblem {
  position: relative;
  width: 94px;
  height: 94px;
  margin: 0 auto calc(14px * var(--spacing-scale, 1));
  display: grid;
  place-items: center;
}

.login-emblem__orbit {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  color: rgba(var(--text-primary-rgb), 0.22);
}

.login-emblem__frame {
  position: relative;
  width: 62px;
  height: 62px;
  padding: 3px;
  border-radius: 17px;
  border: var(--border-width, 1px) solid rgba(var(--text-primary-rgb), 0.16);
  box-shadow: var(--composer-shadow);
  display: grid;
  place-items: center;
}

.login-emblem__img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 13px;
  object-fit: cover;
}

.login-kicker {
  margin: 0 0 6px;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-weight: 600;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: $text-muted;
}

.login-title {
  margin: 0 0 8px;
  font-size: calc(var(--font-size-base, 14px) * 24 / 14);
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.2;
  color: $text-primary;
}

.login-desc {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 13.5 / 14);
  color: $text-secondary;
  line-height: var(--line-height, 1.55);
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: calc(16px * var(--spacing-scale, 1));
}

.login-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-align: start;
}

.login-label {
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  font-weight: 500;
  color: $text-secondary;
  padding-inline-start: 2px;
}

.login-input-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 calc(12px * var(--spacing-scale, 1));
  min-height: 44px;
  border: var(--border-width, 1px) solid var(--input-border-color);
  border-radius: var(--radius-component, 11px);
  background: $bg-input;
  transition:
    border-color $transition-fast,
    box-shadow $transition-fast,
    background-color $transition-fast;

  &:hover {
    border-color: var(--input-border-hover-color);
  }

  &:focus-within {
    border-color: var(--composer-border-focus-color);
    box-shadow: var(--composer-shadow-focus);

    .login-input-icon {
      color: $text-primary;
    }
  }

  &--error {
    border-color: rgba(var(--error-rgb), 0.6);
  }
}

.login-input-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: $text-muted;
  transition: color $transition-fast;
}

.login-input {
  flex: 1;
  min-width: 0;
  height: 42px;
  padding: 0;
  border: none;
  background: transparent;
  color: $text-primary;
  font-family: $font-ui;
  font-size: calc(var(--font-size-base, 14px) * 14.5 / 14);
  outline: none;

  &::placeholder {
    color: $text-muted;
  }

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
}

.login-visibility-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: $text-muted;
  cursor: pointer;
  transition: color $transition-fast, background-color $transition-fast;

  &:hover:not(:disabled) {
    color: $text-primary;
    background: rgba(var(--text-primary-rgb), 0.06);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.login-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--error-rgb), 0.28);
  border-radius: var(--radius-component, 10px);
  background: rgba(var(--error-rgb), 0.07);
  color: $error;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  line-height: 1.45;
  text-align: start;
}

.login-error__icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.login-lock-hint {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--warning-rgb), 0.35);
  border-radius: var(--radius-component, 10px);
  background: rgba(var(--warning-rgb), 0.08);
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, 1.5);
  text-align: start;
}

.login-lock-hint__text {
  margin: 0;
}

.login-lock-cmd {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border: var(--border-width, 1px) solid rgba(var(--text-primary-rgb), 0.1);
  border-radius: 8px;
  background: rgba(var(--text-primary-rgb), 0.04);

  code {
    flex: 1;
    min-width: 0;
    color: $text-primary;
    font-family: var(--font-code, $font-code);
    font-size: calc(var(--font-size-base, 14px) * 11 / 14);
    white-space: nowrap;
    overflow-x: auto;
  }
}

.login-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: $text-secondary;
  cursor: pointer;
  transition: color $transition-fast, background-color $transition-fast;

  &:hover {
    color: $text-primary;
    background: rgba(var(--text-primary-rgb), 0.08);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }
}

.login-btn {
  margin-top: 4px;
  width: 100%;
  min-height: 44px;
  padding: calc(11px * var(--spacing-scale, 1)) calc(18px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid transparent;
  border-radius: var(--radius-component, 11px);
  background: $text-primary;
  color: var(--text-on-accent);
  font-size: calc(var(--font-size-base, 14px) * 14.5 / 14);
  font-weight: 600;
  letter-spacing: 0.01em;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition:
    background-color $transition-fast,
    transform $transition-fast,
    opacity $transition-fast,
    box-shadow $transition-fast;

  &:hover:not(:disabled) {
    background: $accent-hover;

    .login-btn__arrow {
      transform: translateX(2px);
    }
  }

  &:active:not(:disabled) {
    transform: translateY(1px);
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 2px;
  }

  &:disabled {
    opacity: 0.58;
    cursor: not-allowed;
  }
}

.login-btn__arrow {
  transition: transform $transition-fast;
}

:global(html[dir='rtl']) .login-btn__arrow {
  transform: scaleX(-1);
}

:global(html[dir='rtl']) .login-btn:hover:not(:disabled) .login-btn__arrow {
  transform: scaleX(-1) translateX(2px);
}

.login-spinner {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-top-color: transparent;
  animation: login-spin 0.7s linear infinite;
}

.login-footer {
  margin-top: calc(22px * var(--spacing-scale, 1));
  padding-top: calc(16px * var(--spacing-scale, 1));
  border-top: var(--border-width, 1px) solid $border-light;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: $text-muted;
}

.login-footer__icon {
  flex-shrink: 0;
  opacity: 0.85;
}

.login-default-hint {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  line-height: 1.45;
  text-align: center;
}

.login-view--comic {
  .login-card,
  .login-toolbar {
    border-width: var(--comic-border-width, 2.5px);
    box-shadow: var(--comic-shadow);
  }

  .login-input-wrap {
    border-width: var(--comic-border-width, 2px);
    border-color: $border-color;
  }

  .login-btn {
    border-color: $border-color;
    box-shadow: var(--comic-shadow);
  }
}

@keyframes login-card-enter {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes login-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .login-card,
  .login-spinner {
    animation: none;
  }

  .login-btn,
  .login-btn__arrow,
  .login-input-wrap {
    transition: none;
  }
}
</style>
