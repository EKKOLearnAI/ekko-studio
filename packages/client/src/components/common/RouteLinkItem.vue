<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'

const props = withDefaults(defineProps<{
  follow?: () => void
  to: RouteLocationRaw
  active?: boolean
  exact?: boolean
  title?: string
}>(), {
  active: undefined,
  exact: false,
})
function navigate(event: MouseEvent, followLink: (event: MouseEvent) => void) {
  if (props.follow && event.button === 0 && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    event.preventDefault()
    props.follow()
  } else followLink?.(event)
}
</script>

<template>
  <RouterLink v-slot="slotProps" :to="props.to" custom>
    <a
      class="route-link-item"
      :class="{ active: props.active ?? (props.exact ? !!slotProps?.isExactActive : !!slotProps?.isActive) }"
      :href="slotProps?.href || '#'"
      :title="props.title"
      :aria-current="(props.active ?? (props.exact ? !!slotProps?.isExactActive : !!slotProps?.isActive)) ? 'page' : undefined"
      @click="navigate($event, slotProps?.navigate)"
    >
      <slot />
    </a>
  </RouterLink>
</template>
