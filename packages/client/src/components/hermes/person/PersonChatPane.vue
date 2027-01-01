<script setup lang="ts">
import { computed, provide } from 'vue'
import { useI18n } from 'vue-i18n'
import type { PersonFlow, PersonSnapshot, PersonTask, PersonTaskCard } from '@/api/person'
import { useChatStore } from '@/stores/hermes/chat'
import ChatPane from '../chat/ChatPane.vue'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'
import { personBotTitle } from '@/utils/person-bot-label'
import MessageList from '@/components/hermes/chat/MessageList.vue'
import PersonTaskActivity from './PersonTaskActivity.vue'
import { taskOwnerKey } from './usePersonTaskDock'
import { personWorkspacePreviewContext } from './task-navigation'

const props = defineProps<{
  sessionId: string
  snapshot: PersonSnapshot
  active: boolean
  split: boolean
  projectName?: string
  initializing: boolean
  working: boolean
  backgroundCount: number
}>()
const emit = defineEmits<{
  activate: [event: Event]
  previewMove: [event: PointerEvent]
  endMove: [commit: boolean]
  close: []
  refresh: []
  openTask: [task: PersonTask]
  openTaskCard: [task: PersonTaskCard]
  openFlow: [flow: PersonFlow]
  openCollaboration: [flow: PersonFlow]
  focusComposer: []
}>()
const { t } = useI18n()
const chat = useChatStore().sessionView(() => props.sessionId)
const avatar = computed(() => chatSessionAgentAvatar(chat.activeSession))
const botName = computed(() => chat.activeSession?.title || props.snapshot.session?.title || avatar.value.label)
const title = computed(() => personBotTitle(botName.value, props.projectName))
const settings = computed(() => props.snapshot.settings)
const flows = computed(() => chat.activeSession?.personFlows)
const taskCards = computed(() => {
  const snapshot = flows.value
  if (!snapshot) return []
  return (snapshot.timeline?.items ?? snapshot.card_updates ?? []).flatMap(({ task }) =>
    task && task.session_id === props.sessionId && task.created_at >= snapshot.history_cleared_at ? [task] : [])
})
const collaborations = computed(() => {
  const snapshot = flows.value
  if (!snapshot) return []
  return (snapshot.cards || snapshot.flows).filter(flow => ['completed','stopped','failed'].includes(flow.state) && flow.creator_session_id === props.sessionId
    && (flow.created_at ?? 0) >= snapshot.history_cleared_at && flow.stages.some(stage => stage.session_id !== props.sessionId))
})
provide(taskOwnerKey, computed(() => ({ id: props.sessionId, title: botName.value })))
provide(personWorkspacePreviewContext, computed(() => ({ sessionId: props.sessionId, workspace: props.snapshot.session?.workspace })))
</script>

<template>
  <ChatPane class="person-chat-surface" :session-id="sessionId" :active="active" :split="split" :working="working"
    :initializing="initializing" :title="title" :name="botName" :project-name="projectName" :avatar="avatar.src"
    @activate="emit('activate', $event)" @focus-composer="emit('focusComposer')" @close="emit('close')"
    @preview-move="emit('previewMove', $event)" @end-move="emit('endMove', $event)">
    <div class="person-chat-messages" :class="{ 'has-task-cards': taskCards.length }">
      <PersonTaskActivity :key="sessionId" :compact-header="split" :session-id="sessionId" :count="backgroundCount"
        :agent-count="snapshot.session?.id === sessionId ? snapshot.active_agent_task_count : 0"
        :tasks="snapshot.session?.id === sessionId ? snapshot.active_tasks || snapshot.tasks : []"
        :flows="flows?.active_flows || []" :flow-count="flows?.active_flow_count || 0"
        :avatar="avatar" :name="title" :agents="settings.agents"
        @refresh="active && emit('refresh')" @open-task="active && emit('openTask', $event)" @open-flow="active && emit('openFlow', $event)" />
      <MessageList :header-activity="split" :user-label="t('person.you')" hide-tool-calls hide-run-usage hide-reasoning :activity-label="t('person.executing')"
        :task-cards="taskCards" @open-task-card="emit('openTaskCard', $event)"
        :collaborations="collaborations" @open-collaboration="active && emit('openCollaboration', $event)" />
    </div>
  </ChatPane>
</template>

<style scoped lang="scss">
// The floating activity control occupies 60px with a 12px inset on either side.
// Split panes already place it in their header.
.has-task-cards :deep(.person-task-activity:not(.compact-activity):has(.person-task-island) + .message-list-shell .virtual-message-list) {
  padding-block-start: 84px;
}
.person-chat-messages { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
</style>
