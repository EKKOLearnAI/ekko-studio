import { expect, it } from 'vitest'
import { handleMessage } from '../../packages/server/src/modules/studio/services/chat-run/message-format'

function load(content: string, fields = {}): any[] {
  return handleMessage([{ id: 1, session_id: 's1', role: 'assistant', content, timestamp: 1, ...fields } as any], 's1')
}

it.each([
  '[1, 2, 3]',
  '["red", "green"]',
  '[{"name": "Ada", "age": 36}]',
  '[{"type": "text", "label": "Name"}, {"type": "date", "label": "Birthday"}]',
  '[{"type":"text","text":"hello","id":42}]',
  '[{"type":"text","text":"hello"},{"type":"date","label":"Birthday"}]',
  '[{"type":"tool_use","id":"abc","description":"sample"}]',
  '[null, {"type":"text","text":"hello"}]',
  '[]',
])('keeps an answer that is a JSON array: %s', (answer) => {
  const [message] = load(answer)
  expect(message).toMatchObject({ role: 'assistant', content: answer })
  expect(message).not.toHaveProperty('tool_calls')
})

it('still unpacks stored Anthropic content blocks', () => {
  const blocks = "[{'type': 'thinking', 'thinking': 'hm'}, {'type': 'text', 'text': 'Hello'}, {'type': 'tool_use', 'id': 't1', 'name': 'ls', 'input': {}}]"
  expect(load(blocks)).toMatchObject([{
    content: 'Hello',
    reasoning: 'hm',
    tool_calls: [{ id: 't1', function: { name: 'ls', arguments: '{}' } }],
  }])
})

it('reads an empty array next to tool calls as an empty block list', () => {
  const toolCalls = [{ id: 't1', type: 'function', function: { name: 'ls', arguments: '{}' } }]
  expect(load('[]', { tool_calls: toolCalls })).toMatchObject([{ content: '', tool_calls: toolCalls }])
})

it('unpacks blocks with the optional fields of the Anthropic API', () => {
  const blocks = [
    { type: 'thinking', thinking: 'hm', signature: 'abc' },
    { type: 'redacted_thinking', data: 'xyz' },
    { type: 'text', text: 'Hello', citations: null },
  ]
  expect(load(JSON.stringify(blocks))).toMatchObject([{ content: 'Hello', reasoning: 'hm' }])
})
