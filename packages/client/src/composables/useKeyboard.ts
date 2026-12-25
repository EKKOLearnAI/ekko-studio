import { nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { useNewChatRequest } from './useNewChatRequest'
import { useSessionSearch } from './useSessionSearch'

export function useKeyboard() {
  const router = useRouter()
  const { sessionSearchOpen, openSessionSearch, closeSessionSearch } = useSessionSearch()
  const { newChatRequested, requestNewChat, clearNewChatRequest } = useNewChatRequest()

  async function openNewChat() {
    requestNewChat()
    // A mounted chat panel takes the request right away; other pages open one first.
    await nextTick()
    if (!newChatRequested.value) return
    if (await router.push({ name: 'hermes.chat' })) clearNewChatRequest()
  }

  function handleKeydown(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey

    if (mod && e.key === 'n') {
      const { meta } = router.currentRoute.value
      if (meta.public || meta.standaloneChat) return
      e.preventDefault()
      void openNewChat()
      return
    }

    if (mod && e.key === 'j') {
      e.preventDefault()
      router.push({ name: 'hermes.jobs' })
      return
    }

    if (mod && e.key === ',') {
      if (router.currentRoute.value.name === 'login') return
      e.preventDefault()
      router.push({ name: 'hermes.settings' })
      return
    }

    if (mod && e.key.toLowerCase() === 'k') {
      if (router.currentRoute.value.name === 'login') return
      e.preventDefault()
      openSessionSearch()
      return
    }

    if (e.key === 'Escape') {
      if (sessionSearchOpen.value) {
        e.preventDefault()
        closeSessionSearch()
        return
      }
      // Close any open modals — naive-ui handles this internally
      const modal = document.querySelector('.n-modal-mask')
      if (modal) {
        const closeBtn = modal.querySelector('.n-base-close') as HTMLElement
        closeBtn?.click()
      }
    }
  }

  onMounted(() => {
    window.addEventListener('keydown', handleKeydown)
  })

  onUnmounted(() => {
    window.removeEventListener('keydown', handleKeydown)
  })
}
