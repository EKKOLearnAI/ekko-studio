import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { archive, listHermesSessionGroups, search } from '../../packages/server/src/modules/studio/controllers/sessions'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { addMessage, createSession, updateSession, type HermesSessionSearchRow } from '../../packages/server/src/modules/studio/repositories/session-store'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({
  listProfileNamesFromDisk: () => ['default', 'other'],
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'default' }],
}))
vi.mock('../../packages/server/src/modules/studio/controllers/group-chat', () => ({
  getGroupChatServer: () => ({ getStorage: () => ({ getPendingDeletedSessionIds: () => new Set(['pending']) }) }),
}))

const user = { id: 1, role: 'user' }
async function find(q: string, query: Record<string, string> = {}) {
  const ctx = { state: { user }, query: { q, ...query }, body: { results: [] as HermesSessionSearchRow[] } }
  await search(ctx)
  return ctx.body.results
}

beforeAll(async () => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  createSession({ id: 'old', source: 'coding_agent', title: 'December planning' })
  updateSession('old', { preview: 'Roadmap summary', last_active: 1 })
  addMessage({ session_id: 'old', role: 'assistant', content: 'Release notes' })
  addMessage({ session_id: 'old', role: 'tool', content: 'Success', tool_name: 'lookup_ticket' })
  const ctx = { state: { user }, params: { id: 'old' }, body: {} }
  await archive(ctx)
  expect(ctx.body).toEqual({ ok: true })

  createSession({ id: 'active', source: 'cli', title: 'December planning notes' })
  for (let i = 0; i < 51; i++) createSession({ id: `recent-${i}`, source: 'coding_agent' })
})
afterAll(() => state.db?.close())

it.each([
  ['December planning', 0],
  ['roadmap summary', 2],
  ['release notes', 3],
  ['lookup_ticket', 4],
] as const)('finds an archived session by %s using the existing ranking and snippets', async (q, rank) => {
  const results = await find(q, { includeArchived: 'true', limit: '1' })
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ id: 'old', is_archived: 1, rank })
  expect(results[0].snippet.toLowerCase()).toContain(q.toLowerCase())
  if (rank > 2) expect(results[0].matched_message_id).toEqual(expect.any(Number))
  const ordinary = await find(q, { limit: '1' })
  expect(ordinary.map(row => row.id)).toEqual(rank === 0 ? ['active'] : [])
})

it('opens a search hit outside the first History page by its ID', async () => {
  const ctx = { state: { user }, query: { profile: 'default', agent_groups: '1', limit: '50', include: 'old' },
    body: { groups: [] as { source: string; sessions: { id: string }[]; hasMore: boolean }[], included: [] as { id: string }[] } }
  await listHermesSessionGroups(ctx)
  const group = ctx.body.groups.find(group => group.source === 'coding_agent')!
  expect(group.hasMore).toBe(true)
  expect(group.sessions).toHaveLength(50)
  expect(group.sessions.some(s => s.id === 'old')).toBe(false)
  expect(ctx.body.included.map(s => s.id)).toContain('old')
})

it('applies visibility before limiting and keeps active results in History', async () => {
  for (const [id, profile, source] of [
    ['other-profile', 'other', 'cli'], ['pending', 'default', 'cli'],
    ['person-task-private', 'default', 'cli'], ['workflow', 'default', 'workflow'],
  ]) {
    createSession({ id, profile, source, title: 'planning' })
    updateSession(id, { is_archived: 1 })
  }
  const results = await find('planning', { includeArchived: 'true', limit: '2' })
  expect(results.map(row => row.id)).toEqual(['active', 'old'])
  expect(await find('planning', { includeArchived: 'true', profile: 'other' })).toEqual([])
})
