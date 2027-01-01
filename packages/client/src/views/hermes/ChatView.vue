<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { providePageScripts, supportsPageSession } from '@/plugins/page-host'
import PageLoading from '@/components/common/PageLoading.vue'
import { useRoute, useRouter } from 'vue-router'
import ChatPanel from '@/components/hermes/chat/ChatPanel.vue'
import { useAppStore } from '@/stores/hermes/app'
import { useChatStore } from '@/stores/hermes/chat'
import { useProfilesStore } from '@/stores/hermes/profiles'
import { useSettingsStore } from '@/stores/hermes/settings'
import { fetchSession } from '@/api/studio/sessions'
import { useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'

const appStore = useAppStore()
const chatStore = useChatStore()
const profilesStore = useProfilesStore()
const settingsStore = useSettingsStore()
const route = useRoute()
const router = useRouter()
const message = useMessage()
const { t } = useI18n()

const routeSessionId = computed(() => {
  const value = route.params.sessionId
  return typeof value === 'string' && value.trim() ? value : null
})

const routeProfile = computed(() => {
  const value = route.query.profile
  return typeof value === 'string' && value.trim() ? value : null
})

const routeMessageId = computed(() => {
  const value = route.query.message
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : null
})

const isStandaloneChat = computed(() => route.meta?.standaloneChat === true)
type ChatContentMode = 'chat' | 'connections' | 'agents' | 'models'

const contentMode = computed<ChatContentMode>(() => {
  if (route.name === 'hermes.connections') return 'connections'
  if (route.name === 'hermes.agentManager') return 'agents'
  if (route.name === 'hermes.models') return 'models'
  return 'chat'
})
const productTitle = 'Ekko Studio'
const initializing = ref(true)
const routeLoading = ref(false)
let routeLoadSequence = 0
let disposed = false
const pageLoading = computed(() => contentMode.value === 'chat' && (
  initializing.value || routeLoading.value || chatStore.isLoadingSessions || chatStore.isLoadingMessages
))
providePageScripts(() => {
  const session = chatStore.activeSession
  const name = String(route.name), profile = session?.profile || 'default'
  if (!['hermes.chat', 'hermes.session', 'desktop.chat'].includes(name) || pageLoading.value || !session || !supportsPageSession(session)
    || (routeSessionId.value && session.id !== routeSessionId.value)
    || (routeProfile.value && profile !== routeProfile.value)
    || profile !== (profilesStore.activeProfileName || 'default')) return null
  return { page: 'chat', route: name, profile, sessionId: session.id }
})
const tabTitle = computed(() => {
  if (route.name !== 'hermes.session' && route.name !== 'desktop.chat') return productTitle
  return chatStore.activeSession?.title?.trim() || productTitle
})

watch(tabTitle, (value) => {
  document.title = value
}, { immediate: true })

onUnmounted(() => {
  disposed = true
  routeLoadSequence++
  document.title = productTitle
})

async function loadRouteSession() {
  const sessionId = routeSessionId.value
  const focusId = routeMessageId.value
  await chatStore.loadSessions(chatStore.sessionProfileFilter, sessionId, focusId)
  if (disposed || routeSessionId.value !== sessionId || routeMessageId.value !== focusId) return
  // Task links can point outside the sidebar's first page, including archived chats.
  if (sessionId && chatStore.activeSessionId !== sessionId) {
    const session = await fetchSession(sessionId, routeProfile.value)
    if (disposed || routeSessionId.value !== sessionId || routeMessageId.value !== focusId) return
    if (session && (!routeProfile.value || (session.profile || 'default') === routeProfile.value)
      && !['group_chat', 'workflow', 'global_agent'].includes(session.source || '')) {
      chatStore.ensureSessionLoaded(session)
      await chatStore.switchSession(sessionId, focusId)
    }
  }
  if (!disposed && sessionId && routeSessionId.value === sessionId && chatStore.activeSessionId !== sessionId) {
    await router.replace({ name: 'hermes.chat' })
  } else if (!disposed && focusId && routeMessageId.value === focusId && chatStore.focusMessageId !== focusId) {
    message.warning(t('sessionTasks.jumpUnavailable'))
  }
}

async function applyRouteProfile() {
  const profile = routeProfile.value
  if (!profile || profile === profilesStore.activeProfileName) return
  if (!profilesStore.profiles.some(item => item.name === profile)) return
  await profilesStore.switchProfile(profile)
  chatStore.setSessionProfileFilter(profile)
}

onMounted(async () => {
  chatStore.setRuntimeMode('default')
  const models = appStore.loadModels()
  // 先加载 profile，确保缓存 key 使用正确的 profile name；同时预取显示设置，
  // 让聊天完成提示音不依赖用户先打开 Settings 页面。
  try {
    await Promise.all([
      profilesStore.fetchProfiles(),
      settingsStore.fetchSettings(),
    ])
    if (disposed) return
    chatStore.validateSessionProfileFilter(profilesStore.profiles.map(profile => profile.name))
    do {
      const target = [routeSessionId.value, routeProfile.value, routeMessageId.value].join(':')
      await applyRouteProfile()
      if (disposed) return
      await Promise.all([models, loadRouteSession()])
      if (target === [routeSessionId.value, routeProfile.value, routeMessageId.value].join(':')) break
    } while (!disposed)
  } catch (error) {
    console.error('Failed to initialize chat page:', error)
  } finally {
    initializing.value = false
  }
})

watch([routeSessionId, routeProfile, routeMessageId], async ([sessionId, , focusId]) => {
  if (initializing.value || !chatStore.sessionsLoaded) return
  const sequence = ++routeLoadSequence
  routeLoading.value = true
  try {
    await applyRouteProfile()
    if (disposed || sequence !== routeLoadSequence) return
    if (!sessionId) {
      await chatStore.loadSessions(chatStore.sessionProfileFilter)
      return
    }
    if (chatStore.activeSessionId === sessionId && (!focusId || chatStore.focusMessageId === focusId)) return

    const exists = chatStore.sessions.some(session => session.id === sessionId)
    if (!exists) {
      await loadRouteSession()
      return
    }

    const opened = await chatStore.switchSession(sessionId, focusId, chatStore.isSplitSession(sessionId))
    if (sequence === routeLoadSequence && focusId && !opened) message.warning(t('sessionTasks.jumpUnavailable'))
  } catch (error) {
    console.error('Failed to switch chat page:', error)
  } finally {
    if (sequence === routeLoadSequence) routeLoading.value = false
  }
})
</script>

<template>
  <PageLoading :show="pageLoading" :initial-only="contentMode === 'chat'" class="chat-view" :class="{ 'chat-view--standalone': isStandaloneChat }">
    <ChatPanel
      :standalone="isStandaloneChat"
      :workbench-ready="!initializing && !isStandaloneChat && contentMode === 'chat'"
      :content-mode="contentMode"
    />
  </PageLoading>
</template>

<style scoped lang="scss">
.chat-view {
  height: 100%;
  display: flex;
  flex-direction: column;

  &--standalone {
    height: 100%;
  }
}
</style>
