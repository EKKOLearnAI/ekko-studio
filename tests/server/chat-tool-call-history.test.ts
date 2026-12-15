import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { addMessage, createSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { buildCompressedHistory } from '../../packages/server/src/modules/studio/services/chat-run/compression'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/compression-policy', () => ({
  readCompressionPolicy: async () => ({ enabled: false }),
}))
vi.mock('../../packages/server/src/modules/studio/public/provider-runtime', () => ({ getModelContextLength: () => 32_000 }))

it('rebuilds a stored session after reopening SQLite, including legacy tool results without an ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-replay-'))
  const path = join(dir, 'history.db')
  state.db = new DatabaseSync(path)
  try {
    initAllHermesTables()
    const sessionId = 'old-session'
    createSession({ id: sessionId, source: 'cli' })
    const save = (role: string, content: string, extra = {}) => addMessage({ session_id: sessionId, role, content, ...extra })
    save('assistant', '', { reasoning_content: 'stored reasoning' })
    save('assistant', 'Keep the explanation', { tool_calls: [
      { id: 'bad', type: 'function', function: { name: 'lookup', arguments: '{"query":' } },
    ] })
    save('tool', 'discard for replay', { tool_name: 'lookup' })
    save('assistant', '', { tool_calls: [{ id: 'ok', type: 'function', function: { name: 'lookup', arguments: '{}' } }] })
    save('tool', 'keep for replay', { tool_name: 'lookup' })
    save('assistant', '', { tool_calls: [
      { id: 'parallel-ok', type: 'function', function: { name: 'lookup', arguments: '{}' } },
      { id: 'parallel-bad', type: 'function', function: { name: 'lookup', arguments: 'null' } },
    ] })
    save('tool', 'ambiguous parallel result', { tool_name: 'lookup' })
    save('tool', 'identified parallel result', { tool_name: 'lookup', tool_call_id: 'parallel-ok' })
    save('user', 'New question')
    const rows = () => state.db!.prepare('SELECT * FROM messages ORDER BY id').all()
    const original = rows()
    const replay = () => buildCompressedHistory(sessionId, 'default', '', undefined, vi.fn(), new Map())
    const first = await replay()
    expect(first).toMatchObject([
      { role: 'assistant', content: 'Keep the explanation' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'ok' }] },
      { role: 'tool', tool_call_id: 'ok', content: 'keep for replay' },
      { role: 'assistant', tool_calls: [{ id: 'parallel-ok' }] },
      { role: 'tool', tool_call_id: 'parallel-ok', content: 'identified parallel result' },
    ])
    expect(first[0]).not.toHaveProperty('tool_calls')
    state.db.close()
    state.db = new DatabaseSync(path)
    expect(await replay()).toEqual(first)
    expect(rows()).toEqual(original)
  } finally {
    state.db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
