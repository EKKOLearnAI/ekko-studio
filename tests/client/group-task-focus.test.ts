import { beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useGroupTaskFocus } from '../../packages/client/src/stores/hermes/group-task-focus'

const emit = vi.hoisted(() => vi.fn())
vi.mock('../../packages/client/src/api/studio/group-chat', () => ({ getSocket: () => ({ emit }) }))
beforeEach(() => emit.mockReset())

it('uses references in auto mode, lets a manual choice win and ignores late room replies', () => {
  const room = ref('r')
  const base = { roomId: 'r', senderId: 's', senderName: 'Bot', timestamp: 2, content: 'answer' }
  const picker = useGroupTaskFocus(
    room,
    ref([
      { ...base, id: 'old', role: 'user' },
      { ...base, id: 'reply', role: 'assistant', taskId: 'task' },
    ]),
  )
  expect(picker.focusForSend('old').focus).toBe('ref:old')
  expect(picker.focusForSend('reply').focus).toBe('ref:reply')
  picker.taskFocus.value = 'free'
  expect(picker.focusForSend('reply').focus).toBe('free')
  picker.taskFocus.value = 'new'
  picker.focusForSend().sent('fresh')
  expect(picker.focusForSend('reply').focus).toBe('ref:fresh')
  expect(emit).toHaveBeenCalledWith('load_room_tasks', { roomId: 'r' }, expect.any(Function))
  picker.clearTaskFocus(new Set(['fresh']))
  expect(picker.taskFocus.value).toBe('auto')
  room.value = 'r2'
  emit.mock.calls[0][2]({ roomId: 'r', tasks: [{ id: 'fresh', title: 'old room' }] })
  expect(picker.roomTasks.value).toEqual([])
})
