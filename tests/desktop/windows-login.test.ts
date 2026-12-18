import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { expect, it, vi } from 'vitest'
import { connectionFile, DesktopLogin } from '../../packages/desktop/src/main/desktop-rdp'

it('limits native login files to a generated local port and leaves authentication to Windows', () => {
  expect(connectionFile(51239)).toContain('full address:s:127.0.0.1:51239\r\n')
  expect(connectionFile(51239)).toContain('prompt for credentials:i:1')
  expect(connectionFile(51239)).toContain('enablecredsspsupport:i:1')
  expect(connectionFile(51239)).not.toMatch(/password|username|authentication level:i:0/i)
  for (const port of [0, 65536, -1, 2.5, NaN, '1\r\nother' as any]) expect(() => connectionFile(port)).toThrow()
})

it('never launches a client on an unsolicited offer or opens a socket after revocation', async () => {
  const send = vi.fn(), launch = vi.fn(), dial = vi.fn(), show = vi.fn()
  const wire = { send, OPEN: 1, readyState: 1 } as any
  const viewer = new DesktopLogin(wire, false, show, vi.fn(), vi.fn(), launch)
  const policy = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  const host = new DesktopLogin(wire, true, show, vi.fn(), policy, launch, dial)
  await viewer.control('rdp-offer')
  await host.control('rdp-accept')
  expect(launch).not.toHaveBeenCalled()
  expect(policy).not.toHaveBeenCalled()
  viewer.request()
  viewer.request()
  expect(send).toHaveBeenCalledTimes(1)
  await host.control('rdp-request')
  expect(send).toHaveBeenLastCalledWith('rdp-offer')
  await host.control('rdp-accept')
  expect(dial).not.toHaveBeenCalled()
  expect(send).toHaveBeenLastCalledWith('rdp-cancel')
  expect(show).toHaveBeenLastCalledWith('unavailable')
  viewer.close()
  host.close()
})

it('cancels late availability checks when the screen unlocks or the request expires', async () => {
  const send = vi.fn()
  const wire = { send, OPEN: 1, readyState: 1 } as any
  let finish!: (value: boolean) => void
  const host = new DesktopLogin(wire, true, vi.fn(), vi.fn(), () => new Promise(resolve => { finish = resolve }))
  const pending = host.control('rdp-request')
  await host.control('rdp-cancel')
  finish(true)
  await pending
  expect(send).not.toHaveBeenCalled()
  host.close()
})

it('pairs one client with one host over the desktop socket, including multi-chunk binary records and disconnect', async ({ onTestFinished }) => {
  const ip = '127.0.0.1'
  const wss = new WebSocketServer({ host: ip, port: 0, maxPayload: 2048 })
  const service = createServer(socket => socket.pipe(socket))
  const tracked: Socket[] = []
  const sockets: WebSocket[] = []
  const sessions: DesktopLogin[] = []
  onTestFinished(() => {
    sessions.forEach(session => session.close())
    sockets.forEach(ws => ws.terminate())
    tracked.forEach(socket => socket.destroy())
    wss.close()
    service.close()
  })
  await once(wss, 'listening')
  service.listen(0, ip)
  await once(service, 'listening')
  const viewer = new WebSocket('ws://' + ip + ':' + (wss.address() as any).port)
  const [host] = await once(wss, 'connection') as [WebSocket]
  sockets.push(viewer, host)
  await once(viewer, 'open')
  const dial = () => {
    const socket = createConnection((service.address() as any).port, ip)
    tracked.push(socket)
    return socket
  }
  let listenerPort = 0
  let lifetime: AbortSignal | undefined
  const bytes = Buffer.alloc(128 * 1024, 0x7b)
  const received: Buffer[] = []
  const launch = vi.fn(async (port: number, signal: AbortSignal) => {
    listenerPort = port
    lifetime = signal
    const socket = createConnection(port, ip)
    tracked.push(socket)
    socket.on('data', data => received.push(data))
    socket.write(bytes)
  })
  const done = vi.fn()
  for (const ws of sockets) {
    const session = new DesktopLogin(ws, ws === host, vi.fn(), done, async () => true, launch, dial)
    sessions.push(session)
    ws.on('message', (data, binary) => {
      if (binary) session.receive(data as Buffer)
      else void session.control(data.toString())
    })
  }
  sessions[0].request()
  await vi.waitFor(() => expect(Buffer.concat(received).equals(bytes)).toBe(true), { timeout: 3000 })
  expect(launch).toHaveBeenCalledTimes(1)
  expect(sessions.every(it => it.active)).toBe(true)
  const extra = createConnection(listenerPort, ip)
  tracked.push(extra)
  expect((await once(extra, 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' })
  tracked[0].destroy()
  await vi.waitFor(() => expect(done).toHaveBeenCalled())
  sessions[0].close()
  expect(lifetime?.aborted).toBe(true)
})

it('releases the local listener on client launch failure and while waiting for sign-in', async () => {
  let port = 0
  const show = vi.fn()
  const ws = { send: vi.fn(), readyState: 1, OPEN: 1 } as any
  const login = new DesktopLogin(ws, false, show, vi.fn(), vi.fn(), async value => {
    port = value
    throw new Error('missing client')
  })
  login.request()
  await login.control('rdp-offer')
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith('noClient'))
  expect(ws.send).toHaveBeenLastCalledWith('rdp-cancel')
  const client = createConnection(port, '127.0.0.1')
  expect((await once(client, 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' })
  login.close()
})
