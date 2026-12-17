<script setup lang="ts">
import { ref } from 'vue'
import { NDropdown } from 'naive-ui'
import { useI18n } from 'vue-i18n'

defineProps<{ downloading: boolean }>()
const emit = defineEmits<{ download: [] }>()
const { t } = useI18n()
const visible = ref(false)
const x = ref(0)
const y = ref(0)
let trigger: EventTarget | null = null

function open(event: MouseEvent) {
  trigger = event.currentTarget
  x.value = event.clientX
  y.value = event.clientY
  visible.value = true
}

function handleClickOutside(event: MouseEvent) {
  // A second right-click can fire contextmenu before the outside mouseup.
  if (event.button === 2 && event.target === trigger) return
  visible.value = false
}

defineExpose({ open, visible })
</script>

<template>
  <NDropdown
    v-model:show="visible"
    trigger="manual"
    placement="bottom-start"
    :x="x"
    :y="y"
    :z-index="5501"
    :options="[{ key: 'download', label: t('files.downloadImage'), disabled: downloading }]"
    @select="emit('download')"
    @clickoutside="handleClickOutside"
  />
</template>
