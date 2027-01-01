<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useChatStore, type Session } from '@/stores/hermes/chat'
import { useSessionStateStore } from '@/stores/hermes/session-state'
import { chatSessionAgentAvatar } from '@/utils/chat-agent-avatar'
import { usePersonTiles } from '../person/usePersonTiles'
import type { Tile } from '../person/person-tiles'
import ChatPane from './ChatPane.vue'
import PaneDividers from './PaneDividers.vue'
import MessageList from './MessageList.vue'

const props = defineProps<{
  ids: Set<string>
  sessions: Map<string, Session>
  selectionTarget: HTMLElement | null
  voice: boolean
}>()
const emit = defineEmits<{
  activate: [id: string, event: Event]
  close: [id: string]
  focusComposer: [id: string]
}>()
const custom = defineModel<Tile | null>('custom', { required: true })
const chat = useChatStore()
const states = useSessionStateStore()
const { t } = useI18n()
const tiles = usePersonTiles(computed(() => props.ids), custom)
const { preview } = tiles
const panes = computed(() => [...props.ids].flatMap(id => {
  const session = props.sessions.get(id)
  if (!session) return []
  const name = session.title || t('chat.newChat')
  const profile = session.profile || 'default'
  return [{ id, name, profile, avatar: chatSessionAgentAvatar(session).src, active: id === chat.activeSessionId }]
}))

type Transcript = InstanceType<typeof MessageList>
const lists = new Map<string, Transcript>()
function setList(id: string, list: unknown) {
  if (list) lists.set(id, list as Transcript)
  else lists.delete(id)
}
defineExpose({
  scrollToAnchor: (message: string, anchor: string) => lists.get(chat.activeSessionId || '')?.scrollToAnchor(message, anchor),
})
</script>

<template>
  <div ref="grid" class="chat-workbench">
    <ChatPane v-for="pane in panes" :key="pane.id" :session-id="pane.id" :active="pane.active" split
      :name="pane.name" :title="pane.name + ' · ' + pane.profile" :project-name="pane.profile" :avatar="pane.avatar"
      :working="states.isWorking(pane.id, chat.isSessionWorking(pane.id))"
      :style="tiles.tileStyle(pane.id)" :data-drop="preview?.id === pane.id ? preview.zone : undefined"
      @preview-move="tiles.hover($event, pane.id)" @end-move="tiles.endMove(pane.id, $event)"
      @activate="emit('activate', pane.id, $event)" @close="emit('close', pane.id)" @focus-composer="emit('focusComposer', pane.id)">
      <MessageList :ref="list => setList(pane.id, list)" :inactive-pane="!pane.active"
        :selection-actions-target="pane.active ? selectionTarget : null"
        :approval-portal-to-body="pane.active && voice" scroll-scope="chat" />
    </ChatPane>
    <PaneDividers :tiles="tiles" />
  </div>
</template>

<style scoped lang="scss">
.chat-workbench {
  position: relative; flex: 1; min-width: 0; min-height: 0;
  margin: 3px 6px; overflow: hidden;
}
</style>
