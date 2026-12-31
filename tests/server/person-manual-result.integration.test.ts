import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { acceptance, acceptanceFixture, type AcceptanceFixture } from './fixtures/person-acceptance'
import { personResultPrompt } from '../../packages/server/src/modules/studio/services/person/result-prompt'

let f: AcceptanceFixture
beforeEach(async () => {
  f = await acceptanceFixture()
  vi.mocked(f.runtime.model).mockRejectedValue(new Error('Manual follow-ups must not call the coordinator'))
  vi.mocked(f.runtime.deliver).mockImplementation(async result => { await f.reportDelivery(result.executionId) })
})
afterEach(async context => {
  try {
    const calls = vi.mocked(f.runtime.model).mock.calls
    const creations = f.db.prepare("SELECT count(*) AS n FROM person_operations WHERE operation_key GLOB 'manual-create:*'").get()!
    expect(calls).toHaveLength(Number(creations.n))
    for (const [call] of calls) expect(call).toMatchObject({ purpose: 'task_title', tools: [], maxSteps: 1 })
  }
  finally { await f.close(context.task.name) }
})
function request(taskId: string, text: string) {
  const task = f.get(taskId)
  return { input: [{ type: 'text', text }], expected_revision: task.revision, expected_execution_id: task.execution_id, idempotency_key: randomUUID() }
}
async function send(taskId: string, body: Record<string, unknown>) {
  return (await import('../../packages/server/src/modules/studio/services/person/task-input')).submitPersonTaskInput(1, taskId, body)
}
function userTurn(sessionId: string, content: string) {
  return { sessionId, runId: randomUUID(), userTurnStartedAt: Date.now(), messages: [{ role: 'user' as const, content }] }
}
async function fromChat(id: string, message: string, action: 'continue' | 'redirect' | 'verify' = 'continue') {
  const origin = userTurn(f.get(id).session_id, message)
  const tools = f.personTaskTools(1, origin.sessionId)
  const query: any = await tools.find(t => t.name === 'bot_tasks_query')!.execute({ task_id: id }, origin)
  expect(query.task.allowed_actions).toContain(action)
  const args = action === 'continue' ? { message } : action === 'redirect' ? { goal: message } : {}
  const result: any = await tools.find(t => t.name === 'bot_task_control')!.execute({ task_ref: query.task.task_ref, action, ...args }, origin)
  expect(result.ok).toBe(true)
  return result
}
async function deliver() { await (await import('../../packages/server/src/modules/studio/services/person/delivery')).deliverPersonResults() }
function saved(executionId: string) {
  return JSON.parse(String(f.db.prepare('SELECT origin_json FROM person_deliveries WHERE execution_id=?').get(executionId)!.origin_json))
}
function returned(executionId: string) {
  return vi.mocked(f.runtime.deliver).mock.calls.map(([result]) => result).find(result => result.executionId === executionId)!
}

it('reads the new city from the manual run and reports only the subsequent Bot request', async () => {
  const { addMessage } = await import('../../packages/server/src/modules/studio/repositories/session-store')
  addMessage({ session_id: 'person-main-1', role: 'user', content: '查询厦门天气' })
  const { task, execution } = await f.create({ title: '查询厦门天气', goal: '查询厦门天气并注明来源' })
  f.execute.mockResolvedValueOnce({ ok: true, output: '厦门天气：晴' })
  await f.run(task.id); await deliver()
  expect(returned(execution.id).manualFollowup).toBeUndefined()
  // The original round was reported and the task marked completed before the user's new turn.
  f.db.prepare("UPDATE session_tasks SET status='completed',completion_evidence='厦门天气：晴',completed_at=? WHERE id=?").run(Date.now(), task.id)
  const body = request(task.id, '现在查询贵阳天气')
  const followup = await send(task.id, body)
  expect(followup.execution.session_id).toBe(execution.session_id)
  f.execute.mockResolvedValueOnce({ ok: true, output: '贵阳天气：多云，来源：气象台' })
  await f.run(task.id); await deliver()
  expect(returned(followup.execution.id)).toBeUndefined()
  const tools = f.personTaskTools(1, task.session_id)
  const detail: any = await tools[0].execute({ task_id: task.id },userTurn(task.session_id,'最后查的是哪里？'))
  expect(detail.latest_record).toMatchObject({ manual_input: '现在查询贵阳天气', result: '贵阳天气：多云，来源：气象台' })
  expect(f.get(task.id).manual_control).toBe(1)
  const next = await fromChat(task.id,'继续查贵阳明天的天气')
  f.execute.mockResolvedValueOnce({ ok: true, output: '明天贵阳晴' })
  await f.run(task.id); await deliver()
  expect(returned(followup.execution.id)).toBeUndefined()
  expect(returned(next.execution.id).output).toBe('明天贵阳晴')
  expect(saved(next.execution.id)).not.toHaveProperty('userTurnStartedAt')
  expect(f.get(task.id).manual_control).toBe(0)
  expect(f.get(task.id).requirements_json).toBe(task.requirements_json)
})

it('persists each queued manual input across retries and restart without contaminating the next Bot turn', async () => {
  const { task, execution } = await f.create()
  const firstBody = request(task.id, '查贵阳天气')
  const first = await send(task.id, firstBody)
  const input = [{ type: 'text', text: '再查成都天气' }, { type: 'image', name: 'map.png', path: '/fixture/map.png', media_type: 'image/png', context: '参考城市地图' }]
  const second = await send(task.id, { ...request(task.id, ''), input })
  const replay = await send(task.id, firstBody)
  expect(replay.execution.id).toBe(first.execution.id)
  expect(saved(first.execution.id).manualFollowup.input).toEqual(firstBody.input)
  expect(saved(second.execution.id).manualFollowup.input).toEqual(input)
  await f.reopen()
  await vi.waitFor(async () => {
    await f.runner.tickPersonWork()
    expect(f.store.getPersonExecution(1, second.execution.id).state).toBe('finished')
  }, { timeout: 4000, interval: 15 })
  await deliver()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  expect(f.get(task.id).manual_control).toBe(1)
  await fromChat(task.id,'请继续补充汇总')
  await f.run(task.id); await deliver()
  expect(returned(execution.id)).toBeUndefined()
  expect(returned(first.execution.id)).toBeUndefined()
  expect(returned(second.execution.id)).toBeUndefined()
  expect(f.runtime.deliver).toHaveBeenCalledOnce()
  const latest = f.get(task.id).execution_id!
  expect(returned(latest).manualFollowup).toBeUndefined()
  expect(saved(latest)).not.toHaveProperty('manualFollowup')
  expect(JSON.parse(String(f.db.prepare('SELECT origin_json FROM person_task_origins WHERE task_id=?').get(task.id)!.origin_json))).not.toHaveProperty('manualFollowup')
  expect(f.execute.mock.calls.map(([i]) => i.sessionId)).toEqual(Array(4).fill(execution.session_id))
})

it('retains manual request context on linked review callbacks while preserving explicit acceptance', async () => {
  const { task } = await f.create({ start: false, acceptance })
  const body = request(task.id, '写入 42，并补充交付说明')
  const followup = await send(task.id, body)
  await f.run(task.id)
  await deliver()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  const review = await fromChat(task.id,'请验收交付物','verify')
  await f.run(review.task.id); await deliver()
  const callback = returned(review.execution.id)
  expect(callback).toMatchObject({ manualFollowup: { executionId: followup.execution.id, input: body.input }, acceptance: { kind: 'verification', next_action: 'review' } })
  expect(personResultPrompt(callback).input).toContain('record_acceptance')
  expect(saved(review.execution.id)).not.toHaveProperty('manualFollowup')
  expect(JSON.parse(f.receipt(followup.execution.id).snapshot_json).requirements.acceptance.criteria).toEqual(JSON.parse(f.get(task.id).requirements_json).acceptance.criteria)
  await f.record(task.id)
  expect(f.receipt(followup.execution.id).state).toBe('passed')
})

it('retains the original manual instruction when repair feedback is prepended internally', async () => {
  const { task } = await f.create({ acceptance })
  f.worker('41', '42')
  await f.run(task.id)
  const review = await f.verify(task.id)
  await f.run(review.task.id); await f.record(task.id)
  expect(f.receipt(f.get(task.id).execution_id!).state).toBe('repair_required')
  const body = request(task.id, '请修复评审指出的问题，保留说明')
  const followup = await send(task.id, body)
  expect(JSON.parse(followup.execution.input_json)).toHaveLength(2)
  expect(saved(followup.execution.id).manualFollowup.input).toEqual(body.input)
})

it('never retries a silent failure and retries only a fresh Bot result after restart', async () => {
  const { task } = await f.create({ start: false })
  const body = request(task.id, '查贵阳天气')
  const followup = await send(task.id, body)
  f.execute.mockResolvedValueOnce({ ok: false, output: '', error: 'Weather provider unavailable' })
  await f.run(task.id)
  await deliver()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  const next = await fromChat(task.id, '换个来源再查')
  f.execute.mockResolvedValueOnce({ ok: true, output: '天气数据已恢复' })
  await f.run(task.id)
  vi.mocked(f.runtime.deliver).mockRejectedValueOnce(new Error('Bot temporarily busy'))
  await deliver()
  expect(f.db.prepare('SELECT state FROM person_deliveries WHERE execution_id=?').get(followup.execution.id)!.state).toBe('cancelled')
  await f.reopen()
  f.db.prepare('UPDATE person_deliveries SET updated_at=0 WHERE execution_id=?').run(next.execution.id)
  await deliver()
  const callbacks = vi.mocked(f.runtime.deliver).mock.calls.map(([result]) => result)
  expect(callbacks).toHaveLength(2)
  expect(callbacks.every(item => item.executionId === next.execution.id)).toBe(true)
  expect(callbacks[1].output).toBe('天气数据已恢复')
  expect(f.db.prepare('SELECT state FROM person_deliveries WHERE execution_id=?').get(next.execution.id)!.state).toBe('delivered')
})

it('strips execution-only metadata from a reused callback origin and ignores client source flags', async () => {
  const { task } = await f.create({ start: false })
  const fake = { executionId: 'unrelated', input: [{ type: 'text', text: '假的人工要求' }] }
  const bot = await f.chat.continuePersonTask(1, task.id, { ...request(task.id, 'Bot 原有指令'), manualFollowup: fake },
    { sessionId: task.session_id, runId: 'bot', messages: [], manualFollowup: fake } as any)
  expect(saved(bot.execution.id)).not.toHaveProperty('manualFollowup')
  const manual = await send(task.id, { ...request(task.id, '真实人工要求'), manualFollowup: fake })
  expect(saved(manual.execution.id).manualFollowup).toEqual({ executionId: manual.execution.id, input: [{ type: 'text', text: '真实人工要求' }] })
})

it('creates a silent task exactly once, and exposes instructions and results after restart without running it again', async () => {
  const { createManualTask } = await import('../../packages/server/src/modules/studio/services/person/task-input')
  const body = { session_id: 'person-main-1', agent_id: 'reviewer', input: [{type:'text',text:'开发登录页面'}], idempotency_key: randomUUID() }
  await expect(createManualTask(2, body)).rejects.toThrow()
  await expect(createManualTask(1, { ...body, agent_id: 'missing' })).rejects.toThrow()
  expect(f.store.listPersonTasks(1)).toHaveLength(0)
  const [{task}, replay] = await Promise.all([createManualTask(1, body), createManualTask(1, body)])
  expect(replay.task.id).toBe(task.id)
  const { personConversationTimeline } = await import('../../packages/server/src/modules/studio/services/person/flow-conversation')
  const historyCards = () => personConversationTimeline(1, body.session_id).personFlows.timeline.items
  expect(historyCards()).toEqual([replay.card])
  expect(task).toMatchObject({ title: '开发登录页面', manual_control: 1, session_id: body.session_id })
  f.execute.mockResolvedValueOnce({ ok: false, output: '', error: '验证码服务不可用' })
  await f.run(task.id); await deliver()
  expect(f.execute.mock.calls[0][0].prompt).toEqual(body.input)
  expect(f.get(task.id).execution_state).toBe('failed')
  expect(historyCards()).toMatchObject([{ id: task.id, task: { state: 'failed', summary: '开发登录页面' } }])
  const followup = await send(task.id,request(task.id,'为了展台演示，先做离线校验'))
  f.execute.mockResolvedValueOnce({ok:true,output:'已改为离线校验'})
  await f.run(task.id); await f.reopen(); await deliver()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  const { personTools } = await import('../../packages/server/src/modules/studio/services/person/tools')
  const tools = personTools(1, 'main', undefined, body.session_id)
  const query = (args: object) => tools.find(t => t.name === 'bot_tasks_query')!.execute({...args}) as Promise<any>
  expect((await query({search:'展台演示'})).tasks).toMatchObject([{id:task.id,manual_control:1,allowed_actions:[]}])
  const detail = await query({task_id:task.id})
  expect(detail.latest_record).toMatchObject({manual_input:'为了展台演示，先做离线校验',result:'已改为离线校验'})
  expect(detail.executions.map((e: any) => e.state)).toEqual(['finished','failed'])
  const events = await tools.find(t => t.name === 'bot_execution_events')!.execute({execution_id:followup.execution.id,search:'user.followup'})
  expect(JSON.stringify(events)).toContain('展台演示')
  const {createPersonContext} = await import('../../packages/server/src/modules/studio/services/person/context')
  expect(JSON.stringify(createPersonContext(1,body.session_id,16000).loadHistory('登录页面改了什么'))).toContain('展台演示')
  const other = await createManualTask(1,{...body,input:[{type:'text',text:'准备总结文档'}],idempotency_key:randomUUID()})
  f.db.prepare('UPDATE session_tasks SET updated_at=? WHERE id=?').run(Date.now()+1000,other.task.id)
  const history = createPersonContext(1,body.session_id,16000).loadHistory('展台演示改了什么')
  expect(JSON.stringify(history)).toContain('已改为离线校验')
  await deliver()
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  expect(f.get(task.id).manual_control).toBe(1)
  expect(f.execute).toHaveBeenCalledTimes(2)
  expect(historyCards().filter(item => item.id === task.id)).toEqual([
    { ...replay.card, task: { ...replay.card.task, state: 'finished' } },
  ])
  expect(f.get(task.id).title).toBe('开发登录页面')
})

it('retires the original failure on takeover, including a live report, and never revives it when work resumes', async () => {
  const {task,execution} = await f.create()
  f.execute.mockResolvedValueOnce({ ok:false,output:'',error:'failed' })
  await f.run(task.id)
  const {registerPersonReturnTurn,personDeliveryCurrent} = await import('../../packages/server/src/modules/studio/services/person/delivery')
  const turn = registerPersonReturnTurn(1,execution.id)
  try {
    const body = request(task.id,'我来处理')
    await expect(send(task.id,{...body,expected_revision:body.expected_revision+1})).rejects.toThrow()
    expect(turn.signal.aborted).toBe(false)
    const manual = await send(task.id,body)
    expect(turn.signal.aborted).toBe(true)
    expect(personDeliveryCurrent(1,execution.id)).toBe(false)
    const stale = { ...userTurn(task.session_id, '旧对话'), userTurnStartedAt: f.get(task.id).updated_at - 1 }
    await expect(f.chat.continuePersonTask(1,task.id,request(task.id,'stale'),stale)).rejects.toMatchObject({status:403})
    await f.run(task.id); await deliver()
    expect(f.runtime.deliver).not.toHaveBeenCalled()
    const next = await fromChat(task.id,'继续检查')
    await f.run(task.id); await deliver()
    expect(returned(next.execution.id)).toBeDefined()
    expect(returned(manual.execution.id)).toBeUndefined()
    expect(returned(execution.id)).toBeUndefined()
    await send(task.id,body)
    expect(f.get(task.id).manual_control).toBe(0)
  } finally { turn.release() }
})

it('forwards a manual reviewer request and keeps both linked reports silent', async () => {
  const { task } = await f.create({ acceptance })
  await f.run(task.id)
  const review = await f.verify(task.id)
  await f.run(review.task.id)
  // The initial development result was delivered when the first review started.
  expect(returned(f.get(task.id).execution_id!)).toBeDefined()
  vi.mocked(f.runtime.deliver).mockClear()
  const body = request(review.task.id,'请重新检查交付物的完整性')
  const next = await send(review.task.id,body)
  expect(f.get(task.id).manual_control).toBe(1)
  expect(next.task.manual_control).toBe(1)
  await f.run(review.task.id); await deliver()
  expect(f.execute.mock.calls.at(-1)?.[0].displayInput).toEqual(body.input)
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  await f.record(task.id, undefined, userTurn(task.session_id,'确认新的验收结果'))
  await deliver()
  expect(f.get(task.id).manual_control).toBe(0)
  expect(f.get(review.task.id).manual_control).toBe(0)
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  expect(returned(next.execution.id)).toBeUndefined()
})

it('keeps existing worker schedules running silently after takeover', async () => {
  const { task } = await f.create({ start: false })
  const schedule = f.schedules.applyPersonSchedule(1, { action: 'create', mode: 'worker', task_id: task.id, kind: 'once',
    expression: new Date(Date.now() + 60_000).toISOString(), timezone: 'UTC', idempotency_key: randomUUID() })
  await send(task.id,request(task.id,'先检查工作区'))
  await f.run(task.id)
  f.db.prepare('UPDATE person_schedules SET next_at=? WHERE id=?').run(Date.now() - 10, schedule.id)
  await f.run(task.id); await deliver()
  expect(f.db.prepare('SELECT state FROM person_occurrences WHERE schedule_id=?').get(schedule.id)?.state).toBe('finished')
  expect(f.runtime.deliver).not.toHaveBeenCalled()
  expect(f.get(task.id).manual_control).toBe(1)
})

it('takes over on a user stop, then resumes the same conversation without a stop or completion notice', async () => {
  const { task, execution } = await f.create()
  await f.tasks.applyPersonTask(1, { action: 'stop', manual_control: true, task_id: task.id, execution_id: execution.id,
    expected_revision: f.get(task.id).revision, idempotency_key: randomUUID() })
  await deliver()
  expect(f.get(task.id)).toMatchObject({ execution_state: 'interrupted', manual_control: 1 })
  const next = await send(task.id,request(task.id,'继续，先处理登录问题'))
  expect(next.execution.session_id).toBe(execution.session_id)
  await f.run(task.id); await f.reopen(); await deliver()
  expect(f.get(task.id)).toMatchObject({ execution_state: 'finished', manual_control: 1 })
  expect(f.runtime.deliver).not.toHaveBeenCalled()
})

it('rejects background, unrelated and stale Bot requests without changing the manual task', async () => {
  const { task } = await f.create({ start: false })
  const manual = await send(task.id, request(task.id,'直接处理'))
  await f.run(task.id)
  const origin = userTurn(task.session_id,'继续')
  const tools = f.personTaskTools(1,task.session_id)
  const detail = (who: typeof origin) => tools[0].execute({task_id:task.id}, who) as Promise<any>
  const live = await detail(origin)
  expect(live.task.allowed_actions).toContain('continue')
  for (const who of [{ ...origin, returnExecutionId: manual.execution.id }, { ...origin, sessionId: 'other' },
    { ...origin, userTurnStartedAt: f.get(task.id).updated_at - 1 }]) {
    expect((await detail(who)).task.allowed_actions).toEqual([])
    const denied = await tools.find(tool => tool.name === 'bot_task_control')!.execute({
      action:'continue',task_ref:live.task.task_ref,message:'不要执行',
    },who)
    expect(denied).toMatchObject({ok:false})
  }
  await expect(f.chat.continuePersonTask(1,task.id,{...request(task.id,'过期'),execution_id:'missing'},origin)).rejects.toThrow()
  expect(f.get(task.id)).toMatchObject({ manual_control:1, execution_id:manual.execution.id })
  expect(f.runtime.deliver).not.toHaveBeenCalled()
})

it('accepts a user correction through the Bot on the original task after a silent failure', async () => {
  const {task} = await f.create({start:false})
  const manual = await send(task.id,request(task.id,'先做在线校验'))
  f.execute.mockResolvedValueOnce({ok:false,output:'',error:'network'})
  await f.run(task.id)
  const next = await fromChat(task.id,'改为离线校验','redirect')
  expect(f.get(task.id).manual_control).toBe(0)
  expect(f.store.getPersonExecution(1,next.execution.id).session_id).toBe(manual.execution.session_id)
  await f.run(task.id); await deliver()
  expect(returned(manual.execution.id)).toBeUndefined()
  expect(returned(next.execution.id)).toBeDefined()
})

it('queues a new Bot request behind manual work and only reports the new turn', async () => {
  const { task } = await f.create({start:false})
  const direct = await send(task.id, request(task.id,'先生成文档'))
  const next = await fromChat(task.id,'再补充目录')
  expect(next.execution.state).toBe('pending')
  expect(f.store.getPersonExecution(1,next.execution.id).session_id).toBe(direct.execution.session_id)
  await vi.waitFor(async () => {
    await f.runner.tickPersonWork()
    expect(f.store.getPersonExecution(1,next.execution.id).state).toBe('finished')
  }, {timeout:4000,interval:15})
  await deliver()
  expect(returned(direct.execution.id)).toBeUndefined()
  expect(returned(next.execution.id)).toBeDefined()
  expect(f.runtime.deliver).toHaveBeenCalledOnce()
})
