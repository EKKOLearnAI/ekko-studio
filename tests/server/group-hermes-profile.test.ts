import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  GC_MESSAGES_SCHEMA, GC_ROOM_AGENTS_SCHEMA, GC_ROOM_MEMBERS_SCHEMA, USERS_SCHEMA, USER_PROFILES_SCHEMA,
} from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { ChatStorage } from '../../packages/server/src/modules/studio/sockets/group-chat'
import { AgentClient } from '../../packages/server/src/modules/studio/services/group-chat/agent-clients'
import { setGroupChatServer, updateRoomAgent } from '../../packages/server/src/modules/studio/controllers/group-chat'
import { providerProfileDir, withProviderAccount } from '../../packages/server/src/modules/studio/public/provider-account'
import { hermesGatewaySelection } from '../../packages/server/src/modules/studio/public/provider-projection'
import { listProfileNamesFromDisk } from '../../packages/server/src/modules/hermes/services/profiles/profile'
import '../../packages/server/src/bootstrap/provider-store-adapter'

const fixture = vi.hoisted(() => ({
  home: '', db: undefined as DatabaseSync | undefined,
  capabilities: vi.fn(async () => ({})), bridge: vi.fn(), destroy: vi.fn(async () => {}),
}))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database', () => ({
  getDb: () => fixture.db, isSqliteAvailable: () => false,
}))
vi.mock('../../packages/server/src/modules/studio/public/config', () => ({
  config: { get appHome() { return fixture.home } }, getWebUiHome: () => fixture.home,
}))
vi.mock('../../packages/server/src/modules/studio/repositories/run-push-store', () => ({ findPushRunLink: () => null }))
vi.mock('../../packages/server/src/modules/studio/public/workspace-files', () => ({ assertAllowedWorkspaceFolder: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/services/agent-availability', () => ({ assertAgentAvailable: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/services/chat-run/studio-mcp', () => ({
  hermesStudioMcpCapabilities: fixture.capabilities,
}))
vi.mock('../../packages/server/src/modules/hermes/controllers/models', () => ({ getAvailableModelGroupsForProfile: vi.fn() }))
vi.mock('../../packages/server/src/modules/studio/public/group-chat-agent-runtime', () => ({
  createGroupPrimaryAgentBridge: () => ({
    chat: fixture.bridge, destroy: fixture.destroy,
    async *streamOutput() { yield { status: 'completed', delta: 'OK' } },
  }),
}))

const original = 'project-manager'
let db: DatabaseSync
let storage: ChatStorage
let profiles: string
const model = { agent: 'hermes' as const, model: 'test-model', provider: 'test-provider' }
const grant = (id: number, name: string) =>
  db.prepare('INSERT INTO user_profiles(user_id,profile_name,created_at) VALUES (?,?,1)').run(id, name)

beforeEach(async () => {
  vi.clearAllMocks()
  fixture.home = await mkdtemp(join(tmpdir(), 'group-profile-'))
  vi.stubEnv('HERMES_WEB_UI_DISABLE_PROVIDER_PROJECTION', undefined)
  vi.stubEnv('HERMES_HOME', join(fixture.home, 'hermes'))
  profiles = join(fixture.home, 'hermes', 'profiles')
  db = fixture.db = new DatabaseSync(':memory:')
  for (const [name, schema] of Object.entries({
    users: USERS_SCHEMA, user_profiles: USER_PROFILES_SCHEMA, gc_room_agents: GC_ROOM_AGENTS_SCHEMA,
    gc_room_members: GC_ROOM_MEMBERS_SCHEMA, gc_messages: GC_MESSAGES_SCHEMA,
  })) {
    db.exec(`CREATE TABLE ${name} (${Object.entries(schema).map(([key, type]) => `${key} ${type}`).join(',')})`)
  }
  db.exec(`INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES (7,'sender','',1,1),(9,'other','',1,1);
    INSERT INTO gc_room_members(id,roomId,userId,userName,joinedAt,updatedAt,authUserId) VALUES ('m','r','member','Member',1,1,7)`)
  storage = new ChatStorage()
  vi.spyOn(storage, 'getRoom').mockReturnValue({ id: 'r', name: 'Room', ownerAuthUserId: 7 } as any)
  fixture.bridge.mockImplementation(async () => ({ run_id: 'test-run' }))
})
afterEach(async () => {
  setGroupChatServer(null)
  db.close()
  fixture.db = undefined
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(fixture.home, { recursive: true, force: true })
})

async function mention(profile = original, senderId = 'member') {
  const replies: Array<{ text: string; active: boolean; finish?: string }> = []
  const client = new AgentClient({
    ...model, agentId: 'pm', profile, name: 'PM', description: '', invited: 0, backgroundDelegationEnabled: false,
  }, {}, {
    connected: true, emit: vi.fn(),
    async sendMessage(room, text, id, extra, session) {
      if (extra?.role === 'assistant') replies.push({
        text, active: !!session && client.isActiveSession(room, session), finish: extra.finish_reason as string,
      })
      return id || ''
    },
  })
  client.setStorage(storage)
  await withProviderAccount(9, () => client.replyToMention('r', {
    role: 'user', senderId, senderName: 'Member', timestamp: 1, messageId: 'request', content: '@PM hello',
  }), 'unrelated')
  expect(client.getActiveSessionId('r')).toBeUndefined()
  expect(replies).toHaveLength(1)
  expect(replies[0].active).toBe(true)
  if (replies[0].text !== 'OK') expect(replies[0].finish).toBe('error')
  return replies[0].text
}

it.each(['missing', 'nested', 'hidden', 'symlink'])('reports %s only to an assigned account, without adopting another directory', async layout => {
  const name = layout === 'hidden' ? '.deleted' : original
  grant(7, name)
  if (layout !== 'missing') {
    const source = join(profiles, 'code-agent', original)
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'config.yaml'), 'untouched')
    if (layout === 'hidden') await mkdir(join(profiles, name))
    if (layout === 'symlink') await symlink(source, join(profiles, name), 'junction')
  }
  expect(listProfileNamesFromDisk()).not.toContain(name)
  expect(() => withProviderAccount(7, () => providerProfileDir(name)))
    .toThrow(expect.objectContaining({ status: 404, code: 'PROFILE_NOT_FOUND' }))
  const text = await mention(name)
  expect(text).toContain('[PROFILE_NOT_FOUND]')
  expect(text).toMatch(/mount.*edit this agent.*available profile/)
  expect(text).not.toContain(name)
  expect(fixture.capabilities).not.toHaveBeenCalled()
  expect(fixture.bridge).not.toHaveBeenCalled()
  expect(fixture.destroy).not.toHaveBeenCalled()
  expect(await readdir(fixture.home)).not.toContain('providers')
  if (layout !== 'missing') expect(await readFile(join(profiles, 'code-agent', original, 'config.yaml'), 'utf8')).toBe('untouched')
})

it('separates a broken mount from a missing name and conceals both from unauthorized users', async () => {
  await mkdir(join(fixture.home, 'hermes'))
  await writeFile(profiles, 'not a directory')
  expect(listProfileNamesFromDisk()).toEqual(['default'])
  expect(await mention()).toContain('[PROFILE_FORBIDDEN]')
  expect(() => withProviderAccount(7, () => providerProfileDir(original))).toThrow(expect.objectContaining({ status: 403, code: 'PROFILE_FORBIDDEN' }))
  grant(7, original)
  const text = await mention()
  expect(text).toMatch(/\[PROFILE_DIRECTORY_UNREADABLE\].*mount.*permissions/)
  expect(text).not.toMatch(/migrat|ENOTDIR|project-manager/i)
  expect(text).not.toContain(fixture.home)
  expect(() => withProviderAccount(7, () => providerProfileDir(original))).toThrow(expect.objectContaining({ status: 503, code: 'PROFILE_DIRECTORY_UNREADABLE' }))
  expect(fixture.capabilities).not.toHaveBeenCalled()
  expect(fixture.bridge).not.toHaveBeenCalled()
})

it('never borrows the queue account or the sole owner for unassigned, disabled or unknown senders', async () => {
  await mkdir(join(profiles, original), { recursive: true })
  grant(9, original)
  expect(await mention()).toContain('[PROFILE_FORBIDDEN]')
  expect(await mention(original, 'guest')).toContain('Studio user context')
  grant(7, original)
  db.exec("UPDATE users SET status='disabled' WHERE id=7")
  expect(await mention()).toContain('[PROFILE_FORBIDDEN]')
  expect(fixture.capabilities).not.toHaveBeenCalled()
  expect(fixture.bridge).not.toHaveBeenCalled()
})

it('keeps super admin access to default and discovered profiles but still requires a top-level name', async () => {
  db.exec("UPDATE users SET role='super_admin' WHERE id=7")
  expect(await mention()).toContain('[PROFILE_NOT_FOUND]')
  expect(await mention('default')).toBe('OK')
  await mkdir(join(profiles, original), { recursive: true })
  expect(await mention()).toBe('OK')
})

it('redacts OS paths when an otherwise visible profile cannot be read', async () => {
  grant(7, original)
  await mkdir(join(profiles, original), { recursive: true })
  fixture.capabilities.mockRejectedValueOnce(Object.assign(new Error('denied: /private/secret'), { code: 'EACCES' }))
  const message = await mention()
  expect(message).toContain('[PROFILE_DIRECTORY_UNREADABLE]')
  expect(message).not.toContain('/private')
  expect(fixture.bridge).not.toHaveBeenCalled()
})

it('rechecks permission during Hermes projection if access changed after the initial check', async () => {
  grant(7, original)
  grant(9, original)
  await mkdir(join(profiles, original), { recursive: true })
  fixture.capabilities.mockImplementationOnce(async () => {
    db.exec('DELETE FROM user_profiles WHERE user_id=7')
    return {}
  })
  fixture.bridge.mockImplementationOnce(() => hermesGatewaySelection(original, model.provider, model.model))
  expect(await mention()).toContain('[PROFILE_FORBIDDEN]')
  expect(fixture.bridge).toHaveBeenCalledTimes(1)
  expect(await readdir(fixture.home)).not.toContain('providers')
})

it('reuses the room editor and preserves role identity and history when rebinding', async () => {
  const next = 'operations-manager'
  grant(7, original)
  grant(7, next)
  grant(9, next)
  await mkdir(join(profiles, next), { recursive: true })
  const avatar = JSON.stringify({ type: 'generated', seed: 'pm' })
  const before = storage.addRoomAgent('r', 'pm', original, 'PM', 'Description', 0, { ...model, avatar })
  db.prepare(`INSERT INTO gc_messages(id,roomId,senderId,senderName,senderAgentRecordId,content,timestamp,role)
    VALUES ('history','r','pm','PM',?,'kept',1,'assistant')`).run(before.id)
  const history = () => db.prepare('SELECT * FROM gc_messages').all()
  const saved = history()
  expect(await mention(before.profile)).toContain('[PROFILE_NOT_FOUND]')
  const createAgent = vi.fn(async config => config)
  setGroupChatServer({
    getStorage: () => storage, broadcastRoomAgents: () => storage.getRoomAgents('r'),
    agentClients: { createAgent, removeAgentFromRoom: vi.fn(), addAgentToRoom: vi.fn() },
  } as any)
  const ctx = { params: { roomId: 'r', agentId: before.id }, state: { user: { id: 7, role: 'admin' } },
    request: { body: { ...before, profile: next } } }
  const outsider = { ...ctx, state: { user: { id: 9, role: 'admin', profiles: [] } }, status: 200 }
  await updateRoomAgent(outsider)
  expect(outsider.status).toBe(403)
  expect(createAgent).not.toHaveBeenCalled()
  expect(storage.getRoomAgent('r', before.id)?.profile).toBe(original)
  await updateRoomAgent(ctx)
  const after = storage.getRoomAgent('r', before.id)!
  expect(after).toMatchObject({ ...before, profile: next })
  expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: before.agentId, profile: next }))
  expect(history()).toEqual(saved)
  fixture.bridge.mockImplementationOnce(async () => {
    expect(providerProfileDir(next)).toContain(join('users', '7', 'profiles'))
    return { run_id: 'rebound' }
  })
  expect(await mention(after.profile)).toBe('OK')
  db.prepare('DELETE FROM user_profiles WHERE user_id = 7 AND profile_name = ?').run(next)
  expect(await mention(after.profile)).toContain('[PROFILE_FORBIDDEN]')
  expect(fixture.bridge).toHaveBeenCalledTimes(1)
})
