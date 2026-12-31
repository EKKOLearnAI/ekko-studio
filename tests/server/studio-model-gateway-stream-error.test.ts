import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import Koa from 'koa'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../../packages/server/src/modules/studio/public/provider-account', () => ({ providerAccountId: () => 1, providerRequestProfile: () => 'default', withProviderAccount: (_id: unknown, task: any) => task() }))
vi.mock('../../packages/server/src/modules/coding-agents/services/context-policy', () => ({ codingAgentOutputLimit: () => 8192 }))
vi.mock('../../packages/server/src/modules/coding-agents/services/runtime/run-manager', () => ({ codingAgentRunManager: { handleProxyUsageEvent: vi.fn(), handleResponseEvent: vi.fn() } }))

import { configureProviderHttp } from '../../packages/server/src/modules/studio/public/provider-http'
import { codingModelGatewayAdapters } from '../../packages/server/src/modules/coding-agents/public/model-gateway'
import { registerCodexProxyTarget, revokeCodexProxyTarget } from '../../packages/server/src/modules/coding-agents/services/codex/proxy'

let server: http.Server | undefined
afterEach(async () => { server?.close(); server = undefined })

it('ends the client connection when the upstream stream fails after the SSE headers went out', async () => {
  const encoder = new TextEncoder()
  configureProviderHttp(async () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n'))
      await new Promise(resolve => setTimeout(resolve, 50))
      controller.error(new Error('upstream reset'))
    },
  }), { headers: { 'content-type': 'text/event-stream' } }))
  const target = registerCodexProxyTarget({ profile: 'default', ownerUserId: 1, provider: 'deepseek', model: 'm',
    baseUrl: 'https://upstream.invalid/v1', apiKey: 'k', apiMode: 'chat_completions', agentSessionId: 'stream-error' })
  const app = new Koa()
  app.silent = true
  app.use(async ctx => { (ctx.request as any).body = { model: 'm', input: 'hi', stream: true }; await codingModelGatewayAdapters.handle('codex_responses', ctx) })
  server = app.listen(0)
  await once(server, 'listening')
  try {
    const outcome = await new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('hung'), 3000)
      const req = http.get({ port: (server!.address() as AddressInfo).port, headers: { authorization: `Bearer ${target.token}` } }, res => {
        res.resume()
        res.on('end', () => { clearTimeout(timer); resolve('ended') })
        res.on('error', () => { clearTimeout(timer); resolve('ended') })
        res.on('aborted', () => { clearTimeout(timer); resolve('ended') })
      })
      req.on('error', () => { clearTimeout(timer); resolve('ended') })
    })
    expect(outcome).toBe('ended')
  } finally { revokeCodexProxyTarget(target.routeKey) }
})
