<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { NAlert } from 'naive-ui'
import ChatEmptyState from '@/components/hermes/chat/ChatEmptyState.vue'
import VirtualMessageList from '@/components/hermes/chat/VirtualMessageList.vue'
import ChatInput from '@/components/hermes/chat/ChatInput.vue'
import { personRequest, type PersonAgentPreset, type PersonTask, type PersonTimelineItem } from '@/api/person'
import { buildContentBlocks, uploadFiles, type Attachment } from '@/stores/hermes/chat'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'
import { clientUuid } from '@/utils/secure-uuid'

const props = defineProps<{ mainSessionId: string; agent?: PersonAgentPreset }>()
const emit = defineEmits<{ created: [task: PersonTask, card?: PersonTimelineItem] }>()
const { t } = useI18n()
const inputRef = useTemplateRef<InstanceType<typeof ChatInput>>('inputRef')
const draftAgent = computed(() => {
  if (!props.agent) return null
  const avatar = chatSessionAgentAvatar({ agent: props.agent.selection.runtime })
  return { ...avatar, label: props.agent.name.trim() || avatar.label }
})
const saving = ref(false)
const error = ref('')
const lifetime = new AbortController()
let retry: { signature: string; body: Record<string, unknown> } | undefined

async function send(text: string, attachments: Attachment[] = []) {
  if (saving.value || !props.agent || lifetime.signal.aborted) return false
  saving.value = true
  error.value = ''
  try {
    const agent_id = props.agent.id
    const signature = JSON.stringify([agent_id, text, attachments.map(item => item.id)])
    if (retry?.signature !== signature) {
      const input = await buildContentBlocks(text, attachments, await uploadFiles(attachments))
      retry = { signature, body: { action: 'create_manual', session_id: props.mainSessionId, agent_id, input, idempotency_key: clientUuid() } }
    }
    if (lifetime.signal.aborted) return false
    const { task, card } = await personRequest<{ task: PersonTask; card?: PersonTimelineItem }>('/tasks/apply', retry.body, 'POST', lifetime.signal)
    if (!lifetime.signal.aborted) emit('created', task, card)
    return true
  } catch (e) {
    if (!lifetime.signal.aborted) error.value = String(e)
    return false
  } finally { saving.value = false }
}
// The drawer is still translated off screen when mounted. Focusing must not scroll its parent.
onMounted(() => inputRef.value?.focusComposer({ preventScroll: true }))
onBeforeUnmount(() => lifetime.abort())
defineExpose({ send, saving, addFiles: (files: File[]) => inputRef.value?.addFiles(files) })
</script>

<template>
  <div class="task-draft">
    <VirtualMessageList :messages="[]" :virtualized="false">
      <template #empty>
        <NAlert v-if="error" type="error">{{ error }}</NAlert>
        <ChatEmptyState v-else-if="draftAgent" :agent="draftAgent" />
        <NAlert v-else type="warning">{{ t('person.noExecutionAgents') }}</NAlert>
      </template>
    </VirtualMessageList>
    <ChatInput ref="inputRef" draft hide-settings :persist-draft="false" :send-disabled="saving || !agent" :submit="send"
      :model-label="agent?.selection.model" model-disabled reasoning-effort-disabled />
  </div>
</template>

<style scoped lang="scss">
.task-draft { min-height: 0; flex: 1; display: flex; flex-direction: column; }
</style>
