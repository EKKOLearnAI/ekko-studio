<script setup lang="ts">
import { fetchAgentAvailabilitySnapshot } from '@/api/agent-status'
import PageSidebar from "@/components/layout/PageSidebar.vue"
import SidebarResizeHandle from "@/components/layout/SidebarResizeHandle.vue"
import { usePageSidebarState } from "@/composables/usePageSidebar"
import PageLoading from '@/components/common/PageLoading.vue'
import PageHeader from '@/components/layout/PageHeader.vue'
import HeaderSidebarToggle from '@/components/layout/HeaderSidebarToggle.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { type Session } from '@/stores/hermes/chat'
import { useAppStore } from '@/stores/hermes/app'
import { useProfilesStore } from '@/stores/hermes/profiles'
import { NSpin, NButton, NDropdown, NPopconfirm, NTooltip, useMessage, type DropdownOption } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { getSourceLabel } from '@/shared/session-display'
import { historySessionSource, sessionAgentFields } from '@/utils/hermes/session-agent'
import { copyToClipboard } from '@/utils/clipboard'
import { mergeTaskPlanMessages } from '@/utils/task-plan'
import HistoryMessageList from '@/components/hermes/chat/HistoryMessageList.vue'
import SessionListItem from '@/components/hermes/chat/SessionListItem.vue'
import OutlinePanel from '@/components/hermes/chat/OutlinePanel.vue'
import PageSidebarNav from '@/components/layout/PageSidebarNav.vue'
import ListActionsMenu from '@/components/layout/ListActionsMenu.vue'
import PageSidebarFooter from '@/components/layout/PageSidebarFooter.vue'
import { setSessionPinned, batchDeleteSessions, deleteSession, fetchHermesSessionGroups, fetchHermesSessionPage, fetchArchivedSessions, fetchHermesSession, fetchSessionMessagesPage, importHermesSession, unarchiveSession, type HermesMessage, type SessionSummary } from '@/api/studio/sessions'

const appStore = useAppStore()
const profilesStore = useProfilesStore()
const message = useMessage()
const { t } = useI18n()
const route = useRoute()
const router = useRouter()

const routeSessionId = computed(() => {
  const value = route.params.sessionId
  return typeof value === 'string' && value.trim() ? value : null
})

const routeProfile = computed(() => {
  const value = route.query.profile
  return typeof value === 'string' && value.trim() ? value : null
})

const showArchived = computed(() => route.query.archived === '1')
const archivedHasMore = ref(false)
const archivedOffset = ref(0)

const effectiveHistoryProfile = computed(() => routeProfile.value || profilesStore.activeProfileName || null)

// Hermes history sessions grouped by source, including Web UI/API Server.
const hermesSessions = ref<SessionSummary[]>([])
const hermesSessionsLoading = ref(false)
const hermesSessionsLoaded = ref(false)
const initializingPage = ref(true)
const historySessionLoading = ref(false)
const pageLoading = computed(() => initializingPage.value || hermesSessionsLoading.value || historySessionLoading.value)
let historySessionRequestId = 0
let pendingHistorySessionKey: string | null = null
let disposed = false
let historyNavigationId = 0
// History page's own selected session (independent from chatStore)
const historySessionId = ref<string | null>(null)
const historySession = ref<Session | null>(null)
const showOutline = ref(false)
const historyMessageListRef = ref<InstanceType<typeof HistoryMessageList> | null>(null)
const isBatchMode = ref(false)
const isBatchDeleting = ref(false)
const showBatchDeleteConfirm = ref(false)
const selectedSessionKeys = ref<Set<string>>(new Set())
const contextSessionId = ref<string | null>(null)
const showContextMenu = ref(false)
const contextMenuX = ref(0)
const contextMenuY = ref(0)
let hermesSessionsRequestId = 0
const HISTORY_PAGE_SIZE = 150
const HISTORY_GROUP_PAGE_SIZE = 50
const collapsedGroups = ref<Set<string>>(new Set(JSON.parse(localStorage.getItem('hermes_collapsed_groups') || '[]')))
const sourceHasMore = ref<Record<string, boolean>>({})
const sourceLoading = ref<Record<string, boolean>>({})
const sourceOffsets = ref<Record<string, number>>({})

function handleOutlineNavigate(target: { messageId: string; anchorId: string }) {
  historyMessageListRef.value?.scrollToAnchor(target.messageId, target.anchorId)
  if (isMobile.value) showOutline.value = false
}

async function loadHermesSessions() {
  const requestId = ++hermesSessionsRequestId
  const requestedProfile = effectiveHistoryProfile.value
  hermesSessionsLoading.value = true
  try {
    const includedIds: string[] = []
    if (routeSessionId.value && !includedIds.includes(routeSessionId.value)) includedIds.push(routeSessionId.value)
    if (showArchived.value) {
      const page = await fetchArchivedSessions(0, HISTORY_GROUP_PAGE_SIZE, requestedProfile)
      const selected = routeSessionId.value && !page.sessions.some(s => s.id === routeSessionId.value)
        ? await fetchArchivedSessions(0, 1, requestedProfile, routeSessionId.value) : null
      if (disposed || requestId !== hermesSessionsRequestId || requestedProfile !== effectiveHistoryProfile.value || !showArchived.value) return false
      hermesSessions.value = [...page.sessions, ...(selected?.sessions || [])]
      archivedOffset.value = page.sessions.length
      archivedHasMore.value = page.hasMore
      sourceHasMore.value = {}
      sourceLoading.value = {}
      hermesSessionsLoaded.value = true
      return true
    }
    const result = await fetchHermesSessionGroups(HISTORY_GROUP_PAGE_SIZE, requestedProfile, includedIds)
    if (disposed || requestId !== hermesSessionsRequestId || requestedProfile !== effectiveHistoryProfile.value) return false
    const sessionsByKey = new Map<string, SessionSummary>()
    for (const session of result.groups.flatMap(group => group.sessions)) {
      sessionsByKey.set(`${session.profile || 'default'}\u0000${session.id}`, session)
    }
    for (const session of result.included) {
      sessionsByKey.set(`${session.profile || 'default'}\u0000${session.id}`, session)
    }
    hermesSessions.value = [...sessionsByKey.values()]
    sourceHasMore.value = Object.fromEntries(result.groups.map(group => [group.source, group.hasMore]))
    sourceOffsets.value = Object.fromEntries(result.groups.map(group => [group.source, group.sessions.length]))
    sourceLoading.value = {}
    hermesSessionsLoaded.value = true
    return true
  } catch (err) {
    console.error('Failed to load Hermes sessions:', err)
    return false
  } finally {
    if (requestId === hermesSessionsRequestId) {
      hermesSessionsLoading.value = false
    }
  }
}

// Initialize synchronously from the media query so first paint is correct.
const { expanded: showSessions, isMobile } = usePageSidebarState()
watch(
  showSessions,
  expanded => appStore.setPageSidebarExpanded(expanded),
  { immediate: true },
)



function findHistorySession(sessionId: string): SessionSummary | undefined {
  return hermesSessions.value.find(session => session.id === sessionId)
}

const contextSessionSummary = computed(() =>
  contextSessionId.value ? findHistorySession(contextSessionId.value) || null : null,
)

const contextSessionPinned = computed(() =>
  contextSessionId.value ? Boolean(contextSessionSummary.value?.is_pinned) : false,
)

const contextMenuOptions = computed<DropdownOption[]>(() => {
  const options: DropdownOption[] = [
    {
      label: t('chat.importToWebUi'),
      key: 'import-webui',
      disabled: Boolean(contextSessionSummary.value?.webui_imported),
    },
    { label: t(contextSessionPinned.value ? 'chat.unpin' : 'chat.pin'), key: 'pin', disabled: contextSessionSummary.value?.webui_imported === false },
    ...(contextSessionSummary.value?.is_archived ? [{ label: t('chat.unarchiveSession'), key: 'unarchive' }] : []),
    { label: t('chat.copySessionLink'), key: 'copy-link' },
    { label: t('chat.copySessionId'), key: 'copy-id' },
  ]
  return options
})

function isHistoryMoaToolDisplay(message: HermesMessage): boolean {
  return (message.role === 'moa' || message.display_role === 'tool')
    && (message.tool_name === 'moa_reference' || message.tool_name === 'moa_aggregating')
}

function parseHistoryMoaToolPayload(toolName: string | null, value: unknown): { preview?: string; result?: unknown } | null {
  if (toolName !== 'moa_reference' && toolName !== 'moa_aggregating') return null
  const payload = typeof value === 'string'
    ? (() => {
        try {
          return JSON.parse(value)
        } catch {
          return null
        }
      })()
    : value
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>
  const preview = typeof data.preview === 'string'
    ? data.preview
    : typeof data.label === 'string'
      ? data.label
      : typeof data.aggregator === 'string'
        ? data.aggregator
        : undefined
  const result = data.text ?? data.result
  return { preview, result }
}

function mapHistoryMessages(messages: HermesMessage[]): Session['messages'] {
  return messages.map(m => {
    const displayRole = isHistoryMoaToolDisplay(m) ? 'tool' : (m.display_role || m.role)
    const msg: Session['messages'][number] = {
      id: String(m.id),
      role: displayRole === 'moa' ? 'system' : displayRole,
      content: m.content || '',
      timestamp: m.timestamp * 1000,
      reasoning: m.reasoning || undefined,
      systemType: displayRole === 'command' ? 'command' : undefined,
      runMarker: m.run_marker,
    }

    if (m.role === 'tool' || isHistoryMoaToolDisplay(m)) {
      const moaPayload = parseHistoryMoaToolPayload(m.tool_name, m.content)
      msg.toolName = m.tool_name || undefined
      msg.toolCallId = m.tool_call_id || undefined
      msg.toolArgs = m.tool_calls?.[0]?.function?.arguments
        ? JSON.stringify(m.tool_calls[0].function.arguments)
        : undefined
      msg.toolPreview = moaPayload?.preview
      msg.toolStatus = m.finish_reason === 'error' ? 'error' : 'done'
      msg.toolResult = moaPayload ? moaPayload.result : (m.content || undefined)
      msg.content = ''
    }

    return msg
  })
}

function sessionFromSummary(summary: SessionSummary, messages: Session['messages'] = []): Session {
  return {
    id: summary.id,
    profile: summary.profile || undefined,
    title: summary.title || '',
    source: historySessionSource(summary),
    ...sessionAgentFields(summary),
    createdAt: summary.started_at * 1000,
    updatedAt: (summary.last_active || summary.ended_at || summary.started_at) * 1000,
    model: summary.model,
    provider: summary.provider,
    messageCount: summary.message_count,
    messageTotal: summary.message_count,
    loadedMessageCount: messages.length,
    hasMoreBefore: false,
    inputTokens: summary.input_tokens,
    outputTokens: summary.output_tokens,
    endedAt: summary.ended_at ? summary.ended_at * 1000 : undefined,
    lastActiveAt: summary.last_active ? summary.last_active * 1000 : undefined,
    isPinned: Boolean(summary.is_pinned),
    isArchived: Boolean(summary.is_archived),
    pushEnabled: Boolean(summary.push_enabled),
    workspace: summary.workspace || undefined,
    messages,
  }
}

async function loadHistorySession(sessionId: string, profile?: string | null) {
  const summary = findHistorySession(sessionId)
  const sessionProfile = profile || summary?.profile || null
  const requestKey = JSON.stringify([sessionId, sessionProfile, routeProfile.value])
  if (historySessionLoading.value && pendingHistorySessionKey === requestKey) return
  pendingHistorySessionKey = requestKey
  const requestId = ++historySessionRequestId
  const requestedRouteProfile = routeProfile.value
  const isCurrent = () => !disposed && requestId === historySessionRequestId
    && routeSessionId.value === sessionId && routeProfile.value === requestedRouteProfile
  historySessionLoading.value = true
  try {
    const page = await fetchSessionMessagesPage(sessionId, 0, HISTORY_PAGE_SIZE, sessionProfile)
    if (!isCurrent()) return
    let sessionData: Session | null = null

    if (page) {
      const base = summary || page.session
      sessionData = sessionFromSummary(base, mergeTaskPlanMessages(mapHistoryMessages(page.messages), page.taskPlans || [], sessionId))
      sessionData.profile = summary?.profile || sessionProfile || undefined
      sessionData.messageCount = page.total
      sessionData.messageTotal = page.total
      sessionData.loadedMessageCount = page.messages.length
      sessionData.hasMoreBefore = page.hasMore
    } else {
      // Some imported/legacy Hermes sessions may only exist in Hermes state.db.
      // Keep the old full-detail path as a compatibility fallback.
      const sessionDetail = await fetchHermesSession(sessionId, sessionProfile)
      if (!isCurrent()) return
      if (!sessionDetail) {
        message.error(t('chat.sessionNotFound'))
        return
      }

      sessionData = {
        id: sessionDetail.id,
        profile: sessionDetail.profile || sessionProfile || undefined,
        title: sessionDetail.title || '',
        source: historySessionSource(sessionDetail),
        ...sessionAgentFields(sessionDetail),
        createdAt: sessionDetail.started_at * 1000,
        updatedAt: (sessionDetail.last_active || sessionDetail.started_at) * 1000,
        model: sessionDetail.model,
        provider: sessionDetail.provider,
        messageCount: sessionDetail.message_count,
        messageTotal: sessionDetail.message_count,
        loadedMessageCount: sessionDetail.messages.length,
        hasMoreBefore: false,
        inputTokens: sessionDetail.input_tokens,
        outputTokens: sessionDetail.output_tokens,
        endedAt: sessionDetail.ended_at ? sessionDetail.ended_at * 1000 : undefined,
        lastActiveAt: sessionDetail.last_active ? sessionDetail.last_active * 1000 : undefined,
        workspace: sessionDetail.workspace || undefined,
        messages: mapHistoryMessages(sessionDetail.messages),
      }
    }

    // Set history page's own session state (independent from chatStore)
    historySessionId.value = sessionData.id
    historySession.value = sessionData
  } catch (err: any) {
    if (isCurrent()) {
      console.error('Failed to load history session:', err)
      message.error(err?.message || t('chat.sessionNotFound'))
    }
  } finally {
    if (requestId === historySessionRequestId) {
      pendingHistorySessionKey = null
      historySessionLoading.value = false
    }
  }
}

async function loadOlderHistoryMessages(sessionId: string): Promise<boolean> {
  const target = historySession.value
  if (!target || target.id !== sessionId || target.isLoadingOlderMessages || !target.hasMoreBefore) return false
  const offset = target.loadedMessageCount || 0
  target.isLoadingOlderMessages = true
  try {
    const page = await fetchSessionMessagesPage(sessionId, offset, HISTORY_PAGE_SIZE, target.profile)
    if (!page || page.messages.length === 0) {
      target.hasMoreBefore = false
      return false
    }

    const existingIds = new Set(target.messages.map(message => message.id))
    const olderMessages = mapHistoryMessages(page.messages).filter(message => !existingIds.has(message.id))
    target.messages = mergeTaskPlanMessages([...olderMessages, ...target.messages], page.taskPlans || [], sessionId)
    target.loadedMessageCount = offset + page.messages.length
    target.messageTotal = page.total
    target.messageCount = page.total
    target.hasMoreBefore = page.hasMore
    return olderMessages.length > 0
  } catch (err) {
    console.error('Failed to load older history messages:', err)
    return false
  } finally {
    target.isLoadingOlderMessages = false
  }
}

function openHistorySession(sessionId: string, profile?: string | null) {
  // Ordinary list navigation follows the active profile; only explicit links stay scoped.
  return router.push({
    name: 'hermes.historySession',
    params: { sessionId },
    query: { ...(routeProfile.value && profile ? { profile } : {}), ...(showArchived.value ? { archived: '1' } : {}) },
  })
}

function handleSessionClick(sessionId: string, profile?: string | null) {
  if (isMobile.value) showSessions.value = false
  return openHistorySession(sessionId, profile)
}

async function openDefaultHistorySession(replace = false) {
  const firstCliSession = hermesSessions.value.find(s => s.source === 'cli')
  const firstSession = firstCliSession || hermesSessions.value[0]
  if (!firstSession) {
    historySessionId.value = null
    historySession.value = null
    if (routeSessionId.value) await router.replace({ name: 'hermes.history', query: showArchived.value ? { archived: '1' } : undefined })
    return
  }

  if (collapsedGroups.value.has(historySessionSource(firstSession))) {
    collapsedGroups.value = new Set([...collapsedGroups.value].filter(source => source !== historySessionSource(firstSession)))
  }

  const location = {
    name: 'hermes.historySession',
    params: { sessionId: firstSession.id },
    query: { ...(routeProfile.value && firstSession.profile ? { profile: firstSession.profile } : {}), ...(showArchived.value ? { archived: '1' } : {}) },
  }
  if (replace) await router.replace(location)
  else await router.push(location)
}

async function syncRouteSession() {
  const sessionId = routeSessionId.value
  if (!sessionId) return

  const summary = findHistorySession(sessionId)
  if (!summary) {
    historySessionId.value = null
    historySession.value = null
    await router.replace({ name: 'hermes.history' })
    return
  }

  if (collapsedGroups.value.has(historySessionSource(summary))) {
    collapsedGroups.value = new Set([...collapsedGroups.value].filter(source => source !== historySessionSource(summary)))
    localStorage.setItem('hermes_collapsed_groups', JSON.stringify([...collapsedGroups.value]))
  }

  const sessionProfile = routeProfile.value || summary.profile || null
  const currentProfile = historySession.value?.profile || null
  if (!historySession.value || historySessionId.value !== sessionId || currentProfile !== sessionProfile) {
    historySessionId.value = sessionId
    historySession.value = null
    await loadHistorySession(sessionId, sessionProfile)
  }
}


onMounted(async () => {
  void fetchAgentAvailabilitySnapshot().catch(() => {})



  try {
    await Promise.all([appStore.loadModels(), profilesStore.fetchProfiles()])
    if (disposed) return
    await loadHermesSessions()
    if (disposed) return
    await syncRouteSession()
  } catch (err: any) {
    console.error('Failed to initialize history page:', err)
    message.error(err?.message || t('chat.sessionNotFound'))
  } finally {
    initializingPage.value = false
  }
})

onUnmounted(() => {
  disposed = true
  historySessionRequestId++
  hermesSessionsRequestId++

})

watch(
  [routeSessionId, routeProfile, showArchived],
  async ([sessionId, profile, archived], [, previousProfile, previousArchived]) => {
    const navigationId = ++historyNavigationId
    const requestedRoute = route.fullPath
    if (!sessionId) {
      historySessionRequestId++
      historySessionLoading.value = false
      historySessionId.value = null
      historySession.value = null
    }
    if (!hermesSessionsLoaded.value) return
    if (archived !== previousArchived || profile !== previousProfile || (sessionId && !findHistorySession(sessionId)) || (profile && !hermesSessions.value.some(s => s.profile === profile))) {
      if (!await loadHermesSessions()) return
    }
    if (disposed || navigationId !== historyNavigationId || route.fullPath !== requestedRoute) return
    if (sessionId) await syncRouteSession()
    else if (archived !== previousArchived) await openDefaultHistorySession(true)
  },
)

let lastHistoryProfile = profilesStore.activeProfileName
watch([() => profilesStore.activeProfileName, () => profilesStore.switching], async () => {
  if (profilesStore.switching) return
  const profile = profilesStore.activeProfileName
  const previousProfile = lastHistoryProfile
  lastHistoryProfile = profile
  if (!hermesSessionsLoaded.value || profile === previousProfile || routeProfile.value) return
  const navigationId = historyNavigationId
  const requestedRoute = route.fullPath
  historySessionRequestId++
  historySessionLoading.value = false
  historySessionId.value = null
  historySession.value = null
  const loaded = await loadHermesSessions()
  if (!loaded || disposed || navigationId !== historyNavigationId || profilesStore.switching || profilesStore.activeProfileName !== profile
    || routeProfile.value || route.fullPath !== requestedRoute) return
  await openDefaultHistorySession(true)
})

// Convert SessionSummary to Session format
function sessionSummaryToSession(summary: SessionSummary): Session {
  return {
    id: summary.id,
    profile: summary.profile || undefined,
    title: summary.title || '',
    source: historySessionSource(summary),
    ...sessionAgentFields(summary),
    createdAt: summary.started_at * 1000,
    updatedAt: (summary.last_active || summary.started_at) * 1000,
    model: summary.model,
    provider: summary.provider,
    messageCount: summary.message_count,
    inputTokens: summary.input_tokens,
    outputTokens: summary.output_tokens,
    endedAt: summary.ended_at ? summary.ended_at * 1000 : undefined,
    lastActiveAt: summary.last_active ? summary.last_active * 1000 : undefined,
    isPinned: Boolean(summary.is_pinned),
    isArchived: Boolean(summary.is_archived),
    pushEnabled: Boolean(summary.push_enabled),
    workspace: summary.workspace || undefined,
    messages: [],
  }
}

// Computed sessions from Hermes API
const historySessions = computed<Session[]>(() =>
  hermesSessions.value.map(sessionSummaryToSession)
)

function sessionSelectionKey(session: Pick<Session, 'id' | 'profile'>): string {
  return `${session.profile || 'default'}\u0000${session.id}`
}

function toggleBatchMode() {
  if (isBatchDeleting.value) return
  isBatchMode.value = !isBatchMode.value
  if (!isBatchMode.value) {
    selectedSessionKeys.value.clear()
    showBatchDeleteConfirm.value = false
  }
}

function toggleSessionSelection(session: Session) {
  if (isBatchDeleting.value) return
  const key = sessionSelectionKey(session)
  if (selectedSessionKeys.value.has(key)) {
    selectedSessionKeys.value.delete(key)
  } else {
    selectedSessionKeys.value.add(key)
  }
  selectedSessionKeys.value = new Set(selectedSessionKeys.value)
  if (selectedSessionKeys.value.size === 0) {
    showBatchDeleteConfirm.value = false
  }
}

function isSessionSelected(session: Session): boolean {
  return selectedSessionKeys.value.has(sessionSelectionKey(session))
}

function toggleSelectAllSessions() {
  if (isBatchDeleting.value) return
  if (allSessionsSelected.value) {
    selectedSessionKeys.value.clear()
    selectedSessionKeys.value = new Set(selectedSessionKeys.value)
    showBatchDeleteConfirm.value = false
    return
  }
  selectedSessionKeys.value.clear()
  for (const session of historySessions.value) {
    selectedSessionKeys.value.add(sessionSelectionKey(session))
  }
  selectedSessionKeys.value = new Set(selectedSessionKeys.value)
}

const selectedCount = computed(() => selectedSessionKeys.value.size)
const canSelectAll = computed(() => historySessions.value.length > 0)
const allSessionsSelected = computed(() =>
  historySessions.value.length > 0 && selectedSessionKeys.value.size === historySessions.value.length
)

// Source sort order: api_server first, cron last, others alphabetical
function historySourceLabel(source: string): string {
  return source === 'builtin_agent' ? t('chat.builtinAgent') : source ? getSourceLabel(source) : t('chat.other')
}

function sourceSortKey(source: string): number {
  if (source === 'api_server') return -1
  if (source === 'cron') return 999
  return 0
}

function sortSessionsWithActiveFirst(items: Session[]): Session[] {
  return [...items].sort((a, b) => {
    return (b.updatedAt || 0) - (a.updatedAt || 0)
  })
}

// Group sessions by source, with sort order
interface SessionGroup {
  source: string
  label: string
  sessions: Session[]
  hasMore: boolean
  loading: boolean
}

const pinnedSessions = computed(() =>
  sortSessionsWithActiveFirst(historySessions.value.filter(session => session.isPinned && !showArchived.value)),
)

const groupedSessions = computed<SessionGroup[]>(() => {
  const map = new Map<string, Session[]>()
  for (const s of historySessions.value) {
    if (s.isPinned && !showArchived.value) continue
    const key = historySessionSource(s)
    if (!map.has(key)) map.set(key, [])
    map.get(key)!.push(s)
  }

  const keys = [...new Set([
    ...map.keys(),
    ...Object.keys(sourceHasMore.value).filter(source => sourceHasMore.value[source]),
  ])].sort((a, b) => {
    const ka = sourceSortKey(a)
    const kb = sourceSortKey(b)
    if (ka !== kb) return ka - kb
    return a.localeCompare(b)
  })

  return keys.map((key) => {
    const sessions = sortSessionsWithActiveFirst(map.get(key) || [])
    return {
      source: key,
      label: historySourceLabel(key),
      sessions,
      hasMore: Boolean(sourceHasMore.value[key]),
      loading: Boolean(sourceLoading.value[key]),
    }
  })
})

async function loadMoreArchived() {
  if (!archivedHasMore.value || sourceLoading.value.archived) return
  const requestId = hermesSessionsRequestId
  sourceLoading.value = { ...sourceLoading.value, archived: true }
  try {
    const page = await fetchArchivedSessions(archivedOffset.value, HISTORY_GROUP_PAGE_SIZE, effectiveHistoryProfile.value)
    if (requestId !== hermesSessionsRequestId || !showArchived.value) return
    const seen = new Set(hermesSessions.value.map(s => `${s.profile || 'default'}\u0000${s.id}`))
    hermesSessions.value.push(...page.sessions.filter(s => !seen.has(`${s.profile || 'default'}\u0000${s.id}`)))
    archivedOffset.value += page.sessions.length
    archivedHasMore.value = page.hasMore
  } catch (error) {
    message.error(error instanceof Error ? error.message : t('chat.searchFailed'))
  } finally {
    sourceLoading.value = { ...sourceLoading.value, archived: false }
  }
}

function toggleArchived() {
  void router.push({ name: 'hermes.history', query: { ...(routeProfile.value ? { profile: routeProfile.value } : {}), ...(!showArchived.value ? { archived: '1' } : {}) } })
}

async function loadMoreGroup(source: string) {
  if (sourceLoading.value[source] || !sourceHasMore.value[source]) return
  const requestId = hermesSessionsRequestId
  const offset = sourceOffsets.value[source] || 0
  sourceLoading.value = { ...sourceLoading.value, [source]: true }
  try {
    const page = await fetchHermesSessionPage(
      source,
      offset,
      HISTORY_GROUP_PAGE_SIZE,
      effectiveHistoryProfile.value,
    )
    if (requestId !== hermesSessionsRequestId) return

    const sessionsByKey = new Map(hermesSessions.value.map(session => [
      `${session.profile || 'default'}\u0000${session.id}`,
      session,
    ]))
    for (const session of page.sessions) {
      sessionsByKey.set(`${session.profile || 'default'}\u0000${session.id}`, session)
    }
    hermesSessions.value = [...sessionsByKey.values()]
    sourceOffsets.value = {
      ...sourceOffsets.value,
      [source]: offset + page.sessions.length,
    }
    sourceHasMore.value = {
      ...sourceHasMore.value,
      [source]: page.sessions.length > 0 && page.hasMore,
    }
  } catch (err) {
    console.error(`Failed to load more ${source} sessions:`, err)
  } finally {
    if (requestId === hermesSessionsRequestId) {
      sourceLoading.value = { ...sourceLoading.value, [source]: false }
    }
  }
}

function toggleGroup(source: string) {
  const isExpanded = !collapsedGroups.value.has(source)
  if (isExpanded) {
    collapsedGroups.value = new Set([...collapsedGroups.value, source])
  } else {
    collapsedGroups.value = new Set(
      groupedSessions.value.map(g => g.source).filter(s => s !== source),
    )
    const group = groupedSessions.value.find(g => g.source === source)
    if (group?.sessions.length) {
      // Auto-select and load first session when expanding group
      void openHistorySession(group.sessions[0].id, group.sessions[0].profile)
    }
  }
  localStorage.setItem('hermes_collapsed_groups', JSON.stringify([...collapsedGroups.value]))
}

watch(groupedSessions, groups => {
  if (localStorage.getItem('hermes_collapsed_groups') !== null) {
    const activeSource = historySessionSource(historySession.value)
    if (activeSource && collapsedGroups.value.has(activeSource)) {
      collapsedGroups.value = new Set([...collapsedGroups.value].filter(source => source !== activeSource))
      localStorage.setItem('hermes_collapsed_groups', JSON.stringify([...collapsedGroups.value]))
    }
    return
  }
  // Default: collapse all groups except the first one
  if (groups.length > 0) {
    collapsedGroups.value = new Set(groups.slice(1).map(group => group.source))
    localStorage.setItem('hermes_collapsed_groups', JSON.stringify([...collapsedGroups.value]))
  }
}, { once: true })

// Auto-load the first CLI session when Hermes sessions are loaded.
watch(hermesSessionsLoaded, (loaded) => {
  if (loaded && hermesSessions.value.length > 0 && !routeSessionId.value) {
    void openDefaultHistorySession(false)
  }
}, { once: true })

const activeSessionTitle = computed(() =>
  historySession.value?.title || t('chat.newChat'),
)

const activeSessionSource = computed(() =>
  historySessionSource(historySession.value),
)

async function copySessionId(id?: string) {
  const sessionId = id || historySessionId.value
  if (sessionId) {
    const ok = await copyToClipboard(sessionId)
    if (ok) message.success(t('common.copied'))
    else message.error(t('common.copied') + ' ✗')
  }
}

function historySessionProfile(sessionId: string): string | null {
  return historySession.value?.id === sessionId
    ? historySession.value.profile || null
    : findHistorySession(sessionId)?.profile || null
}

function buildHistorySessionUrl(sessionId: string, profile?: string | null) {
  const href = router.resolve({
    name: 'hermes.historySession',
    params: { sessionId },
    query: profile ? { profile } : undefined,
  }).href
  return `${window.location.origin}${window.location.pathname}${href}`
}

async function copySessionLink(id?: string) {
  const sessionId = id || historySessionId.value
  if (sessionId) {
    const ok = await copyToClipboard(buildHistorySessionUrl(sessionId, historySessionProfile(sessionId)))
    if (ok) message.success(t('common.copied'))
    else message.error(t('common.copied') + ' ✗')
  }
}

function handleContextMenu(e: MouseEvent, sessionId: string) {
  e.preventDefault()
  contextSessionId.value = sessionId
  showContextMenu.value = true
  contextMenuX.value = e.clientX
  contextMenuY.value = e.clientY
}

function handleClickOutside() {
  showContextMenu.value = false
}

async function handleImportToWebUi(sessionId: string) {
  const summary = findHistorySession(sessionId)
  try {
    const result = await importHermesSession(sessionId, summary?.profile || null)
    if (result.ok) {
      message.success(t(result.imported ? 'chat.importSessionSuccess' : 'chat.importSessionAlreadyExists'))
      await loadHermesSessions()
      return
    }
  } catch {
    // Fall through to the shared failure message.
  }
  message.error(t('chat.importSessionFailed'))
}

async function handleContextMenuSelect(key: string) {
  showContextMenu.value = false
  if (!contextSessionId.value) return
  if (key === 'pin') {
    const summary = contextSessionSummary.value
    if (!summary) return
    try {
      const result = await setSessionPinned(summary.id, !summary.is_pinned)
      summary.is_pinned = result.is_pinned
    } catch (error: any) {
      message.error(error?.message || t('common.saveFailed'))
    }
  } else if (key === 'copy-link') {
    await copySessionLink(contextSessionId.value)
  } else if (key === 'copy-id') {
    await copySessionId(contextSessionId.value)
  } else if (key === 'import-webui') {
    await handleImportToWebUi(contextSessionId.value)
  } else if (key === 'unarchive') {
    const summary = contextSessionSummary.value
    if (!summary?.is_archived) return
    const ok = await unarchiveSession(contextSessionId.value)
    if (!ok) {
      message.error(t('chat.unarchiveSessionFailed'))
      return
    }
    message.success(t('chat.sessionUnarchived'))
    await loadHermesSessions()
    if (!findHistorySession(contextSessionId.value)) {
      historySessionId.value = null
      historySession.value = null
      if (showArchived.value) {
        await router.replace({ name: 'hermes.history', query: { archived: '1', ...(routeProfile.value ? { profile: routeProfile.value } : {}) } })
      } else {
        await router.replace({ name: 'hermes.history' })
        await openDefaultHistorySession(true)
      }
    }
  }
}

async function handleDeleteSession(id: string, profile?: string | null) {
  const summary = findHistorySession(id)
  const sessionProfile = profile || summary?.profile || null
  const ok = await deleteSession(id, sessionProfile)
  if (!ok) {
    message.error(t('common.deleteFailed'))
    return
  }

  hermesSessions.value = hermesSessions.value.filter(s => s.id !== id)
  const source = historySessionSource(summary)
  if (source && sourceOffsets.value[source]) {
    sourceOffsets.value = {
      ...sourceOffsets.value,
      [source]: Math.max(0, sourceOffsets.value[source] - 1),
    }
  }

  if (historySessionId.value === id) {
    historySessionId.value = null
    historySession.value = null
    const next = historySessions.value[0]
    if (next) await handleSessionClick(next.id, next.profile)
    else await router.replace({ name: 'hermes.history' })
  }

  message.success(t('chat.sessionDeleted'))
}

async function handleBatchDelete() {
  if (selectedSessionKeys.value.size === 0 || isBatchDeleting.value) return

  const sessionsByKey = new Map(historySessions.value.map(session => [sessionSelectionKey(session), session]))
  const targets = Array.from(selectedSessionKeys.value)
    .map(key => sessionsByKey.get(key))
    .filter((session): session is Session => Boolean(session))
    .map(session => ({ id: session.id, profile: session.profile || null }))
  if (targets.length === 0) return

  const activeWasSelected = historySession.value
    ? selectedSessionKeys.value.has(sessionSelectionKey(historySession.value))
    : false

  isBatchDeleting.value = true
  try {
    const result = await batchDeleteSessions(targets)
    if (result.deleted > 0) {
      await loadHermesSessions()

      if (activeWasSelected || (historySessionId.value && !findHistorySession(historySessionId.value))) {
        historySessionId.value = null
        historySession.value = null
        await openDefaultHistorySession(true)
      }

      message.success(t('chat.batchDeleteSuccess', { count: result.deleted }))
      if (result.failed > 0) {
        message.warning(t('chat.batchDeletePartial', { failed: result.failed }))
      }
    } else {
      message.error(t('chat.batchDeleteFailed'))
    }
  } catch {
    message.error(t('chat.batchDeleteFailed'))
  } finally {
    isBatchDeleting.value = false
    showBatchDeleteConfirm.value = false
    isBatchMode.value = false
    selectedSessionKeys.value.clear()
  }
}

function handleBatchDeleteConfirm() {
  void handleBatchDelete()
  return false
}

</script>

<template>
  <PageLoading :show="pageLoading" initial-only class="history-panel">
    <PageSidebar>
    <aside class="session-list" :class="{ collapsed: !showSessions }">
      <SidebarResizeHandle />
      <div v-if="showSessions" class="page-sidebar-top">
        <PageSidebarNav active="history">
          <template #actions>
            <ListActionsMenu
              :label="t('chat.sessionListActions')"
              :batch-mode="isBatchMode"
              :batch-disabled="hermesSessions.length === 0"
              @batch="toggleBatchMode"
            />
            <button
              v-if="isMobile"
              class="session-close-btn"
              type="button"
              :aria-label="t('common.close')"
              @click="showSessions = false"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="m18 6-12 12M6 6l12 12" />
              </svg>
            </button>
          </template>
        </PageSidebarNav>
        <div v-if="isBatchMode" class="session-list-toolbar">
          <span class="session-selection-count" role="status">{{ t('chat.selectedSessions', { count: selectedCount }) }}</span>
          <div class="session-list-actions">
            <NButton
              v-if="isBatchMode"
              quaternary
              size="tiny"
              :disabled="!canSelectAll || isBatchDeleting"
              :title="allSessionsSelected ? t('common.cancel') : t('chat.selectAll')"
              :aria-label="t('chat.selectAll')"
              :aria-pressed="allSessionsSelected"
              @click="toggleSelectAllSessions"
            >
              <template #icon>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M9 11l3 3L22 4" />
                  <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                </svg>
              </template>
            </NButton>
            <NPopconfirm
              v-if="isBatchMode && selectedCount > 0"
              v-model:show="showBatchDeleteConfirm"
              :positive-button-props="{ loading: isBatchDeleting, disabled: isBatchDeleting }"
              :negative-button-props="{ disabled: isBatchDeleting }"
              @positive-click="handleBatchDeleteConfirm"
            >
              <template #trigger>
                <NButton quaternary size="tiny" :title="t('common.delete')" :aria-label="t('common.delete')" :loading="isBatchDeleting" :disabled="isBatchDeleting">
                  <template #icon>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                  </template>
                </NButton>
              </template>
              {{ t('chat.confirmBatchDelete', { count: selectedCount }) }}
            </NPopconfirm>
            <NButton
              v-if="isBatchMode"
              quaternary
              size="tiny"
              :disabled="isBatchDeleting"
              :title="t('common.cancel')"
              :aria-label="t('common.cancel')"
              @click="toggleBatchMode"
            >
              <template #icon>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </template>
            </NButton>
          </div>
        </div>
      </div>
      <NButton v-if="showSessions" quaternary size="small" :aria-pressed="showArchived" @click="toggleArchived">
        {{ showArchived ? t('chat.activeSessions') : t('chat.archivedSessions') }}
      </NButton>
      <div v-if="showSessions" class="session-items">
        <div v-if="hermesSessionsLoading && hermesSessions.length === 0" class="session-loading"><NSpin size="small" :description="t('common.loading')" /></div>
        <div v-else-if="hermesSessions.length === 0" class="session-empty">{{ t('chat.noSessions') }}</div>

        <template v-if="pinnedSessions.length > 0">
          <div class="session-group-header session-group-header--static">
            <span class="session-group-label">{{ t('chat.pinned') }}</span>
            <span class="session-group-count">{{ pinnedSessions.length }}</span>
          </div>
          <SessionListItem
            v-for="s in pinnedSessions"
            :key="`pinned-${s.id}`"
            :session="s"
            :active="s.id === historySessionId"
            :pinned="true"
            :can-delete="true"
            :streaming="false"
            :selectable="isBatchMode"
            :selected="isSessionSelected(s)"
            :show-profile="true"
            @select="isBatchMode ? toggleSessionSelection(s) : handleSessionClick(s.id, s.profile)"
            @contextmenu="handleContextMenu($event, s.id)"
            @delete="handleDeleteSession(s.id, s.profile)"
            @toggle-select="toggleSessionSelection(s)"
          />
        </template>

        <template v-for="group in groupedSessions" :key="group.source">
          <div class="session-group-header" @click="toggleGroup(group.source)">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="group-chevron" :class="{ collapsed: collapsedGroups.has(group.source) }"><polyline points="9 18 15 12 9 6"/></svg>
            <span class="session-group-label">{{ group.label }}</span>
            <span class="session-group-count">{{ group.sessions.length }}{{ group.hasMore ? '+' : '' }}</span>
            <NTooltip v-if="group.hasMore" trigger="hover">
              <template #trigger>
                <NButton
                  class="session-group-load-more"
                  quaternary
                  circle
                  size="tiny"
                  :loading="group.loading"
                  :disabled="group.loading"
                  :aria-label="group.loading ? t('common.loading') : t('chat.loadMoreSessions')"
                  @click.stop="loadMoreGroup(group.source)"
                >
                  <template #icon>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                      <path d="M20 11a8 8 0 1 0-2.34 5.66" />
                      <polyline points="20 4 20 11 13 11" />
                    </svg>
                  </template>
                </NButton>
              </template>
              {{ group.loading ? t('common.loading') : t('chat.loadMoreSessions') }}
            </NTooltip>
          </div>
          <template v-if="!collapsedGroups.has(group.source)">
            <SessionListItem
              v-for="s in group.sessions"
              :key="s.id"
              :session="s"
              :active="s.id === historySessionId"
              :pinned="false"
              :can-delete="true"
              :streaming="false"
              :selectable="isBatchMode"
              :selected="isSessionSelected(s)"
              :show-profile="true"
              @select="isBatchMode ? toggleSessionSelection(s) : handleSessionClick(s.id, s.profile)"
              @contextmenu="handleContextMenu($event, s.id)"
              @delete="handleDeleteSession(s.id, s.profile)"
              @toggle-select="toggleSessionSelection(s)"
            />
          </template>
        </template>
        <NButton v-if="showArchived && archivedHasMore" quaternary size="small" :loading="sourceLoading.archived" @click="loadMoreArchived">{{ t('chat.loadMoreSessions') }}</NButton>
      </div>
      <PageSidebarFooter v-if="showSessions" />
    </aside>
    </PageSidebar>

    <NDropdown
      placement="bottom-start"
      trigger="manual"
      :x="contextMenuX"
      :y="contextMenuY"
      :options="contextMenuOptions"
      :show="showContextMenu"
      @select="handleContextMenuSelect"
      @clickoutside="handleClickOutside"
    />

    <div
      class="chat-main"
      :class="{ 'chat-main--sidebar-collapsed': !showSessions }"
    >
      <PageHeader>
      <header class="chat-header">
        <div class="header-left">
          <HeaderSidebarToggle
            class="history-sidebar-toggle"
            :expanded="showSessions"
            @toggle="showSessions = !showSessions"
          />
          <span class="header-session-title">{{ activeSessionTitle }}</span>
          <span v-if="activeSessionSource" class="source-badge">{{ historySourceLabel(activeSessionSource) }}</span>
        </div>
        <div class="header-actions">
          <NButton v-if="historySession?.isArchived" quaternary size="small" @click="contextSessionId = historySessionId; handleContextMenuSelect('unarchive')">{{ t('chat.unarchiveSession') }}</NButton>
          <NTooltip trigger="hover">
            <template #trigger>
              <NButton quaternary size="small" @click="showOutline = !showOutline" circle>
                <template #icon>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 12h18M3 6h18M3 18h18"/></svg>
                </template>
              </NButton>
            </template>
            {{ t('chat.outlineTitle') }}
          </NTooltip>
          <NTooltip trigger="hover">
            <template #trigger>
              <NButton quaternary size="small" @click="copySessionId()" circle>
                <template #icon>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                </template>
              </NButton>
            </template>
            {{ t('chat.copySessionId') }}
          </NTooltip>
        </div>
      </header>
      </PageHeader>

      <div class="history-content-wrapper">
        <div class="history-main-content">
          <HistoryMessageList
            :key="historySession?.id || 'history-empty'"
            ref="historyMessageListRef"
            :session="historySession"
            :load-older="loadOlderHistoryMessages"
            scroll-scope="history"
          />
        </div>
        <OutlinePanel
          v-if="showOutline && historySession"
          :messages="historySession.messages || []"
          @navigate="handleOutlineNavigate"
        />
      </div>
    </div>
  </PageLoading>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.history-panel {
  display: flex;
  height: 100%;
  position: relative;
  overflow: hidden;
  background: var(--theme-card-bg, $bg-card);
}

.history-content-wrapper {
  flex: 1;
  display: flex;
  overflow: hidden;
  position: relative;
}

.history-main-content {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.session-list {
  position: relative;
  width: $sidebar-width;
  min-height: 0;
  align-self: stretch;
  margin: 0;
  background: var(--theme-sidebar-bg, $bg-sidebar-surface);
  border-inline-end: var(--border-width, 1px) solid $border-color;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  transition: width $transition-normal, opacity $transition-normal;
  overflow: hidden;

  &.collapsed {
    width: 0;
    margin-inline-start: 0;
    margin-inline-end: 0;
    border: none;
    box-shadow: none;
    opacity: 0;
    pointer-events: none;
  }

  @media (max-width: $breakpoint-mobile) {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    height: auto;
    margin: 0;
    z-index: 120;
    width: $sidebar-width;

    &.collapsed {
      transform: translateX(-100%);
      opacity: 0;
    }
  }
}

@media (max-width: $breakpoint-mobile) {
  .session-backdrop {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.4);
    z-index: 110;
    opacity: 0;
    pointer-events: none;
    transition: opacity $transition-fast;

    &.active {
      opacity: 1;
      pointer-events: auto;
    }
  }
}

.page-sidebar-top {
  flex-shrink: 0;
  padding: calc(12px * var(--spacing-scale, 1));
}

.session-list-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
  margin-top: 8px;
}

.session-list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: calc(12px * var(--spacing-scale, 1));
  flex-shrink: 0;
}

.session-list-actions {
  display: flex;
  align-items: center;
  gap: calc(4px * var(--spacing-scale, 1));
  height: 22px;

  .n-button { height: 22px; min-height: 22px; }
}

.session-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  background: none;
  cursor: pointer;
  color: $text-secondary;
  padding: calc(4px * var(--spacing-scale, 1));
  border-radius: $radius-sm;

  &:hover {
    background: rgba($accent-primary, 0.06);
  }
}

.session-selection-count {
  min-width: 0;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
}

.session-group-header {
  display: flex;
  align-items: center;
  gap: calc(4px * var(--spacing-scale, 1));
  padding: calc(6px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1)) calc(4px * var(--spacing-scale, 1));
  cursor: pointer;
  user-select: none;

  &[role='button']:focus-visible {
    outline: 2px solid rgba($accent-primary, 0.55);
    outline-offset: -2px;
  }
}

.session-group-header--static {
  cursor: default;
}

.group-chevron {
  flex-shrink: 0;
  transition: transform 0.15s ease;
  transform: rotate(90deg);

  &.collapsed {
    transform: rotate(0deg);
  }
}

.session-group-label {
  font-size: calc(var(--font-size-base, 14px) * 10 / 14);
  font-weight: 600;
  color: $text-muted;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.session-group-count {
  font-size: calc(var(--font-size-base, 14px) * 10 / 14);
  color: $text-muted;
  font-weight: 400;
}

.session-group-load-more {
  margin-inline-start: auto;
  color: $text-muted;

  &:hover {
    color: $accent-primary;
  }
}


.session-items {
  flex: 1;
  overflow-y: auto;
  padding: 0 calc(6px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
}

.session-loading,
.session-empty {
  padding: calc(16px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  text-align: center;
}

.chat-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
  margin: 10px 10px 10px 0;
  background: var(--theme-content-bg, $bg-main-surface);
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 14px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1);

  &--sidebar-collapsed {
    margin-inline-start: 10px;
  }
}

.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: calc(21px * var(--spacing-scale, 1)) calc(20px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid $border-color;
  flex-shrink: 0;
}

.header-left {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  overflow: hidden;
  flex: 1;
  min-width: 0;
}

.header-left :deep(.n-button) {
  flex: 0 0 auto;
}

.header-session-title {
  font-size: calc(var(--font-size-base, 14px) * 16 / 14);
  font-weight: 600;
  color: $text-primary;
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 28 / 14));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.source-badge {
  display: inline-flex;
  align-items: center;
  font-size: calc(var(--font-size-base, 14px) * 10 / 14);
  color: $text-muted;
  background: rgba($text-muted, 0.12);
  padding: calc(1px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1));
  border-radius: var(--radius-component, 8px);
  flex-shrink: 0;
  white-space: nowrap;
  height: 18px;
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 16 / 14));
}

.header-actions {
  display: flex;
  align-items: center;
  gap: calc(4px * var(--spacing-scale, 1));
  flex-shrink: 0;
}

@media (max-width: $breakpoint-mobile) {
  .chat-main {
    margin: 0;
    border: none;
    border-radius: 0;
    box-shadow: none;
  }

  .chat-header {
    padding: calc(16px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1)) calc(16px * var(--spacing-scale, 1)) 52px;
  }

  .history-sidebar-toggle {
    display: none;
  }
}

</style>
