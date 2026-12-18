import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { expect, it, vi } from 'vitest'
import { DesktopVnc, VncHandshake } from '../../packages/desktop/src/main/desktop-vnc'
import { checkedInstaller, linuxLocalListener, setupArguments } from '../../packages/desktop/src/main/vnc-service'

const version = Buffer.from('RFB 003.008\n')

it('rejects truncated, oversized and tampered VNC installers before opening the wizard', async () => {
  async function* source(size: number) {
    yield Buffer.from('MZ')
    yield Buffer.alloc(size - 2)
  }
  await expect(checkedInstaller(source(2048))).rejects.toThrow('VNC_INTEGRITY')
  await expect(checkedInstaller(source(2465793))).rejects.toThrow('VNC_SIZE')
  await expect(checkedInstaller(source(2465792))).rejects.toThrow('VNC_INTEGRITY')
})

it('supports fragmented Apple and RFB 3.8 banners and limits the client to VNC password authentication', () => {
  for (const banner of [version, Buffer.from('RFB 003.889\n')]) {
    const handshake = new VncHandshake()
    expect(handshake.acceptReply(version)).toBe(false)
    expect(handshake.filter(banner.subarray(0, 6))).toBeUndefined()
    expect(handshake.filter(banner.subarray(6))).toEqual(banner)
    expect(handshake.acceptReply(version)).toBe(true)
    expect(handshake.filter(Buffer.from([2, 30]))).toBeUndefined()
    expect(handshake.filter(Buffer.from([2]))).toEqual(Buffer.from([1, 2]))
    expect(handshake.acceptReply(Buffer.from([30]))).toBe(false)
    expect(handshake.acceptReply(Buffer.from([2]))).toBe(true)
    expect(handshake.complete).toBe(true)
  }
  for (const methods of [[1, 1], [2, 1, 2], [0], [1, 30]]) {
    const handshake = new VncHandshake()
    handshake.filter(version)
    handshake.acceptReply(version)
    expect(() => handshake.filter(Buffer.from(methods))).toThrow()
  }
  expect(() => new VncHandshake().filter(Buffer.from('RFB 000.000\n'))).toThrow()
})

it('requires a loopback listener on Linux and an interactive, password-free installer command line on Windows', () => {
  const local = '0: 0100007F:170C 00000000:0000 0A'
  expect(linuxLocalListener([local])).toBe(true)
  expect(linuxLocalListener([local.replace('0A', '01')])).toBe(false)
  expect(linuxLocalListener([local, '0: 00000000:170C 00000000:0000 0A'])).toBe(false)
  expect(linuxLocalListener([local, '0: ' + '0'.repeat(32) + ':170C 00000000:0000 0A'])).toBe(false)
  const args = setupArguments('fixture.msi')
  expect(args).toEqual(expect.arrayContaining(['ADDLOCAL=Server', 'VALUE_OF_LOOPBACKONLY=1', 'ADD_FIREWALL_EXCEPTION=0',
    'VALUE_OF_USEVNCAUTHENTICATION=1', 'VALUE_OF_ENABLEFILETRANSFERS=0', '/norestart']))
  expect(args.join(' ')).not.toMatch(/password|\/q|\/quiet/i)
})

it('ignores requests that lose authorization or are shut down while the service is being checked', async () => {
  const send = vi.fn(), dial = vi.fn()
  const wire = { send, OPEN: 1, readyState: 1 } as any
  const host = new DesktopVnc(wire, true, vi.fn(), vi.fn(), vi.fn(), async () => false, dial)
  await host.control('vnc-request')
  expect(send).toHaveBeenCalledWith('vnc-cancel')
  send.mockClear()
  const pending = host.control('vnc-request')
  host.close()
  await pending
  expect(send).not.toHaveBeenCalled()
  expect(dial).not.toHaveBeenCalled()
})

it('relays one local RFB session, respects the 2 KiB input bound and releases the service socket on shutdown', async ({ onTestFinished }) => {
  const loopback = '127.0.0.1'
  const wss = new WebSocketServer({ host: loopback, port: 0, maxPayload: 2048 })
  const service = createServer()
  const sockets: Socket[] = []
  const sessions: DesktopVnc[] = []
  const wires: WebSocket[] = []
  onTestFinished(() => {
    sessions.forEach(session => session.close())
    wires.forEach(wire => wire.terminate())
    sockets.forEach(socket => socket.destroy())
    service.close()
    wss.close()
  })
  await once(wss, 'listening')
  service.listen(0, loopback)
  await once(service, 'listening')
  const viewerWire = new WebSocket('ws://' + loopback + ':' + (wss.address() as any).port)
  const [hostWire] = await once(wss, 'connection') as [WebSocket]
  wires.push(hostWire, viewerWire)
  await once(viewerWire, 'open')
  const dial = () => {
    const socket = createConnection((service.address() as any).port, loopback)
    sockets.push(socket)
    return socket
  }
  const allowed = vi.fn(async (_port: number | undefined, _signal: AbortSignal) => true)
  const host = new DesktopVnc(hostWire, true, vi.fn(), vi.fn(), vi.fn(), allowed, dial)
  let id = ''
  const packets: Buffer[] = []
  const viewer = new DesktopVnc(viewerWire, false, (channel, value: any) => {
    if (channel === 'share:vnc-open') id = value
    if (channel === 'share:vnc-data') {
      packets.push(value.data)
      viewer.reply(id, 'ack')
    }
  }, vi.fn(), vi.fn(), async () => false)
  sessions.push(host, viewer)
  for (const [wire, session] of [[hostWire, host], [viewerWire, viewer]] as const) {
    wire.on('message', (data, binary) => {
      if (binary) session.receive(data as Buffer)
      else void session.control(data.toString())
    })
  }
  const accepting = once(service, 'connection')
  viewer.request()
  const [server] = await accepting as [Socket]
  sockets.push(server)
  const received: Buffer[] = []
  server.on('data', bytes => received.push(bytes))
  server.write(version)
  await vi.waitFor(() => expect(packets).toEqual([version]))
  expect(allowed).toHaveBeenLastCalledWith(server.remotePort, expect.any(AbortSignal))
  viewer.reply('stale', version)
  viewer.reply(id, version)
  await vi.waitFor(() => expect(Buffer.concat(received)).toEqual(version))
  server.write(Buffer.from([2, 16, 2]))
  await vi.waitFor(() => expect(packets[1]).toEqual(Buffer.from([1, 2])))
  viewer.reply(id, Buffer.from([2]))
  viewer.reply(id, Buffer.alloc(8192, 7))
  await vi.waitFor(() => expect(Buffer.concat(received)).toHaveLength(12 + 1 + 8192))
  const closed = once(server, 'close')
  host.close()
  expect(allowed.mock.lastCall![1].aborted).toBe(true)
  await closed
  expect(sockets[0].destroyed).toBe(true)
  viewer.close()
})
