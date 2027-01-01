import { expect, it } from 'vitest'
import { personTaskExecuting, taskDropZone, taskShortcut } from '@/components/hermes/person/usePersonTaskDock'

const layout = { left: 240, right: 1440, top: 70, width: 1200, height: 840 }

it('targets only the outer quarter of the chat, excluding the sidebar and header', () => {
  expect(taskDropZone(layout, false)).toEqual({ left: '1140px', top: '70px', width: '300px', height: '840px' })
})

it('mirrors the target with the task panel in right-to-left layouts', () => {
  expect(taskDropZone(layout, true)).toEqual({ left: '240px', top: '70px', width: '300px', height: '840px' })
})

const task = {
  id: 'task-b', status: 'open', execution_state: 'idle', running: false, session_id: 'bot-b', session_title: '开发助手', title: '检查接口',
  selection_json: JSON.stringify({ runtime: 'codex' }),
}

it('keeps the owner and the specific execution, using the execution Agent logo first', () => {
  const shortcut = taskShortcut({ ...task, execution_selection_json: JSON.stringify({ runtime: 'claude-code' }) }, 'run-1')
  expect(shortcut).toMatchObject({
    taskId: 'task-b', sessionId: 'bot-b', botName: '开发助手', title: '检查接口', executionId: 'run-1',
    avatar: { src: expect.stringMatching(/claude-code\.svg$/) },
  })
})

it('supports tasks before the first run and unknown historical selections', () => {
  expect(taskShortcut(task).executionId).toBeUndefined()
  expect(taskShortcut(task).avatar?.src).toMatch(/codex-openai\.png$/)
  expect(taskShortcut({ ...task, selection_json: 'invalid' }).avatar).toBeNull()
})

it('lights only executing tasks, even when reports, dependencies or waits keep a task active', () => {
  for (const execution_state of ['starting', 'running', 'stopping']) {
    expect(taskShortcut({ ...task, execution_state }).running).toBe(true)
  }
  for (const execution_state of ['idle', 'queued', 'pending', 'waiting_approval', 'waiting_user', 'waiting_person', 'finished', 'failed', 'interrupted']) {
    expect(personTaskExecuting({ ...task, execution_state, running: 1, activity_running: 1 })).toBe(false)
  }
  expect(personTaskExecuting({ ...task, execution_state: 'running', status: 'closed' })).toBe(false)
  expect(personTaskExecuting({ ...task, execution_state: '', running: true, activity_running: 0 })).toBe(false)
  expect(personTaskExecuting({ ...task, execution_state: '', running: 1 })).toBe(true)
})
