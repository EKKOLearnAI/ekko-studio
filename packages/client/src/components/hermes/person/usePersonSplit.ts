import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { personRequest, type PersonSnapshot } from '@/api/person'
import { getBaseUrl, getStoredUserId } from '@/api/client'
import { useChatStore } from '@/stores/hermes/chat'
import { readSplitLayout, saveSplitLayout } from './person-split-layout'
import type { Tile } from './person-tiles'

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
  const customLayout = shallowRef<Tile | null>(null)
  const layoutKey = `hermes.person.split:${getBaseUrl()}:${getStoredUserId() ?? ''}`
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

  // Persist only committed membership, selection order and dividers. Wait for
  // usePersonTiles to fit the tree after a pane is added or removed.
  watch([openIds, selected, customLayout], ([ids, , custom], [previous]) => {
    if (ids.size || previous.size) saveSplitLayout(layoutKey, { ids: [...ids], recent, custom })
  }, { flush: 'post' })

  function fetchSnapshot(id: string, signal: AbortSignal) {
    return personRequest<PersonSnapshot>(`?include_flows=false&session_id=${encodeURIComponent(id)}`, undefined, 'GET', signal)
  }

  async function restore() {
    const saved = readSplitLayout(layoutKey)
    if (!saved) return false
    const { signal } = controller
    // The sidebar is paginated. Check each saved id against the server, even
    // when the Bot isn't in the first page. A transient failure keeps the save.
    const snapshots = await Promise.all(saved.ids.map(async id => {
      try {
        const snapshot = await fetchSnapshot(id, signal)
        return snapshot.session?.id === id ? snapshot : null
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null
        throw error
      }
    })).catch(error => { if (!signal.aborted) options.failed(error) })
    if (!snapshots || signal.aborted) return false
    const items = snapshots.flatMap(snapshot => snapshot?.session
      ? [{ id: snapshot.session.id, key: ++nextKey, snapshot }] : [])
    const target = selected.value
    const needsSelection = !target || (saved.ids.includes(target) && !items.some(item => item.id === target))
    if (items.length < 2) {
      saveSplitLayout(layoutKey, null)
      if (needsSelection && items[0]) await activate(items[0].id)
      return false
    }
    recent = [target, ...saved.recent.filter(id => id !== target)]
    setPanes(items)
    customLayout.value = saved.custom
    if (needsSelection) await activate(recent[0]!)
    if (signal.aborted) return false
    for (const { id, snapshot } of items) {
      if (id === selected.value) data.value = snapshot
      else chat.resumeSplitSession(snapshot.session!)
    }
    return isSplit.value
  }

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
        const snapshot = await fetchSnapshot(id, signal)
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
  return { panes, isSplit, openIds, customLayout, restore, dragging, over, loading, startDrag, endDrag, dragOver, dragLeave, drop,
    activate, removePanes, cancelDrops, reuseSession: (id: string) => isSplit.value && opening?.id !== id }
}
