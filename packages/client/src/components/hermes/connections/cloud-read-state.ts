import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { SessionListState, SessionStateSnapshot } from '../../../../../shared/session-state'
import { subscribe } from '@/api/studio/cloud-service-client'

export function useCloudReadState(selected: Ref<string>, readable: Ref<boolean>) {
  const states = ref(new Map<string, SessionListState>())
  const visible = ref(!document.hidden)
  const receipts = new Map<string, string>()
  let channel: ReturnType<typeof subscribe> | undefined
  const unread = computed(() => new Set([...states.value.values()].filter(s => s.unread && !s.working).map(s => s.sessionId)))
  function visibility() { visible.value = !document.hidden }
  document.addEventListener('visibilitychange', visibility)
  function clear() {
    channel?.close()
    channel = undefined
    states.value.clear()
    receipts.clear()
  }
  function start(profile: string) {
    clear()
    function apply(row: SessionListState) {
      if (row?.sessionId && (!row.profile || row.profile === profile)) states.value.set(row.sessionId, row)
    }
    channel = subscribe('state', (event, data) => {
      if (event === 'sessions.state.snapshot') {
        states.value.clear()
        for (const row of (data as SessionStateSnapshot).sessions || []) apply(row)
      } else if (event === 'sessions.state.updated') apply(data as SessionListState)
      else if (event === 'disconnect' || event === 'connect_error') clear()
    })
    const owner = channel
    void owner.ready.catch(() => { if (owner === channel) clear() })
  }
  watch([selected, readable, visible, () => states.value.get(selected.value)], () => {
    const row = states.value.get(selected.value)
    if (!readable.value || !visible.value || !channel || !row?.unread || row.working) return
    const sessionId = row.sessionId
    const key = [row.lastMessageId, row.lastAttentionId].join('/')
    if (receipts.get(sessionId) === key) return
    receipts.set(sessionId, key)
    const owner = channel
    void channel.call<{ ok: boolean }>('sessions.read', {
      sessionId, messageId: row.lastMessageId, attentionId: row.lastAttentionId,
    }).catch(() => undefined).then(reply => {
      if (!reply?.ok && channel === owner && receipts.get(sessionId) === key) receipts.delete(sessionId)
    })
  }, { flush: 'post' })
  onBeforeUnmount(() => { clear(); document.removeEventListener('visibilitychange', visibility) })
  return { unread, start, clear }
}
