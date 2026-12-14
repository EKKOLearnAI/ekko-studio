<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NSlider } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { mountReasoningLiquid } from './reasoningLiquid'

const props = defineProps<{
  index: number
  count: number
  effort: string
  label: string
  disabled: boolean
}>()
const emit = defineEmits<{ change: [index: number] }>()
const { t } = useI18n()
const fill = ref<HTMLElement>()
const pointerActive = ref(false)
let liquid: ReturnType<typeof mountReasoningLiquid> | undefined

onMounted(() => { liquid = mountReasoningLiquid(fill.value!, props) })
watch(() => [props.index, props.count, props.effort], () => liquid?.update(props))
onBeforeUnmount(() => liquid?.dispose())
</script>

<template>
  <div
    class="effort-control"
    :class="{ 'pointer-active': pointerActive }"
    role="group"
    :aria-label="t('chat.reasoningEffort.tooltip')"
    @pointerdown="pointerActive = true"
    @focusout="pointerActive = false"
    @keydown="pointerActive = false"
  >
    <div ref="fill" class="reasoning-track-fill" aria-hidden="true" />
    <div class="effort-ticks" aria-hidden="true">
      <i v-for="n in count" :key="n" :class="{ active: n <= index + 1 }" />
    </div>
    <span class="effort-value">{{ label }}</span>
    <NSlider
      class="reasoning-effort-slider"
      :theme-overrides="{ handleSize: '32px', railHeight: '32px' }"
      :value="index"
      :min="0"
      :max="Math.max(1, count - 1)"
      :disabled="disabled || count <= 1"
      :step="1"
      :tooltip="false"
      @update:value="value => emit('change', Array.isArray(value) ? value[0] : value)"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.effort-control {
  position: relative;
  height: 32px;
  border-radius: 999px;
  background: rgba(var(--text-primary-rgb), 0.1);

  &:not(.pointer-active):has(:focus-visible) {
    outline: 2px solid $accent-primary;
    outline-offset: 3px;
  }
}

.reasoning-effort-slider {
  position: absolute;
  inset: 0;
  opacity: 0;
}

.reasoning-track-fill {
  position: absolute;
  inset: 0 auto 0 0;
  overflow: hidden;
  border-radius: inherit;
  /* theme-exception: artwork -- Preserve the effort palette when canvas rendering is unavailable. */
  background: linear-gradient(90deg, var(--liquid-from), var(--liquid-to));
  box-shadow: 0 0 13px var(--liquid-glow);
}

.effort-ticks {
  position: absolute;
  inset: auto 16px 2px;
  display: flex;
  justify-content: space-between;
  color: $text-muted;

  i {
    width: 3px;
    height: 3px;
    border-radius: 50%;
    background: currentColor;
  }
  .active { color: var(--text-on-overlay); }
}

.effort-value {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  max-width: 90%;
  padding: 0 10px;
  border-radius: 999px;
  /* theme-exception: artwork -- Keep the effort legible across bright sparks and dark ripples. */
  background: rgba(26, 21, 35, 0.72);
  color: var(--text-on-overlay);
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-weight: 500;
  line-height: 22px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
