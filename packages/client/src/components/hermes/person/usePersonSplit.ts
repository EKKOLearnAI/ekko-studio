import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { personRequest, type PersonSnapshot } from '@/api/person'
import { useChatStore } from '@/stores/hermes/chat'

const dragType = 'application/x-ekko-person-session'
interface Pane {
  key: number
  id: string
  snapshot: PersonSnapshot
}

export function usePersonSplit(options: {
  selected: Readonly<Ref<string>>
  data: Ref<PersonSnapshot | null>
  enabled: Readonly<Ref<boolean>>
  canChange: () => boolean
  focus: (id: string) => void
  failed: (error: unknown) => void
}) {
  const { selected, data, enabled } = options
  const router = useRouter()
  const chat = useChatStore()
  const split = shallowRef<Pane[]>([])
  const openIds = computed(() => new Set(split.value.map(item => item.id)))
  const isSplit = computed(() => openIds.value.has(selected.value))
  let nextKey = 0
  const singleKey = ref(0)
  const panes = computed<Pane[]>(() => {
    const snapshot = data.value
    if (!snapshot?.session) return []
    if (!isSplit.value) return [...split.value, { id: selected.value, key: singleKey.value, snapshot }]
    return split.value.map(pane => pane.id === selected.value ? { ...pane, snapshot } : pane)
  })
  const dragging = ref('')
  const over = ref(false)
  const loading = ref('')
  let recent: string[] = []
  let opening: Pane | undefined
  let controller = new AbortController()
  let queue = Promise.resolve()

  function endDrag() {
    dragging.value = ''
    over.value = false
  }
  function setPanes(items: Pane[]) {
    if (items.length < 2) {
      singleKey.value = items[0]?.key ?? singleKey.value
      items = []
    }
    split.value = items
    recent = recent.filter(id => openIds.value.has(id))
    chat.setSplitSessions([...openIds.value])
  }
  function cancelDrops() {
    controller.abort()
    controller = new AbortController()
    opening = undefined
    loading.value = ''
    endDrag()
  }
  onBeforeUnmount(() => { cancelDrops(); chat.setSplitSessions([]) })

  // Keep the same component keys when entering/leaving split mode. Only commit a
  // new pane after navigation succeeds, including the unsaved-file guard.
  watch(selected, (id, previous) => {
    const outgoing = data.value
    const joining = opening?.id === id
    const incoming = joining ? opening : split.value.find(item => item.id === id)
    const wasGrouped = openIds.value.has(previous)
    if (wasGrouped && outgoing?.session?.id === previous) {
      split.value = split.value.map(item => item.id === previous ? { ...item, snapshot: outgoing } : item)
    }
    // A sidebar click outside the group opens a solo view, retaining the other
    // transcripts, their socket subscriptions and the user's custom layout.
    if (!incoming) { cancelDrops(); return }
    if (joining && outgoing?.session) {
      const items = wasGrouped ? split.value : [{ key: singleKey.value, id: previous, snapshot: outgoing }]
      setPanes([...items, incoming])
      if (!wasGrouped) singleKey.value = ++nextKey
    }
    recent = [id, previous, ...recent.filter(item => item !== id && item !== previous)]
      .filter(item => openIds.value.has(item))
    data.value = incoming.snapshot
  }, { flush: 'sync' })

  async function activate(id: string, focus = false) {
    if (id !== selected.value) {
      const failure = await router.replace({ name: 'hermes.person', query: { session: id } })
      if (failure || selected.value !== id) return false
    }
    if (focus) options.focus(id)
    return true
  }
  async function removePanes(ids: Set<string>) {
    if (!split.value.length) return
    const remaining = split.value.filter(item => !ids.has(item.id))
    if (remaining.length === split.value.length) return
    if (isSplit.value && ids.has(selected.value)) {
      const next = recent.find(id => !ids.has(id))
      if (next && !await activate(next)) return
    }
    setPanes(remaining)
    if (remaining.length) options.focus(selected.value)
  }
  function startDrag(event: DragEvent, id: string) {
    if (!enabled.value || !event.dataTransfer) { event.preventDefault(); return }
    event.dataTransfer.clearData()
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(dragType, id)
    dragging.value = id
  }
  function dragOver(event: DragEvent) {
    if (!enabled.value || !dragging.value || !event.dataTransfer?.types.includes(dragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    over.value = true
  }
  function dragLeave(event: DragEvent) {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) over.value = false
  }
  function open(id: string) {
    if (panes.value.some(item => item.id === id)) return activate(id, true)
    const { signal } = controller
    // Fast successive drops append in drag order, independent of network latency.
    queue = queue.then(async () => {
      if (signal.aborted || !enabled.value || !options.canChange()) return
      if (openIds.value.has(id)) { await activate(id, true); return }
      loading.value = id
      try {
        const snapshot = await personRequest<PersonSnapshot>(`?include_flows=false&session_id=${encodeURIComponent(id)}`, undefined, 'GET', signal)
        if (signal.aborted || !enabled.value || snapshot.session?.id !== id) return
        opening = { id, snapshot, key: ++nextKey }
        await activate(id, true)
      } finally {
        if (!signal.aborted) { opening = undefined; loading.value = '' }
      }
    }).catch(error => { if (!signal.aborted) options.failed(error) })
    return queue
  }
  function drop(event: DragEvent) {
    if (!dragging.value || event.dataTransfer?.getData(dragType) !== dragging.value) return
    event.preventDefault()
    event.stopPropagation()
    const id = dragging.value
    endDrag()
    if (enabled.value) void open(id)
  }
  return { panes, isSplit, openIds, dragging, over, loading, startDrag, endDrag, dragOver, dragLeave, drop,
    activate, removePanes, cancelDrops, reuseSession: (id: string) => isSplit.value && opening?.id !== id }
}
