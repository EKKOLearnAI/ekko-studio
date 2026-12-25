<script setup lang="ts">
import { computed } from 'vue'
import { NSelect } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { useGroupChatStore } from '@/stores/hermes/group-chat'

const store = useGroupChatStore()
const { t } = useI18n()
const options = computed(() => [
    { value: 'auto', label: t('groupChat.taskAuto') },
    { value: 'new', label: t('groupChat.taskNew') },
    { value: 'free', label: t('groupChat.taskFree') },
    ...store.roomTasks.map(task => ({
        value: 'ref:' + task.id,
        label: [task.title || t('groupChat.taskNew'), task.lastAgent].filter(Boolean).join(' · '),
    })),
])
</script>

<template>
    <div class="group-task-picker" data-testid="group-task-picker">
        <span>{{ t('groupChat.taskFocus') }}</span>
        <NSelect v-model:value="store.taskFocus" data-theme-surface="input" size="small" filterable
            :aria-label="t('groupChat.taskFocus')" :options="options" :fallback-option="value => ({value, label: t('groupChat.taskNew')})"
            @update:show="open => { if (open) store.refreshRoomTasks() }" />
    </div>
</template>

<style scoped>
.group-task-picker {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 16px;
    font-size: 12px;
    color: var(--n-text-color, inherit);
}
.group-task-picker span { flex-shrink: 0; }
.group-task-picker :deep(.n-select) { width: 320px; min-width: 0; max-width: 75%; }
</style>
