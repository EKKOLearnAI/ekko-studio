import { describe, expect, it } from 'vitest'
import { getBuiltInModelProviderPreset } from '../../packages/ekko-agent/src/model/provider-presets'
import { toOpenAIChatPayload } from '../../packages/ekko-agent/src/model/providers/openai-compatible'
import type { ModelProviderConfig } from '../../packages/ekko-agent/src/model/types'
import { buildProviderModelMap } from '../../packages/server/src/modules/studio/contracts/providers'

const config: ModelProviderConfig = {
  id: 'deepseek',
  type: 'openai-compatible',
  baseUrl: 'https://provider.invalid/v1',
  defaultModel: 'deepseek-v4-pro',
}
const currentModels = ['deepseek-v4-pro', 'deepseek-flash']

describe('DeepSeek provider preset', () => {
  it('offers only the models the DeepSeek API serves', () => {
    expect(buildProviderModelMap().deepseek).toEqual(currentModels)
    expect(getBuiltInModelProviderPreset('deepseek')?.models).toEqual(currentModels)
  })

  it.each(currentModels)('leaves tool_choice out for %s, which thinks by default', (model) => {
    const payload = toOpenAIChatPayload(config, {
      model,
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [{ name: 'lookup', description: 'Look up' }],
      toolChoice: 'required',
    })

    expect(payload.model).toBe(model)
    expect(payload.tools).toHaveLength(1)
    expect(payload).not.toHaveProperty('tool_choice')
  })
})
