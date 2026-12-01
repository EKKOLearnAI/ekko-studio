<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NSpin, NButton, NInput, NModal, NCheckbox, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { fetchSessions, searchSessions, type SessionSearchResult, type SessionSummary } from '@/api/studio/sessions'
import { personRequest } from '@/api/person'
import { useChatStore } from '@/stores/hermes/chat'
import { useSessionSearch } from '@/composables/useSessionSearch'
import { historySessionSource, sessionAgentFields } from '@/utils/hermes/session-agent'
import { getSourceLabel } from '@/shared/session-display'

const { t } = useI18n()
const message = useMessage()
const router = useRouter()
const route = useRoute()
const personScope = computed(() => route.name === 'hermes.person')
const chatStore = useChatStore()
const { sessionSearchOpen } = useSessionSearch()

const query = ref('')
const includeArchived = ref(false)
const loading = ref(false)
const recentSessions = ref<SessionSummary[]>([])
const searchResults = ref<SessionSearchResult[]>([])
const activeIndex = ref(0)
const inputRef = ref<InstanceType<typeof NInput> | null>(null)
const profileFilter = computed(() => chatStore.sessionProfileFilter || undefined)
const runtimeSource = computed(() => chatStore.runtimeMode === 'global_agent' ? 'global_agent' : undefined)

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let requestSeq = 0

type SearchItem = SessionSearchResult | (SessionSummary & {
  snippet?: string
  matched_message_id: number | null
  rank: number
})

const hasQuery = computed(() => query.value.trim().length > 0)

const items = computed<SearchItem[]>(() => {
  if (hasQuery.value) return searchResults.value
  return recentSessions.value.map(session => ({
    ...session,
    matched_message_id: null,
    snippet: session.preview || '',
    rank: 0,
  }))
})

function formatSource(item: SearchItem): string {
  const source = historySessionSource(item)
  return source === 'builtin_agent' ? t('chat.builtinAgent') : getSourceLabel(source)
}

function formatTime(ts?: number): string {
  if (!ts) return ''
  const date = new Date(ts * 1000)
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function getItemTitle(item: SearchItem): string {
  const title = item.title?.trim()
  if (title) return title
  if (item.preview?.trim()) return item.preview.trim()
  return item.id
}

async function loadRecentSessions() {
  const seq = ++requestSeq
  loading.value = true
  try {
    const sessions = personScope.value
      ? (await personRequest<{ sessions: SessionSummary[] }>('/conversations', undefined, 'GET')).sessions
      : profileFilter.value
      ? await fetchSessions(runtimeSource.value, 8, profileFilter.value)
      : await fetchSessions(runtimeSource.value, 8)
    if (seq !== requestSeq) return
    recentSessions.value = sessions
    searchResults.value = []
    activeIndex.value = 0
  } catch (err) {
    if (seq !== requestSeq) return
    message.error(err instanceof Error ? err.message : t('chat.searchFailed'))
  } finally {
    if (seq === requestSeq) {
      loading.value = false
    }
  }
}

async function runSearch(text: string) {
  const seq = ++requestSeq
  loading.value = true
  try {
    const results = text.trim()
      ? personScope.value
        ? (await personRequest<{ sessions: Array<SessionSummary & { matched_message_id?: number | null; snippet?: string }> }>(`/conversations?search=${encodeURIComponent(text.trim())}`, undefined, 'GET')).sessions.map(session => ({ ...session, matched_message_id: session.matched_message_id ?? null, snippet: session.snippet || session.preview || '', rank: 0 }))
        : profileFilter.value
        ? await searchSessions(text.trim(), runtimeSource.value, 10, profileFilter.value, includeArchived.value)
        : await searchSessions(text.trim(), runtimeSource.value, 10, undefined, includeArchived.value)
      : []
    if (seq !== requestSeq) return
    searchResults.value = results
    activeIndex.value = 0
  } catch (err) {
    if (seq !== requestSeq) return
    message.error(err instanceof Error ? err.message : t('chat.searchFailed'))
  } finally {
    if (seq === requestSeq) {
      loading.value = false
    }
  }
}

async function ensureChatSessionsLoaded() {
  if (chatStore.sessions.length === 0) {
    await chatStore.loadSessions(chatStore.sessionProfileFilter)
  }
}

async function openItem(item: SearchItem) {
  const messageId = item.matched_message_id != null ? String(item.matched_message_id) : null
  sessionSearchOpen.value = false

  if (personScope.value) {
    await router.push({ name: 'hermes.person', query: { session: item.id, ...(messageId ? { message: messageId } : {}) } })
    return
  }
  if (item.is_archived) {
    await router.push({ name: 'hermes.historySession', params: { sessionId: item.id }, query: { archived: '1', ...(item.profile ? { profile: item.profile } : {}) } })
    return
  }
  await ensureChatSessionsLoaded()
  if (!chatStore.sessions.some(session => session.id === item.id) && typeof chatStore.addOrUpdateSession === 'function') {
    chatStore.addOrUpdateSession({
      id: item.id,
      profile: item.profile || 'default',
      title: item.title || '',
      source: historySessionSource(item),
      messages: [],
      createdAt: Math.round(item.started_at * 1000),
      updatedAt: Math.round((item.last_active || item.ended_at || item.started_at) * 1000),
      model: item.model,
      provider: item.provider || item.billing_provider || '',
      messageCount: item.message_count,
      endedAt: item.ended_at != null ? Math.round(item.ended_at * 1000) : null,
      lastActiveAt: item.last_active != null ? Math.round(item.last_active * 1000) : undefined,
      workspace: item.workspace || null,
      ...sessionAgentFields(item),
    })
  }
  const opened = await chatStore.switchSession(item.id, messageId)
  // A newer selection owns navigation when the user switches during loading.
  if (chatStore.activeSessionId !== item.id) return
  if (messageId && opened === false) message.error(t('chat.searchFailed'))
  const routeName = chatStore.runtimeMode === 'global_agent' ? 'hermes.globalAgentSession' : 'hermes.session'
  if (router.currentRoute.value.name !== routeName || router.currentRoute.value.params.sessionId !== item.id) {
    await router.push({ name: routeName, params: { sessionId: item.id } })
  }
}

function closeModal() {
  sessionSearchOpen.value = false
}

function moveSelection(delta: number) {
  const list = items.value
  if (list.length === 0) return
  const next = activeIndex.value + delta
  activeIndex.value = (next + list.length) % list.length
}

async function handleKeydown(e: KeyboardEvent) {
  if (!sessionSearchOpen.value) return
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    moveSelection(1)
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    moveSelection(-1)
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    const item = items.value[activeIndex.value]
    if (item) {
      await openItem(item)
    }
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    closeModal()
  }
}

watch(
  () => sessionSearchOpen.value,
  async (open) => {
    if (!open) {
      query.value = ''
      searchResults.value = []
      recentSessions.value = []
      activeIndex.value = 0
      return
    }

    query.value = ''
    searchResults.value = []
    activeIndex.value = 0
    await loadRecentSessions()
    await nextTick()
    inputRef.value?.focus?.()
  },
  { immediate: true },
)

watch(query, (value) => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  debounceTimer = setTimeout(() => {
    if (!sessionSearchOpen.value) return
    void runSearch(value)
  }, 160)
})

watch(includeArchived, () => {
  if (sessionSearchOpen.value && query.value.trim()) void runSearch(query.value)
})

watch(items, () => {
  if (activeIndex.value >= items.value.length) {
    activeIndex.value = 0
  }
})

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
  if (debounceTimer) {
    clearTimeout(debounceTimer)
  }
})
</script>

<template>
  <NModal
    v-model:show="sessionSearchOpen"
    preset="card"
    :title="t('chat.searchTitle')"
    :style="{ width: 'min(760px, calc(100vw - 24px))' }"
    :mask-closable="true"
    :auto-focus="false"
  >
    <div class="session-search-modal">
      <div class="search-header">
        <div class="search-title">{{ t('chat.searchSubtitle') }}</div>
        <div class="search-hint">{{ t('chat.searchHint') }}</div>
      </div>
      <div class="search-scope">{{ t(personScope ? 'person.searchScope' : 'chat.searchScope') }}</div>

      <NInput
        ref="inputRef"
      v-model:value="query"
      :placeholder="t('chat.searchPlaceholder')"
      clearable
      size="large"
    />

      <NCheckbox v-if="!personScope" v-model:checked="includeArchived">{{ t('chat.includeArchivedSessions') }}</NCheckbox>
      <div class="search-body">
        <NSpin :show="loading">
          <div v-if="items.length === 0" class="search-empty">
            {{ hasQuery ? t('chat.searchNoResults') : t('chat.searchEmpty') }}
          </div>
          <div v-else class="result-list">
            <button
              v-for="(item, idx) in items"
              :key="item.id"
              class="result-item"
              :class="{ active: idx === activeIndex }"
              @click="openItem(item)"
              @mouseenter="activeIndex = idx"
            >
              <div class="result-main">
                <div class="result-title-row">
                  <span class="result-title" dir="auto">{{ getItemTitle(item) }}</span>
                  <span class="result-source">{{ formatSource(item) }}{{ item.is_archived ? ` · ${t('chat.archivedSessions')}` : '' }}</span>
                </div>
                <div class="result-snippet" dir="auto">
                  {{ hasQuery ? item.snippet || t('chat.searchNoSnippet') : item.preview || t('chat.searchRecent') }}
                </div>
              </div>
              <div class="result-meta">
                <span class="result-time">{{ formatTime(item.last_active || item.started_at) }}</span>
                <span v-if="hasQuery && item.matched_message_id != null" class="result-match">
                  #{{ item.matched_message_id }}
                </span>
              </div>
            </button>
          </div>
        </NSpin>
      </div>

      <div class="search-footer">
        <span>{{ t('chat.searchEnterHint') }}</span>
        <NButton quaternary size="small" @click="closeModal">{{ t('common.cancel') }}</NButton>
      </div>
    </div>
  </NModal>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.session-search-modal {
  display: flex;
  flex-direction: column;
  gap: calc(14px * var(--spacing-scale, 1));
}

.search-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: calc(12px * var(--spacing-scale, 1));
}

.search-title {
  font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  font-weight: 600;
  color: $text-primary;
}

.search-hint {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
}

.search-scope {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  line-height: var(--line-height, 1.5);
}

.search-body {
  max-height: min(60vh, 540px);
  overflow: hidden;
}

.search-empty {
  padding: calc(28px * var(--spacing-scale, 1)) 0;
  text-align: center;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
}

.result-list {
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--spacing-scale, 1));
  max-height: min(60vh, 540px);
  overflow-y: auto;
  padding-inline-end: calc(2px * var(--spacing-scale, 1));
}

.result-item {
  width: 100%;
  display: flex;
  justify-content: space-between;
  gap: calc(16px * var(--spacing-scale, 1));
  padding: calc(12px * var(--spacing-scale, 1)) calc(14px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: $radius-md;
  background: var(--theme-card-bg, $bg-card);
  color: $text-primary;
  text-align: start;
  cursor: pointer;
  transition: border-color $transition-fast, background-color $transition-fast, transform $transition-fast;

  &:hover,
  &.active {
    border-color: $accent-muted;
    background: rgba(var(--accent-primary-rgb), 0.04);
  }
}

.result-main {
  flex: 1;
  min-width: 0;
}

.result-title-row {
  display: flex;
  align-items: center;
  gap: calc(10px * var(--spacing-scale, 1));
}

.result-title {
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.result-source {
  flex-shrink: 0;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-muted;
}

.result-snippet {
  margin-top: 4px;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-secondary;
  line-height: var(--line-height, 1.5);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.result-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: calc(4px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-muted;
  flex-shrink: 0;
}

.result-match {
  font-family: var(--font-code, $font-code);
}

.search-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(12px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
}

@media (max-width: $breakpoint-mobile) {
  :deep(.n-modal-body-wrapper) {
    width: calc(100vw - 24px);
  }

  .search-header {
    flex-direction: column;
    align-items: flex-start;
  }

  .result-item {
    flex-direction: column;
    align-items: flex-start;
  }

  .result-meta {
    align-items: flex-start;
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
