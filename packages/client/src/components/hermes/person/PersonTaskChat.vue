<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NSpin } from 'naive-ui'
import { recordedPersonAgent } from '../../../../../shared/person-task-agent'
import { usePersonTaskPanel } from './usePersonTaskPanel'
import PersonTaskChatContent from './PersonTaskChatContent.vue'
import PersonTaskDraft from './PersonTaskDraft.vue'
import PersonTaskIdentity from './PersonTaskIdentity.vue'
import { useReducedMotion } from '@/composables/useReducedMotion'
import type { Attachment } from '@/stores/hermes/chat'
import type { PersonAgentPreset, PersonTask, PersonTimelineItem } from '@/api/person'
const props = defineProps<{ draftAgentId?: string; taskId?: string | null; mainSessionId: string; executionId?: string; agents?: PersonAgentPreset[]; loading?: boolean; canClose?: () => boolean; offsetEnd?: number; offsetAnimated?: boolean }>()
const emit = defineEmits<{ created: [task: PersonTask, card?: PersonTimelineItem]; close: [restoreFocus: boolean] }>()
const { t } = useI18n()
const reducedMotion = useReducedMotion()
const taskPanel = useTemplateRef<HTMLElement>('taskPanel')
const { isMobile, width, maxWidth, startResize, resizeWithKeyboard } = usePersonTaskPanel(taskPanel)
const content = ref<InstanceType<typeof PersonTaskChatContent> | null>(null)
const draftRef = useTemplateRef<InstanceType<typeof PersonTaskDraft>>('draftRef')
const currentContent = computed(() => !props.draftAgentId && !props.loading && content.value?.task?.id === props.taskId ? content.value : null)
const composer = computed(() => props.draftAgentId ? draftRef.value : currentContent.value)
const heading = computed(() => props.draftAgentId ? t('kanban.createTask') : t('person.tasks'))
const task = computed(() => currentContent.value?.task)
const savedAgent = computed(() => {
  // Follow-ups use the task selection even when viewing an older execution.
  const agent = recordedPersonAgent(task.value?.selection_json, props.agents)
  if (agent?.preset_status !== 'changed' && agent?.preset_status !== 'removed') return ''
  return [agent.runtime, agent.provider, agent.model].filter(Boolean).join(' / ')
})
const session = computed(() => currentContent.value?.session)
const closing = ref(false)
let restoreFocus = false
let disposed = false
function close() {
  if (closing.value || draftRef.value?.saving || props.canClose?.() === false) return
  restoreFocus = !!taskPanel.value?.contains(document.activeElement)
  closing.value = true
}
function disablePanel(element: Element) {
  const panel = element as HTMLElement
  panel.inert = true
  element.setAttribute('aria-hidden', 'true')
}
function finishClose() { if (!disposed) emit('close', restoreFocus) }
function handleEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented
    || [...document.querySelectorAll('.person-tools-panel, .n-drawer, .n-modal, .n-dialog, [role="listbox"]')]
      .some(element => element.getClientRects().length > 0
        && ![...element.classList].some(name => name.endsWith('-leave-active')))) return
  event.preventDefault()
  close()
}
onMounted(() => window.addEventListener('keydown', handleEscape))
onBeforeUnmount(() => { disposed = true; window.removeEventListener('keydown', handleEscape) })
defineExpose({ session, panelWidth: width,
  send: (text: string, attachments?: Attachment[]) => !closing.value && composer.value?.send(text, attachments) || Promise.resolve(false),
  addFiles: (files: File[]) => { if (!closing.value) composer.value?.addFiles(files) },
})
</script>
<template>
  <Transition name="person-task-panel" appear :css="!reducedMotion" @before-leave="disablePanel" @after-leave="finishClose">
  <aside v-if="!closing" ref="taskPanel" class="person-task-chat" :class="{ 'person-task-chat--offset-animated': offsetAnimated && !isMobile }" role="complementary"
    :aria-label="task?.title || heading" :style="{ '--person-task-panel-width': `${width}px`, '--person-task-panel-offset': `${isMobile ? 0 : (offsetEnd || 0)}px` }">
      <div v-if="!isMobile" class="task-chat-resize" role="separator" tabindex="0" aria-orientation="vertical"
        :aria-label="t('person.tasks')" :aria-valuemin="320" :aria-valuemax="maxWidth" :aria-valuenow="Math.round(width)"
        @pointerdown="startResize" @keydown="resizeWithKeyboard" />
      <header class="task-chat-heading">
        <PersonTaskIdentity v-if="task" :task="task" :agents="agents" compact />
        <span v-else class="task-chat-fallback-title">{{ heading }}</span>
        <NButton quaternary circle size="tiny" class="task-chat-close" :disabled="draftRef?.saving" :aria-label="t('common.close')" @click="close">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </NButton>
      </header>
      <NAlert v-if="savedAgent" type="warning" class="task-chat-alert">
        {{ t('person.savedTaskAgent', { agent: savedAgent }) }}
      </NAlert>
      <PersonTaskDraft v-if="draftAgentId && !loading && !closing" ref="draftRef" :key="mainSessionId" :main-session-id="mainSessionId"
        :agent="agents?.find(item => item.id === draftAgentId)" @created="(task, card) => emit('created', task, card)" />
      <PersonTaskChatContent v-else-if="taskId && !loading && !closing" ref="content" :key="`${mainSessionId}:${taskId}:${executionId || ''}`"
        :task-id="taskId" :main-session-id="mainSessionId" :execution-id="executionId" />
      <div v-else-if="loading" class="task-chat-loading"><NSpin /></div>
      <p v-else class="task-chat-alert">{{ t('person.noExecution') }}</p>
  </aside>
  </Transition>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.person-task-chat { position: absolute; inset-block: 0; inset-inline-end: var(--person-task-panel-offset, 0px); z-index: 80; display: flex; flex-direction: column; width: var(--person-task-panel-width); max-width: 100%; min-width: 0; min-height: 0; background: var(--theme-overlay-bg, $bg-card); border-inline-start: var(--border-width, 1px) solid $border-color; box-shadow: var(--overlay-shadow); }
.person-task-chat--offset-animated { transition: inset-inline-end 0.25s cubic-bezier(0.4, 0, 0.2, 1); }
.person-task-panel-enter-active, .person-task-panel-leave-active {
  pointer-events: none;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.16s ease, inset-inline-end 0.25s cubic-bezier(0.4, 0, 0.2, 1);
}
.person-task-panel-enter-from, .person-task-panel-leave-to { transform: translateX(100%); opacity: 0; }
.person-task-panel-enter-from:dir(rtl), .person-task-panel-leave-to:dir(rtl) { transform: translateX(-100%); }
.task-chat-resize { position: absolute; inset-inline-start: -3px; top: 0; bottom: 0; width: 6px; z-index: 3; cursor: col-resize; touch-action: none; }
.task-chat-resize:focus-visible { outline: 2px solid $accent-primary; outline-offset: -2px; }
.task-chat-alert { margin: 12px; flex-shrink: 0; }
.task-chat-loading { flex: 1; display: grid; place-items: center; }
.task-chat-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: var(--studio-header-height, 40px);
  box-sizing: border-box;
  padding: 5px 10px 5px 12px;
  background: var(--theme-chrome-bg, $bg-sidebar);
  border-bottom: var(--border-width, 1px) solid $border-color;
}
:global(html.theme-has-custom-background) .task-chat-heading { background: var(--theme-chrome-bg, var(--glass-chrome-bg)); }
.task-chat-heading > span, .task-chat-heading > .person-task-identity { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-chat-fallback-title { font-size: 13px; font-weight: 600; }
.task-chat-close { flex-shrink: 0; color: $text-secondary; }
.task-chat-close:hover { color: $text-primary; }
@media (max-width: 768px) {
  .person-task-chat { inset: 0; width: 100%; border-inline-start: 0; box-shadow: none; }
}
@media (prefers-reduced-motion: reduce) {
  .person-task-chat--offset-animated, .person-task-panel-enter-active, .person-task-panel-leave-active { transition: none; }
}
</style>
