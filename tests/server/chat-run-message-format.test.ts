import { expect, it } from 'vitest'
import { handleMessage } from '../../packages/server/src/modules/studio/services/chat-run/message-format'

function load(content: string): any[] {
  return handleMessage([{ id: 1, session_id: 's1', role: 'assistant', content, timestamp: 1 } as any], 's1')
}

it.each([
  '[1, 2, 3]',
  '["red", "green"]',
  '[{"name": "Ada", "age": 36}]',
  '[{"type": "text", "label": "Name"}, {"type": "date", "label": "Birthday"}]',
])('keeps an answer that is a JSON array: %s', (answer) => {
  expect(load(answer)).toMatchObject([{ role: 'assistant', content: answer }])
})

it('still unpacks stored Anthropic content blocks', () => {
  const blocks = "[{'type': 'thinking', 'thinking': 'hm'}, {'type': 'text', 'text': 'Hello'}, {'type': 'tool_use', 'id': 't1', 'name': 'ls', 'input': {}}]"
  expect(load(blocks)).toMatchObject([{
    content: 'Hello',
    reasoning: 'hm',
    tool_calls: [{ id: 't1', function: { name: 'ls', arguments: '{}' } }],
  }])
})
