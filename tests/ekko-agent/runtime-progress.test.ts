import { describe, expect, it } from 'vitest'
import { AgentRuntime, AgentToolRegistry } from '../../packages/ekko-agent/src'
import type { ModelClient, ModelRequest, ModelResponse } from '../../packages/ekko-agent/src/model/types'

const inspect: ModelResponse = { content: '', toolCalls: [{ id: 'r', name: 'read', arguments: {} }] }
const save: ModelResponse = { content: '', toolCalls: [{ id: 'w', name: 'write', arguments: {} }] }
const promise = "I've inspected the inputs. From here I'll generate the reports."
const done = 'Both reports are ready.'

function scriptedRun(responses: ModelResponse[], maxSteps = 8) {
  const calls: string[] = []
  const requests: ModelRequest[] = []
  const tools = new AgentToolRegistry()
  for (const name of ['read', 'write']) {
    tools.register({ definition: { name }, execute: async () => {
      calls.push(name)
      return { ok: true, content: 'ok' }
    } })
  }
  const client: ModelClient = {
    provider: 'fixture', requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    create: async (request) => {
      requests.push(request)
      const response = responses[requests.length - 1]
      if (!response) throw new Error('Unexpected extra request')
      return response
    },
    async *stream() { throw new Error('Unexpected stream') },
  }
  const run = new AgentRuntime({ tools, skillsEnabled: false, maxSteps }).run({
    messages: ['Prepare the reports'], modelClient: client, memoryEnabled: false,
  })
  return { calls, requests, run }
}

describe('text-only progress after tool use', () => {
  it.each([promise, '材料已经读完。接下来我会生成报告。', '第一项已核对。我现在做两份验证页，再一起交付。', "I'll continue reading the two sections."])('resumes an immediate action: %s', async (content) => {
    const { calls, run } = scriptedRun([inspect, { content }, save, { content: done }])
    const result = await run
    expect(calls).toEqual(['read', 'write'])
    expect(result.output.content).toBe(done)
    expect(result.events.filter(event => event.type === 'run.completed')).toHaveLength(1)
  })

  it.each([done, 'If you confirm, I will generate the reports.', "I'll generate the reports once you approve.", '等你确认后，我再生成报告。'])('preserves final answers and handoffs: %s', async (content) => {
    const { run, requests } = scriptedRun([inspect, { content }])
    expect((await run).output.content).toBe(content)
    expect(requests).toHaveLength(2)
  })

  it('does not turn an ordinary first answer into an execution request', async () => {
    const { run, requests } = scriptedRun([{ content: promise }])
    expect((await run).output.content).toBe(promise)
    expect(requests).toHaveLength(1)
  })

  it('reports a stalled run if the model repeats a promise after the reminder', async () => {
    const { run, requests } = scriptedRun([inspect, { content: promise }, { content: promise }])
    await expect(run).rejects.toThrow(/without a tool call/i)
    expect(requests).toHaveLength(3)
  })

  it('honors the step budget when there is no room for the reminder', async () => {
    const { run, requests } = scriptedRun([inspect, { content: promise }], 2)
    expect((await run).output.finishReason).toBe('max_steps')
    expect(requests).toHaveLength(2)
  })
})
