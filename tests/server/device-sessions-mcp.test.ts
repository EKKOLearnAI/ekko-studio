import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { TaskPlanRuns } from '../../packages/server/src/modules/studio/services/task-plan-runs'

it('binds shared terminal clients to the same private chat across valid turns only', () => {
  const runs = new TaskPlanRuns(() => {}, () => {})
  const state = { isWorking: true, runId: 'first' }
  const begin = (regular = true) => runs.begin('chat', 'work', () => state, undefined, regular, 7)
  const first = begin()
  expect(runs.sessionForContext(first, 'work', 7)).toBe('chat')
  expect(() => runs.sessionForContext(first, 'work', 9)).toThrow()
  expect(() => runs.sessionForContext(first, 'other', 7)).toThrow()
  state.runId = 'second'
  expect(() => runs.sessionForContext(first, 'work', 7)).toThrow()
  const second = begin()
  expect(runs.sessionForContext(second, 'work', 7)).toBe('chat')
  state.isWorking = false
  expect(() => runs.sessionForContext(second, 'work', 7)).toThrow()
  state.isWorking = true
  expect(() => runs.sessionForContext(begin(false), 'work', 7)).toThrow()
})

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
    const {requireUserJwt, resolveUserProfile, issueModelRunJwt} = require(root+'middleware/auth')
    const {setChatRunServer} = require(root+'public/chat-run')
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
      let shared
      async function issue(role) {
        const user = createUser({username:role, password:'fixture', role, profiles:['work']})
        if (role === 'super_admin') {
          shared = await issueModelRunJwt(user)
          setChatRunServer({deviceTerminalSession: (context, profile, requester) =>
            context === 'active' && profile === 'work' && requester === user.id ? 'shared-chat' : undefined})
        }
        return runMcpCredentials.issue({sessionId:role, userId:user.id, profile:'work', contextId:role, agentId:'codex', isActive:()=>true})
      }
      process.send({url:'http://127.0.0.1:'+server.address().port, owner:await issue('super_admin'), limited:await issue('admin'), shared})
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
    const result = query.action === 'terminal_exec' ? { output: 'hello', exit_code: 0 }
      : query.action === 'terminal_open' ? { terminal_id: 'fixture' }
      : query.action === 'terminal_close' ? { closed: true }
      : query.action === 'list' ? { count: 1, devices: [{ device_id }] }
      : query.action === 'sessions' ? { sessions: [{ session_id }] }
      : { device_id, session_id, messages, profile: 'remote', title: 'Original', message_count: messages.length }
    app.send({ type: 'studio-device-result', id, result })
  })
  function client(file: string, token = '') {
    const child = spawn(process.execPath, ['bin/ekko-studio-mcp.mjs', 'devices'], {
      env: { ...env, HERMES_WEB_UI_PROFILE: 'work', HERMES_WEB_UI_URL: ready.url, HERMES_WEB_UI_RUN_TOKEN_FILE: file, HERMES_WEB_UI_TOKEN: token },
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
  expect((await call()).tools.map((t: any) => t.name)).toEqual(['list', 'sessions_list', 'session_get', 'session_import', 'terminal_open', 'terminal_exec', 'terminal_close'].map(n => 'ekko_studio_devices_' + n))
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
  const before = queries.length
  expect(await limited('terminal_open', { device_id })).toMatchObject({ isError: true })
  expect(await call('terminal_exec', { device_id, command: 'pwd', scope: 'other' })).toMatchObject({ isError: true })
  expect(await call('terminal_exec', { device_id, command: ' ', timeout_ms: 1 })).toMatchObject({ isError: true })
  expect(queries).toHaveLength(before)
  expect(await call('terminal_open', { device_id })).toMatchObject({ terminal_id: 'fixture' })
  expect(await call('terminal_exec', { device_id, command: 'echo hello' })).toMatchObject({ output: 'hello', exit_code: 0 })
  expect(await call('terminal_close', { device_id })).toEqual({ closed: true })
  for (const request of queries.slice(before)) expect(JSON.parse(request.scope)).toEqual([request.userId, 'work', 'super_admin'])
  expect(queries[before + 1]).toMatchObject({ action: 'terminal_exec', device_id, command: 'echo hello', timeout_ms: 30000 })
  const shared = client('', ready.shared)
  expect(await shared('terminal_open', { device_id })).toMatchObject({ isError: true })
  expect(await shared('terminal_open', { device_id, context_id: 'expired' })).toMatchObject({ isError: true })
  expect(queries).toHaveLength(before + 3)
  expect(await shared('terminal_open', { device_id, context_id: 'active' })).toMatchObject({ terminal_id: 'fixture' })
  expect(JSON.parse(queries.at(-1).scope)).toEqual([queries[before].userId, 'work', 'shared-chat'])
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
