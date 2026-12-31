import { afterEach, beforeAll, afterAll, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({ getDb: () => state.db, isSqliteAvailable: () => true }))
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { addMessage, createSession, getSession, renameSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { pollBridgeGeneratedTitleAfterRun } from '../../packages/server/src/modules/studio/services/chat-run/handle-bridge-run'

beforeAll(() => { state.db = new DatabaseSync(':memory:'); initAllHermesTables() })
afterAll(() => state.db?.close())
afterEach(() => vi.useRealTimers())

it('waits for an LLM title after a derived title and ignores a stale run', async () => {
  createSession({ id: 'title-one', source: 'cli', profile: 'default', title: 'opening question' })
  addMessage({ session_id: 'title-one', role: 'user', content: 'opening question' })
  const getSessionTitle = vi.fn().mockResolvedValueOnce({ title: 'old', source: 'llm', run_id: 'old' }).mockResolvedValueOnce({ title: 'temporary', source: 'derived', run_id: 'run' }).mockResolvedValueOnce({ title: 'Better summary', source: 'llm', run_id: 'run' })
  const emit = vi.fn()
  vi.useFakeTimers()
  const pending = pollBridgeGeneratedTitleAfterRun({ getSessionTitle } as any, 'title-one', 'default', emit, 'run')
  await vi.advanceTimersByTimeAsync(1600)
  await pending
  expect(getSessionTitle).toHaveBeenCalledTimes(3)
  expect(getSession('title-one')?.title).toBe('Better summary')
  expect(emit).toHaveBeenCalledOnce()
})

it('preserves a manual title while a title request is in flight', async () => {
  createSession({ id: 'title-two', source: 'cli', profile: 'default', title: 'opening question' })
  addMessage({ session_id: 'title-two', role: 'user', content: 'opening question' })
  let resolve!: (value: unknown) => void
  const getSessionTitle = vi.fn(() => new Promise(r => { resolve = r }))
  vi.useFakeTimers()
  const pending = pollBridgeGeneratedTitleAfterRun({ getSessionTitle } as any, 'title-two', 'default', vi.fn(), 'run')
  await vi.advanceTimersByTimeAsync(500)
  renameSession('title-two', 'opening question')
  resolve({ title: 'late result', source: 'llm', run_id: 'run' })
  await pending
  expect(getSession('title-two')?.title).toBe('opening question')
})

it('passes the Python bridge title compatibility and provenance suite', async () => {
  const { stderr } = await promisify(execFile)(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-B', resolve('tests/server/agent-bridge-title-compat.test.py')],
    { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, timeout: 20_000 },
  )
  expect(stderr).toMatch(/Ran \d+ tests/)
  expect(stderr).toContain('OK')
})
