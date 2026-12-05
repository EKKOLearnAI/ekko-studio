<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch, h } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NDropdown, NTooltip, type DropdownOption } from 'naive-ui'
import { useGroupChatStore } from '@/stores/hermes/group-chat'
import { useSettingsStore } from '@/stores/hermes/settings'
import { useToolTraceVisibility } from '@/composables/useToolTraceVisibility'
import { extractClipboardFiles } from '@/utils/clipboard-files'
import ImagePreviewOverlay from '@/components/hermes/chat/ImagePreviewOverlay.vue'
import ScreenshotButton from '@/components/hermes/chat/ScreenshotButton.vue'
import { buildMentionOptions, type MentionOption } from './mention-options'
import type { GroupChatMention } from '@/api/studio/group-chat'
import type { Attachment } from '@/stores/hermes/chat'
import { clampChatInputHeight, isMobileChatInputViewport } from '@/utils/chat-input-height'
import { enterShouldSendMessage } from '@/utils/device'
import VoiceDialogueControls from '@/components/hermes/chat/VoiceDialogueControls.vue'
import { normalizeComposerVoiceTranscript, useComposerVoiceInput } from '@/composables/useComposerVoiceInput'
import {
    clearGroupChatRoomDraft,
    loadGroupChatRoomDraft,
    saveGroupChatRoomDraft,
    type GroupChatTrackedMention,
} from './group-chat-room-drafts'

const { t } = useI18n()
const props = withDefaults(defineProps<{
    roomId?: string | null
    sendBlocked?: boolean
    allowAttachments?: boolean
    showSettings?: boolean
    allowAllMention?: boolean
}>(), {
    roomId: null,
    sendBlocked: false,
    allowAttachments: true,
    showSettings: true,
    allowAllMention: false,
})
const emit = defineEmits<{
    send: [content: string, attachments?: Attachment[], mentions?: GroupChatMention[]]
    'send-blocked': []
}>()
const store = useGroupChatStore()
const settingsStore = useSettingsStore()
const { toolTraceVisible, toggleToolTraceVisible } = useToolTraceVisibility()

const inputText = ref('')
const mentions = ref<GroupChatTrackedMention[]>([])
const previousInputText = ref('')
const textareaRef = ref<HTMLTextAreaElement>()
const dropdownRef = ref<HTMLDivElement>()
const fileInputRef = ref<HTMLInputElement>()
const attachments = ref<Attachment[]>([])
const previewAttachment = ref<Attachment | null>(null)
const isSending = ref(false)
const pendingSendRoomId = ref<string | null>(null)
const isDragging = ref(false)
const dragCounter = ref(0)
const isComposing = ref(false)
const activeMessageReference = computed(() => store.activeMessageReference)
const messageReferencePreview = computed(() =>
    activeMessageReference.value?.content.replace(/\s+/g, ' ').trim() || '',
)
const autoPlaySpeech = ref(false)
const inputSettingsOptions = computed<DropdownOption[]>(() => [
    {
        label: t('chat.autoPlaySpeech'),
        key: 'autoPlaySpeech',
        icon: () => h('span', {
            class: ['settings-check', { active: autoPlaySpeech.value }],
            'aria-hidden': 'true',
        }, autoPlaySpeech.value ? '✓' : ''),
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
const isMobileViewport = ref(typeof window !== 'undefined' ? isMobileChatInputViewport(window.innerWidth) : false)
const manualTextareaResize = ref(false)
const configuredTextareaHeight = computed(() =>
    isMobileViewport.value ? null : clampChatInputHeight(settingsStore.display.chat_input_height),
)
const inputPlaceholder = computed(() => t(isMobileViewport.value ? 'groupChat.inputPlaceholderMobile' : 'groupChat.inputPlaceholder'))

onMounted(() => {
    if (props.showSettings) {
        const saved = localStorage.getItem('autoPlaySpeech')
        if (saved !== null) {
            autoPlaySpeech.value = saved === 'true'
            store.setAutoPlaySpeech(autoPlaySpeech.value)
        }
    } else {
        autoPlaySpeech.value = false
        store.setAutoPlaySpeech(false)
    }
    syncViewport()
    window.addEventListener('resize', syncViewport)
    nextTick(() => {
        applyConfiguredTextareaHeight()
    })
})

watch(autoPlaySpeech, (value) => {
    localStorage.setItem('autoPlaySpeech', String(value))
    store.setAutoPlaySpeech(value)
})

function handleInputSettingsSelect(key: string | number) {
    if (key === 'autoPlaySpeech') {
        autoPlaySpeech.value = !autoPlaySpeech.value
        return
    }

    if (key === 'toolTrace') {
        toggleToolTraceVisible()
    }
}

watch(configuredTextareaHeight, () => {
    applyConfiguredTextareaHeight()
})

watch(() => settingsStore.display.chat_input_height, () => {
    manualTextareaResize.value = false
    applyConfiguredTextareaHeight()
})

watch(
    () => activeMessageReference.value?.id,
    (id) => {
        if (!id) return
        const reference = activeMessageReference.value
        const senderId = reference?.senderId?.trim() || ''
        const agent = store.agents.find(candidate => senderId && (candidate.agentId === senderId || candidate.id === senderId))
        const isSelf = !!senderId && senderId === store.userId
        if (agent && !isSelf && !mentions.value.some(mention => mention.type === 'agent' && mention.participantId === agent.agentId)) {
            insertStructuredMention({
                type: 'agent',
                participantId: agent.agentId,
                displayName: agent.name,
            })
            store.emitTyping()
        }
        nextTick(() => textareaRef.value?.focus())
    },
)

function clearMessageReference() {
    const roomId = store.currentRoomId
    if (roomId) store.clearMessageReference(roomId)
    textareaRef.value?.focus()
}

// 自定义高度拖拽
const textareaHeight = ref<number | null>(null)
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
    el.style.height = Math.min(el.scrollHeight, maxAutoHeight) + 'px'
}

function focusTextareaFromInputWrapper(event: MouseEvent) {
    if (event.defaultPrevented) return

    const target = event.target instanceof Element ? event.target : null
    if (!target) return

    const interactiveTarget = target.closest([
        'button',
        'input',
        'textarea',
        '[role="button"]',
        '.message-reference-preview',
        '.attachment-previews',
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
  const startHeight = el.clientHeight
  const startY = e.clientY

  function onMouseMove(e: MouseEvent) {
    const deltaY = e.clientY - startY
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

// ─── Mention State ───────────────────────────────────────

const mentionActive = ref(false)
const mentionQuery = ref('')
const mentionStartIndex = ref(-1)
const dropdownX = ref(0)
const dropdownY = ref(0)
const dropdownBottom = ref(0)
const placement = ref<'bottom' | 'top'>('bottom')
const activeIndex = ref(0)

const filteredMentionOptions = computed(() => buildMentionOptions(
    store.agents,
    mentionQuery.value,
    props.allowAllMention,
    t('groupChat.allAgents'),
))

const canSend = computed(() => !!inputText.value.trim() || (props.allowAttachments && attachments.value.length > 0))

function resetTransientComposerState() {
    previewAttachment.value = null
    for (const attachment of attachments.value) URL.revokeObjectURL(attachment.url)
    attachments.value = []
    mentionActive.value = false
    mentionStartIndex.value = -1
    mentionQuery.value = ''
}

function restoreRoomDraft(roomId: string | null) {
    resetTransientComposerState()
    const draft = roomId ? loadGroupChatRoomDraft(roomId) : null
    inputText.value = draft?.text || ''
    mentions.value = draft?.mentions.map(mention => ({ ...mention })) || []
    previousInputText.value = inputText.value
    nextTick(() => {
        autoSizeTextarea()
    })
}

watch(
    () => props.roomId,
    roomId => restoreRoomDraft(roomId),
    { immediate: true },
)

watch(
    [inputText, mentions],
    () => {
        if (!props.roomId) return
        saveGroupChatRoomDraft(props.roomId, {
            text: inputText.value,
            mentions: mentions.value,
        })
    },
    { deep: true, flush: 'sync' },
)

// ─── Scroll active item into view ──────────────────────

function scrollToActive() {
    nextTick(() => {
        if (!dropdownRef.value) return
        const active = dropdownRef.value.querySelector('.active') as HTMLElement | null
        if (active) active.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    })
}

// ─── Mention Logic ───────────────────────────────────────

function updateMentionState() {
    const el = textareaRef.value
    if (!el) { mentionActive.value = false; return }

    const text = inputText.value
    const cursorPos = el.selectionStart

    // Find the last @ before the cursor
    let atPos = -1
    for (let i = cursorPos - 1; i >= 0; i--) {
        if (text[i] === '@') { atPos = i; break }
        if (text[i] === ' ' || text[i] === '\n') break
    }

    if (atPos === -1) {
        mentionActive.value = false
        return
    }

    // Make sure the @ is not part of a word (preceded by space or start of line)
    // Using /\w/ which matches [a-zA-Z0-9_]; CJK/punctuation/emoji are not \w so they work as delimiters
    if (atPos > 0 && /\w/.test(text[atPos - 1])) {
        mentionActive.value = false
        return
    }

    const query = text.slice(atPos + 1, cursorPos)
    if (query.includes(' ')) {
        mentionActive.value = false
        return
    }

    mentionQuery.value = query
    mentionStartIndex.value = atPos
    activeIndex.value = 0

    // Calculate dropdown position using mirror span
    const mirror = document.createElement('span')
    const style = getComputedStyle(el)
    const props = ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'textTransform', 'wordSpacing', 'textIndent', 'border', 'padding', 'boxSizing', 'lineHeight']
    props.forEach(p => { (mirror.style as any)[p] = style[p as any] })
    mirror.style.position = 'absolute'
    mirror.style.visibility = 'hidden'
    mirror.style.whiteSpace = 'nowrap'
    mirror.textContent = text.slice(0, atPos + 1)

    const rect = el.getBoundingClientRect()
    document.body.appendChild(mirror)
    const mirrorRect = mirror.getBoundingClientRect()
    document.body.removeChild(mirror)

    dropdownX.value = rect.left + mirrorRect.width - el.scrollLeft

    // Decide placement: if dropdown would go below viewport, flip upward
    const estimatedHeight = Math.min(filteredMentionOptions.value.length * 36 + 8, 240)
    const spaceBelow = window.innerHeight - rect.top + el.scrollTop - 8
    if (spaceBelow < estimatedHeight && rect.top - el.scrollTop - 8 > estimatedHeight) {
        placement.value = 'top'
        dropdownY.value = rect.top - el.scrollTop - 8
    } else {
        placement.value = 'bottom'
        dropdownY.value = rect.top - el.scrollTop - 8
    }

    dropdownBottom.value = window.innerHeight - dropdownY.value

    mentionActive.value = filteredMentionOptions.value.length > 0
}

function selectMention(option: MentionOption) {
    if (isSending.value) return
    const el = textareaRef.value
    if (!el || mentionStartIndex.value === -1) return

    const before = inputText.value.slice(0, mentionStartIndex.value)
    replaceInputRange(mentionStartIndex.value, el.selectionStart, `@${option.name} `, option)
    mentionActive.value = false

    nextTick(() => {
        if (el) {
            const newPos = before.length + option.name.length + 2
            el.setSelectionRange(newPos, newPos)
            el.focus()
            autoSizeTextarea(el)
        }
    })
}

function insertMention(name: string, participantId?: string) {
    if (isSending.value) return
    const mentionName = String(name || '').trim()
    if (!mentionName) return

    const el = textareaRef.value
    const selectionStart = el?.selectionStart ?? inputText.value.length
    const selectionEnd = el?.selectionEnd ?? selectionStart
    const before = inputText.value.slice(0, selectionStart)
    const after = inputText.value.slice(selectionEnd)
    const leadingSpace = before && !/\s$/.test(before) ? ' ' : ''
    const trailingSpace = after && /^\s/.test(after) ? '' : ' '
    const inserted = `${leadingSpace}@${mentionName}${trailingSpace}`
    const matchingAgents = store.agents.filter(agent => agent.name === mentionName)
    const identifiedAgent = participantId
        ? matchingAgents.find(agent => agent.agentId === participantId)
        : matchingAgents.length === 1
            ? matchingAgents[0]
            : undefined
    replaceInputRange(
        selectionStart,
        selectionEnd,
        inserted,
        identifiedAgent
            ? { type: 'agent', participantId: identifiedAgent.agentId, displayName: identifiedAgent.name }
            : undefined,
    )
    mentionActive.value = false
    mentionStartIndex.value = -1
    mentionQuery.value = ''
    store.emitTyping()

    nextTick(() => {
        if (!el) return
        const existingWhitespaceOffset = !trailingSpace && /^[ \t]/.test(after) ? 1 : 0
        const nextPosition = before.length + inserted.length + existingWhitespaceOffset
        el.setSelectionRange(nextPosition, nextPosition)
        el.focus()
        autoSizeTextarea(el)
    })
}

function normalizeMention(mention: GroupChatMention | MentionOption): GroupChatMention | null {
    const displayName = 'displayName' in mention ? mention.displayName : mention.name
    const normalized: GroupChatMention = mention.type === 'all'
        ? { type: 'all', displayName: 'all' }
        : {
            type: 'agent',
            participantId: mention.participantId,
            displayName,
        }
    if (!normalized.displayName || (normalized.type === 'agent' && !normalized.participantId)) return null
    return normalized
}

function replaceInputRange(start: number, end: number, replacement: string, mention?: GroupChatMention | MentionOption) {
    const before = inputText.value
    const delta = replacement.length - (end - start)
    mentions.value = mentions.value
        .filter(candidate => candidate.end <= start || candidate.start >= end)
        .map(candidate => candidate.start >= end
            ? { ...candidate, start: candidate.start + delta, end: candidate.end + delta }
            : candidate)
    inputText.value = `${before.slice(0, start)}${replacement}${before.slice(end)}`
    previousInputText.value = inputText.value

    const normalized = mention ? normalizeMention(mention) : null
    if (normalized) {
        const tokenEnd = start + `@${normalized.displayName}`.length
        mentions.value.push({ ...normalized, start, end: tokenEnd })
    }
}

function insertVoiceTranscriptIntoInput(text: string) {
    if (isSending.value) return
    const transcript = normalizeComposerVoiceTranscript(text)
    if (!transcript) return
    const el = textareaRef.value
    const selectionStart = el?.selectionStart ?? inputText.value.length
    const selectionEnd = el?.selectionEnd ?? selectionStart
    const before = inputText.value.slice(0, selectionStart)
    const after = inputText.value.slice(selectionEnd)
    const prefix = before && !/\s$/.test(before) ? ' ' : ''
    const suffix = after && !/^\s/.test(after) ? ' ' : ''
    const inserted = `${prefix}${transcript}${suffix}`
    replaceInputRange(selectionStart, selectionEnd, inserted)
    mentionActive.value = false
    store.emitTyping()
    nextTick(() => {
        if (!el) return
        const cursor = selectionStart + prefix.length + transcript.length
        el.focus()
        el.setSelectionRange(cursor, cursor)
        autoSizeTextarea(el)
    })
}

const voiceInput = useComposerVoiceInput({
    insertTranscript: insertVoiceTranscriptIntoInput,
})

function insertStructuredMention(mention: GroupChatMention) {
    if (isSending.value) return
    const normalized = normalizeMention(mention)
    if (!normalized) return
    if (mentions.value.some(candidate =>
        candidate.type === normalized.type &&
        candidate.participantId === normalized.participantId &&
        inputText.value.slice(candidate.start, candidate.end) === `@${normalized.displayName}`,
    )) return
    replaceInputRange(0, 0, `@${normalized.displayName} `, normalized)
}

function syncMentionMetadata() {
    const current = inputText.value
    const previous = previousInputText.value
    let prefix = 0
    while (prefix < previous.length && prefix < current.length && previous[prefix] === current[prefix]) prefix += 1
    let suffix = 0
    while (
        suffix < previous.length - prefix &&
        suffix < current.length - prefix &&
        previous[previous.length - suffix - 1] === current[current.length - suffix - 1]
    ) suffix += 1
    const previousChangedEnd = previous.length - suffix
    const delta = current.length - previous.length
    mentions.value = mentions.value
        .filter(mention => mention.end <= prefix || mention.start >= previousChangedEnd)
        .map(mention => mention.start >= previousChangedEnd
            ? { ...mention, start: mention.start + delta, end: mention.end + delta }
            : mention)
        .filter(mention => current.slice(mention.start, mention.end) === `@${mention.displayName}`)
    previousInputText.value = current
}

// ─── Event Handlers ──────────────────────────────────────

function handleKeydown(e: KeyboardEvent) {
    // Mention navigation — fully custom, no NDropdown interference
    if (mentionActive.value && filteredMentionOptions.value.length > 0) {
        if (e.key === 'ArrowDown') {
            e.preventDefault()
            activeIndex.value = (activeIndex.value + 1) % filteredMentionOptions.value.length
            scrollToActive()
            return
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault()
            activeIndex.value = (activeIndex.value - 1 + filteredMentionOptions.value.length) % filteredMentionOptions.value.length
            scrollToActive()
            return
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault()
            selectMention(filteredMentionOptions.value[activeIndex.value])
            return
        }
        if (e.key === 'Escape') {
            e.preventDefault()
            mentionActive.value = false
            return
        }
    }

    if (isComposing.value || e.isComposing || e.keyCode === 229) return
    // Soft keyboards cannot send Shift+Enter (W3C uievents#542), so on touch
    // devices Enter inserts a newline and the send button submits instead.
    if (!enterShouldSendMessage(e)) return
    e.preventDefault()
    handleSend()
}

function handleSend() {
    if (isSending.value) return
    const content = inputText.value.trim()
    if (!content && attachments.value.length === 0) return
    if (props.sendBlocked) {
        emit('send-blocked')
        return
    }

    const structuredMentions = mentions.value.map(({ start: _start, end: _end, ...mention }) => mention)
    isSending.value = true
    pendingSendRoomId.value = props.roomId
    emit('send', content, attachments.value.length > 0 ? attachments.value : undefined, structuredMentions.length ? structuredMentions : undefined)
}

function completeSend(success: boolean) {
    if (!isSending.value) return
    const submittedRoomId = pendingSendRoomId.value
    isSending.value = false
    pendingSendRoomId.value = null
    if (!success) return

    if (submittedRoomId) clearGroupChatRoomDraft(submittedRoomId)
    if (props.roomId !== submittedRoomId) return
    inputText.value = ''
    mentions.value = []
    previousInputText.value = ''
    resetTransientComposerState()
    if (textareaRef.value) {
        if (textareaHeight.value !== null) {
            textareaRef.value.style.height = `${textareaHeight.value}px`
        } else {
            textareaRef.value.style.height = 'auto'
            nextTick(() => autoSizeTextarea(textareaRef.value))
        }
    }
}

function handleInput(e: Event) {
    store.emitTyping()
    syncMentionMetadata()
    if (!isComposing.value) {
        updateMentionState()
    }

    // 用户手动拖拽自定义高度时，不覆盖
    if (textareaHeight.value !== null) return
    const el = e.target as HTMLTextAreaElement
    autoSizeTextarea(el)
}

function handleMentionClick(option: MentionOption) {
    selectMention(option)
}

function handleMentionHover(index: number) {
    activeIndex.value = index
}

// ─── Click outside to close dropdown ─────────────────

function onDocumentMousedown(e: MouseEvent) {
    if (!mentionActive.value) return
    const target = e.target as HTMLElement
    if (!target.closest('.mention-dropdown')) {
        mentionActive.value = false
    }
}

onMounted(() => {
    document.addEventListener('mousedown', onDocumentMousedown)
})

onUnmounted(() => {
    document.removeEventListener('mousedown', onDocumentMousedown)
    window.removeEventListener('resize', syncViewport)
})

function handleCompositionStart() {
    isComposing.value = true
}

function handleCompositionEnd() {
    requestAnimationFrame(() => {
        isComposing.value = false
        updateMentionState()
    })
}

function addFile(file: File) {
    if (isSending.value || !props.allowAttachments) return
    if (attachments.value.find(a => a.name === file.name)) return
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    attachments.value.push({
        id,
        name: file.name,
        type: file.type,
        size: file.size,
        url: URL.createObjectURL(file),
        file,
    })
}

function addFiles(files: File[]) {
    for (const file of files) addFile(file)
    if (files.length > 0) textareaRef.value?.focus()
}

function handleAttachClick() {
    if (!props.allowAttachments) return
    fileInputRef.value?.click()
}

function handleFileChange(e: Event) {
    const input = e.target as HTMLInputElement
    if (!input.files) return
    addFiles(Array.from(input.files))
    input.value = ''
}

function handlePaste(e: ClipboardEvent) {
    if (!props.allowAttachments) return
    const files = extractClipboardFiles(e.clipboardData)
    if (!files.length) return
    e.preventDefault()
    addFiles(files)
}

function handleDragOver(e: DragEvent) {
    if (!props.allowAttachments) return
    e.preventDefault()
}

function handleDragEnter(e: DragEvent) {
    if (!props.allowAttachments) return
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
    if (!props.allowAttachments) return
    e.preventDefault()
    dragCounter.value = 0
    isDragging.value = false
    addFiles(Array.from(e.dataTransfer?.files || []))
}

defineExpose({ addFiles, insertMention, handleSend, completeSend })

function removeAttachment(id: string) {
    if (isSending.value) return
    const idx = attachments.value.findIndex(a => a.id === id)
    if (idx !== -1) {
        if (previewAttachment.value?.id === id) previewAttachment.value = null
        URL.revokeObjectURL(attachments.value[idx].url)
        attachments.value.splice(idx, 1)
    }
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
        <div
            class="input-wrapper"
            :class="{ 'drag-over': isDragging }"
            @dragover="handleDragOver"
            @dragenter="handleDragEnter"
            @dragleave="handleDragLeave"
            @drop="handleDrop"
            @mousedown="focusTextareaFromInputWrapper"
        >
            <input v-if="props.allowAttachments" ref="fileInputRef" type="file" multiple class="file-input-hidden" @change="handleFileChange" />
            <div class="resize-handle" :title="t('chat.inputHeightResizeHint')" @mousedown="startResize" @dblclick="resetTextareaHeight">
                <span class="resize-handle-grip" aria-hidden="true" />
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

            <div v-if="attachments.length > 0" class="attachment-previews">
                <div v-for="att in attachments" :key="att.id" class="attachment-preview" :class="{ image: isImage(att.type) }">
                    <button
                        v-if="isImage(att.type)"
                        type="button"
                        class="attachment-thumb-button"
                        :aria-label="att.name"
                        @click="openAttachmentPreview(att)"
                    >
                        <img :src="att.url" :alt="att.name" class="attachment-thumb" />
                    </button>
                    <div v-else class="attachment-file">
                        <span class="attachment-file-icon" aria-hidden="true">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                        </span>
                        <span class="attachment-file-meta">
                            <span class="file-name">{{ att.name }}</span>
                            <span class="file-size">{{ formatSize(att.size) }}</span>
                        </span>
                    </div>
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
                class="input-textarea"
                dir="auto"
                :style="textareaStyle"
                :placeholder="inputPlaceholder"
                rows="1"
                :enterkeyhint="isMobileViewport ? 'enter' : 'send'"
                :readonly="isSending"
                @keydown="handleKeydown"
                @compositionstart="handleCompositionStart"
                @compositionend="handleCompositionEnd"
                @input="handleInput"
                @paste="handlePaste"
            />
            <div class="input-toolbar">
                <div class="input-top-bar">
                    <NTooltip v-if="props.allowAttachments" trigger="hover" :disabled="isMobileViewport">
                        <template #trigger>
                            <NButton quaternary size="tiny" circle class="toolbar-icon-button" :aria-label="t('chat.attachFiles')" @click="handleAttachClick">
                                <template #icon>
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
                                </template>
                            </NButton>
                        </template>
                        {{ t('chat.attachFiles') }}
                    </NTooltip>
                    <ScreenshotButton v-if="props.allowAttachments" :key="props.roomId || 'new'" :mobile="isMobileViewport" :disabled="isSending" @capture="file => addFiles([file])" />
                    <NDropdown
                        v-if="props.showSettings"
                        trigger="click"
                        :options="inputSettingsOptions"
                        :show-arrow="true"
                        @select="handleInputSettingsSelect"
                    >
                        <NTooltip trigger="hover" :disabled="isMobileViewport">
                            <template #trigger>
                                <NButton quaternary size="tiny" :circle="isMobileViewport" class="input-settings-button" :aria-label="t('sidebar.settings')">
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
                        :disabled="!canSend || isSending"
                        :aria-label="t('chat.send')"
                        @click="handleSend"
                    >
                        <template #icon>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
                        </template>
                        <span class="visually-hidden">{{ t('chat.send') }}</span>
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
                v-if="mentionActive && filteredMentionOptions.length > 0"
                ref="dropdownRef"
                class="mention-dropdown"
                :class="{ 'placement-top': placement === 'top' }"
                :style="{
                    left: dropdownX + 'px',
                    top: placement === 'bottom' ? dropdownY + 'px' : 'auto',
                    bottom: placement === 'top' ? dropdownBottom + 'px' : 'auto',
                }"
            >
                <div
                    v-for="(option, i) in filteredMentionOptions"
                    :key="option.key"
                    class="mention-dropdown-item"
                    :class="{ active: i === activeIndex, 'mention-all-option': option.type === 'all' }"
                    @mousedown.prevent="handleMentionClick(option)"
                    @mouseenter="handleMentionHover(i)"
                >
                    <span class="mention-name">{{ option.label }}</span>
                    <span class="mention-profile">{{ option.description }}</span>
                </div>
            </div>
        </Transition>
    </div>
</template>

<style scoped lang="scss">
@use "@/styles/variables" as *;

.chat-input-area {
    position: relative;
    padding: calc(6px * var(--spacing-scale, 1)) calc(14px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
    border-top: 0;
    background-color: var(--theme-content-bg, $bg-main-surface);
    flex-shrink: 0;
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
.input-settings-button {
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

.toolbar-chevron {
    flex: 0 0 12px;
    color: $text-muted;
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

/* ── Custom mention dropdown (replaces NDropdown) ── */

.mention-dropdown {
    position: fixed;
    background: var(--theme-overlay-bg, $bg-card);
    border: var(--border-width, 1px) solid $border-color;
    border-radius: var(--theme-overlay-radius, var(--radius-component, 12px));
    box-shadow: var(--theme-overlay-shadow, var(--overlay-shadow));
    min-width: 200px;
    max-height: 240px;
    overflow-y: auto;
    z-index: 9999;
    padding: calc(4px * var(--spacing-scale, 1));
}

.mention-dropdown-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: calc(12px * var(--spacing-scale, 1));
    padding: calc(8px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
    border-radius: var(--radius-component, 6px);
    cursor: pointer;
    transition: background 0.1s;

    &:hover,
    &.active {
        background: var(--bg-hover);
    }

    .mention-name {
        color: $text-primary;
        font-size: calc(var(--font-size-base, 14px) * 14 / 14);
        font-weight: 500;
    }

    .mention-profile {
        color: $text-muted;
        font-size: calc(var(--font-size-base, 14px) * 12 / 14);
    }

    &.mention-all-option .mention-name {
        color: $accent-primary;
        font-weight: 600;
    }
}

/* ── Dropdown fade/scale animation (matching NDropdown) ── */

.dropdown-fade-enter-active {
    transition: opacity 0.2s cubic-bezier(0, 0, .2, 1), transform 0.2s cubic-bezier(0, 0, .2, 1);
    transform-origin: top;
}
.dropdown-fade-leave-active {
    transition: opacity 0.2s cubic-bezier(.4, 0, 1, 1), transform 0.2s cubic-bezier(.4, 0, 1, 1);
    transform-origin: top;
}
.dropdown-fade-enter-from,
.dropdown-fade-leave-to {
    opacity: 0;
    transform: scale(0.9);
}
.placement-top.dropdown-fade-enter-active,
.placement-top.dropdown-fade-leave-active {
    transform-origin: bottom;
}

@media (max-width: 768px) {
    .chat-input-area {
        padding: 6px 8px calc(12px + env(safe-area-inset-bottom, 0px));
    }

    .input-top-bar {
        gap: calc(3px * var(--spacing-scale, 1));
    }

    .input-wrapper {
        min-height: 92px;
        gap: calc(6px * var(--spacing-scale, 1));
        padding: calc(8px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
    }

    .input-textarea {
        flex: 1 1 auto;
        min-height: 28px;
    }

    .toolbar-icon-button,
    .input-settings-button {
        width: 32px;
        min-width: 32px;
        height: 32px;
        min-height: 32px;
        padding: 0;

        :deep(.n-button__icon) {
            margin: 0;
        }
    }

    .input-textarea::placeholder {
        font-size: calc(var(--font-size-base, 14px) * 14 / 14);
        line-height: var(--line-height, 1.4);
    }
}
</style>
