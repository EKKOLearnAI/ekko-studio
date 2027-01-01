<script setup lang="ts">
import { reactive, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NPopover } from 'naive-ui'
import SessionTaskIcon from '@/components/common/SessionTaskIcon.vue'
import PersonPanelIcon from './PersonPanelIcon.vue'
import type { DockedTask } from './usePersonTaskDock'

const props = defineProps<{ tasks: DockedTask[]; offset: number; disabled: boolean }>()
const emit = defineEmits<{ open: [task: DockedTask]; remove: [taskId: string] }>()
const { t } = useI18n()
const dock = useTemplateRef<HTMLElement>('dock')
const failedLogos = reactive(new Map<string, string>())
watch(() => props.tasks.length, (count, previous) => {
  if (dock.value && count > previous) dock.value.scrollTop = dock.value.scrollHeight
  if (count < previous) {
    for (const id of failedLogos.keys()) if (!props.tasks.some(task => task.taskId === id)) failedLogos.delete(id)
  }
}, { flush: 'post' })
</script>

<template>
  <div ref="dock" class="person-task-dock" data-theme-surface="card"
    :style="{ insetInlineEnd: (offset + 10) + 'px' }" role="group" :aria-label="t('person.tasks')">
    <NPopover v-for="task in tasks" :key="task.taskId" trigger="hover" placement="left" :delay="150">
      <template #trigger>
        <button type="button" class="task-shortcut" :disabled="disabled"
          :aria-description="task.running ? t('person.states.running') : undefined"
          :aria-label="task.botName + ' · ' + task.title" @click="emit('open', task)"
          @keydown.delete.prevent="emit('remove', task.taskId)">
          <span class="task-logo" :class="{ streaming: task.running }">
            <img v-if="task.avatar && failedLogos.get(task.taskId) !== task.avatar.src" :key="task.avatar.src"
              :src="task.avatar.src" :alt="task.avatar.label" draggable="false"
              @load="failedLogos.delete(task.taskId)" @error="failedLogos.set(task.taskId, task.avatar.src)" />
            <span v-else-if="task.avatar" class="task-logo-fallback" role="img" :aria-label="task.avatar.label">
              {{ task.avatar.label.charAt(0).toUpperCase() }}
            </span>
            <PersonPanelIcon v-else name="agents" :size="28" />
          </span>
        </button>
      </template>
      <div class="task-shortcut-info">
        <div>
          <span dir="auto">{{ task.botName }}</span>
          <strong dir="auto">{{ task.title }}</strong>
        </div>
        <NButton quaternary circle size="tiny" :aria-label="t('common.remove')" :title="t('common.remove')"
          @click="emit('remove', task.taskId)">
          <SessionTaskIcon name="closed" :size="16" />
        </NButton>
      </div>
    </NPopover>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
@use '@/styles/session-glow' as *;
.person-task-dock {
  position: absolute; top: 50%; transform: translateY(-50%); z-index: 75;
  display: flex; flex-direction: column; padding: 2px 5px; box-sizing: content-box;
  // Leave room for the shadow and keep whole rows visible at either end of the list.
  max-height: calc(100% - 40px);
  max-height: max(46px, round(down, 100% - 40px, 46px));
  background: $bg-card; border: var(--border-width, 1px) solid $border-light;
  border-radius: var(--radius-component, 8px);
  box-shadow: 0 0 10px rgba(var(--text-primary-rgb), .1), 0 3px 8px rgba(var(--text-primary-rgb), .08);
  overflow-y: auto; overscroll-behavior-y: contain; scrollbar-width: none;
  scroll-snap-type: y proximity; scroll-padding-block: 5px;
  &::-webkit-scrollbar { display: none; }
}
.task-shortcut {
  position: relative; display: grid; place-items: center; flex: none; width: 40px; height: 40px; padding: 0;
  margin-block: 3px; scroll-snap-align: start;
  border: 0; border-radius: var(--radius-component, 6px); background: transparent;
  color: $text-primary; cursor: pointer;
  .task-logo-fallback { font-size: 22px; font-weight: 650; line-height: 1; }
  &:hover:not(:disabled), &:focus-visible { background: rgba(var(--accent-primary-rgb), .1); }
  &:focus-visible { outline: 2px solid $accent-primary; outline-offset: 1px; }
  &:disabled { cursor: default; }
}
.task-logo {
  @include session-avatar-frame(34px);
  img { position: relative; width: 100%; height: 100%; object-fit: contain; border-radius: inherit; }
}
.task-shortcut-info {
  display: flex; gap: 12px; align-items: center; max-width: min(320px, 60vw); overflow-wrap: anywhere;
  span { font-size: 12px; color: $text-secondary; }
  strong { display: block; font-size: 14px; font-weight: 550; }
}
</style>
