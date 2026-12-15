<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCard, NModal } from 'naive-ui'
import { remainingStarInvitationDelay, showStarInvitationOnce } from '@/utils/star-invitation'

const { t } = useI18n()
const visible = ref(false)
let due = false
let timer: ReturnType<typeof setTimeout>

function canShow() {
  return due && !document.hidden
}

function showIfDue() {
  if (canShow()) void showStarInvitationOnce(canShow, () => { visible.value = true })
}

onMounted(() => {
  timer = setTimeout(() => {
    due = true
    showIfDue()
  }, remainingStarInvitationDelay())
  document.addEventListener('visibilitychange', showIfDue)
})

onBeforeUnmount(() => {
  due = false
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', showIfDue)
})
</script>

<template>
  <NModal v-model:show="visible">
    <NCard data-star-invitation role="dialog" aria-modal="true" aria-labelledby="star-invitation-title"
      aria-describedby="star-invitation-description" :bordered="false" closable
      class="star-invitation" @close="visible = false">
      <template #header><span id="star-invitation-title">{{ t('starInvitation.title') }}</span></template>
      <p id="star-invitation-description">{{ t('starInvitation.body') }}</p>
      <template #footer>
        <div class="star-invitation__actions">
          <NButton type="primary" tag="a" href="https://github.com/EKKOLearnAI/ekko-studio"
            target="_blank" rel="noopener noreferrer" @click="visible = false">{{ t('starInvitation.open') }}</NButton>
          <NButton quaternary @click="visible = false">{{ t('common.close') }}</NButton>
        </div>
      </template>
    </NCard>
  </NModal>
</template>

<style scoped>
.star-invitation { width: min(500px, calc(100vw - 32px)); }
.star-invitation p { margin: 0; }
.star-invitation__actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
