<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { downloadPreviewImage } from '@/api/studio/download'
import ImageDownloadMenu from '../files/ImageDownloadMenu.vue'

const props = defineProps<{
  src: string
  alt: string
}>()

const emit = defineEmits<{
  close: []
}>()

const { t } = useI18n()
const message = useMessage()
const menu = ref<InstanceType<typeof ImageDownloadMenu> | null>(null)
const downloading = ref(false)

async function handleDownload() {
  if (downloading.value) return
  downloading.value = true
  try {
    await downloadPreviewImage(props.src, props.alt)
  } catch {
    message.error(t('download.downloadFailed'))
  } finally {
    downloading.value = false
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && !menu.value?.visible) emit('close')
}

// Check the menu before the dropdown handles Escape and dismisses itself.
onMounted(() => window.addEventListener('keydown', handleKeydown, true))
onUnmounted(() => window.removeEventListener('keydown', handleKeydown, true))
</script>

<template>
  <Teleport to="body">
    <div
      class="image-preview-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="alt"
      @click.self="emit('close')"
    >
      <img
        :src="src"
        :alt="alt"
        class="image-preview-img"
        @contextmenu.prevent.stop="menu?.open($event)"
        @click="emit('close')"
      />
      <ImageDownloadMenu ref="menu" :downloading="downloading" @download="handleDownload" />
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
.image-preview-overlay {
  position: fixed;
  inset: 0;
  // Keep the preview below its dropdown and Naive UI's message layer.
  z-index: 5500;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 5vh 5vw;
  background: rgba(0, 0, 0, 0.85);
  cursor: zoom-out;
}

.image-preview-img {
  display: block;
  max-width: 90vw;
  max-height: 90vh;
  object-fit: contain;
  border-radius: var(--radius-component, 6px);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
}
</style>
