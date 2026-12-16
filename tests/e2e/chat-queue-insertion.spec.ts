import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'
import catalog from '../../config/agents.json'

test('queue actions identify and insert the selected message for catalog and plugin agents', async ({ page }) => {
  const commands: unknown[] = []
  let push!: (event: string, detail: object) => void
  await page.routeWebSocket('**/socket.io/**', socket => {
    socket.send('0' + JSON.stringify({ sid: 'engine', upgrades: [], pingInterval: 25000, pingTimeout: 20000 }))
    push = (event, detail) => socket.send('42/chat-run,' + JSON.stringify([event, {
      session_id: 'session-codex', event, run_id: 'live', run_marker: 'marker', ...detail,
    }]))
    socket.onMessage(raw => {
      const text = String(raw)
      if (text.startsWith('40/chat-run,')) socket.send('40/chat-run,{"sid":"chat"}')
      if (text.startsWith('42/chat-run,')) {
        const [event, data] = JSON.parse(text.slice('42/chat-run,'.length))
        if (event === 'insert_queued_run') commands.push(data)
      }
    })
  })
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }))
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/chat-queue-insertion.ts').replace(/^\//, '')
  await page.route('**/__queue__', route => route.fulfill({
    contentType: 'text/html', body: `<div id="app" style="height:100vh"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__queue__')
  await page.waitForFunction(() => typeof (window as any).showQueue === 'function')
  await page.evaluate(() => (window as any).showQueue('codex', 'coding_agent', 'live'))
  const row = page.locator('[data-queue-id="selected"]')
  const hint = page.locator('.queue-hint')
  const safe = row.getByRole('button', { name: 'Insert safely after all current tools finish' })
  const interrupt = row.getByRole('button', { name: 'Interrupt and insert' })
  await safe.hover()
  await expect(hint).toHaveText('Insert safely after all current tools finish')
  await row.locator('.queue-text').hover()
  await expect(hint).toBeEmpty()
  await interrupt.focus()
  await expect(hint).toHaveText('Interrupt and insert')
  await interrupt.blur()
  await expect(hint).toBeEmpty()
  expect(commands).toEqual([])

  const expected = []
  for (const { sessionId, kind } of [...catalog.agents, { sessionId: 'plugin:example/assistant', kind: 'plugin' }]) {
    const source = kind === 'hermes' ? 'cli' : kind === 'built-in' ? 'builtin_agent' : 'coding_agent'
    await page.evaluate(([id, source]) => (window as any).showQueue(id, source), [sessionId, source])
    const selected = page.locator('[data-queue-id="selected"]')
    await expect(selected).toContainText(sessionId + ' selected')
    await expect(selected.locator('.queue-safe')).toHaveCount(0)
    await selected.getByRole('button', { name: 'Interrupt and insert' }).click()
    expected.push({ session_id: 'session-' + sessionId, queue_id: 'selected', mode: 'immediate' })
  }
  for (const id of [...catalog.agents.map(agent => agent.sessionId), 'plugin:example/assistant']) {
    const source = id === 'hermes' ? 'cli' : id === 'ekko-agent' ? 'builtin_agent' : 'coding_agent'
    await page.evaluate(([id, source]) => (window as any).showQueue(id, source, 'turn-2'), [id, source])
    const selected = page.locator('[data-queue-id="selected"]')
    await expect(selected.getByRole('button', { name: 'Interrupt and insert' })).toBeVisible()
    await selected.getByRole('button', { name: 'Insert safely after all current tools finish' }).click()
    expected.push({ session_id: 'session-' + id, safe_queue_id: 'selected', mode: 'safe', expected_run_id: 'turn-2' })
  }
  await expect.poll(() => commands).toEqual(expected)

  await page.evaluate(() => (window as any).showQueue('codex', 'coding_agent', 'live'))
  push('run.started', {})
  push('message.delta', { delta: 'Before steering' })
  push('run.queued', { queue_length: 1, queued_messages: [
    { id: 'selected', content: 'Steering input', safe_insert_run_id: 'live', steering_pending: true },
  ] })
  await expect(page.locator('[data-queue-id="selected"] .queue-remove')).toBeDisabled()
  push('run.queued', { queue_length: 0, queued_messages: [], steered: true, dequeued_queue_id: 'selected' })
  push('message.delta', { delta: 'After steering' })
  await expect.poll(() => page.evaluate(() => (window as any).transcript())).toEqual([
    ['assistant', 'Before steering', false], ['user', 'Steering input', false], ['assistant', 'After steering', true],
  ])

  await page.evaluate(() => (window as any).showQueue('antigravity', 'coding_agent', 'agy-turn'))
  const agy = { session_id: 'session-antigravity', run_id: 'agy-turn', runtime: 'antigravity' }
  push('run.started', agy)
  push('run.queue_insertion.updated', { ...agy, queue_id: 'selected', generation: 'gen', guarantee: 'strict', phase: 'waiting_for_tool_batch' })
  await expect(row.locator('.queue-safe')).toBeDisabled()
  // The hook may win the race with removal. The client must keep the text for that receipt.
  await row.locator('.queue-remove').click()
  push('run.queued', { ...agy, queue_length: 0, queued_messages: [], steered: true, dequeued_queue_id: 'selected' })
  push('message.delta', { ...agy, delta: 'Tool results retained' })
  await expect.poll(() => page.evaluate(() => (window as any).transcript())).toEqual([
    ['user', 'antigravity selected', false], ['assistant', 'Tool results retained', true],
  ])
})
