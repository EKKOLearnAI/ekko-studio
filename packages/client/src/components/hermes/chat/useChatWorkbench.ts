import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { getBaseUrl, getStoredUserId } from '@/api/client'
import { fetchSessionDetail } from '@/api/studio/sessions'
import { supportsPageSession } from '@/plugins/page-host'
import { mapHermesSession, useChatStore, type Session } from '@/stores/hermes/chat'
import { useProfilesStore } from '@/stores/hermes/profiles'
import { readSplitLayout, saveSplitLayout } from '../person/person-split-layout'
import type { Tile } from '../person/person-tiles'
import { usePaneDrag } from './usePaneDrag'

export function canTileChat(session: Session, filter: string | null) {
  return !!session.id && supportsPageSession(session) && session.agentPreset !== 'person'
    && !session.isArchived && (!filter || (session.profile || 'default') === filter)
}

export function useChatWorkbench(options: {
  enabled: Readonly<Ref<boolean>>
  busy: Readonly<Ref<boolean>>
  canChange: () => boolean
  focusComposer: () => void
  restoreFailed: () => void
}) {
  const chat = useChatStore()
  const profiles = useProfilesStore()
  const router = useRouter()
  const scope = computed(() => options.enabled.value
    ? 'hermes.chat.split:' + JSON.stringify([getBaseUrl(), getStoredUserId(), profiles.activeProfileName, chat.sessionProfileFilter])
    : '')
  const selected = computed(() => chat.activeSessionId || '')
  const eligible = computed(() => new Map((scope.value ? chat.sessions : [])
    .filter(session => canTileChat(session, chat.sessionProfileFilter))
    .map(session => [session.id, session])))
  const ids = shallowRef(new Set<string>())
  const custom = shallowRef<Tile | null>(null)
  const recent = ref<string[]>([])
  const split = computed(() => ids.value.has(selected.value))
  const available = computed(() => !!scope.value && !options.busy.value && eligible.value.has(selected.value))
  const drag = usePaneDrag('application/x-ekko-chat-session', available, open)
  let revision = 0
  let opening = ''

  function setMembers(members: string[], order = recent.value) {
    ids.value = new Set(members.length > 1 ? members : [])
    recent.value = [...new Set([selected.value, ...order, ...members])].filter(id => ids.value.has(id))
    chat.setSplitSessions([...ids.value])
    if (!ids.value.size) custom.value = null
  }

  // Save membership only after the divider tree has been fitted. Changing
  // profile or leaving the page must not erase the layout we just left.
  let restoredScope = ''
  watch([ids, recent, custom], () => {
    if (restoredScope && restoredScope === scope.value) {
      saveSplitLayout(restoredScope, { ids: [...ids.value], recent: recent.value, custom: custom.value })
    }
  }, { flush: 'post' })

  function detach() {
    revision++
    opening = ''
    restoredScope = ''
    drag.endDrag()
    if (ids.value.size) setMembers([])
  }
  onBeforeUnmount(detach)
  watch(scope, detach, { flush: 'sync' })

  // An ordinary chat may be outside the first page. Never reattach a Bot,
  // archived session or a late response from another user selection.
  watch([scope, () => chat.isLoadingSessions], async ([key, loading]) => {
    if (!key || loading || key === restoredScope) return
    const saved = readSplitLayout(key, id => !!id.trim() && !/^person-(main|task)-/.test(id))
    if (!saved) { restoredScope = key; return }
    const version = ++revision
    const filter = chat.sessionProfileFilter
    const missing = saved.ids.filter(id => !chat.sessions.some(session => session.id === id))
    const details = await Promise.all(missing.map(async id => {
      try {
        return await fetchSessionDetail(id, filter)
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null
        throw error
      }
    })).catch(() => null)
    if (version !== revision || key !== scope.value) return
    // A network failure is not evidence that a saved pane was deleted.
    if (!details) {
      options.restoreFailed()
      return
    }
    for (const [index, detail] of details.entries()) {
      if (detail && detail.id === missing[index] && canTileChat(mapHermesSession(detail), filter)) {
        chat.ensureSessionLoaded(detail)
      }
    }
    const members = saved.ids.filter(id => eligible.value.has(id))
    restoredScope = key
    setMembers(members, saved.recent)
    if (members.length === saved.ids.length) custom.value = saved.custom
    for (const id of ids.value) {
      if (id !== selected.value) chat.resumeSplitSession(id)
    }
    if (!router.currentRoute.value.params.sessionId && saved.recent[0] && members.includes(saved.recent[0])) {
      await activate(saved.recent[0])
    }
  }, { immediate: true })

  watch(eligible, sessions => {
    if (ids.value.size && [...ids.value].some(id => !sessions.has(id))) {
      setMembers([...ids.value].filter(id => sessions.has(id)))
    }
  })

  // Only a successful selection commits a drop. Ordinary sidebar navigation
  // outside the group keeps the group mounted, just like the Bot workspace.
  watch(selected, (id, previous) => {
    if (opening === id && eligible.value.has(previous) && eligible.value.has(id)) {
      setMembers([...(ids.value.has(previous) ? ids.value : [previous]), id])
    } else if (ids.value.has(id)) {
      recent.value = [id, ...recent.value.filter(item => item !== id)]
    }
  }, { flush: 'sync' })

  async function activate(id: string, event?: Event) {
    if (!scope.value || !eligible.value.has(id)) return false
    if (id === selected.value) return true
    if (!options.canChange()) {
      event?.preventDefault()
      event?.stopPropagation()
      if (event?.type === 'focusin') (event.target as HTMLElement).blur()
      return false
    }
    const failure = await router.replace({ name: 'hermes.session', params: { sessionId: id } })
    // ChatView applies route profile changes before switching the active store.
    // A successful router.replace can resolve one tick before that selection.
    await nextTick()
    return !failure && selected.value === id
  }

  async function open(id: string) {
    if (!available.value || !eligible.value.has(id)) return
    revision++
    restoredScope = scope.value
    opening = ids.value.has(id) ? '' : id
    try {
      if (await activate(id)) options.focusComposer()
    } finally {
      if (opening === id) opening = ''
    }
  }

  function includeCreated(origin: string, session: Session) {
    if (scope.value && eligible.value.has(origin) && canTileChat(session, chat.sessionProfileFilter)) {
      revision++
      restoredScope = scope.value
      setMembers([...(ids.value.has(origin) ? ids.value : [origin]), session.id])
    }
  }

  async function close(id: string) {
    if (id === selected.value) {
      const next = recent.value.find(item => item !== id)
      if (!next || !await activate(next)) return
    }
    setMembers([...ids.value].filter(item => item !== id))
    options.focusComposer()
  }

  function sidebarProps(session: Session) {
    if (!available.value || !eligible.value.has(session.id)) return {}
    return {
      class: { 'session-pane-open': ids.value.has(session.id) },
      draggable: true,
      onDragstart: (event: DragEvent) => drag.startDrag(event, session.id),
      onDragend: drag.endDrag,
    }
  }

  return { ids, split, eligible, custom, available, drag, sidebarProps, open, activate, includeCreated, close,
    exit: () => setMembers([]) }
}
