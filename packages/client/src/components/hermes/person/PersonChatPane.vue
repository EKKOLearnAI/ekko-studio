<script setup lang="ts">
import { computed, onBeforeUnmount, provide, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { PersonFlow, PersonSnapshot, PersonTask, PersonTaskCard } from '@/api/person'
import { provideChatSession } from '@/stores/hermes/chat'
import { useChatSurfaceReveal } from '@/composables/useChatSurfaceReveal'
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
const chat = provideChatSession(() => props.sessionId)
const surface = ref<HTMLElement | null>(null)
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
useChatSurfaceReveal(surface, () => props.sessionId, () => !props.initializing && !!chat.activeSession
  && (!chat.isLoadingMessages || chat.messages.length > 0))

function activate(event: Event) {
  if (!props.split || props.active || (event.target as Element).closest('.pane-close')) return
  emit('activate', event)
}
function focusOnClick(event: MouseEvent) {
  if (!props.split || event.defaultPrevented || window.getSelection()?.isCollapsed === false) return
  const target = event.target as Element
  if (target.closest('a,button,input,textarea,select,[contenteditable],[role="button"],[role="textbox"],audio,video')) return
  emit('focusComposer')
}

const dragPosition = shallowRef<{ '--drag-x': string; '--drag-y': string }>()
let cancelMove: (() => void) | undefined
onBeforeUnmount(() => cancelMove?.())
function startMove(event: PointerEvent) {
  if (!event.isPrimary || event.defaultPrevented || cancelMove) return
  const handle = event.currentTarget as HTMLElement
  const { pointerId, clientX, clientY } = event
  const controller = new AbortController()
  const { signal } = controller
  function move(e: PointerEvent) {
    if (e.pointerId !== pointerId) return
    if (!dragPosition.value && Math.hypot(e.clientX - clientX, e.clientY - clientY) < 5) return
    dragPosition.value = { '--drag-x': e.clientX + 'px', '--drag-y': e.clientY + 'px' }
    emit('previewMove', e)
  }
  function finish(commit = false) {
    controller.abort()
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
    cancelMove = undefined
    if (!dragPosition.value) return
    dragPosition.value = undefined
    emit('endMove', commit)
  }
  cancelMove = () => finish()
  handle.setPointerCapture(pointerId)
  handle.addEventListener('pointermove', move, { signal })
  handle.addEventListener('pointerup', e => {
    if (e.pointerId !== pointerId) return
    if (dragPosition.value) emit('previewMove', e)
    finish(true)
  }, { signal })
  handle.addEventListener('lostpointercapture', cancelMove, { signal })
  window.addEventListener('blur', cancelMove, { signal })
  window.addEventListener('keydown', e => { if (e.key === 'Escape') finish() }, { signal })
}
</script>

<template>
  <section ref="surface" class="person-chat-surface" :class="{ 'pane-active': split && active, 'pane-executing': split && working }"
    :data-session-id="sessionId" :aria-label="title" @pointerdown.capture="activate" @focusin.capture="activate" @click="focusOnClick">
    <div v-if="split" class="pane-header">
      <button type="button" class="pane-select" :title="dragPosition ? undefined : title" :aria-pressed="active"
        @pointerdown.left="startMove" @click="emit('focusComposer')">
        <svg class="pane-grip" viewBox="0 0 8 14" width="8" height="14" aria-hidden="true" fill="currentColor">
          <circle v-for="i in 6" :key="i" :cx="i % 2 ? 2 : 6" :cy="2 + Math.floor((i - 1) / 2) * 5" r="1" />
        </svg>
        <img :src="avatar.src" alt="" draggable="false">
        <span class="pane-label">
          <span>{{ botName }}</span>
          <span v-if="projectName" class="pane-project"><span class="pane-separator"> · </span>{{ projectName }}</span>
        </span>
        <span v-if="working" class="pane-running" role="status" :title="t('person.states.running')">
          <span>{{ t('person.states.running') }}</span>
        </span>
      </button>
      <Teleport v-if="dragPosition" to="body">
        <div class="pane-drag-preview" aria-hidden="true" data-theme-surface="card" :style="dragPosition">
          <img :src="avatar.src" alt=""><span>{{ title }}</span>
        </div>
      </Teleport>
      <button type="button" class="pane-close" :aria-label="t('person.closePane', { name: title })" :title="t('common.close')" @click="emit('close')">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8m0-8-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
      </button>
    </div>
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
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
@use '@/styles/session-glow' as *;
.person-chat-surface { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
// The floating activity control occupies 60px with a 12px inset on either side.
// Split panes already place it in their header.
.has-task-cards :deep(.person-task-activity:not(.compact-activity):has(.person-task-island) + .message-list-shell .virtual-message-list) {
  padding-block-start: 84px;
}
.person-chat-messages { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.pane-header {
  display: flex; align-items: center; gap: 8px; flex: none; padding: 0 10px 0 14px;
  color: $text-secondary; border-bottom: var(--border-width, 1px) solid $border-color;
}
.pane-active .pane-header { background: rgba(var(--accent-primary-rgb), .045); color: $text-primary; }
.pane-executing { isolation: isolate; }
// Keep the focus border. The non-interactive edge sits above the transcript background.
.pane-executing.pane-active { --glow-edge: 0px; }
.pane-executing::before {
  content: ''; position: absolute; inset: 0; z-index: 2; pointer-events: none;
  border-radius: inherit;
  @include session-glow using ($tone) {
    box-shadow: inset 0 0 0 var(--glow-edge, 1px) $tone,
      inset 0 0 12px rgba($tone, .35), inset 0 0 24px rgba($tone, .15);
  }
}
.pane-header button {
  display: flex; align-items: center; border: 0; background: transparent; color: inherit;
  font: inherit; cursor: pointer; padding: 0; border-radius: 6px;
}
.pane-header button:focus-visible { outline: 1px solid $accent-primary; outline-offset: -2px; }
.pane-header .pane-select {
  container: pane-title / inline-size;
  position: relative; gap: 8px; min-width: 0; flex: 1; height: 42px;
  cursor: grab; touch-action: none; user-select: none; font-size: 13px; font-weight: 600;
}
.pane-select:active { cursor: grabbing; }
.pane-grip { position: absolute; inset-inline-start: -10px; color: $text-muted; visibility: hidden; }
.pane-select:hover .pane-grip, .pane-select:active .pane-grip { visibility: visible; }
.pane-drag-preview {
  position: fixed; top: 0; left: 0; z-index: 2000; pointer-events: none;
  transform: translate3d(clamp(8px, var(--drag-x) + 12px, 100vw - 100% - 8px),
    clamp(8px, var(--drag-y) + 14px, 100vh - 100% - 8px), 0);
  display: flex; align-items: center; gap: 7px; padding: 7px 13px 7px 8px;
  width: max-content; max-width: min(240px, 48vw); box-sizing: border-box;
  color: $text-primary; font-size: 13px; font-weight: 600; line-height: 20px;
  background: $bg-card; border: 1px solid $border-color; border-radius: var(--radius-component, 10px);
  box-shadow: var(--overlay-shadow);
}
.pane-drag-preview img { width: 22px; height: 22px; border-radius: 50%; object-fit: cover; }
.pane-drag-preview span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.person-chat-surface:has(.compact-activity .person-task-island) .pane-select { padding-inline-end: 72px; }
.person-chat-surface:has(.compact-activity .activity-counter:nth-child(2)) .pane-select { padding-inline-end: 112px; }
.person-chat-surface:has(.compact-activity .activity-counter:nth-child(3)) .pane-select { padding-inline-end: 152px; }
.pane-select img { width: 24px; height: 24px; border-radius: 50%; object-fit: cover; }
.pane-select span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.pane-label { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, max-content); align-items: baseline; text-align: start; }
.pane-project { color: $text-secondary; font-size: 12px; font-weight: 400; }
.pane-project .pane-separator { white-space: pre; }
.pane-running {
  display: inline-flex; align-items: center; gap: 5px; flex: none; max-width: 55%;
  box-sizing: border-box; padding: 3px 8px; border-radius: 999px;
  background: rgba(var(--accent-primary-rgb), .075); color: $text-primary;
  font-size: 11px; font-weight: 600; line-height: 16px;
}
.pane-running::before {
  content: ''; width: 11px; height: 11px; flex: none; box-sizing: border-box;
  border: 2px solid rgba(var(--accent-primary-rgb), .22); border-top-color: currentColor;
  border-right-color: currentColor; border-radius: 50%;
}
@media (prefers-reduced-motion: no-preference) {
  .pane-running::before { animation: pane-spin 1.2s linear infinite; }
}
@keyframes pane-spin { to { transform: rotate(1turn); } }
.pane-close { width: 26px; height: 26px; justify-content: center; }
.pane-close:hover { background: var(--bg-hover); color: $text-primary; }
.person-chat-surface[data-drop]::after {
  content: ''; position: absolute; inset: 4px; z-index: 89; pointer-events: none;
  border: 1px solid rgba(var(--accent-primary-rgb), .42); border-radius: var(--radius-component, 7px);
  background: rgba(var(--accent-primary-rgb), .07);
}
.person-chat-surface[data-drop="left"]::after { right: 50%; }
.person-chat-surface[data-drop="right"]::after { left: 50%; }
.person-chat-surface[data-drop="top"]::after { bottom: 50%; }
.person-chat-surface[data-drop="bottom"]::after { top: 50%; }
@container bot-pane (max-width: 320px) {
  .pane-header { padding-inline: 6px; gap: 2px; }
  .pane-select img, .pane-grip { display: none; }
}
// Measure the space left after task counters and the close button.
@container pane-title (max-width: 172px) {
  .pane-select img { display: none; }
  .pane-label { grid-auto-flow: row; line-height: 16px; }
  .pane-separator { display: none; }
}
@container pane-title (max-width: 128px) {
  .pane-running { padding: 5px; }
  .pane-running span { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
}
</style>
