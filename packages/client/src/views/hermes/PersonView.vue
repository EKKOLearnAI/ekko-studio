<script setup lang="ts">
import { fetchAgentAvailabilitySnapshot } from '@/api/agent-status'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import { getBaseUrl, getStoredUserId } from '@/api/client'
import { usePersistentRecord } from '@/composables/usePersistentRecord'
import { useAppStore } from '@/stores/hermes/app'
import SessionListSidebar from '@/components/hermes/chat/SessionListSidebar.vue'
import SessionSelectionToolbar from '@/components/hermes/chat/SessionSelectionToolbar.vue'
import ListActionsMenu from '@/components/layout/ListActionsMenu.vue'
import PageSidebarNav from '@/components/layout/PageSidebarNav.vue'
import HeaderSidebarToggle from '@/components/layout/HeaderSidebarToggle.vue'
import SessionListItem from '@/components/hermes/chat/SessionListItem.vue'
import { usePageSidebarState } from '@/composables/usePageSidebar'
import { batchDeleteSessions, requestSessionRename, setSessionPinned, type SessionSummary } from '@/api/studio/sessions'
import { h, ref, nextTick, onMounted, onBeforeUnmount, computed, watch, provide } from 'vue'
import { useI18n } from 'vue-i18n'
import { NInput, NRadio, NRadioGroup, NButton, NAlert, NTabs, NTabPane, NDrawer, NDrawerContent, NTooltip, NModal, NPopconfirm, NDropdown, useMessage } from 'naive-ui'
import PageLoading from '@/components/common/PageLoading.vue'
import PageHeader from '@/components/layout/PageHeader.vue'
import ChatInput from '@/components/hermes/chat/ChatInput.vue'
import NewChatPage from '@/components/hermes/chat/NewChatPage.vue'
import PersonProjectPicker from '@/components/hermes/person/PersonProjectPicker.vue'
import PersonBotPicker from '@/components/hermes/person/PersonBotPicker.vue'
import PersonChatPane from '@/components/hermes/person/PersonChatPane.vue'
import { usePersonTiles } from '@/components/hermes/person/usePersonTiles'
import PersonTaskDock from '@/components/hermes/person/PersonTaskDock.vue'
import { agentRuntimeAvatar } from '@/utils/chat-agent-avatar'
import { personTaskIdentity } from '@/utils/person-task-identity'
import { personExecutionRunning } from '@/utils/person-flow'
import { personTaskExecuting, useOtherBotActivity, usePersonTaskDock, type DockedTask } from '@/components/hermes/person/usePersonTaskDock'
import { usePersonSplit } from '@/components/hermes/person/usePersonSplit'
import SessionTasksPanel from '@/components/hermes/tasks/SessionTasksPanel.vue'
import PersonTaskChat from '@/components/hermes/person/PersonTaskChat.vue'
import PersonWorkspaceFiles from '@/components/hermes/person/PersonWorkspaceFiles.vue'
import { personTaskNavigation, personWorkspacePreviewContext } from '@/components/hermes/person/task-navigation'
import PersonSchedulesPanel from '@/components/hermes/person/PersonSchedulesPanel.vue'
import PersonFlowsPanel from '@/components/hermes/person/PersonFlowsPanel.vue'
import PersonFlowConversation from '@/components/hermes/person/PersonFlowConversation.vue'
import PersonMemoryPanel from '@/components/hermes/person/PersonMemoryPanel.vue'
import PersonPanelIcon from '@/components/hermes/person/PersonPanelIcon.vue'
import { useTaskDrawerLayout } from '@/components/hermes/tasks/useTaskDrawerLayout'
import PersonAgentSettings from '@/components/hermes/person/PersonAgentSettings.vue'
import PersonAgentSelector from '@/components/hermes/person/PersonAgentSelector.vue'
import PersonGeneralSettings from '@/components/hermes/person/PersonGeneralSettings.vue'
import { onPersonUpdated } from '@/api/studio/chat'
import ModelCascader from '@/components/hermes/models/ModelCascader.vue'
import ModelProtocolModal from '@/components/hermes/models/ModelProtocolModal.vue'
import { useModelProtocolSelection } from '@/composables/useModelProtocolSelection'
import { isAuthModelProvider } from '@/utils/codingAgentProviders'
import type { ProviderApiMode } from '@/api/studio/provider-api-mode'
import SessionTaskIcon from '@/components/common/SessionTaskIcon.vue'
import FolderIcon from '@/components/common/FolderIcon.vue'
import BroomIcon from '@/components/common/BroomIcon.vue'
import FolderPicker from '@/components/hermes/chat/FolderPicker.vue'
import { useDefaultWorkspace } from '@/composables/useDefaultWorkspace'
import { useChatStore, mapHermesSession, type Attachment } from '@/stores/hermes/chat'
import { useFilesStore } from '@/stores/hermes/files'
import { useSettingsStore } from '@/stores/hermes/settings'
import { useSessionReadState } from '@/composables/useSessionReadState'
import type { AvailableModelGroup } from '@/api/hermes/system'
import { applyCreatedTaskCard } from '@/utils/person-timeline'
import { personRequest, type PersonTaskCard, type PersonTimelineItem, type PersonSnapshot, type PersonModel, type PersonModelGroup, type PersonTask, type PersonSchedule, type PersonMemory, type PersonFlow } from '@/api/person'
import { clientUuid } from '@/utils/secure-uuid'
import { DEFAULT_PERSON_BOT_TYPE, personBot } from '../../../../shared/person-bots'
import { modelReasoningEfforts } from '@/utils/model-reasoning-effort'
import { personBotLabel, personBotTitle } from '@/utils/person-bot-label'
import { deploymentUrl } from '@/utils/deployment-url'
import { prepareAgentDeployment, type AgentDeploymentController } from '@/components/hermes/chat/agentDeployment.mjs'

const { t } = useI18n()
const message = useMessage()
const settingsStore = useSettingsStore()
const chatStore = useChatStore()
const appStore = useAppStore()
const route = useRoute()
const router = useRouter()
const { expanded: showSessions, isMobile } = usePageSidebarState()
watch(showSessions, value => appStore.setPageSidebarExpanded(value), { immediate: true })
const selectedSessionId = computed(() => typeof route.query.session === 'string' ? route.query.session : '')
provide('hermesWorkspaceFilePreview', computed(() => !!selectedSessionId.value))
const conversations = ref<SessionSummary[]>([])
const nextOffset = ref<number | null>(null)
const showCreate = ref(false)
const conversationName = ref('')
const creating = ref(false)
const showNewConversation = ref(false)
const newConversationName = ref(personBotLabel(personBot(DEFAULT_PERSON_BOT_TYPE)!))
const newConversationBot = ref<string>(DEFAULT_PERSON_BOT_TYPE)
const selectedBotName = computed(() => personBotLabel(personBot(newConversationBot.value)!))
const personLayout = ref<HTMLElement>()
let personDeployment: AgentDeploymentController | null = null
const newConversationDefaults = ref<PersonSnapshot | null>(null)
const newConversationModel = ref<PersonModel | null>(null)
const newConversationEffort = ref('')
const newConversationAgentId = ref<string | null>(null)
const draftProjectId = ref<string | null>(null)
const editingProject = ref(false)
const draftGeneration = ref(0)
const newConversationWorkspace = ref<string | null>(null)
const duplicateBotName = ref(false)
const createdConversation = ref<SessionSummary | null>(null)
watch([newConversationName, draftProjectId], () => { duplicateBotName.value = false })
function isBotNameConflict(error: unknown) {
  return (error as { code?: string } | null)?.code === 'PERSON_BOT_NAME_EXISTS'
}
const draftLocked = computed(() => creating.value || !!createdConversation.value)
watch(selectedBotName, (name, previous) => {
  if (!draftLocked.value && (!newConversationName.value.trim() || newConversationName.value === previous)) newConversationName.value = name
})
function selectDraftBot(type: string) {
  if (draftLocked.value || !personBot(type)) return
  newConversationBot.value = type
  newConversationName.value = selectedBotName.value
}
const isNewConversation = computed(() => showNewConversation.value || (!!data.value && !data.value.session))
const renameConversationId = ref<string | null>(null)
const showConversationMenu = ref(false)
const contextConversationId = ref<string | null>(null)
const pinningConversationId = ref<string | null>(null)
const conversationMenuX = ref(0)
const conversationMenuY = ref(0)
const showDeleteConversation = ref(false)
const deleteConversationId = ref<string | null>(null)
const batchMode = ref(false)
const selectedConversationIds = ref(new Set<string>())
const showBatchDeleteConfirm = ref(false)
const conversationMenuOptions = computed(() => [
  {
    key: 'pin',
    label: contextConversationId.value
      ? (Boolean(conversations.value.find(session => session.id === contextConversationId.value)?.is_pinned)
          ? t('chat.unpin')
          : t('chat.pin'))
      : t('chat.pin'),
    disabled: pending.value || pinningConversationId.value === contextConversationId.value,
  },
  { key: 'rename', label: t('chat.rename'), disabled: pending.value },
  { key: 'move-project', label: t('person.projectMove'), disabled: pending.value },
  { key: 'delete', label: t('common.delete'), disabled: pending.value },
  { key: 'batch', label: t('chat.toggleBatchMode'), disabled: pending.value },
])
const sidebarSessions = computed(() => [...conversations.value]
  .sort((left, right) => Number(Boolean(right.is_pinned)) - Number(Boolean(left.is_pinned))
    || (Number(right.last_active || 0) - Number(left.last_active || 0)))
)
const { record: collapsedProjects, persist: saveCollapsedProjects } = usePersistentRecord(
  `hermes.person.collapsedProjects:${getBaseUrl()}:${getStoredUserId() ?? ''}`,
)
function toggleProject(id: string) {
  if (collapsedProjects[id]) delete collapsedProjects[id]
  else collapsedProjects[id] = true
  saveCollapsedProjects()
}
const listedProjects = ref<Array<{ id: string; name: string }>>([])
const supportsProjectDeletion = ref(false)
const projectsById = computed(() => {
  const merged = new Map<string, { id: string; name: string }>()
  for (const project of data.value?.projects || []) merged.set(project.id, project)
  for (const project of listedProjects.value) merged.set(project.id, project)
  return merged
})
const draftProjects = computed(() => {
  const merged = new Map<string, { id: string; name: string }>()
  for (const project of draftDefaults.value?.projects || []) merged.set(project.id, project)
  for (const project of listedProjects.value) merged.set(project.id, project)
  return Array.from(merged.values())
})
const projectGroups = computed(() => {
  const listedNames = new Map(listedProjects.value.map(project => [project.id, project.name]))
  const groups = new Map<string, { label: string; sessions: ReturnType<typeof mapHermesSession>[] }>()
  for (const session of sidebarSessions.value) {
    const key = session.project_id || ''
    let group = groups.get(key)
    if (!group) {
      group = { label: key ? (listedNames.get(key) || session.project_name || t('person.projectUnassigned')) : t('person.projectUnassigned'), sessions: [] }
      groups.set(key, group)
    }
    group.sessions.push(mapHermesSession(session))
  }
  for (const project of listedProjects.value) {
    if (!groups.has(project.id)) groups.set(project.id, { label: project.name, sessions: [] })
  }
  return Array.from(groups, ([id, group]) => ({ id, ...group }))
})

function resetConversationDraft() {
  newConversationBot.value = DEFAULT_PERSON_BOT_TYPE; newConversationName.value = selectedBotName.value
  newConversationModel.value = null; newConversationEffort.value = ''
  newConversationAgentId.value = null
  draftProjectId.value = null
  editingProject.value = false
  draftGeneration.value++
  newConversationWorkspace.value = null; duplicateBotName.value = false
  newConversationDefaults.value = null; createdConversation.value = null
}
async function openCreateConversation() {
  if (pending.value || creating.value) return
  batchMode.value = false
  selectedConversationIds.value = new Set()
  showBatchDeleteConfirm.value = false
  renameConversationId.value = null
  resetConversationDraft(); error.value = ''
  if (!canChangeContext()) return
  showPanel.value = false; taskPanelMode.value = 'closed'; showModelPicker.value = false
  if (isMobile.value) showSessions.value = false
  split.cancelDrops()
  showNewConversation.value = true
  try { newConversationDefaults.value = await personRequest<PersonSnapshot>('?include_flows=false', undefined, 'GET', lifetime.signal) }
  catch (e) { if (!disposed) error.value = String(e) }
}
function openConversationMenu(event: MouseEvent, id: string) {
  event.preventDefault()
  if (pending.value || batchMode.value) return
  showProjectMenu.value = false
  contextConversationId.value = id
  conversationMenuX.value = event.clientX
  conversationMenuY.value = event.clientY
  showConversationMenu.value = true
}
function selectConversationAction(action: string) {
  showConversationMenu.value = false
  const session = conversations.value.find(item => item.id === contextConversationId.value)
  if (!session || pending.value) return
  error.value = ''
  if (action !== 'batch' && action !== 'move-project' && isMobile.value) showSessions.value = false
  if (action === 'pin') {
    void toggleConversationPinned(session)
  } else if (action === 'rename') {
    renameConversationId.value = session.id
    conversationName.value = session.title || ''
    showCreate.value = true
  } else if (action === 'move-project') {
    moveSource.value = { ...session }
    moveTarget.value = session.project_id || ''
    moveError.value = ''
    showMoveProject.value = true
  } else if (action === 'delete') {
    deleteConversationId.value = session.id
    showDeleteConversation.value = true
  } else if (action === 'batch') {
    batchMode.value = true
    selectedConversationIds.value = new Set([session.id])
  }
}
const showMoveProject = ref(false)
const moveSource = ref<SessionSummary | null>(null)
const moveTarget = ref('')
const movingProject = ref(false)
const moveError = ref('')
watch(moveTarget, () => { moveError.value = '' })
const moveChoices = computed(() => [
  { id: '', name: t('person.projectUnassigned') },
  ...projectsById.value.values(),
])
const moveTargetName = computed(() => moveChoices.value.find(project => project.id === moveTarget.value)?.name || '')
async function moveConversation() {
  const source = moveSource.value
  if (!source || movingProject.value || moveTarget.value === (source.project_id || '')) return false
  movingProject.value = true
  moveError.value = ''
  try {
    const moved = await personRequest<Pick<SessionSummary, 'id' | 'project_id' | 'project_name'>>(
      `/conversations/${encodeURIComponent(source.id)}/project`,
      { project_id: moveTarget.value || null, expected_project_id: source.project_id ?? null }, 'PUT', lifetime.signal)
    if (disposed) return false
    const row = conversations.value.find(item => item.id === source.id)
    if (row) Object.assign(row, moved)
    else conversations.value.push({ ...source, ...moved })
    const group = moved.project_id || ''
    if (collapsedProjects[group]) toggleProject(group)
    showMoveProject.value = false
    void refresh()
  } catch (e) {
    const reason = String(e)
    moveError.value = isBotNameConflict(e) ? t('person.botNameExists')
      : reason.includes('active Bot work') ? t('person.projectMoveBusy')
      : reason.includes('Bot project changed') ? t('person.projectMoveStale') : reason
    if (reason.includes('Bot project changed')) void loadConversations().catch(() => {})
  } finally { movingProject.value = false }
  return false
}
const showProjectMenu = ref(false)
const projectMenuX = ref(0)
const projectMenuY = ref(0)
const projectMenuTarget = ref<{ id: string; name: string } | null>(null)
const projectMenuOptions = computed(() => [
  { key: 'rename', label: t('person.projectRename'), disabled: pending.value },
  { key: 'delete', label: t('person.projectDelete'), disabled: pending.value },
])
const showProjectModal = ref(false)
const projectModalMode = ref<'create' | 'rename'>('create')
const projectModalTarget = ref<{ id: string; name: string } | null>(null)
const projectNameInput = ref('')
const savingProject = ref(false)
const projectModalError = ref('')
const showDeleteProject = ref(false)
const deleteProjectTarget = ref<{ id: string; name: string } | null>(null)
const deletingProject = ref(false)
const deleteProjectError = ref('')

function openCreateProjectModal() {
  if (pending.value) return
  showProjectMenu.value = false
  showConversationMenu.value = false
  projectModalMode.value = 'create'
  projectModalTarget.value = null
  projectNameInput.value = ''
  projectModalError.value = ''
  showProjectModal.value = true
}
function selectListAction(key: string) {
  if (key === 'create-project') openCreateProjectModal()
}
function openProjectContextMenu(event: MouseEvent, group: { id: string; label: string }) {
  if (!group.id || pending.value || batchMode.value) return
  event.preventDefault()
  event.stopPropagation()
  showConversationMenu.value = false
  projectMenuTarget.value = { id: group.id, name: group.label }
  projectMenuX.value = event.clientX
  projectMenuY.value = event.clientY
  showProjectMenu.value = true
}
function openProjectMenuButton(event: MouseEvent, group: { id: string; label: string }) {
  if (!group.id || pending.value) return
  event.preventDefault()
  event.stopPropagation()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  showConversationMenu.value = false
  projectMenuTarget.value = { id: group.id, name: group.label }
  projectMenuX.value = rect.left
  projectMenuY.value = rect.bottom
  showProjectMenu.value = true
}
function selectProjectAction(key: string) {
  showProjectMenu.value = false
  const target = projectMenuTarget.value
  if (!target || pending.value) return
  if (key === 'rename') {
    projectModalMode.value = 'rename'
    projectModalTarget.value = target
    projectNameInput.value = target.name
    projectModalError.value = ''
    showProjectModal.value = true
  } else if (key === 'delete') {
    deleteProjectTarget.value = target
    deleteProjectError.value = ''
    showDeleteProject.value = true
  }
}
async function submitProjectModal() {
  const name = projectNameInput.value.trim()
  if (!name || savingProject.value) return false
  savingProject.value = true
  projectModalError.value = ''
  try {
    if (projectModalMode.value === 'create') {
      const created = await personRequest<{ id: string; name: string }>('/projects', { name }, 'POST', lifetime.signal)
      if (disposed) return false
      listedProjects.value = [...listedProjects.value.filter(item => item.id !== created.id), created]
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
      if (collapsedProjects[created.id]) toggleProject(created.id)
    } else if (projectModalTarget.value) {
      const updated = await personRequest<{ id: string; name: string }>(
        `/projects/${encodeURIComponent(projectModalTarget.value.id)}`, { name }, 'PUT', lifetime.signal)
      if (disposed) return false
      listedProjects.value = [...listedProjects.value.filter(item => item.id !== updated.id), updated]
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
      for (const session of conversations.value) {
        if (session.project_id === updated.id) session.project_name = updated.name
      }
    }
    showProjectModal.value = false
    projectNameInput.value = ''
    void loadConversations().catch(() => {})
    void refresh()
  } catch (e) {
    if (!disposed) {
      const code = (e as { code?: string }).code
      const reason = String(e)
      projectModalError.value = code === 'PERSON_PROJECT_NAME_EXISTS' || reason.includes('already exists')
        ? t('person.projectNameExists') : reason
    }
  } finally { savingProject.value = false }
  return false
}
async function confirmDeleteProject() {
  const target = deleteProjectTarget.value
  if (!target || deletingProject.value || pending.value) return false
  if (!supportsProjectDeletion.value) {
    deleteProjectError.value = t('person.projectDeleteUpgrade')
    return false
  }
  deletingProject.value = true
  deletingConversations = true
  snapshotSequence++
  deleteProjectError.value = ''
  try {
    const result = await personRequest<{ deleted_session_ids: string[] }>(`/projects/${encodeURIComponent(target.id)}`, { delete_bots: true }, 'DELETE', lifetime.signal)
    if (disposed) return false
    const deleted = new Set(result.deleted_session_ids)
    await split.removePanes(deleted)
    taskDock.removeSessions(deleted)
    for (const id of deleted) {
      chatStore.forgetSession(id)
      delete taskSelections.value[id]
      selectedConversationIds.value.delete(id)
    }
    conversations.value = conversations.value.filter(session => !deleted.has(session.id))
    listedProjects.value = listedProjects.value.filter(item => item.id !== target.id)
    for (const snapshot of [data.value, newConversationDefaults.value]) {
      if (snapshot?.projects) snapshot.projects = snapshot.projects.filter(item => item.id !== target.id)
    }
    if (createdConversation.value && deleted.has(createdConversation.value.id)) createdConversation.value = null
    if (draftProjectId.value === target.id) draftProjectId.value = null
    editingProject.value = false
    draftGeneration.value++
    if (collapsedProjects[target.id]) {
      delete collapsedProjects[target.id]
      saveCollapsedProjects()
    }
    showDeleteProject.value = false
    await loadConversations().catch(() => {})
    if (deleted.has(selectedSessionId.value)) {
      taskPanelMode.value = 'closed'
      conversationFlow.value = null
      requestedFlow.value = null
      data.value = null
      await router.replace({ name: 'hermes.person', query: conversations.value[0] ? { session: conversations.value[0].id } : {} })
    }
  } catch (e) {
    if (!disposed) {
      const reason = String(e)
      deleteProjectError.value = reason.includes('active Bot work') ? t('person.projectDeleteBusy') : reason
    }
  } finally { deletingProject.value = false; deletingConversations = false; if (!disposed) void refresh() }
  return false
}

async function toggleConversationPinned(session: SessionSummary) {
  if (pending.value || pinningConversationId.value) return
  pinningConversationId.value = session.id
  try {
    const result = await setSessionPinned(session.id, !Boolean(session.is_pinned))
    session.is_pinned = result.is_pinned
    await loadConversations()
  } catch (e) {
    error.value = String(e)
    message.error(t('common.saveFailed'))
  } finally { pinningConversationId.value = null }
}
function toggleBatchMode() {
  if (pending.value) return
  batchMode.value = !batchMode.value
  selectedConversationIds.value = new Set()
  showBatchDeleteConfirm.value = false
  showConversationMenu.value = false
}
function toggleConversationSelection(id: string) {
  if (pending.value) return
  const selected = new Set(selectedConversationIds.value)
  if (selected.has(id)) selected.delete(id); else selected.add(id)
  selectedConversationIds.value = selected
  if (!selected.size) showBatchDeleteConfirm.value = false
}
function selectAllConversations() {
  if (!pending.value) selectedConversationIds.value = new Set(conversations.value.map(session => session.id))
}
async function deleteSelectedConversations() {
  if (pending.value || !selectedConversationIds.value.size) return
  const targets = [...selectedConversationIds.value].map(id => ({ id }))
  pending.value = true; deletingConversations = true; snapshotSequence++; error.value = ''
  try {
    const result = await batchDeleteSessions(targets)
    const failedIds = new Set(result.errors.map(item => item.id))
    const deletedIds = new Set(targets.filter(target => !failedIds.has(target.id)).map(target => target.id))
    await split.removePanes(deletedIds)
    taskDock.removeSessions(deletedIds)
    for (const id of deletedIds) chatStore.forgetSession(id)
    selectedConversationIds.value = failedIds
    await loadConversations()
    if (deletedIds.has(selectedSessionId.value)) {
      await router.replace({ name: 'hermes.person', query: conversations.value[0] ? { session: conversations.value[0].id } : {} })
    } else await refresh()
    if (result.deleted) message.success(t('chat.batchDeleteSuccess', { count: result.deleted }))
    if (result.failed) message.warning(t('chat.batchDeletePartial', { failed: result.failed }))
    else batchMode.value = false
    showBatchDeleteConfirm.value = false
  } catch (e) { error.value = String(e); message.error(t('chat.batchDeleteFailed')) }
  finally { pending.value = false; deletingConversations = false; void refresh() }
}
let conversationRequestSequence = 0
async function loadConversations(offset = 0) {
  const request = ++conversationRequestSequence
  // A project move broadcasts a refresh. Keep Bots on already loaded pages visible.
  const visibleCount = offset ? 0 : conversations.value.length
  const rows = new Map((offset ? conversations.value : []).map(session => [session.id, session]))
  let cursor: number | null = offset
  let nextProjects: Array<{ id: string; name: string }> | undefined
  do {
    const page: { sessions: SessionSummary[]; next_offset: number | null; projects?: Array<{ id: string; name: string }>; project_delete_mode?: string } = await personRequest(
      `/conversations?offset=${cursor}`, undefined, 'GET', lifetime.signal)
    if (disposed || request !== conversationRequestSequence) return
    supportsProjectDeletion.value = page.project_delete_mode === 'cascade'
    if (Array.isArray(page.projects)) nextProjects = page.projects
    for (const session of page.sessions) rows.set(session.id, session)
    cursor = page.next_offset
  } while (cursor !== null && cursor < visibleCount)
  conversations.value = [...rows.values()]
  if (nextProjects) listedProjects.value = nextProjects
  nextOffset.value = cursor
}
function selectConversation(id: string) {
  if (batchMode.value) { toggleConversationSelection(id); return }
  error.value = ''
  showNewConversation.value = false
  showConversationMenu.value = false
  if (isMobile.value) showSessions.value = false
  showPanel.value = false
  if (openIds.value.has(id)) return split.activate(id, true)
  return router.push({ name: 'hermes.person', query: { session: id } })
}
async function saveConversationName() {
  if (!conversationName.value.trim() || creating.value) return false
  creating.value = true; error.value = ''
  try {
    const title = conversationName.value.trim()
    const renameId = renameConversationId.value
    if (!renameId) return false
    await requestSessionRename(renameId, title)
    await loadConversations()
    const session = conversations.value.find(item => item.id === renameId)
    if (session) chatStore.ensureSessionLoaded(session)
    await refresh()
    showCreate.value = false; conversationName.value = ''
    return true
  } catch (e) {
    error.value = isBotNameConflict(e) ? t('person.botNameExists') : t('chat.renameFailed')
    return false
  }
  finally { creating.value = false }
}
async function createDraftConversation(text?: string, attachments?: Attachment[]) {
  if (editingProject.value || !newConversationName.value.trim() || creating.value || (!text?.trim() && !attachments?.length)) return false
  if (!checkExecutionAgent()) return false
  personDeployment?.cancel()
  const deployment = prepareAgentDeployment(personLayout.value?.querySelector('.person-bot-option.selected img'), {
    imageSrc: deploymentUrl(personBot(newConversationBot.value)!.animations.done),
  })
  personDeployment = deployment
  creating.value = true; error.value = ''; duplicateBotName.value = false
  try {
    const created = createdConversation.value ?? await personRequest<SessionSummary>('/conversations', {
      title: newConversationName.value.trim(), bot_type: newConversationBot.value,
      ...(draftProjectId.value ? { project_id: draftProjectId.value } : {}),
      ...(newConversationModel.value ? { model: newConversationModel.value } : {}), reasoning_effort: newConversationEffort.value,
      ...(newConversationAgentId.value ? { default_agent_id: newConversationAgentId.value } : {}),
      ...(newConversationWorkspace.value?.trim() ? { workspace: newConversationWorkspace.value.trim() } : {}), expected_revision: draftDefaults.value?.revision,
    }, 'POST', lifetime.signal)
    createdConversation.value = created
    chatStore.ensureSessionLoaded(created)
    await loadConversations()
    await selectConversation(created.id)
    await chatStore.switchSession(created.id)
    if (disposed) { deployment?.cancel(); return false }
    const sent = chatStore.sendMessage(text || '', attachments)
    deployment?.start(created.id)
    await sent
    createdConversation.value = null
    return true
  } catch (e) {
    deployment?.cancel()
    if (!disposed) {
      if (isBotNameConflict(e)) duplicateBotName.value = true
      else {
        error.value = String(e)
        if ((e as { status?: number }).status === 409 && !createdConversation.value) {
          newConversationDefaults.value = await personRequest<PersonSnapshot>('', undefined, 'GET', lifetime.signal).catch(() => newConversationDefaults.value)
        }
      }
    }
    return false
  }
  finally { creating.value = false }
}
async function deleteConversation(id: string) {
  if (pending.value) return false
  pending.value = true; deletingConversations = true; snapshotSequence++; error.value = ''
  try {
    const snapshot = await personRequest<PersonSnapshot>(`?session_id=${encodeURIComponent(id)}`, undefined, 'GET', lifetime.signal)
    await personRequest(`/conversations/${encodeURIComponent(id)}`, { expected_history_revision: snapshot.history_revision }, 'DELETE', lifetime.signal)
    error.value = ''
    await split.removePanes(new Set([id]))
    taskDock.removeSessions(new Set([id]))
    chatStore.forgetSession(id)
    await loadConversations()
    if (selectedSessionId.value === id) await router.replace({ name: 'hermes.person', query: conversations.value[0] ? { session: conversations.value[0].id } : {} })
    else await refresh()
    return true
  } catch (e) { if (!disposed) error.value = String(e); return false }
  finally { pending.value = false; deletingConversations = false; void refresh() }
}
function confirmDeleteConversation() {
  return deleteConversationId.value ? deleteConversation(deleteConversationId.value) : false
}
const data = ref<PersonSnapshot | null>(null)
provide(personWorkspacePreviewContext, computed(() => data.value?.session
  ? { sessionId: data.value.session.id, workspace: data.value.session.workspace } : null))
const initializing = ref(true)
const switchingConversation = computed(() => !isNewConversation.value && !!selectedSessionId.value
  && data.value?.session?.id !== selectedSessionId.value)
const sessionStates = useSessionReadState(() => !initializing.value && !isNewConversation.value && !chatStore.isLoadingMessages
  && chatStore.activeSessionId === selectedSessionId.value ? selectedSessionId.value : null)
function isBotWorking(id: string) {
  return sessionStates.isWorking(id, chatStore.isSessionWorking(id))
}
const error = ref('')
const pending = ref(false)
const tab = ref('general')
const showPanel = ref(false)
const flowsPanelRef = ref<InstanceType<typeof PersonFlowsPanel> | null>(null)
const requestedFlow = ref<{ flow: PersonFlow; request: number } | null>(null)
const conversationFlow = ref<PersonFlow | null>(null)
const flowSnapshot = computed(() => chatStore.activeSessionId === selectedSessionId.value && chatStore.activeSession?.id === selectedSessionId.value
  ? chatStore.activeSession.personFlows : undefined)
watch(selectedSessionId,() => {conversationFlow.value=null})
let flowFocusSequence = 0
const flowFocus = computed(() => {
  const request = requestedFlow.value
  if (!request) return null
  const candidates = [...(flowSnapshot.value?.active_flows || []),...(flowSnapshot.value?.flows || [])].filter(flow => flow.id === request.flow.id)
  const flow = candidates.reduce((current,next) => next.revision >= current.revision ? next : current,request.flow)
  return { ...request,flow }
})
watch(showPanel, show => { if (!show) requestedFlow.value=null })
const showAgentSetup = ref(false)
const showWorkspace = ref(false)
const showClearConfirm = ref(false)
const workspaceValue = ref<string | null>('')
const workspaceDirectories = useDefaultWorkspace()
const { defaultWorkspaces, recentWorkspaces } = workspaceDirectories
const taskPanelMode = ref<'closed' | 'open' | 'minimized'>('closed')
const taskPanelOpen = computed(() => taskPanelMode.value === 'open')
const taskSelections = ref<Record<string, { taskId: string | null; executionId?: string; flowId?: string; draftAgentId?: string; outsideSnapshot?: boolean }>>({})
const draftAgentId = computed(() => taskSelections.value[selectedSessionId.value]?.draftAgentId)
function taskWithExecution(tasks: PersonTask[] | undefined): PersonTask | undefined {
  return tasks?.find(task => !!task.execution_id)
}
const chatTaskId = computed({
  get: () => taskSelections.value[selectedSessionId.value]?.taskId || null,
  set: (taskId: string | null) => { taskSelections.value[selectedSessionId.value] = { taskId } },
})
const chatExecutionId = computed({
  get: () => taskSelections.value[selectedSessionId.value]?.executionId,
  set: (executionId: string | undefined) => {
    taskSelections.value[selectedSessionId.value] = { taskId: chatTaskId.value, executionId }
  },
})
const filesStore = useFilesStore()
function canChangeContext() {
  if (!filesStore.hasUnsavedChanges) return true
  message.warning(t('files.unsavedChanges'))
  return false
}
onBeforeRouteUpdate((to, from) => to.query.session === from.query.session || canChangeContext())
onBeforeRouteLeave(() => canChangeContext())
const chatInputRef = ref<InstanceType<typeof ChatInput> | null>(null)
function focusComposer(id: string) {
  void nextTick(() => {
    if (selectedSessionId.value !== id || switchingConversation.value) return
    chatInputRef.value?.focusComposer()
  })
}
const canSplit = computed(() => !isMobile.value && !batchMode.value && !isNewConversation.value
  && !switchingConversation.value && !pending.value && !creating.value && !!data.value?.session)
const split = usePersonSplit({
  selected: selectedSessionId, data, enabled: canSplit, canChange: canChangeContext,
  focus: focusComposer,
  failed: reason => { error.value = String(reason) },
})
const { panes, isSplit, openIds, over: draggingOver, dragging, loading: openingBot } = split
const splitProjectNames = computed(() => {
  const names = new Map<string, string>()
  if (!isSplit.value) return names
  // Inactive panes keep their snapshots when a Bot moves or a project is renamed.
  const sessions = new Map(conversations.value.map(session => [session.id, session]))
  for (const { id, snapshot } of panes.value) {
    const session = sessions.get(id) ?? snapshot.session
    if (!session?.project_id) continue
    const name = projectsById.value.get(session.project_id)?.name || session.project_name
    if (name) names.set(id, name)
  }
  return names
})
const selectedTitle = computed(() => {
  if (isNewConversation.value) return t('person.newConversation')
  const id = selectedSessionId.value
  const name = conversations.value.find(session => session.id === id)?.title || data.value?.session?.title || t('person.title')
  return personBotTitle(name, splitProjectNames.value.get(id))
})
const tiles = usePersonTiles(openIds, split.customLayout)
const { layout, custom, preview } = tiles
function activatePane(id: string, event: Event) {
  if (!canChangeContext()) {
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'focusin') (event.target as HTMLElement).blur()
    return
  }
  void split.activate(id)
}
const taskChatRef = ref<InstanceType<typeof PersonTaskChat> | null>(null)
const toolsRef = ref<InstanceType<typeof PersonWorkspaceFiles> | null>(null)
const toolsOpen = ref(false)
const panelOffset = computed(() => (taskPanelOpen.value ? taskChatRef.value?.panelWidth || 0 : 0)
  + (toolsOpen.value ? toolsRef.value?.panelWidth || 0 : 0))
const canUseDock = computed(() => canSplit.value && !draftAgentId.value)
const taskDock = usePersonTaskDock(selectedSessionId, canUseDock, task => {
  // Dragging the open task's heading minimizes the existing instance, keeping its draft.
  if (taskPanelOpen.value && chatTaskId.value === task.taskId) {
    if (!canChangeContext()) return false
    taskPanelMode.value = 'minimized'
  }
  showPanel.value = false
  conversationFlow.value = null
  return true
})
const { zone: taskDropZone, over: taskDragOver } = taskDock
const otherBotActivity = useOtherBotActivity(taskDock.tasks, selectedSessionId, (id, signal) =>
  personRequest<PersonSnapshot>(`?include_flows=false&session_id=${encodeURIComponent(id)}`, undefined, 'GET', signal))
const dockedTasks = computed(() => taskDock.tasks.value.map(task => {
  const bot = conversations.value.find(session => session.id === task.sessionId)
  const snapshot = panes.value.find(pane => pane.id === task.sessionId)?.snapshot
  const flows = chatStore.sessions.find(session => session.id === task.sessionId)?.personFlows
  const card = (flows?.timeline?.items ?? flows?.card_updates)?.find(item => item.task?.id === task.taskId)?.task
  const latest = snapshot?.active_tasks?.find(item => item.id === task.taskId)
    ?? snapshot?.tasks.find(item => item.id === task.taskId)
  // An old task can fall out of the recent list as soon as it finishes.
  const inSnapshot = latest ? personTaskExecuting(latest) : snapshot?.active_tasks ? false : task.running
  const other = otherBotActivity.byOwner.get(task.sessionId)
  const remote = other?.get(task.taskId)
  const running = other ? !!remote?.running : card ? personExecutionRunning(card.state) : inSnapshot
  // A return card points at a specific run. A task pinned from a list follows
  // the latest execution, which may change Agent after a handoff.
  const currentAvatar = remote?.avatar ?? (latest && personTaskIdentity(latest, snapshot?.settings.agents).avatar)
    ?? agentRuntimeAvatar(card?.agent)
  const avatar = task.executionId ? task.avatar ?? currentAvatar : currentAvatar ?? task.avatar
  return { ...task, avatar, running, title: remote?.title || card?.title || latest?.title || task.title,
    botName: bot?.title || snapshot?.session?.title || task.botName || t('person.title') }
}))
function removeShortcut(taskId: string) {
  if (taskPanelMode.value === 'minimized' && chatTaskId.value === taskId) taskPanelMode.value = 'closed'
  taskDock.remove(taskId)
}
function openShortcut(task: DockedTask) {
  if (!canUseDock.value || !showTaskChat(task.taskId, task.executionId)) return
  // As with history cards, the current Bot's recent tasks may not include this one.
  taskSelections.value[selectedSessionId.value].outsideSnapshot = true
}
const toolsSession = computed(() => switchingConversation.value ? null
  : taskPanelOpen.value ? taskChatRef.value?.session : data.value?.session)
function submitTools(text: string, attachments?: Attachment[]) {
  if (!toolsSession.value) return Promise.resolve(false)
  return taskPanelOpen.value ? taskChatRef.value?.send(text, attachments) ?? Promise.resolve(false) : sendMessage(text, attachments)
}
function attachToolFile(file: File) {
  if (!toolsSession.value) return
  if (taskPanelOpen.value) taskChatRef.value?.addFiles([file])
  else chatInputRef.value?.addFiles([file])
}
function selectTask(taskId: string, executionId?: string) {
  if (!taskId || switchingConversation.value) return
  if (data.value?.session?.id === selectedSessionId.value) {
    const tasks = [...(data.value.active_tasks || []), ...data.value.tasks]
      .filter(task => task.session_id === selectedSessionId.value)
    const task = tasks.find(task => task.id === taskId)
    if (!taskWithExecution(tasks) || (task && !task.execution_id && !executionId)) return
  }
  showTaskChat(taskId,executionId)
}
function showTaskChat(taskId:string,executionId?:string,flowId?:string) {
  if (!taskId || switchingConversation.value || !canChangeContext()) return false
  showPanel.value = false
  taskSelections.value[selectedSessionId.value] = { taskId, executionId, flowId }
  taskPanelMode.value = 'open'
  return true
}
function openCollaborationTask(taskId:string,executionId?:string) {
  // Related worker tasks may belong to a participating Bot. Task APIs still enforce ownership.
  if (conversationFlow.value && showTaskChat(taskId,executionId,conversationFlow.value.id)) conversationFlow.value=null
}
const agentSelector = ref<InstanceType<typeof PersonAgentSelector> | null>(null)
const taskCreationDisabled = computed(() => !!draftAgentId.value || switchingConversation.value || pending.value || settingsWrites.value > 0)
const addMenuOptions = computed(() => [
  { key: 'task', label: t('kanban.createTask'), disabled: taskCreationDisabled.value, icon: () => h(SessionTaskIcon) },
  { key: 'media', label: t('person.addMedia'), icon: () => h('svg', {
    width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'aria-hidden': true,
  }, [h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }), h('circle', { cx: 9, cy: 9, r: 2 }), h('path', { d: 'm4 19 5-5 3 3 5-6 4 5' })]) },
])
function handleAddAction(key: string | number, pickFiles: () => void) {
  if (key === 'media') return pickFiles()
  if (key !== 'task' || taskCreationDisabled.value || !checkExecutionAgent()) return
  if (currentAgentId.value) openTaskDraft(currentAgentId.value)
  else agentSelector.value?.chooseForTask()
}
function openTaskDraft(agentId: string) {
  const id = selectedSessionId.value
  if (!id || taskCreationDisabled.value || data.value?.session?.id !== id || !canChangeContext()) return
  if (!availableAgents.value.some(agent => agent.id === agentId)) return
  showPanel.value = false
  taskSelections.value[id] = { taskId: null, draftAgentId: agentId }
  taskPanelMode.value = 'open'
}
async function openTaskCard(task: PersonTaskCard) {
  if (task.session_id !== selectedSessionId.value && (!isSplit.value || !await split.activate(task.session_id))) return
  if (task.session_id !== selectedSessionId.value || !showTaskChat(task.id)) return
  // A history card can outlive the snapshot's 100 most recent tasks.
  taskSelections.value[task.session_id].outsideSnapshot = true
}
function manualTaskCreated(task: PersonTask, card?: PersonTimelineItem) {
  const session = chatStore.sessions.find(item => item.id === task.session_id)
  if (session && card) applyCreatedTaskCard(session, card)
  if (!taskPanelOpen.value || !draftAgentId.value || selectedSessionId.value !== task.session_id) return
  chatTaskId.value = task.id
  // A snapshot requested before the first message cannot contain the new task.
  snapshotSequence++
  void refresh()
}
function openTask(task: PersonTask) { selectTask(task.id) }
async function closeTaskChat(restoreFocus: boolean) {
  if (!canChangeContext()) return
  if (draftAgentId.value) delete taskSelections.value[selectedSessionId.value]
  taskPanelMode.value = 'closed'
  void refresh()
  if (!restoreFocus) return
  await nextTick()
  if (!taskPanelOpen.value && !toolsOpen.value && !showPanel.value && !isNewConversation.value) chatInputRef.value?.focusComposer()
}
provide(personTaskNavigation, selectTask)
const showModelPicker = ref(false)
const modelsLoading = ref(false)
const modelTrigger = ref<HTMLElement | null>(null)
const modelGroups = ref<PersonModelGroup[]>([])
const settingsWrites = ref(0)
let settingsChain = Promise.resolve()
const optimisticEffort = ref<string | null>(null)
const optimisticAgentId = ref<string | null | undefined>(undefined)
const { drawerWidth } = useTaskDrawerLayout()
let bootstrapping = true
let snapshotRequest: { sequence: number; sessionId: string; controller: AbortController } | null = null
let refreshAgain = false
let deletingConversations = false
let disposed = false
let snapshotSequence = 0
const lifetime = new AbortController()
const busy = computed(() => chatStore.isRunActive)
const draftDefaults = computed(() => newConversationDefaults.value ?? (data.value?.session ? null : data.value))
const currentModel = computed(() => isNewConversation.value ? newConversationModel.value ?? draftDefaults.value?.settings.model : data.value?.settings.model)
const draftConfig = computed(() => ({ ...currentModel.value, agent: 'ekko-agent' }))
const draftReasoningEfforts = computed(() => newConversationModel.value
  ? modelReasoningEfforts(pickerGroups.value, pickerProvider.value, newConversationModel.value.model)
  : draftDefaults.value?.reasoning_efforts ?? [])
const needsAgentSetup = computed(() => !(isNewConversation.value ? draftDefaults.value : data.value)?.settings.agents.length)
function checkExecutionAgent() {
  if (!needsAgentSetup.value) return true
  showAgentSetup.value = true
  return false
}
async function sendMessage(text: string, attachments?: Attachment[]) {
  if (chatStore.activeSessionId !== selectedSessionId.value || data.value?.session?.id !== selectedSessionId.value || !checkExecutionAgent()) return false
  await chatStore.sendMessage(text, attachments)
  return true
}
function configureAgents() {
  showAgentSetup.value = false
  openPanel('agents')
}
const modelKey = (profile: string, provider: string) => JSON.stringify([profile, provider])
const pickerProvider = computed(() => currentModel.value ? modelKey(currentModel.value.profile, currentModel.value.provider) : '')
const pickerGroups = computed<AvailableModelGroup[]>(() => modelGroups.value.map(group => ({
  ...group, provider: modelKey(group.profile, group.provider),
  label: new Set(modelGroups.value.map(item => item.profile)).size > 1 ? `${group.label} · ${group.profile}` : group.label,
  base_url: '', api_key: '',
})))
function displayModel(model: string, provider: string) {
  return pickerGroups.value.find(group => group.provider === provider)?.model_meta?.[model]?.alias || model
}
const modelLabel = computed(() => currentModel.value ? displayModel(currentModel.value.model, pickerProvider.value) : t('models.selectModel'))
const reasoningEffort = computed(() => isNewConversation.value ? newConversationEffort.value : optimisticEffort.value ?? data.value?.settings.reasoningEffort ?? '')
const availableAgents = computed(() => (isNewConversation.value ? draftDefaults.value : data.value)?.settings.agents ?? [])
const currentAgentId = computed<string | null>(() => {
  const raw = isNewConversation.value
    ? newConversationAgentId.value
    : optimisticAgentId.value !== undefined
      ? optimisticAgentId.value
      : data.value?.settings.defaultAgentId ?? null
  return raw && availableAgents.value.some(agent => agent.id === raw) ? raw : null
})
function openPanel(name: string) { requestedFlow.value=null; tab.value = name; showPanel.value = true; void refresh() }
async function openActivityFlow(flow: PersonFlow) {
  openPanel('flows')
  const request = ++flowFocusSequence
  requestedFlow.value={ flow,request }
  try {
    const result = await personRequest<{ flows: PersonFlow[] }>('/flows/query',{ flow_id:flow.id },'POST',lifetime.signal)
    if (!disposed && requestedFlow.value?.request === request && result.flows[0]) requestedFlow.value={ flow:result.flows[0],request }
  } catch (e) { if (!disposed && requestedFlow.value?.request === request) error.value=String(e) }
}
async function refresh() {
  if (disposed) return
  // Deletion broadcasts before its HTTP response; wait until the route is updated.
  const sequence = snapshotSequence
  const sessionId = selectedSessionId.value
  if (deletingConversations || (snapshotRequest?.sequence === sequence && snapshotRequest.sessionId === sessionId)) {
    refreshAgain = true; return
  }
  snapshotRequest?.controller.abort()
  const request = { sequence, sessionId, controller: new AbortController() }
  snapshotRequest = request; refreshAgain = false
  const isCurrent = () => !disposed && snapshotRequest === request && sequence === snapshotSequence && sessionId === selectedSessionId.value
  try {
    const next = await personRequest<PersonSnapshot>(`?include_flows=false${sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : ''}`, undefined, 'GET', request.controller.signal)
    if (!isCurrent()) return
    if (taskPanelOpen.value && !draftAgentId.value && next.session?.id === sessionId && !taskSelections.value[sessionId]?.flowId && !taskSelections.value[sessionId]?.outsideSnapshot) {
      // A pending/failed/stale read is not evidence that this Bot has no tasks.
      // Only a successful snapshot for the selected Bot can close the UI panel.
      const tasks = [...(next.active_tasks || []), ...next.tasks].filter(task => task.session_id === sessionId)
      const availableTask = taskWithExecution(tasks)
      if (!availableTask) {
        taskPanelMode.value = 'closed'
        delete taskSelections.value[sessionId]
      } else if (!tasks.some(task => task.id === taskSelections.value[sessionId]?.taskId && task.execution_id)) {
        taskSelections.value[sessionId] = { taskId: availableTask.id }
      }
    }
    data.value = next
    syncSession(next)
    if (next.session && (chatStore.activeSessionId !== next.session.id || (typeof route.query.message === 'string' && chatStore.focusMessageId !== route.query.message))) void chatStore.switchSession(next.session.id, typeof route.query.message === 'string' ? route.query.message : null).catch(e => { if (!disposed && sequence === snapshotSequence && sessionId === selectedSessionId.value) error.value = String(e) })
    else if (!next.session && chatStore.activeSessionId?.startsWith('person-main-')) chatStore.clearActiveSession()
  } catch (e) {
    if (!isCurrent()) return
    if ((e as { status?: number }).status === 404 && sessionId) {
      error.value = ''
      chatStore.forgetSession(sessionId)
      await router.replace({ name: 'hermes.person' })
    } else error.value = String(e)
  } finally {
    if (snapshotRequest === request) {
      snapshotRequest = null
      if (refreshAgain && !disposed && !deletingConversations) void refresh()
    }
  }
}
function flowAction(flow: PersonFlow, action: 'stop' | 'resume') {
  return act(() => personRequest('/flows/apply', { action, flow_id: flow.id, expected_revision: flow.revision, idempotency_key: clientUuid() }))
}
function openFlowResult(sessionId: string, messageId: number) {
  showPanel.value = false
  return router.push({ name: 'hermes.person', query: { session: sessionId, message: String(messageId) } })
}
function openFlowConversation(sessionId: string) {
  showPanel.value = false
  return router.push({ name:'hermes.person',query:{ session:sessionId } })
}
function openFlowTask(taskId: string) { showPanel.value = false; selectTask(taskId) }
async function act(work: () => Promise<unknown>) {
  if (pending.value) return false
  pending.value = true; error.value = ''
  try { await work(); await refresh(); return true } catch (e) { if (!disposed) error.value = String(e); return false } finally { pending.value = false }
}
function syncSession(snapshot: PersonSnapshot) {
  if (!snapshot.session) return
  const session = chatStore.ensureSessionLoaded(snapshot.session)
  if (chatStore.activeSessionId === session.id) chatStore.activeSession = session
}
function folderName(path: string) { return path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || path }
function openWorkspace() {
  workspaceValue.value = isNewConversation.value ? newConversationWorkspace.value || '' : data.value?.settings.workspace || ''
  showWorkspace.value = true
  void workspaceDirectories.init().catch(e => { error.value = String(e) })
}
async function saveWorkspace() {
  const workspace = workspaceValue.value?.trim() || ''
  if (isNewConversation.value) {
    newConversationWorkspace.value = workspace
    showWorkspace.value = false
    return true
  }
  if (!await saveSettings({ workspace })) return false
  await refresh()
  showWorkspace.value = false
  return true
}
async function clearHistory() {
  if (!data.value?.can_clear || busy.value || pending.value || settingsWrites.value) return false
  pending.value = true; error.value = ''
  try {
    await personRequest('/clear', { session_id: selectedSessionId.value, expected_history_revision: data.value.history_revision })
    const next = await personRequest<PersonSnapshot>(selectedSessionId.value ? `?session_id=${encodeURIComponent(selectedSessionId.value)}` : '', undefined, 'GET', lifetime.signal)
    if (disposed) return true
    snapshotSequence++; data.value = next; syncSession(next)
    taskDock.removeSessions(new Set([selectedSessionId.value]))
    if (taskPanelMode.value === 'minimized') taskPanelMode.value = 'closed'
    showPanel.value = false; chatTaskId.value = null; showClearConfirm.value = false
    if (next.session) await chatStore.switchSession(next.session.id)
    message.success(t('person.cleared'))
    return true
  } catch (e) { if (!disposed) { error.value = String(e); await refresh() }; return false }
  finally { pending.value = false }
}
async function openModels(event: MouseEvent) {
  modelTrigger.value = event.currentTarget as HTMLElement
  showModelPicker.value = true
  modelsLoading.value = true
  try { modelGroups.value = (await personRequest<{ groups: PersonModelGroup[] }>('/models', undefined, 'GET', lifetime.signal)).groups }
  catch (e) { if (!disposed) error.value = String(e) }
  finally { modelsLoading.value = false }
}
function saveSettings(patch: Record<string, unknown>) {
  const snapshot = isNewConversation.value ? draftDefaults.value : data.value
  const sessionId = isNewConversation.value ? undefined : snapshot?.session?.id
  if (!snapshot) return Promise.resolve(false)
  let revision = snapshot.revision
  let saved = false
  settingsWrites.value++
  error.value = ''
  settingsChain = settingsChain.then(async () => {
    if (disposed) return
    revision = (sessionId ? data.value : draftDefaults.value)?.revision ?? revision
    const result = await personRequest<Pick<PersonSnapshot, 'settings' | 'revision' | 'inherits_global_model' | 'reasoning_efforts' | 'compression' | 'contextTokens'>>('/settings', { ...patch, session_id: sessionId, expected_revision: revision }, 'PUT', lifetime.signal)
    saved = true
    if (!disposed && !sessionId) {
      newConversationDefaults.value = { ...snapshot, ...result }
      await refresh()
    } else if (!disposed && data.value && data.value.session?.id === sessionId && selectedSessionId.value === sessionId) {
      snapshotSequence++
      const model = result.settings.model
      data.value = { ...data.value, ...result, session: data.value.session ? { ...data.value.session,
        model: model?.model || '', provider: model?.provider || '', profile: model?.profile || data.value.session.profile,
        reasoning_effort: result.settings.reasoningEffort } : null }
      syncSession(data.value)
    } else if (!disposed) await refresh()
  }).catch(async e => {
    if (!disposed) {
      if ((e as { code?: string }).code === 'PERSON_NATIVE_MODEL_TIMEOUT') {
        error.value = t('codingAgents.nativeModelsFailed')
        return // No write occurred. Keep the draft open for refresh and retry.
      }
      error.value = String(e)
      if (!sessionId) newConversationDefaults.value = await personRequest<PersonSnapshot>('', undefined, 'GET', lifetime.signal).catch(() => newConversationDefaults.value)
      await refresh()
    }
  })
    .finally(() => { settingsWrites.value--; if (!settingsWrites.value) { optimisticEffort.value = null; optimisticAgentId.value = undefined } })
  return settingsChain.then(() => saved)
}
const modelProtocol = useModelProtocolSelection(applyModel, computed(() => modelsLoading.value || settingsWrites.value > 0 || busy.value || creating.value))
const { show: showModelProtocol, apiMode: selectedModelApiMode } = modelProtocol
watch(showModelPicker, value => { if (!value) modelProtocol.cancel() })
function selectModel(selection: { provider: string; model: string; apiMode?: ProviderApiMode }) {
  const group = modelGroups.value.find(group => modelKey(group.profile, group.provider) === selection.provider)
  if (!group) return
  if (isAuthModelProvider(group.provider)) { applyModel(selection); return }
  modelProtocol.select(selection, currentModel.value ? { ...currentModel.value, provider: pickerProvider.value } : undefined, !!group.api_mode_by_model)
}
function applyModel(selection: { provider: string; model: string; apiMode?: ProviderApiMode }) {
  const group = modelGroups.value.find(group => modelKey(group.profile, group.provider) === selection.provider)
  if (!group) return
  const model = { profile: group.profile, provider: group.provider, model: selection.model, apiMode: selection.apiMode }
  if (isNewConversation.value) {
    newConversationModel.value = model
    if (!draftReasoningEfforts.value.includes(newConversationEffort.value)) newConversationEffort.value = ''
  } else void saveSettings({ model })
  showModelPicker.value = false
}
function selectEffort(value: string) {
  if (isNewConversation.value) newConversationEffort.value = value
  else { optimisticEffort.value = value; void saveSettings({ reasoning_effort: value }) }
}
function selectDefaultAgent(agentId: string | null) {
  if (isNewConversation.value) newConversationAgentId.value = agentId
  else { optimisticAgentId.value = agentId; void saveSettings({ default_agent_id: agentId }) }
}
function memoryForget(memory: PersonMemory) { return act(() => personRequest('/memory', { session_id: selectedSessionId.value, id: memory.id, expected_revision: memory.revision, forget: true })) }
function scheduleAction(schedule: PersonSchedule, action: string) { return act(() => personRequest('/schedules/apply', { schedule_id: schedule.id, action, expected_revision: schedule.revision, idempotency_key: clientUuid() })) }
function saveSchedule(input: Record<string, unknown>) { return act(() => personRequest('/schedules/apply', input)) }

watch(busy, (running, wasRunning) => { if (wasRunning && !running) void refresh() })
watch(selectedSessionId, (id, previous) => {
  const wasDraft = taskSelections.value[previous]?.draftAgentId
  if (isSplit.value || wasDraft || taskPanelMode.value === 'minimized') taskPanelMode.value = 'closed'
  if (wasDraft) delete taskSelections.value[previous]
  showClearConfirm.value = false
  requestedFlow.value=null
  optimisticEffort.value = null; optimisticAgentId.value = undefined; showModelPicker.value = false; showAgentSetup.value = false
  if (!id) resetConversationDraft()
})
const stopPersonUpdates = onPersonUpdated(() => {
  void loadConversations().catch(() => {})
  void refresh()
  otherBotActivity.refresh()
})
function resumeSelectedConversation() {
  const sessionId = selectedSessionId.value
  const focus = typeof route.query.message === 'string' ? route.query.message : null
  const cached = isSplit.value && data.value?.session?.id === sessionId
    ? data.value.session : conversations.value.find(session => session.id === sessionId)
  if (!cached || (chatStore.activeSessionId === sessionId && chatStore.focusMessageId === focus)) return
  const sequence = snapshotSequence
  chatStore.ensureSessionLoaded(cached)
  void chatStore.switchSession(sessionId, focus, split.reuseSession(sessionId))
    .catch(e => { if (!disposed && sequence === snapshotSequence) error.value = String(e) })
}
watch([selectedSessionId, () => route.query.message], async () => {
  if (bootstrapping) return
  snapshotSequence++
  showPanel.value = false
  // Keep the shared message list and composer mounted, as ordinary chat does.
  resumeSelectedConversation()
  await refresh()
})
onMounted(async () => {
  void fetchAgentAvailabilitySnapshot().catch(() => {})
  try {
    chatStore.setRuntimeMode('default')
    await Promise.all([settingsStore.fetchSettings(), loadConversations().then(async () => {
      if (disposed) return
      const restored = !isMobile.value && await split.restore()
      if (disposed) return
      if (!selectedSessionId.value && conversations.value.length) await router.replace({ name: 'hermes.person', query: { session: conversations.value[0].id } })
      await nextTick()
      if (disposed) return
      bootstrapping = false
      resumeSelectedConversation()
      if (!restored) await refresh()
    })])
  } catch (e) { if (!disposed) error.value = String(e) }
  finally { bootstrapping = false; if (!disposed) initializing.value = false }
})
onBeforeUnmount(() => { stopPersonUpdates(); disposed = true; personDeployment?.cancel(); snapshotRequest?.controller.abort(); lifetime.abort() })
</script>

<template>
  <div ref="personLayout" class="person-layout">
    <SessionListSidebar class="person-sidebar" :expanded="showSessions" :aria-label="t('person.conversations')">
      <template #header>
        <PageSidebarNav active="person" :primary-label="t('person.newConversation')" @primary="openCreateConversation">
          <template #actions>
            <ListActionsMenu :label="t('chat.sessionListActions')" :batch-mode="batchMode" :batch-disabled="pending || !conversations.length"
              :extra-options="[{ key: 'create-project', label: t('person.projectCreate'), disabled: pending }]"
              @batch="toggleBatchMode" @action="selectListAction" />
            <button v-if="isMobile" class="session-close-btn" type="button" :aria-label="t('common.close')" @click="showSessions = false">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12" /></svg>
            </button>
          </template>
        </PageSidebarNav>
        <SessionSelectionToolbar v-if="batchMode" v-model:show-confirm="showBatchDeleteConfirm" :selected-count="selectedConversationIds.size" :can-select-all="conversations.length > 0" :deleting="pending"
          @select-all="selectAllConversations" @delete="deleteSelectedConversations" @cancel="toggleBatchMode" />
      </template>
      <template #default>
        <template v-for="group in projectGroups" :key="group.id">
          <div class="person-project-row" @contextmenu="openProjectContextMenu($event, group)">
            <button type="button" class="person-project-heading" :aria-expanded="!collapsedProjects[group.id]" @click="toggleProject(group.id)">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="project-chevron" :class="{ collapsed: collapsedProjects[group.id] }" aria-hidden="true">
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <span class="person-project-label">{{ group.label }}</span>
            </button>
            <button
              v-if="group.id"
              type="button"
              class="person-project-menu-button"
              :aria-label="t('chat.more')"
              :title="t('chat.more')"
              @click="openProjectMenuButton($event, group)"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.6" />
                <circle cx="12" cy="12" r="1.6" />
                <circle cx="19" cy="12" r="1.6" />
              </svg>
            </button>
          </div>
          <template v-if="!collapsedProjects[group.id]">
            <SessionListItem v-for="session in group.sessions" :key="session.id" :session="session" :active="session.id === selectedSessionId" :pinned="Boolean(session.isPinned)" :can-delete="!isMobile" :delete-disabled="pending"
                :draggable="canSplit" :class="{ 'session-pane-open': openIds.has(session.id) }"
                @dragstart="split.startDrag($event, session.id)" @dragend="split.endDrag"
                :selectable="batchMode" :selected="selectedConversationIds.has(session.id)" @toggle-select="toggleConversationSelection(session.id)"
                single-line :show-profile="false" :show-time="false" :streaming="isBotWorking(session.id)"
                :completed-unread="sessionStates.isUnread(session.id)" :to="router.resolve({ name: 'hermes.person', query: { session: session.id } }).href"
                :delete-confirm-text="t('person.deleteConversationConfirm')" @select="selectConversation(session.id)" @delete="deleteConversation(session.id)" @contextmenu="openConversationMenu($event, session.id)" />
          </template>
        </template>
        <NButton v-if="nextOffset !== null" quaternary block @click="loadConversations(nextOffset!)">{{ t('person.older') }}</NButton>
      </template>
    </SessionListSidebar>
  <PageLoading :show="initializing || (!isNewConversation && chatStore.isLoadingMessages)" :inert="switchingConversation || undefined" initial-only class="person-view"
    data-agent-deployment-surface :data-agent-deployment-session="selectedSessionId"
    :data-agent-deployment-active="!isNewConversation && !!selectedSessionId"
    :data-agent-deployment-status-session="selectedSessionId"
    :data-agent-deployment-status="chatStore.isLoadingMessages || chatStore.activeSessionId !== selectedSessionId ? 'pending' : chatStore.isRunActive ? 'working' : 'settled'">
    <PageHeader>
      <header class="person-header">
        <div class="header-left">
          <HeaderSidebarToggle class="header-sidebar-toggle" :expanded="showSessions" @toggle="showSessions = !showSessions" />
          <span class="person-title" :title="selectedTitle">{{ selectedTitle }}</span>
        </div>
        <div v-if="!isNewConversation" class="person-header-actions">
          <NTooltip v-if="isSplit" trigger="hover">
            <template #trigger>
              <NButton quaternary circle size="small" :disabled="!custom" :aria-label="t('person.tilePanes')" @click="custom = null">
                <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="2" width="16" height="16" rx="2" /><path d="M2 10h16M10 2v16" /></svg>
              </NButton>
            </template>
            {{ t('person.tilePanes') }}
          </NTooltip>
          <NTooltip trigger="hover">
            <template #trigger><NButton quaternary circle size="small" :disabled="busy || pending || settingsWrites > 0" :aria-label="t('chat.workspace')" :aria-expanded="showWorkspace" @click="openWorkspace"><FolderIcon /></NButton></template>
            {{ data?.settings.workspace || t('chat.workspace') }}
          </NTooltip>
          <PersonWorkspaceFiles ref="toolsRef" v-model:show="toolsOpen" panel-target="#person-tools-target" :split="isSplit && !isMobile" :reserved-width="taskPanelOpen ? taskChatRef?.panelWidth || 0 : 0"
            :session-id="toolsSession?.id" :workspace="toolsSession?.workspace" :submit="submitTools"
            :active="data?.session?.id === selectedSessionId" @attach="attachToolFile" />
          <NPopconfirm v-model:show="showClearConfirm" :positive-text="t('common.confirm')" :negative-text="t('common.cancel')" :positive-button-props="{ loading: pending }" :disabled="!data?.can_clear || busy || pending || settingsWrites > 0" @positive-click="clearHistory">
            <template #trigger>
              <NTooltip trigger="hover">
                <template #trigger><NButton quaternary circle size="small" :aria-label="t('person.clearHistoryTasks')" :disabled="!data?.can_clear || busy || pending || settingsWrites > 0"><BroomIcon /></NButton></template>
                {{ data?.can_clear && !busy ? t('person.clearHistoryTasks') : t('person.clearHistoryTasksBusy') }}
              </NTooltip>
            </template>
            {{ t('person.clearHistoryTasksConfirm') }}
          </NPopconfirm>
          <NTooltip trigger="hover">
            <template #trigger><NButton quaternary circle size="small" :aria-label="t('person.settings')" :aria-expanded="showPanel" @click="openPanel('general')"><PersonPanelIcon name="settings" :size="17" /></NButton></template>
            {{ t('person.settings') }}
          </NTooltip>
        </div>
      </header>
    </PageHeader>
    <NAlert v-if="error" class="person-alert" type="error" closable @close="error = ''">{{ error }}</NAlert>
    <template v-if="data">
      <NewChatPage v-if="isNewConversation" :title="t('person.newConversation')" :subtitle="t('person.welcome')">
        <template #cards>
          <PersonBotPicker :value="newConversationBot" :disabled="draftLocked" @update:value="selectDraftBot" />
        </template>
        <div class="bot-draft-row" data-theme-surface="input">
          <label class="draft-field person-new-name-input" for="person-conversation-name">
            <span class="draft-caption">{{ t('person.draftName') }}</span>
            <input id="person-conversation-name" v-model="newConversationName" class="draft-name-input" type="text"
              maxlength="100" :disabled="draftLocked" :placeholder="t('person.botNamePlaceholder')" :aria-label="t('person.botName')"
              :aria-invalid="duplicateBotName" :aria-describedby="duplicateBotName ? 'person-bot-name-error' : undefined" />
          </label>
          <PersonProjectPicker :key="draftGeneration" v-model:value="draftProjectId" :projects="draftProjects" :disabled="draftLocked" @editing="editingProject = $event" />
          <button type="button" class="draft-field draft-action draft-workspace" :disabled="draftLocked" :aria-label="t('chat.workspace')"
            :title="newConversationWorkspace || t('person.newWorkspaceHint')" :aria-expanded="showWorkspace" @click="openWorkspace">
            <span class="draft-caption">{{ t('chat.workspace') }}</span>
            <span class="draft-value"><span class="draft-text">{{ newConversationWorkspace ? folderName(newConversationWorkspace) : t('chat.workspaceDefault') }}</span><FolderIcon /></span>
          </button>
        </div>
        <div v-if="duplicateBotName" id="person-bot-name-error" class="person-name-error" role="alert">{{ t('person.botNameExists') }}</div>
        <ChatInput draft hide-settings managed-reasoning-effort :persist-draft="false" :draft-config="draftConfig"
          :send-disabled="editingProject || !newConversationName.trim() || !currentModel || creating || settingsWrites > 0" :submit="createDraftConversation"
          :model-label="modelLabel" :model-disabled="draftLocked" :model-expanded="showModelPicker"
          :reasoning-effort="reasoningEffort" :reasoning-effort-disabled="draftLocked || !currentModel"
          :scoped-reasoning-efforts="draftReasoningEfforts" :default-effort-label="t('person.defaultEffort')"
          @update:reasoning-effort="selectEffort" @model-click="openModels">
          <template #after-attach>
            <PersonAgentSelector :agents="availableAgents" :model-value="currentAgentId" :disabled="draftLocked" :mobile="isMobile"
              @update:model-value="selectDefaultAgent" @configure="configureAgents" />
          </template>
        </ChatInput>
      </NewChatPage>
      <NModal v-model:show="showWorkspace" preset="dialog" :title="t('chat.setWorkspaceTitle')" :positive-text="t('common.ok')" :negative-text="t('common.cancel')"
        :positive-button-props="{ loading: settingsWrites > 0, disabled: isNewConversation ? draftLocked : !workspaceValue?.trim() || busy || pending }" style="width: var(--studio-workspace-picker-width)" @positive-click="saveWorkspace">
        <p>{{ t(isNewConversation ? 'person.newWorkspaceHint' : 'person.workspaceHint') }}</p>
        <div v-if="defaultWorkspaces.length" class="person-workspace-shortcuts">
          <NButton v-for="path in defaultWorkspaces" :key="path" size="tiny" :title="path" @click="workspaceValue = path">{{ folderName(path) }}</NButton>
        </div>
        <FolderPicker v-model="workspaceValue" show-favorite :favorite="!!workspaceValue && workspaceDirectories.isDefaultWorkspace(workspaceValue)" :favorite-disabled="!workspaceValue"
          @toggle-favorite="workspaceValue && workspaceDirectories.toggleDefaultWorkspace(workspaceValue).catch(e => { error = String(e) })" />
        <div v-if="recentWorkspaces.length" class="person-workspace-shortcuts">
          <NButton v-for="entry in recentWorkspaces" :key="entry.path" size="tiny" :title="entry.path" @click="workspaceValue = entry.path">{{ folderName(entry.path) }}</NButton>
        </div>
      </NModal>
      <div v-if="!isNewConversation" ref="chatLayout" class="person-chat-layout" :class="{ 'person-chat-split': isSplit }"
        @dragover.capture="split.dragOver" @dragleave="split.dragLeave" @drop.capture="split.drop">
        <div class="person-chat-main" :inert="isMobile && (taskPanelOpen || toolsOpen) || undefined">
          <div ref="grid" class="person-panes"
            :style="{ '--person-task-overlay-width': !isMobile && !isSplit ? `${panelOffset}px` : '0px' }">
            <PersonChatPane v-for="pane in panes" v-show="isSplit || pane.id === selectedSessionId"
              :key="pane.key" :style="tiles.tileStyle(pane.id)"
              :data-drop="preview?.id === pane.id ? preview.zone : undefined"
              @preview-move="tiles.hover($event, pane.id)" @end-move="tiles.endMove(pane.id, $event)"
              :session-id="pane.id" :snapshot="pane.snapshot" :active="pane.id === selectedSessionId" :split="isSplit"
              :project-name="splitProjectNames.get(pane.id)"
              :initializing="initializing" :working="isBotWorking(pane.id)" :background-count="sessionStates.backgroundCount(pane.id)"
              @activate="activatePane(pane.id, $event)" @close="split.removePanes(new Set([pane.id]))"
              @focus-composer="focusComposer(pane.id)" @refresh="refresh" @open-task="openTask" @open-task-card="openTaskCard"
              @open-flow="openActivityFlow" @open-collaboration="conversationFlow = $event" />
            <div v-for="(divider, index) in isSplit ? layout.dividers : []" :key="index" class="pane-divider"
              role="separator" tabindex="0" :aria-label="t('person.resizePanes')"
              :aria-orientation="divider.branch.axis === 'x' ? 'vertical' : 'horizontal'"
              :aria-valuenow="Math.round(divider.branch.ratio * 100)" :style="tiles.dividerStyle(divider)"
              @pointerdown.left.prevent="($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)"
              @pointermove="tiles.dragDivider($event, divider)" @keydown="tiles.nudge($event, divider)" />
            <PersonTaskDock v-if="!isMobile && dockedTasks.length" :tasks="dockedTasks" :offset="panelOffset"
              :disabled="!canUseDock" @open="openShortcut" @remove="removeShortcut" />
          </div>
          <div v-if="data.session" class="person-compose">
            <button v-if="!currentModel" type="button" class="person-model-hint" @click="openModels">{{ t('person.defaultUnavailable') }}</button>
            <ChatInput ref="chatInputRef" session-drafts :add-menu-options="addMenuOptions" @add-action="handleAddAction"
              :recipient-label="isSplit ? t('person.sendTo', { name: selectedTitle }) : undefined"
              hide-settings managed-reasoning-effort :send-disabled="!currentModel || pending || settingsWrites > 0" :submit="sendMessage"
              :model-label="modelLabel" :model-disabled="busy || settingsWrites > 0" :model-expanded="showModelPicker"
              :reasoning-effort="reasoningEffort" :reasoning-effort-disabled="busy || !currentModel"
              :default-effort-label="t('person.defaultEffort')"
              :scoped-reasoning-efforts="data.reasoning_efforts" @update:reasoning-effort="selectEffort" @model-click="openModels">
              <template #after-attach>
                <PersonAgentSelector ref="agentSelector" :key="selectedSessionId" @task-agent="openTaskDraft"
                  :agents="availableAgents" :model-value="currentAgentId" :disabled="busy || pending || settingsWrites > 0" :mobile="isMobile"
                  @update:model-value="selectDefaultAgent" @configure="configureAgents" />
              </template>
            </ChatInput>
          </div>
        </div>
        <div v-if="draggingOver || openingBot" class="person-drop" role="status">
          <span data-theme-surface="card">{{ openingBot ? t('common.loading') : t(openIds.has(dragging) || dragging === selectedSessionId ? 'person.focusPane' : 'person.dropPane') }}</span>
        </div>
        <Teleport to="body">
          <div v-if="taskDropZone" class="person-drop person-task-drop" :class="{ 'task-drag-over': taskDragOver }"
            :style="taskDropZone" role="status" @dragover="taskDock.dragOver" @dragleave="taskDragOver = false" @drop="taskDock.drop">
            <span data-theme-surface="card">{{ t('person.dropTask') }}</span>
          </div>
        </Teleport>
      <PersonTaskChat v-if="taskPanelMode !== 'closed'" ref="taskChatRef" :minimized="taskPanelMode === 'minimized'" :inert="isMobile && toolsOpen || undefined"
        :offset-end="toolsOpen ? toolsRef?.panelWidth || 0 : 0" :offset-animated="!toolsRef?.resizing"
        :draft-agent-id="draftAgentId" @created="manualTaskCreated"
        :loading="switchingConversation" :can-close="canChangeContext" :agents="data.settings.agents" :execution-id="chatExecutionId" :task-id="chatTaskId" :main-session-id="selectedSessionId" @close="closeTaskChat" />
      <div id="person-tools-target" class="person-tools-host" />
      </div>
      <NModal v-model:show="showAgentSetup" preset="dialog" :title="t('person.agentSetupTitle')" :aria-label="t('person.agentSetupTitle')"
        :positive-text="t('person.configureAgents')" :negative-text="t('common.cancel')"
        :closable="true" :close-on-esc="true" @positive-click="configureAgents">
        {{ t('person.agentSetupHint') }}
      </NModal>
      <ModelCascader v-model:show="showModelPicker" :groups="pickerGroups" :custom-models="{}" :display-name="displayModel"
        :provider="pickerProvider" :model="currentModel?.model" :loading="modelsLoading || settingsWrites > 0" :trigger-element="modelTrigger"
        :close-on-select="false" :title="t('chat.setModelTitle')" @select="selectModel">
      </ModelCascader>
      <ModelProtocolModal v-model:show="showModelProtocol" v-model:value="selectedModelApiMode"
        @confirm="modelProtocol.confirm" @cancel="modelProtocol.cancel" />
      <NDrawer v-model:show="showPanel" :width="drawerWidth" placement="right" :close-on-esc="true" class="person-workspace-drawer" @after-enter="flowsPanelRef?.revealFocus()">
        <NDrawerContent :title="t('person.settings')" closable :native-scrollbar="false" :body-content-style="{ padding: '0' }">
          <div class="person-workspace">
            <NAlert v-if="error && !['general', 'agents'].includes(tab)" class="workspace-error" type="error" closable @close="error = ''">{{ error }}</NAlert>
            <NTabs v-model:value="tab" type="line" size="large" animated>
              <NTabPane name="general" display-directive="show:lazy" :tab-props="{ role: 'tab', 'aria-selected': tab === 'general' }">
                <template #tab><span class="workspace-tab"><PersonPanelIcon name="settings" :size="17" />{{ t('person.generalSettings') }}</span></template>
                <PersonGeneralSettings :settings="data.settings" :compression="data.compression" :context-tokens="data.contextTokens" :model-label="modelLabel" :save-error="error" :saving="settingsWrites > 0" :busy="busy || data.busy" :save="saveSettings" />
              </NTabPane>
              <NTabPane name="agents" display-directive="show:lazy" :tab-props="{ role: 'tab', 'aria-selected': tab === 'agents' }">
                <template #tab><span class="workspace-tab"><PersonPanelIcon name="agents" :size="17" />{{ t('person.agentsTab') }}<span class="workspace-tab-count">{{ data.settings.agents.length }}</span></span></template>
                <PersonAgentSettings :agents="data.settings.agents" :save-error="error" :saving="settingsWrites > 0" @save="saveSettings({ agents: JSON.parse(JSON.stringify($event)) })" />
              </NTabPane>
              <NTabPane name="tasks" display-directive="show:lazy" :tab-props="{ role: 'tab', 'aria-selected': tab === 'tasks' }">
                <template #tab><span class="workspace-tab"><SessionTaskIcon :size="17" />{{ t('person.tasks') }}</span></template>
                <SessionTasksPanel v-if="data.session" class="person-settings-tasks" :active="showPanel && tab === 'tasks'" person :person-session-id="data.session.id" @open-person-task="openTask" />
              </NTabPane>
              <NTabPane name="flows" :tab-props="{ role: 'tab', 'aria-selected': tab === 'flows' }">
                <template #tab><span class="workspace-tab"><PersonPanelIcon name="flows" :size="17" />{{ t('person.flows') }}</span></template>
                <PersonFlowsPanel ref="flowsPanelRef" :flows="flowSnapshot?.flows || []" :focus="flowFocus" :saving="pending" @action="flowAction" @open-result="openFlowResult" @open-task="openFlowTask" @open-conversation="openFlowConversation" />
              </NTabPane>
              <NTabPane name="schedules" :tab-props="{ role: 'tab', 'aria-selected': tab === 'schedules' }">
                <template #tab><span class="workspace-tab"><PersonPanelIcon name="schedule" :size="17" />{{ t('person.schedules') }}<span class="workspace-tab-count">{{ data.schedules.length }}</span></span></template>
                <PersonSchedulesPanel :session-id="data.session?.id || ''" :schedules="data.schedules" :tasks="data.tasks" :timezone="data.settings.timezone" :saving="pending" :save="saveSchedule" @action="scheduleAction" />
              </NTabPane>
              <NTabPane name="memory" :tab-props="{ role: 'tab', 'aria-selected': tab === 'memory' }">
                <template #tab><span class="workspace-tab"><PersonPanelIcon name="memory" :size="17" />{{ t('person.memory') }}<span class="workspace-tab-count">{{ data.memories.length }}</span></span></template>
                <PersonMemoryPanel :memories="data.memories" :saving="pending" @forget="memoryForget" />
              </NTabPane>
            </NTabs>
          </div>
        </NDrawerContent>
      </NDrawer>
      <PersonFlowConversation v-if="conversationFlow" :key="`${selectedSessionId}:${conversationFlow.id}`" :flow="conversationFlow" @close="conversationFlow=null" @open-task="openCollaborationTask" />
    </template>
  </PageLoading>
    <NDropdown trigger="manual" placement="bottom-start" :show="showConversationMenu" :x="conversationMenuX" :y="conversationMenuY" :options="conversationMenuOptions"
      @select="selectConversationAction" @clickoutside="showConversationMenu = false" />
    <NDropdown trigger="manual" placement="bottom-start" :show="showProjectMenu" :x="projectMenuX" :y="projectMenuY" :options="projectMenuOptions"
      @select="selectProjectAction" @clickoutside="showProjectMenu = false" />
    <NModal v-model:show="showProjectModal" preset="dialog" :show-icon="false"
      :title="projectModalMode === 'rename' ? t('person.projectRename') : t('person.projectCreate')"
      :positive-text="projectModalMode === 'rename' ? t('common.ok') : t('common.create')" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: savingProject, disabled: !projectNameInput.trim() }"
      :negative-button-props="{ disabled: savingProject }" :closable="!savingProject" :mask-closable="!savingProject" :close-on-esc="!savingProject"
      @positive-click="submitProjectModal">
      <p v-if="projectModalMode === 'create'">{{ t('person.projectHint') }}</p>
      <NInput v-model:value="projectNameInput" :maxlength="100" :disabled="savingProject" :placeholder="t('person.projectName')"
        :input-props="{ 'aria-label': t('person.projectName') }" @keydown.enter.prevent="submitProjectModal" />
      <NAlert v-if="projectModalError" type="error">{{ projectModalError }}</NAlert>
    </NModal>
    <NModal v-model:show="showDeleteProject" preset="dialog" type="warning" :title="t('person.projectDelete')"
      :positive-text="t('common.delete')" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: deletingProject, type: 'error' }" :negative-button-props="{ disabled: deletingProject }"
      :closable="!deletingProject" :mask-closable="!deletingProject" :close-on-esc="!deletingProject"
      @positive-click="confirmDeleteProject">
      {{ t('person.projectDeleteConfirm', { name: deleteProjectTarget?.name || '' }) }}
      <NAlert v-if="deleteProjectError" type="error">{{ deleteProjectError }}</NAlert>
    </NModal>
    <NModal v-model:show="showMoveProject" preset="dialog" :title="t('person.projectMove')" :show-icon="false"
      :positive-text="t('person.projectMoveTo', { name: moveTargetName })" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: movingProject, disabled: moveTarget === (moveSource?.project_id || '') }"
      :negative-button-props="{ disabled: movingProject }" :closable="!movingProject" :mask-closable="!movingProject" :close-on-esc="!movingProject"
      @positive-click="moveConversation">
      <NRadioGroup v-model:value="moveTarget" class="project-move-options" :aria-label="t('person.project')" :disabled="movingProject">
        <NRadio v-for="project in moveChoices" :key="project.id" :value="project.id">{{ project.name }}</NRadio>
      </NRadioGroup>
      <p>{{ t('person.projectMoveHint') }}</p>
      <NAlert v-if="moveError" type="error">{{ moveError }}</NAlert>
    </NModal>
    <NModal v-model:show="showCreate" preset="dialog" :title="renameConversationId ? t('chat.renameSession') : t('person.newConversation')" :positive-text="renameConversationId ? t('common.ok') : t('common.create')" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: creating, disabled: !conversationName.trim() }" :mask-closable="!creating" :close-on-esc="!creating" @positive-click="saveConversationName">
      <NInput v-model:value="conversationName" :maxlength="100" :placeholder="t('person.conversationName')" :input-props="{ 'aria-label': t('person.conversationName') }" @keydown.enter.prevent="saveConversationName" />
      <NAlert v-if="error" type="error">{{ error }}</NAlert>
    </NModal>
    <NModal v-model:show="showDeleteConversation" preset="dialog" :title="t('chat.deleteSession')" :positive-text="t('common.confirm')" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: pending }" :mask-closable="!pending" :close-on-esc="!pending" @positive-click="confirmDeleteConversation">
      {{ t('person.deleteConversationConfirm') }}
      <NAlert v-if="error" type="error">{{ error }}</NAlert>
    </NModal>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;
.person-layout { display: flex; width: 100%; height: 100%; min-width: 0; min-height: 0; position: relative; }
.project-move-options { display: flex; flex-direction: column; gap: 8px; max-height: 40vh; overflow-y: auto; overflow-wrap: anywhere; }
.person-project-row {
  display: flex; align-items: center; gap: 2px; width: 100%; border-radius: 6px;
}
.person-project-row:hover { background: var(--bg-hover); }
.person-project-heading {
  display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; min-height: 32px; padding: 4px 12px;
  border: 0; border-radius: 6px; background: transparent; color: $text-secondary;
  font: inherit; font-size: 12px; text-align: start; cursor: pointer; overflow-wrap: anywhere;
}
.person-project-heading:focus-visible { outline: 2px solid $accent-primary; outline-offset: -2px; }
.person-project-label { min-width: 0; overflow-wrap: anywhere; }
.person-project-menu-button {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 24px; height: 24px; margin-inline-end: 6px; padding: 0; border: 0; border-radius: 4px;
  background: transparent; color: $text-muted; cursor: pointer;
}
.person-project-menu-button:hover,
.person-project-menu-button:focus-visible { background: $bg-secondary; color: $text-primary; }
.person-project-menu-button:focus-visible { outline: 2px solid $accent-primary; outline-offset: -2px; }
.project-chevron {
  flex: none;
  transition: transform 0.15s ease;
  transform: rotate(90deg);
}
.project-chevron.collapsed { transform: rotate(0deg); }
.project-chevron.collapsed:dir(rtl) { transform: rotate(180deg); }
.bot-draft-row {
  display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) minmax(0, 1fr);
  align-items: stretch; box-sizing: border-box; width: 100%; margin: 0 0 10px; padding: 4px;
  border: 1px solid var(--theme-input-border, var(--border-color)); border-radius: 14px;
  background: var(--theme-input-bg, var(--bg-composer)); color: $text-primary;
}
.bot-draft-row :deep(.draft-field) {
  display: flex; flex-direction: column; justify-content: center; gap: 4px;
  box-sizing: border-box; width: 100%; min-width: 0; min-height: 46px;
  padding: 5px clamp(8px, 1.4vw, 16px); margin: 0; border: 0; border-radius: 8px;
  background: transparent; color: inherit; font: inherit; text-align: start;
}
.bot-draft-row :deep(.draft-caption), .bot-draft-row :deep(.draft-text) {
  display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.bot-draft-row :deep(.draft-caption) { color: $text-secondary; font-size: 11px; line-height: 14px; }
.bot-draft-row :deep(.draft-value) {
  display: flex; gap: 6px; align-items: center; min-width: 0; font-size: 14px; font-weight: 500; line-height: 20px;
}
.bot-draft-row :deep(.draft-text) { flex: 1; }
.bot-draft-row :deep(.draft-action) { cursor: pointer; }
.bot-draft-row :deep(.draft-action:focus-visible), .person-new-name-input:focus-within { outline: 2px solid $accent-primary; outline-offset: -2px; }
.bot-draft-row :deep(.draft-action:disabled) { opacity: .5; }
.draft-name-input { width: 100%; min-width: 0; height: 20px; margin: 0; padding: 0; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; font-size: 14px; font-weight: 500; line-height: 20px; }
.draft-workspace { grid-column: 3; grid-row: 1; position: relative; }
.draft-workspace::before, .bot-draft-row :deep(.draft-project-field::before) {
  content: ''; position: absolute; inset-inline-start: 0; top: 9px; bottom: 9px;
  width: 1px; background: $border-color; pointer-events: none;
}
.draft-workspace svg { width: 14px; height: 14px; flex: none; color: $text-secondary; }
.person-name-error { margin-bottom: 8px; font-size: 12px; color: $error; }
.person-view { flex: 1; display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; color: $text-primary; background: var(--card-container-bg, var(--bg-main-surface)); }
.person-header { display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; padding: calc(21px * var(--spacing-scale, 1)) calc(20px * var(--spacing-scale, 1)); border-bottom: var(--border-width, 1px) solid $border-color; }
.header-left { display: flex; align-items: center; gap: calc(8px * var(--spacing-scale, 1)); overflow: hidden; flex: 1; min-width: 0; }
.person-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: calc(var(--font-size-base, 14px) * 16 / 14); font-weight: 600; }
.person-header-actions { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.person-workspace-shortcuts { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.person-alert { margin: 12px; width: auto; }
.person-chat-layout { position: relative; display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.person-tools-host { display: contents; }
.person-chat-main { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.person-compose { flex-shrink: 0; min-width: 0; }
.person-model-hint { display: block; margin: 0 auto; border: 0; background: transparent; color: $accent-primary; cursor: pointer; font: inherit; font-size: 12px; padding: 8px; }
.person-panes { position: relative; display: flex; flex: 1; min-width: 0; min-height: 0; }
.person-chat-split .person-panes { margin: 3px 6px; overflow: hidden; }
.person-chat-split .person-chat-surface {
  position: absolute; box-sizing: border-box; container: bot-pane / inline-size;
  border: 1px solid $border-color;
  border-radius: var(--radius-component, 10px); overflow: hidden;
  &.pane-executing { border-color: transparent; }
  &.pane-active { border-color: rgba(var(--accent-primary-rgb), .65); }
}
.pane-divider { position: absolute; touch-action: none; user-select: none; border-radius: 3px; }
.pane-divider[aria-orientation="vertical"] { cursor: col-resize; }
.pane-divider[aria-orientation="horizontal"] { cursor: row-resize; }
.pane-divider:hover, .pane-divider:focus-visible, .pane-divider:active { background: rgba(var(--accent-primary-rgb), .35); }
.session-pane-open :deep(.session-item-title-main)::after {
  content: ''; width: 12px; height: 10px; flex: none; box-sizing: border-box;
  border: 1px solid currentColor; border-radius: 2px;
  border-inline-start: 5px double currentColor;
}
.session-item[draggable="true"] :deep(img) { pointer-events: none; }
.person-drop {
  position: absolute; inset: 8px; pointer-events: none; z-index: 90; display: grid; place-items: center;
  border: 2px dashed $accent-primary; border-radius: var(--radius-component, 10px);
  background: rgba(var(--accent-primary-rgb), .08);
}
.person-drop span { padding: 12px 18px; font-weight: 600; background: var(--theme-card-bg, $bg-card); border-radius: var(--radius-component, 10px); }
.person-task-drop {
  position: fixed; inset: auto; box-sizing: border-box; z-index: 4000; pointer-events: auto;
  text-align: center; color: $text-primary;
  span { pointer-events: none; }
  &.task-drag-over { border-style: solid; background: rgba(var(--accent-primary-rgb), .16); }
}
.person-workspace { padding: 0 24px 28px; min-width: 0; }
.person-settings-tasks { height: calc(100dvh - 240px); min-height: 280px; }
.workspace-tab { display: flex; align-items: center; gap: 8px; padding: 8px 0; font-size: 13px; }
.workspace-tab-count { color: $text-muted; font-size: 11px; font-variant-numeric: tabular-nums; margin-inline-start: 4px; }
.workspace-error { margin-top: 20px; }
.person-workspace :deep(.n-tab-pane) { padding-top: 28px; }
@media (max-width: 640px) { .person-workspace { padding: 0 16px 24px; } .workspace-tab { gap: 6px; } .workspace-tab-count { display: none; } }
@media (max-width: 768px) {
  // Keep the inert conversation behind the drawer until the slide covers it.
  .person-chat-layout:has(.person-task-chat:not(.person-task-chat--minimized, .person-task-panel-enter-active, .person-task-panel-leave-active), .person-tools-panel) .person-chat-main { visibility: hidden; }
  .person-chat-layout:has(.person-tools-panel) :deep(.person-task-chat) { visibility: hidden; }
  .person-sidebar :deep(.session-item) { -webkit-touch-callout: none; user-select: none; }
  .person-header { padding: calc(16px + env(safe-area-inset-top, 0px)) 12px 16px 52px; }
  .person-title { font-size: 14px; }
}
</style>
