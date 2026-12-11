<script setup lang="ts">
import { ref, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'

export interface MessageQueueFloatItem {
  id: string
  text: string
  inputTurnId?: string
  currentTurnPending?: boolean
  secondary?: string
  position?: number
  removeDisabled?: boolean
}

const props = withDefaults(defineProps<{
  items: MessageQueueFloatItem[]
  testId?: string
  showCurrentTurn?: boolean
  canInsert?: boolean
  canRemove?: boolean
  removeDisabled?: boolean
  activeInsertId?: string | null
  insertTitle?: (item: MessageQueueFloatItem) => string
  removeTitle?: string | ((item: MessageQueueFloatItem) => string)
}>(), {
  testId: undefined,
  canInsert: false,
  canRemove: true,
  removeDisabled: false,
  activeInsertId: null,
  insertTitle: undefined,
  removeTitle: undefined,
})

const emit = defineEmits<{
  currentTurn: [id: string]
  insert: [id: string]
  remove: [id: string]
}>()
const { t } = useI18n()

const expandedId = ref<string | null>(null)
watchEffect(() => {
  if (!props.items.some(item => item.id === expandedId.value) || !(props.canInsert || props.showCurrentTurn || props.canRemove)) expandedId.value = null
})

function collapse(event: Event) {
  if (!expandedId.value) return
  const trigger = (event.currentTarget as HTMLElement).closest('.queue-float-item')?.querySelector<HTMLButtonElement>('.queue-more')
  expandedId.value = null
  trigger?.focus({ preventScroll: true })
}

function resolvedInsertTitle(item: MessageQueueFloatItem): string {
  return props.insertTitle?.(item) || t('chat.insertQueuedMessage')
}

function resolvedRemoveTitle(item: MessageQueueFloatItem): string {
  if (typeof props.removeTitle === 'function') return props.removeTitle(item)
  return props.removeTitle || t('chat.removeQueuedMessage')
}
</script>

<template>
  <div
    v-if="items.length > 0"
    class="queue-float-panel" data-theme-surface="card"
    role="region" :aria-label="t('chat.messageQueue')"
    :data-testid="testId"
    aria-live="polite"
  >
    <div class="queue-float-header" :title="t('chat.messageQueue')">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M9 5h12M9 12h12M9 19h12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        <circle cx="3" cy="5" r="1.4" /><circle cx="3" cy="12" r="1.4" /><circle cx="3" cy="19" r="1.4" />
      </svg>
      <strong>{{ items.length }}</strong>
    </div>
    <div class="queue-float-list" :class="{ expanded: expandedId }">
      <div
        v-for="(item, index) in items"
        :key="item.id"
        v-show="!expandedId || expandedId === item.id"
        class="queue-float-item"
        @keydown.esc="collapse($event)"
        :data-queue-id="item.id"
      >
        <span class="queue-index">{{ item.position || index + 1 }}</span>
        <span v-if="item.secondary" class="queue-agent">{{ item.secondary }}</span>
        <span class="queue-text">{{ item.text }}</span>
        <span v-if="item.currentTurnPending || activeInsertId === item.id" class="queue-state" role="status">
          {{ activeInsertId === item.id ? resolvedInsertTitle(item) : t('chat.waitingForTurnInput') }}
        </span>
        <button v-if="canInsert || showCurrentTurn || canRemove" type="button" class="queue-more"
          :class="{ active: expandedId === item.id }" :aria-expanded="expandedId === item.id"
          :aria-label="[expandedId === item.id ? t('common.close') : t('chat.more'), item.text].join(' · ')"
          :title="expandedId === item.id ? t('common.close') : t('chat.more')"
          @click="expandedId = expandedId === item.id ? null : item.id">
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="expandedId === item.id" d="m7 7 10 10M17 7 7 17" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
            <g v-else fill="currentColor"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></g>
          </svg>
        </button>
        <div v-if="expandedId === item.id" class="queue-options" role="group" :aria-label="item.text">
          <button v-if="showCurrentTurn" type="button" class="queue-choice"
            :disabled="!item.inputTurnId || item.currentTurnPending || !!activeInsertId"
            @click="collapse($event); emit('currentTurn', item.id)">
            <strong>{{ t(item.currentTurnPending ? 'chat.waitingForTurnInput' : 'chat.insertInTurn') }}</strong>
            <small>{{ t(item.inputTurnId ? 'chat.currentTurnHint' : 'chat.currentTurnUnavailable') }}</small>
          </button>
          <button v-if="canInsert" type="button" class="queue-choice" :disabled="!!activeInsertId" :aria-busy="activeInsertId === item.id"
            @click="collapse($event); emit('insert', item.id)">
            <strong>{{ resolvedInsertTitle(item) }}</strong>
            <small v-if="showCurrentTurn && !activeInsertId">{{ t('chat.stopAndInsertHint') }}</small>
          </button>
          <button v-if="canRemove" type="button" class="queue-choice queue-remove" :disabled="removeDisabled || item.removeDisabled"
            @click="collapse($event); emit('remove', item.id)">{{ resolvedRemoveTitle(item) }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use "@/styles/variables" as *;

.queue-float-panel {
  pointer-events: auto;
  align-self: flex-end;
  width: min(380px, 100%);
  padding: calc(10px * var(--spacing-scale, 1));
  box-sizing: border-box;
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 16px);
  background: $bg-card;
  box-shadow: var(--overlay-shadow);
}

.queue-float-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 5px 6px;
  color: $text-secondary;

  strong {
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
}

.queue-float-list {
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
  max-height: 172px;
  overflow-y: auto;
}

.queue-float-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  min-height: 34px;
  padding: calc(7px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  border-radius: var(--radius-component, 11px);
  color: $text-primary;
}

.queue-index {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-component, 7px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;
  font-variant-numeric: tabular-nums;
}

.queue-agent {
  flex: 0 0 auto;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-weight: 600;
  color: $text-secondary;
}

.queue-text {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
}

.queue-float-list.expanded { max-height: min(300px, 45dvh); }
.queue-state { max-width: 40%; font-size: 11px; color: $text-secondary; }

.queue-more, .queue-choice {
  font-family: inherit;
  color: $text-primary;
  background: transparent;
  border: 0;
  cursor: pointer;

  &:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
  &:hover:not(:disabled), &:active:not(:disabled) { background: var(--bg-hover); }
}

.queue-more {
  display: grid;
  place-items: center;
  flex: 0 0 36px;
  height: 36px;
  padding: 0;
  color: $text-secondary;
  border-radius: 50%;
  &.active { background: var(--bg-hover); }
}

.queue-options {
  flex: 0 0 100%;
  display: flex;
  flex-direction: column;
  border-top: 1px solid $border-color;
  padding-top: 4px;
}

.queue-choice {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 7px 10px;
  border-radius: 6px;
  text-align: start;
  font-size: 13px;
  line-height: 1.4;
  strong { font-weight: 600; }
  small { font-size: 12px; color: $text-secondary; }
  &:disabled { opacity: .55; cursor: default; }
}

.queue-remove { color: $text-secondary; min-height: 36px; justify-content: center; }

@media (max-width: 640px) {
  .queue-float-panel {
    padding: 7px;
  }

  .queue-float-list {
    max-height: min(220px, 34dvh);
  }

  .queue-float-item {
    gap: 4px;
    padding: 2px;
  }
}
</style>
