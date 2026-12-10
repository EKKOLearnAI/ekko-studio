import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  users: new Map<number, any>(),
}))

vi.mock('../../packages/server/src/modules/studio/infrastructure/database', () => ({
  getDb: () => state.db,
  jsonGetAll: () => ({}),
  jsonSet: () => {},
}))

vi.mock('../../packages/server/src/modules/studio/repositories/users-store', () => ({
  findUserById: (id: number | string) => state.users.get(Number(id)) || null,
  getDefaultProfileForUser: () => 'default',
  listUserProfiles: () => [{ profile_name: 'default' }],
  touchUserLogin: () => {},
  userCanAccessProfile: () => true,
}))

vi.mock('../../packages/server/src/modules/studio/public/users', () => ({
  DEFAULT_PASSWORD: 'admin',
  DEFAULT_USERNAME: 'admin',
  bootstrapDefaultSuperAdmin: () => {},
  countActiveSuperAdmins: () => 1,
  countUsers: () => state.users.size,
  createUser: () => {},
  deleteUser: () => {},
  findUserById: (id: number | string) => state.users.get(Number(id)) || null,
  findUserByUsername: () => null,
  getUserAvatar: () => null,
  listUserProfiles: () => [{ profile_name: 'default' }],
  listUsers: () => Array.from(state.users.values()),
  setUserAvatar: () => {},
  updateUser: () => {},
  updateUsername: () => {},
  updateUserPassword: () => {},
  verifyPassword: () => false,
}))

vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({
  listProfileNamesFromDisk: () => ['default'],
}))

vi.mock('../../packages/server/src/modules/studio/services/auth/token-auth', () => ({
  getToken: async () => 'test-jwt-secret-0123456789abcdef',
}))

import {
  APP_CONNECTIONS_SCHEMA,
  APP_CONNECTIONS_TABLE,
} from '../../packages/server/src/modules/studio/infrastructure/database/schemas'
import {
  APP_TOKEN_ROTATION_GRACE_SECONDS,
  getAppConnectionTokenStatus,
  hashAppCredential,
  isAppConnectionPushEnabled,
  refreshAppConnectionToken,
  revokeAppConnection,
  upsertAppConnection,
} from '../../packages/server/src/modules/studio/repositories/app-connections-store'
import { signAppJwt, inspectAppUserToken } from '../../packages/server/src/modules/studio/middleware/auth'
import { appTokenRefresh } from '../../packages/server/src/modules/studio/controllers/auth'

function createInMemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  const cols = Object.entries(APP_CONNECTIONS_SCHEMA)
    .map(([name, def]) => `${name} ${def}`)
    .join(', ')
  db.exec(`
    CREATE TABLE ${APP_CONNECTIONS_TABLE} (${cols});
    CREATE UNIQUE INDEX uniq_app_connections_device_type_cloud_user
      ON ${APP_CONNECTIONS_TABLE}(device_code, connection_type, cloud_user_id);
    CREATE TABLE user_push_devices (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
      connection_id INTEGER NOT NULL, connection_token_hash TEXT NOT NULL,
      app_id TEXT NOT NULL, environment TEXT NOT NULL, recipient_hash TEXT NOT NULL,
      ciphertext TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE user_live_activity_destinations (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
      connection_id INTEGER NOT NULL, connection_token_hash TEXT NOT NULL,
      app_id TEXT NOT NULL, environment TEXT NOT NULL, destination_id TEXT NOT NULL,
      ciphertext TEXT NOT NULL, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `)
  return db
}

function makeCtx(options: {
  body?: Record<string, unknown>
  headers?: Record<string, string>
  remoteAddress?: string
}) {
  const headers = Object.fromEntries(
    Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  const ctx: any = {
    status: 200,
    body: undefined,
    ip: options.remoteAddress || '127.0.0.1',
    request: { body: options.body || {} },
    req: { socket: { remoteAddress: options.remoteAddress || '127.0.0.1' } },
    get(name: string) {
      return headers[name.toLowerCase()] || ''
    },
  }
  return ctx
}

describe('App token auto-refresh', () => {
  beforeEach(() => {
    state.db = createInMemoryDb()
    state.users.clear()
    state.users.set(1, {
      id: 1,
      username: 'admin',
      role: 'super_admin',
      status: 'active',
    })
  })

  it('refreshes an expired but unrevoked LAN App token and syncs push & live-activity hashes', async () => {
    const user = state.users.get(1)
    const nowSec = Math.floor(Date.now() / 1000)
    const expiredIssuedMs = (nowSec - 40 * 86400) * 1000
    const expiredToken = signAppJwt(user, 'phone-lan-1', 'lan', 'test-jwt-secret-0123456789abcdef', expiredIssuedMs, 30 * 86400)
    const connection = upsertAppConnection({
      deviceCode: 'phone-lan-1',
      deviceName: 'Pixel 9',
      deviceBrand: 'Google',
      deviceModel: 'Pixel 9',
      connectionType: 'lan',
      userId: 1,
      token: expiredToken,
      tokenExpiresAt: nowSec - 10 * 86400,
      now: nowSec - 40 * 86400,
    })

    state.db!.prepare(`
      INSERT INTO user_push_devices
        (id, user_id, device_id, connection_id, connection_token_hash, app_id, environment, recipient_hash, ciphertext, updated_at)
      VALUES ('p1', 1, 'phone-lan-1', ?, ?, 'com.ekkostudio.ai', 'production', 'r1', 'c1', 1)
    `).run(connection.id, connection.token_hash)
    state.db!.prepare(`
      INSERT INTO user_live_activity_destinations
        (id, user_id, device_id, connection_id, connection_token_hash, app_id, environment, destination_id, ciphertext, enabled, updated_at)
      VALUES ('la1', 1, 'phone-lan-1', ?, ?, 'com.ekkostudio.ai', 'production', 'd1', 'c1', 1, 1)
    `).run(connection.id, connection.token_hash)

    const beforeInspection = await inspectAppUserToken(expiredToken)
    expect(beforeInspection?.status).toBe('expired')

    const ctx = makeCtx({
      body: { token: expiredToken, device_code: 'phone-lan-1' },
      headers: { 'x-hermes-app-connection': 'lan' },
    })
    await appTokenRefresh(ctx)

    expect(ctx.status).toBe(200)
    expect(ctx.body.token).toBeTruthy()
    expect(ctx.body.token).not.toBe(expiredToken)
    expect(ctx.body.appConnection.token_expires_at).toBeGreaterThan(nowSec + 29 * 86400)

    const afterInspection = await inspectAppUserToken(ctx.body.token)
    expect(afterInspection?.status).toBe('active')

    const newHash = hashAppCredential(ctx.body.token)
    const pushRow = state.db!.prepare('SELECT connection_token_hash FROM user_push_devices WHERE id = ?').get('p1') as any
    const laRow = state.db!.prepare('SELECT connection_token_hash FROM user_live_activity_destinations WHERE id = ?').get('la1') as any
    expect(pushRow.connection_token_hash).toBe(newHash)
    expect(laRow.connection_token_hash).toBe(newHash)
  })

  it('refreshes an expired cloud App token when forwarded by cloud relay and rejects type mismatch', async () => {
    const user = state.users.get(1)
    const nowSec = Math.floor(Date.now() / 1000)
    const expiredToken = signAppJwt(user, 'phone-cloud-1', 'cloud', 'test-jwt-secret-0123456789abcdef', (nowSec - 35 * 86400) * 1000, 30 * 86400)
    upsertAppConnection({
      deviceCode: 'phone-cloud-1',
      deviceName: 'iPhone 16',
      deviceBrand: 'Apple',
      deviceModel: 'iPhone 16',
      connectionType: 'cloud',
      userId: 1,
      cloudUserId: 42,
      token: expiredToken,
      tokenExpiresAt: nowSec - 5 * 86400,
      now: nowSec - 35 * 86400,
    })

    // LAN caller cannot refresh a cloud token
    const lanCtx = makeCtx({
      body: { token: expiredToken, device_code: 'phone-cloud-1', cloud_user_id: 42 },
      headers: { 'x-hermes-app-connection': 'lan' },
    })
    await appTokenRefresh(lanCtx)
    expect(lanCtx.status).toBe(403)
    expect(lanCtx.body.code).toBe('app_connection_type_mismatch')

    // Cloud relay loopback succeeds
    const cloudCtx = makeCtx({
      body: { token: expiredToken, device_code: 'phone-cloud-1', cloud_user_id: 42 },
      headers: { 'x-hermes-app-connection': 'cloud' },
      remoteAddress: '127.0.0.1',
    })
    await appTokenRefresh(cloudCtx)
    expect(cloudCtx.status).toBe(200)
    expect(cloudCtx.body.token).toBeTruthy()
    expect(cloudCtx.body.appConnection.connection_type).toBe('cloud')
    expect(cloudCtx.body.appConnection.cloud_user_id).toBe(42)
  })

  it('rejects refresh for revoked connections and keeps grace window bounded', async () => {
    const user = state.users.get(1)
    const nowSec = Math.floor(Date.now() / 1000)
    const token1 = signAppJwt(user, 'phone-grace', 'lan', 'test-jwt-secret-0123456789abcdef', nowSec * 1000, 30 * 86400)
    const conn = upsertAppConnection({
      deviceCode: 'phone-grace',
      deviceName: 'OnePlus',
      deviceBrand: 'OnePlus',
      deviceModel: '13',
      connectionType: 'lan',
      userId: 1,
      token: token1,
      tokenExpiresAt: nowSec + 30 * 86400,
      now: nowSec,
    })

    const token2 = signAppJwt(user, 'phone-grace', 'lan', 'test-jwt-secret-0123456789abcdef', (nowSec + 10) * 1000, 30 * 86400)
    refreshAppConnectionToken({
      deviceCode: 'phone-grace',
      connectionType: 'lan',
      userId: 1,
      currentToken: token1,
      newToken: token2,
      newTokenExpiresAt: nowSec + 10 + 30 * 86400,
      now: nowSec + 10,
    })

    // Previous token remains active within the 5-minute grace window
    expect(getAppConnectionTokenStatus('phone-grace', 'lan', token1, 1, nowSec + 60)).toBe('active')
    expect(isAppConnectionPushEnabled(token1, nowSec + 60)).toBe(true)
    // After grace window expires, previous token is invalid
    expect(
      getAppConnectionTokenStatus('phone-grace', 'lan', token1, 1, nowSec + 10 + APP_TOKEN_ROTATION_GRACE_SECONDS + 1),
    ).toBe('invalid')

    // Revoking immediately rejects both tokens and refuses refresh
    revokeAppConnection(conn.id, nowSec + 20)
    expect(getAppConnectionTokenStatus('phone-grace', 'lan', token2, 1, nowSec + 25)).toBe('revoked')

    const revokedCtx = makeCtx({
      body: { token: token2, device_code: 'phone-grace' },
      headers: { 'x-hermes-app-connection': 'lan' },
    })
    await appTokenRefresh(revokedCtx)
    expect(revokedCtx.status).toBe(403)
    expect(revokedCtx.body.code).toBe('app_connection_deleted')
  })
})
