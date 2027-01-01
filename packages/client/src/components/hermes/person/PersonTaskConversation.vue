<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref } from 'vue'
import { SLOW_PERSON_READ_MS } from '../../../../../shared/person-read'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NSpin } from 'naive-ui'
import type { SessionSummary } from '@/api/studio/sessions'
import MessageList from '@/components/hermes/chat/MessageList.vue'
import ChatInput from '@/components/hermes/chat/ChatInput.vue'
import MessageQueueFloatPanel from '@/components/hermes/chat/MessageQueueFloatPanel.vue'
import type { PersonTaskQueueState } from '@/api/person'
import { provideScopedChatStore, type Attachment } from '@/stores/hermes/chat'
import { personWorkspacePreviewContext } from './task-navigation'
const props = defineProps<{
  session: SessionSummary
  pending: { id: string; input: { type: string; text?: string; name?: string }[] }[]
  send: (text: string, attachments?: Attachment[]) => Promise<boolean>
  disabled: boolean
  canInsert: boolean
  canRemove: boolean
  protectedQueueId?: string
  insertion?: PersonTaskQueueState['insertion']
  safeInsertRunIds?: PersonTaskQueueState['safeInsertRunIds']
  requestingInsertion: string
  requestingRemoval: string
  queueDisabled: boolean
  insert: (queueId: string, safe?: boolean) => Promise<void>
  remove: (queueId: string) => Promise<void>
  stopControl: { active: boolean; allowSend: boolean; pending: boolean; request: () => Promise<void> }
}>()
const { t } = useI18n()
const store = provideScopedChatStore(props.session.id)
provide(personWorkspacePreviewContext, computed(() => ({ sessionId: props.session.id, workspace: props.session.workspace })))
const ready = ref(false)
const loading = ref(true)
const failed = ref(false)
let disposed = false
const chatInputRef = ref<InstanceType<typeof ChatInput> | null>(null)
const activeInsertId = computed(() => props.requestingInsertion || props.insertion?.queueId || null)
const queueItems = computed(() => props.pending.filter(item => item.id !== props.protectedQueueId).map(item => ({
  id: item.id,
  text: item.input.map(block => block.text || block.name || '').join(' '),
  removeDisabled: activeInsertId.value === item.id,
  canInsertSafely: Boolean(props.safeInsertRunIds?.[item.id] || (props.insertion?.safe && props.insertion.queueId === item.id)),
})))
const insertTitle = () => t(props.insertion?.phase === 'waiting_for_tool_batch' ? 'chat.queueInsertionWaitingTools' : activeInsertId.value ? 'chat.queueInsertionStopping' : 'chat.insertQueuedMessage')
defineExpose({ addFiles: (files: File[]) => chatInputRef.value?.addFiles(files) })
async function load() {
  const start = performance.now()
  loading.value = true; failed.value = false
  try {
    store.ensureSessionLoaded(props.session)
    const loaded = await store.switchSession(props.session.id)
    if (!disposed) { ready.value = loaded; failed.value = !loaded }
  } catch { if (!disposed) failed.value = true }
  finally {
    if (!disposed) {
      loading.value = false
      const totalMs = Math.round(performance.now() - start)
      if (failed.value || totalMs >= SLOW_PERSON_READ_MS) {
        console.warn('[person-read]', { operation: 'taskResume', outcome: failed.value ? 'error' : 'slow', totalMs })
      }
    }
  }
}
onMounted(load)
onBeforeUnmount(() => { disposed = true })
</script>

<template>
  <NSpin v-if="loading" />
  <NAlert v-else-if="failed" type="error">
    {{ t('sessionTasks.loadFailed') }} <NButton size="small" @click="load">{{ t('sessionTasks.retry') }}</NButton>
  </NAlert>
  <template v-else-if="ready">
    <MessageList />
    <ChatInput ref="chatInputRef" hide-settings :submit="send" :send-disabled="disabled" :stop-control="stopControl" :model-label="session.model || ''" model-disabled reasoning-effort-disabled>
      <template #before-context-usage>
        <div v-if="queueItems.length" class="task-chat-queue" role="status" :aria-busy="!!requestingRemoval">
          <MessageQueueFloatPanel data-theme-surface="input" :items="queueItems" :can-insert="canInsert" :can-remove="canRemove" :remove-disabled="queueDisabled"
            :active-insert-id="activeInsertId" :safe-active="insertion?.safe" :insert-title="insertTitle"
            @insert="insert" @insert-safe="id => insert(id, true)" @remove="remove" />
        </div>
      </template>
    </ChatInput>
  </template>
</template>

<style scoped lang="scss">
.task-chat-queue {
  display: flex;
  justify-content: flex-end;
  margin-block-end: calc(8px * var(--spacing-scale, 1));
  overflow-wrap: anywhere;
}
</style>
