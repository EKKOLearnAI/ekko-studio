import { expect, it, vi } from 'vitest'
import { fileError, transferFile, type Transfer } from '../../packages/client/src/api/studio/cloud-files'

vi.mock('@/api/studio/website-account', () => ({}))

function setup() {
  const ack = vi.fn()
  const emit = vi.fn()
  const socket = { connected: true, timeout() { return this }, emitWithAck: ack, emit }
  const transfer: Transfer = {
    socket: socket as unknown as Transfer['socket'], sessionId: 'same', profile: 'work', workspace: '/A & #1',
    limit: 5, active: () => true, progress: vi.fn(),
  }
  return { transfer, socket, ack, emit }
}

it('validates paths, scopes requests to the target and shows only direct children', async () => {
  const { transfer, ack } = setup()
  for (const path of ['/a', 'C:\\a', 'a/../b', '../a', 'a//b', 'a\0b', 'a/./b']) {
    await expect(transferFile(transfer, { op: 'list', path })).rejects.toThrow('invalid_path')
  }
  await expect(transferFile(transfer, { op: 'preview', path: 'a', size: 6 })).rejects.toThrow('file_too_large')
  await expect(transferFile(transfer, { op: 'upload', path: 'a', bytes: new ArrayBuffer(6) })).rejects.toThrow('file_too_large')
  expect(ack).not.toHaveBeenCalled()
  const file = { name: '文 #1', path: 'docs/文 #1', size: 2, isDir: false }
  ack.mockResolvedValue({ status: 200, body: { path: 'docs', entries: [
    file, { ...file, path: 'elsewhere' }, { name: 'a/b', path: 'docs/a/b' },
  ] } })
  expect(await transferFile(transfer, { op: 'list', path: 'docs' })).toEqual({
    op: 'list', listing: { path: 'docs', entries: [file] },
  })
  const request = ack.mock.calls[0]![1]
  expect(request.headers).toEqual({ accept: 'application/json', 'x-hermes-profile': 'work' })
  expect(request.path).toBe('/api/studio/sessions/same/workspace-files/list?workspaceRoot=%2FA+%26+%231&path=docs')
})

it.each([0, 5])('uploads %i bytes in negotiated chunks and only publishes after the last acknowledgement', async size => {
  const { transfer, ack } = setup()
  const bytes = Uint8Array.of(0, 255, 41, 42, 43).slice(0, size)
  const received: number[] = []
  let id = ''
  ack.mockImplementation((_event, request) => {
    if (request.path === '/api/studio/app-uploads') {
      id = request.body.id
      expect(request.body).toEqual({ id, size, name: 'new.bin' })
      return { status: 200, body: { id, nextOffset: 0, maxChunkBytes: 2 } }
    }
    if (request.method === 'PUT') {
      expect(request.headers['content-type']).toBe('application/octet-stream')
      expect(request.path).toBe('/api/studio/app-uploads/' + id + '/chunks?offset=' + received.length)
      received.push(...new Uint8Array(request.bodyBytes))
      return { status: 200, body: { id, nextOffset: received.length } }
    }
    expect(received).toEqual([...bytes])
    expect(request.path).toContain('/sessions/same/workspace-file/upload?workspaceRoot=')
    expect(request.body).toEqual({ uploadId: id, path: 'dir/new.bin' })
    return { status: 200, body: { ok: true, path: request.body.path } }
  })
  expect(await transferFile(transfer, { op: 'upload', path: 'dir/new.bin', bytes: bytes.buffer })).toEqual({ op: 'upload' })
  expect(ack).toHaveBeenCalledTimes(2 + Math.ceil(size / 2))
})

it.each(['cancel', 'disconnect', 'offset'])('does not publish a stale or invalid upload after %s', async reason => {
  const { transfer, socket, ack } = setup()
  let id = ''
  ack.mockImplementationOnce((_event, request) => {
    id = request.body.id
    return { status: 200, body: { id, nextOffset: 0, maxChunkBytes: 3 } }
  }).mockImplementationOnce(() => {
    if (reason === 'cancel') transfer.active = () => false
    if (reason === 'disconnect') socket.connected = false
    return { status: 200, body: { id, nextOffset: reason === 'offset' ? 5 : 3 } }
  }).mockResolvedValue({ status: 200 })
  await expect(transferFile(transfer, { op: 'upload', path: 'a', bytes: new ArrayBuffer(3) })).rejects.toThrow()
  expect(ack.mock.calls.map(([, req]) => req.method)).toEqual(
    reason === 'disconnect' ? ['POST', 'PUT'] : ['POST', 'PUT', 'DELETE'])
})

it('downloads binary chunks and handles unchunked previews and empty files', async () => {
  const { transfer, ack } = setup()
  ack.mockResolvedValueOnce({ status: 200, download: { id: 'd', totalBytes: 3 } })
    .mockResolvedValueOnce({ id: 'd', receivedBytes: 2, totalBytes: 3, bodyBytes: Uint8Array.of(255, 0), done: false })
    .mockResolvedValueOnce({ id: 'd', receivedBytes: 3, totalBytes: 3, bodyBytes: Uint8Array.of(1).buffer, done: true })
    .mockResolvedValueOnce({ status: 200, bodyBytes: new ArrayBuffer(0) })
  expect(await transferFile(transfer, { op: 'download', path: 'x', size: 3 })).toEqual({
    op: 'download', bytes: Uint8Array.of(255, 0, 1).buffer,
  })
  expect(transfer.progress).toHaveBeenLastCalledWith(3, 3)
  expect(await transferFile(transfer, { op: 'preview', path: 'y', size: 0 })).toEqual({
    op: 'preview', bytes: new ArrayBuffer(0),
  })
})

it('cancels incomplete downloads and surfaces target-side conflicts without retrying writes', async () => {
  const { transfer, ack, emit } = setup()
  ack.mockResolvedValueOnce({ status: 200, download: { id: 'd', totalBytes: 2 } })
    .mockResolvedValueOnce({ id: 'd', receivedBytes: 1, totalBytes: 2, bodyBytes: Uint8Array.of(255), done: true })
    .mockResolvedValueOnce({ status: 409, body: '{"code":"EEXIST"}' })
  await expect(transferFile(transfer, { op: 'download', path: 'y', size: 2 })).rejects.toThrow('download_size_mismatch')
  expect(emit).toHaveBeenCalledWith('http.download.cancel', { id: 'd' })
  expect(await transferFile(transfer, { op: 'upload', path: 'a', bytes: new ArrayBuffer(0) }).catch(fileError))
    .toBe('remoteDevices.fileConflict')
  expect(ack).toHaveBeenCalledTimes(3)
})
