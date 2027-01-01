// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { canTileChat } from '@/components/hermes/chat/useChatWorkbench'
import { readSplitLayout, saveSplitLayout } from '@/components/hermes/person/person-split-layout'
import type { Session } from '@/stores/hermes/chat'

vi.mock('@/stores/hermes/app', () => ({ useAppStore: () => ({}) }))

const chat: Session = { id: 'one', profile: 'work', title: 'One', source: 'cli', messages: [], createdAt: 0, updatedAt: 0 }

afterEach(() => sessionStorage.clear())

it('accepts direct chats in the selected scope and rejects private, archived and embedded conversations', () => {
  expect(canTileChat(chat, null)).toBe(true)
  expect(canTileChat(chat, 'default')).toBe(false)
  expect(canTileChat({ ...chat, source: 'coding_agent' }, 'work')).toBe(true)
  for (const other of [{ id: 'person-main-a' }, { id: 'person-task-a' }, { agentPreset: 'person' },
    { isArchived: true }, { source: 'group_chat' }, { source: 'workflow' }, { source: 'global_agent' }]) {
    expect(canTileChat({ ...chat, ...other }, null)).toBe(false)
  }
})

it('does not relax Bot layout validation when using the shared tiling format for ordinary chat', () => {
  const ids = ['one', 'two']
  const custom = { axis: 'y' as const, first: 'two', second: 'one', ratio: .45 }
  const layout = { ids, recent: ['two', 'one'], custom }
  saveSplitLayout('chat', layout)
  expect(readSplitLayout('chat')).toBeNull()
  expect(readSplitLayout('chat', id => ids.includes(id))).toEqual(layout)
  expect(readSplitLayout('chat', id => id === 'two')).toBeNull()
})
