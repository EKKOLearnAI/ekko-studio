import { ref, watch, type Ref } from 'vue'
import { getSocket, type ChatMessage } from '@/api/studio/group-chat'

interface TaskSummary {
    id: string
    title: string
    lastAgent?: string | null
}

export function useGroupTaskFocus(room: Ref<string | null>, messages: Ref<ChatMessage[]>) {
    const taskFocus = ref('auto')
    const roomTasks = ref<TaskSummary[]>([])
    let request = 0

    function clearTaskFocus(removed?: Set<string>) {
        request++
        roomTasks.value = removed ? roomTasks.value.filter(task => !removed.has(task.id)) : []
        if (!removed || (taskFocus.value.startsWith('ref:') && removed.has(taskFocus.value.slice(4)))) {
            taskFocus.value = 'auto'
        }
    }
    watch(room, () => clearTaskFocus(), { flush: 'sync' })

    function refreshRoomTasks() {
        const roomId = room.value
        const token = ++request
        if (!roomId) return
        getSocket()?.emit('load_room_tasks', { roomId }, (data?: { roomId: string; tasks: TaskSummary[] }) => {
            if (token !== request || data?.roomId !== roomId || !Array.isArray(data.tasks)) return
            const pinned = roomTasks.value.find(task => taskFocus.value === 'ref:' + task.id)
            roomTasks.value = pinned && !data.tasks.some(task => task.id === pinned.id)
                ? [pinned, ...data.tasks] : data.tasks
        })
    }

    function focusForSend(referenceId?: string) {
        const mode = taskFocus.value
        const source = referenceId && mode === 'auto' ? messages.value.find(msg => msg.id === referenceId) : null
        const focus = source && (source.taskId || source.role === 'user') ? 'ref:' + source.id : mode
        const roomId = room.value
        const token = request
        return {
            focus,
            sent(id?: string) {
                if (!id || mode !== 'new' || taskFocus.value !== mode || roomId !== room.value || token !== request) return
                taskFocus.value = 'ref:' + id
                refreshRoomTasks()
            },
        }
    }

    return { taskFocus, roomTasks, refreshRoomTasks, clearTaskFocus, focusForSend }
}
