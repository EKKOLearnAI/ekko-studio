<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NPopover, NTooltip } from 'naive-ui'
import type { PersonAgentPreset } from '@/api/person'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'

const props = defineProps<{
  agents: PersonAgentPreset[]
  modelValue: string | null
  disabled?: boolean
  mobile?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [agentId: string | null]
  configure: []
  taskAgent: [agentId: string]
}>()

const { t } = useI18n()
const menu = ref<'default' | 'task' | null>(null)
const open = computed({
  get: () => menu.value !== null,
  set: (show: boolean) => { menu.value = show ? menu.value || 'default' : null },
})
const choosingForTask = computed(() => menu.value === 'task')
// A busy Bot locks changes to its default Agent, but a one-off choice is independent.
const selectionDisabled = computed(() => props.disabled && !choosingForTask.value)
const agentList = ref<HTMLElement | null>(null)
function chooseForTask() {
  menu.value = 'task'
  void nextTick(() => agentList.value?.querySelector('button')?.focus({ preventScroll: true }))
}
defineExpose({ chooseForTask })

const selectedAgent = computed(() => (
  props.modelValue ? props.agents.find(agent => agent.id === props.modelValue) ?? null : null
))

const triggerLabel = computed(() => selectedAgent.value?.name || t('person.agentSmartMatch'))
const triggerAriaLabel = computed(() => `${t('person.associateAgent')}: ${triggerLabel.value}`)

function avatarSrc(runtime: string) {
  return chatSessionAgentAvatar({ agent: runtime }).src
}

function selectAgent(agentId: string | null) {
  if (selectionDisabled.value) return
  if (choosingForTask.value) {
    if (agentId) emit('taskAgent', agentId)
    open.value = false
    return
  }
  open.value = false
  if ((selectedAgent.value?.id ?? null) === agentId) return
  emit('update:modelValue', agentId)
}

function openConfigure() {
  open.value = false
  emit('configure')
}
</script>

<template>
  <NPopover
    v-model:show="open"
    trigger="click"
    placement="top-start"
    :disabled="selectionDisabled"
  >
    <template #trigger>
      <NTooltip trigger="hover" :disabled="mobile || open">
        <template #trigger>
          <NButton
            quaternary
            size="tiny"
            class="person-agent-selector-button"
            :class="{ active: !!selectedAgent, mobile }"
            :disabled="selectionDisabled"
            :aria-label="triggerAriaLabel"
            aria-haspopup="menu"
            :aria-expanded="open"
            @keydown.esc.stop="open = false"
          >
            <template #icon>
              <img
                v-if="selectedAgent"
                :src="avatarSrc(selectedAgent.selection.runtime)"
                alt=""
                class="person-agent-trigger-avatar"
              />
              <svg
                v-else
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
                <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
              </svg>
            </template>
            <span class="person-agent-selector-label">{{ triggerLabel }}</span>
            <svg class="person-agent-selector-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </NButton>
        </template>
        {{ triggerAriaLabel }}
      </NTooltip>
    </template>

    <div
      class="person-agent-popover"
      role="radiogroup"
      :aria-label="t(choosingForTask ? 'person.chooseTaskAgent' : 'person.associateAgent')"
      @keydown.esc.stop="open = false"
    >
      <div class="person-agent-popover-heading">{{ t(choosingForTask ? 'person.chooseTaskAgent' : 'person.associateAgent') }}</div>

      <button
        v-if="!choosingForTask"
        type="button"
        role="radio"
        class="person-agent-option"
        :class="{ active: !selectedAgent }"
        :aria-checked="!selectedAgent"
        :disabled="selectionDisabled"
        @click="selectAgent(null)"
      >
        <span class="person-agent-option-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
            <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
          </svg>
        </span>
        <span class="person-agent-option-copy">
          <span class="person-agent-option-title">{{ t('person.agentSmartMatch') }}</span>
          <span class="person-agent-option-desc">{{ t('person.agentSmartMatchHint') }}</span>
        </span>
        <span class="person-agent-option-check" aria-hidden="true">{{ !selectedAgent ? '✓' : '' }}</span>
      </button>

      <div v-if="!choosingForTask" class="person-agent-popover-divider" />

      <div v-if="agents.length" ref="agentList" class="person-agent-popover-list">
        <button
          v-for="agent in agents"
          :key="agent.id"
          type="button"
          role="radio"
          class="person-agent-option"
          :class="{ active: selectedAgent?.id === agent.id }"
          :aria-checked="selectedAgent?.id === agent.id"
          :disabled="selectionDisabled"
          @click="selectAgent(agent.id)"
        >
          <img
            :src="avatarSrc(agent.selection.runtime)"
            alt=""
            class="person-agent-option-avatar"
          />
          <span class="person-agent-option-copy">
            <span class="person-agent-option-title">{{ agent.name }}</span>
            <span v-if="agent.description" class="person-agent-option-desc">{{ agent.description }}</span>
          </span>
          <span class="person-agent-option-check" aria-hidden="true">{{ selectedAgent?.id === agent.id ? '✓' : '' }}</span>
        </button>
      </div>

      <div v-else class="person-agent-empty">
        <span class="person-agent-empty-text">{{ t('person.noExecutionAgents') }}</span>
        <NButton text type="primary" size="tiny" @click="openConfigure">{{ t('person.configureAgents') }}</NButton>
      </div>
    </div>
  </NPopover>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.person-agent-selector-button {
  height: 28px;
  min-height: 28px;
  color: $text-secondary;
  border-radius: 999px;
  max-width: 170px;
  padding: 0 calc(6px * var(--spacing-scale, 1)) 0 calc(7px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);

  &.active {
    color: $accent-primary;
  }

  :deep(.n-button__content) {
    gap: calc(4px * var(--spacing-scale, 1));
    min-width: 0;
  }

  :deep(.n-button__state-border),
  :deep(.n-button__border),
  :deep(.n-button__ripple) {
    display: none;
  }
}

.person-agent-trigger-avatar {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  object-fit: cover;
  display: block;
}

.person-agent-selector-label {
  display: inline-block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: top;
  white-space: nowrap;
}

.person-agent-selector-chevron {
  flex: none;
  opacity: 0.72;
}

.person-agent-popover {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: min(296px, calc(100vw - 48px));
  padding: 2px 0;
}

.person-agent-popover-heading {
  padding: 2px 8px 4px;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-weight: 500;
}

.person-agent-popover-divider {
  height: 1px;
  margin: 4px 6px;
  background: $border-color;
}

.person-agent-popover-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(280px, 45dvh);
  overflow-y: auto;
}

.person-agent-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: $text-primary;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.14s ease;

  &:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  &:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
}

.person-agent-option-icon {
  flex: none;
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: $accent-primary;
}

.person-agent-option-avatar {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  object-fit: cover;
  display: block;
}

.person-agent-option-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.person-agent-option-title {
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 500;
  line-height: 1.3;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.person-agent-option-desc {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  line-height: 1.35;
  color: $text-muted;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.person-agent-option-check {
  flex: none;
  width: 14px;
  color: $accent-primary;
  font-size: 13px;
  font-weight: 600;
  text-align: center;
}

.person-agent-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
}

.person-agent-empty-text {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
}

@media (max-width: 768px) {
  .person-agent-selector-button.mobile {
    height: 32px;
    min-height: 32px;
    max-width: 116px;
  }
}
</style>
