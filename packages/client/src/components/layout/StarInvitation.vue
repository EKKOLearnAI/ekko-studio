<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { NButton, NCard, NModal } from 'naive-ui'
import { useChatStore } from '@/stores/hermes/chat'
import { useSessionStateStore } from '@/stores/hermes/session-state'
import { isCurrentListVisit, pendingInboxQuiet } from '@/composables/useStarInvitation'
import { showStarInvitation, snoozeStarInvitation } from '@/utils/star-invitation'

const props = defineProps<{ blocked: boolean }>()
const { t } = useI18n()
const router = useRouter(), route = useRoute()
const sessions = useSessionStateStore()
const chat = useChatStore()
const visible = ref(false)
const first = ref(false)
const busy = computed(() => props.blocked || !pendingInboxQuiet.value || !sessions.ready
  || chat.isRunActive || chat.sessions.some(session => chat.isSessionWorking(session.id))
  || Array.from(sessions.sessions.values()).some(session => session.working || session.backgroundPending > 0))
const overlays = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], .n-modal, .n-drawer, .n-popover:not(.n-tooltip), .n-dropdown-menu'
function hasOverlay() {
  return Array.from(document.querySelectorAll<HTMLElement>(overlays)).some(el =>
    !el.closest('[data-star-invitation]') && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
}
let mounted = false
let quiet = false
let finished = false
let epoch = 0
let timer: ReturnType<typeof setTimeout> | undefined
let observer: MutationObserver | undefined
const inputs = ['pointerdown', 'pointermove', 'wheel', 'scroll', 'keydown', 'input', 'touchstart', 'touchmove', 'focusin']
function allowed() {
  return mounted && !busy.value && isCurrentListVisit(router)
    && document.visibilityState === 'visible' && document.hasFocus() && !hasOverlay()
}
function schedule() {
  clearTimeout(timer)
  const ticket = ++epoch
  if (!quiet || finished) return
  timer = setTimeout(() => {
    void showStarInvitation(() => ticket === epoch && allowed(), isFirst => {
      finished = true
      first.value = isFirst
      visible.value = true
    })
  }, 10_000)
}
function refresh() {
  const next = allowed()
  if (visible.value && (busy.value || hasOverlay())) visible.value = false
  if (quiet === next) return
  quiet = next
  schedule()
}
function activity() {
  if (!finished && quiet) schedule()
}
function snooze() {
  if (first.value) void snoozeStarInvitation()
  visible.value = false
}
watch([busy, () => route.fullPath], refresh, { flush: 'post' })
onMounted(() => {
  mounted = true
  sessions.start()
  observer = new MutationObserver(refresh)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'style', 'open', 'hidden', 'aria-hidden', 'aria-modal', 'role'] })
  for (const event of inputs) window.addEventListener(event, activity, { capture: true, passive: true })
  window.addEventListener('focus', refresh)
  window.addEventListener('blur', refresh)
  document.addEventListener('visibilitychange', refresh)
  refresh()
})
onBeforeUnmount(() => {
  mounted = false
  ++epoch
  clearTimeout(timer)
  observer?.disconnect()
  for (const event of inputs) window.removeEventListener(event, activity, true)
  window.removeEventListener('focus', refresh)
  window.removeEventListener('blur', refresh)
  document.removeEventListener('visibilitychange', refresh)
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
          <NButton v-if="first" @click="snooze">{{ t('starInvitation.later') }}</NButton>
          <NButton quaternary @click="visible = false">{{ t('starInvitation.never') }}</NButton>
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
