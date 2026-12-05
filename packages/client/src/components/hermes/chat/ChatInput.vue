<script setup lang="ts">
import { DEFAULT_REASONING_EFFORTS, agentReasoningEffortOptions, agentReasoningEffortValue, modelReasoningEfforts } from '@/utils/model-reasoning-effort'
import type { NativeEffortChoice } from '@/utils/native-model-families'
import { isBuiltinEkkoSession, isExternalCodingAgentSession, isHermesSession } from '@/utils/hermes/session-agent'
import { agentSupportsSessionModelSwitching } from '@/utils/agent-catalog'
import { EKKO_SESSION_COMMAND_DEFINITIONS } from '@/utils/hermes/bridge-session-commands'
import type { Attachment, Session } from '@/stores/hermes/chat'
import { useChatStore } from '@/stores/hermes/chat'
import { useAppStore } from '@/stores/hermes/app'
import { useProfilesStore } from '@/stores/hermes/profiles'
import { useSettingsStore } from '@/stores/hermes/settings'
import { fetchContextLength } from '@/api/studio/sessions'
import type { AgentPermissionMode } from '@/api/studio/agents'
import { setModelContext } from '@/api/hermes/model-context'
import { fetchSkills, type SkillCategory, type SkillInfo } from '@/api/hermes/skills'
import { deleteSkillBundleApi, fetchSkillBundles, type SkillBundleInfo } from '@/api/hermes/skill-bundles'
import { NSpin, NButton, NTooltip, NModal, NInputNumber, NPopover, NSlider, NDropdown, useDialog, useMessage, type DropdownOption } from 'naive-ui'
import { computed, ref, nextTick, onMounted, onUnmounted, watch, h } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToolTraceVisibility } from '@/composables/useToolTraceVisibility'
import { extractClipboardFiles } from '@/utils/clipboard-files'
import VoiceDialogueControls from './VoiceDialogueControls.vue'
import BundleCreateModal from './BundleCreateModal.vue'
import { BRIDGE_SESSION_COMMAND_DEFINITIONS } from '@/utils/hermes/bridge-session-commands'
import { clampChatInputHeight, isMobileChatInputViewport } from '@/utils/chat-input-height'
import { enterShouldSendMessage } from '@/utils/device'
import { normalizeComposerVoiceTranscript, useComposerVoiceInput } from '@/composables/useComposerVoiceInput'
import { extractRepresentativeVideoFrames, isVideoFile } from '@/utils/video-frame-extraction'
import ImagePreviewOverlay from './ImagePreviewOverlay.vue'
import ScreenshotButton from './ScreenshotButton.vue'

const chatStore = useChatStore()
const appStore = useAppStore()
const profilesStore = useProfilesStore()
const settingsStore = useSettingsStore()
const { t } = useI18n()
const message = useMessage()
const dialog = useDialog()
const { toolTraceVisible, toggleToolTraceVisible } = useToolTraceVisibility()

const props = withDefaults(defineProps<{
  modelLabel?: string
  modelDisabled?: boolean
  modelExpanded?: boolean
  hideSettings?: boolean
  initialText?: string
  persistDraft?: boolean
  draft?: boolean
  draftConfig?: Pick<Session, 'profile' | 'provider' | 'model' | 'codingAgentMode' | 'agent'>
  managedReasoningEffort?: boolean
  reasoningEffort?: string
  defaultEffortLabel?: string
  reasoningEffortDisabled?: boolean
  scopedReasoningEfforts?: string[]
  nativeReasoningEfforts?: string[]
  nativeEffortChoices?: NativeEffortChoice[]
  stopDisabled?: boolean
  /** Task hosts can supply their own lifecycle and cancellation transport. */
  stopControl?: { active: boolean; pending: boolean; allowSend?: boolean; request: () => Promise<void> | void }
  sendDisabled?: boolean
  submit?: (text: string, attachments?: Attachment[]) => Promise<boolean>
  showPermissionAction?: boolean
  permissionMode?: AgentPermissionMode
  permissionDisabled?: boolean
  askPermissionDisabled?: boolean
}>(), {
  modelLabel: '',
  modelDisabled: false,
  modelExpanded: false,
  hideSettings: false,
  initialText: '',
  persistDraft: true,
  draft: false,
  reasoningEffort: '',
  reasoningEffortDisabled: false,
  sendDisabled: false,
  showPermissionAction: false,
  permissionMode: 'full_access',
  permissionDisabled: false,
  askPermissionDisabled: false,
})

const composerSession = computed(() => props.draft ? null : chatStore.activeSession)
const submitting = ref(false)
const showPermissionPopover = ref(false)

const emit = defineEmits<{
  modelClick: [event: MouseEvent]
  voiceClick: []
  'update:reasoningEffort': [value: string]
  'update:permissionMode': [value: AgentPermissionMode]
}>()

const permissionModeLabel = computed(() => (
  props.permissionMode === 'ask' ? t('chat.permissionModeAsk') : t('chat.permissionModeFullAccess')
))

function selectPermissionMode(mode: AgentPermissionMode) {
  if (props.permissionDisabled || submitting.value) return
  if (mode === 'ask' && props.askPermissionDisabled) return
  emit('update:permissionMode', mode)
  showPermissionPopover.value = false
}

const reasoningSession = computed(() => props.draft ? props.draftConfig : composerSession.value)
const defaultReasoningEffortLabel = computed(() => t(props.reasoningEffortDisabled && isHermesSession(reasoningSession.value)
  ? 'chat.reasoningEffort.options.default' : 'chat.reasoningEffort.options.none'))
const isMoaSession = computed(() => reasoningSession.value?.provider === 'moa')
const isGlobalCodingAgentSession = computed(() => reasoningSession.value?.codingAgentMode === 'global')
const isReadOnlyCodingAgentEffort = computed(() =>
  !props.draft && isGlobalCodingAgentSession.value && isExternalCodingAgentSession(composerSession.value)
  && !agentSupportsSessionModelSwitching(composerSession.value?.codingAgentId || composerSession.value?.agent || ''),
)
function effortLabel(value: string) {
  return DEFAULT_REASONING_EFFORTS.includes(value) || ['ultra', 'disabled', 'enabled'].includes(value) ? t(`chat.reasoningEffort.options.${value}`) : value
}
const showReasoningEffort = ref(false)
const reasoningEffortOptions = computed(() => agentReasoningEffortOptions(isGlobalCodingAgentSession.value && props.nativeEffortChoices
  ? props.nativeEffortChoices.map(choice => ({ value: choice.effort,
    label: choice.effort ? effortLabel(choice.effort) : defaultReasoningEffortLabel.value })) : [
  { label: defaultReasoningEffortLabel.value, value: '' },
  ...(isGlobalCodingAgentSession.value ? props.nativeReasoningEfforts || [] : props.scopedReasoningEfforts ?? modelReasoningEfforts(
    appStore.profileModelGroups?.find(entry => entry.profile === (reasoningSession.value?.profile || profilesStore.activeProfileName))?.groups || appStore.modelGroups || [],
    reasoningSession.value?.provider || appStore.selectedProvider || '',
    reasoningSession.value?.model || appStore.selectedModel || '',
  )).map(value => ({ label: effortLabel(value), value })),
]))
const requestedReasoningEffort = computed<string>(() =>
  ((props.draft || props.managedReasoningEffort) ? props.reasoningEffort : composerSession.value?.reasoningEffort
    || props.nativeEffortChoices?.find(choice => choice.model === composerSession.value?.model)?.effort) || ''
)
const currentReasoningEffort = computed(() => props.reasoningEffortDisabled || isReadOnlyCodingAgentEffort.value
  ? requestedReasoningEffort.value
  : agentReasoningEffortValue(requestedReasoningEffort.value, reasoningEffortOptions.value))
const reasoningEffortSliderValue = computed(() => {
  const index = reasoningEffortOptions.value.findIndex(option => option.value === currentReasoningEffort.value)
  return index >= 0 ? index : 0
})
const reasoningEffortAccentColors: Record<string, string> = {
  '': '#94a3b8',
  none: '#2ac8e9',
  disabled: '#2ac8e9',
  enabled: '#b9d93a',
  minimal: '#2bd9b4',
  low: '#4ed786',
  medium: '#b9d93a',
  high: '#f9c33c',
  xhigh: '#f77734',
  max: '#ef4444',
  ultra: '#ef4444',
}
const reasoningEffortAccentStyle = computed(() => ({
  '--reasoning-effort-accent-color': reasoningEffortAccentColors[currentReasoningEffort.value]
    || reasoningEffortAccentColors[''],
}))
const supportsNativeReasoning = computed(() => (props.nativeReasoningEfforts?.length || 0) > 0)
const canEditReasoningEffort = computed(() => !props.reasoningEffortDisabled && !isReadOnlyCodingAgentEffort.value && (!isGlobalCodingAgentSession.value || (supportsNativeReasoning.value && reasoningEffortOptions.value.length > 1
  && (!currentReasoningEffort.value || reasoningEffortOptions.value.some(option => option.value === currentReasoningEffort.value)))))
const reasoningEffortLabel = computed<string>(() => {
  const v = currentReasoningEffort.value
  if (!v) return defaultReasoningEffortLabel.value
  const opt = reasoningEffortOptions.value.find(o => o.value === v)
  return opt?.label || effortLabel(v)
})
function onReasoningEffortChange(value: string | null | undefined) {
  if (!canEditReasoningEffort.value) return
  if (props.draft || props.managedReasoningEffort) {
    emit('update:reasoningEffort', value || '')
    return
  }
  const sid = chatStore.activeSessionId
  if (!sid) return
  const variant = props.nativeEffortChoices?.find(choice => choice.effort === (value || ''))
  if (variant) void chatStore.setSessionReasoningEffort(sid, variant.effort, variant.model)
  else void chatStore.setSessionReasoningEffort(sid, value || '')
}
// A rejected automatic write must not retrigger itself when the store rolls back.
let lastAutomaticEffortWrite = ''
watch([reasoningEffortOptions, requestedReasoningEffort, canEditReasoningEffort], ([options, requested]) => {
  if (isMoaSession.value || !canEditReasoningEffort.value) {
    showReasoningEffort.value = false
    return
  }
  const fallback = agentReasoningEffortValue('', options)
  const shouldAutoWrite = (!isGlobalCodingAgentSession.value || props.draft)
    && ((!requested && fallback) || (!isGlobalCodingAgentSession.value && requested && !options.some(option => option.value === requested)))
  if (shouldAutoWrite) {
    if (!props.draft && !props.managedReasoningEffort) {
      const key = JSON.stringify([chatStore.activeSessionId,
        reasoningSession.value?.profile, reasoningSession.value?.provider, reasoningSession.value?.model, requested, fallback])
      if (lastAutomaticEffortWrite === key) return
      lastAutomaticEffortWrite = key
    }
    onReasoningEffortChange(fallback)
  }
}, { immediate: true })
function reasoningEffortSliderLabel(value: number) {
  return reasoningEffortOptions.value[Math.round(value)]?.label || reasoningEffortLabel.value
}
function onReasoningEffortSliderChange(value: number | [number, number]) {
  const numericValue = Array.isArray(value) ? value[0] : value
  const option = reasoningEffortOptions.value[Math.round(numericValue)]
  if (option) onReasoningEffortChange(option.value)
}

function handleModelButtonClick(event: MouseEvent) {
  if (props.modelDisabled) return
  emit('modelClick', event)
}

const compactModelLabel = computed(() => {
  const label = props.modelLabel || t('models.selectModel')
  const parts = label.split('/').filter(Boolean)
  return parts[parts.length - 1] || label
})

const DRAFT_STORAGE_KEY = 'hermes_chat_input_drafts_v1'
type DraftMap = Record<string, string>
const inputText = ref('')
const textareaRef = ref<HTMLTextAreaElement>()
const commandDropdownRef = ref<HTMLDivElement>()
const fileInputRef = ref<HTMLInputElement>()
const attachments = ref<Attachment[]>([])
const previewAttachment = ref<Attachment | null>(null)
const pendingVideoFrameJobs = new Set<Promise<void>>()
const isPreparingAttachments = ref(false)
let sendAwaitingAttachments = false
const isDragging = ref(false)
const dragCounter = ref(0)
const isComposing = ref(false)
const activeMessageReference = computed(() => props.draft ? null : chatStore.activeMessageReference)
const messageReferencePreview = computed(() =>
  activeMessageReference.value?.content.replace(/\s+/g, ' ').trim() || '',
)
const isMobileViewport = ref(typeof window !== 'undefined' ? isMobileChatInputViewport(window.innerWidth) : false)
const manualTextareaResize = ref(false)
const configuredTextareaHeight = computed(() =>
  isMobileViewport.value ? null : clampChatInputHeight(settingsStore.display.chat_input_height),
)
const visibleAttachments = computed(() => attachments.value.filter(item => !item.videoFrameFor))
const inputPlaceholder = computed(() => t(isMobileViewport.value ? 'chat.inputPlaceholderMobile' : 'chat.inputPlaceholder'))

type SlashCommandOption = {
  name: string
  args: string
  description: string
  insertText?: string
  key: string
  opensSkillPicker?: boolean
  opensBundlePicker?: boolean
  opensBundleCreator?: boolean
}

function insertVoiceTranscriptIntoInput(text: string) {
  const normalizedTranscript = normalizeComposerVoiceTranscript(text)
  if (!normalizedTranscript) return

  const el = textareaRef.value
  const currentValue = inputText.value
  const selectionStart = el?.selectionStart ?? currentValue.length
  const selectionEnd = el?.selectionEnd ?? selectionStart
  const before = currentValue.slice(0, selectionStart)
  const after = currentValue.slice(selectionEnd)
  const prefix = before && !/\s$/.test(before) ? ' ' : ''
  const suffix = after && !/^\s/.test(after) ? ' ' : ''
  const nextValue = `${before}${prefix}${normalizedTranscript}${suffix}${after}`
  const nextCursorPosition = before.length + prefix.length + normalizedTranscript.length

  inputText.value = nextValue
  slashActive.value = false

  nextTick(() => {
    const textarea = textareaRef.value
    if (!textarea) return

    textarea.focus()
    textarea.setSelectionRange(nextCursorPosition, nextCursorPosition)
    autoSizeTextarea(textarea)
  })
}

function clearMessageReference() {
  const sessionId = chatStore.activeSessionId
  if (sessionId) chatStore.clearMessageReference(sessionId)
  textareaRef.value?.focus()
}

watch(
  () => activeMessageReference.value?.id,
  (id) => {
    if (!id) return
    nextTick(() => textareaRef.value?.focus())
  },
)

const voiceInput = useComposerVoiceInput({
  insertTranscript: insertVoiceTranscriptIntoInput,
})

const CODING_AGENT_SLASH_COMMANDS = ['context', 'compact', 'usage', 'status']

const bridgeCommands = computed<SlashCommandOption[]>(() =>
  BRIDGE_SESSION_COMMAND_DEFINITIONS.map(command => ({
    key: command.key,
    name: command.name,
    args: command.argsKey ? t(command.argsKey) : command.args || '',
    description: t(command.descriptionKey),
    insertText: command.insertText,
    opensSkillPicker: command.opensSkillPicker,
    opensBundlePicker: command.opensBundlePicker,
    opensBundleCreator: command.opensBundleCreator,
  }))
)

const slashActive = ref(false)
const slashQuery = ref('')
const slashActiveIndex = ref(0)
const skillCategories = ref<SkillCategory[]>([])
const showSkillPicker = ref(false)
const skillSearch = ref('')
const skillPickerLoading = ref(false)
let skillsLoadedKey = ''
let skillsLoadRequest: Promise<void> | null = null
const bundles = ref<SkillBundleInfo[]>([])
const showBundlePicker = ref(false)
const showBundleCreator = ref(false)
const bundleSearch = ref('')
const bundlePickerLoading = ref(false)
const deletingBundleCommand = ref('')
let bundlesLoadedKey = ''
let bundlesLoadRequest: Promise<void> | null = null
let bundlesLoadRequestKey = ''
const isBridgeSession = computed(() => {
  if (props.draft) return false
  const session = composerSession.value
  if (!session) return chatStore.runtimeMode !== 'global_agent'
  return session.source === 'cli' && !isBuiltinEkkoSession(session)
})
const isEkkoSession = computed(() => isBuiltinEkkoSession(composerSession.value))
const isCodingAgentSession = computed(() => isExternalCodingAgentSession(composerSession.value))
const isCursorSession = computed(() => (composerSession.value?.codingAgentId === 'cursor' || composerSession.value?.codingAgentId === 'antigravity') || (composerSession.value?.agent === 'cursor' || composerSession.value?.agent === 'antigravity'))
const showSessionUsage = computed(() => isCodingAgentSession.value)
const isForkCommandSession = computed(() => !!composerSession.value && !isEkkoSession.value && !isCodingAgentSession.value)
const skillPickerItems = computed(() => {
  const byName = new Map<string, SkillInfo>()
  for (const category of skillCategories.value) {
    for (const skill of category.skills || []) {
      if (skill.enabled === false) continue
      if (!byName.has(skill.name)) byName.set(skill.name, skill)
    }
  }
  return [...byName.values()].map(skill => {
    const commandName = skillCommandName(skill.name)
    return {
      key: `skill:${commandName}`,
      name: skill.name,
      commandName,
      description: skill.description || skill.name,
    }
  })
})
const filteredBridgeCommands = computed(() => {
  const query = slashQuery.value.trim().toLowerCase()
  const commands = /^person-(main|task)-/.test(composerSession.value?.id || '') ? [] : isEkkoSession.value
    ? EKKO_SESSION_COMMAND_DEFINITIONS.map(command => ({ ...command, args: command.args || '', description: t(command.descriptionKey) }))
    : isBridgeSession.value
    ? bridgeCommands.value
    : isCodingAgentSession.value
      ? bridgeCommands.value.filter(command => CODING_AGENT_SLASH_COMMANDS.includes(command.name)
        && !(command.name === 'context' && isCursorSession.value)
        && !(command.name === 'compact' && (
          composerSession.value?.codingAgentId === 'opencode'
          || composerSession.value?.agent === 'opencode'
          || isCursorSession.value
        )))
      : isForkCommandSession.value
        ? bridgeCommands.value.filter(command => command.name === 'fork')
        : []
  if (!query) return commands
  return commands.filter((command) => {
    const name = command.name.toLowerCase()
    const insertText = command.insertText?.toLowerCase()
    const description = command.description.toLowerCase()
    return name.startsWith(query) || insertText?.startsWith(query) || description.includes(query)
  })
})
const filteredSkillPickerItems = computed(() => {
  const query = skillSearch.value.trim().toLowerCase()
  if (!query) return skillPickerItems.value
  return skillPickerItems.value.filter(skill =>
    skill.name.toLowerCase().includes(query)
    || skill.commandName.includes(query)
    || skill.description.toLowerCase().includes(query),
  )
})
const filteredBundles = computed(() => {
  const query = bundleSearch.value.trim().toLowerCase()
  if (!query) return bundles.value
  return bundles.value.filter(bundle =>
    bundle.name.toLowerCase().includes(query)
    || bundle.commandName.includes(query)
    || bundle.description.toLowerCase().includes(query)
    || bundle.skills.some(skill => skill.toLowerCase().includes(query)),
  )
})

function skillCommandName(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function currentSkillsKey() {
  return composerSession.value?.profile || profilesStore.activeProfileName || 'default'
}

async function loadSkills() {
  if (!isBridgeSession.value) return
  const key = currentSkillsKey()
  if (skillsLoadedKey === key || skillsLoadRequest) return skillsLoadRequest
  skillsLoadRequest = (async () => {
    try {
      const data = await fetchSkills(key)
      if (currentSkillsKey() !== key) return
      skillCategories.value = data.categories || []
      skillsLoadedKey = key
    } catch {
      if (currentSkillsKey() !== key) return
      skillCategories.value = []
      skillsLoadedKey = key
    } finally {
      skillsLoadRequest = null
    }
  })()
  return skillsLoadRequest
}

async function loadBundles() {
  if (!isBridgeSession.value) return
  const key = currentSkillsKey()
  if (bundlesLoadedKey === key) return
  if (bundlesLoadRequest && bundlesLoadRequestKey === key) return bundlesLoadRequest
  const request = (async () => {
    try {
      const data = await fetchSkillBundles(key)
      if (currentSkillsKey() !== key) return
      bundles.value = data
      bundlesLoadedKey = key
    } catch {
      if (currentSkillsKey() !== key) return
      bundles.value = []
      bundlesLoadedKey = ''
    } finally {
      if (bundlesLoadRequestKey === key) {
        bundlesLoadRequest = null
        bundlesLoadRequestKey = ''
      }
    }
  })()
  bundlesLoadRequest = request
  bundlesLoadRequestKey = key
  return request
}

// 自定义高度拖拽
const textareaHeight = ref<number | null>(null) // null = auto
const textareaStyle = computed(() => {
  const height = textareaHeight.value
  if (height === null) return {}
  return { height: `${height}px`, flex: '0 0 auto' }
})

function syncViewport() {
  if (typeof window === 'undefined') return
  isMobileViewport.value = isMobileChatInputViewport(window.innerWidth)
}

function resetTextareaHeight() {
  manualTextareaResize.value = false
  applyConfiguredTextareaHeight()
}

function autoSizeTextarea(el: HTMLTextAreaElement | undefined = textareaRef.value) {
  if (!el || textareaHeight.value !== null) return
  const maxAutoHeight = typeof window !== 'undefined'
    ? Math.max(120, Math.min(240, Math.round(window.innerHeight * 0.32)))
    : 240
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, maxAutoHeight)}px`
}

function focusTextareaFromInputWrapper(event: MouseEvent) {
  if (event.defaultPrevented) return

  const target = event.target instanceof Element ? event.target : null
  if (!target) return

  const interactiveTarget = target.closest([
    'button',
    'input',
    'textarea',
    'summary',
    'details',
    '[role="button"]',
    '.context-usage-row',
    '.message-reference-preview',
    '.attachment-previews',
    '.context-limit-editable',
    '.input-toolbar',
    '.resize-handle',
  ].join(','))

  if (interactiveTarget) return

  textareaRef.value?.focus()
}

function applyConfiguredTextareaHeight() {
  if (manualTextareaResize.value) return

  textareaHeight.value = configuredTextareaHeight.value

  const textarea = textareaRef.value
  if (!textarea) return

  if (textareaHeight.value === null) {
    autoSizeTextarea(textarea)
    return
  }

  textarea.style.height = `${textareaHeight.value}px`
}

function startResize(e: MouseEvent) {
  e.preventDefault()
  const el = textareaRef.value
  if (!el) return
  manualTextareaResize.value = true
  // 如果当前是 auto，用实际 clientHeight 作为起始值
  const startHeight = el.clientHeight
  const startY = e.clientY

  function onMouseMove(e: MouseEvent) {
    const deltaY = e.clientY - startY
    // 往上拖 (deltaY < 0) → 高度增加
    const newHeight = startHeight - deltaY
    textareaHeight.value = clampChatInputHeight(newHeight) ?? textareaHeight.value
  }

  function onMouseUp() {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }

  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('mouseup', onMouseUp)
}

const inputSettingsOptions = computed<DropdownOption[]>(() => [
  {
    label: t('realtimeVoice.mode'),
    key: 'voiceMode',
    disabled: props.draft,
    icon: () => h('span', {
      class: 'settings-voice-mode-icon',
      'aria-hidden': 'true',
    }, '◉'),
  },
  {
    label: t('chat.showToolCalls'),
    key: 'toolTrace',
    icon: () => h('span', {
      class: ['settings-check', { active: toolTraceVisible.value }],
      'aria-hidden': 'true',
    }, toolTraceVisible.value ? '✓' : ''),
  },
])

function readDraftMap(): DraftMap {
  try {
    const parsed = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function getActiveDraftSessionId() {
  if (props.draft) return ''
  return chatStore.activeSessionId || composerSession.value?.id || ''
}

function loadDraftForActiveSession() {
  const sessionId = getActiveDraftSessionId()
  inputText.value = sessionId ? readDraftMap()[sessionId] || '' : ''
}

function saveDraftForActiveSession(value: string) {
  const sessionId = getActiveDraftSessionId()
  if (!sessionId) return
  const drafts = readDraftMap()
  if (value) {
    drafts[sessionId] = value
  } else {
    delete drafts[sessionId]
  }
  if (Object.keys(drafts).length > 0) {
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts))
  } else {
    localStorage.removeItem(DRAFT_STORAGE_KEY)
  }
}

function restoreCancelledAttachmentDraft() {
  const sessionId = getActiveDraftSessionId()
  const draft = chatStore.cancelledAttachmentDrafts.get(sessionId)
  if (!draft) return
  chatStore.cancelledAttachmentDrafts.delete(sessionId)
  // Keep anything typed while the upload was pending as well as the cancelled input.
  inputText.value = [draft.content, inputText.value].filter(Boolean).join('\n\n')
  const existingIds = new Set(attachments.value.map(attachment => attachment.id))
  attachments.value = [...draft.attachments.filter(attachment => !existingIds.has(attachment.id)), ...attachments.value]
  nextTick(focusComposer)
}

watch(() => chatStore.cancelledAttachmentDrafts.get(getActiveDraftSessionId()), restoreCancelledAttachmentDraft, { flush: 'post' })

// 从 localStorage 读取设置
onMounted(() => {
  if (props.initialText) inputText.value = props.initialText
  else if (props.persistDraft) loadDraftForActiveSession()
  restoreCancelledAttachmentDraft()
  syncViewport()
  window.addEventListener('resize', syncViewport)
  nextTick(() => {
    applyConfiguredTextareaHeight()
    if (props.initialText) focusComposer()
  })
})

function handleInputSettingsSelect(key: string | number) {
  if (key === 'voiceMode') {
    if (!props.draft && chatStore.activeSessionId) emit('voiceClick')
    return
  }

  if (key === 'toolTrace') {
    toggleToolTraceVisible()
    return
  }
}

watch(inputText, (value) => {
  if (props.persistDraft) saveDraftForActiveSession(value)
})

watch(() => composerSession.value?.id, () => {
  if (props.persistDraft) loadDraftForActiveSession()
  else inputText.value = props.initialText
  nextTick(() => {
    applyConfiguredTextareaHeight()
  })
})

watch(configuredTextareaHeight, () => {
  applyConfiguredTextareaHeight()
})

watch(() => settingsStore.display.chat_input_height, () => {
  manualTextareaResize.value = false
  applyConfiguredTextareaHeight()
})

watch(
  () => [composerSession.value?.profile, profilesStore.activeProfileName],
  () => {
    skillsLoadedKey = ''
    skillCategories.value = []
    bundlesLoadedKey = ''
    bundles.value = []
  },
)

const canSend = computed(() => inputText.value.trim().length > 0 || attachments.value.length > 0)
const sendButtonIsStop = computed(() => props.stopControl ? props.stopControl.active && (props.stopControl.pending || !props.stopControl.allowSend || !canSend.value) : !props.draft && chatStore.isStreaming && !canSend.value)
const stopPending = computed(() => props.stopControl ? props.stopControl.pending : chatStore.isAborting)

function scrollCommandIntoView() {
  nextTick(() => {
    if (!commandDropdownRef.value) return
    const active = commandDropdownRef.value.querySelector('.active') as HTMLElement | null
    active?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  })
}

function updateSlashState() {
  if (!isEkkoSession.value && !isBridgeSession.value && !isCodingAgentSession.value && !isForkCommandSession.value) {
    slashActive.value = false
    return
  }
  const el = textareaRef.value
  if (!el) return
  const cursorPos = el.selectionStart
  const beforeCursor = inputText.value.slice(0, cursorPos)
  if (!beforeCursor.startsWith('/') || beforeCursor.includes(' ') || beforeCursor.includes('\n')) {
    slashActive.value = false
    return
  }
  slashQuery.value = beforeCursor.slice(1)
  slashActiveIndex.value = 0
  slashActive.value = filteredBridgeCommands.value.length > 0
}

function selectBridgeCommand(command: SlashCommandOption) {
  if (command.opensSkillPicker) {
    slashActive.value = false
    void openSkillPicker()
    return
  }
  if (command.opensBundlePicker) {
    slashActive.value = false
    void openBundlePicker()
    return
  }
  if (command.opensBundleCreator) {
    slashActive.value = false
    openBundleCreator()
    return
  }
  inputText.value = `/${command.insertText || command.name} `
  slashActive.value = false
  nextTick(() => {
    const el = textareaRef.value
    if (!el) return
    const pos = inputText.value.length
    el.setSelectionRange(pos, pos)
    el.focus()
  })
}

async function openSkillPicker() {
  if (!isBridgeSession.value) return
  slashActive.value = false
  skillSearch.value = ''
  showSkillPicker.value = true
  skillPickerLoading.value = true
  try {
    await loadSkills()
  } finally {
    skillPickerLoading.value = false
  }
}

function selectSkill(skill: { commandName: string }) {
  inputText.value = `/skill ${skill.commandName} `
  showSkillPicker.value = false
  nextTick(() => {
    const el = textareaRef.value
    if (!el) return
    const pos = inputText.value.length
    el.setSelectionRange(pos, pos)
    el.focus()
  })
}

async function openBundlePicker() {
  if (!isBridgeSession.value) return
  slashActive.value = false
  bundleSearch.value = ''
  showBundlePicker.value = true
  bundlePickerLoading.value = true
  try {
    await loadBundles()
  } finally {
    bundlePickerLoading.value = false
  }
}

function openBundleCreator() {
  if (!isBridgeSession.value) return
  slashActive.value = false
  showBundlePicker.value = false
  showBundleCreator.value = true
}

function selectBundle(bundle: SkillBundleInfo) {
  inputText.value = `/bundles ${bundle.commandName} `
  showBundlePicker.value = false
  nextTick(() => {
    const el = textareaRef.value
    if (!el) return
    const pos = inputText.value.length
    el.setSelectionRange(pos, pos)
    el.focus()
  })
}

function handleBundleCreated(bundle: SkillBundleInfo) {
  showBundleCreator.value = false
  bundlesLoadedKey = ''
  bundles.value = [bundle, ...bundles.value.filter(item => item.commandName !== bundle.commandName)]
  selectBundle(bundle)
}

function confirmDeleteBundle(bundle: SkillBundleInfo) {
  const profile = currentSkillsKey()
  dialog.warning({
    title: t('chat.bundlePicker.deleteTitle'),
    content: t('chat.bundlePicker.deleteConfirm', { name: bundle.name }),
    positiveText: t('common.delete'),
    negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      deletingBundleCommand.value = bundle.commandName
      try {
        await deleteSkillBundleApi(profile, bundle.commandName)
        if (currentSkillsKey() === profile) {
          bundles.value = bundles.value.filter(item => item.commandName !== bundle.commandName)
        } else {
          bundlesLoadedKey = ''
        }
        message.success(t('chat.bundlePicker.deleted'))
      } catch (err: any) {
        message.error(`${t('chat.bundlePicker.deleteFailed')}: ${err?.message || ''}`)
        return false
      } finally {
        deletingBundleCommand.value = ''
      }
    },
  })
}

// --- Context info ---

const contextLength = ref(256000)
const FALLBACK_CONTEXT = 256000
let contextLengthLoadedKey = ''
let contextLengthRequestKey = ''
let contextLengthRequest: Promise<void> | null = null

// Context length editing
const showContextEditModal = ref(false)
const editingContextLimit = ref(256000)
const isSavingContextLimit = ref(false)

async function handleEditContextLimit() {
  editingContextLimit.value = contextLength.value
  showContextEditModal.value = true
}

async function saveContextLimit() {
  if (!editingContextLimit.value || editingContextLimit.value <= 0) {
    message.error(t('chat.contextEditInvalid'))
    return
  }

  isSavingContextLimit.value = true
  try {
    const provider = composerSession.value?.provider || appStore.selectedProvider || ''
    const model = composerSession.value?.model || appStore.selectedModel || ''

    if (!provider || !model) {
      message.error(t('chat.contextEditFailed'))
      return
    }

    await setModelContext(provider, model, editingContextLimit.value)
    contextLength.value = editingContextLimit.value
    contextLengthLoadedKey = currentContextLengthKey()
    showContextEditModal.value = false
    message.success(t('chat.contextEditSuccess'))
  } catch (err: any) {
    message.error(`${t('chat.contextEditFailed')}: ${err.message || ''}`)
  } finally {
    isSavingContextLimit.value = false
  }
}

function currentContextLengthParams() {
  const activeSession = composerSession.value
  return {
    profile: activeSession?.profile || profilesStore.activeProfileName || undefined,
    provider: activeSession?.provider || undefined,
    model: activeSession?.model || undefined,
  }
}

function currentContextLengthKey() {
  const params = currentContextLengthParams()
  return `${params.profile || ''}|${params.provider || ''}|${params.model || ''}`
}

async function loadContextLength() {
  if (props.draft || showSessionUsage.value) return
  const key = currentContextLengthKey()
  if (key === contextLengthLoadedKey) return
  if (key === contextLengthRequestKey && contextLengthRequest) return contextLengthRequest

  contextLengthRequestKey = key
  contextLengthRequest = (async () => {
    const params = currentContextLengthParams()
    try {
      const value = await fetchContextLength(params.profile, params.provider, params.model)
      if (currentContextLengthKey() !== key) return
      contextLength.value = value
      contextLengthLoadedKey = key
    } catch {
      if (currentContextLengthKey() !== key) return
      contextLength.value = FALLBACK_CONTEXT
      // The fallback keeps the usage UI usable, but it is not resolved model
      // metadata. Leave this key retryable on the next session/model lifecycle.
    } finally {
      if (contextLengthRequestKey === key) {
        contextLengthRequest = null
        contextLengthRequestKey = ''
      }
    }
  })()
  return contextLengthRequest
}

onMounted(loadContextLength)
watch(
  () => [
    profilesStore.activeProfileName,
    appStore.selectedProvider,
    appStore.selectedModel,
    composerSession.value?.id,
    composerSession.value?.profile,
    composerSession.value?.provider,
    composerSession.value?.model,
    composerSession.value?.source,
    composerSession.value?.agent,
    composerSession.value?.codingAgentId,
  ],
  loadContextLength,
  { flush: 'post' },
)

const cumulativeTokens = computed(() => {
  const session = composerSession.value
  return (session?.inputTokens ?? 0) + (session?.outputTokens ?? 0)
    + (session?.cacheReadTokens ?? 0) + (session?.cacheWriteTokens ?? 0)
})
const totalTokens = computed(() => {
  if (showSessionUsage.value) return cumulativeTokens.value
  const context = composerSession.value?.contextTokens
  if (typeof context === 'number' && Number.isFinite(context) && context >= 0) return context
  // Cumulative consumption is not the size of the current context window.
  return null
})
const showContextUsage = computed(() => !!composerSession.value)
const showContextLimit = computed(() => !showSessionUsage.value)

const remainingTokens = computed(() => totalTokens.value == null ? null : Math.max(0, contextLength.value - totalTokens.value))

const usagePercent = computed(() =>
  Math.min(((totalTokens.value ?? 0) / contextLength.value) * 100, 100),
)

function formatTokens(n: number | null): string {
  if (n == null) return '—'
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

// --- File attachment helpers ---

function addFile(file: File) {
  if (attachments.value.find(a => a.name === file.name)) return
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const url = URL.createObjectURL(file)
  attachments.value.push({
    id,
    name: file.name,
    type: file.type,
    size: file.size,
    url,
    file,
  })
  if (!isVideoFile(file)) return

  let job: Promise<void>
  job = extractRepresentativeVideoFrames(file)
    .then((frames) => {
      if (!attachments.value.some(attachment => attachment.id === id)) return
      for (const frame of frames) {
        attachments.value.push({
          id: `${id}-frame-${attachments.value.length}`,
          name: frame.name,
          type: frame.type,
          size: frame.size,
          url: URL.createObjectURL(frame),
          file: frame,
          videoFrameFor: id,
        })
      }
    })
    .catch(() => {
      // Keep the original video attachment. Coding agents can still inspect its local path.
    })
    .finally(() => {
      pendingVideoFrameJobs.delete(job)
      isPreparingAttachments.value = pendingVideoFrameJobs.size > 0
    })
  pendingVideoFrameJobs.add(job)
  isPreparingAttachments.value = true
}

function addFiles(files: File[]) {
  for (const file of files) addFile(file)
  if (files.length > 0) textareaRef.value?.focus()
}

function handleAttachClick() {
  fileInputRef.value?.click()
}

function handleFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  if (!input.files) return
  addFiles(Array.from(input.files))
  input.value = ''
}

// --- Paste files ---

function handlePaste(e: ClipboardEvent) {
  const files = extractClipboardFiles(e.clipboardData)
  if (!files.length) return
  e.preventDefault()
  addFiles(files)
}

// --- Drag and drop ---

function handleDragOver(e: DragEvent) {
  e.preventDefault()
}

function handleDragEnter(e: DragEvent) {
  e.preventDefault()
  if (e.dataTransfer?.types.includes('Files')) {
    dragCounter.value++
    isDragging.value = true
  }
}

function handleDragLeave() {
  dragCounter.value--
  if (dragCounter.value <= 0) {
    dragCounter.value = 0
    isDragging.value = false
  }
}

function handleDrop(e: DragEvent) {
  e.preventDefault()
  dragCounter.value = 0
  isDragging.value = false
  const files = Array.from(e.dataTransfer?.files || [])
  if (!files.length) return
  addFiles(files)
}

/**
 * Put the caret in the composer so the next keystroke lands in the message box.
 * Refused on a phone, where taking focus raises the on-screen keyboard over the
 * conversation the user just opened.
 */
function focusComposer() {
  if (isMobileViewport.value) return
  nextTick(() => textareaRef.value?.focus())
}

defineExpose({ addFiles, focusComposer })

// --- Send ---

function handleStop() {
  if (!sendButtonIsStop.value || props.stopDisabled || stopPending.value) return
  if (props.stopControl) void props.stopControl.request()
  else chatStore.stopStreaming()
}

async function handleSend() {
  if (props.sendDisabled || submitting.value) return
  if (isPreparingAttachments.value) {
    if (sendAwaitingAttachments) return
    sendAwaitingAttachments = true
    try {
      while (pendingVideoFrameJobs.size > 0) {
        await Promise.allSettled([...pendingVideoFrameJobs])
      }
    } finally {
      sendAwaitingAttachments = false
    }
  }
  const text = inputText.value.trim()
  if (!text && attachments.value.length === 0) return
  if (isBridgeSession.value && text === '/skill' && attachments.value.length === 0) {
    void openSkillPicker()
    return
  }
  if (isBridgeSession.value && attachments.value.length === 0 && /^\/bundles$/i.test(text)) {
    void openBundlePicker()
    return
  }
  if (isBridgeSession.value && attachments.value.length === 0 && /^\/bundles\s+create$/i.test(text)) {
    openBundleCreator()
    return
  }

  const files = attachments.value.length > 0 ? [...attachments.value] : undefined
  if (props.submit) {
    submitting.value = true
    try {
      if (!await props.submit(text, files)) return
    } finally {
      submitting.value = false
    }
  } else {
    chatStore.sendMessage(text, files)
  }
  inputText.value = ''
  saveDraftForActiveSession('')
  previewAttachment.value = null
  attachments.value = []
  slashActive.value = false

  if (textareaRef.value) {
    if (textareaHeight.value !== null) {
      textareaRef.value.style.height = `${textareaHeight.value}px`
    } else {
      textareaRef.value.style.height = 'auto'
      nextTick(() => autoSizeTextarea(textareaRef.value))
    }
  }
}

function handleCompositionStart() {
  isComposing.value = true
}

function handleCompositionEnd() {
  requestAnimationFrame(() => {
    isComposing.value = false
    updateSlashState()
  })
}

function isImeEnter(e: KeyboardEvent): boolean {
  return isComposing.value || e.isComposing || e.keyCode === 229
}

function handleKeydown(e: KeyboardEvent) {
  if (slashActive.value && filteredBridgeCommands.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      slashActiveIndex.value = (slashActiveIndex.value + 1) % filteredBridgeCommands.value.length
      scrollCommandIntoView()
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      slashActiveIndex.value = (slashActiveIndex.value - 1 + filteredBridgeCommands.value.length) % filteredBridgeCommands.value.length
      scrollCommandIntoView()
      return
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      selectBridgeCommand(filteredBridgeCommands.value[slashActiveIndex.value])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      slashActive.value = false
      return
    }
  }

  if (isImeEnter(e)) return
  // Soft keyboards cannot send Shift+Enter (W3C uievents#542), so on touch
  // devices Enter inserts a newline and the send button submits instead.
  if (!enterShouldSendMessage(e)) return

  e.preventDefault()
  handleSend()
}

function handleInput(e: Event) {
  const el = e.target as HTMLTextAreaElement
  if (!isComposing.value) updateSlashState()
  // 用户手动拖拽自定义高度时，不覆盖
  if (textareaHeight.value !== null) return
  autoSizeTextarea(el)
}

function handleCommandHover(index: number) {
  slashActiveIndex.value = index
}

function onDocumentMousedown(e: MouseEvent) {
  if (!slashActive.value) return
  const target = e.target as HTMLElement
  if (!target.closest('.slash-command-dropdown') && !target.closest('.input-wrapper')) {
    slashActive.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMousedown)
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocumentMousedown)
  window.removeEventListener('resize', syncViewport)
})

function removeAttachment(id: string) {
  const removedIds = new Set([id])
  for (const attachment of attachments.value) {
    if (attachment.videoFrameFor === id) removedIds.add(attachment.id)
  }
  const removed = attachments.value.filter(attachment => removedIds.has(attachment.id))
  if (previewAttachment.value && removedIds.has(previewAttachment.value.id)) {
    previewAttachment.value = null
  }
  for (const attachment of removed) URL.revokeObjectURL(attachment.url)
  attachments.value = attachments.value.filter(attachment => !removedIds.has(attachment.id))
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

function isImage(type: string): boolean {
  return type.startsWith('image/')
}

function openAttachmentPreview(attachment: Attachment) {
  if (!isImage(attachment.type)) return
  previewAttachment.value = attachment
}
</script>

<template>
  <div class="chat-input-area">
    <slot name="before-context-usage" />

    <div
      class="input-wrapper"
      :class="{
        'drag-over': isDragging,
        'has-context-row': showContextUsage,
      }"
      @dragover="handleDragOver"
      @dragenter="handleDragEnter"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
      @mousedown="focusTextareaFromInputWrapper"
    >
      <input
        ref="fileInputRef"
        type="file"
        multiple
        class="file-input-hidden"
        @change="handleFileChange"
      />
      <div
        class="resize-handle"
        :title="t('chat.inputHeightResizeHint')"
        @mousedown="startResize"
        @dblclick="resetTextareaHeight"
      >
        <span class="resize-handle-grip" aria-hidden="true" />
      </div>

      <div v-if="showContextUsage" class="context-usage-row">
        <span class="context-info" :class="{ 'context-warning': showContextLimit && usagePercent > 80 }">
          <template v-if="showSessionUsage">{{ t('chat.sessionUsage') }} </template>
          {{ formatTokens(totalTokens) }}
          <template v-if="showContextLimit">
            /
            <NTooltip trigger="hover" :disabled="isMobileViewport">
              <template #trigger>
                <span class="context-limit-editable" @click="handleEditContextLimit">
                  {{ formatTokens(contextLength) }}
                </span>
              </template>
              <span>{{ t('chat.contextClickToEdit') }}</span>
            </NTooltip>
            · {{ t('chat.contextRemaining') }} {{ formatTokens(remainingTokens) }}
          </template>
        </span>
        <div v-if="showContextLimit && totalTokens != null" class="context-bar">
          <div
            class="context-bar-fill"
            :class="{
              'context-bar-warn': usagePercent > 60 && usagePercent <= 80,
              'context-bar-danger': usagePercent > 80,
            }"
            :style="{ width: `${usagePercent}%` }"
          />
        </div>
      </div>

      <div v-if="activeMessageReference" class="message-reference-preview">
        <svg class="message-reference-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="9 14 4 9 9 4" />
          <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
        </svg>
        <span class="message-reference-text">{{ messageReferencePreview }}</span>
        <button
          type="button"
          class="message-reference-remove"
          :aria-label="t('chat.cancelReference')"
          :title="t('chat.cancelReference')"
          @click.stop="clearMessageReference"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <!-- Attachment previews -->
      <div v-if="visibleAttachments.length > 0" class="attachment-previews">
        <div
          v-for="att in visibleAttachments"
          :key="att.id"
          class="attachment-preview"
          :class="{ image: isImage(att.type), 'has-context': !!att.context }"
        >
          <template v-if="isImage(att.type)">
            <button
              type="button"
              class="attachment-thumb-button"
              :aria-label="att.name"
              @click="openAttachmentPreview(att)"
            >
              <img :src="att.url" :alt="att.name" class="attachment-thumb" />
            </button>
          </template>
          <template v-else>
            <div class="attachment-file">
              <span class="attachment-file-icon" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
              </span>
              <span class="attachment-file-meta">
                <span class="file-name">{{ att.name }}</span>
                <span class="file-size">{{ formatSize(att.size) }}</span>
              </span>
            </div>
          </template>
          <details v-if="att.context" class="attachment-context">
            <summary>{{ t('browser.selectionData') }}</summary>
            <pre>{{ att.context }}</pre>
          </details>
          <button
            type="button"
            class="attachment-remove"
            :aria-label="t('chat.removeAttachment', { name: att.name })"
            :title="t('chat.removeAttachment', { name: att.name })"
            @click.stop="removeAttachment(att.id)"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </div>

      <textarea
        ref="textareaRef"
        v-model="inputText"
        :readonly="submitting"
        class="input-textarea"
        dir="auto"
        :style="textareaStyle"
        :placeholder="inputPlaceholder"
        rows="1"
        :enterkeyhint="isMobileViewport ? 'enter' : 'send'"
        @keydown="handleKeydown"
        @compositionstart="handleCompositionStart"
        @compositionend="handleCompositionEnd"
        @input="handleInput"
        @paste="handlePaste"
      ></textarea>
      <div class="input-toolbar">
        <!-- Bottom bar: attach + input settings + actions -->
        <div class="input-top-bar">
          <NTooltip trigger="hover" :disabled="isMobileViewport">
            <template #trigger>
              <NButton quaternary size="tiny" @click="handleAttachClick" circle class="toolbar-icon-button" :aria-label="t('chat.attachFiles')">
                <template #icon>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
                </template>
              </NButton>
            </template>
            {{ t('chat.attachFiles') }}
          </NTooltip>

          <slot name="after-attach" />

          <NPopover
            v-if="showPermissionAction"
            v-model:show="showPermissionPopover"
            trigger="click"
            placement="top-start"
            :disabled="permissionDisabled || submitting"
          >
            <template #trigger>
              <NTooltip trigger="hover" :disabled="isMobileViewport || showPermissionPopover">
                <template #trigger>
                  <NButton
                    quaternary
                    size="tiny"
                    :circle="isMobileViewport"
                    class="permission-mode-button"
                    :class="permissionMode === 'ask' ? 'permission-mode-button--ask' : 'permission-mode-button--full-access'"
                    :disabled="permissionDisabled || submitting"
                    :aria-label="`${t('chat.permissionMode')}: ${permissionModeLabel}`"
                    aria-haspopup="menu"
                    :aria-expanded="showPermissionPopover"
                    @keydown.esc.stop="showPermissionPopover = false"
                  >
                    <template #icon>
                      <svg class="permission-mode-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M12 2.8 4.8 5.8v5.5c0 4.6 3.1 8.8 7.2 9.9 4.1-1.1 7.2-5.3 7.2-9.9V5.8L12 2.8Z"/>
                        <path v-if="permissionMode === 'ask'" d="m9.2 12.2 1.9 1.9 3.9-4.1"/>
                        <path v-else d="M12 8.2v3.6M12 15.2h.01"/>
                      </svg>
                    </template>
                    <template v-if="!isMobileViewport" #default>
                      <span class="permission-mode-label">{{ permissionModeLabel }}</span>
                    </template>
                  </NButton>
                </template>
                {{ t('chat.permissionMode') }}: {{ permissionModeLabel }}
              </NTooltip>
            </template>

            <div class="permission-mode-popover" role="radiogroup" :aria-label="t('chat.permissionMode')" @keydown.esc.stop="showPermissionPopover = false">
              <div class="permission-mode-popover-heading">{{ draft ? t('chat.permissionMode') : t('chat.permissionModeNextTurn') }}</div>
              <button
                type="button"
                role="radio"
                class="permission-mode-option"
                :class="{ active: permissionMode === 'full_access' }"
                :aria-checked="permissionMode === 'full_access'"
                :disabled="permissionDisabled || submitting"
                @click="selectPermissionMode('full_access')"
              >
                <span class="permission-mode-option-copy">
                  <span class="permission-mode-option-title">{{ t('chat.permissionModeFullAccess') }}</span>
                  <span class="permission-mode-option-desc">{{ t('chat.permissionModeFullAccessHint') }}</span>
                </span>
                <span class="permission-mode-option-check" aria-hidden="true">{{ permissionMode === 'full_access' ? '✓' : '' }}</span>
              </button>
              <button
                type="button"
                role="radio"
                class="permission-mode-option"
                :class="{ active: permissionMode === 'ask', disabled: askPermissionDisabled }"
                :aria-checked="permissionMode === 'ask'"
                :disabled="permissionDisabled || submitting || askPermissionDisabled"
                @click="selectPermissionMode('ask')"
              >
                <span class="permission-mode-option-copy">
                  <span class="permission-mode-option-title">{{ t('chat.permissionModeAsk') }}</span>
                  <span class="permission-mode-option-desc">{{ askPermissionDisabled ? t('chat.permissionModeAskUnsupported') : t('chat.permissionModeAskHint') }}</span>
                </span>
                <span class="permission-mode-option-check" aria-hidden="true">{{ permissionMode === 'ask' ? '✓' : '' }}</span>
              </button>
            </div>
          </NPopover>

          <ScreenshotButton :key="chatStore.activeSessionId || 'new'" :mobile="isMobileViewport" @capture="file => addFiles([file])" />

          <NDropdown
            v-if="!hideSettings"
            trigger="click"
            :options="inputSettingsOptions"
            :show-arrow="true"
            @select="handleInputSettingsSelect"
          >
            <NTooltip trigger="hover" :disabled="isMobileViewport">
              <template #trigger>
                <NButton
                  quaternary
                  size="tiny"
                  :circle="isMobileViewport"
                  class="input-settings-button"
                  :aria-label="t('sidebar.settings')"
                >
                  <template #icon>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="12" cy="12" r="3"/>
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06A2 2 0 1 1 7.04 4.3l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.2.6.77 1 1.4 1H21a2 2 0 1 1 0 4h-.09c-.63 0-1.2.4-1.51 1Z"/>
                    </svg>
                  </template>
                  <template v-if="!isMobileViewport" #default>
                    <span class="input-settings-label">{{ t('sidebar.settings') }}</span>
                    <svg class="toolbar-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
                  </template>
                </NButton>
              </template>
              {{ t('sidebar.settings') }}
            </NTooltip>
          </NDropdown>

          <NTooltip trigger="hover" :disabled="isMobileViewport">
            <template #trigger>
              <NButton
                quaternary
                size="tiny"
                class="input-model-button"
                :disabled="props.modelDisabled"
                :title="isMobileViewport ? undefined : props.modelLabel || t('models.selectModel')"
                :aria-label="props.modelLabel || t('models.selectModel')"
                aria-haspopup="dialog"
                :aria-expanded="props.modelExpanded"
                @click="handleModelButtonClick"
              >
                <template #icon>
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.75"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <circle cx="12" cy="12" r="3" />
                    <path d="M12 1v4" />
                    <path d="M12 19v4" />
                    <path d="M1 12h4" />
                    <path d="M19 12h4" />
                    <path d="M4.22 4.22l2.83 2.83" />
                    <path d="M16.95 16.95l2.83 2.83" />
                    <path d="M4.22 19.78l2.83-2.83" />
                    <path d="M16.95 7.05l2.83-2.83" />
                  </svg>
                </template>
                <span class="input-model-label">{{ compactModelLabel }}</span>
                <svg class="toolbar-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
              </NButton>
            </template>
            {{ props.modelLabel || t('models.selectModel') }}
          </NTooltip>

          <NPopover
            v-if="(!draft || draftConfig) && !isMoaSession && (!isGlobalCodingAgentSession || supportsNativeReasoning || currentReasoningEffort)"
            v-model:show="showReasoningEffort"
            trigger="click"
            placement="top"
            :disabled="!canEditReasoningEffort"
          >
            <template #trigger>
              <NTooltip trigger="hover" :disabled="isMobileViewport || showReasoningEffort">
                <template #trigger>
                  <NButton
                    quaternary
                    size="tiny"
                    class="reasoning-effort-button"
                    :disabled="submitting || (draft && modelDisabled) || !canEditReasoningEffort"
                    :class="{ active: !!currentReasoningEffort }"
                    :aria-label="`${t('chat.reasoningEffort.tooltip')}: ${reasoningEffortLabel}`"
                    @keydown.esc.stop="showReasoningEffort = false"
                  >
                    <template #icon>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2Z"/>
                        <path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2Z"/>
                      </svg>
                    </template>
                    <span class="reasoning-effort-label">{{ reasoningEffortLabel }}</span>
                    <svg v-if="canEditReasoningEffort && !isMobileViewport" class="toolbar-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
                  </NButton>
                </template>
                {{ t('chat.reasoningEffort.tooltip') }}: {{ reasoningEffortLabel }}
              </NTooltip>
            </template>

            <div class="reasoning-effort-slider-popover" :style="reasoningEffortAccentStyle" @keydown.esc.stop="showReasoningEffort = false">
              <div class="reasoning-effort-slider-heading">
                <span>{{ t('chat.reasoningEffort.tooltip') }}</span>
                <strong>{{ reasoningEffortLabel }}</strong>
              </div>
              <NSlider
                class="reasoning-effort-slider"
                :class="{ 'reasoning-effort-slider--max': currentReasoningEffort === 'max' }"
                :value="reasoningEffortSliderValue"
                :min="0"
                :max="reasoningEffortOptions.length - 1"
                :disabled="!canEditReasoningEffort || reasoningEffortOptions.length <= 1"
                :step="1"
                :format-tooltip="reasoningEffortSliderLabel"
                @update:value="onReasoningEffortSliderChange"
              />
              <div class="reasoning-effort-slider-range" aria-hidden="true">
                <span>{{ reasoningEffortOptions[0].label }}</span>
                <span>{{ reasoningEffortOptions[reasoningEffortOptions.length - 1].label }}</span>
              </div>
              <div class="reasoning-effort-slider-hint">
                {{ t('chat.reasoningEffort.dragHint', { count: reasoningEffortOptions.length }) }}
              </div>
            </div>
          </NPopover>

        </div>
        <div class="input-actions">
          <VoiceDialogueControls
            :status="voiceInput.dialogue.status.value"
            :transcript="voiceInput.transcript.value"
            :error="voiceInput.error.value"
            :events="voiceInput.dialogue.events.value"
            :on-start="voiceInput.start"
            :on-stop="voiceInput.stop"
            :on-cancel="voiceInput.cancel"
          />
          <NButton
            size="medium"
            type="primary"
            circle
            class="send-button"
            :class="{ 'send-button--stop': sendButtonIsStop }"
            :disabled="sendButtonIsStop ? (stopDisabled || stopPending) : !canSend || sendDisabled || submitting"
            :aria-busy="sendButtonIsStop && stopPending"
            :aria-label="sendButtonIsStop ? t('chat.stop') : t('chat.send')"
            @click="sendButtonIsStop ? handleStop() : handleSend()"
          >
            <template #icon>
              <svg
                v-if="sendButtonIsStop"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
              </svg>
              <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
            </template>
            <span class="visually-hidden">{{ sendButtonIsStop ? t('chat.stop') : t('chat.send') }}</span>
          </NButton>
        </div>
      </div>

      <div v-if="isDragging" class="drag-over-overlay" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <span>{{ t('chat.dropFilesHint') }}</span>
      </div>
    </div>

    <ImagePreviewOverlay
      v-if="previewAttachment"
      :src="previewAttachment.url"
      :alt="previewAttachment.name"
      @close="previewAttachment = null"
    />

    <Transition name="dropdown-fade">
      <div
        v-if="slashActive && filteredBridgeCommands.length > 0"
        ref="commandDropdownRef"
        class="slash-command-dropdown"
      >
        <div
          v-for="(command, i) in filteredBridgeCommands"
          :key="command.key"
          class="slash-command-item"
          :class="{ active: i === slashActiveIndex }"
          @mousedown.prevent="selectBridgeCommand(command)"
          @mouseenter="handleCommandHover(i)"
        >
          <span class="slash-command-name">/{{ command.name }}</span>
          <span v-if="command.args" class="slash-command-args">{{ command.args }}</span>
          <span class="slash-command-desc">{{ command.description }}</span>
        </div>
      </div>
    </Transition>

    <NModal
      v-model:show="showSkillPicker"
      :title="t('skills.title')"
      :mask-closable="true"
      preset="card"
      style="width: min(620px, calc(100vw - 32px))"
    >
      <div v-if="showSkillPicker" class="skill-picker-modal">
        <input
          v-model="skillSearch"
          class="skill-picker-search"
          :placeholder="t('skills.searchPlaceholder')"
          type="search"
        />
        <div class="skill-picker-list">
          <div v-if="skillPickerLoading" class="skill-picker-empty">
            <NSpin size="small" :description="t('common.loading')" />
          </div>
          <template v-else>
            <div
              v-for="skill in filteredSkillPickerItems"
              :key="skill.key"
              role="button"
              tabindex="0"
              class="skill-picker-item"
              @click="selectSkill(skill)"
              @keydown.enter.prevent="selectSkill(skill)"
              @keydown.space.prevent="selectSkill(skill)"
            >
              <div class="skill-picker-command">/skill {{ skill.commandName }}</div>
              <div class="skill-picker-name">{{ skill.name }}</div>
              <div class="skill-picker-desc">{{ skill.description }}</div>
            </div>
          </template>
          <div v-if="!skillPickerLoading && filteredSkillPickerItems.length === 0" class="skill-picker-empty">
            {{ skillSearch ? t('skills.noMatch') : t('skills.noSkills') }}
          </div>
        </div>
      </div>
    </NModal>

    <NModal
      v-model:show="showBundlePicker"
      :title="t('chat.bundlePicker.title')"
      :mask-closable="true"
      preset="card"
      style="width: min(620px, calc(100vw - 32px))"
    >
      <div v-if="showBundlePicker" class="skill-picker-modal">
        <div class="bundle-picker-toolbar">
          <input
            v-model="bundleSearch"
            class="skill-picker-search"
            :placeholder="t('chat.bundlePicker.searchPlaceholder')"
            type="search"
          />
          <NButton type="primary" @click="openBundleCreator">
            {{ t('chat.bundlePicker.create') }}
          </NButton>
        </div>
        <div class="skill-picker-list">
          <div v-if="bundlePickerLoading" class="skill-picker-empty">
            <NSpin size="small" :description="t('common.loading')" />
          </div>
          <template v-else>
            <div
              v-for="bundle in filteredBundles"
              :key="bundle.commandName"
              class="skill-picker-item bundle-picker-item"
            >
              <button type="button" class="bundle-picker-select" @click="selectBundle(bundle)">
                <span class="skill-picker-command">/bundles {{ bundle.commandName }}</span>
                <span class="skill-picker-name">{{ bundle.name }}</span>
                <span v-if="bundle.description" class="skill-picker-desc">
                  {{ bundle.description }}
                </span>
                <span class="bundle-picker-skills">
                  {{ t('chat.bundlePicker.skillsLabel') }}:
                  {{ bundle.skills.length > 0 ? bundle.skills.join(', ') : t('chat.bundlePicker.noSkills') }}
                </span>
              </button>
              <button
                type="button"
                class="bundle-picker-delete"
                :disabled="deletingBundleCommand === bundle.commandName"
                :aria-label="t('chat.bundlePicker.deleteBundle', { name: bundle.name })"
                :title="t('chat.bundlePicker.deleteBundle', { name: bundle.name })"
                @mousedown.stop
                @click.stop="confirmDeleteBundle(bundle)"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 6h18" />
                  <path d="M8 6V4h8v2" />
                  <path d="M19 6l-1 14H6L5 6" />
                  <path d="M10 11v5M14 11v5" />
                </svg>
              </button>
            </div>
          </template>
          <div v-if="!bundlePickerLoading && filteredBundles.length === 0" class="skill-picker-empty">
            {{ bundleSearch ? t('chat.bundlePicker.noMatch') : t('chat.bundlePicker.noBundles') }}
          </div>
        </div>
      </div>
    </NModal>

    <BundleCreateModal
      v-if="showBundleCreator"
      :key="currentSkillsKey()"
      :profile="currentSkillsKey()"
      @close="showBundleCreator = false"
      @created="handleBundleCreated"
    />

    <!-- Context Length Edit Modal -->
    <NModal
      v-model:show="showContextEditModal"
      :title="t('chat.contextEditTitle')"
      :mask-closable="true"
      preset="card"
      style="width: 400px"
    >
      <div class="context-edit-content">
        <p class="context-edit-desc">
          {{ t('chat.contextEditDesc') }}
        </p>
        <NInputNumber
          v-model:value="editingContextLimit"
          :min="1000"
          :max="10000000"
          :step="1000"
          :show-button="false"
          :placeholder="t('chat.contextEditPlaceholder')"
          style="width: 100%"
        >
          <template #suffix>
            <span class="context-edit-suffix">tokens</span>
          </template>
        </NInputNumber>
        <div class="context-edit-hint">
          {{ t('chat.contextEditHint') }}
        </div>
      </div>
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px;">
          <NButton @click="showContextEditModal = false" :disabled="isSavingContextLimit">
            {{ t('chat.contextEditCancel') }}
          </NButton>
          <NButton type="primary" @click="saveContextLimit" :loading="isSavingContextLimit">
            {{ t('chat.contextEditSave') }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.chat-input-area {
  position: relative;
  z-index: 80;
  padding: calc(6px * var(--spacing-scale, 1)) calc(14px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border-top: 0;
  background-color: var(--theme-content-bg, $bg-main-surface);
  flex-shrink: 0;
}

.context-edit-desc {
  margin-bottom: 16px;
  color: $text-secondary;
}

.context-edit-suffix {
  color: $text-muted;
}

.context-edit-hint {
  margin-top: 12px;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
}

.input-top-bar {
  display: flex;
  align-items: center;
  gap: calc(4px * var(--spacing-scale, 1));
  min-width: 0;
  flex: 1;
  padding: 0;
}

.toolbar-icon-button,
.input-settings-button,
.input-model-button,
.reasoning-effort-button,
.permission-mode-button {
  height: 28px;
  min-height: 28px;
  border-radius: 999px;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  transition: background-color $transition-fast, color $transition-fast;

  :deep(.n-button__state-border),
  :deep(.n-button__border),
  :deep(.n-button__ripple) {
    display: none;
  }
}

.toolbar-icon-button {
  width: 28px;
  min-width: 28px;
  color: $text-secondary;

  &:hover:not(:disabled) {
    color: $text-primary;
  }
}

.input-settings-button {
  color: $text-secondary;
  padding: 0 calc(8px * var(--spacing-scale, 1)) 0 calc(7px * var(--spacing-scale, 1));

  :deep(.n-button__content) {
    gap: calc(4px * var(--spacing-scale, 1));
  }

  &:hover:not(:disabled) {
    color: $text-primary;
  }
}

.input-model-button {
  color: $text-secondary;
  max-width: 210px;
  min-width: 0;
  flex: 0 1 auto;
  padding: 0 calc(6px * var(--spacing-scale, 1)) 0 calc(8px * var(--spacing-scale, 1));

  :deep(.n-button__content) {
    gap: calc(4px * var(--spacing-scale, 1));
    min-width: 0;
  }

  &:hover:not(:disabled) {
    color: $text-primary;
  }
}

.input-model-label {
  display: inline-block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: top;
  white-space: nowrap;
}

.reasoning-effort-button {
  color: $text-secondary;
  padding: 0 calc(6px * var(--spacing-scale, 1)) 0 calc(8px * var(--spacing-scale, 1));

  :deep(.n-button__content) {
    gap: calc(4px * var(--spacing-scale, 1));
    min-width: 0;
  }

  &:hover:not(:disabled) {
    color: $text-primary;
  }
}

.reasoning-effort-label {
  display: inline-block;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: top;
  white-space: nowrap;
}

.reasoning-effort-slider-popover {
  width: min(320px, calc(100vw - 64px));
  padding: calc(4px * var(--spacing-scale, 1)) calc(2px * var(--spacing-scale, 1)) calc(2px * var(--spacing-scale, 1));
}

.reasoning-effort-slider-heading,
.reasoning-effort-slider-range {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(16px * var(--spacing-scale, 1));
}

.reasoning-effort-slider-hint {
  margin-top: 6px;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  text-align: center;
}

.reasoning-effort-slider-heading {
  margin-bottom: 10px;
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);

  strong {
    color: var(--reasoning-effort-accent-color);
    font-weight: 600;
  }
}

.reasoning-effort-slider {
  --n-handle-size: 24px !important;
  --n-rail-height: 10px !important;
  --reasoning-effort-gradient-width: min(314px, calc(100vw - 70px));
  margin: 0 3px;

  :deep(.n-slider-rail) {
    background: rgba(var(--text-primary-rgb), 0.14);
  }

  :deep(.n-slider-rail__fill) {
    background: linear-gradient(
      90deg,
      #38bdf8 0%,
      #22d3ee 20%,
      #34d399 40%,
      #facc15 62%,
      #fb923c 82%,
      #ef4444 100%
    );
    background-position: left center;
    background-repeat: no-repeat;
    background-size: var(--reasoning-effort-gradient-width) 100%;
    box-shadow: 0 0 8px rgba(56, 189, 248, 0.24);
  }

  :deep(.n-slider-handle) {
    border: 2px solid rgba(255, 255, 255, 0.92);
    background: #f8fafc;
    box-shadow: 0 2px 8px rgba(24, 18, 44, 0.38);
  }
}

.reasoning-effort-slider--max {
  :deep(.n-slider-handle) {
    position: relative;
    overflow: hidden;
    isolation: isolate;
    border-radius: 50%;
    border-color: rgba(255, 255, 255, 0.96);
    background:
      radial-gradient(circle at 24% 24%, #38bdf8 0 14%, transparent 34%),
      radial-gradient(circle at 78% 22%, #facc15 0 15%, transparent 36%),
      radial-gradient(circle at 78% 78%, #ef4444 0 16%, transparent 38%),
      radial-gradient(circle at 22% 76%, #34d399 0 15%, transparent 36%),
      conic-gradient(from 30deg, #22d3ee, #34d399, #facc15, #fb923c, #ef4444, #a855f7, #38bdf8, #22d3ee);
    background-size: 150% 150%, 145% 145%, 155% 155%, 145% 145%, 180% 180%;
    box-shadow:
      0 0 0 1px rgba(255, 255, 255, 0.38),
      0 0 12px rgba(239, 68, 68, 0.46),
      0 3px 9px rgba(24, 18, 44, 0.44);
    animation: reasoning-effort-max-liquid 3.6s ease-in-out infinite;
  }

  :deep(.n-slider-handle::after) {
    content: '';
    position: absolute;
    inset: 2px 5px 11px 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.5);
    filter: blur(1px);
    animation: reasoning-effort-max-highlight 2.8s ease-in-out infinite;
  }
}

@keyframes reasoning-effort-max-liquid {
  0%, 100% {
    background-position: 0% 20%, 100% 0%, 100% 100%, 0% 100%, 50% 50%;
    background-size: 150% 150%, 145% 145%, 155% 155%, 145% 145%, 180% 180%;
  }

  33% {
    background-position: 65% 0%, 55% 70%, 30% 100%, 0% 35%, 100% 35%;
    background-size: 175% 135%, 135% 175%, 165% 140%, 140% 165%, 210% 170%;
  }

  66% {
    background-position: 100% 70%, 20% 100%, 0% 35%, 75% 0%, 0% 70%;
    background-size: 135% 175%, 170% 140%, 140% 170%, 170% 135%, 170% 210%;
  }
}

@keyframes reasoning-effort-max-highlight {
  0%, 100% {
    opacity: 0.72;
    transform: translate(-1px, -1px) rotate(0deg);
  }

  50% {
    opacity: 0.42;
    transform: translate(3px, 2px) rotate(180deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .reasoning-effort-slider--max {
    :deep(.n-slider-handle),
    :deep(.n-slider-handle::after) {
      animation: none;
    }
  }
}

.reasoning-effort-slider-range {
  margin-top: 4px;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 10 / 14);
}

.toolbar-chevron {
  flex: 0 0 12px;
  color: $text-muted;
}

.context-usage-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
  position: relative;
  width: 100%;
  min-width: 0;
  padding: 0 0 calc(7px * var(--spacing-scale, 1));
  margin-bottom: calc(2px * var(--spacing-scale, 1));
  border-bottom: var(--border-width, 1px) solid rgba(var(--text-primary-rgb), 0.06);
  color: $text-muted;
  cursor: default;
}

.context-info {
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-variant-numeric: tabular-nums;
  color: inherit;
  min-width: 0;
  white-space: nowrap;

  &.context-warning {
    color: var(--warning);
  }
}

.context-limit-editable {
  cursor: pointer;
  border-bottom: var(--border-width, 1px) dashed rgba(var(--text-muted-rgb), 0.45);
  transition: color 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
  padding: 0 calc(2px * var(--spacing-scale, 1));
  border-radius: var(--radius-component, 3px);

  &:hover {
    color: $text-primary;
    border-bottom-color: $text-secondary;
    background: var(--bg-hover);
  }
}

.context-bar {
  width: 68px;
  height: 4px;
  flex-shrink: 0;
  background: rgba(var(--text-muted-rgb), 0.2);
  border-radius: 999px;
  overflow: hidden;
}

.context-bar-fill {
  height: 100%;
  background: linear-gradient(
    90deg,
    rgba(var(--text-muted-rgb), 0.5),
    rgba(var(--text-muted-rgb), 0.88)
  );
  border-radius: 999px;
  transition: width 0.3s ease;

  &.context-bar-warn {
    background: linear-gradient(90deg, rgba(var(--warning-rgb), 0.78), var(--warning));
  }

  &.context-bar-danger {
    background: linear-gradient(90deg, rgba(var(--error-rgb), 0.82), var(--error));
  }
}

.dark .context-limit-editable {
  color: var(--text-secondary);
}

@media (max-width: 768px) {
  .chat-input-area {
    --voice-overlay-mobile-bottom-offset: 146px;
    padding: 6px 8px calc(12px + env(safe-area-inset-bottom, 0px));
  }

  .input-top-bar {
    gap: calc(3px * var(--spacing-scale, 1));
  }

  .toolbar-icon-button,
  .input-settings-button,
  .permission-mode-button {
    width: 32px;
    min-width: 32px;
    height: 32px;
    min-height: 32px;
    padding: 0;

    :deep(.n-button__icon) {
      margin: 0;
    }
  }

  .input-model-button,
  .reasoning-effort-button {
    height: 32px;
    min-height: 32px;
  }

  .input-model-button {
    max-width: 118px;
    padding: 0 calc(5px * var(--spacing-scale, 1)) 0 calc(7px * var(--spacing-scale, 1));
  }

  .reasoning-effort-button {
    padding: 0 calc(7px * var(--spacing-scale, 1));
  }

  .reasoning-effort-label {
    max-width: 48px;
  }

  .reasoning-effort-slider-popover {
    width: min(240px, calc(100vw - 64px));
  }

  .reasoning-effort-slider {
    --reasoning-effort-gradient-width: min(234px, calc(100vw - 70px));
  }

  .context-info {
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: calc(var(--font-size-base, 14px) * 10.5 / 14);
    line-height: var(--line-height, calc(var(--font-size-base, 14px) * 14 / 14));
  }

  .context-bar {
    width: 44px;
    flex-shrink: 0;
  }
}

.attachment-previews {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(2px * var(--spacing-scale, 1)) 0 calc(4px * var(--spacing-scale, 1));
  cursor: default;
}

.attachment-preview {
  position: relative;
  border-radius: calc(var(--radius-sm, 6px) + 2px);
  overflow: hidden;
  background-color: rgba(var(--text-primary-rgb), 0.04);
  border: var(--border-width, 1px) solid rgba(var(--text-primary-rgb), 0.1);

  &.image {
    width: 68px;
    height: 68px;
  }

  &.image.has-context {
    width: min(420px, 100%);
    height: auto;
  }
}

.attachment-thumb {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.attachment-thumb-button {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: rgba(var(--text-primary-rgb), 0.03);
  cursor: zoom-in;
}

.attachment-preview.has-context .attachment-thumb {
  display: block;
  width: 100%;
  height: auto;
  max-height: 220px;
  object-fit: contain;
  background: var(--theme-input-bg, var(--bg-composer));
}

.attachment-preview.has-context .attachment-thumb-button {
  height: auto;
}

.attachment-context {
  padding: calc(7px * var(--spacing-scale, 1)) calc(9px * var(--spacing-scale, 1));
  border-top: var(--border-width, 1px) solid $border-color;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;

  summary { cursor: pointer; user-select: none; }
  pre { max-height: 180px; margin: 8px 0 0; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 10px/1.45 monospace; }
}

.attachment-file {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  height: 44px;
  padding: 0 calc(34px * var(--spacing-scale, 1)) 0 calc(10px * var(--spacing-scale, 1));
  min-width: 112px;
  max-width: 220px;
  color: $text-secondary;
}

.attachment-file-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: $radius-sm;
  background: rgba(var(--text-primary-rgb), 0.06);
  color: $text-secondary;
}

.attachment-file-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;

  .file-name {
    font-size: calc(var(--font-size-base, 14px) * 12 / 14);
    line-height: 1.25;
    color: $text-primary;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .file-size {
    font-size: calc(var(--font-size-base, 14px) * 10.5 / 14);
    line-height: 1.2;
    color: $text-muted;
  }
}

.attachment-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: none;
  background: rgba(var(--accent-primary-rgb), 0.72);
  color: var(--text-on-accent);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0.72;
  transition: opacity $transition-fast, transform $transition-fast;

  .attachment-preview:not(.image) & {
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
  }

  .attachment-preview:hover &,
  &:hover,
  &:focus-visible {
    opacity: 1;
  }

  &:focus-visible {
    outline: 2px solid $accent-primary;
    outline-offset: 1px;
  }
}

@media (hover: none) {
  .attachment-remove {
    width: 24px;
    height: 24px;
    opacity: 0.92;
  }
}

.file-input-hidden {
  display: none;
}

.input-wrapper {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: calc(6px * var(--spacing-scale, 1));
  width: 100%;
  min-height: 104px;
  background-color: var(--theme-input-bg, var(--bg-composer));
  border: var(--border-width, 1px) solid var(--theme-input-border, var(--composer-border-color));
  border-radius: var(--theme-input-radius, var(--radius-component, 14px));
  padding: calc(10px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  position: relative;
  cursor: text;
  box-shadow: var(--theme-input-shadow, var(--composer-shadow));
  transition: border-color $transition-fast, box-shadow $transition-fast, background-color $transition-fast;

  &:focus-within {
    border-color: var(--composer-border-focus-color);
    box-shadow: var(--theme-input-shadow, var(--composer-shadow-focus));
  }

  &:hover:not(:focus-within) {
    border-color: var(--composer-border-hover-color);
  }

  &.drag-over {
    border-color: $accent-primary;
    border-style: dashed;
  }

  .comic & {
    border-width: var(--border-width, var(--comic-border-width));
  }
}

.drag-over-overlay {
  position: absolute;
  inset: 4px;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: calc(8px * var(--spacing-scale, 1));
  border-radius: calc(var(--theme-input-radius, var(--radius-component, 14px)) - 4px);
  background: rgba(var(--accent-primary-rgb), 0.08);
  color: $text-primary;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 500;
  pointer-events: none;
}

.resize-handle {
  position: absolute;
  top: -5px;
  left: 16px;
  right: 16px;
  height: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: row-resize;
  z-index: 4;

  &:hover .resize-handle-grip,
  &:active .resize-handle-grip {
    opacity: 1;
    width: 44px;
    background: rgba(var(--accent-primary-rgb), 0.36);
  }
}

.resize-handle-grip {
  width: 32px;
  height: 3px;
  border-radius: 999px;
  background: rgba(var(--text-muted-rgb), 0.28);
  opacity: 0;
  transition: opacity $transition-fast, width $transition-fast, background-color $transition-fast;

  .input-wrapper:hover & {
    opacity: 0.7;
  }
}

.input-textarea {
  display: block;
  flex: 1 1 auto;
  width: 100%;
  background: none;
  border: none;
  outline: none;
  color: $text-primary;
  font-family: $font-ui;
  font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  line-height: var(--line-height, 1.55);
  resize: none;
  max-height: 400px;
  min-height: 44px;
  padding: calc(2px * var(--spacing-scale, 1)) 0;
  overflow-y: auto;

  @media (max-width: 768px) {
    font-size: calc(var(--font-size-base, 14px) * 16 / 14);
  }

  &::placeholder {
    color: var(--input-placeholder-color);
    opacity: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.message-reference-preview {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  min-width: 0;
  padding: calc(5px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  border-radius: $radius-md;
  background: rgba(var(--accent-primary-rgb), 0.06);
  cursor: default;
}

.message-reference-icon {
  flex: none;
  color: $text-muted;
}

.message-reference-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 18 / 14));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.message-reference-remove {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 24px;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: $text-muted;
  cursor: pointer;

  &:hover {
    color: $text-primary;
    background: var(--bg-hover);
  }
}

.input-actions {
  display: flex;
  gap: calc(6px * var(--spacing-scale, 1));
  flex-shrink: 0;
  align-items: center;
}

.input-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--spacing-scale, 1));
  margin-top: auto;
  min-height: 32px;
}

.permission-mode-button {
  color: $text-secondary;
  padding: 0 calc(9px * var(--spacing-scale, 1)) 0 calc(7px * var(--spacing-scale, 1));

  :deep(.n-button__content) {
    gap: calc(4px * var(--spacing-scale, 1));
  }

  svg {
    display: block;
    flex: none;
  }

  &:hover:not(:disabled) {
    color: $text-primary;
  }
}

.permission-mode-button--full-access {
  background: rgba(var(--warning-rgb), 0.1);

  .permission-mode-icon {
    color: var(--warning);
  }

  &:hover:not(:disabled) {
    background: rgba(var(--warning-rgb), 0.16);
  }
}

.permission-mode-button--ask {
  background: rgba(var(--success-rgb), 0.1);

  .permission-mode-icon {
    color: var(--success);
  }

  &:hover:not(:disabled) {
    background: rgba(var(--success-rgb), 0.16);
  }
}

.permission-mode-label {
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
}

.permission-mode-popover {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: min(268px, calc(100vw - 48px));
  padding: 2px 0;
}

.permission-mode-popover-heading {
  padding: 2px 8px 4px;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-weight: 500;
}

.permission-mode-option {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: $text-primary;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.14s ease;

  &:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  &.active {
    background: var(--bg-hover);
  }

  &:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
}

.permission-mode-option-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.permission-mode-option-title {
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  font-weight: 500;
  line-height: 1.3;
  color: $text-primary;
}

.permission-mode-option-desc {
  font-size: calc(var(--font-size-base, 14px) * 11.5 / 14);
  line-height: 1.35;
  color: $text-muted;
}

.permission-mode-option-check {
  flex: none;
  width: 14px;
  color: $accent-primary;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  text-align: right;
}

.send-button {
  width: 32px !important;
  min-width: 32px !important;
  height: 32px !important;
  padding: 0 !important;
  border: 0 !important;
  box-shadow: none !important;
  transition: transform $transition-fast, background-color $transition-fast, color $transition-fast;

  :deep(.n-button__icon) {
    margin: 0 !important;
  }

  :deep(.n-button__content) {
    display: none;
  }

  :deep(.n-button__border),
  :deep(.n-button__state-border),
  :deep(.n-button__ripple),
  :deep(.n-base-wave) {
    display: none;
  }

  &:active:not(:disabled) {
    transform: scale(0.94);
  }

  &:disabled {
    color: var(--text-muted);
    background-color: rgba(var(--text-primary-rgb), 0.1);
    opacity: 1;
  }
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.slash-command-dropdown {
  position: absolute;
  left: calc(14px * var(--spacing-scale, 1));
  right: calc(14px * var(--spacing-scale, 1));
  bottom: calc(100% + 2px);
  max-height: 240px;
  overflow-y: auto;
  background: var(--theme-overlay-bg, $bg-card);
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--theme-overlay-radius, var(--radius-component, 12px));
  box-shadow: var(--theme-overlay-shadow, var(--overlay-shadow));
  z-index: 30;
  padding: calc(4px * var(--spacing-scale, 1));
}

.slash-command-item {
  display: grid;
  grid-template-columns: auto auto 1fr;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(8px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  border-radius: $radius-sm;
  cursor: pointer;
  min-height: 36px;

  &.active,
  &:hover {
    background: rgba(var(--accent-primary-rgb), 0.1);
  }

}

.slash-command-name {
  font-family: var(--font-code, $font-code);
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  color: $accent-primary;
  white-space: nowrap;
}

.slash-command-args {
  font-family: var(--font-code, $font-code);
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  color: $text-muted;
  white-space: nowrap;
}

.slash-command-desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
}

.skill-picker-modal {
  display: flex;
  flex-direction: column;
  gap: calc(12px * var(--spacing-scale, 1));
}

.bundle-picker-toolbar {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));

  .skill-picker-search {
    min-width: 0;
    flex: 1;
  }
}

.skill-picker-search {
  width: 100%;
  height: 34px;
  padding: 0 calc(10px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: $radius-sm;
  background: var(--theme-input-bg, $bg-input);
  color: $text-primary;
  outline: none;
  font-family: $font-ui;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);

  &:focus {
    border-color: $accent-primary;
  }
}

.skill-picker-list {
  max-height: min(420px, 52vh);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
}

.skill-picker-item {
  display: block;
  flex: 0 0 76px;
  width: 100%;
  height: 76px;
  box-sizing: border-box;
  padding: calc(7px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid $border-color;
  border-radius: $radius-sm;
  background: $bg-secondary;
  color: $text-primary;
  text-align: start;
  cursor: pointer;
  overflow: hidden;
  outline: none;

  &:focus-visible,
  &:hover {
    border-color: rgba(var(--accent-primary-rgb), 0.5);
    background: rgba(var(--accent-primary-rgb), 0.08);
  }
}

.bundle-picker-item {
  position: relative;
  height: 96px;
  flex-basis: 96px;
  padding: 0;
  cursor: default;
}

.bundle-picker-select {
  display: block;
  width: 100%;
  height: 100%;
  padding: calc(7px * var(--spacing-scale, 1)) calc(42px * var(--spacing-scale, 1)) calc(7px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  border: 0;
  background: transparent;
  color: inherit;
  text-align: start;
  cursor: pointer;
  outline: none;
}

.bundle-picker-delete {
  position: absolute;
  top: 8px;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-component, 7px);
  background: transparent;
  color: $text-muted;
  cursor: pointer;

  &:hover,
  &:focus-visible {
    background: rgba(239, 68, 68, 0.12);
    color: #ef4444;
    outline: none;
  }

  &:disabled {
    cursor: wait;
    opacity: 0.45;
  }
}

.skill-picker-command {
  display: block;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-code, $font-code);
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 16 / 14));
  color: $accent-primary;
  white-space: nowrap;
}

.skill-picker-name,
.skill-picker-desc {
  display: block;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bundle-picker-skills {
  display: block;
  width: 100%;
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 16 / 14));
}

.skill-picker-name {
  margin-top: 3px;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 18 / 14));
  color: $text-primary;
}

.skill-picker-desc {
  margin-top: 3px;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, calc(var(--font-size-base, 14px) * 16 / 14));
  color: $text-secondary;
}

.skill-picker-empty {
  padding: calc(18px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  text-align: center;
  color: $text-muted;
  font-size: calc(var(--font-size-base, 14px) * 13 / 14);
}

@media (max-width: 768px) {
  .skill-picker-item {
    height: 76px;
  }

  .bundle-picker-item {
    height: 96px;
  }

  .input-wrapper {
    min-height: 92px;
    gap: calc(6px * var(--spacing-scale, 1));
    padding: calc(8px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  }

  .slash-command-dropdown {
    left: 8px;
    right: 8px;
  }

  .input-textarea {
    min-height: 28px;
  }

  .input-textarea::placeholder {
    font-size: calc(var(--font-size-base, 14px) * 14 / 14);
    line-height: var(--line-height, 1.4);
  }
}

.dropdown-fade-enter-active,
.dropdown-fade-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.dropdown-fade-enter-from,
.dropdown-fade-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

</style>
