<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

export interface MessageQueueFloatItem {
  id: string
  text: string
  secondary?: string
  position?: number
  removeDisabled?: boolean
  canInsertSafely?: boolean
}

const props = withDefaults(defineProps<{
  items: MessageQueueFloatItem[]
  testId?: string
  canInsert?: boolean
  canRemove?: boolean
  removeDisabled?: boolean
  activeInsertId?: string | null
  safeActive?: boolean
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
  insert: [id: string]
  'insert-safe': [id: string]
  remove: [id: string]
}>()
const { t } = useI18n()

function resolvedInsertTitle(item: MessageQueueFloatItem): string {
  return props.insertTitle?.(item) || t('chat.insertQueuedMessage')
}

function resolvedRemoveTitle(item: MessageQueueFloatItem): string {
  if (typeof props.removeTitle === 'function') return props.removeTitle(item)
  return props.removeTitle || t('chat.removeQueuedMessage')
}

const actionHint = ref('')
const activeItem = computed(() => props.items.find(item => item.id === props.activeInsertId))

function showActionHint(event: PointerEvent | FocusEvent) {
  if ('pointerType' in event && event.pointerType === 'touch') return
  const button = event.target instanceof Element ? event.target.closest('button') : null
  actionHint.value = button?.getAttribute('aria-label') || ''
}
</script>

<template>
  <div
    v-if="items.length > 0"
    class="queue-float-panel"
    :data-testid="testId"
    aria-live="polite"
  >
    <div class="queue-float-header">
      <span>{{ t('chat.messageQueue') }}</span>
      <strong>{{ items.length }}</strong>
      <span v-if="activeItem" class="queue-hint">{{ resolvedInsertTitle(activeItem) }}</span>
      <span v-else class="queue-hint" aria-hidden="true">{{ actionHint }}</span>
    </div>
    <div
      class="queue-float-list"
      @pointerover="showActionHint"
      @pointerleave="actionHint = ''"
      @focusin="showActionHint"
      @focusout="actionHint = ''"
      @click.capture="actionHint = ''"
    >
      <div
        v-for="(item, index) in items"
        :key="item.id"
        class="queue-float-item"
        :data-queue-id="item.id"
      >
        <span class="queue-index">{{ item.position || index + 1 }}</span>
        <span v-if="item.secondary" class="queue-agent">{{ item.secondary }}</span>
        <span class="queue-text" :title="item.text">{{ item.text }}</span>
        <button
          v-if="canInsert && item.canInsertSafely"
          type="button"
          class="queue-insert queue-safe"
          :class="{ 'queue-insert--active': safeActive && activeInsertId === item.id }"
          :disabled="!!activeInsertId"
          :title="activeInsertId ? resolvedInsertTitle(item) : t('chat.safeInsertQueuedMessage')"
          :aria-label="activeInsertId ? resolvedInsertTitle(item) : t('chat.safeInsertQueuedMessage')"
          @click="emit('insert-safe', item.id)"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
            <path d="M10.2 19A8.2 8.2 0 1 1 19 11.5M10.8 6.5v4.4l2.8 1.7" />
            <path d="M13.3 18h8.6m-3.6-3.6 3.6 3.6-3.6 3.6" stroke-width="2" />
          </svg>
        </button>
        <button
          v-if="canInsert"
          type="button"
          class="queue-insert"
          :class="{ 'queue-insert--active': (!safeActive || !item.canInsertSafely) && activeInsertId === item.id }"
          :disabled="!!activeInsertId"
          :title="resolvedInsertTitle(item)"
          :aria-label="resolvedInsertTitle(item)"
          @click="emit('insert', item.id)"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3.1" y="3.1" width="12" height="12" rx="2.6" stroke="none" fill="currentColor" />
            <path d="M13.3 18h8.6m-3.6-3.6 3.6 3.6-3.6 3.6" />
          </svg>
        </button>
        <button
          v-if="canRemove"
          type="button"
          class="queue-remove"
          :disabled="removeDisabled || item.removeDisabled"
          :title="resolvedRemoveTitle(item)"
          :aria-label="resolvedRemoveTitle(item)"
          @click="emit('remove', item.id)"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" aria-hidden="true">
            <path d="m6 6 12 12M6 18 18 6" />
          </svg>
        </button>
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
  padding: 0 calc(8px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 14px);
  background: var(--theme-overlay-bg, $bg-card);
  box-shadow: var(--composer-shadow);
  color: $text-primary;
  font-size: var(--font-size-base, 14px);

  // The task queue sits in the composer. Only the list scrolls below its header.
  &[data-theme-surface="input"] {
    display: flex;
    flex-direction: column;
    max-height: 180px;
    background: var(--theme-input-bg, var(--bg-composer));
    border-color: var(--theme-input-border, var(--composer-border-color));
  }
}

.queue-float-header {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-inline: 9px;
  min-height: calc(43px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid $border-light;
  font-weight: 600;
  white-space: nowrap;

  strong {
    min-width: 19px;
    padding: 0 5px;
    border-radius: 6px;
    background: rgba(var(--text-primary-rgb), 0.07);
    color: $text-secondary;
    font-size: calc(11em / 14);
    line-height: 18px;
    text-align: center;
  }
}

.queue-hint,
.queue-agent,
.queue-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-hint {
  margin-inline-start: auto;
  font-size: calc(12em / 14);
  color: $text-secondary;
  font-weight: 400;
}

.queue-float-list {
  margin-top: 4px;
  max-height: 172px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.queue-float-item {
  display: flex;
  align-items: center;
  min-height: calc(39px * var(--spacing-scale, 1));
  padding-inline: 4px 1px;
  border-radius: 9px;
}

.queue-index {
  flex: none;
  min-width: 22px;
  color: $text-secondary;
  font-size: calc(12em / 14);
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.queue-agent {
  flex: none;
  max-width: min(96px, 30%);
  margin-inline-start: 7px;
  font-size: calc(11em / 14);
  font-weight: 600;
  color: $text-secondary;
}

.queue-text {
  flex: 1;
  margin-inline: 7px 9px;
  font-size: calc(13em / 14);
  line-height: 1.6;
}

.queue-insert,
.queue-remove {
  flex: none;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: $text-secondary;
  background: transparent;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: -2px;
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }

  &:active:not(:disabled),
  &.queue-insert--active {
    opacity: 1;
    color: $text-primary;
    background: rgba(var(--text-primary-rgb), 0.12);
  }
}

.queue-insert + .queue-insert { margin-inline-start: 3px; }

.queue-remove {
  color: $text-muted;
  margin-inline-start: 7px;
}

@media (hover: hover) {
  .queue-float-item:hover {
    background: rgba(var(--text-primary-rgb), 0.035);
  }

  .queue-insert:hover:not(:disabled),
  .queue-remove:hover:not(:disabled) {
    color: $text-primary;
    background: rgba(var(--text-primary-rgb), 0.07);
  }
}

@media (max-width: 640px), (pointer: coarse) {
  .queue-float-list { max-height: min(220px, 34dvh); }
  .queue-float-item { min-height: 44px; }

  .queue-insert,
  .queue-remove {
    width: 44px;
    height: 44px;
  }

  .queue-insert + .queue-insert,
  .queue-remove { margin-inline-start: 0; }
}
</style>
