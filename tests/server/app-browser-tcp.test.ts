import { afterEach, expect, it } from 'vitest'
import { createServer, type AddressInfo } from 'node:net'
import { StudioBrowserStreams, type BrowserFrame } from '../../packages/server/src/modules/studio/services/app-relay/browser-tcp'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

async function fixture() {
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.pipe(socket)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const sessions = new StudioBrowserStreams()
  cleanup.push(() => { sessions.closeAll(); server.close() })
  const send = (frame: BrowserFrame, owner = 'one', authenticated = true) =>
    sessions.handle(owner, frame, async () => authenticated) as Promise<Record<string, any>>
  return { sessions, send, port }
}

it('preserves opaque binary bytes, concurrent streams, FIN and backpressure', async () => {
  const { send, port } = await fixture()
  const { session } = await send({ action: 'open', port })
  await Promise.all([0,1,2].map(async i => {
    const { stream } = await send({ action: 'connect', session })
    const request = { session, stream }
    const bytes = Buffer.from(Array.from({ length: 95000 }, (_, n) => (i + n) % 256))
    const first = send({ ...request, action: 'read' })
    expect(await send({ ...request, action: 'read' })).toHaveProperty('error')
    expect(await send({ ...request, action: 'write', data: bytes.toString('base64') })).toEqual({ ok: true })
    let result = Buffer.from((await first).data, 'base64')
    while (result.length < bytes.length) result = Buffer.concat([result, Buffer.from((await send({ ...request, action: 'read' })).data, 'base64')])
    expect(result.equals(bytes)).toBe(true)
    await send({ ...request, action: 'fin' })
    expect(await send({ ...request, action: 'read' })).toMatchObject({ fin: true })
  }))
}, 15000)

it('allows the owner to open any valid loopback port', async () => {
  const { send } = await fixture()
  for (const port of [1, 80, 443, 5173, 65535]) {
    expect(await send({ action: 'open', port })).toMatchObject({ ok: true })
  }
})

it('rejects missing, non-integer and out-of-range ports', async () => {
  const { send } = await fixture()
  for (const port of [undefined, 0, -1, 65536, 5173.5, NaN, '5173']) {
    expect(await send({ action: 'open', port } as BrowserFrame)).toEqual({ error: 'port_invalid' })
  }
})

it('rejects unauthorized opens, mixed connections, invalid frames and revoked sessions', async () => {
  const { send, port } = await fixture()
  expect(await send({ action: 'open', port }, 'one', false)).toEqual({ error: 'port_unauthorized' })
  const { session } = await send({ action: 'open', port })
  expect(await send({ action: 'connect', session }, 'two')).toHaveProperty('error')
  const { stream } = await send({ action: 'connect', session })
  for (const data of ['bad!', 'a'.repeat(131073)]) {
    expect(await send({ action: 'write', session, stream, data })).toHaveProperty('error')
  }
  const reading = send({ action: 'read', session, stream })
  expect(await send({ action: 'renew', session }, 'one', false)).toHaveProperty('error')
  expect(await reading).toHaveProperty('error')
  expect(await send({ action: 'connect', session })).toHaveProperty('error')
})

it('does not resurrect streams after disconnect or allow stale pages to close a replacement', async () => {
  const { sessions, send, port } = await fixture()
  const opening = send({ action: 'open', port })
  sessions.close('one')
  expect(await opening).toHaveProperty('error')
  const previous = await send({ action: 'open', port })
  const next = await send({ action: 'open', port })
  expect(await send({ action: 'close', session: previous.session })).toHaveProperty('error')
  expect(await send({ action: 'renew', session: next.session })).toEqual({ ok: true })
})
