import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import Koa from 'koa'
import { bodyParser } from '@koa/bodyparser'
import { expect, it, vi } from 'vitest'
import { downloadAttachment, transferFile, uploadAttachment, type Transfer } from '../../packages/client/src/api/studio/cloud-files'
import { relayRequest } from '../../packages/client/src/api/studio/remote-control'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, updateSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { sessionRoutes } from '../../packages/server/src/modules/studio/routes/sessions'
import { appUploadRoutes } from '../../packages/server/src/modules/studio/routes/app-upload'
import { downloadRoutes } from '../../packages/server/src/modules/studio/routes/download'
import { AppRelayClient } from '../../packages/server/src/modules/studio/services/app-relay/client'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null, staging: '' }))
vi.mock('@/api/studio/website-account', () => ({}))
vi.mock('../../packages/server/src/modules/studio/services/app-relay/p2p', () => ({ P2PRelaySessions: class {} }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'work' }],
}))
vi.mock('../../packages/server/src/modules/studio/services/files/upload-paths', () => ({
  getProfileUploadDir: () => state.staging,
}))
vi.mock('../../packages/server/src/modules/studio/services/files/file-provider', async importOriginal => ({
  ...await importOriginal<typeof import('../../packages/server/src/modules/studio/services/files/file-provider')>(),
  isInUploadDir: (path: string) => path.startsWith(state.staging + '/'),
}))

async function withTarget(check: (transfer: Transfer) => Promise<void>, role: (profile: string) => string = () => 'admin') {
  const root = await mkdtemp(join(tmpdir(), 'studio-cloud-'))
  const workspace = join(root, 'workspace & data')
  state.staging = join(root, 'staging')
  const app = new Koa()
  app.use(bodyParser())
  app.use(async (ctx, next) => {
    ctx.state.user = { id: 42, role: role(ctx.get('x-hermes-profile')) }
    ctx.state.profile = { name: ctx.get('x-hermes-profile') }
    await next()
  })
  app.use(appUploadRoutes.routes())
  app.use(downloadRoutes.routes())
  app.use(sessionRoutes.routes())
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const target = new AppRelayClient({
      machineId: 'machine', relayUrl: 'http://127.0.0.1', localBaseUrl: 'http://127.0.0.1:' + port,
      fetchImpl: fetch, publicKey: '', signChallenge: async () => '', replaceExistingHost: false,
    })
    target['applyRelayCapabilities']({ capabilities: ['http.download.chunked'] })
    const socket = {
      connected: true, timeout() { return this },
      emitWithAck(event: string, data: any) {
        if (event === 'http.request') return target.handleHttpRequest(data)
        expect(event).toBe('http.download.chunk')
        return target['readHttpDownloadChunk'](data)
      },
      emit: vi.fn(),
    }
    state.db = new DatabaseSync(':memory:')
    initAllHermesTables()
    await mkdir(join(workspace, 'docs'), { recursive: true })
    createSession({ id: 'same', source: 'builtin_agent', profile: 'work', workspace })
    createSession({ id: 'private', source: 'cli', profile: 'other', workspace })
    const transfer: Transfer = {
      socket: socket as unknown as Transfer['socket'], sessionId: 'same', profile: 'work', workspace,
      active: () => true, progress: vi.fn(), limit: 1024 * 1024,
    }
    await check(transfer)
  } finally {
    server.close()
    state.db?.close()
    await rm(root, { recursive: true, force: true })
  }
}

it('round-trips files and attachments through the target relay HTTP handler, routes and session database', () =>
  withTarget(async transfer => {
    const { workspace } = transfer
    const list = { op: 'list', path: '' } as const
    await expect(transferFile({ ...transfer, sessionId: 'private', profile: 'other' }, list)).rejects.toThrow('http_403')
    expect(await transferFile(transfer, list)).toMatchObject({ listing: { entries: [{ path: 'docs', isDir: true }] } })
    const path = 'docs/数据 #1 & 2.bin'
    const bytes = new Uint8Array(270_000).fill(253)
    bytes[0] = 0
    bytes[269_999] = 100
    await transferFile(transfer, { op: 'upload', path, bytes: bytes.buffer })
    expect((await readFile(join(workspace, path))).equals(bytes)).toBe(true)
    expect(await transferFile(transfer, { op: 'list', path: 'docs' })).toMatchObject({
      listing: { entries: [{ path, isDir: false, size: bytes.length }] },
    })
    const result = await transferFile(transfer, { op: 'download', path, size: bytes.length })
    expect(result.op === 'download' && Buffer.from(result.bytes).equals(bytes)).toBe(true)
    await expect(transferFile(transfer, { op: 'upload', path, bytes: new ArrayBuffer(0) })).rejects.toThrow('EEXIST')
    expect((await readFile(join(workspace, path))).equals(bytes)).toBe(true)
    expect(await readdir(state.staging)).toEqual([])
    const media = await uploadAttachment(transfer, { name: 'memo #1.dat', mediaType: 'application/octet-stream', bytes: bytes.buffer })
    const saved = await downloadAttachment(transfer, media.path, media.name)
    expect(Buffer.from(saved).equals(bytes)).toBe(true)
    updateSession('same', { workspace: state.staging })
    await expect(transferFile(transfer, list)).rejects.toThrow('workspace_changed')
  }))

it('creates a Global Agent session with the target Profile and refuses users outside it', () =>
  withTarget(async ({ socket }) => {
    const create = (profile: string) => relayRequest(socket, '/api/studio/sessions', {
      method: 'POST', profile, body: { agent: 'ekko-agent', profile, source: 'global_agent' },
    })
    await expect(create('private')).rejects.toThrow('http_403')
    await expect(create('work')).resolves.toMatchObject({ session: { profile: 'work', source: 'global_agent', user_id: '42' } })
  }, profile => profile === 'work' ? 'super_admin' : 'user'))
