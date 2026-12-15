import { describe, expect, it } from 'vitest'
import { toAnthropicMessagesPayload } from '../../packages/ekko-agent/src/model/providers/anthropic'
import { toOpenAIChatPayload } from '../../packages/ekko-agent/src/model/providers/openai-compatible'
import type { ModelProviderConfig, ModelRequest } from '../../packages/ekko-agent/src/model/types'

const config: ModelProviderConfig = {
  id: 'minimax', type: 'anthropic', defaultModel: 'MiniMax-M4',
  baseUrl: 'https://api.minimax.io/anthropic/v1',
}
const request: ModelRequest = { messages: [{ role: 'user', content: 'Hello' }] }

describe('MiniMax M4 reasoning effort', () => {
  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)('sends %s in both direct API formats', effort => {
    const input = { ...request, reasoningEffort: effort }
    expect(toAnthropicMessagesPayload(config, input)).toMatchObject({
      model: 'MiniMax-M4', thinking: { type: 'adaptive' }, output_config: { effort },
    })
    expect(toOpenAIChatPayload({ ...config, baseUrl: 'https://api.minimax.cn/v1' }, input)).toMatchObject({
      model: 'MiniMax-M4', thinking: { type: 'adaptive' }, reasoning_effort: effort,
    })
  })

  it('uses max by default and rejects disabled thinking on the direct API', () => {
    expect(toAnthropicMessagesPayload(config, request)).toMatchObject({ output_config: { effort: 'max' } })
    expect(() => toOpenAIChatPayload(config, { ...request, reasoningEffort: 'none' })).toThrow(/MiniMax-M4/)
  })

  it('replays the assistant reasoning alongside a mainland tool result', () => {
    const payload = toOpenAIChatPayload({ ...config, baseUrl: 'https://api.minimax.cn/v1' }, {
      messages: [
        { role: 'user', content: 'Get the weather' },
        { role: 'assistant', content: '', reasoning: { text: 'Look up the weather.' },
          toolCalls: [{ id: 'call1', name: 'weather', arguments: {} }] },
        { role: 'tool', toolCallId: 'call1', content: 'Clear' },
      ],
    })
    expect(payload.messages[1]).toMatchObject({ reasoning_content: 'Look up the weather.', tool_calls: [{ id: 'call1' }] })
    expect(payload.messages[2]).toMatchObject({ tool_call_id: 'call1', content: 'Clear' })
  })

  it('leaves the thinking policy to third-party gateways', () => {
    const gateway = { ...config, baseUrl: 'https://gateway.example.com/v1' }
    expect(toOpenAIChatPayload(gateway, { ...request, reasoningEffort: 'low' })).not.toHaveProperty('reasoning_effort')
  })
})
