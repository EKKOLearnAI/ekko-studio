<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { usePersonTiles } from '../person/usePersonTiles'

defineProps<{ tiles: ReturnType<typeof usePersonTiles> }>()
const { t } = useI18n()
</script>

<template>
  <div v-for="(divider, index) in tiles.layout.value.dividers" :key="index" class="pane-divider"
    role="separator" tabindex="0" :aria-label="t('person.resizePanes')"
    :aria-orientation="divider.branch.axis === 'x' ? 'vertical' : 'horizontal'"
    :aria-valuenow="Math.round(divider.branch.ratio * 100)" :style="tiles.dividerStyle(divider)"
    @pointerdown.left.prevent="($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)"
    @pointermove="tiles.dragDivider($event, divider)" @keydown="tiles.nudge($event, divider)" />
</template>

<style scoped lang="scss">
.pane-divider { position: absolute; touch-action: none; user-select: none; border-radius: 3px; }
.pane-divider[aria-orientation="vertical"] { cursor: col-resize; }
.pane-divider[aria-orientation="horizontal"] { cursor: row-resize; }
.pane-divider:hover, .pane-divider:focus-visible, .pane-divider:active { background: rgba(var(--accent-primary-rgb), .35); }
</style>
