import { expect, it, vi } from 'vitest'
import { answerSystemProxyQuery } from '../../packages/desktop/src/main/system-proxy'

const query = { type: 'system-proxy-query', id: 'one', url: 'https://auth.openai.com/oauth/token' }

it.each([
  ['PROXY 127.0.0.1:7897; DIRECT', 'http://127.0.0.1:7897'],
  ['HTTPS proxy.example:8443', 'https://proxy.example:8443'],
  ['DIRECT', undefined],
  ['SOCKS5 127.0.0.1:1080', undefined],
])('answers %s', async (rules, proxy) => {
  const resolveProxy = vi.fn(async () => rules)
  const reply = await new Promise(resolve => expect(answerSystemProxyQuery(query, resolveProxy, resolve)).toBe(true))
  expect(resolveProxy).toHaveBeenCalledWith(query.url)
  expect(reply).toEqual({ type: 'system-proxy-result', id: 'one', proxy })
})

it('answers without a proxy when Electron cannot resolve one, and ignores other messages', async () => {
  const reply = await new Promise(resolve => answerSystemProxyQuery(query, async () => { throw new Error('PAC failed') }, resolve))
  expect(reply).toEqual({ type: 'system-proxy-result', id: 'one', proxy: undefined })
  const resolveProxy = vi.fn()
  for (const message of [null, { type: 'studio-device-query', id: 'two' }]) {
    expect(answerSystemProxyQuery(message, resolveProxy, vi.fn())).toBe(false)
  }
  expect(resolveProxy).not.toHaveBeenCalled()
})
