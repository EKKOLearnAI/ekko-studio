<script setup lang="ts">
import { ref, shallowRef, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { NAlert, NButton, NEmpty, NInput, NSelect } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { getRoomDetail, listRooms, type ChatMessage } from '@/api/studio/group-chat'
import type { WorkspaceInfo } from '@/api/studio/cloud-chat'
import { subscribe } from '@/api/studio/cloud-service-client'

const { info } = defineProps<{ info: WorkspaceInfo }>()
const { t } = useI18n()
const messages = ref<ChatMessage[]>([])
const log = ref<HTMLElement>()
const rooms = shallowRef<{ label: string; value: string }[]>([])
const room = ref('')
const draft = ref('')
const busy = ref(true)
const failed = ref(false)
let channel: ReturnType<typeof subscribe> | undefined
let disposed = false
function scroll() {
  void nextTick(() => { if (log.value) log.value.scrollTop = log.value.scrollHeight })
}
function push(event: string, data: unknown) {
  if (event === 'disconnect' || event === 'connect_error') failed.value = true
  const message = data as ChatMessage & { delta?: string; messageIds?: string[] }
  if (!message || message.roomId !== room.value) return
  const index = messages.value.findIndex(m => m.id === message.id)
  if (event === 'message' || event === 'message_stream_start') {
    if (index < 0) messages.value.push(message)
    else messages.value[index] = message
  } else if (event === 'message_stream_delta' && index >= 0) {
    messages.value[index]!.content += message.delta || ''
  } else if (event === 'messages_deleted') {
    messages.value = messages.value.filter(m => !message.messageIds?.includes(m.id))
  } else return
  scroll()
}

async function join(id: string) {
  busy.value = true
  failed.value = false
  channel?.close()
  room.value = id
  messages.value = []
  localStorage.setItem('route:room', id)
  draft.value = localStorage.getItem('group:draft:' + id) || ''
  try {
    const detail = await getRoomDetail(id, { limit: 100 })
    if (disposed || room.value !== id) return
    messages.value = detail.messages
    channel = subscribe('group', push)
    const result = await channel.call<{ error?: string; messages?: ChatMessage[] }>('join', { roomId: id, name: info.username })
    if (!result || result.error) throw new Error('join_failed')
    const map = new Map(messages.value.map(m => [m.id, m]))
    for (const item of result.messages || []) map.set(item.id, item)
    messages.value = [...map.values()]
    scroll()
  } catch { failed.value = true }
  finally { busy.value = false }
}

function save(value: string) {
  draft.value = value
  localStorage.setItem('group:draft:' + room.value, value)
}
async function send() {
  if (busy.value || !draft.value.trim() || !channel || failed.value) return
  busy.value = true
  const id = crypto.randomUUID()
  const content = draft.value
  try {
    const result = await channel.call<{ id?: string; error?: string }>('message', { roomId: room.value, id, content })
    if (disposed) return
    if (!result || result.error) throw new Error('send_failed')
    save('')
    if (!messages.value.some(m => m.id === id || m.id === result.id)) {
      push('message', { roomId: room.value, id: result.id || id, senderName: info.username, content })
    }
  } catch { failed.value = true }
  finally { busy.value = false }
}
async function load() {
  busy.value = true
  failed.value = false
  try {
    const list = await listRooms()
    if (disposed) return
    rooms.value = list.rooms.map(r => ({ label: r.name, value: r.id }))
    const selected = rooms.value.find(r => r.value === localStorage.getItem('route:room')) || rooms.value[0]
    if (selected) await join(selected.value)
  } catch { failed.value = true }
  finally { busy.value = false }
}
onMounted(load)
onBeforeUnmount(() => { disposed = true; channel?.close() })
</script>

<template>
  <div class="row">
    <NSelect :value="room" :options="rooms" :loading="busy" :disabled="busy" @update:value="join" />
    <NButton :disabled="busy" @click="load">{{ t('common.refresh') }}</NButton>
  </div>
  <NAlert v-if="failed" type="error">{{ t('remoteDevices.uncertain') }}</NAlert>
  <NEmpty v-if="!busy && !rooms.length" :description="t('common.noData')" />
  <div ref="log" role="log" class="group-log">
    <article v-for="message in messages" :key="message.id">
      <strong>{{ message.senderName }}</strong>
      <p>{{ message.content }}</p>
    </article>
  </div>
  <div v-if="room" class="row">
    <NInput type="textarea" :rows="2" :value="draft" :disabled="busy || failed" @update:value="save" />
    <NButton :disabled="busy || failed || !draft.trim()" type="primary" @click="send">{{ t('chat.send') }}</NButton>
  </div>
</template>

<style scoped lang="scss">
.row { display: flex; gap: 12px; align-items: center; }
.group-log { flex: 1; overflow: auto; min-height: 120px; }
p { white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0 18px; }
</style>
