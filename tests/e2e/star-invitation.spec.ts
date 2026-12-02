import { once } from 'node:events'
import { resolve } from 'node:path'
import { createServer } from 'node:http'
import { expect, test, type Page } from '@playwright/test'
import { Server } from 'socket.io'

const key = 'studio.star-invitation.v1'
const repo = 'https://github.com/EKKOLearnAI/ekko-studio'
const session = { id: 'history-preview', profile: 'default', source: 'cli', agent: 'hermes',
  title: 'History preview', message_count: 1, started_at: 1000, ended_at: 1010 }

async function openStudio(page: Page, running = false) {
  const http = createServer()
  const io = new Server(http, { cors: { origin: true }, pingInterval: 120_000 })
  const chat = io.of('/chat-run')
  let snapshotSent = false
  const state = (working: boolean) => ({ sessionId: 'other-chat', working, backgroundPending: 0 })
  chat.on('connection', socket => {
    if (socket.handshake.query.session_state) {
      socket.emit('sessions.state.snapshot', { sessions: [state(running)] })
      snapshotSent = true
    }
    if (socket.handshake.query.pending_interactions) socket.emit('pending.interactions.snapshot', { events: [] })
  })
  io.of('/workflow').on('connection', socket => socket.emit('pending.interactions.snapshot', { events: [] }))
  io.of('/group-chat').on('connection', socket => {
    socket.on('load_pending_approvals', (_, ack) => ack({ pendingApprovals: [], pendingClarifies: [] }))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw Error('Missing fixture port')
  await page.addInitScript(({ port, key }) => {
    localStorage.setItem('hermes_api_key', 'fixture.' + btoa(JSON.stringify({ sub: '1', role: 'super_admin' })) + '.fixture')
    localStorage.setItem('hermes_active_profile_name', 'default')
    localStorage.setItem('hermes_locale', 'zh')
    localStorage.setItem('hermes_server_url', 'http://127.0.0.1:' + port)
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ firstDay: '2020-1-1',
      multipleDays: true, turns: ['a', 'b', 'c'], shown: 0 }))
  }, { port: address.port, key })
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname === '/health', route => {
    const path = new URL(route.request().url()).pathname
    const responses: Record<string, unknown> = {
      '/health': { status: 'ok' }, '/api/auth/status': { hasPasswordLogin: true, hasUsers: true },
      '/api/auth/me': { user: { id: 1, username: 'Tester', role: 'super_admin' } },
      '/api/auth/locked-ips': { locks: [] }, '/api/auth/avatar': { avatar: '' },
      '/api/hermes/profiles': { profiles: [{ name: 'default', active: true }] },
      '/api/hermes/available-models': { groups: [{ provider: 'fixture', models: ['model'], has_api_key: true }], allProviders: [], default: 'model', default_provider: 'fixture' },
      '/api/navigation': { items: ['history', 'studioPlugins'] },
      '/api/studio/plugins': { revision: 1, plugins: [] }, '/api/studio/plugins/events': { generation: 'test', cursor: 0, events: [] },
      '/api/studio/sessions/hermes/groups': { groups: [{ source: 'cli', sessions: [session], hasMore: false }], included: [] },
      '/api/studio/sessions': { sessions: [] }, '/api/studio/person/conversations': { sessions: [] },
    }
    if (path.includes('/messages/paginated')) return route.fulfill({ json: { session, messages: [], total: 0, taskPlans: [], hasMore: false } })
    return route.fulfill({ json: responses[path] ?? {} })
  })
  await page.goto('/#/studio/plugins')
  return { close: () => io.close(), chat, state, ready: () => snapshotSent }
}
const enter = (page: Page) => page.locator('[data-navigation-id="history"]').click()
const dialog = (page: Page) => page.locator('[data-star-invitation]')
const read = (page: Page) => page.evaluate(k => JSON.parse(localStorage.getItem(k)!), key)

for (const action of ['never', 'escape', 'close', 'mask', 'open', 'snooze'] as const) {
  test('Star invitation — ' + action, async ({ page }, testInfo) => {
    const fixture = await openStudio(page)
    try {
      await enter(page)
      await expect(page).toHaveURL(/history\/session\/history-preview/)
      await expect.poll(fixture.ready).toBe(true)
      await expect(dialog(page)).toBeVisible({ timeout: 16_000 })
      await expect(dialog(page)).toContainText('愿意给 Ekko Studio 一个 Star 吗？')
      await expect(dialog(page)).toContainText('如果 Studio 帮上了忙，欢迎在 GitHub 上给项目点个 Star，让更多人发现它。')
      if (action === 'open') {
        await page.context().route(repo, route => route.fulfill({ body: 'repository' }))
        const popup = page.waitForEvent('popup')
        await dialog(page).getByRole('link', { name: '去 GitHub 给 Star' }).click()
        await expect(await popup).toHaveURL(repo)
      } else if (action === 'escape') await page.keyboard.press('Escape')
      else if (action === 'close') await dialog(page).locator('.n-card-header__close').click()
      else if (action === 'mask') await page.mouse.click(12, 12)
      else {
        if (action === 'snooze') await page.screenshot({ path: testInfo.outputPath('star-invitation.png') })
        await dialog(page).getByRole('button', { name: action === 'never' ? '不再提示' : '稍后提醒' }).click()
      }
      await expect(dialog(page)).toHaveCount(0)
      expect((await read(page)).shown).toBe(1)
      expect(!!(await read(page)).snoozedAt).toBe(action === 'snooze')
      await page.reload()
      const stored = await read(page)
      expect(stored.shown).toBe(1)
      if (action === 'snooze') {
        test.setTimeout(60_000)
        await page.clock.setFixedTime(new Date(stored.snoozedAt + 30 * 86_400_000 + 1))
        await page.evaluate(async () => {
          const path = '/src/utils/star-invitation.ts'
          await (await import(path)).recordStarCompletion('new-turn', Date.now())
        })
        await page.locator('[data-navigation-id="studioPlugins"]').click()
        await enter(page)
        await expect(dialog(page)).toBeVisible({ timeout: 16_000 })
        await expect(dialog(page).getByRole('button', { name: '稍后提醒' })).toHaveCount(0)
        expect((await read(page)).shown).toBe(2)
      }
    } finally { fixture.close() }
  })
}

test('requires explicit navigation and ten uninterrupted quiet seconds', async ({ page }) => {
  test.setTimeout(65_000)
  const f = await openStudio(page, true)
  try {
    await page.goto('/#/hermes/history')
    await expect(page).toHaveURL(/history\/session\/history-preview/)
    await page.clock.install()
    await page.clock.fastForward(12_000)
    await expect(dialog(page)).toHaveCount(0)
    await page.locator('[data-navigation-id="studioPlugins"]').click()
    await enter(page)
    await expect.poll(f.ready).toBe(true)
    await page.clock.fastForward(12_000)
    await expect(dialog(page)).toHaveCount(0)
    const question = { event: 'clarify.requested', profile: 'default', session_id: 'other-chat', clarify_id: 'test-question', question: 'Question?', choices: ['Yes'] }
    f.chat.emit('pending.interaction', question)
    await expect(page.locator('.global-clarify-question')).toBeVisible()
    f.chat.emit('sessions.state.updated', f.state(false))
    await page.clock.fastForward(12_000)
    await expect(dialog(page)).toHaveCount(0)
    f.chat.emit('pending.interaction', { ...question, event: 'clarify.resolved', resolved: true })
    await expect(page.locator('.global-clarify-question')).toHaveCount(0)
    const approval = { profile: 'default', session_id: 'other-chat', approval_id: 'gate',
      event: 'approval.requested', command: 'Read fixture', choices: ['once', 'deny'], timeout_ms: 300_000 }
    f.chat.emit('pending.interaction', approval)
    await expect(page.locator('.global-approval-content')).toBeVisible()
    await page.clock.fastForward(12_000)
    await expect(dialog(page)).toHaveCount(0)
    f.chat.emit('pending.interaction', { ...approval, event: 'approval.resolved', resolved: true })
    await expect(page.locator('.global-approval-content')).toHaveCount(0)
    await page.evaluate(() => { const el = document.createElement('dialog'); document.body.append(el); el.showModal() })
    await page.clock.fastForward(12_000)
    await expect(dialog(page)).toHaveCount(0)
    await page.evaluate(() => document.querySelector('dialog')!.remove())
    await page.clock.fastForward(7500)
    await page.mouse.move(340, 280)
    await page.clock.fastForward(9500)
    await expect(dialog(page)).toHaveCount(0)
    await page.clock.fastForward(600)
    await expect(dialog(page)).toBeVisible()
  } finally { f.close() }
})

test('counts a sent composer turn only when its matching successful reply arrives', async ({ page }) => {
  const f = await openStudio(page)
  try {
    const run = new Promise<{ session_id: string; queue_id: string }>(accept => {
      f.chat.on('connection', socket => socket.once('run', accept))
    })
    const entry = '/@fs/' + resolve('tests/e2e/fixtures/chat-pending-send.ts').replaceAll('\\', '/').replace(/^\//, '')
    await page.route(url => url.pathname === '/src/main.ts', route => route.fulfill({
      contentType: 'text/javascript', body: `import "${entry}"`,
    }))
    await page.reload()
    await page.evaluate(k => localStorage.removeItem(k), key)
    await page.locator('textarea').fill('An explicit user message')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const { session_id, queue_id } = await run
    expect(queue_id).toBeTruthy()
    const reply = { event: 'run.completed', session_id, run_id: 'fixture-run', output: 'Finished' }
    f.chat.emit('run.completed', { ...reply, queue_id: 'other-input' })
    expect(await read(page)).toBeNull()
    f.chat.emit('run.completed', { ...reply, queue_id })
    f.chat.emit('run.completed', { ...reply, queue_id })
    await expect.poll(async () => (await read(page))?.turns?.length).toBe(1)
  } finally { f.close() }
})

test('two tabs sharing localStorage can claim only one invitation', async ({ page, context }) => {
  await page.goto('/favicon.ico')
  const other = await context.newPage()
  await other.goto('/favicon.ico')
  await page.evaluate(k => localStorage.setItem(k, JSON.stringify({ multipleDays: true, turns: ['a','b','c'], shown: 0 })), key)
  const claim = (tab: Page) => tab.evaluate(async () => {
    const modulePath = '/src/utils/star-invitation.ts'
    const { showStarInvitation } = await import(modulePath)
    let shown = false
    await showStarInvitation(() => true, () => { shown = true })
    return shown
  })
  const claimed = await Promise.all([claim(page), claim(other)])
  expect(claimed.filter(Boolean)).toHaveLength(1)
  expect((await read(page)).shown).toBe(1)
})
