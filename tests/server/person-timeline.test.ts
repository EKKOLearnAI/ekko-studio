import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { acceptanceFixture,type AcceptanceFixture } from './fixtures/person-acceptance'

let f: AcceptanceFixture
let conversation: typeof import('../../packages/server/src/modules/studio/services/person/flow-conversation')
let sessions: typeof import('../../packages/server/src/modules/studio/repositories/session-store')
let flows: typeof import('../../packages/server/src/modules/studio/services/person/stage-flows')
const creator='person-main-1',peer='person-main-peer'
beforeEach(async () => {
  f=await acceptanceFixture()
  conversation=await import('../../packages/server/src/modules/studio/services/person/flow-conversation')
  sessions=await import('../../packages/server/src/modules/studio/repositories/session-store')
  flows=await import('../../packages/server/src/modules/studio/services/person/stage-flows')
  sessions.createSession({id:peer,studio_user_id:1,title:'Peer',source:'builtin_agent',agent:'ekko-agent',agent_preset:'person',workspace:f.workspace})
})
afterEach(async () => {await f.close('person-timeline')})
async function card(timestamp: number) {
  const flow=flows.createPersonFlow(1,{session_id:creator,title:`Card ${timestamp}`,goal:'Private full goal',idempotency_key:randomUUID(),
    stages:[{session_id:peer,goal:'Private stage goal',return_expectation:'Report'}]})
  await flows.controlPersonFlow(1,{action:'stop',flow_id:flow.id,expected_revision:flow.revision,idempotency_key:randomUUID()})
  f.db.prepare('UPDATE person_flows SET timeline_at=? WHERE id=?').run(timestamp,flow.id)
  return flow.id
}
function message(timestamp: number,role='assistant') {
  return String(sessions.addMessage({session_id:creator,role,content:role==='tool'?'Hidden tool':'Reply',timestamp:timestamp/1000}))
}
const page=(before?:string,limit=150) => conversation.personConversationTimeline(1,creator,{before,limit})

it('pages more than fifty cards with messages under one limit without losing old cards',async () => {
  const expected:string[]=[]
  for(let index=0;index<61;index++) {
    expected.push('flow:'+await card(index*2000+1000))
    expected.push('message:'+message(index*2000+1500))
  }
  const seen:string[]=[]
  let before:string|undefined
  do {
    const result=page(before,17)
    expect(result.messages.length+result.personFlows.cards.length).toBeLessThanOrEqual(17)
    seen.unshift(...result.personFlows.timeline.items.map(item=>item.kind+':'+item.id))
    before=result.personFlows.timeline.before || undefined
  } while(before)
  expect(seen).toEqual(expected)
  expect(new Set(seen).size).toBe(122)
  expect(JSON.stringify(page().personFlows.cards)).not.toContain('Private')
  expect(f.runtime.execute).not.toHaveBeenCalled()
})

it('advances through card-only and hidden-message pages even when the visible message list is empty',async () => {
  for(let index=0;index<6;index++) await card(index*1000)
  const first=page(undefined,2)
  expect(first.messages).toHaveLength(0)
  expect(first.personFlows.cards).toHaveLength(2)
  expect(first.personFlows.timeline.has_more).toBe(true)
  message(10000,'tool')
  const hidden=page(undefined,1)
  expect(hidden.personFlows.timeline.items).toHaveLength(1)
  expect(hidden.personFlows.timeline.before).toBeTruthy()
  expect(page(hidden.personFlows.timeline.before!,1).personFlows.cards).toHaveLength(1)
})

it('uses stable tie breakers and card positions while newer rows arrive or settled flow metadata changes',async () => {
  const ids=await Promise.all(Array.from({length:4},()=>card(2000)))
  const messageIds=Array.from({length:4},()=>message(2000))
  const first=page(undefined,3)
  const cursor=first.personFlows.timeline.before!
  f.db.prepare('UPDATE person_flows SET updated_at=?,revision=revision+1 WHERE id=?').run(999999,ids[0])
  expect(f.db.prepare('SELECT timeline_at FROM person_flows WHERE id=?').get(ids[0])!.timeline_at).toBe(2000)
  await card(5000);message(6000)
  const rest=page(cursor,150)
  const seen=[...rest.personFlows.timeline.items,...first.personFlows.timeline.items]
  expect(seen).toHaveLength(8)
  expect(new Set(seen.map(item=>item.kind+item.id)).size).toBe(8)
  expect(seen.filter(item=>item.kind==='message').map(item=>item.id)).toEqual(messageIds)
  expect(seen.filter(item=>item.kind==='flow').map(item=>item.id)).toEqual(ids.sort())
})

it('resets a stale cursor after clearing history and enforces account and input boundaries',async () => {
  await card(1000);message(2000);message(3000)
  const before=page(undefined,1).personFlows.timeline.before!
  const history=await import('../../packages/server/src/modules/studio/repositories/person-history-store')
  history.clearPersonHistory(1,creator,0)
  const fresh=message(Date.now()+1000)
  const result=page(before,10)
  expect(result.personFlows.timeline.reset).toBe(true)
  expect(result.personFlows.timeline.items.map(item=>item.id)).toEqual([fresh])
  expect(result.personFlows.cards).toEqual([])
  expect(()=>conversation.personConversationTimeline(2,creator)).toThrow('Person conversation not found')
  expect(()=>page('invalid')).toThrow('Invalid timeline cursor')
  for(const limit of [0,151,1.5]) expect(()=>page(undefined,limit)).toThrow('Invalid timeline limit')
})

it('keeps the raw offset protocol for released clients and limits a Studio page to 150 combined items',async () => {
  for(let index=0;index<151;index++) message(index*1000)
  await card(500)
  expect(page().personFlows.timeline.items).toHaveLength(150)
  expect(page().hasMoreBefore).toBe(true)
  expect(sessions.getSessionDetailPaginated(creator,150,150)!.messages).toHaveLength(1)
  expect(conversation.personConversationFlows(1,creator)).not.toHaveProperty('timeline')
})

it('conditionally caches App messages, cards and cursor as one projected snapshot',async () => {
  const {buildAppResumeMessagePage}=await import('../../packages/server/src/modules/studio/services/chat-run/resume-payload')
  const {personDisplayPage}=await import('../../packages/server/src/modules/studio/services/chat-run/person-display')
  const id=await card(1000)
  for(let index=0;index<151;index++) message(index*1000+500)
  const snapshot=()=>personDisplayPage(creator,page())
  const first=buildAppResumeMessagePage(snapshot(),'')
  expect(first.personFlows!.timeline.items).toHaveLength(150)
  expect(first.messages!.length+first.personFlows!.cards.length).toBe(150)
  const hit=buildAppResumeMessagePage(snapshot(),first.id)
  expect(hit).toMatchObject({id:first.id,messagesCached:true,hasMoreBefore:true})
  expect(hit).not.toHaveProperty('messages')
  expect(hit).not.toHaveProperty('personFlows')
  f.db.prepare('UPDATE person_flows SET title=?,revision=revision+1 WHERE id=?').run('Changed card',id)
  const changed=buildAppResumeMessagePage(snapshot(),first.id)
  expect(changed.id).not.toBe(first.id)
  expect(changed.messagesCached).toBe(false)
  expect(changed.personFlows!.flows.find(flow=>flow.id===id)!.title).toBe('Changed card')
})

it('invalidates App conditional snapshots when history is cleared, including card-only pages',async () => {
  const {buildAppResumeMessagePage}=await import('../../packages/server/src/modules/studio/services/chat-run/resume-payload')
  await card(1000)
  const first=buildAppResumeMessagePage(page(),'')
  expect(first.messages).toEqual([])
  expect(first.personFlows!.cards).toHaveLength(1)
  const history=await import('../../packages/server/src/modules/studio/repositories/person-history-store')
  history.clearPersonHistory(1,creator,0)
  const fresh=buildAppResumeMessagePage(page(),first.id)
  expect(fresh.messagesCached).toBe(false)
  expect(fresh.personFlows!.timeline.history_revision).toBe(1)
  expect(fresh.personFlows!.cards).toEqual([])
})

it('generates one title asynchronously with the owning Bot and replaces the same card in place', async () => {
  const { createManualTask } = await import('../../packages/server/src/modules/studio/services/person/task-input')
  const { onPersonUpdated } = await import('../../packages/server/src/modules/studio/repositories/person-updates')
  const body = { session_id: creator, agent_id: 'reviewer', idempotency_key: randomUUID(), input: [
    { type: 'text', text: '帮我看看登录页面\n验证码老是超时' },
    { type: 'file', name: '截图.png', path: '/private/example.png', context: 'private content' },
  ] }
  const current = f.store.personSettings(1,creator)
  const { selection } = await import('./fixtures/person-acceptance')
  f.store.savePersonSettings(1,{ ...current.settings,model:selection },current.revision,undefined,creator)
  // An unavailable global default cannot interfere with the owning Bot's explicit model.
  vi.mocked(f.runtime.modelConfig).mockResolvedValue({ default:'',default_provider:'',groups:[] })
  const model = vi.mocked(f.runtime.model)
  let resolve!: (title: string) => void
  model.mockImplementation(async input => {
    input.beforeRequest!()
    return new Promise<string>(done => { resolve = done })
  })
  const [{ task, card: first }, replay] = await Promise.all([createManualTask(1,body), createManualTask(1,body)])
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
  expect(model).toHaveBeenCalledTimes(1)
  expect(model.mock.calls[0][0]).toMatchObject({ purpose: 'task_title', selection, tools: [], maxSteps: 1,
    messages: [{ role: 'user', content: '帮我看看登录页面\n验证码老是超时\n截图.png' }] })
  expect(replay.card).toEqual(first)
  expect(first.task?.title).toBe('帮我看看登录页面')
  expect(first.task).toMatchObject({ agent: 'ekko', state: 'queued', summary: '帮我看看登录页面\n验证码老是超时\n截图.png' })
  expect(JSON.stringify(first)).not.toContain('/private/')
  expect(first.task).not.toHaveProperty('selection_json')
  expect(page().personFlows.timeline.items).toEqual([first])
  expect(page().messages).toEqual([])
  expect(conversation.personConversationTimeline(1,peer).personFlows.timeline.items).toEqual([])
  const updated = vi.fn()
  const off = onPersonUpdated(updated)
  try {
    resolve('修复登录验证码超时')
    await vi.waitFor(() => expect(updated).toHaveBeenCalledWith(1))
    const expected = { ...first, task: { ...first.task, title: '修复登录验证码超时' } }
    expect(page().personFlows.timeline.items).toEqual([expected])
    expect(conversation.personConversationFlows(1,creator)!.card_updates).toEqual([expected])
    expect(f.get(task.id)).toMatchObject({ revision: task.revision, requirements_revision: task.requirements_revision, manual_control: 1 })
    // Simulate a pre-card database where only the creation receipt survives.
    f.db.exec('DROP INDEX idx_person_manual_cards; UPDATE session_tasks SET manual_created=0')
    await f.reopen()
    expect(page().personFlows.timeline.items).toEqual([expected])
    expect((await createManualTask(1,body)).card).toEqual(expected)
    expect(model).toHaveBeenCalledTimes(1)
    expect(f.runtime.deliver).not.toHaveBeenCalled()
  } finally { off() }
})

it.each(['timeout', 'renamed', 'invalid'])('keeps the original or edited title on %s', async mode => {
  const { createManualTask } = await import('../../packages/server/src/modules/studio/services/person/task-input')
  let resolve!: (title: string) => void
  vi.mocked(f.runtime.model).mockImplementation(() => new Promise<string>(done => { resolve = done }))
  const abort = new AbortController()
  const timeout = vi.spyOn(AbortSignal,'timeout').mockReturnValue(abort.signal)
  try {
    const { task } = await createManualTask(1, { session_id:creator,agent_id:'reviewer',idempotency_key:randomUUID(),
      input:[{type:'file',name:'说明书.pdf',path:'/private/notes.pdf'}] })
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    if (mode === 'timeout') abort.abort()
    if (mode === 'renamed') f.db.prepare('UPDATE session_tasks SET title=? WHERE id=?').run('人工标题',task.id)
    resolve(mode === 'invalid' ? '一行\n两行' : '迟到的标题')
    await new Promise(done => setImmediate(done))
    expect(page().personFlows.timeline.items.map(item => item.task?.title)).toEqual([mode === 'renamed' ? '人工标题' : '说明书.pdf'])
  } finally { timeout.mockRestore() }
})

it('paginates manual task cards alongside flows and messages, without creating cards for takeovers', async () => {
  const { selection } = await import('./fixtures/person-acceptance')
  const task = f.store.createPersonTask(1,'Original','Task goal',selection,f.workspace,creator)
  f.db.prepare('UPDATE session_tasks SET manual_control=1 WHERE id=?').run(task.id)
  const flow = await card(2000)
  const msg = message(2000)
  const ids = [randomUUID(), randomUUID()].sort()
  for (const id of ids) {
    f.store.createPersonTask(1,'Manual','Private brief',selection,f.workspace,creator,{ manualTaskId:id })
    f.db.prepare('UPDATE session_tasks SET created_at=2000 WHERE id=?').run(id)
  }
  const seen:string[]=[]
  let before:string|undefined
  do {
    const next=page(before,1).personFlows.timeline
    seen.unshift(next.items[0].id)
    before=next.before || undefined
  } while (before)
  expect(seen).toEqual([msg,flow,...ids])
  const history=await import('../../packages/server/src/modules/studio/repositories/person-history-store')
  history.clearPersonHistory(1,creator,0)
  expect(page().personFlows.timeline.items).toEqual([])
  expect(conversation.personConversationFlows(1,creator)!.card_updates).toEqual([])
})

it('keeps the initial card without a Bot model and never retries on replay', async () => {
  const { createManualTask } = await import('../../packages/server/src/modules/studio/services/person/task-input')
  vi.mocked(f.runtime.modelConfig).mockResolvedValue({ default:'',default_provider:'',groups:[] })
  const body = { session_id:creator, agent_id:'reviewer', idempotency_key:randomUUID(),
    input:[{type:'text',text:'修复登录问题'}] }
  const first = await createManualTask(1,body)
  await new Promise(done => setImmediate(done))
  expect((await createManualTask(1,body)).card).toEqual(first.card)
  expect(page().personFlows.timeline.items).toEqual([first.card])
  expect(first.task).toMatchObject({title:'修复登录问题',manual_control:1,execution_state:'queued'})
  expect(f.runtime.model).not.toHaveBeenCalled()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
})
