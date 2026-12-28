import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Server } from 'socket.io'
import { io as connect } from 'socket.io-client'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'workflow-profiles-'))
  for (const [key, child] of Object.entries({
    HERMES_WEB_UI_TEST_DB_DIR: 'db', HERMES_WEB_UI_HOME: 'web', HERMES_WEBUI_STATE_DIR: 'web', HERMES_HOME: 'hermes',
  })) vi.stubEnv(key, join(dir, child))
  return dir
})
vi.mock('../../packages/server/src/modules/studio/services/workflow/quality-review', () => ({
  scheduleWorkflowQualityReview: vi.fn(), cancelWorkflowQualityReviews: vi.fn(),
}))
vi.mock('../../packages/server/src/modules/studio/services/agent-availability', () => ({ assertAgentAvailable: vi.fn() }))

import '../../packages/server/src/bootstrap/agent-profile-adapter'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createUser, updateUser } from '../../packages/server/src/modules/studio/repositories/users-store'
import { getWorkflowManager, normalizeWorkflowNode } from '../../packages/server/src/modules/studio/services/workflow/manager'
import { createWorkflow } from '../../packages/server/src/modules/studio/repositories/workflow-store'
import { closeDb, getDb } from '../../packages/server/src/modules/studio/infrastructure/database'
import { getSession, addMessage } from '../../packages/server/src/modules/studio/repositories/session-store'
import { getWorkflowRunWithEvidence } from '../../packages/server/src/modules/studio/repositories/workflow-run-store'
import { canAccessWorkflowSession } from '../../packages/server/src/modules/studio/services/workflow/node-profile'
import { configureWorkflowRuntime } from '../../packages/server/src/modules/studio/public/workflow-runtime'
import { createWorkflowSchedule, getWorkflowSchedule, listWorkflowScheduleEvents } from '../../packages/server/src/modules/studio/repositories/workflow-schedule-store'
import { WorkflowScheduleService } from '../../packages/server/src/modules/studio/services/workflow/schedule'
import { issueUserJwt } from '../../packages/server/src/modules/studio/public/auth'
import { WorkflowSocketServer } from '../../packages/server/src/modules/studio/sockets/workflow'
import * as api from '../../packages/server/src/modules/studio/controllers/workflows'

// Start with an actual pre-feature SQLite definition. No owner marker or explicit identity exists.
const db = getDb()!
db.exec(`CREATE TABLE workflows (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, profile TEXT NOT NULL DEFAULT 'default', workspace TEXT,
  nodes_json TEXT NOT NULL DEFAULT '[]', edges_json TEXT NOT NULL DEFAULT '[]', viewport_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`)
db.prepare('INSERT INTO workflows (id, name, nodes_json, created_at, updated_at) VALUES (?, ?, ?, 1, 1)')
  .run('legacy', 'Legacy', JSON.stringify([{ id: 'A', type: 'agent', position: { x: 0, y: 0 },
    data: { agent: 'hermes', input: 'A', profile: 'writer' } }]))
initAllHermesTables()
const profiles = ['default', 'writer']
const owner = createUser({ username: 'author', password: 'fixture', role: 'admin', profiles })!
const peer = createUser({ username: 'peer', password: 'fixture', role: 'admin', profiles })!
const manager = getWorkflowManager()
const workspace = join(home, 'workspace')
const node = (id: string, data: Record<string, unknown> = {}) => ({
  id, type: 'agent', position: { x: 0, y: 0 }, data: { agent: 'hermes', input: id, ...data },
})
function definition() {
  return { name: 'Team', profile: 'default', workspace, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [node('A'), node('B', { hermesProfile: 'writer', skills: ['exclusive'] })],
    edges: [{ id: 'ab', source: 'A', target: 'B' }] }
}
const ctx = (body: unknown, id?: string, user = owner, runId?: string): any => ({
  request: { body }, params: { id, runId }, query: {}, state: { user }, get: () => '',
})
const grant = (profiles: string[]) => updateUser({ userId: owner.id, profiles })
const skillDir = join(home, 'hermes/profiles/writer/skills/exclusive')
mkdirSync(skillDir, { recursive: true })
writeFileSync(join(skillDir, 'SKILL.md'), 'WRITER ONLY')
beforeEach(() => { grant(profiles) })
afterAll(() => {
  closeDb()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it('round-trips a trimmed Hermes override and reauthorizes at import confirmation', async () => {
  const create = ctx(definition())
  await api.create(create)
  expect(create.status, create.body.error).toBe(201)
  const id = create.body.workflow.id
  const patch = ctx({ nodes: [node('A'), node('B', { hermesProfile: ' writer ' })] }, id)
  await api.update(patch)
  const read = ctx({}, id)
  await api.get(read)
  expect(read.body.workflow.nodes[1].data.hermesProfile).toBe('writer')
  const exported = ctx({}, id)
  await api.exportDefinition(exported)
  expect(exported.body.definition.nodes[1].data.hermesProfile).toBe('writer')
  const preview = () => ctx({ document: JSON.stringify(exported.body) })
  const valid = preview()
  await api.previewImport(valid)
  const confirm = ctx({ token: valid.body.preview.token })
  await api.confirmImport(confirm)
  expect(confirm.body.workflow.nodes[1].data.hermesProfile).toBe('writer')
  const pending = preview()
  await api.previewImport(pending)
  grant(['default'])
  const denied = ctx({ token: pending.body.preview.token })
  await api.confirmImport(denied)
  expect(denied.status).toBe(403)
  const unauthorized = preview()
  await api.previewImport(unauthorized)
  expect(unauthorized.status).toBe(403)
})

it('keeps formerly inert profile hints inactive and rejects invalid or unsupported selections', async () => {
  const old = createWorkflow({ ...definition(), nodes: [node('A', { profile: 'writer' })], edges: [] })
  expect(manager.get(old.id)?.nodes).toEqual([node('A')])
  expect(normalizeWorkflowNode(node('A', { profile: 'writer' }))?.data.hermesProfile).toBeUndefined()
  expect(normalizeWorkflowNode(node('A', { hermesProfile: ' ' }))?.data.hermesProfile).toBeUndefined()
  for (const data of [{ agent: 'codex', hermesProfile: 'writer' }, { pluginAction: 'test/a', hermesProfile: 'writer' }, { hermesProfile: 2 }]) {
    expect(() => normalizeWorkflowNode(node('A', data))).toThrow()
  }
  const missing = ctx({ ...definition(), nodes: [node('A', { hermesProfile: 'missing' })], edges: [] })
  await api.create(missing)
  expect(missing.status).toBe(403)
  const record = manager.create(definition(), owner)
  const other = ctx({}, record.id, peer)
  await api.get(other)
  expect(other.status).toBe(403)
})

function runtime(afterNode?: (id: string) => void, rootProfile = 'default') {
  const calls: Array<{ node: string; profile: string; session: string; input: string }> = []
  const deleted: string[] = []
  configureWorkflowRuntime({
    isRunCoordinatorAvailable: () => true, abortSession: async () => {}, stopAgentRun() {},
    deletePrimaryAgentSession: async (_, profile) => { deleted.push(profile); return true },
    getAvailableModelGroups: async profile => [{ provider: 'local', models: [profile], api_mode: 'chat_completions' }],
    runAndWait: async (data, options) => {
      const session = String(data.session_id)
      const node = String(data.workflow_node_id)
      expect(getSession(session)?.profile).toBe(data.profile)
      expect(options.profile).toBe(data.profile)
      expect(options.pushRoot).toMatchObject({ profile: rootProfile })
      calls.push({ node, profile: String(data.profile), session, input: String(data.input) })
      addMessage({ session_id: session, role: 'assistant', content: 'result-' + node })
      afterNode?.(node)
      return { ok: true, output: 'result-' + node }
    },
  })
  return { calls, deleted }
}

it('uses distinct sessions, skills, models and frozen identities on DAG execution and rerun', async () => {
  const { calls, deleted } = runtime()
  const config = definition()
  Object.assign(config.nodes[1].data, { provider: 'local', model: 'writer', apiMode: 'chat_completions' })
  const { id } = manager.create(config, owner)
  const result = await manager.runNow(id, { user: owner })
  expect(result.run.status, result.run.error || '').toBe('completed')
  expect(result.nodeSessions.map(s => s.profile)).toEqual(['default', 'writer'])
  expect(result.run.snapshot_nodes[1]).toMatchObject({ data: { hermesProfile: 'writer' } })
  expect(calls[1].input).toContain('WRITER ONLY')
  expect(calls[1].input).toContain('result-A')
  manager.update(id, { nodes: [node('A'), node('B')] }, owner)
  const runId = result.run.id
  const history = ctx({}, id, peer, runId)
  await api.getRun(history)
  expect(history.status).toBe(403)
  expect(canAccessWorkflowSession(peer, getSession(calls[1].session)!)).toBe(false)
  await expect(manager.rerunFromNode(id, runId, 'B', { user: peer })).rejects.toMatchObject({ status: 403 })
  const rerun = await manager.rerunFromNode(id, runId, 'B', { user: owner })
  expect(rerun.run.status).toBe('completed')
  expect(calls[2]).toMatchObject({ profile: 'writer', input: expect.stringContaining('result-A') })
  expect(new Set(calls.map(c => c.session)).size).toBe(3)
  grant(['default'])
  const revoked = ctx({}, id, owner, runId)
  await api.getRun(revoked)
  expect(revoked.status).toBe(403)
  await api.listRuns(revoked)
  expect(revoked.body.runs).toEqual([])
  const retry = ctx({ node_id: 'B' }, id, owner, runId)
  await api.rerunFromNode(retry)
  expect(retry.status).toBe(403)
  await expect(manager.rerunFromNode(id, runId, 'B', { user: owner })).rejects.toMatchObject({ status: 403 })
  expect(canAccessWorkflowSession(owner, getSession(calls[0].session)!)).toBe(false)
  expect(calls).toHaveLength(3)
  grant(profiles)
  await manager.deleteRun(id, runId)
  expect(deleted).toEqual(['default', 'writer', 'writer'])
})

it('preserves overrides across feedback iterations and loop reruns', async () => {
  const { calls } = runtime()
  const flow = definition()
  const { id } = manager.create({ ...flow, edges: [...flow.edges, { id: 'ba', source: 'B', target: 'A',
    data: { orchestration: { route: 'success', feedback: { maxIterations: 2 } } } }] }, owner)
  const { run } = await manager.runNow(id, { user: owner })
  expect(run.status).toBe('completed')
  await manager.rerunFromNode(id, run.id, 'A', { user: owner })
  expect(calls.map(c => c.profile)).toEqual(Array(4).fill(['default', 'writer']).flat())
  expect(new Set(calls.map(c => c.session)).size).toBe(8)
  expect(getWorkflowRunWithEvidence(run.id)?.node_sessions.map(s => s.profile)).toEqual(calls.map(c => c.profile))
})

it('fails closed for manual calls, missing skills, model mismatches and revoked grants between nodes', async () => {
  const { calls } = runtime(() => grant(['default']))
  const { id } = manager.create(definition(), owner)
  for (const user of [peer, undefined]) {
    await expect(manager.runNow(id, { user })).rejects.toMatchObject({ status: 403 })
  }
  const plain = manager.create({ ...definition(), nodes: [node('A'), node('B', { skills: ['exclusive'] })] })
  await expect(manager.runNow(plain.id, { user: owner })).rejects.toMatchObject({ status: 409 })
  const wrong = manager.create({ ...definition(), nodes: [node('A'), node('B', {
    hermesProfile: 'writer', provider: 'local', model: 'default', apiMode: 'chat_completions',
  })] }, owner)
  await expect(manager.runNow(wrong.id, { user: owner })).rejects.toMatchObject({ status: 409 })
  const result = await manager.runNow(id, { user: owner })
  expect(result.run.status).toBe('failed')
  expect(calls.map(c => c.node)).toEqual(['A'])
  const denied = ctx({}, id)
  await api.runNow(denied)
  expect(denied.status).toBe(403)
})

it('executes a due schedule as its owner and rechecks all grants at trigger time', async () => {
  const { calls } = runtime()
  const { id } = manager.create(definition(), owner)
  const now = Date.UTC(2026, 1, 1, 0, 0)
  const job = (user: number | null, at: number) => createWorkflowSchedule({
    workflow_id: id, profile: 'default', owner_user_id: user, schedule: '* * * * *', timezone: 'UTC', next_run_at: at,
  })
  const schedule = job(owner.id, now)
  const service = new WorkflowScheduleService()
  await service.tick(now)
  await vi.waitFor(() => expect(manager.getRuntimeStatus(id).status).toBe('completed'))
  expect(calls.map(c => c.profile)).toEqual(['default', 'writer'])
  expect(listWorkflowScheduleEvents(schedule.id)[0].kind).toBe('triggered')
  const other = job(peer.id, now + 60000)
  const unknown = job(null, now + 60000)
  grant(['default'])
  await service.tick(now + 60000)
  for (const record of [schedule, other, unknown]) {
    expect(listWorkflowScheduleEvents(record.id).some(e => e.kind === 'failed')).toBe(true)
  }
  expect(calls).toHaveLength(2)
})

it('refuses a malformed schedule and turns off a stored one when it is due', async () => {
  const { calls } = runtime()
  const { id } = manager.create(definition(), owner)
  const save = ctx({ schedule: '0/1/15 * * * *' }, id)
  await api.createSchedule(save)
  expect(save).toMatchObject({ status: 400, body: { error: 'invalid cron field' } })
  const now = Date.UTC(2026, 1, 1, 11, 0)
  const stored = createWorkflowSchedule({
    workflow_id: id, profile: 'default', owner_user_id: owner.id, schedule: '0/1/15 * * * *', timezone: 'UTC', next_run_at: now,
  })
  await new WorkflowScheduleService().tick(now)
  expect(getWorkflowSchedule(stored.id)).toMatchObject({ enabled: false, next_run_at: now, last_error: 'Error: invalid cron field' })
  expect(listWorkflowScheduleEvents(stored.id)).toEqual([])
  expect(calls).toEqual([])
})

it('authorizes socket subscriptions and rechecks a frozen run on every delivery', async () => {
  vi.stubEnv('AUTH_JWT_SECRET', randomUUID())
  runtime()
  const { id } = manager.create(definition(), owner)
  const { run } = await manager.runNow(id, { user: owner })
  const http = createServer()
  const io = new Server(http)
  const server = new WorkflowSocketServer(io, manager)
  server.init()
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('No test socket address')
  const client = (token: string) => connect('http://127.0.0.1:' + address.port + '/workflow', {
    auth: { token }, forceNew: true, transports: ['websocket'], reconnection: false,
  })
  const current = client(await issueUserJwt(owner))
  const other = client(await issueUserJwt(peer))
  const subscribe = (socket: typeof current) => socket.timeout(1500).emitWithAck('workflow.status.subscribe', { workflowId: id })
  try {
    expect(await subscribe(current)).toMatchObject({ ok: true })
    expect(await subscribe(other)).toMatchObject({ ok: false })
    const updates: string[] = []
    current.on('workflow.status.updated', status => updates.push(status.runId))
    manager.setRuntimeStatus(id, { runId: run.id, status: 'completed' })
    await subscribe(current) // Same socket acknowledgement follows preceding events.
    expect(updates).toEqual([run.id])
    manager.update(id, { nodes: [node('A'), node('B')] }, owner)
    grant(['default'])
    manager.setRuntimeStatus(id, { runId: run.id, status: 'completed' })
    expect(await subscribe(current)).toMatchObject({ ok: false })
    expect(await subscribe(other)).toMatchObject({ ok: false })
    expect(updates).toEqual([run.id])
  } finally {
    current.close()
    other.close()
    server.close()
    await io.close()
  }
})

it('does not activate inert legacy identities on read, edit, export or execution', async () => {
  const { calls } = runtime()
  const legacy = manager.get('legacy')!
  expect(legacy.nodes).toEqual([node('A')])
  const stored = manager.update(legacy.id, { name: 'Edited' }, owner)
  expect(stored?.profile_owner_id).toBeNull()
  const exported = ctx({}, legacy.id)
  await api.exportDefinition(exported)
  expect(exported.body.definition.nodes[0].data).not.toHaveProperty('hermesProfile')
  const preview = ctx({ document: JSON.stringify(exported.body) })
  await api.previewImport(preview)
  expect(preview.body.ok).toBe(true)
  const result = await manager.runNow(legacy.id, { user: owner })
  expect(result.run.status).toBe('completed')
  expect(calls.map(c => c.profile)).toEqual(['default'])
})

it('accepts authorized manual requests, blocks a different account and refuses a deleted Profile', async () => {
  const { calls } = runtime()
  const { id } = manager.create(definition(), owner)
  const start = ctx({}, id)
  await api.runNow(start)
  expect(start.status).toBe(202)
  await vi.waitFor(() => expect(manager.getRuntimeStatus(id).status).toBe('completed'))
  const runId = manager.getRuntimeStatus(id).runId!
  const history = ctx({}, id, owner, runId)
  await api.getRun(history)
  expect(history.body.run.node_sessions.map((item: { profile: string }) => item.profile)).toEqual(profiles)
  const again = ctx({ node_id: 'B' }, id, owner, runId)
  await api.rerunFromNode(again)
  expect(again.status).toBe(202)
  await vi.waitFor(() => expect(manager.getRuntimeStatus(id).status).toBe('completed'))
  expect(calls.map(c => c.profile)).toEqual(['default', 'writer', 'writer'])
  const other = ctx({}, id, peer)
  await api.runNow(other)
  expect(other.status).toBe(403)
  await api.update(ctx({ nodes: [], edges: [] }, id, peer))
  expect(manager.get(id)?.nodes).toHaveLength(2)
  const deleted = join(home, 'hermes/profiles/temporary')
  mkdirSync(deleted, { recursive: true })
  grant([...profiles, 'temporary'])
  const temp = manager.create({ ...definition(), nodes: [node('A', { hermesProfile: 'temporary' })], edges: [] }, owner)
  rmSync(deleted, { recursive: true })
  await expect(manager.runNow(temp.id, { user: owner })).rejects.toMatchObject({ status: 403 })
  expect(calls).toHaveLength(3)
})

it('protects session history, existing-session imports and Hermes summaries labeled api_server', async () => {
  const sessions = await import('../../packages/server/src/modules/studio/controllers/sessions')
  const agent = await import('../../packages/server/src/modules/studio/public/session-agent-runtime')
  const availability = await import('../../packages/server/src/modules/studio/public/agent-status-registry')
  const { calls } = runtime()
  const { id } = manager.create(definition(), owner)
  await manager.runNow(id, { user: owner })
  const sid = calls[1].session
  const local = getSession(sid)!
  expect(local.studio_user_id).toBe(String(owner.id))
  expect(canAccessWorkflowSession(peer, { ...local, id: randomUUID() })).toBe(false)
  const available = vi.spyOn(availability, 'isHermesAgentAvailable').mockReturnValue(true)
  const summaries = vi.spyOn(agent, 'listHermesSessionSummaries').mockResolvedValue([
    { id: sid, source: 'api_server', profile: 'writer', preview: 'private' },
  ])
  const history = (user: typeof owner) => ({ ...ctx({}, sid, user), query: { source: 'api_server', profile: 'writer' } })
  try {
    const mine = history(owner)
    await sessions.listHermesSessions(mine)
    expect(mine.body.sessions.map((s: { id: string }) => s.id)).toEqual([sid])
    await sessions.importHermesSession(mine)
    expect(mine.body.session.id).toBe(sid)
    grant(['default'])
    for (const user of [peer, owner]) {
      const list = history(user)
      await sessions.listHermesSessions(list)
      expect(list.body.sessions).toEqual([])
      for (const read of [sessions.get, sessions.getHermesSession, sessions.importHermesSession, sessions.getConversationMessagesPaginated]) {
        const request = history(user)
        await read(request)
        expect(request.status).toBe(403)
        expect(request.body.session).toBeUndefined()
      }
    }
  } finally {
    available.mockRestore()
    summaries.mockRestore()
  }
})

it('keeps unbound nodes on a named root Profile through a portable round trip and downstream rerun', async () => {
  const { calls } = runtime(undefined, 'writer')
  const flow = manager.create({
    ...definition(), profile: 'writer', nodes: [node('A'), node('B', { skills: ['exclusive'] })],
  }, owner)
  expect(flow.profile_owner_id).toBeNull()
  const exported = ctx({}, flow.id)
  await api.exportDefinition(exported)
  const preview = ctx({ profile: 'writer', document: JSON.stringify(exported.body) })
  await api.previewImport(preview)
  const confirm = ctx({ profile: 'writer', token: preview.body.preview.token })
  await api.confirmImport(confirm)
  const copy = confirm.body.workflow
  expect(copy).toMatchObject({ profile: 'writer', profile_owner_id: null })
  const { run } = await manager.runNow(copy.id, { user: owner })
  expect(run.status).toBe('completed')
  for (const raw of run.snapshot_nodes) expect(raw).not.toHaveProperty('data.hermesProfile')
  const [{ id: first }, { id: second }] = copy.nodes
  const retry = await manager.rerunFromNode(copy.id, run.id, first, { user: owner, preserveStartNode: true })
  expect(retry.run.status).toBe('completed')
  expect(calls.map(c => [c.node, c.profile])).toEqual([[first, 'writer'], [second, 'writer'], [second, 'writer']])
  expect(calls[2].input).toContain('result-' + first)
  expect(calls[2].input).toContain('WRITER ONLY')
})
