<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NFormItem, NInput, NModal } from 'naive-ui'
import { getApiKey, getBaseUrl, setApiKey } from '@/api/client'
import { fetchCurrentUser, loginWithPassword } from '@/api/studio/auth'
import type { AgentPermissionMode } from '@/api/studio/agents'

defineProps<{ mode: AgentPermissionMode }>()
const emit = defineEmits<{ confirmed: []; cancel: [] }>()
const { t } = useI18n()
const password = ref('')
const error = ref('')
const busy = ref(false)
const originalKey = getApiKey()
const base = getBaseUrl()
let mounted = true
onBeforeUnmount(() => { mounted = false })

function stillCurrent() {
  return mounted && originalKey === getApiKey() && base === getBaseUrl()
}

async function confirm() {
  if (busy.value || !password.value) return
  busy.value = true
  error.value = ''
  try {
    const account = await fetchCurrentUser()
    if (!stillCurrent()) { emit('cancel'); return }
    const login = await loginWithPassword(account.username, password.value, base)
    if (!stillCurrent() || login.userId !== account.id) { emit('cancel'); return }
    setApiKey(login.token)
    emit('confirmed')
  } catch (err) {
    const status = (err as { status?: number }).status
    error.value = t(status === 401 ? 'login.invalidCredentials'
      : status === 429 || status === 503 ? 'login.tooManyAttempts' : 'login.connectionFailed')
  } finally {
    password.value = ''
    busy.value = false
  }
}
</script>

<template>
  <NModal :show="true" preset="dialog" :title="t('chat.permissionMode')" :aria-label="t('chat.permissionMode')"
    @update:show="visible => { if (!visible) emit('cancel') }">
    <p>{{ t('chat.permissionModeConfirmPassword', { mode: t(mode === 'ask' ? 'chat.permissionModeAsk' : 'chat.permissionModeFullAccess') }) }}</p>
    <form @submit.prevent="confirm">
      <NFormItem :label="t('login.currentPassword')" :feedback="error" :validation-status="error ? 'error' : undefined">
        <NInput v-model:value="password" type="password" :disabled="busy"
          :input-props="{ autocomplete: 'current-password', 'aria-label': t('login.currentPassword') }" />
      </NFormItem>
    </form>
    <template #action>
      <NButton @click="emit('cancel')">{{ t('common.cancel') }}</NButton>
      <NButton type="primary" :loading="busy" :disabled="!password" @click="confirm">{{ t('common.confirm') }}</NButton>
    </template>
  </NModal>
</template>
