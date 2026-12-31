import { afterEach, beforeEach, expect, it } from 'vitest'
import { acceptance, acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture
beforeEach(async () => { f = await acceptanceFixture() })
afterEach(async () => { await f.close('Bot project isolation') })

async function projects() {
  const { createPersonProject } = await import('../../packages/server/src/modules/studio/repositories/person-projects')
  const { createPersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const alpha = createPersonProject(1, 'Website')
  const beta = createPersonProject(1, 'Mobile')
  const create = (title: string, project_id: string) => createPersonConversation(1, title, { workspace: f.workspace, project_id })
  const a = await create('Writer', alpha.id), a2 = await create('Reviewer', alpha.id), b = await create('Designer', beta.id)
  return { a, a2, b, alpha, beta, create }
}

it('allows the same Bot name in separate projects and unassigned, enforcing normalized names within each group', async () => {
  const { a, alpha, beta, create } = await projects()
  const { createPersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const { personSessionDirectory } = await import('../../packages/server/src/modules/studio/repositories/person-session-store')
  const mobile = await create('Writer', beta.id)
  const unassigned = await create('Writer', '')
  expect(new Set([a.id, mobile.id, unassigned.id]).size).toBe(3)
  for (const bot of [a, mobile, unassigned]) {
    expect(personSessionDirectory(1, bot.project_id).filter(s => s.title === 'Writer')).toEqual([{ id: bot.id, title: 'Writer' }])
  }
  const conflict = { status: 409, code: 'PERSON_BOT_NAME_EXISTS' }
  await expect(create('  ＷRITER  ', alpha.id)).rejects.toMatchObject(conflict)
  await expect(create('writer', beta.id)).rejects.toMatchObject(conflict)
  await expect(createPersonConversation(1, 'writer', { workspace: f.workspace })).rejects.toMatchObject(conflict)
  await expect(createPersonConversation(2, 'writer', { workspace: f.workspace })).resolves.toMatchObject({ project_id: null })
})

it('allows concurrent creates across projects but admits only one equivalent name per project', async () => {
  const { alpha, beta, create } = await projects()
  const results = await Promise.allSettled([
    create('Assistant', alpha.id), create('assistant', alpha.id), create('Assistant', beta.id),
  ])
  expect(results.filter(result => result.status === 'fulfilled').map(result => result.value.project_id)).toEqual([alpha.id, beta.id])
  expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'PERSON_BOT_NAME_EXISTS' } })
})

it('checks the current project on rename, excluding the Bot itself and preserving ownership', async () => {
  const { a, a2, b } = await projects()
  const { rename } = await import('../../packages/server/src/modules/studio/controllers/sessions')
  const { getSession } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  async function renameBot(id: string, title: string, userId = 1) {
    const ctx = { state: { user: { id: userId } }, params: { id }, request: { body: { title } }, set() {} }
    await rename(ctx)
    return ctx
  }
  await expect(renameBot(a.id, 'WRITER')).resolves.toMatchObject({ body: { ok: true } })
  await expect(renameBot(b.id, 'Writer')).resolves.toMatchObject({ body: { ok: true } })
  await expect(renameBot(a2.id, ' Ｗriter ')).resolves.toMatchObject({ status: 409, body: { code: 'PERSON_BOT_NAME_EXISTS' } })
  await expect(renameBot(a2.id, 'Writer', 2)).resolves.toMatchObject({ status: 404 })
  expect(getSession(a2.id)?.title).toBe('Reviewer')
  expect(getSession(b.id)?.title).toBe('Writer')
})

it('rejects conflicting moves but deletes a project without touching same-named Bots elsewhere', async () => {
  const { a, a2, alpha, beta, create } = await projects()
  const { movePersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const { deletePersonProject } = await import('../../packages/server/src/modules/studio/services/person/service')
  const { getSession } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const { listPersonProjects } = await import('../../packages/server/src/modules/studio/repositories/person-projects')
  const other = await create('writer', beta.id)
  const unassigned = await create('Ｗriter', '')
  const move = (project_id: string | null) => movePersonConversation(1, a.id, { expected_project_id: alpha.id, project_id })
  const conflict = expect.objectContaining({ status: 409, code: 'PERSON_BOT_NAME_EXISTS' })
  expect(() => move(beta.id)).toThrow(conflict)
  expect(() => move(null)).toThrow(conflict)
  await expect(deletePersonProject(2, alpha.id)).rejects.toMatchObject({ status: 404 })
  expect(listPersonProjects(1)).toContainEqual(alpha)
  for (const bot of [a, a2]) {
    expect(getSession(bot.id)).toMatchObject({ project_id: alpha.id, history_revision: bot.history_revision })
  }
  const { projectDelete } = await import('../../packages/server/src/modules/studio/controllers/person')
  const ctx: any = { state: { user: { id: 1 } }, params: { id: alpha.id }, request: {}, set() {} }
  await projectDelete(ctx)
  expect(ctx.status).toBe(409)
  expect(getSession(a.id)?.project_id).toBe(alpha.id)
  ctx.request.body = { delete_bots: true }
  await projectDelete(ctx)
  expect(ctx.body).toEqual({ deleted: true, id: alpha.id, deleted_session_ids: [a.id, a2.id].sort(), deleted_tasks: 0 })
  expect(getSession(a.id)).toBeNull()
  expect(getSession(a2.id)).toBeNull()
  expect(getSession(other.id)?.project_id).toBe(beta.id)
  expect(getSession(unassigned.id)?.project_id).toBeNull()
  await expect(deletePersonProject(1, alpha.id)).rejects.toMatchObject({ status: 404 })
})

it('binds owned projects at creation and leaves existing Bots and memory in the unclassified group', async () => {
  // Reopen an existing installation with an old Bot and its transcript, before project storage existed.
  const { addMessage } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const oldMessageId = addMessage({ session_id: 'person-main-1', role: 'user', content: 'Original Bot conversation' })
  f.db.exec('ALTER TABLE sessions DROP COLUMN project_id; DROP TABLE person_projects')
  await f.reopen()
  expect(f.db.prepare('SELECT content FROM messages WHERE id=?').get(oldMessageId)?.content).toBe('Original Bot conversation')
  const { a, a2, b, alpha, create } = await projects()
  const { createPersonProject, listPersonProjects } = await import('../../packages/server/src/modules/studio/repositories/person-projects')
  expect(a.project_name).toBe('Website')
  expect(createPersonProject(1, ' Website ')).toEqual(alpha)
  const foreign = createPersonProject(2, 'Website')
  expect(listPersonProjects(1)).not.toContainEqual(foreign)
  await expect(create('Foreign', foreign.id)).rejects.toMatchObject({ status: 404 })
  const { personConversations } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  expect(personConversations(1).sessions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a.id, project_name: 'Website' }),
    expect.objectContaining({ id: 'person-main-1', project_id: null, project_name: null }),
  ]))
  const { personMemory, personMemories, forgetPersonMemory, closePersonMemoryStores } = await import('../../packages/server/src/modules/studio/services/person/memory')
  const m = personMemory(1, a.id)
  const secret = 'Website launches in May'
  const evidence = await m.service.captureMessages(m.identity, [{ role: 'user', content: secret }])
  const write = await m.service.create({ kind: 'project_context', itemKey: 'launch', node: { title: 'Launch', content: secret, valueJson: { month: 'May' }, sourceMessageIds: evidence }, identity: m.identity, explicitUserIntent: true, reason: 'User request' })
  expect(write.accepted).toBe(true)
  expect(await personMemories(1, a2.id)).toEqual(expect.arrayContaining([expect.objectContaining({ content: secret })]))
  for (const id of [b.id, 'person-main-1']) {
    expect(await personMemories(1, id)).toEqual([])
    await expect(forgetPersonMemory(1, write.nodeId!, 1, id)).rejects.toThrow()
  }
  const legacy = personMemory(1, 'person-main-1')
  const legacyEvidence = await legacy.service.captureMessages(legacy.identity, [{ role: 'user', content: 'Use the old shared notes' }])
  const oldWrite = await legacy.service.create({ kind: 'project_context', itemKey: 'old-notes',
    node: { title: 'Old notes', content: 'Use the old shared notes', valueJson: { source: 'archive' }, sourceMessageIds: legacyEvidence },
    identity: legacy.identity, explicitUserIntent: true, reason: 'User request' })
  expect(oldWrite.accepted).toBe(true)
  const uncategorized = await create('New unclassified Bot', '')
  expect(uncategorized.project_id).toBeNull()
  closePersonMemoryStores()
  await f.reopen()
  expect((await personMemories(1, uncategorized.id)).map(node => node.id)).toEqual([oldWrite.nodeId])
  expect((await personMemories(1, a.id)).map(node => node.id)).toEqual([write.nodeId])
})

it('scopes prompt roles, indexed history, exact IDs, task queries and collaborative dispatch to the same project', async () => {
  const { a, a2, b } = await projects()
  const { addMessage } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const { personSessionDirectory } = await import('../../packages/server/src/modules/studio/repositories/person-session-store')
  const { openPersonContextStore } = await import('../../packages/server/src/modules/studio/repositories/person-context-store')
  const { personTools } = await import('../../packages/server/src/modules/studio/services/person/tools')
  const { createPersonFlow } = await import('../../packages/server/src/modules/studio/services/person/stage-flows')
  const mid = addMessage({ session_id: a.id, role: 'user', content: 'peculiar turnip' })
  expect(personSessionDirectory(1, a.project_id!).map(s => s.id).sort()).toEqual([a.id,a2.id].sort())
  expect(openPersonContextStore(1,a2.id).search('turnip').evidence[0]?.id).toBe(mid)
  expect(openPersonContextStore(1,b.id).search('turnip').evidence).toEqual([])
  expect(openPersonContextStore(1,b.id).read(mid)).toBeUndefined()
  const { task } = await f.tasks.applyPersonTask(1, { action:'create', title:'Internal launch', goal:'Finish launch', start:false, session_id:a.id, agent_id:'reviewer', idempotency_key:'project-test' })
  const query = (session: string, name: string, args: Record<string,unknown>) => personTools(1,'main',undefined,session).find(t => t.name === name)!.execute(args)
  expect(await query(a2.id,'bot_tasks_query',{})).toMatchObject({ tasks: [expect.objectContaining({id:task.id})] })
  expect(await query(b.id,'bot_tasks_query',{})).toMatchObject({ tasks: [] })
  expect(await query(b.id,'bot_tasks_query',{task_id:task.id})).toMatchObject({ok:false})
  expect(await query(b.id,'bot_sessions_query',{})).toMatchObject({sessions:[expect.objectContaining({session_id:b.id})]})
  const schedule = { action: 'create', mode: 'assistant', kind: 'once', timezone: 'UTC', title: 'Launch reminder',
    goal: 'Review launch', expression: new Date(Date.now() + 86400000).toISOString(), idempotency_key: 'launch-schedule' }
  const created = await query(a.id, 'bot_schedule_apply', schedule)
  expect(await query(a2.id, 'bot_schedules_query', {})).toEqual([expect.objectContaining({ id: created.id })])
  expect(await query(b.id, 'bot_schedules_query', {})).toEqual([])
  await expect(query(b.id, 'bot_schedule_apply', { action: 'delete', schedule_id: created.id, expected_revision: 1, idempotency_key: 'delete-foreign' })).rejects.toMatchObject({ status: 404 })
  expect(() => createPersonFlow(1,{session_id:a.id,title:'Review',goal:'Review',stages:[{session_id:b.id,goal:'Inspect',return_expectation:'Report'}],idempotency_key:'cross-project'})).toThrow(/project/i)
})

it('moves the same Bot, tasks and searchable history while retaining project memories and checking concurrent moves', async () => {
  const { a, a2, b, alpha, beta } = await projects()
  const { movePersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const { openPersonContextStore } = await import('../../packages/server/src/modules/studio/repositories/person-context-store')
  const { listPersonTasks } = await import('../../packages/server/src/modules/studio/repositories/person-store')
  const { personMemory } = await import('../../packages/server/src/modules/studio/services/person/memory')
  const { addMessage } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const { createPersonProject } = await import('../../packages/server/src/modules/studio/repositories/person-projects')
  const { task } = await f.tasks.applyPersonTask(1, { action: 'create', title: 'Move me', goal: 'Keep the same task',
    session_id: a.id, start: false, agent_id: 'reviewer', idempotency_key: 'move-project' })
  const messageId = addMessage({ session_id: a.id, role: 'user', content: 'marigolds' })
  const oldContext = openPersonContextStore(1, a2.id)
  expect(oldContext.search('marigolds').evidence[0]?.id).toBe(messageId)
  const move = (from: string | null, to: string | null) => movePersonConversation(1, a.id, { expected_project_id: from, project_id: to })
  expect(() => movePersonConversation(1, a.id, { expected_project_id: alpha.id })).toThrow()
  expect(() => move(alpha.id, createPersonProject(2, 'Other').id)).toThrow(/not found/i)
  expect(() => movePersonConversation(2, a.id, { expected_project_id: alpha.id, project_id: null })).toThrow(/not found/i)
  expect(move(alpha.id, beta.id)).toMatchObject({ id: a.id, project_id: beta.id, project_name: beta.name })
  expect(move(alpha.id, beta.id).id).toBe(a.id)
  expect(() => move(alpha.id, null)).toThrow(/changed/i)
  expect(() => oldContext.search('marigolds')).toThrow(/changed/i)
  expect(openPersonContextStore(1, a2.id).read(messageId)).toBeUndefined()
  expect(openPersonContextStore(1, b.id).search('marigolds').evidence[0]?.id).toBe(messageId)
  expect(personMemory(1, a.id).service).toBe(personMemory(1, b.id).service)
  expect(personMemory(1, a.id).service).not.toBe(personMemory(1, a2.id).service)
  expect(listPersonTasks(1, '', 0, { projectId: beta.id })).toEqual([expect.objectContaining({ id: task.id, session_id: a.id, workspace: task.workspace })])
  expect(listPersonTasks(1, '', 0, { projectId: alpha.id })).toEqual([])
  expect(move(beta.id, null).project_id).toBeNull()
})

it('keeps active collaboration together and rechecks project membership before resuming a stopped flow', async () => {
  const { a, a2, alpha, beta } = await projects()
  const { movePersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const { createPersonFlow, controlPersonFlow } = await import('../../packages/server/src/modules/studio/services/person/stage-flows')
  const flow = createPersonFlow(1, { session_id: a.id, title: 'Review', goal: 'Review',
    stages: [{session_id: a2.id, goal: 'Inspect', return_expectation: 'Report'}], idempotency_key: 'move-active' })
  const move = () => movePersonConversation(1, a2.id, { expected_project_id: alpha.id, project_id: beta.id })
  expect(move).toThrow(/active Bot work/)
  const stopped = await controlPersonFlow(1, { action: 'stop', flow_id: flow.id, expected_revision: flow.revision, idempotency_key: 'stop-move' })
  move()
  const { personFlowTools } = await import('../../packages/server/src/modules/studio/services/person/stage-tools')
  const query = personFlowTools(1, a2.id).find(tool => tool.name === 'bot_flows_query')!
  expect(await query.execute({})).toMatchObject({ flows: [] })
  await expect(controlPersonFlow(1, { action: 'resume', flow_id: flow.id, expected_revision: stopped.revision, idempotency_key: 'resume-move' })).rejects.toThrow(/project/i)
})

it('protects a designated reviewer before its verification task has been created', async () => {
  const { a, a2, alpha, beta } = await projects()
  const { movePersonConversation } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  await f.create({ session_id: a.id, acceptance: { ...acceptance, reviewer_session_id: a2.id } })
  expect(() => movePersonConversation(1, a2.id, { expected_project_id: alpha.id, project_id: beta.id })).toThrow(/active Bot work/)
})

it('rolls back the entire project on failure and removes worker history, schedules and receipts on retry', async () => {
  const { existsSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { a, a2, b, alpha } = await projects()
  const { deletePersonProject } = await import('../../packages/server/src/modules/studio/services/person/service')
  const { addMessage, getSession } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  const { personMemory } = await import('../../packages/server/src/modules/studio/services/person/memory')
  const memory = personMemory(1, a.id)
  const otherMemory = personMemory(1, b.id)
  const unassignedMemory = personMemory(1)
  const file = join(f.workspace, 'keep.txt')
  writeFileSync(file, 'user workspace')
  const { task, execution } = await f.create({ session_id: a.id, idempotency_key: 'remove-worker' })
  const other = await f.create({ session_id: b.id, start: false, idempotency_key: 'keep-worker' })
  const schedule = f.schedules.applyPersonSchedule(1, { action: 'create', session_id: a2.id, mode: 'assistant',
    title: 'Project reminder', goal: 'Review', kind: 'once', expression: new Date(Date.now() + 86400000).toISOString(),
    timezone: 'UTC', idempotency_key: 'remove-reminder' })
  await expect(deletePersonProject(1, alpha.id)).rejects.toMatchObject({ status: 409 })
  await f.run(task.id)
  await f.runner.tickPersonWork()
  await f.reportDelivery(execution.id)
  addMessage({ session_id: execution.session_id, role: 'user', content: 'private worker history' })
  f.db.exec("CREATE TRIGGER fail_project_delete BEFORE DELETE ON person_projects BEGIN SELECT RAISE(ABORT,'simulated failure'); END")
  await expect(deletePersonProject(1, alpha.id)).rejects.toThrow('simulated failure')
  expect(personMemory(1, a.id).service).toBe(memory.service)
  expect(f.get(task.id).title).toBe(task.title)
  expect(getSession(a2.id)?.project_id).toBe(alpha.id)
  expect(getSession(execution.session_id)).not.toBeNull()
  expect(f.db.prepare('SELECT id FROM person_schedules WHERE id=?').get(schedule.id)).toBeDefined()
  f.db.exec('DROP TRIGGER fail_project_delete')

  expect(await deletePersonProject(1, alpha.id)).toMatchObject({ deleted_tasks: 1 })
  expect(personMemory(1, b.id).service).toBe(otherMemory.service)
  expect(personMemory(1).service).toBe(unassignedMemory.service)
  expect(existsSync(file)).toBe(true)
  await f.reopen()
  expect(f.get(other.task.id).session_id).toBe(b.id)
  expect(() => f.get(task.id)).toThrow()
  for (const id of [a.id, a2.id, execution.session_id]) {
    expect(getSession(id)).toBeNull()
    for (const table of ['messages', 'person_conversation_settings', 'person_schedules', 'person_task_returns']) {
      expect(f.db.prepare(`SELECT 1 FROM ${table} WHERE session_id=?`).get(id), table).toBeUndefined()
    }
  }
  for (const table of ['person_events', 'person_executions', 'person_deliveries']) {
    expect(f.db.prepare(`SELECT 1 FROM ${table}`).get(), table).toBeUndefined()
  }
  expect(f.db.prepare('SELECT operation_key FROM person_operations').all()).toEqual([{ operation_key: 'task:keep-worker' }])
})

it('blocks active work, then removes project Bots, collaboration history and shared memory together', async () => {
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { a, a2, b, alpha, beta } = await projects()
  const { listPersonProjects } = await import('../../packages/server/src/modules/studio/repositories/person-projects')
  const { addPersonProject, updatePersonProject, deletePersonProject } = await import('../../packages/server/src/modules/studio/services/person/service')
  const { personConversations } = await import('../../packages/server/src/modules/studio/services/person/conversations')
  const { personMemory, personMemories } = await import('../../packages/server/src/modules/studio/services/person/memory')
  const { createPersonFlow, controlPersonFlow } = await import('../../packages/server/src/modules/studio/services/person/stage-flows')

  const empty = addPersonProject(1, 'Scratch')
  expect(personConversations(1).projects).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: empty.id, name: 'Scratch' }),
  ]))

  const renamed = updatePersonProject(1, alpha.id, 'Portal')
  expect(renamed).toEqual({ id: alpha.id, name: 'Portal' })
  expect(personConversations(1).sessions.find(s => s.id === a.id)?.project_name).toBe('Portal')
  expect(() => updatePersonProject(1, alpha.id, 'mobile')).toThrow(/already exists/i)
  expect(() => updatePersonProject(2, alpha.id, 'Foreign')).toThrow(/not found/i)

  const m = personMemory(1, a.id)
  const evidence = await m.service.captureMessages(m.identity, [{ role: 'user', content: 'Portal secret note' }])
  const written = await m.service.create({
    kind: 'project_context', itemKey: 'portal-secret',
    node: { title: 'Secret', content: 'Portal secret note', valueJson: { key: 'portal' }, sourceMessageIds: evidence },
    identity: m.identity, explicitUserIntent: true, reason: 'User request',
  })
  expect(written.accepted).toBe(true)
  const { getWebUiHome } = await import('../../packages/server/src/modules/studio/public/config')
  const alphaMemoryDir = join(getWebUiHome(), 'person', '1', 'projects', alpha.id)
  expect(existsSync(join(alphaMemoryDir, 'memory.db'))).toBe(true)

  const flow = createPersonFlow(1, {
    session_id: a.id, title: 'Review', goal: 'Review',
    stages: [{ session_id: a2.id, goal: 'Inspect', return_expectation: 'Report' }],
    idempotency_key: 'delete-project-active-flow',
  })
  await expect(deletePersonProject(1, alpha.id)).rejects.toThrow(/active Bot work/i)
  expect(listPersonProjects(1)).toEqual(expect.arrayContaining([expect.objectContaining({ id: alpha.id })]))
  expect(await personMemories(1, a2.id)).toContainEqual(expect.objectContaining({ content: 'Portal secret note' }))

  await controlPersonFlow(1, { action: 'stop', flow_id: flow.id, expected_revision: flow.revision, idempotency_key: 'stop-before-delete-project' })
  expect(await deletePersonProject(1, alpha.id)).toEqual({ deleted: true, id: alpha.id, deleted_session_ids: [a.id, a2.id].sort(), deleted_tasks: 0 })
  expect(listPersonProjects(1).some(p => p.id === alpha.id)).toBe(false)
  expect(existsSync(alphaMemoryDir)).toBe(false)
  const after = personConversations(1)
  expect(after.sessions.map(s => s.id)).not.toContain(a.id)
  expect(after.sessions.map(s => s.id)).not.toContain(a2.id)
  expect(after.sessions.find(s => s.id === b.id)?.project_id).toBe(beta.id)
  await expect(personMemories(1, a.id)).rejects.toMatchObject({ status: 404 })
  for (const table of ['person_flows', 'person_stages', 'person_stage_deliveries', 'person_flow_runs', 'person_operations']) {
    expect(f.db.prepare(`SELECT 1 FROM ${table}`).get(), table).toBeUndefined()
  }

  expect(await deletePersonProject(1, empty.id)).toEqual({ deleted: true, id: empty.id, deleted_session_ids: [], deleted_tasks: 0 })
  expect(listPersonProjects(1).some(p => p.id === empty.id)).toBe(false)
})
