<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { darkTheme, NAlert, NButton, NCheckbox, NConfigProvider, NEmpty, NInput, NPopover, NSelect, NSpin, NTag } from 'naive-ui'
import { fetchActivePet } from '@/api/studio/pets'
import { useI18n } from 'vue-i18n'
import DesktopTitleBar from '@/components/layout/DesktopTitleBar.vue'
import { getThemeOverrides } from '@/styles/theme'
import { switchLocale } from '@/i18n'
import type { ChatCommand, ChatUpdate, CloudChatView, WorkspaceInfo } from '@/api/studio/cloud-chat'
import type { HermesMessage, SessionSummary } from '@/api/studio/sessions'
import type { RunEvent } from '@/api/studio/chat'
import CloudFiles from './CloudFiles.vue'
import { bindServices, serviceUpdate } from '@/api/studio/cloud-service-client'
import { useCloudReadState } from './cloud-read-state'
import { useCloudInteractions } from './cloud-interactions'
import { useCloudDrafts } from './cloud-drafts'
import { saveBlob } from '@/utils/save-blob'

const CloudTerminal = defineAsyncComponent(() => import('./CloudTerminal.vue'))
const CloudTools = defineAsyncComponent(() => import('./CloudTools.vue'))
const pages = ['chat', 'globalAgent', 'groupChat', 'kanban', 'workflow', 'plugins', 'settings'] as const
type Page = typeof pages[number]
const page = ref<Page>(pages.find(key => key === localStorage.getItem('route:page')) || 'chat')
const tool = computed(() => page.value === 'chat' || page.value === 'globalAgent' ? undefined : page.value)
const terminalOpen = ref(false)

const { bridge } = defineProps<{ bridge: CloudChatView }>()
const { t } = useI18n()
const info = shallowRef<WorkspaceInfo>()
const online = ref(false)
let generation = ''
const sessions = ref<SessionSummary[]>([])
const selected = ref('')
const visibleSessions = computed(() => sessions.value.filter(s => (s.source === 'global_agent') === (page.value === 'globalAgent')))
const current = computed(() => sessions.value.find(s => s.id === selected.value))
const filesOpen = ref(false)
const filesPanel = ref<InstanceType<typeof CloudFiles>>()
const loading = ref(false)
const updating = ref(false)
const working = ref(false)
const stopping = ref(false)
const error = ref('')
const picker = ref<HTMLInputElement>()
const { attachment, set: setAttachment } = useCloudDrafts(selected, key => { error.value = t(key) })
const submittingFile = ref(false)
function pickFile() {
  const file = picker.value?.files?.[0]
  if (picker.value) picker.value.value = ''
  if (file && !submittingFile.value) void setAttachment(file, info.value?.mediaLimit)
}
const { question, answer, waiting, failed, handle, respond, reset: resetInteraction } = useCloudInteractions(dispatch)
const draft = ref('')
const transcript = ref<HTMLElement>()
const messages = ref<{ id?: number; role: string; text: string; files?: { name: string; path: string }[] }[]>([])
const olderOffset = ref(0)
const fetchingOlder = ref(false)
const output = ref('')
const ready = computed(() => online.value && current.value && !loading.value && !updating.value && !stopping.value)
const reads = useCloudReadState(selected, computed(() => !!ready.value && !tool.value && !filesOpen.value && !terminalOpen.value))
const unread = computed(() => visibleSessions.value.filter(s => reads.unread.value.has(s.id)))
const title = (session: SessionSummary) => session.title || session.preview || t('sessionTasks.untitled')
const petRows = shallowRef<string[]>()
const loadingPet = ref(false)
const notify = ref(localStorage.getItem('notify:complete') === 'true')
watch(notify, value => localStorage.setItem('notify:complete', String(value)))

function desktop(kind: string, options: Record<string, unknown> = {}) {
  return bridge.desktop?.({ kind, generation, ...options }).catch(() => false)
}

async function togglePet() {
  if (petRows.value) {
    petRows.value = undefined
    return desktop('hidePet')
  }
  const source = generation
  loadingPet.value = true
  try {
    const pet = await fetchActivePet()
    if (source !== generation || !online.value) return
    if (!pet?.enabled || !await desktop('pet', { sprite: pet.spritesheetDataUrl,
      rows: pet.stateRows.length, columns: pet.framesPerState, period: pet.loopMs })) throw new Error()
    if (source === generation && online.value) petRows.value = pet.stateRows
  } catch {
    if (source === generation && online.value) error.value = t('remoteDevices.petUnavailable')
  } finally { loadingPet.value = false }
}
watch([petRows, working, question], () => {
  if (petRows.value) void desktop('petState', {
    row: petRows.value.indexOf(question.value ? 'waiting' : working.value ? 'running' : 'idle'),
  })
})

function dispatch(command: ChatCommand) {
  bridge.send({ ...command, generation })
}

// Each Electron session is already bound to one machine, pairing, local and
// remote user and Profile. Save input synchronously before a view can be closed.
function saveDraft(value: string) {
  draft.value = value
  const key = 'draft:' + selected.value
  if (value) localStorage.setItem(key, value)
  else localStorage.removeItem(key)
}

function select(id: string) {
  submittingFile.value = false
  terminalOpen.value = false
  resetInteraction()
  filesOpen.value = false
  selected.value = id
  localStorage.setItem(page.value === 'globalAgent' ? 'selected:global' : 'selected', id)
  draft.value = id ? localStorage.getItem('draft:' + id) || '' : ''
  messages.value = []
  olderOffset.value = 0
  fetchingOlder.value = false
  output.value = error.value = ''
  working.value = stopping.value = false
  loading.value = !!id
  if (id) dispatch({ type: 'resume', sessionId: id })
}

function restore(selectedId?: string) {
  const id = selectedId || localStorage.getItem(page.value === 'globalAgent' ? 'selected:global' : 'selected')
  select(visibleSessions.value.find(s => s.id === id)?.id || visibleSessions.value[0]?.id || '')
}

function navigate(next: Page) {
  page.value = next
  localStorage.setItem('route:page', page.value)
  if (!tool.value) restore()
}

function scroll(force = false) {
  const element = transcript.value
  if (element && (force || element.scrollHeight - element.scrollTop - element.clientHeight < 100)) {
    void nextTick(() => { element.scrollTop = element.scrollHeight })
  }
}

function messageText(content: unknown): string {
  if (Array.isArray(content)) return content.map(block => block?.text || block?.name || '').join('\n')
  return typeof content === 'string' ? content : ''
}

function history(rows: HermesMessage[]) {
  return rows.map(message => {
    const content: unknown = message.display_content ?? message.content
    const files = Array.isArray(content) ? content.filter(b => ['image', 'file'].includes(b?.type) && b.name && b.path) : []
    return { id: message.id, role: message.display_role || message.role, files,
      text: messageText(files.length ? (content as unknown[]).filter(b => !files.includes(b)) : content) }
  }).filter(message => ['user', 'assistant'].includes(message.role) && (message.text || message.files.length))
}

function loadOlder() {
  if (!ready.value || fetchingOlder.value || !olderOffset.value) return
  fetchingOlder.value = true
  dispatch({ type: 'older', sessionId: selected.value, offset: olderOffset.value })
}

function setWorkspace(workspace: string | null | undefined) {
  if (!current.value || workspace === undefined || current.value.workspace === workspace) return
  terminalOpen.value = false
  filesOpen.value = false
  current.value.workspace = workspace
}

function applyEvent(event: string, data: RunEvent) {
  if (event === 'session.workspace.updated') setWorkspace(data.workspace)
  if (event === 'run.started') {
    working.value = true
    if (submittingFile.value) {
      submittingFile.value = false
      messages.value.push({ role: 'user', text: [draft.value, attachment.value?.name].filter(Boolean).join('\n') })
      saveDraft('')
      void setAttachment()
    }
  }
  if (event === 'message.delta') output.value += data.delta || ''
  if (event === 'message.interim' && !data.already_streamed) output.value += data.text || ''
  if (event === 'session.title.updated' && data.title && current.value) current.value.title = data.title
  if (event.startsWith('approval.') || event.startsWith('clarify.')) handle(event, data)
  if (event === 'run.peer_user_message' && data.message?.content) {
    messages.value.push({ role: 'user', text: messageText(data.message.content) })
  }
  if (['run.completed', 'run.failed', 'abort.completed', 'session.command'].includes(event)) {
    const text = data.output || output.value
    if (text) messages.value.push({ role: 'assistant', text })
    resetInteraction()
    working.value = stopping.value = loading.value = false
    submittingFile.value = false
    output.value = ''
    if (event === 'run.failed') error.value = data.error || t('sidebar.remoteFailed')
  }
}

function receive(update: ChatUpdate) {
  if (update.type === 'petClosed') { petRows.value = undefined; return }
  if (update.type === 'jump') {
    if (update.generation !== generation || !online.value || updating.value) return
    const session = sessions.value.find(s => s.id === update.sessionId)
    if (session) {
      page.value = session.source === 'global_agent' ? 'globalAgent' : 'chat'
      localStorage.setItem('route:page', page.value)
      select(session.id)
    }
    return
  }
  if (update.type === 'uploadStopped') {
    if (update.sessionId === selected.value) {
      working.value = stopping.value = submittingFile.value = false
      if (update.error) error.value = t(update.error)
    }
    return
  }
  if (update.type === 'attachment') {
    if (online.value && update.sessionId === selected.value) {
      if (update.bytes) saveBlob(new Blob([update.bytes], { type: 'application/octet-stream' }), update.name)
      else error.value = t(update.error || 'download.downloadFailed')
    }
    return
  }
  if (update.type === 'push' || update.type === 'reply') return serviceUpdate(update)
  if (update.type === 'files') {
    if (online.value && filesOpen.value && update.sessionId === selected.value) {
      filesPanel.value?.receive(update.requestId, update.result)
    }
    return
  }
  if (update.type === 'offline') {
    petRows.value = undefined
    terminalOpen.value = false
    bindServices()
    reads.clear()
    resetInteraction()
    filesOpen.value = false
    online.value = false
    return
  }
  if (update.type === 'connected') {
    generation = update.generation
    info.value = update.info
    bindServices(dispatch)
    reads.start(update.info.profile)
    document.documentElement.classList.toggle('dark', !!update.info.dark)
    void switchLocale(update.info.locale)
    online.value = true
  }
  if (update.type === 'connected' || update.type === 'list') {
    updating.value = false
    sessions.value = update.sessions
    restore(update.type === 'list' ? update.selected : undefined)
  } else if (update.type === 'error') {
    filesOpen.value = false
    updating.value = stopping.value = false
    if (!update.sessionId || update.sessionId === selected.value) {
      loading.value = !!update.sessionId
      error.value = t('remoteDevices.uncertain')
    }
  } else if (update.type === 'resumed') {
    const snapshot = update.snapshot
    if (snapshot.session_id !== selected.value) return
    setWorkspace(snapshot.workspace)
    // Replace the entire page, then reconstruct the in-flight reply once.
    messages.value = history(snapshot.messages)
    olderOffset.value = snapshot.hasMoreBefore ? snapshot.messageLoadedCount || snapshot.messages.length : 0
    fetchingOlder.value = false
    working.value = !!snapshot.isWorking
    output.value = error.value = ''
    resetInteraction()
    loading.value = stopping.value = false
    if (working.value) for (const entry of snapshot.events || []) applyEvent(entry.event, entry.data)
    scroll(true)
  } else if (update.type === 'older') {
    const { page } = update
    if (page.session.id !== selected.value || page.offset !== olderOffset.value) return
    const element = transcript.value
    const height = element?.scrollHeight || 0
    const known = new Set(messages.value.map(m => m.id))
    messages.value.unshift(...history(page.messages).filter(m => !known.has(m.id)))
    olderOffset.value = page.hasMore && page.messages.length ? page.offset + page.messages.length : 0
    fetchingOlder.value = false
    if (element) void nextTick(() => { element.scrollTop += element.scrollHeight - height })
  } else if (update.type === 'event' && update.data.session_id === selected.value) {
    if (update.event === 'run.completed' && notify.value) {
      void desktop('notify', { sessionId: selected.value, text: t('remoteDevices.replyReady') })
    }
    applyEvent(update.event, update.data)
    scroll()
  }
}

function refresh(type: 'list' | 'create') {
  if (!online.value || updating.value) return
  updating.value = true
  dispatch({ type, globalAgent: page.value === 'globalAgent' })
}

function send() {
  if (!ready.value || working.value || (!draft.value.trim() && !attachment.value)) return
  const input = draft.value
  working.value = true
  error.value = ''
  submittingFile.value = !!attachment.value
  dispatch({ type: 'run', sessionId: selected.value, input, attachment: attachment.value })
  if (!submittingFile.value) {
    messages.value.push({ role: 'user', text: input })
    saveDraft('')
  }
  scroll(true)
}

function keydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  send()
}

function stop() {
  if (!ready.value || !working.value) return
  stopping.value = true
  dispatch({ type: 'abort', sessionId: selected.value })
}

onMounted(() => {
  bridge.listen(receive)
  bridge.send({ type: 'ready' })
})
</script>

<template>
  <NConfigProvider :theme="info?.dark ? darkTheme : null" :theme-overrides="getThemeOverrides(!!info?.dark)">
    <section class="workspace">
      <header>
        <DesktopTitleBar standalone />
        <strong>EkkoCloud</strong>
        <bdi v-if="info" :title="info.machineId">{{ info.name }} · {{ info.machineId.slice(-6) }}</bdi>
        <bdi v-if="info" :title="info.username + ' · ' + info.profile">{{ info.username }} · {{ info.profile }}</bdi>
        <NTag size="small" :type="online ? 'success' : 'warning'">
          {{ t(online ? 'sidebar.connected' : 'sidebar.remoteReconnecting') }}
        </NTag>
      </header>
      <aside>
        <NSelect :value="page" :disabled="!online || updating" :aria-label="t('sidebar.remoteControl')"
          :options="pages.map(value => ({ label: t('sidebar.' + value), value }))" @update:value="navigate" />
        <div v-if="!tool" class="actions">
          <NButton type="primary" :disabled="!online || updating || (page === 'globalAgent' && !info?.globalAgent)" @click="refresh('create')">＋ {{ t('chat.newChat') }}</NButton>
          <NButton text :disabled="!online || updating" @click="refresh('list')">{{ t('common.refresh') }}</NButton>
        </div>
        <nav v-if="!tool" :aria-label="t('sidebar.remoteControl')">
          <NButton v-if="unread.length" size="small" :disabled="!online || updating" @click="select(unread[0]!.id)">{{ unread.length }} · {{ t('remoteDevices.unread') }}</NButton>
          <button v-for="session in visibleSessions" :key="session.id" :aria-current="session.id === selected"
            :disabled="!online || updating" :title="title(session)" @click="select(session.id)">
            <span>{{ reads.unread.value.has(session.id) ? '● ' : '' }}{{ title(session) }}</span>
            <small>{{ session.agent === 'ekko-agent' ? 'Ekko Agent' : session.agent || 'Hermes' }}</small>
          </button>
        </nav>
        <nav v-else><NButton text @click="navigate('chat')">← {{ t('sidebar.chat') }}</NButton></nav>
        <small v-if="info" class="scope">{{ t('remoteDevices.remoteScope', { name: info.name }) }}</small>
        <NButton secondary @click="bridge.send({ type: 'devices' })">{{ t('sidebar.remoteDevicesTitle') }}</NButton>
        <NButton @click="bridge.send({ type: 'local' })">{{ t('remoteDevices.backLocal') }}</NButton>
      </aside>
      <main v-if="tool">
        <CloudTools v-if="online && info" :key="generation + tool" :info="info" :page="tool" />
      </main>
      <main v-else-if="page === 'globalAgent' && !info?.globalAgent">
        <NAlert type="info">{{ t('remoteDevices.globalUpgrade') }}</NAlert>
      </main>
      <main v-else>
        <div v-if="current" class="actions">
          <strong class="title">{{ title(current) }}</strong>
          <div class="actions">
            <NPopover v-if="bridge.desktop" trigger="click" placement="bottom-end">
              <template #trigger><NButton size="small" :aria-label="t('chat.more')">•••</NButton></template>
              <div class="desktop-actions">
                <NCheckbox :checked="!!petRows" :disabled="!online || loadingPet" @update:checked="togglePet">{{ t('sidebar.petdex') }}</NCheckbox>
                <NCheckbox v-model:checked="notify">{{ t('settings.display.notifyOnComplete') }}</NCheckbox>
              </div>
            </NPopover>
            <NButton secondary size="small" :disabled="!ready" @click="terminalOpen = true">{{ t('sidebar.terminal') }}</NButton>
            <NButton secondary size="small" :disabled="!ready" @click="filesOpen = true">{{ t('files.title') }}</NButton>
          </div>
        </div>
        <CloudTerminal v-if="terminalOpen && current && info" :info="info" :session-id="selected" @close="terminalOpen = false" />
        <CloudFiles v-if="filesOpen && current && info" ref="filesPanel" :info="info" :session="current"
          @request="dispatch" @close="filesOpen = false" />
        <NAlert v-if="error" type="error" role="alert">{{ error }}</NAlert>
        <div ref="transcript" class="messages" role="log">
          <NButton v-if="olderOffset" text :disabled="!ready" :loading="fetchingOlder" @click="loadOlder">
            ↑ {{ t('chat.more') }}
          </NButton>
          <NEmpty v-if="online && !updating && !current" :description="t('chat.noSessions')" />
          <div v-for="(message, index) in messages" :key="index" :class="message.role">
            <article v-if="message.text && message.role === 'user'" class="user-message" data-theme-surface="card">{{ message.text }}</article>
            <article v-else-if="message.text">{{ message.text }}</article>
            <NButton v-for="file in message.files" :key="file.path" :disabled="!ready" size="small"
              @click="dispatch({ type: 'attachment', sessionId: selected, path: file.path })">↓ {{ file.name }}</NButton>
          </div>
          <article v-if="output" class="stream">{{ output }}</article>
          <NSpin v-if="!error && online && (loading || working || updating)" size="small" />
        </div>
        <NAlert v-if="question" type="warning" class="question">
          <strong>{{ info?.name }} · {{ t(question.kind === 'approval' ? 'chat.approvalTitle' : 'chat.clarifyTitle') }}</strong>
          <p>{{ question.description }}</p>
          <pre v-if="question.command">{{ question.command }}</pre>
          <p v-if="failed">{{ t(question.kind === 'approval' ? 'chat.approvalSendFailed' : 'chat.clarifySendFailed') }}</p>
          <div class="actions" v-if="question.kind === 'approval'">
            <NButton v-for="choice in question.choices" :key="choice" :disabled="!ready || waiting" @click="respond(selected, choice)">
              {{ t(choice === 'deny' ? 'chat.approvalDeny' : 'chat.approvalAllowOnce') }}
            </NButton>
          </div>
          <template v-else>
            <div class="actions"><NButton v-for="choice in question.choices" :key="choice" :disabled="waiting" @click="answer = choice">{{ choice }}</NButton></div>
            <NInput v-model:value="answer" :placeholder="t('chat.clarifyPlaceholder')" :disabled="waiting" />
            <NButton :disabled="!ready || !answer.trim() || waiting" @click="respond(selected, answer)">{{ t('chat.clarifySubmit') }}</NButton>
          </template>
        </NAlert>
        <div v-if="attachment" class="actions">
          <bdi class="title">{{ attachment.name }}</bdi>
          <NButton text :disabled="submittingFile" @click="setAttachment()">{{ t('common.remove') }}</NButton>
        </div>
        <footer v-if="current">
          <input ref="picker" type="file" hidden class="chat-attachment" @change="pickFile" />
          <NButton v-if="info?.files" :disabled="!ready || submittingFile" :title="t('chat.attachFiles')"
            :aria-label="t('chat.attachFiles')" @click="picker?.click()">＋</NButton>
          <NInput type="textarea" :value="draft" :rows="3"
            :placeholder="t('chat.inputPlaceholder')" :disabled="loading || updating || submittingFile"
            @update:value="saveDraft" @keydown="keydown" />
          <NButton v-if="working" :disabled="!ready" @click="stop">{{ t('chat.stop') }}</NButton>
          <NButton v-else type="primary" :disabled="!ready || (!draft.trim() && !attachment)" @click="send">{{ t('chat.send') }}</NButton>
        </footer>
      </main>
    </section>
  </NConfigProvider>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.workspace {
  display: grid;
  height: 100vh;
  grid-template-columns: clamp(214px, 23vw, 315px) minmax(0, 1fr);
  grid-template-rows: 56px minmax(0, 1fr);
  color: $text-primary;
}
header, footer, .actions { display: flex; align-items: center; gap: 12px; }
header {
  grid-column: 1 / -1;
  padding: 0 150px 0 85px;
  border-bottom: 1px solid $border-light;
  -webkit-app-region: drag;
}
header bdi, .title, nav span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
aside, main { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding: 16px; }
aside { border-inline-end: 1px solid $border-light; }
.actions { justify-content: space-between; flex-wrap: wrap; }
.desktop-actions { display: grid; gap: 12px; justify-items: start; padding: 6px; }
nav, .messages { flex: 1; min-height: 0; overflow-y: auto; }
nav button {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; text-align: start; width: 100%; font-size: inherit;
  padding: 10px; border: 0; background: transparent; color: inherit;
  border-radius: var(--radius-component, 8px); cursor: pointer;
}
nav small, header bdi:last-of-type { color: $text-secondary; }
nav button:hover, nav button[aria-current="true"] { background: var(--bg-hover); }
nav button[aria-current="true"] span { font-weight: 600; }
main { width: min(100%, 960px); justify-self: center; padding: 20px clamp(16px, 4vw, 52px); box-sizing: border-box; }
.messages { padding-inline: 4px; }
.question { max-height: 45vh; overflow: auto; }
.question pre, .question p { white-space: pre-wrap; overflow-wrap: anywhere; }
.title { min-width: 0; flex: 1; }
.scope { color: $text-secondary; overflow-wrap: anywhere; max-height: 6em; overflow: auto; }
article { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.75; margin-bottom: 22px; }
.user { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.user-message { max-width: 86%; padding: 10px 16px; background: $bg-card; border: 1px solid $border-light; border-radius: var(--radius-component, 10px); }
footer { align-items: flex-end; }
</style>
