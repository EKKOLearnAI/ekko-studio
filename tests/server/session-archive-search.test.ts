import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({ getDb: () => state.db, isSqliteAvailable: () => true }))
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, getSession, listSessions, searchSessions, setSessionArchived } from '../../packages/server/src/modules/studio/repositories/session-store'

beforeAll(() => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
})
afterAll(() => state.db?.close())

it('filters before paging and keeps archived content searchable and restorable', () => {
  createSession({ id: 'a', source: 'cli', profile: 'default', title: 'needle archived one' })
  createSession({ id: 'b', source: 'coding_agent', profile: 'default', title: 'needle archived two' })
  createSession({ id: 'c', source: 'cli', profile: 'default', title: 'needle active' })
  setSessionArchived('a', true)
  setSessionArchived('b', true)
  expect(listSessions('default', undefined, 10, { includeArchived: false }).map(s => s.id)).toEqual(['c'])
  const first = listSessions('default', undefined, 1, { archivedOnly: true, offset: 0 })
  const second = listSessions('default', undefined, 1, { archivedOnly: true, offset: 1 })
  expect(new Set([...first, ...second].map(s => s.id))).toEqual(new Set(['a', 'b']))
  expect(searchSessions('default', 'needle', 10, { includeArchived: false }).map(s => s.id)).toEqual(['c'])
  expect(new Set(searchSessions('default', 'needle', 10, { includeArchived: true }).map(s => s.id))).toEqual(new Set(['a', 'b', 'c']))
  setSessionArchived('a', false)
  expect(listSessions('default', undefined, 10, { archivedOnly: true }).map(s => s.id)).toEqual(['b'])
  expect(getSession('a')?.is_archived).toBe(0)
})
