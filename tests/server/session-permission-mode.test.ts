import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { setPermissionMode } from '../../packages/server/src/modules/studio/controllers/sessions'
import { initAllHermesTables } from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import { createSession, getSession } from '../../packages/server/src/modules/studio/repositories/session-store'
import { setChatRunServer } from '../../packages/server/src/modules/studio/services/chat-run/server-registry'

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }))
vi.mock('../../packages/server/src/modules/studio/infrastructure/database/index', () => ({
  getDb: () => state.db, isSqliteAvailable: () => true,
}))
vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  listUserProfiles: () => [{ profile_name: 'default' }],
}))
const emitSessionSettingsUpdated = vi.fn()

function change(id: string, permission_mode: string, interactiveLogin = true, legacyAccessToken = false) {
  const ctx = { method: 'POST', state: { interactiveLogin, legacyAccessToken, user: { id: 1, role: 'admin' } }, params: { id },
    request: { body: { permission_mode } }, status: 200, body: {} }
  setPermissionMode(ctx)
  return ctx
}

beforeAll(() => {
  state.db = new DatabaseSync(':memory:')
  initAllHermesTables()
  setChatRunServer({ emitSessionSettingsUpdated })
})
afterAll(() => {
  setChatRunServer(null)
  state.db?.close()
})

it('saves both modes on the same legacy direct chat and notifies its subscribers', () => {
  createSession({ id: 'existing', source: 'cli' })
  for (const mode of ['ask', 'full_access']) {
    expect(change('existing', mode).body).toEqual({ ok: true, permission_mode: mode })
    expect(getSession('existing')?.permission_mode).toBe(mode)
    expect(emitSessionSettingsUpdated).toHaveBeenLastCalledWith('existing', { permission_mode: mode })
  }
})

it('preserves the saved policy for invalid modes, unattended credentials and ineligible sessions', () => {
  createSession({ id: 'protected', source: 'coding_agent', agent: 'pi', permission_mode: 'ask' })
  expect(change('protected', 'full_access', false).status).toBe(403)
  expect(change('protected', 'full_access', false, true)).toMatchObject({
    status: 428, body: { code: 'SESSION_PERMISSION_REAUTH_REQUIRED' },
  })
  expect(change('protected', 'invalid').status).toBe(400)
  expect(getSession('protected')?.permission_mode).toBe('ask')
  for (const data of [{ source: 'group_chat' }, { source: 'workflow' }, { source: 'global_agent' },
    { source: 'cli', bot_type: 'assistant' }, { source: 'coding_agent', agent: 'unknown' }]) {
    const session = createSession({ ...data, id: data.agent || data.bot_type || data.source })
    expect(change(session.id, 'ask').status).toBe(400)
    expect(getSession(session.id)?.permission_mode).toBe('')
  }
  createSession({ id: 'private-profile', profile: 'other', source: 'cli' })
  expect(change('private-profile', 'ask').status).toBe(403)
  expect(change('private-profile', 'ask', false, true).status).toBe(403)
  expect(change('missing', 'ask').status).toBe(404)
})
