import type { Socket } from 'socket.io-client'
import type { FileListResult } from './workspace-files'
import { relayHttp, relayRequest } from './remote-control'
import { maxAppUpload, maxPreview, validRelativePath, type FileAction, type FileResult } from './cloud-file-types'

const chunkBytes = 256 * 1024
const uploads = '/api/studio/app-uploads'

export interface Transfer {
  socket: Socket
  profile: string
  sessionId: string
  workspace: string
  limit: number
  active: () => boolean
  progress: (received: number, total: number) => void
}

function check(transfer: Transfer) {
  if (!transfer.socket.connected || !transfer.active()) throw new Error('remote_unavailable')
}

async function upload(transfer: Transfer, target: string | null, path: string, bytes: ArrayBuffer) {
  const { socket, profile, limit } = transfer
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > Math.min(limit, maxAppUpload)) throw new Error('file_too_large')
  const id = crypto.randomUUID()
  const size = bytes.byteLength
  const session = await relayRequest<{ id: string; nextOffset: number; maxChunkBytes: number }>(socket, uploads, {
    method: 'POST', profile, body: { id, size, name: path.split('/').pop() },
  })
  try {
    if (session.id !== id || session.nextOffset !== 0 || !Number.isSafeInteger(session.maxChunkBytes)
      || session.maxChunkBytes < 1) throw new Error('invalid_upload_ack')
    for (let offset = 0; offset < size;) {
      check(transfer)
      const end = Math.min(offset + Math.min(chunkBytes, session.maxChunkBytes), size)
      const ack = await relayRequest<{ id: string; nextOffset: number }>(socket, uploads + '/' + id + '/chunks?offset=' + offset, {
        method: 'PUT', profile, bytes: bytes.slice(offset, end),
      })
      if (ack.id !== id || ack.nextOffset !== end) throw new Error('invalid_upload_ack')
      offset = end
      transfer.progress(offset, size)
    }
    check(transfer)
    if (!target) {
      const completed = await relayRequest<{ files: Array<{ path: string }> }>(socket, uploads + '/' + id + '/complete', {
        method: 'POST', profile,
      })
      const saved = completed.files?.[0]?.path
      if (!saved || typeof saved !== 'string') throw new Error('invalid_upload_ack')
      return saved
    }
    const result = await relayRequest<{ ok: boolean; path: string }>(socket, target, {
      method: 'POST', profile, body: { uploadId: id, path },
    })
    if (result?.ok !== true || result.path !== path) throw new Error('invalid_upload_ack')
  } catch (error) {
    // Cleanup is scoped to this upload and the original socket. A lost final
    // acknowledgement must never trigger another write.
    if (socket.connected) void relayRequest(socket, uploads + '/' + id, { method: 'DELETE', profile }).catch(() => {})
    throw error
  }
}

function binary(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  throw new Error('invalid_download')
}

interface DownloadChunk {
  id: string
  error?: { code: string }
  totalBytes: number
  receivedBytes: number
  bodyBytes: unknown
  done: boolean
}

async function download(transfer: Transfer, path: string, expected?: number): Promise<ArrayBuffer> {
  const { socket, profile } = transfer
  const response = await relayHttp(socket, path, { profile, download: true })
  if (!response.download) {
    const bytes = binary(response.bodyBytes)
    if (bytes.byteLength > transfer.limit) throw new Error('file_too_large')
    if (expected !== undefined && bytes.byteLength !== expected) throw new Error('download_size_mismatch')
    return bytes.slice().buffer
  }
  const { id, totalBytes } = response.download
  let complete = false
  try {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > transfer.limit) throw new Error('file_too_large')
    const size = expected ?? Number(totalBytes)
    if (typeof id !== 'string' || !id || totalBytes !== size) throw new Error('download_size_mismatch')
    const output = new Uint8Array(size)
    let offset = 0
    while (!complete) {
      check(transfer)
      const chunk: DownloadChunk = await socket.timeout(120000).emitWithAck('http.download.chunk', {
        id, maxBytes: chunkBytes, timeoutMs: 110000,
      })
      if (chunk?.error) throw new Error(chunk.error.code)
      const bytes = binary(chunk?.bodyBytes)
      const end = offset + bytes.byteLength
      if (chunk.id !== id || chunk.totalBytes !== size || chunk.receivedBytes !== end || end > size
        || (!bytes.byteLength && !chunk.done) || (chunk.done === true && end !== size)) {
        throw new Error('download_size_mismatch')
      }
      output.set(bytes, offset)
      offset = end
      complete = chunk.done === true
      transfer.progress(offset, size)
    }
    return output.buffer
  } finally {
    if (!complete && socket.connected && typeof id === 'string') socket.emit('http.download.cancel', { id })
  }
}

export interface Attachment { name: string; mediaType: string; bytes: ArrayBuffer }

export async function uploadAttachment(transfer: Transfer, file: Attachment) {
  check(transfer)
  if (!validRelativePath(file.name) || file.name.includes('/')) throw new Error('invalid_path')
  const path = await upload(transfer, null, file.name, file.bytes)
  check(transfer)
  if (!path) throw new Error('invalid_upload_ack')
  return { type: file.mediaType.startsWith('image/') ? 'image' : 'file', path, name: file.name, media_type: file.mediaType }
}

export async function downloadAttachment(transfer: Transfer, path: string, name: string) {
  check(transfer)
  return download(transfer, '/api/studio/files/download?' + new URLSearchParams({ path, name }))
}

export async function transferFile(transfer: Transfer, action: FileAction): Promise<FileResult> {
  const { sessionId, socket, workspace, profile, limit } = transfer
  const { path, op } = action
  check(transfer)
  if (!workspace || !/^[\w.-]+$/.test(sessionId) || sessionId === '.' || sessionId.includes('..')
    || (!(op === 'list' && path === '') && !validRelativePath(path))) throw new Error('invalid_path')
  const base = '/api/studio/sessions/' + sessionId
  const query = new URLSearchParams({ workspaceRoot: workspace })
  if (op === 'upload') {
    await upload(transfer, base + '/workspace-file/upload?' + query, path, action.bytes)
    return { op }
  }
  query.set('path', path)
  if (op === 'list') {
    const listing = await relayRequest<FileListResult>(socket, base + '/workspace-files/list?' + query, { profile })
    if (listing?.path !== path || !Array.isArray(listing.entries)) throw new Error('invalid_listing')
    listing.entries = listing.entries.filter(entry => entry && typeof entry.name === 'string' && validRelativePath(entry.path)
      && entry.path === (path ? path + '/' : '') + entry.name && !entry.name.includes('/'))
    return { op, listing }
  }
  if (op !== 'preview' && op !== 'download') throw new Error('invalid_path')
  if (!Number.isSafeInteger(action.size) || action.size < 0 || action.size > limit
    || (op === 'preview' && action.size > maxPreview)) throw new Error('file_too_large')
  query.set('download', '1')
  const bytes = await download(transfer, base + '/workspace-file/content?' + query, action.size)
  return { op, bytes }
}

export function fileError(error: unknown): string {
  switch (error instanceof Error ? error.message : '') {
    case 'file_too_large': case 'download_too_large': case 'upload_too_large': case 'http_413': return 'download.fileTooLarge'
    case 'EEXIST': return 'remoteDevices.fileConflict'
    case 'http_403': case 'permission_denied': case 'upload_forbidden': case 'forbidden': return 'files.permissionDenied'
    case 'http_404': case 'ENOENT': case 'not_found': return 'files.notFound'
    case 'workspace_changed': case 'download_size_mismatch': return 'remoteDevices.fileChanged'
    case 'invalid_path': return 'download.invalidPath'
    default: return 'files.backendError'
  }
}
