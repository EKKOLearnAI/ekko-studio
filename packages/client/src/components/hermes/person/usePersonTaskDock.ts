import { inject, onBeforeUnmount, provide, ref, shallowReactive, shallowRef, useTemplateRef, watch, type InjectionKey, type Ref } from 'vue'
import type { PersonAgentPreset, PersonSnapshot, PersonTask } from '@/api/person'
import { personExecutionRunning } from '@/utils/person-flow'
import { createRefreshQueue } from '@/utils/refresh-queue'
import type { ChatAgentAvatar } from '@/utils/chat-agent-avatar'
import { personTaskIdentity } from '@/utils/person-task-identity'

const dragType = 'application/x-ekko-person-task'
export interface DockedTask {
  taskId: string
  executionId?: string
  sessionId: string
  botName?: string | null
  title: string
  avatar: ChatAgentAvatar | null
  running: boolean
}

// Historical return cards don't carry a session ID. In a collaboration the
// message author, not the Bot that opened the drawer, owns the returned task.
export const taskOwnerKey: InjectionKey<Readonly<Ref<{ id: string; title?: string | null }>>> = Symbol('personTaskOwner')

interface TaskDrop {
  enabled: Readonly<Ref<boolean>>
  start: (event: DragEvent, task: DockedTask, onDock?: () => void) => void
  end: () => void
}
const taskDropKey: InjectionKey<TaskDrop> = Symbol('personTaskDrop')

type TaskActivity = Pick<PersonTask, 'status' | 'execution_state' | 'running' | 'activity_running'>

export function personTaskExecuting(task: TaskActivity) {
  if (task.status === 'closed' || task.status === 'completed') return false
  return task.execution_state ? personExecutionRunning(task.execution_state) : !!(task.activity_running ?? task.running)
}

export function taskShortcut(
  task: TaskActivity & Pick<PersonTask, 'id' | 'session_id' | 'session_title' | 'title' | 'selection_json' | 'execution_selection_json'>,
  executionId?: string, agents?: PersonAgentPreset[],
): DockedTask {
  return {
    taskId: task.id, executionId, sessionId: task.session_id, botName: task.session_title,
    title: task.title, avatar: personTaskIdentity(task, agents).avatar, running: personTaskExecuting(task),
  }
}

export function usePersonTaskDrag() {
  const target = inject(taskDropKey, null)
  return (task: PersonTask | DockedTask | undefined, onDock?: () => void) => {
    if (!target?.enabled.value || !task) return {}
    return {
      draggable: true,
      onDragstart: (event: DragEvent) => target.start(event, 'taskId' in task ? task : taskShortcut(task), onDock),
      onDragend: target.end,
    }
  }
}

// Mirror the Bot grid's outer quarter. The target is teleported above drawers.
export function taskDropZone(rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'width' | 'height'>, rtl: boolean) {
  const width = rect.width / 4
  return { left: (rtl ? rect.left : rect.right - width) + 'px', top: rect.top + 'px',
    width: width + 'px', height: rect.height + 'px' }
}

// Only the selected Bot's snapshot refreshes in PersonView. Share one coalesced
// read per other pinned Bot, even when several icons belong to it.
export function useOtherBotActivity(
  tasks: Readonly<Ref<DockedTask[]>>, selected: Readonly<Ref<string>>,
  load: (id: string, signal: AbortSignal) => Promise<PersonSnapshot>,
) {
  const byOwner = shallowReactive(new Map<string, Map<string, DockedTask>>())
  const queries = new Map<string, ReturnType<typeof createRefreshQueue<PersonSnapshot>>>()
  watch([tasks, selected], ([pins, current], [previous]) => {
    const owners = new Set(pins.map(task => task.sessionId))
    owners.delete(current)
    for (const [id, query] of queries) {
      if (owners.has(id)) continue
      query.dispose()
      queries.delete(id)
      byOwner.delete(id)
    }
    for (const id of owners) {
      const existing = queries.get(id)
      if (existing) {
        if (pins.some(pin => pin.sessionId === id && !previous.includes(pin))) void existing.refresh(id)
        continue
      }
      const query = createRefreshQueue({
        load,
        apply: snapshot => {
          if (snapshot.session?.id !== id) return
          const requested = new Set(tasks.value.filter(task => task.sessionId === id).map(task => task.taskId))
          const updates = new Map<string, DockedTask>()
          for (const task of [...snapshot.tasks, ...(snapshot.active_tasks ?? [])]) {
            if (requested.has(task.id)) updates.set(task.id, taskShortcut(task, undefined, snapshot.settings.agents))
          }
          byOwner.set(id, updates)
        },
        failed: () => { /* Keep the last confirmed state until the next Bot update. */ },
      })
      queries.set(id, query)
      void query.refresh(id)
    }
  })
  onBeforeUnmount(() => { for (const query of queries.values()) query.dispose() })
  return {
    byOwner,
    refresh: () => { for (const [id, query] of queries) void query.refresh(id) },
  }
}

export function usePersonTaskDock(
  selected: Readonly<Ref<string>>, enabled: Readonly<Ref<boolean>>, beforeDock: (task: DockedTask) => boolean,
) {
  const layout = useTemplateRef<HTMLElement>('chatLayout')
  const tasks = shallowRef<DockedTask[]>([])
  const zone = shallowRef<ReturnType<typeof taskDropZone>>()
  const over = ref(false)
  let source: { task: DockedTask; onDock?: () => void } | undefined

  function end() {
    if (!source) return
    document.removeEventListener('dragenter', preview, true)
    window.removeEventListener('blur', end)
    window.removeEventListener('pointerdown', end, true)
    window.removeEventListener('resize', end)
    source = undefined
    zone.value = undefined
    over.value = false
  }
  onBeforeUnmount(end)
  watch([layout, enabled, selected], end, { flush: 'sync' })

  function start(event: DragEvent, task: DockedTask, onDock?: () => void) {
    if (!enabled.value || !layout.value || !event.dataTransfer || event.defaultPrevented || !task.taskId) {
      event.preventDefault()
      return
    }
    event.dataTransfer.clearData()
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(dragType, task.taskId)
    source = { task, onDock }
    // Chromium cancels the drag if the target covers the source during dragstart.
    document.addEventListener('dragenter', preview, { once: true, capture: true })
    window.addEventListener('blur', end)
    window.addEventListener('pointerdown', end, true)
    window.addEventListener('resize', end)
  }
  function preview(event: DragEvent) {
    if (!layout.value || !event.dataTransfer?.types.includes(dragType)) { end(); return }
    zone.value = taskDropZone(layout.value.getBoundingClientRect(), document.documentElement.dir === 'rtl')
  }
  function dragOver(event: DragEvent) {
    if (!source || !event.dataTransfer?.types.includes(dragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    over.value = true
  }
  function drop(event: DragEvent) {
    const drag = source
    end()
    if (!enabled.value || !drag || event.dataTransfer?.getData(dragType) !== drag.task.taskId) return
    event.preventDefault()
    const { task, onDock } = drag
    if (!beforeDock(task)) return
    // Re-dropping a task updates its execution target without duplicating its icon.
    const index = tasks.value.findIndex(item => item.taskId === task.taskId)
    tasks.value = index < 0 ? [...tasks.value, task] : tasks.value.with(index, task)
    onDock?.()
  }
  function remove(taskId: string) {
    tasks.value = tasks.value.filter(task => task.taskId !== taskId)
  }
  function removeSessions(ids: Set<string>) {
    tasks.value = tasks.value.filter(task => !ids.has(task.sessionId))
  }
  provide(taskDropKey, { enabled, start, end })
  return { tasks, remove, removeSessions, zone, over, dragOver, drop }
}
