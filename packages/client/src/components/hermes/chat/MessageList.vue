<script lang="ts">
import type { MessageViewportScrollSnapshot } from "./message-scroll-position";

type BottomScrollOptions = number | {
  frames?: number;
  keepAliveMs?: number;
}

const sessionScrollPositions = new Map<string, MessageViewportScrollSnapshot>();
</script>

<script setup lang="ts">
import { useTemplateRef } from 'vue'
import { usePageScriptRoot } from '@/plugins/page-host'
import { vPageNode } from '@/plugins/page-nodes'
import { NSpin, NButton, NInput, NCheckbox, NModal, NDropdown } from 'naive-ui'
import { usePageLoadingTask } from '@/composables/usePageLoading'
import { ref, computed, nextTick, onBeforeUnmount, onMounted, watch } from "vue";
import { useI18n } from "vue-i18n";

import VirtualMessageList from "./VirtualMessageList.vue";
import MessageItem from "./MessageItem.vue";
import { positionTaskPlansAtTurnEnd } from "@/utils/task-plan";
import { parseContentBlocks, blocksQueuePreview } from "@/utils/content-blocks";
import LiveReasoningStatus from "./LiveReasoningStatus.vue";
import ToolRunCard from "./ToolRunCard.vue";
import MessageQueueFloatPanel from "./MessageQueueFloatPanel.vue";
import PendingInteractionCountdown from "./PendingInteractionCountdown.vue";
import { LIVE_CHAT_MAX_LOADED_MESSAGES, parseMessageReference, useChatStore, type Message } from "@/stores/hermes/chat";
import { useProfilesStore } from "@/stores/hermes/profiles";
import { useToolTraceVisibility } from "@/composables/useToolTraceVisibility";
import { openSubagentStream, subagentIdFromToolCall } from "@/utils/hermes/subagent-stream";
import { messageScrollPositionKey, rememberMessageScrollPosition } from "./message-scroll-position";
import { chatSessionAgentAvatar, personAvatarAnimation, personAvatarStyle } from "@/utils/chat-agent-avatar";
import { parseThinking } from "@/utils/thinking-parser";
import { groupCompletedToolsByRun } from "./tool-run-grouping";
import { useMessageSelection } from './useMessageSelection';
import type { MessageSelectionRow } from './message-selection';
import { desktopBridge } from '@/utils/desktop-bridge';
import type { PersonFlow } from '@/api/person';
import PersonFlowConversationCard from '../person/PersonFlowConversationCard.vue';
import { personFlowMessageRows } from '../person/person-flow-message-rows';

const props = withDefaults(defineProps<{
  userLabel?: string
  hideToolCalls?: boolean
  hideRunUsage?: boolean
  hideReasoning?: boolean
  activityLabel?: string
  approvalPortalToBody?: boolean
  scrollScope?: string
  selectionActionsTarget?: HTMLElement | null
  collaborations?: PersonFlow[]
}>(), {
  approvalPortalToBody: false,
  hideToolCalls: false,
  scrollScope: "chat",
  selectionActionsTarget: null,
})
const emit = defineEmits<{openCollaboration:[flow:PersonFlow]}>()

usePageScriptRoot('chat', useTemplateRef<HTMLElement>('pageRoot'))
const chatStore = useChatStore();
const profilesStore = useProfilesStore();
const { t } = useI18n();
const { toolTraceVisible } = useToolTraceVisibility();
const listRef = ref<InstanceType<typeof VirtualMessageList> | null>(null);
const pendingInitialScrollKey = ref<string | null>(null);
const showScrollBottomButton = ref(false);
const isPositioningSearch = ref(false);
const isSearchFetching = computed(() => !!chatStore.focusMessageId && chatStore.isLoadingMessages);
const isSearchLoading = computed(() => !!chatStore.focusMessageId && (
  chatStore.isLoadingMessages || isPositioningSearch.value
));
usePageLoadingTask(() => isSearchLoading.value);
const thinkingElapsedMs = ref(0);
const initialBottomScrollOptions = { frames: 8, keepAliveMs: 1200 };
let thinkingStartedAt = 0;
let thinkingTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Origin per session for runs whose reported start has not arrived yet.
 *
 * switchSession() activates a session synchronously but only learns its
 * `runStartedAt` from the async resume payload. Falling back to `Date.now()`
 * during that window made a run that was already minutes old restart from zero
 * every time the session was re-opened, and the later arrival of the real start
 * could not correct it. Remember the first origin seen per session instead, so
 * the window is only ever counted once.
 */
const provisionalThinkingOrigins = new Map<string, number>();

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K'
  return String(n)
}

function formatToolDuration(seconds: number): string {
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`
  const mins = Math.floor(seconds / 60)
  const secs = Math.round(seconds % 60)
  return `${mins}m ${secs}s`
}

function toolPreviewText(preview?: string): string {
  const text = String(preview || '')
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}

function isSubagentToolCall(message: Message): boolean {
  return subagentIdFromToolCall(message.toolCallId) !== null
}

function handleToolCallClick(message: Message) {
  if (!isSubagentToolCall(message)) return
  openSubagentStream(chatStore.activeSessionId, message.toolCallId)
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) return `${hours}h${mins}m${secs}s`;
  if (mins > 0) return `${mins}m${secs}s`;
  return `${secs}s`;
}

function stopThinkingTimer() {
  if (thinkingTimer) {
    clearInterval(thinkingTimer);
    thinkingTimer = null;
  }
}

const isRunIndicatorActive = computed(() => chatStore.isRunActive || chatStore.abortState?.aborting === true);
const formattedThinkingElapsed = computed(() => formatElapsed(thinkingElapsedMs.value));

const currentToolCalls = computed(() => {
  const msgs = chatStore.messages;
  // Slash commands are also user input boundaries for the live tool strip.
  let lastInputIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "user" || msgs[i].role === "command") {
      lastInputIdx = i;
      break;
    }
  }
  // Keep only actively running tools in the live strip. Finalized tools move
  // into the transcript immediately for every agent and launch mode.
  const tools = msgs.filter((m, i) => (
    m.role === "tool" &&
    i > lastInputIdx &&
    m.toolStatus === "running"
  ));
  return [...tools].reverse();
});

const visibleToolCalls = computed(() =>
  props.hideToolCalls ? [] : currentToolCalls.value.filter((tool) => !!tool.toolName),
);

const liveReasoningDetail = computed<{
  messageId: Message["id"]
  reasoning: string
} | null>(() => {
  if (props.hideReasoning || !isRunIndicatorActive.value) return null;

  const messages = chatStore.messages;
  let lastInputIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" || messages[i].role === "command") {
      lastInputIdx = i;
      break;
    }
  }

  // A finalized tool owns the reasoning that led to it. Once the tool moves
  // into the transcript, only reasoning produced after that boundary remains
  // in the fixed live ticker.
  let liveBoundaryIdx = lastInputIdx;
  for (let i = messages.length - 1; i > lastInputIdx; i--) {
    const message = messages[i];
    if (message.role === "tool" && message.toolStatus !== "running") {
      liveBoundaryIdx = i;
      break;
    }
  }

  // Keep the newest assistant reasoning segment visible after it seals at a
  // tool boundary. A later reasoning segment replaces it only when its first
  // delta creates/updates a newer assistant message.
  for (let i = messages.length - 1; i > liveBoundaryIdx; i--) {
    const message = messages[i];
    if (message.role === "assistant" && message.reasoning?.trim()) {
      return {
        messageId: message.id,
        reasoning: message.reasoning.trim(),
      };
    }
  }

  // Running tools can briefly arrive before their assistant source is
  // hydrated. Keep their persisted reasoning visible meanwhile.
  for (let i = messages.length - 1; i > liveBoundaryIdx; i--) {
    const message = messages[i];
    if (message.role === "tool" && message.toolStatus === "running" && message.reasoning?.trim()) {
      return {
        messageId: message.id,
        reasoning: message.reasoning.trim(),
      };
    }
  }
  return null;
});

const assistantAgent = computed(() => chatSessionAgentAvatar(chatStore.activeSession));
const activeSessionProfileName = computed(() => (
  chatStore.activeSession?.profile || profilesStore.activeProfileName || "default"
));
const activeSessionProfile = computed(() => (
  profilesStore.profiles.find(profile => profile.name === activeSessionProfileName.value) || null
));
const userProfileName = computed(() => (
  props.userLabel || activeSessionProfile.value?.alias?.trim() || activeSessionProfileName.value
));
const userProfileAvatar = computed(() => props.userLabel ? null : activeSessionProfile.value?.avatar || null);

const emptyState = computed(() => {
  const agent = assistantAgent.value;
  return {
    logo: agent.src,
    alt: agent.label,
    text: agent.label === "Hermes"
      ? t("chat.emptyState")
      : t("chat.emptyStateAgent", { agent: agent.label }),
  };
});
const showEmptyConversation = computed(() => {
  const session = chatStore.activeSession;
  return !chatStore.isLoadingMessages && !isRunIndicatorActive.value
    && !!session && (session.messagesLoaded === true || session.isLocalOnly === true)
    && !session.hasMoreBefore
    && chatStore.messages.length === 0 && !props.collaborations?.length && (session.messageTotal ?? session.messageCount ?? 0) === 0;
});

function assistantMessageBody(message: Message): string {
  return parseThinking(message.content || "", { streaming: !!message.isStreaming }).body.trim();
}

function hasRenderableAssistantContent(message: Message): boolean {
  return !!(
    assistantMessageBody(message) ||
    message.attachments?.length ||
    message.workspaceChanges?.length ||
    message.personTaskReturn ||
    (!props.hideRunUsage && message.runUsage)
  );
}

const displayMessages = computed(() => {
  // Pagination can add thousands of rows. Don't repeatedly parse and group
  // partial pages while the transcript is covered by the search loader.
  if (isSearchFetching.value) return [];
  const messages = chatStore.messages;
  const currentToolIds = new Set(currentToolCalls.value.map((tool) => tool.id));
  const renderedMessages = messages
    .filter((m) => {
      if (props.hideToolCalls && m.role === "tool") return false;
      if (m.id === chatStore.focusMessageId && !props.hideReasoning) return true;
      if (m.role === "tool") {
        return toolTraceVisible.value && !!m.toolName && !(isRunIndicatorActive.value && currentToolIds.has(m.id));
      }
      if (m.role === "assistant" && !hasRenderableAssistantContent(m)) return false;
      return true;
    })
    .map((message) => {
      if (
        message.role === "assistant" &&
        message.id === liveReasoningDetail.value?.messageId &&
        message.content?.trim() &&
        message.reasoning?.trim()
      ) {
        return { ...message, reasoning: undefined };
      }
      return message;
    });
  return groupCompletedToolsByRun(positionTaskPlansAtTurnEnd(renderedMessages), chatStore.focusMessageId);
});

function forkDividerId(sessionId: string): string {
  return `fork-divider-${sessionId}`;
}

const displayMessagesWithForkDivider = computed<Message[]>(() => {
  const messages = displayMessages.value;
  const lineage = forkLineage.value;
  const session = chatStore.activeSession;
  if (!lineage || !session?.forkPointMessageId) return messages;

  const forkPoint = String(session.forkPointMessageId);
  const index = messages.findIndex((message) => String(message.id) === forkPoint);
  if (index < 0) return messages;

  const divider: Message = {
    id: forkDividerId(session.id),
    role: "system",
    content: "",
    timestamp: session.updatedAt || Date.now(),
    systemType: "fork-divider",
  };
  return [
    ...messages.slice(0, index + 1),
    divider,
    ...messages.slice(index + 1),
  ];
});

const {
  selecting, loading: selectionLoading, deleting: deletingMessages, selected: selectedMessages,
  supported: supportsMessageSelection, unavailable: selectionUnavailable, rows: selectionRows,
  start: startSelection, cancel: cancelSelection, toggle: toggleSelection, remove: deleteSelectedMessages,
} = useMessageSelection(displayMessagesWithForkDivider);
const messageRows = computed(() => personFlowMessageRows(selectionRows.value,props.collaborations || [],!chatStore.activeSession?.personFlows?.timeline && !!chatStore.activeSession?.hasMoreBefore));
const showDeleteConfirmation = ref(false);
watch(selecting, value => { if (!value) showDeleteConfirmation.value = false; });
const selectionMenu = ref({ show: false, x: 0, y: 0 });
const selectionMenuOptions = computed(() => [{
  key: 'select-messages', label: t('chat.selectMessages'), disabled: selectionUnavailable.value,
}]);
const desktopMessageMenu = desktopBridge()?.isDesktop ? desktopBridge()?.messageContextMenu : undefined;
let selectionMenuGeneration = 0;
let nativeSelectionMenuOpen = false;
function closeSelectionMenu() {
  selectionMenuGeneration += 1;
  selectionMenu.value.show = false;
  if (nativeSelectionMenuOpen) {
    nativeSelectionMenuOpen = false;
    void desktopMessageMenu?.close().catch(() => undefined);
  }
}
async function openSelectionMenu(event: MouseEvent) {
  if (!supportsMessageSelection.value || selecting.value) return;
  const target = event.target instanceof Element ? event.target : null;
  // Child menus and editable fields retain their own native editing actions.
  if (event.defaultPrevented
    || target?.closest('input, textarea, select')
    || (target instanceof HTMLElement && target.isContentEditable)) {
    closeSelectionMenu();
    return;
  }
  const hasSelection = !!window.getSelection()?.toString();
  if (desktopMessageMenu) {
    event.preventDefault();
    event.stopPropagation();
    selectionMenu.value.show = false;
    const generation = ++selectionMenuGeneration;
    nativeSelectionMenuOpen = true;
    try {
      const action = await desktopMessageMenu.show({
        label: t('chat.selectMessages'), enabled: !selectionUnavailable.value, hasSelection,
      });
      if (generation !== selectionMenuGeneration) return;
      nativeSelectionMenuOpen = false;
      if (action === 'select-messages' && supportsMessageSelection.value && !selectionUnavailable.value && !selecting.value) {
        window.getSelection()?.removeAllRanges();
        void startSelection();
      }
    } catch (error) {
      console.warn('[chat] Could not open native message menu', error);
      if (generation === selectionMenuGeneration && !hasSelection) {
        selectionMenu.value = { show: true, x: event.clientX, y: event.clientY };
      }
    } finally {
      if (generation === selectionMenuGeneration) nativeSelectionMenuOpen = false;
    }
    return;
  }
  // On the web (and older desktop shells), preserve the browser Copy menu.
  if (hasSelection) {
    selectionMenu.value.show = false;
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  selectionMenu.value = { show: true, x: event.clientX, y: event.clientY };
}
function selectFromMenu() {
  selectionMenu.value.show = false;
  void startSelection();
}
function handleSelectionRowClick(event: MouseEvent, row: MessageSelectionRow) {
  if (!selecting.value || !row.group) return;
  // Let the checkbox handle its own click once; other content acts as one hit area.
  if (event.target instanceof Element && event.target.closest('.message-selection-checkbox')) return;
  event.preventDefault();
  event.stopPropagation();
  // Dragging to copy text also emits a click; it must not select the whole run.
  if (window.getSelection()?.toString()) return;
  if (selectionUnavailable.value || row.group.deleteBlockedReason) return;
  toggleSelection(row.group.id, !selectedMessages.value.has(row.group.id));
}
watch([
  () => chatStore.activeSessionId,
  () => chatStore.activeSession?.historyRevision,
  () => chatStore.focusMessageId,
  supportsMessageSelection, selectionUnavailable, selecting,
], closeSelectionMenu, { flush: 'sync' });

const canForkActiveSession = computed(() => {
  const session = chatStore.activeSession;
  const hasConversation = displayMessages.value.some((message) => message.role === "user" || message.role === "assistant");
  return !!session && !session.id.startsWith("person-task-") && session.source !== "coding_agent" && session.source !== "builtin_agent" && !chatStore.isStreaming && !chatStore.isForkPending && hasConversation;
});

const lastForkActionMessageId = computed(() => {
  const messages = displayMessagesWithForkDivider.value;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" || message.role === "assistant") return message.id;
  }
  return null;
});

const queuedMessages = computed(() => {
  const sid = chatStore.activeSessionId;
  if (!sid) return [];
  return chatStore.queuedUserMessages.get(sid) || [];
});
const queuedFloatItems = computed(() => queuedMessages.value.map(message => ({
  id: message.id,
  text: queuedPreview(message),
})));
const activeQueueInsertion = computed(() => {
  const sid = chatStore.activeSessionId;
  if (!sid) return null;
  return chatStore.queueInsertionStates.get(sid) || null;
});
const canInsertQueuedMessages = computed(() => {
  const session = chatStore.activeSession;
  if (!session) return false;
  const agent = session.codingAgentId || session.agent;
  if (agent === "ekko-agent") {
    return session.source === "builtin_agent" || session.source === "coding_agent" || session.source === "global_agent";
  }
  if (agent === "codex" || agent === "pi" || agent === "grok" || agent === "antigravity" || agent === "cursor" || (agent === "opencode" || agent === "dsh") || agent === "claude" || agent === "claude-code") return true;
  return !session.source || session.source === "cli" || session.source === "global_agent";
});
const visibleApproval = computed(() => chatStore.activePendingApproval);
const visibleClarify = computed(() => chatStore.activePendingClarify);
const clarifyResponse = ref("");
watch(
  () => visibleClarify.value?.clarifyId,
  () => { clarifyResponse.value = visibleClarify.value?.initialResponse || ""; },
  { immediate: true },
);
const hasFloatingPrompt = computed(() => !!visibleApproval.value || !!visibleClarify.value);
const virtualListPadding = computed(() => {
  if (queuedMessages.value.length > 0 && hasFloatingPrompt.value) return "20px 20px 380px";
  if (queuedMessages.value.length > 0 || hasFloatingPrompt.value) return "20px 20px 260px";
  return "20px";
});

const activeSessionScrollKey = computed(() => {
  const sessionId = chatStore.activeSessionId;
  if (!sessionId) return null;
  const session = chatStore.activeSession?.id === sessionId
    ? chatStore.activeSession
    : chatStore.sessions.find(item => item.id === sessionId);
  return messageScrollPositionKey(props.scrollScope, {
    id: sessionId,
    profile: session?.profile,
  });
});

const showHistoryArchiveLink = computed(() => {
  const session = chatStore.activeSession;
  return !session?.personFlows?.timeline && !!session?.hasMoreBefore && (session.loadedMessageCount || 0) >= LIVE_CHAT_MAX_LOADED_MESSAGES;
});

const historyArchiveHref = computed(() => {
  const session = chatStore.activeSession;
  if (!session?.id) return "#/hermes/history";
  const profileQuery = session.profile ? `?profile=${encodeURIComponent(session.profile)}` : "";
  return `#/hermes/history/session/${encodeURIComponent(session.id)}${profileQuery}`;
});

const forkLineage = computed(() => {
  const session = chatStore.activeSession;
  if (!session?.parentSessionId) return null;
  return {
    parentSessionId: session.parentSessionId,
    parentTitle: session.parentTitle || session.parentSessionId,
    parentHref: `#/hermes/history/session/${encodeURIComponent(session.parentSessionId)}${session.profile ? `?profile=${encodeURIComponent(session.profile)}` : ""}`,
    canSwitchParent: chatStore.sessions.some((item) => item.id === session.parentSessionId),
    lastRole: session.parentLastMessageRole || "",
    lastMessage: session.parentLastMessage || "",
  };
});

async function openForkParent(event?: MouseEvent) {
  const lineage = forkLineage.value;
  if (!lineage?.parentSessionId) return;
  if (lineage.canSwitchParent) {
    event?.preventDefault();
    await chatStore.switchSession(lineage.parentSessionId);
    return;
  }
  window.location.hash = lineage.parentHref.replace(/^#/, "");
}

async function handleApproval(choice: "once" | "session" | "always" | "deny") {
  try {
    await chatStore.respondApproval(choice);
  } catch {
    // The store keeps the request visible and retryable on delivery failure.
  }
}

async function handleClarify(response?: string) {
  const finalResponse = response !== undefined
    ? response
    : visibleClarify.value?.responseMode === "editor"
      ? clarifyResponse.value
      : clarifyResponse.value.trim();
  clarifyResponse.value = finalResponse;
  try {
    await chatStore.respondToClarify(finalResponse);
  } catch {
    // The store retains the answer and exposes the failure for retry.
  }
}

function removeQueuedMessage(messageId: string) {
  const sid = chatStore.activeSessionId;
  if (!sid) return;
  chatStore.removeQueuedMessage(sid, messageId);
}

function insertQueuedMessage(messageId: string) {
  const sid = chatStore.activeSessionId;
  if (!sid || activeQueueInsertion.value) return;
  chatStore.insertQueuedMessage(sid, messageId);
}

function queueInsertionTitle(messageId: string): string {
  const insertion = activeQueueInsertion.value;
  if (!insertion) return t("chat.insertQueuedMessage");
  if (insertion.queueId !== messageId) return t("chat.queueInsertionPending");
  if (insertion.phase === "waiting_for_tool_batch") return t("chat.queueInsertionWaitingTools");
  return t("chat.queueInsertionStopping");
}

function queuedPreview(message: Message): string {
  const blocks = parseContentBlocks(message.content);
  if (blocks) return blocksQueuePreview(blocks);
  const normalized = plainQueueText(message.content).replace(/\s+/g, " ").trim();
  return normalized.length > 48 ? `${normalized.slice(0, 48)}...` : normalized;
}

function plainQueueText(content: string): string {
  const reference = parseMessageReference(content);
  return reference?.reply || reference?.content || content;
}

function shouldAutoFollowBottom(threshold = 100): boolean {
  return listRef.value?.shouldAutoFollowBottom(threshold) ?? true;
}

function scrollToBottom(options?: BottomScrollOptions) {
  if (isSearchLoading.value) return;
  listRef.value?.scrollToBottom(options);
  showScrollBottomButton.value = false;
}

async function scrollToMessage(messageId: string) {
  if (selecting.value) {
    cancelSelection();
    await nextTick();
  }
  listRef.value?.scrollToMessage(messageId);
}

async function scrollToAnchor(messageId: string, anchorId: string) {
  if (selecting.value) {
    cancelSelection();
    await nextTick();
  }
  listRef.value?.scrollToAnchor(messageId, anchorId);
}

function updateScrollBottomButton() {
  showScrollBottomButton.value = !!chatStore.activeSession?.personFlows?.timeline?.has_newer || messageRows.value.length > 0 && !(listRef.value?.isNearBottom(1000) ?? true);
}

function handleListScroll() {
  updateScrollBottomButton();
}

async function handleScrollBottomClick() {
  if (chatStore.activeSession?.personFlows?.timeline?.has_newer && !await chatStore.refreshActiveSession({ latest:true })) return;
  scrollToBottom({ frames: 4, keepAliveMs: 600 });
}

function saveSessionScrollPosition(scrollKey: string | null | undefined) {
  if (!scrollKey) return;
  const snapshot = listRef.value?.captureViewportPosition() ?? null;
  if (snapshot) rememberMessageScrollPosition(sessionScrollPositions, scrollKey, snapshot);
}

function applyInitialSessionScroll(scrollKey: string) {
  if (activeSessionScrollKey.value !== scrollKey) return;
  if (chatStore.focusMessageId) return;

  const snapshot = sessionScrollPositions.get(scrollKey);
  if (snapshot) {
    pendingInitialScrollKey.value = null;
    if (snapshot.wasNearBottom) {
      scrollToBottom(initialBottomScrollOptions);
    } else {
      listRef.value?.restoreViewportPosition(snapshot);
    }
    return;
  }

  const session = chatStore.activeSession;
  if (session?.parentSessionId && session.forkPointMessageId) {
    const dividerId = forkDividerId(session.id);
    const hasDivider = displayMessagesWithForkDivider.value.some((message) => message.id === dividerId);
    if (hasDivider) {
      pendingInitialScrollKey.value = null;
      scrollToMessage(dividerId);
      return;
    }
    if (chatStore.isLoadingMessages || chatStore.messages.length === 0) return;
  }

  scrollToBottom(initialBottomScrollOptions);
  if (chatStore.messages.length > 0 && !chatStore.isLoadingMessages) {
    pendingInitialScrollKey.value = null;
  }
}

async function handleTopReach() {
  if (chatStore.isLoadingMessages || isSearchLoading.value) return;
  const session = chatStore.activeSession;
  if (!session?.hasMoreBefore || session.isLoadingOlderMessages || showHistoryArchiveLink.value) return;
  const viewport = session.personFlows?.timeline ? listRef.value?.captureViewportPosition() : null;
  const snapshot = viewport ? null : listRef.value?.captureScrollPosition() ?? null;
  const loaded = await chatStore.loadOlderMessages(session.id);
  if (!loaded) return;
  await nextTick();
  if (viewport) listRef.value?.restoreViewportPosition({ ...viewport,wasNearBottom:false });
  else listRef.value?.restoreScrollPosition(snapshot);
  updateScrollBottomButton();
}

watch(
  activeSessionScrollKey,
  async (scrollKey, previousScrollKey) => {
    saveSessionScrollPosition(previousScrollKey);
    if (!scrollKey) return;
    pendingInitialScrollKey.value = scrollKey;
    await nextTick();
    applyInitialSessionScroll(scrollKey);
  },
  { immediate: true },
);

watch(
  () => [activeSessionScrollKey.value, chatStore.messages.length] as const,
  ([scrollKey, length]) => {
    if (!scrollKey || pendingInitialScrollKey.value !== scrollKey || length === 0) return;
    applyInitialSessionScroll(scrollKey);
    void nextTick(updateScrollBottomButton);
  },
  { flush: "post" },
);

watch(
  () => messageRows.value.length,
  () => {
    void nextTick(updateScrollBottomButton);
  },
  { flush: "post" },
);

watch(
  () => chatStore.isLoadingMessages,
  async (isLoading, wasLoading) => {
    if (isLoading || !wasLoading) return;
    const scrollKey = activeSessionScrollKey.value;
    if (!scrollKey || pendingInitialScrollKey.value !== scrollKey) return;
    await nextTick();
    if (activeSessionScrollKey.value !== scrollKey) return;
    applyInitialSessionScroll(scrollKey);
  },
  { flush: "post" },
);

watch(
  [activeSessionScrollKey, () => chatStore.focusMessageId, () => chatStore.isLoadingMessages],
  async ([scrollKey, messageId, isLoading], _previous, onCleanup) => {
    let cancelled = false;
    let positioningList: InstanceType<typeof VirtualMessageList> | null = null;
    onCleanup(() => {
      cancelled = true;
      positioningList?.cancelAnchorAlignment();
    });
    isPositioningSearch.value = !!scrollKey && !!messageId;
    if (!scrollKey || !messageId || isLoading) return;

    // Mount the completed search window once, keeping it hidden through
    // virtual-row measurement and the final scroll correction.
    await nextTick();
    if (cancelled) return;
    positioningList = listRef.value;
    try {
      await positioningList?.scrollToMessage(messageId);
    } finally {
      if (!cancelled) {
        pendingInitialScrollKey.value = null;
        isPositioningSearch.value = false;
        void nextTick(updateScrollBottomButton);
      }
    }
  },
  { immediate: true, flush: "sync" },
);

// When a run starts (user just sent a message), always scroll to bottom once
watch(
  () => chatStore.isRunActive,
  (v) => {
    if (v) scrollToBottom({ frames: 3, keepAliveMs: 400 });
  },
);

watch(
  // Switching between two sessions that are both already working leaves
  // isRunIndicatorActive true, so the session and its reported start have to be
  // watched too or the timer keeps the previous session's origin.
  () => [
    isRunIndicatorActive.value,
    chatStore.activeSessionId,
    chatStore.activeSessionId ? chatStore.runStartedAt.get(chatStore.activeSessionId) || 0 : 0,
  ] as const,
  ([visible]) => {
    stopThinkingTimer();
    if (!visible) {
      const sid = chatStore.activeSessionId;
      if (sid) provisionalThinkingOrigins.delete(sid);
      thinkingStartedAt = 0;
      thinkingElapsedMs.value = 0;
      return;
    }
    // Prefer when the run actually began. Opening the page mid-run used to
    // start this clock at zero, so the same run read differently on two
    // devices and restarted every time you navigated away and back.
    const sid = chatStore.activeSessionId;
    const reportedStart = sid ? chatStore.runStartedAt.get(sid) || 0 : 0;
    if (reportedStart > 0) {
      if (sid) provisionalThinkingOrigins.delete(sid);
      thinkingStartedAt = reportedStart;
    } else if (sid && provisionalThinkingOrigins.has(sid)) {
      // Resume for this session is still in flight; reuse the origin this
      // session already got so re-opening a working run does not restart it.
      thinkingStartedAt = provisionalThinkingOrigins.get(sid)!;
    } else {
      thinkingStartedAt = Date.now();
      if (sid) provisionalThinkingOrigins.set(sid, thinkingStartedAt);
    }
    thinkingElapsedMs.value = Math.max(0, Date.now() - thinkingStartedAt);
    thinkingTimer = setInterval(() => {
      thinkingElapsedMs.value = Math.max(0, Date.now() - thinkingStartedAt);
    }, 1000);
  },
  { immediate: true },
);

// During streaming, only auto-scroll if the user is already near the bottom
watch(
  () => chatStore.messages[chatStore.messages.length - 1]?.content,
  () => {
    if (pendingInitialScrollKey.value === activeSessionScrollKey.value) return;
    if (chatStore.focusMessageId) return;
    if (!shouldAutoFollowBottom()) return;
    scrollToBottom({ frames: 1, keepAliveMs: 0 });
  },
);
watch(currentToolCalls, () => {
  if (pendingInitialScrollKey.value === activeSessionScrollKey.value) return;
  if (chatStore.focusMessageId) return;
  if (!shouldAutoFollowBottom()) return;
  scrollToBottom({ frames: 1, keepAliveMs: 0 });
});

watch(
  () => queuedMessages.value.length,
  async (length, previousLength) => {
    if (pendingInitialScrollKey.value === activeSessionScrollKey.value) return;
    if (chatStore.focusMessageId) return;
    if (length <= previousLength) return;
    const wasNearBottom = shouldAutoFollowBottom(320);
    await nextTick();
    if (!wasNearBottom && !chatStore.isRunActive) return;
    scrollToBottom({ frames: 4, keepAliveMs: 600 });
  },
);

onBeforeUnmount(() => {
  closeSelectionMenu();
  stopThinkingTimer();
  saveSessionScrollPosition(activeSessionScrollKey.value);
});

onMounted(() => {
  void nextTick(updateScrollBottomButton);
});

defineExpose({
  scrollToBottom,
  scrollToMessage,
  scrollToAnchor,
});
</script>

<template>
  <div ref="pageRoot" data-studio-page-root class="message-list-shell" :aria-busy="isSearchLoading">
    <NDropdown trigger="manual" placement="bottom-start" :show="selectionMenu.show"
      :x="selectionMenu.x" :y="selectionMenu.y" :options="selectionMenuOptions"
      @select="selectFromMenu" @clickoutside="selectionMenu.show = false" @update:show="selectionMenu.show = $event" />
    <NSpin v-if="selectionLoading" size="small" class="message-selection-loading" />
    <NModal v-if="selecting" v-model:show="showDeleteConfirmation" preset="dialog" type="warning"
      :style="{ width: 'min(460px, calc(100vw - 32px))' }"
      :title="t('chat.deleteSelectedMessages')" :content="t('chat.deleteMessagesConfirm', { count: selectedMessages.size })"
      :positive-text="t('common.delete')" :negative-text="t('common.cancel')"
      :positive-button-props="{ loading: deletingMessages, disabled: selectionUnavailable }"
      :negative-button-props="{ disabled: deletingMessages }" :mask-closable="!deletingMessages" :closable="!deletingMessages"
      @positive-click="deleteSelectedMessages" />
    <VirtualMessageList
      v-if="!isSearchFetching"
      :key="activeSessionScrollKey || 'chat-empty'"
      ref="listRef"
      :class="{ 'message-list--search-loading': isSearchLoading }"
      :inert="isSearchLoading || undefined"
      :aria-hidden="isSearchLoading || undefined"
      :messages="messageRows"
      :show-empty="showEmptyConversation"
      :virtualized="(chatStore.activeSession?.loadedMessageCount || 0) > LIVE_CHAT_MAX_LOADED_MESSAGES"
      :padding="virtualListPadding"
      @scroll="handleListScroll"
      @top-reach="handleTopReach"
    >
      <template #empty>
        <div class="empty-state">
          <img :src="emptyState.logo" :alt="emptyState.alt" class="empty-logo" :class="{ 'empty-logo--person': !!personAvatarAnimation(assistantAgent, 'idle') }" :style="personAvatarStyle(assistantAgent)" />
          <p>{{ emptyState.text }}</p>
        </div>
      </template>
      <template #before>
        <div v-if="showHistoryArchiveLink" class="history-archive-link-wrap">
          <a class="history-archive-link" :href="historyArchiveHref">
            {{ t("chat.viewOlderInHistory") }}
          </a>
        </div>
        <div
          v-else-if="chatStore.activeSession?.hasMoreBefore || chatStore.activeSession?.isLoadingOlderMessages"
          class="history-loader"
        >
          <NButton v-if="!messageRows.length && chatStore.activeSession?.personFlows?.timeline && !chatStore.activeSession.isLoadingOlderMessages" quaternary @click="handleTopReach">{{ t('person.older') }}</NButton>
          <span v-if="chatStore.activeSession?.isLoadingOlderMessages" class="history-loader-spinner" role="status" :aria-label="t('common.loading')"></span>
        </div>
      </template>
      <template #item="{ message: row }">
        <PersonFlowConversationCard v-if="row.flow" :flow="row.flow" @open="emit('openCollaboration',$event)" />
        <div v-else @contextmenu="openSelectionMenu" @click.capture="handleSelectionRowClick($event, row)" :class="{
          'message-selection-row': selecting && row.group,
          'message-selection-user': selecting && row.group?.kind === 'message' && ['user', 'command'].includes(row.messages[0]?.role),
          'is-selected': row.group && selectedMessages.has(row.group.id),
          'is-locked': selecting && row.group?.deleteBlockedReason,
        }">
          <NCheckbox v-if="selecting && row.group" class="message-selection-checkbox"
            :checked="selectedMessages.has(row.group.id)" :disabled="selectionUnavailable || !!row.group.deleteBlockedReason"
            :aria-disabled="selectionUnavailable || !!row.group.deleteBlockedReason"
            :aria-label="row.group.kind === 'run' ? t('chat.selectAgentRun') : t('chat.selectSingleMessage')"
            @update:checked="toggleSelection(row.group.id, $event)" />
          <div class="message-selection-body">
            <div v-for="msg in row.messages" :key="msg.id" class="message-selection-content">
              <ToolRunCard
                v-if="msg.systemType === 'tool-run' && msg.toolRunId && msg.toolMessages"
                :run-id="msg.toolRunId"
                :tools="msg.toolMessages"
              />
              <div v-else-if="msg.systemType === 'fork-divider' && forkLineage" class="fork-divider" role="separator">
                <div class="fork-divider-line" aria-hidden="true"></div>
                <div class="fork-divider-pill">
                  <span class="fork-divider-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" focusable="false">
                      <path d="M6 3v6a4 4 0 0 0 4 4h4.2" />
                      <path d="M18 9l4 4-4 4" />
                      <path d="M6 21V3" />
                      <circle cx="6" cy="5" r="2" />
                      <circle cx="6" cy="19" r="2" />
                    </svg>
                  </span>
                  <span class="fork-divider-text">{{ t("chat.forkedFrom") }}</span>
                  <a class="fork-divider-link" :href="forkLineage.parentHref" @click="openForkParent">
                    {{ forkLineage.parentTitle }}
                  </a>
                </div>
                <div class="fork-divider-line" aria-hidden="true"></div>
              </div>
              <MessageItem
                v-else
                :message="msg"
                :hide-run-usage="hideRunUsage"
                :hide-reasoning="hideReasoning"
                :assistant-agent="assistantAgent"
                :user-profile-name="userProfileName"
                :user-profile-avatar="userProfileAvatar"
                :highlight="chatStore.focusMessageId === msg.id"
                :show-fork-action="!selecting && canForkActiveSession && msg.id === lastForkActionMessageId"
              />
            </div>
            <div v-if="selecting && row.group?.deleteBlockedReason" class="message-selection-locked-hint">
              {{ t(row.group.deleteBlockedReason === 'compressed' ? 'chat.messageAlreadyCompressed' : 'chat.messageCompressionBoundaryUnknown') }}
            </div>
          </div>
        </div>
      </template>
      <template #after>
        <Transition name="fade">
        <div v-if="isRunIndicatorActive" class="streaming-indicator">
          <LiveReasoningStatus
            :deployment-session-id="chatStore.activeSessionId || ''"
            :agent="assistantAgent"
            :hide-reasoning="hideReasoning"
            :activity-label="activityLabel"
            :reasoning="liveReasoningDetail?.reasoning"
            :reasoning-id="liveReasoningDetail?.messageId"
            :elapsed="formattedThinkingElapsed"
          />
          <div v-if="visibleToolCalls.length > 0 || chatStore.compressionState || chatStore.abortState" class="tool-calls-panel">
            <!-- Abort indicator -->
            <div v-if="chatStore.abortState" class="tool-call-item compression-item">
              <svg
                v-if="chatStore.abortState.aborting"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                class="tool-call-icon"
              >
                <path d="M10 9v6m4-6v6M5 5h14v14H5z" />
              </svg>
              <svg
                v-else
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                class="tool-call-icon"
              >
                <path d="M5 13l4 4L19 7" />
              </svg>
              <span class="tool-call-name">
                {{
                  chatStore.abortState.aborting
                    ? chatStore.abortState.timedOut
                      ? (chatStore.abortState.message || 'Still stopping... new messages will be queued')
                      : 'Pausing... waiting for the run to stop and sync'
                    : chatStore.abortState.synced
                      ? 'Paused and synced'
                      : 'Paused'
                }}
              </span>
              <span
                v-if="chatStore.abortState.aborting"
                class="tool-call-spinner"
              ></span>
            </div>
            <!-- Compression indicator -->
            <div v-if="chatStore.compressionState" class="tool-call-item compression-item">
              <svg
                v-if="chatStore.compressionState.compressing"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                class="tool-call-icon"
              >
                <path d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              <svg
                v-else-if="chatStore.compressionState.compressed"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                class="tool-call-icon"
              >
                <path d="M5 13l4 4L19 7" />
              </svg>
              <span class="tool-call-name">
                {{
                  chatStore.compressionState.compressing
                    ? `Compressing... (${chatStore.compressionState.messageCount} msgs, ~${formatTokens(chatStore.compressionState.beforeTokens)} tokens)`
                    : chatStore.compressionState.compressed
                      ? `Compressed ${chatStore.compressionState.messageCount} msgs: ~${formatTokens(chatStore.compressionState.beforeTokens)} → ~${formatTokens(chatStore.compressionState.afterTokens)} tokens`
                      : `Compression skipped`
                }}
              </span>
              <span
                v-if="chatStore.compressionState.compressing"
                class="tool-call-spinner"
              ></span>
            </div>
            <!-- Tool calls -->
            <div
              v-for="tc in visibleToolCalls"
              v-page-node="() => ({ kind: 'tool', key: tc.id, text: [tc.toolName, tc.toolStatus].filter(Boolean).join(' · ') })"
              :key="tc.id"
              class="tool-call-item"
              :class="{ 'subagent-entry': isSubagentToolCall(tc) }"
              :role="isSubagentToolCall(tc) ? 'button' : undefined"
              :tabindex="isSubagentToolCall(tc) ? 0 : undefined"
              :title="isSubagentToolCall(tc) ? t('subagent.open') : undefined"
              @click="handleToolCallClick(tc)"
              @keydown.enter.prevent="handleToolCallClick(tc)"
              @keydown.space.prevent="handleToolCallClick(tc)"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                class="tool-call-icon"
              >
                <path
                  d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"
                />
              </svg>
              <span class="tool-call-name">{{ tc.toolName }}</span>
              <span
                v-if="tc.toolPreview"
                class="tool-call-preview"
                :title="tc.toolPreview"
              >{{ toolPreviewText(tc.toolPreview) }}</span>
              <span
                v-if="tc.toolDuration !== undefined && tc.toolStatus !== 'running'"
                class="tool-call-duration"
                :title="$t('chat.executionDuration')"
              >{{ formatToolDuration(tc.toolDuration) }}</span
              >
              <svg
                v-if="tc.toolStatus === 'done'"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                class="tool-call-success-icon"
              >
                <circle cx="12" cy="12" r="10" fill="currentColor" fill-opacity="0.15"/>
                <path
                  d="M8 12L11 15L16 9"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  fill="none"
                />
              </svg>
              <span
                v-if="tc.toolStatus === 'running'"
                class="tool-call-spinner"
              ></span>
              <svg
                v-if="tc.toolStatus === 'error'"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                class="tool-call-error-icon"
              >
                <circle cx="12" cy="12" r="10" fill="currentColor" fill-opacity="0.15"/>
                <path
                  d="M15 9L9 15M9 9L15 15"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  fill="none"
                />
              </svg>
            </div>
          </div>
        </div>
        </Transition>
      </template>
    </VirtualMessageList>
    <Teleport v-if="selecting" :to="selectionActionsTarget || 'body'" :disabled="!selectionActionsTarget">
      <div class="message-selection-toolbar">
        <NButton size="small" quaternary circle :title="t('chat.deleteSelectedMessages')" :aria-label="t('chat.deleteSelectedMessages')"
          :loading="deletingMessages" :disabled="selectionUnavailable || !selectedMessages.size" @click="showDeleteConfirmation = true">
          <template #icon>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6" />
            </svg>
          </template>
        </NButton>
        <NButton size="small" quaternary circle :title="t('common.cancel')" :aria-label="t('common.cancel')" :disabled="deletingMessages" @click="cancelSelection">
          <template #icon>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </template>
        </NButton>
      </div>
    </Teleport>
    <div v-if="isSearchLoading" class="message-search-loading" role="status" :aria-label="t('common.loading')">
      <NSpin :description="t('common.loading')" />
    </div>
    <button
      v-if="showScrollBottomButton && !isSearchLoading"
      type="button"
      class="scroll-bottom-button"
      :aria-label="t('chat.scrollToBottom')"
      :title="t('chat.scrollToBottom')"
      @click="handleScrollBottomClick"
    >
      <svg
        class="scroll-bottom-icon"
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="m7 10 5 5 5-5" />
        <path d="M6 19h12" />
      </svg>
    </button>
    <div
      v-if="visibleApproval || visibleClarify || queuedMessages.length > 0"
      class="message-float-stack"
    >
    <Teleport to="body" :disabled="!props.approvalPortalToBody">
      <Transition name="queue-float">
        <div
          v-if="visibleApproval"
          class="approval-float-panel"
          :class="{ 'approval-float-panel--global': props.approvalPortalToBody }"
        >
          <div class="float-panel-header">
            <span class="approval-float-icon" aria-hidden="true">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            </span>
            <span>{{ t("chat.approvalKicker") }}</span>
            <PendingInteractionCountdown :deadline="visibleApproval.countdownDeadline" />
          </div>
          <div class="approval-float-title">{{ t("chat.approvalTitle") }}</div>
          <div class="approval-float-desc">{{ visibleApproval.description }}</div>
          <div v-if="visibleApproval.submissionFailed" role="alert">{{ t('chat.approvalSendFailed') }}</div>
          <code class="approval-float-command">{{ visibleApproval.command }}</code>
          <div class="approval-float-actions">
            <NButton
              v-if="visibleApproval.isMemoryWrite"
              size="small"
              type="primary"
              @click="handleApproval('once')"
              :disabled="visibleApproval.submitting"
            >
              {{ t("chat.approvalAgree") }}
            </NButton>
            <NButton
              v-if="!visibleApproval.isMemoryWrite && visibleApproval.choices.includes('once')"
              size="small"
              type="primary"
              @click="handleApproval('once')"
              :disabled="visibleApproval.submitting"
            >
              {{ t("chat.approvalAllowOnce") }}
            </NButton>
            <NButton
              v-if="!visibleApproval.isMemoryWrite && visibleApproval.choices.includes('session')"
              size="small"
              secondary
              @click="handleApproval('session')"
              :disabled="visibleApproval.submitting"
            >
              {{ t("chat.approvalAllowSession") }}
            </NButton>
            <NButton
              v-if="!visibleApproval.isMemoryWrite && visibleApproval.choices.includes('always')"
              size="small"
              secondary
              @click="handleApproval('always')"
              :disabled="visibleApproval.submitting"
            >
              {{ t("chat.approvalAlways") }}
            </NButton>
            <NButton
              v-if="visibleApproval.isMemoryWrite || visibleApproval.choices.includes('deny')"
              size="small"
              type="error"
              secondary
              @click="handleApproval('deny')"
              :disabled="visibleApproval.submitting"
            >
              {{ t("chat.approvalDeny") }}
            </NButton>
          </div>
        </div>
      </Transition>
    </Teleport>
      <Transition name="queue-float">
        <div v-if="!visibleApproval && visibleClarify" class="approval-float-panel">
          <div class="float-panel-header">
            <span class="approval-float-icon" aria-hidden="true">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </span>
            <span>{{ t("chat.clarifyKicker") }}</span>
            <PendingInteractionCountdown :deadline="visibleClarify.countdownDeadline" />
          </div>
          <div class="approval-float-title">{{ t("chat.clarifyTitle") }}</div>
          <div class="approval-float-desc">{{ visibleClarify.question }}</div>
          <div v-if="visibleClarify.submissionFailed" role="alert">{{ t('chat.clarifySendFailed') }}</div>
          <div v-if="visibleClarify.choices && visibleClarify.choices.length" class="approval-float-actions">
            <NButton
              v-for="choice in visibleClarify.choices"
              :key="choice"
              size="small"
              type="primary"
              :disabled="visibleClarify.submitting"
              @click="handleClarify(choice)"
            >
              {{ choice }}
            </NButton>
            <NButton size="small" type="error" secondary :disabled="visibleClarify.submitting" @click="handleClarify('')">
              {{ t("chat.clarifyDismiss") }}
            </NButton>
          </div>
          <div class="clarify-float-input-row">
            <NInput
              v-model:value="clarifyResponse"
              size="small"
              :type="visibleClarify.responseMode === 'editor' ? 'textarea' : 'text'"
              :placeholder="t('chat.clarifyPlaceholder')"
              :disabled="visibleClarify.submitting"
            />
            <NButton size="small" type="primary" :loading="visibleClarify.submitting" @click="handleClarify()">
              {{ t("chat.clarifySubmit") }}
            </NButton>
          </div>
        </div>
      </Transition>
      <Transition name="queue-float">
        <MessageQueueFloatPanel
          :items="queuedFloatItems"
          :can-insert="canInsertQueuedMessages"
          :active-insert-id="activeQueueInsertion?.queueId"
          :insert-title="item => queueInsertionTitle(item.id)"
          @insert="insertQueuedMessage"
          @remove="removeQueuedMessage"
        />
      </Transition>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use "@/styles/variables" as *;
@use "@/styles/person-avatar" as *;

.message-list-shell {
  color: $text-primary;
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}

.message-selection-toolbar {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding: 8px 0;
  margin-bottom: 4px;
}

.message-selection-row {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  grid-template-areas: 'checkbox body';
  align-items: center;
  gap: 12px;
  // Selection boundaries remain visible even when the content surface is transparent.
  border: 1px dashed color-mix(in srgb, var(--accent-primary) 40%, transparent);
  border-radius: var(--radius-component, 8px);
  padding: 12px;
  cursor: pointer;

  &.is-locked {
    cursor: not-allowed;
  }

  &.is-selected {
    border-style: solid;
    border-color: var(--accent-primary);
  }

  &.message-selection-user {
    grid-template-columns: minmax(0, 1fr) 20px;
    grid-template-areas: 'body checkbox';
  }

  .message-selection-checkbox {
    grid-area: checkbox;
    justify-self: center;
  }

  .message-selection-body {
    grid-area: body;
    min-width: 0;
  }

  .message-selection-content + .message-selection-content {
    margin-top: 16px;
  }
}

.message-selection-locked-hint {
  margin-top: 8px;
  color: $text-secondary;
  font-size: 12px;
}

.message-selection-loading {
  align-self: center;
  padding: 8px;
}

.message-list--search-loading {
  opacity: 0;
  pointer-events: none;
}

.message-search-loading {
  position: absolute;
  inset: 0;
  z-index: 9;
  display: grid;
  place-items: center;
  background: var(--theme-content-bg, $bg-main-surface);
}

.message-float-stack {
  position: absolute;
  right: 16px;
  bottom: 16px;
  z-index: 8;
  display: flex;
  flex-direction: column;
  gap: calc(10px * var(--spacing-scale, 1));
  width: min(720px, calc(100% - 32px));
  pointer-events: none;
}

.scroll-bottom-button {
  position: absolute;
  right: 18px;
  bottom: 18px;
  z-index: 7;
  width: 38px;
  height: 38px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  border: var(--border-width, 1px) solid rgba(var(--accent-primary-rgb), 0.24);
  background: rgba(255, 255, 255, 0.94);
  color: var(--accent-primary);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.16);
  padding: 0;
  cursor: pointer;

  .dark & {
    background: rgba(38, 38, 38, 0.94);
  }
}

.scroll-bottom-button:hover {
  background: rgba(var(--accent-primary-rgb), 0.1);
}

.scroll-bottom-icon {
  width: 19px;
  height: 19px;
}

.approval-float-panel,
.queue-float-panel {
  pointer-events: auto;
  width: 100%;
  padding: calc(10px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--accent-info-rgb), 0.22);
  border-radius: var(--radius-component, 16px);
  background: #ffffff;
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.14);
  backdrop-filter: blur(14px);

  .dark & {
    background: #262626;
  }
}

.approval-float-panel {
  border-color: rgba(var(--accent-primary-rgb), 0.24);
}

.approval-float-panel--global {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2147483000;
  width: min(720px, calc(100vw - 32px));
}

.queue-float-panel {
  align-self: flex-end;
  width: min(380px, 100%);
}

.float-panel-header {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(2px * var(--spacing-scale, 1)) calc(4px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  color: var(--accent-primary);
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  font-weight: 700;
  line-height: var(--line-height, 1.2);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.approval-float-icon {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-primary);
  background: rgba(var(--accent-primary-rgb), 0.12);
  border: var(--border-width, 1px) solid rgba(var(--accent-primary-rgb), 0.24);
}

.approval-float-title {
  padding: 0 calc(4px * var(--spacing-scale, 1));
  font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  font-weight: 700;
  line-height: var(--line-height, 1.3);
  color: $text-primary;
}

.approval-float-desc {
  padding: 0 calc(4px * var(--spacing-scale, 1));
  margin-top: 5px;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, 1.45);
  color: $text-secondary;
}

.approval-float-command {
  display: block;
  margin: 8px 4px 0;
  max-height: 96px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: "SFMono-Regular", "Cascadia Code", "Roboto Mono", Consolas, monospace;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  line-height: var(--line-height, 1.45);
  color: $text-primary;
  background: rgba(255, 255, 255, 0.68);
  border: var(--border-width, 1px) solid $border-color;
  border-radius: var(--radius-component, 11px);
  padding: calc(8px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));

  .dark & {
    background: rgba(255, 255, 255, 0.08);
  }
}

.approval-float-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: calc(8px * var(--spacing-scale, 1));
  margin-top: 10px;
  padding: calc(10px * var(--spacing-scale, 1)) calc(4px * var(--spacing-scale, 1)) 0;
  border-top: var(--border-width, 1px) solid $border-color;
}

.clarify-float-input-row {
  display: flex;
  gap: calc(8px * var(--spacing-scale, 1));
  margin-top: 10px;
  padding: calc(10px * var(--spacing-scale, 1)) calc(4px * var(--spacing-scale, 1)) 0;
  border-top: var(--border-width, 1px) solid $border-color;

  :deep(.n-input) {
    flex: 1 1 auto;
    min-width: 0;
  }

  :deep(.n-button) {
    flex: 0 0 auto;
  }
}

.queue-float-header {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  padding: calc(2px * var(--spacing-scale, 1)) calc(4px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  color: $text-secondary;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-weight: 600;

  strong {
    margin-inline-start: auto;
    min-width: 20px;
    height: 20px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    background: rgba(var(--accent-info-rgb), 0.16);
    color: var(--accent-info);
  }
}

.queue-orbit {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: var(--border-width, 1px) solid rgba(var(--accent-info-rgb), 0.28);
  position: relative;
  animation: queue-spin 1.6s linear infinite;

  span {
    position: absolute;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    right: -2px;
    top: 5px;
    background: var(--accent-info);
    box-shadow: 0 0 12px rgba(var(--accent-info-rgb), 0.65);
  }
}

.queue-float-list {
  display: flex;
  flex-direction: column;
  gap: calc(6px * var(--spacing-scale, 1));
  max-height: 172px;
  overflow-y: auto;
}

.queue-float-item {
  display: flex;
  align-items: center;
  gap: calc(8px * var(--spacing-scale, 1));
  min-height: 34px;
  padding: calc(7px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  border-radius: var(--radius-component, 11px);
  background: rgba(255, 255, 255, 0.68);
  color: $text-primary;

  .dark & {
    background: rgba(255, 255, 255, 0.08);
  }
}

.queue-index {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-component, 7px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: var(--accent-info);
  background: rgba(var(--accent-info-rgb), 0.12);
}

.queue-text {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
}

.queue-insert,
.queue-remove {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--radius-component, 8px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: $text-muted;
  background: transparent;
  cursor: pointer;
  transition: all $transition-fast;
}

.queue-insert {
  color: var(--accent-info);

  &:hover:not(:disabled) {
    color: var(--accent-primary);
    background: rgba(var(--accent-primary-rgb), 0.12);
    transform: translateY(-1px);
  }

  &:disabled {
    cursor: default;
    opacity: 0.34;
  }

  &.queue-insert--active {
    opacity: 1;
    color: var(--accent-primary);
    background: rgba(var(--accent-primary-rgb), 0.12);

    svg {
      animation: queue-insert-pulse 0.9s ease-in-out infinite alternate;
    }
  }
}

.queue-remove {

  &:hover {
    color: $error;
    background: rgba($error, 0.1);
  }
}

@media (max-width: 640px) {
  .message-float-stack {
    left: 8px;
    right: 8px;
    bottom: 8px;
    width: auto;
    gap: calc(8px * var(--spacing-scale, 1));
  }

  .approval-float-panel,
  .queue-float-panel {
    padding: calc(7px * var(--spacing-scale, 1));
    border-radius: var(--radius-component, 14px);
  }

  .approval-float-panel--global {
    left: 8px;
    right: 8px;
    bottom: max(8px, env(safe-area-inset-bottom));
    width: auto;
  }

  .queue-float-header {
    padding: 0 calc(2px * var(--spacing-scale, 1));
    font-size: calc(var(--font-size-base, 14px) * 11 / 14);

    span:nth-child(2) {
      display: none;
    }
  }

  .queue-orbit {
    width: 16px;
    height: 16px;

    span {
      width: 5px;
      height: 5px;
      top: 5px;
    }
  }

  .queue-float-list {
    margin-top: 6px;
    max-height: min(220px, 34dvh);
    overflow-y: auto;
  }

  .queue-float-item {
    min-height: 30px;
    padding: calc(5px * var(--spacing-scale, 1)) calc(6px * var(--spacing-scale, 1));
  }

  .queue-index {
    width: 18px;
    height: 18px;
    border-radius: var(--radius-component, 6px);
    font-size: calc(var(--font-size-base, 14px) * 10 / 14);
  }

  .queue-text {
    font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  }

  .queue-insert,
  .queue-remove {
    width: 22px;
    height: 22px;
  }

  .approval-float-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));

    :deep(.n-button) {
      width: 100%;
    }
  }

  .clarify-float-input-row {
    flex-direction: column;

    :deep(.n-button) {
      width: 100%;
    }
  }

  .tool-calls-panel .tool-call-item {
    width: 100%;
  }
}

@keyframes queue-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes queue-insert-pulse {
  from {
    transform: translateY(1px);
  }
  to {
    transform: translateY(-2px);
  }
}

.queue-float-enter-active,
.queue-float-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.queue-float-enter-from,
.queue-float-leave-to {
  opacity: 0;
  transform: translateY(10px) scale(0.98);
}

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: $text-muted;
  gap: calc(12px * var(--spacing-scale, 1));

  .empty-logo {
    width: 48px;
    height: 48px;
    object-fit: contain;
    opacity: 0.25;
    &--person { @include person-avatar(48px); opacity: 1; }
  }

  p {
    font-size: calc(var(--font-size-base, 14px) * 14 / 14);
  }
}

.history-loader-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(0, 0, 0, 0.16);
  border-top-color: $accent-primary;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;

  .dark & {
    border-color: rgba(255, 255, 255, 0.18);
    border-top-color: $accent-primary;
  }
}

.history-loader {
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}


.history-archive-link-wrap {
  display: flex;
  justify-content: center;
  padding-bottom: calc(8px * var(--spacing-scale, 1));
}

.history-archive-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  max-width: 100%;
  min-height: 28px;
  padding: calc(5px * var(--spacing-scale, 1)) calc(10px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--accent-primary-rgb), 0.22);
  border-radius: 999px;
  background: rgba(var(--accent-primary-rgb), 0.08);
  color: var(--accent-primary);
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  font-weight: 600;
  line-height: var(--line-height, 1.3);
  text-decoration: none;
  white-space: normal;
  text-align: center;
}

.history-archive-link:hover {
  background: rgba(var(--accent-primary-rgb), 0.14);
}

 .fork-divider {
  display: grid;
  grid-template-columns: minmax(24px, 1fr) auto minmax(24px, 1fr);
  align-items: center;
  gap: calc(12px * var(--spacing-scale, 1));
  width: min(760px, 100%);
  margin: 12px auto 18px;
  color: var(--text-secondary);
}

.fork-divider-line {
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(var(--accent-primary-rgb), 0.26), transparent);
}

.fork-divider-pill {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: calc(8px * var(--spacing-scale, 1));
  max-width: min(560px, calc(100vw - 56px));
  padding: calc(7px * var(--spacing-scale, 1)) calc(12px * var(--spacing-scale, 1));
  border: var(--border-width, 1px) solid rgba(var(--accent-primary-rgb), 0.22);
  border-radius: 999px;
  background: var(--theme-card-bg, var(--bg-card));
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.05);
  font-size: calc(var(--font-size-base, 14px) * 12 / 14);
  line-height: var(--line-height, 1.35);
}

.fork-divider-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  color: var(--accent-primary);
  flex: 0 0 auto;
}

.fork-divider-icon svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.fork-divider-text {
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.fork-divider-link {
  overflow: hidden;
  max-width: 220px;
  color: var(--text-primary);
  font-weight: 700;
  text-decoration: none;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fork-divider-link:hover {
  color: var(--accent-primary);
  text-decoration: underline;
}


@media (max-width: 640px) {
  .fork-divider {
    grid-template-columns: 1fr;
    gap: calc(8px * var(--spacing-scale, 1));
  }

  .fork-divider-line {
    display: none;
  }
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.4s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

.streaming-indicator {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  flex: 0 0 120px;
  gap: calc(8px * var(--spacing-scale, 1));
  width: 100%;
  max-width: 100%;
  height: 120px;
  min-height: 120px;
  max-height: 120px;
  min-width: 0;
  padding: calc(4px * var(--spacing-scale, 1));
  box-sizing: border-box;
  overflow: hidden;
}

.tool-calls-panel {
  display: flex;
  flex: 0 0 26px;
  flex-direction: row;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: calc(4px * var(--spacing-scale, 1));
  width: 520px;
  min-width: 0;
  max-width: 100%;
  height: 26px;
  min-height: 26px;
  max-height: 26px;
  overflow: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  &::-webkit-scrollbar {
    display: none;
  }
}

.tool-call-item {
  display: flex;
  flex: 1 1 0;
  align-items: center;
  gap: calc(6px * var(--spacing-scale, 1));
  width: auto;
  max-width: 100%;
  height: 26px;
  min-height: 26px;
  max-height: 26px;
  min-width: 0;
  box-sizing: border-box;
  overflow: hidden;
  font-size: calc(var(--font-size-base, 14px) * 11 / 14);
  color: $text-secondary;
  padding: calc(3px * var(--spacing-scale, 1)) calc(8px * var(--spacing-scale, 1));
  background: rgba(0, 0, 0, 0.03);
  border-radius: $radius-sm;

  &.subagent-entry {
    cursor: pointer;

    &:hover,
    &:focus-visible {
      outline: none;
      background: rgba(var(--accent-primary-rgb), 0.09);
    }
  }

  .dark & {
    background: rgba(255, 255, 255, 0.06);
  }

  &.compression-item {
    color: $text-muted;
    font-size: calc(var(--font-size-base, 14px) * 10 / 14);

    .tool-call-name {
      flex: 1 1 auto;
      max-width: none;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }

  .tool-call-icon {
    flex-shrink: 0;
    color: $text-muted;
  }

  .tool-call-name {
    font-family: var(--font-code, $font-code);
    flex: 0 1 auto;
    min-width: 0;
    max-width: 34%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tool-call-preview {
    display: block;
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: none;
    color: $text-muted;
  }
}

.tool-call-spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid $text-muted;
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
  flex-shrink: 0;
}

.tool-call-error-icon {
  color: #ff4d4f;
  flex-shrink: 0;
  margin-inline-start: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tool-call-duration {
  font-size: calc(var(--font-size-base, 14px) * 10 / 14);
  color: $text-muted;
  font-family: var(--font-code, $font-code);
  margin-inline-start: 4px;
  flex-shrink: 0;
}

.tool-call-success-icon {
  color: #52c41a;
  flex-shrink: 0;
  margin-inline-start: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
