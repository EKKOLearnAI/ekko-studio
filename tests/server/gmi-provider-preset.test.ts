import { expect, it } from 'vitest'
import { buildProviderModelMap } from '../../packages/server/src/modules/studio/contracts/providers'

it('offers documented GMI Cloud models before a live catalog is loaded', () => {
  expect(buildProviderModelMap().gmi).toEqual([
    'zai-org/GLM-5.1-FP8',
    'deepseek-ai/DeepSeek-V3.2',
    'moonshotai/kimi-k3',
    'google/gemini-3.1-flash-lite-preview',
    'anthropic/claude-sonnet-4.6',
    'openai/gpt-5.5',
  ])
})
