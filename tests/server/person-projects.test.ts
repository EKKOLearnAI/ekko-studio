import { afterEach, beforeEach, expect, it } from 'vitest'
import { acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'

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
