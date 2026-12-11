import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('inserts into the active run, keeps queue order and preserves the stop action', async ({ page }, testInfo) => {
  const session_id = 'chat-session'
  const actions: object[] = []
  let deliver = () => {}
  await page.routeWebSocket('**/socket.io/**', ws => {
    const send = (event: string, data: object) => ws.send('42/chat-run,' + JSON.stringify([event, { event, session_id, ...data }]))
    const first = { id: 'q1', content: 'First queued', input_turn_id: 'turn' }
    const second = { id: 'q2', content: 'Second queued', input_turn_id: 'turn' }
    const queue = (items: object[], extra = {}) => send('run.queued', { queue_length: items.length, queued_messages: items, ...extra })
    ws.send('0' + JSON.stringify({ sid: 'engine', upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 }))
    ws.onMessage(message => {
      const frame = String(message)
      if (frame.startsWith('40/chat-run,')) {
        ws.send('40/chat-run,' + JSON.stringify({ sid: 'chat-run' }))
        send('run.started', { run_id: 'turn' })
        queue([first, second])
      }
      if (!frame.startsWith('42/chat-run,')) return
      const [event, data] = JSON.parse(frame.slice('42/chat-run,'.length))
      if (event !== 'insert_queued_run') return
      actions.push(data)
      if (data.current_turn_queue_id) queue([first, { ...second, current_turn_pending: true }])
    })
    deliver = () => queue([first], { inserted_message: { id: 'q2', stored_id: 42, timestamp: 1700000000, content: 'Second queued' } })
  })
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }))
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/clarify-delivery.ts').replace(/^\//, '')
  await page.route('**/__turn_input__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__turn_input__')
  const rows = page.locator('.queue-float-item')
  await expect(rows).toHaveCount(2)
  const panel = page.getByRole('region', { name: 'Message queue' })
  const more = rows.nth(1).getByRole('button', { name: 'More · Second queued' })
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await expect(panel.getByRole('button')).toHaveCount(2)
  await more.focus()
  await more.press('Enter')
  const current = panel.getByRole('button', { name: /Insert this turn/ })
  await expect(current).toContainText('Keep the current reply going')
  await current.press('Escape')
  await expect(more).toBeFocused()
  expect(actions).toHaveLength(0)
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark)
    await panel.screenshot({ path: testInfo.outputPath(dark ? 'queue-dark.png' : 'queue-light.png') })
    await more.click()
    const rgb = (await current.evaluate(el => getComputedStyle(el).color)).match(/\d+/g)!.map(Number)
    expect(Math.max(...rgb) - Math.min(...rgb)).toBeLessThan(8)
    expect(dark ? rgb[0] > 130 : rgb[0] < 130).toBe(true)
    await expect(panel.getByRole('button', { name: /Stop and insert/ })).toContainText('End the current reply')
    await panel.screenshot({ path: testInfo.outputPath(dark ? 'queue-menu-dark.png' : 'queue-menu-light.png') })
    await panel.getByRole('button', { name: 'Close · Second queued' }).click()
  }
  await more.click()
  await current.click()
  await expect(rows.nth(1).getByRole('status')).toHaveText('Awaiting read')
  await more.click()
  await expect(panel.getByRole('button', { name: /Awaiting read/ })).toBeDisabled()
  deliver()
  deliver()
  await expect(rows).toHaveCount(1)
  await expect(page.getByText('Second queued', { exact: true })).toHaveCount(1)
  await rows.first().getByRole('button', { name: 'More · First queued' }).click()
  await panel.getByRole('button', { name: /Stop and insert/ }).click()
  await expect.poll(() => actions).toEqual([
    { session_id, current_turn_queue_id: 'q2', expected_turn_id: 'turn' }, { session_id, queue_id: 'q1' },
  ])
})
