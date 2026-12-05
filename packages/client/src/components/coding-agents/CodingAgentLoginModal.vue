<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NInput, NModal, NSpin, useMessage } from 'naive-ui'
import {
  cancelCodingAgentLogin,
  pollCodingAgentLogin,
  startCodingAgentLogin,
  submitCodingAgentLoginInput,
  type CodingAgentId,
} from '@/api/coding-agents'
import {
  cancelStudioAgentLogin,
  pollStudioAgentLogin,
  startStudioAgentLogin,
  submitStudioAgentLoginInput,
  type StudioAgentLoginSession,
} from '@/api/studio/agents'
import { copyToClipboard } from '@/utils/clipboard'

const props = withDefaults(defineProps<{
  agentId: string
  agentName: string
  agentLogo: string
  apiScope?: 'coding' | 'studio'
}>(), {
  apiScope: 'coding',
})

const emit = defineEmits<{
  close: []
  success: [session: StudioAgentLoginSession]
}>()

const { t } = useI18n()
const message = useMessage()

const showModal = ref(true)
const phase = ref<'starting' | 'waiting' | 'done' | 'failed'>('starting')
const session = ref<StudioAgentLoginSession | null>(null)
const errorMessage = ref('')
const callbackInput = ref('')
const submittingInput = ref(false)

let pollTimer: ReturnType<typeof setTimeout> | null = null
let alive = true

const title = computed(() => t('agentManager.loginModalTitle', { name: props.agentName }))

function startSession(): Promise<StudioAgentLoginSession> {
  return props.apiScope === 'studio'
    ? startStudioAgentLogin(props.agentId)
    : startCodingAgentLogin(props.agentId as CodingAgentId)
}

function pollSession(sessionId: string): Promise<StudioAgentLoginSession> {
  return props.apiScope === 'studio'
    ? pollStudioAgentLogin(props.agentId, sessionId)
    : pollCodingAgentLogin(sessionId)
}

function submitSessionInput(sessionId: string, value: string): Promise<StudioAgentLoginSession> {
  return props.apiScope === 'studio'
    ? submitStudioAgentLoginInput(props.agentId, sessionId, value)
    : submitCodingAgentLoginInput(sessionId, value)
}

function cancelSession(sessionId: string): Promise<{ canceled: boolean }> {
  return props.apiScope === 'studio'
    ? cancelStudioAgentLogin(props.agentId, sessionId)
    : cancelCodingAgentLogin(sessionId)
}

function loginError(error: unknown): string {
  const code = (error as { code?: string } | null)?.code
  if (code === 'AGENT_LOGIN_BUSY') return t('agentManager.loginAlreadyInProgress')
  if (code === 'AGENT_LOGIN_LEGACY_SESSION') return t('agentManager.loginLegacySession')
  return error instanceof Error ? error.message : String(error)
}

function stopPolling() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}

async function beginLogin() {
  stopPolling()
  phase.value = 'starting'
  errorMessage.value = ''
  callbackInput.value = ''
  try {
    const started = await startSession()
    if (!alive) {
      void cancelSession(started.id).catch(() => {})
      return
    }
    session.value = started
    if (started.state === 'done') {
      completeLogin(started)
      return
    }
    if (started.state === 'failed') {
      phase.value = 'failed'
      errorMessage.value = started.error || t('agentManager.loginFailed')
      return
    }
    phase.value = 'waiting'
    schedulePoll(started.id)
  } catch (err: any) {
    if (!alive) return
    phase.value = 'failed'
    errorMessage.value = loginError(err)
  }
}

function completeLogin(doneSession: StudioAgentLoginSession) {
  stopPolling()
  session.value = doneSession
  phase.value = 'done'
  message.success(t('agentManager.loginSuccess', { name: props.agentName }))
  setTimeout(() => {
    if (!alive) return
    showModal.value = false
    emit('success', doneSession)
  }, 850)
}

function schedulePoll(sessionId: string) {
  stopPolling()
  pollTimer = setTimeout(async () => {
    if (!alive || phase.value !== 'waiting') return
    try {
      const next = await pollSession(sessionId)
      if (!alive || session.value?.id !== sessionId) return
      session.value = next
      if (next.state === 'done') {
        completeLogin(next)
        return
      }
      if (next.state === 'failed') {
        phase.value = 'failed'
        errorMessage.value = next.error || t('agentManager.loginFailed')
        return
      }
      if (next.state === 'canceled') {
        showModal.value = false
        return
      }
      schedulePoll(sessionId)
    } catch (error) {
      if (!alive || phase.value !== 'waiting' || session.value?.id !== sessionId) return
      const status = (error as { status?: number })?.status
      if (status === 403) {
        phase.value = 'failed'
        errorMessage.value = loginError(error)
        return
      }
      if (status === 404 || status === 410) {
        phase.value = 'failed'
        errorMessage.value = t('agentManager.loginSessionEnded')
        return
      }
      schedulePoll(sessionId)
    }
  }, 1500)
}

async function copyCode() {
  if (!session.value?.code) return
  const copied = await copyToClipboard(session.value.code)
  if (copied) message.success(t('common.copied'))
  else message.error(t('chat.copyFailed'))
}

function openAuthLink() {
  if (!session.value?.url) return
  window.open(session.value.url, '_blank', 'noopener,noreferrer')
}

async function submitCallback() {
  const id = session.value?.id
  const value = callbackInput.value.trim()
  if (!id || !value || submittingInput.value) return
  submittingInput.value = true
  try {
    session.value = await submitSessionInput(id, value)
    callbackInput.value = ''
    message.info(t('agentManager.loginCodeSubmitted'))
  } catch (err: any) {
    message.error(err?.message || String(err))
  } finally {
    submittingInput.value = false
  }
}

function cancelAndClose() {
  stopPolling()
  if (session.value?.id && phase.value === 'waiting') {
    void cancelSession(session.value.id).catch(() => {})
  }
  showModal.value = false
}

onMounted(() => {
  void beginLogin()
})

onUnmounted(() => {
  alive = false
  stopPolling()
  if (session.value?.id && phase.value === 'waiting') {
    void cancelSession(session.value.id).catch(() => {})
  }
})
</script>

<template>
  <NModal
    v-model:show="showModal"
    preset="card"
    class="coding-agent-login-modal"
    :title="title"
    :style="{ width: 'min(460px, calc(100vw - 32px))' }"
    :mask-closable="phase !== 'starting'"
    data-testid="agent-login-modal"
    @after-leave="emit('close')"
  >
    <div class="agent-login-body">
      <div class="agent-login-identity">
        <img :src="agentLogo" alt="" class="agent-login-logo" />
        <div class="agent-login-identity-text">
          <strong>{{ agentName }}</strong>
          <span v-if="session?.mode === 'device'">{{ t('agentManager.loginDeviceHint') }}</span>
          <span v-else>{{ t('agentManager.loginBrowserHint') }}</span>
        </div>
      </div>

      <div v-if="phase === 'starting'" class="agent-login-state">
        <NSpin size="small" />
        <p class="agent-login-hint">{{ t('agentManager.loginStarting') }}</p>
      </div>

      <div v-else-if="phase === 'waiting'" class="agent-login-state">
        <button
          v-if="session?.code"
          type="button"
          class="agent-login-code"
          data-theme-surface="input"
          data-testid="agent-login-code"
          @click="copyCode"
        >
          <span>{{ session.code }}</span>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
          </svg>
        </button>

        <NButton
          v-if="session?.url"
          type="primary"
          block
          data-testid="agent-login-open-link"
          @click="openAuthLink"
        >
          {{ t('agentManager.loginOpenPage') }}
        </NButton>

        <div class="agent-login-waiting-row">
          <NSpin size="small" />
          <span>{{ t('agentManager.loginWaiting') }}</span>
        </div>

        <div v-if="session?.pasteCallback" class="agent-login-paste">
          <p class="agent-login-paste-hint">{{ t('agentManager.loginPasteHint') }}</p>
          <div class="agent-login-paste-row">
            <NInput
              v-model:value="callbackInput"
              size="small"
              :placeholder="t('agentManager.loginPastePlaceholder')"
              @keyup.enter="submitCallback"
            />
            <NButton
              size="small"
              secondary
              :loading="submittingInput"
              :disabled="!callbackInput.trim()"
              @click="submitCallback"
            >
              {{ t('common.confirm') }}
            </NButton>
          </div>
        </div>
      </div>

      <div v-else-if="phase === 'done'" class="agent-login-state agent-login-success">
        <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M22 11.08V12a10 10 0 11-5.93-9.14" />
          <polyline points="22 4 12 14.01 9 11.01" />
        </svg>
        <p class="agent-login-success-title">{{ t('agentManager.loginSuccess', { name: agentName }) }}</p>
        <p v-if="session?.user" class="agent-login-hint">
          {{ session.user }}<template v-if="session.plan"> · {{ session.plan }}</template>
        </p>
      </div>

      <div v-else class="agent-login-state">
        <p class="agent-login-error" role="alert">{{ errorMessage }}</p>
        <NButton size="small" secondary @click="beginLogin">{{ t('common.retry') }}</NButton>
      </div>
    </div>

    <template #footer>
      <div class="agent-login-footer">
        <NButton size="small" @click="cancelAndClose">
          {{ phase === 'done' ? t('common.confirm') : t('common.cancel') }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.agent-login-body {
  display: flex;
  flex-direction: column;
  gap: calc(16px * var(--spacing-scale, 1));
}

.agent-login-identity {
  display: flex;
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1));
}

.agent-login-logo {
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

.agent-login-identity-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;

  strong {
    font-size: calc(var(--font-size-base, 14px) * 14 / 14);
    color: $text-primary;
  }

  span {
    font-size: calc(var(--font-size-base, 14px) * 12 / 14);
    color: $text-secondary;
  }
}

.agent-login-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1));
  padding: calc(6px * var(--spacing-scale, 1)) 0;
}

.agent-login-code {
  appearance: none;
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: calc(10px * var(--spacing-scale, 1));
  padding: calc(12px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 10px);
  background: $bg-input;
  color: $text-primary;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: calc(var(--font-size-base, 14px) * 20 / 14);
  font-weight: 650;
  letter-spacing: 0.14em;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease;

  &:hover {
    border-color: $accent-primary;
    background: rgba(var(--text-primary-rgb), 0.03);
  }
}

.agent-login-waiting-row {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $text-secondary;
}

.agent-login-paste {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
  padding-top: calc(10px * var(--spacing-scale, 1));
  border-top: var(--border-width, 1px) solid $border-light;
}

.agent-login-paste-hint,
.agent-login-hint {
  margin: 0;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
}

.agent-login-paste-row {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
}

.agent-login-success {
  color: $success;
}

.agent-login-success-title {
  margin: 0;
  font-weight: 600;
  color: $text-primary;
}

.agent-login-error {
  margin: 0;
  width: 100%;
  text-align: center;
  font-size: calc(var(--font-size-base, 14px) * 12.5 / 14);
  color: $error;
  overflow-wrap: anywhere;
}

.agent-login-footer {
  display: flex;
  justify-content: flex-end;
}
</style>
