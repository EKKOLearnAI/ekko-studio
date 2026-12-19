import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'

// Real stdio client, authenticated Koa route, desktop child IPC and SQLite.
// Only the Electron parent and its remote device are simulated here.
it('previews recent turns but imports a complete, separate local session through the devices MCP', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'studio-devices-mcp-'))
  const env = { ...process.env, NODE_ENV: 'test', HERMES_WEB_UI_HOME: home, HERMES_WEB_UI_TEST_DB_DIR: home,
    HERMES_HOME: join(home, 'hermes'), HERMES_DESKTOP: 'true', AUTH_JWT_SECRET: 'fixture',
    TS_NODE_PROJECT: 'packages/server/tsconfig.json', TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_COMPILER_OPTIONS: '{"rootDir":"."}' }
  const app = spawn(process.execPath, ['-r', 'ts-node/register', '-e', `
    const Koa = require('koa')
    const {bodyParser} = require('@koa/bodyparser')
    const root = './packages/server/src/modules/studio/'
    require(root+'infrastructure/database/schemas').initAllHermesTables()
    const {createUser} = require(root+'repositories/users-store')
    const {requireUserJwt, resolveUserProfile} = require(root+'middleware/auth')
    const {deviceSessionRoutes} = require(root+'routes/device-sessions')
    const {runMcpCredentials} = require(root+'services/auth/run-mcp-credentials')
    process.on('message', event => {
      if (event.type !== 'continue') return
      const {addMessage} = require(root+'repositories/session-store')
      const {buildDbHistory} = require(root+'services/chat-run/context-history')
      addMessage({ session_id: event.id, role:'user', content:'Continue this conversation' })
      process.send({history:buildDbHistory(event.id, {excludeLastUser:true})})
    })
    const app = new Koa().use(bodyParser()).use(requireUserJwt).use(resolveUserProfile).use(deviceSessionRoutes.routes())
    const server = app.listen(0, '127.0.0.1', async () => {
      async function issue(role) {
        const user = createUser({username:role, password:'fixture', role, profiles:['work']})
        return runMcpCredentials.issue({sessionId:role, userId:user.id, profile:'work', contextId:role, agentId:'codex', isActive:()=>true})
      }
      process.send({url:'http://127.0.0.1:'+server.address().port, owner:await issue('super_admin'), limited:await issue('admin')})
    })
  `], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  let stderr = ''
  app.stderr!.on('data', data => { stderr += data })
  onTestFinished(async () => { app.kill(); await rm(home, { recursive: true, force: true }) })
  const [ready] = await Promise.race([once(app, 'message'), once(app, 'exit').then(() => { throw new Error(stderr) })])
  const db = new DatabaseSync(join(home, 'hermes-web-ui.db'))
  onTestFinished(() => db.close())
  const messages = ['one', 'two', 'three', 'four'].map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content, timestamp: 10 + i }))
  const queries: any[] = []
  const device_id = 'manual:one'
  const session_id = 'remote-id'
  app.on('message', (event: any) => {
    if (event.type !== 'studio-device-query') return
    const { id, query } = event
    queries.push(query)
    const result = query.action === 'list' ? { count: 1, devices: [{ device_id }] }
      : query.action === 'sessions' ? { sessions: [{ session_id }] }
      : { device_id, session_id, messages, profile: 'remote', title: 'Original', message_count: messages.length }
    app.send({ type: 'studio-device-result', id, result })
  })
  function client(file: string) {
    const child = spawn(process.execPath, ['bin/ekko-studio-mcp.mjs', 'devices'], {
      env: { ...env, HERMES_WEB_UI_PROFILE: 'work', HERMES_WEB_UI_URL: ready.url, HERMES_WEB_UI_RUN_TOKEN_FILE: file },
    })
    const lines = createInterface({ input: child.stdout })
    onTestFinished(() => { lines.close(); child.kill() })
    let id = 0
    return async (name?: string, args = {}) => {
      const line = once(lines, 'line')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: name ? 'tools/call' : 'tools/list',
        params: name ? { name: 'ekko_studio_devices_' + name, arguments: args } : {} }) + '\n')
      const { result } = JSON.parse((await line)[0])
      return !name || result.isError ? result : JSON.parse(result.content[0].text)
    }
  }
  const call = client(ready.owner)
  const limited = client(ready.limited)
  const args = { device_id, session_id }
  expect((await call()).tools.map((t: any) => t.name)).toEqual(['list', 'sessions_list', 'session_get', 'session_import'].map(n => 'ekko_studio_devices_' + n))
  expect(await limited('list')).toMatchObject({ isError: true })
  expect(await call('list', { url: 'https://untrusted.invalid' })).toMatchObject({ isError: true })
  expect(await call('session_get', { ...args, session_id: '../other' })).toMatchObject({ isError: true })
  expect(queries).toHaveLength(0)
  expect(await call('list')).toMatchObject({ count: 1 })
  expect(await call('sessions_list', { device_id, remote_profile: 'remote' })).toEqual({ sessions: [{ session_id }] })
  expect(queries[1]).toMatchObject({ action: 'sessions', remote_profile: 'remote', limit: 50, offset: 0 })
  expect(await call('session_get', { ...args, turns: 1 })).toMatchObject({ messages: messages.slice(2), total: 4 })
  expect(await call('session_import', { ...args, turns: 1 })).toMatchObject({ isError: true })
  const imported = await call('session_import', args)
  expect(imported).toMatchObject({ profile: 'work', message_count: 4, remote_session_id: session_id })
  expect(imported.session_id).not.toBe(session_id)
  expect(queries.slice(-2)).toEqual(Array(2).fill({ action: 'context', device_id, remote_session_id: session_id }))
  expect(db.prepare('SELECT id, profile, title, source, agent_session_id, workspace, message_count FROM sessions').all()).toEqual([
    { id: imported.session_id, profile: 'work', title: 'Original', source: 'builtin_agent', agent_session_id: '', workspace: null, message_count: 4 },
  ])
  expect(db.prepare('SELECT role, content, timestamp FROM messages ORDER BY id').all()).toEqual(messages)
  db.exec("CREATE TRIGGER fail_copy BEFORE INSERT ON messages WHEN NEW.content='two' BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  expect(await call('session_import', args)).toMatchObject({ isError: true })
  expect(db.prepare('SELECT id FROM sessions').all()).toEqual([{ id: imported.session_id }])
  expect(db.prepare('SELECT id FROM messages').all()).toHaveLength(4)
  const replay = once(app, 'message')
  app.send({ type: 'continue', id: imported.session_id })
  expect((await replay)[0].history).toEqual(messages.map(({ role, content }) => ({ role, content })))
}, 30000)
