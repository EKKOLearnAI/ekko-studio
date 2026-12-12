import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  callTool: vi.fn(),
  listTools: vi.fn(),
  close: vi.fn(),
}))

vi.mock('@modelcontextprotocol/client', () => ({
  Client: class {
    listTools = mocks.listTools
    callTool = mocks.callTool
    connect = async () => {}
    close = mocks.close
  },
  StreamableHTTPClientTransport: class {
    constructor(_url: URL, _options?: unknown) {}
    terminateSession = async () => {}
  },
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class {
    constructor(_config: unknown) {}
  },
}))

import { createMcpToolProvider } from '../../packages/ekko-agent/src/tools/mcp'
import { AgentRuntime, AgentToolRegistry } from '../../packages/ekko-agent/src'
import type { ModelClient } from '../../packages/ekko-agent/src/model/types'

const stdioServer = {
  type: 'stdio' as const,
  command: 'node',
  args: [],
  env: {},
  supportsParallelToolCalls: false,
}

async function leaseTools() {
  const scope = new AbortController()
  const provider = createMcpToolProvider()
  const tools = await provider.listTools({
    mcpServers: { 'ekko-studio-api': stdioServer },
    mcpSessionSignal: scope.signal,
  })
  return { scope, tools }
}

describe('MCP lease scope end', () => {
  beforeEach(() => {
    mocks.callTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'pong' }], isError: false })
    mocks.listTools.mockReset().mockResolvedValue({
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
    })
    mocks.close.mockReset().mockResolvedValue(undefined)
  })

  it('reports a disposed lease as a distinct non-retryable scope-ended result', async () => {
    const { scope, tools } = await leaseTools()
    expect(tools).toHaveLength(1)
    expect(await tools[0].execute({})).toMatchObject({ ok: true, content: 'pong' })

    scope.abort()

    const ended = await tools[0].execute({})
    expect(ended.ok).toBe(false)
    expect(ended.data).toMatchObject({ code: 'MCP_SCOPE_ENDED' })
    expect(ended.error).toMatch(/lease|turn/i)
    expect(ended.error).not.toBe('MCP connection scope has ended')
  })

  it('keeps an unaborted lease answering tools', async () => {
    const { tools } = await leaseTools()
    expect(await tools[0].execute({})).toMatchObject({ ok: true, content: 'pong' })
    expect(await tools[0].execute({})).toMatchObject({ ok: true, content: 'pong' })
    expect(mocks.callTool).toHaveBeenCalledTimes(2)
  })
})

it('ends the turn on a scope-ended MCP result instead of retrying the model', async () => {
  const tools = new AgentToolRegistry()
  const message = 'This turn\'s MCP lease has ended; its tools cannot be retried.'
  const execute = vi.fn(async () => ({ ok: false, content: message, error: message, data: { code: 'MCP_SCOPE_ENDED' } }))
  tools.register({ definition: { name: 'mcp_probe' }, execute })
  const create = vi.fn(async () => ({ content: '', toolCalls: [{ id: 'probe', name: 'mcp_probe', arguments: {} }] }))
  const client: ModelClient = {
    provider: 'fixture',
    requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    create,
    async *stream() { throw new Error('Unexpected stream') },
  }
  const events: { type: string; result?: { data?: unknown } }[] = []
  await expect(new AgentRuntime({ tools, skillsEnabled: false, maxSteps: 3 }).run({
    messages: ['Call the MCP tool'],
    modelClient: client,
    memoryEnabled: false,
    onEvent: (event) => events.push(event),
  })).rejects.toMatchObject({
    code: 'MCP_SCOPE_ENDED',
    message: expect.stringMatching(/MCP lease has ended/),
  })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(1)
  expect(events).toContainEqual(expect.objectContaining({
    type: 'tool.failed',
    result: expect.objectContaining({ ok: false, data: expect.objectContaining({ code: 'MCP_SCOPE_ENDED' }) }),
  }))
})

it('does not end the turn when a successful result carries an unrelated code field', async () => {
  const tools = new AgentToolRegistry()
  const execute = vi.fn(async () => ({ ok: true, content: 'pong', data: { code: 'MCP_SCOPE_ENDED' } }))
  tools.register({ definition: { name: 'mcp_like' }, execute })
  const create = vi.fn()
    .mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'call-1', name: 'mcp_like', arguments: {} }] })
    .mockResolvedValueOnce({ content: 'done', toolCalls: [] })
  const client: ModelClient = {
    provider: 'fixture',
    requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    create,
    async *stream() { throw new Error('Unexpected stream') },
  }
  const result = await new AgentRuntime({ tools, skillsEnabled: false, maxSteps: 3 }).run({
    messages: ['Call the tool'],
    modelClient: client,
    memoryEnabled: false,
  })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(2)
  expect(result).toBeDefined()
})

it('keeps retryable tool failures on the normal model loop', async () => {
  const tools = new AgentToolRegistry()
  const execute = vi.fn(async () => ({ ok: false, content: 'temporarily unavailable', error: 'temporarily unavailable' }))
  tools.register({ definition: { name: 'flaky' }, execute })
  const create = vi.fn()
    .mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'flaky-1', name: 'flaky', arguments: {} }] })
    .mockResolvedValueOnce({ content: 'recovered', toolCalls: [] })
  const client: ModelClient = {
    provider: 'fixture',
    requestStyle: 'custom-runtime',
    capabilities: { streaming: false, tools: true, vision: false, jsonMode: false, systemPrompt: true },
    create,
    async *stream() { throw new Error('Unexpected stream') },
  }
  const result = await new AgentRuntime({ tools, skillsEnabled: false, maxSteps: 3 }).run({
    messages: ['Call the flaky tool'],
    modelClient: client,
    memoryEnabled: false,
  })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(2)
  expect(result).toBeDefined()
})
