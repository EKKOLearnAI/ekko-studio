import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null, writes: 0, failWrite: false }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db,
  isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/repositories/session-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../../packages/server/src/modules/studio/repositories/session-store')>()
  return {
    ...actual,
    setSessionTitleFromAgent: (id: string, title: string) => {
      if (state.failWrite) throw new Error('database is locked')
      state.writes += 1
      return actual.setSessionTitleFromAgent(id, title)
    },
  }
})

import '../../packages/server/src/bootstrap/agent-profile-adapter'
import '../../packages/server/src/bootstrap/session-agent-runtime-adapter'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, getSession, renameSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { list } from '../../packages/server/src/modules/studio/controllers/sessions'

const STALE_URL_TITLE = 'https://github.com/omdsh-dev/dsh-mnemon#readme，看看这个连接'
const HERMES_TITLE = 'Review dsh-mnemon repository'

let hermesHome = ''
const hermesDbPath = () => join(hermesHome, 'state.db')

function writeHermesSessions(rows: Array<{ id: string; source: string; title: string | null }>): void {
  const db = new DatabaseSync(hermesDbPath())
  try {
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT \'\', title TEXT)')
    const insert = db.prepare(
      'INSERT INTO sessions (id, source, title) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET source = excluded.source, title = excluded.title',
    )
    for (const row of rows) insert.run(row.id, row.source, row.title)
  } finally {
    db.close()
  }
}

function writeHermesDatabaseWithoutSessionsTable(): void {
  const db = new DatabaseSync(hermesDbPath())
  try {
    db.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)')
  } finally {
    db.close()
  }
}

function listContext() {
  return { query: {}, state: {}, body: null as any }
}

beforeAll(() => {
  hermesHome = mkdtempSync(join(tmpdir(), 'studio-title-sync-'))
  process.env.HERMES_HOME = hermesHome
})

beforeEach(() => {
  state.db?.close()
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  state.writes = 0
  state.failWrite = false
  rmSync(hermesDbPath(), { force: true })
})

afterAll(() => {
  state.db?.close()
  if (hermesHome) rmSync(hermesHome, { recursive: true, force: true })
  delete process.env.HERMES_HOME
})

it('serves the Hermes LLM title for a CLI session whose snapshot title is stale', async () => {
  createSession({ id: 'cli-stale', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  writeHermesSessions([{ id: 'cli-stale', source: 'cli', title: HERMES_TITLE }])

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions.map((session: any) => session.id)).toEqual(['cli-stale'])
  expect(ctx.body.sessions[0].title).toBe(HERMES_TITLE)
  expect(getSession('cli-stale')?.title).toBe(HERMES_TITLE)
  expect(state.writes).toBe(1)
})

it('picks up a later Hermes title change on the next list refresh', async () => {
  createSession({ id: 'cli-upgraded', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  writeHermesSessions([{ id: 'cli-upgraded', source: 'cli', title: HERMES_TITLE }])

  const first = listContext()
  await list(first)
  writeHermesSessions([{ id: 'cli-upgraded', source: 'cli', title: 'Refined dsh-mnemon review' }])
  const second = listContext()
  await list(second)

  expect(first.body.sessions[0].title).toBe(HERMES_TITLE)
  expect(second.body.sessions[0].title).toBe('Refined dsh-mnemon review')
  expect(getSession('cli-upgraded')?.title).toBe('Refined dsh-mnemon review')
})

it('keeps a user-renamed title instead of replacing it with the Hermes title', async () => {
  createSession({ id: 'cli-renamed', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  renameSession('cli-renamed', 'My own title')
  writeHermesSessions([{ id: 'cli-renamed', source: 'cli', title: HERMES_TITLE }])

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions.find((session: any) => session.id === 'cli-renamed')?.title).toBe('My own title')
  expect(getSession('cli-renamed')?.title).toBe('My own title')
  expect(state.writes).toBe(0)
})

it('leaves local-only sessions untouched and does not rewrite them on refresh', async () => {
  createSession({ id: 'cli-local-only', source: 'cli', profile: 'default', title: 'Local only title' })
  createSession({ id: 'builtin-agent', source: 'builtin_agent', profile: 'default', title: 'Builtin title' })
  writeHermesSessions([{ id: 'builtin-agent', source: 'cli', title: 'Hermes title' }])

  const first = listContext()
  await list(first)
  const second = listContext()
  await list(second)

  const titleOf = (ctx: any, id: string) => ctx.body.sessions.find((session: any) => session.id === id)?.title
  expect(first.body.sessions.map((session: any) => session.id).sort()).toEqual(['builtin-agent', 'cli-local-only'])
  expect(second.body.sessions.map((session: any) => session.id).sort()).toEqual(['builtin-agent', 'cli-local-only'])
  expect(titleOf(first, 'cli-local-only')).toBe('Local only title')
  expect(titleOf(first, 'builtin-agent')).toBe('Builtin title')
  expect(titleOf(second, 'cli-local-only')).toBe('Local only title')
  expect(titleOf(second, 'builtin-agent')).toBe('Builtin title')
  expect(getSession('cli-local-only')?.title).toBe('Local only title')
  expect(getSession('builtin-agent')?.title).toBe('Builtin title')
  expect(state.writes).toBe(0)
})

it('never clears a local title when Hermes has no stored title', async () => {
  createSession({ id: 'cli-empty-hermes', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  writeHermesSessions([{ id: 'cli-empty-hermes', source: 'cli', title: null }])

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions.find((session: any) => session.id === 'cli-empty-hermes')?.title).toBe(STALE_URL_TITLE)
})

it('serves the snapshot title when the Agent state database is missing', async () => {
  createSession({ id: 'cli-no-agent-db', source: 'cli', profile: 'default', title: STALE_URL_TITLE })

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions[0].title).toBe(STALE_URL_TITLE)
  expect(state.writes).toBe(0)
})

it('serves the snapshot title when the Agent state database has no sessions table', async () => {
  createSession({ id: 'cli-broken-agent-db', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  writeHermesDatabaseWithoutSessionsTable()

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions[0].title).toBe(STALE_URL_TITLE)
  expect(state.writes).toBe(0)
})

it('serves the snapshot title when the snapshot write fails', async () => {
  createSession({ id: 'cli-write-fails', source: 'cli', profile: 'default', title: STALE_URL_TITLE })
  writeHermesSessions([{ id: 'cli-write-fails', source: 'cli', title: HERMES_TITLE }])
  state.failWrite = true

  const ctx = listContext()
  await list(ctx)

  expect(ctx.body.sessions[0].title).toBe(STALE_URL_TITLE)
  expect(getSession('cli-write-fails')?.title).toBe(STALE_URL_TITLE)
})