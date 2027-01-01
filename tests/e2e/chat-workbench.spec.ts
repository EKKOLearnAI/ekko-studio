import { expect, test, type Page } from '@playwright/test'

async function openChat(page: Page, historyLength = 1) {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => { if (msg.text().includes('uncaught Vue error')) errors.push(msg.text()) })
  const commands: { name: string; id: string; input?: string }[] = []
  const streams = new Map<string, (event: string, detail: object) => void>()
  const sessions = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((title, i) => ({
    id: title.toLowerCase(), title, source: 'cli', profile: 'default', model: 'model-a', provider: 'fixture',
    started_at: 1700000000 - i, last_active: 1700000000 - i, message_count: 1,
  }))
  await page.addInitScript(() => {
    localStorage.setItem('hermes_locale', 'en')
    localStorage.setItem('hermes_api_key', 'test.' + btoa(JSON.stringify({ sub: '1', role: 'super_admin' })) + '.fixture')
    localStorage.setItem('hermes_active_profile_name', 'default')
  })
  await page.routeWebSocket('**/socket.io/**', ws => {
    ws.send('0' + JSON.stringify({ sid: 'fixture', upgrades: [], pingInterval: 60000, pingTimeout: 60000 }))
    ws.onMessage(raw => {
      const value = String(raw)
      if (value.startsWith('40')) ws.send(value.split(',')[0] + ',' + JSON.stringify({ sid: 'fixture' }))
      if (!value.startsWith('42')) return
      const start = value.indexOf('['), [event, data] = JSON.parse(value.slice(start))
      const id = data?.session_id
      if (!id) return
      commands.push({ name: event, id, input: data.input })
      const send = (name: string, detail: object) => ws.send(value.slice(0, start) + JSON.stringify([name, {
        event: name, session_id: id, run_id: 'run-' + id, ...detail,
      }]))
      streams.set(id, send)
      if (event === 'resume') send('resumed', {
        messages: Array.from({ length: historyLength }, (_, i) => ({
          id: i + 1, role: 'user', content: 'History of ' + id + ' #' + (i + 1), timestamp: 1700000000 + i,
        })),
        isWorking: false, events: [], queueLength: 0, model: 'model-a', workspace: '/fixture/' + id,
      })
    })
  })
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname === '/health', route => {
    const url = new URL(route.request().url()), path = url.pathname
    let json: unknown = {}
    if (path === '/health') json = { status: 'ok' }
    else if (path === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (path === '/api/auth/status') json = { hasUsers: true }
    else if (path === '/api/navigation') json = { items: ['chat', 'person'] }
    else if (path === '/api/studio/plugins') json = { revision: 1, plugins: [] }
    else if (path === '/api/studio/plugins/events') json = { generation: 'fixture', cursor: 0, events: [] }
    else if (path === '/api/hermes/profiles') json = { profiles: [{ name: 'default', active: true }] }
    else if (path === '/api/hermes/available-models') {
      const groups = [{ provider: 'custom:fixture', label: 'Fixture', models: ['model-a'],
        base_url: 'https://fixture.invalid/v1', credential_configured: true, api_mode: 'chat_completions' }]
      const catalog = { groups, allProviders: groups, default: 'model-a', default_provider: 'custom:fixture' }
      json = { ...catalog, profiles: [{ ...catalog, profile: 'default' }] }
    } else if (path === '/api/studio/sessions') json = { sessions: url.searchParams.get('source') ? [] : sessions }
    else if (path.endsWith('/session-categories')) json = { categories: [] }
    else if (path.endsWith('/availability') || path === '/api/studio/agents') json = { agents: [] }
    else if (path === '/api/studio/workspace/directories') json = { directories: [] }
    else if (path === '/api/studio/person') json = {
      session: null, settings: { model: null, agents: [], workspace: '', timezone: 'Asia/Shanghai', maxSteps: 12 },
      tasks: [], active_tasks: [], schedules: [], memories: [], interactions: [], flows: [], reasoning_efforts: [],
    }
    else if (path === '/api/studio/person/models') json = { groups: [] }
    else if (path === '/api/studio/person/conversations') json = { sessions: [], next_offset: null }
    else if (path.startsWith('/api/studio/sessions/') && route.request().method() === 'DELETE') {
      commands.push({ name: 'delete', id: path.split('/').pop()! })
      json = { success: true }
    }
    return route.fulfill({ json })
  })
  await page.goto('/#/hermes/session/alpha')
  const input = page.locator('.chat-panel textarea.input-textarea')
  const sidebar = (id: string) => page.locator('.session-list .session-item[href*="/session/' + id + '"]').first()
  const pane = (id: string) => page.locator('.chat-pane[data-session-id="' + id + '"]')
  const drop = (id: string) => sidebar(id).dragTo(page.locator('.chat-main-content'))
  await expect(page.locator('.chat-main-content')).toContainText('History of alpha')
  return { errors, commands, streams, sessions, input, sidebar, pane, drop }
}

test('keeps one composer, drafts, files, history and live runs bound to the focused chat', async ({ page }) => {
  const { errors, commands, streams, input, pane, drop } = await openChat(page)
  await input.fill('alpha draft')
  await page.locator('.chat-input-area input[type=file]').first().setInputFiles({
    name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('example'),
  })
  await drop('bravo')
  await expect(input).toHaveCount(1)
  await expect(input).toHaveAccessibleName('Send to Bravo')
  await expect(input).toHaveValue('')
  await expect(page.locator('.attachment-preview')).toHaveCount(0)
  await expect(pane('alpha')).toContainText('History of alpha')
  await expect(pane('bravo')).toContainText('History of bravo')
  await input.fill('bravo draft')
  await pane('alpha').locator('.pane-select').click()
  await expect(input).toHaveValue('alpha draft')
  await expect(page.locator('.attachment-preview')).toContainText('alpha.txt')
  await drop('bravo')
  await expect(page.locator('.chat-pane')).toHaveCount(2)
  await expect(input).toHaveValue('bravo draft')
  await input.press('Enter')
  await expect.poll(() => commands.filter(item => item.name === 'run')).toEqual([{ name: 'run', id: 'bravo', input: 'bravo draft' }])
  const reply = streams.get('bravo')!
  reply('run.started', {})
  await pane('alpha').locator('.pane-select').click()
  reply('message.delta', { delta: 'Bravo is still running' })
  await expect(pane('bravo')).toContainText('Bravo is still running')
  await expect(pane('alpha')).not.toContainText('Bravo is still running')
  await expect(pane('bravo')).toHaveClass(/pane-executing/)
  await pane('bravo').locator('.pane-close').click()
  await expect(page.locator('.chat-pane')).toHaveCount(0)
  await expect(input).toHaveValue('alpha draft')
  await expect(page.locator('.attachment-preview')).toContainText('alpha.txt')
  expect(commands.filter(item => ['delete', 'abort'].includes(item.name))).toEqual([])
  expect(commands.filter(item => item.name === 'resume').map(item => item.id)).toEqual(['alpha', 'bravo'])
  expect(errors).toEqual([])
})

test('restores dividers, respects a solo link, prunes missing sessions and exits without deleting history', async ({ page }) => {
  const { errors, sessions, input, sidebar, pane, drop } = await openChat(page)
  await drop('bravo')
  const menu = page.getByRole('button', { name: 'Chat workbench' })
  await menu.click()
  await page.getByText('Charlie · default', { exact: true }).click()
  await expect(input).toHaveAccessibleName('Send to Charlie')
  const divider = page.locator('.chat-workbench .pane-divider').first()
  const vertical = await divider.getAttribute('aria-orientation') === 'vertical'
  await divider.press(vertical ? 'ArrowLeft' : 'ArrowUp')
  const ratio = await divider.getAttribute('aria-valuenow')
  await sidebar('delta').click()
  await expect(page.locator('.chat-workbench')).toBeHidden()
  await expect(page.locator('.chat-main-content')).toContainText('History of delta')
  await sidebar('charlie').click()
  await expect(pane('charlie')).toBeVisible()
  await page.reload()
  await expect(input).toHaveAccessibleName('Send to Charlie')
  await expect(divider).toHaveAttribute('aria-valuenow', ratio!)
  await expect(pane('bravo')).toContainText('History of bravo')
  await page.getByRole('button', { name: 'Auto tile' }).click()
  await expect(page.getByRole('button', { name: 'Auto tile' })).toBeDisabled()
  await pane('charlie').locator('.pane-close').click()
  await expect(input).toHaveAccessibleName('Send to Bravo')
  await expect(pane('charlie')).toHaveCount(0)
  await drop('delta')
  await expect(input).toHaveAccessibleName('Send to Delta')
  await expect(page.locator('.chat-pane')).toHaveCount(3)
  sessions.splice(0, 1)
  await page.reload()
  await expect(page.locator('.chat-pane')).toHaveCount(2)
  await expect(pane('alpha')).toHaveCount(0)
  await menu.click()
  await page.getByText('Exit workbench', { exact: true }).click()
  await expect(page.locator('.chat-workbench')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.chat-main-content')).toContainText('History of delta')
  await expect(page.locator('.chat-workbench')).toHaveCount(0)
  await page.setViewportSize({ width: 420, height: 820 })
  await expect(menu).toHaveCount(0)
  expect(errors).toEqual([])
})

test('keeps the saved layout independent of Bot, restores live history and targets only the selected run', async ({ page }) => {
  const { errors, commands, streams, input, pane, drop } = await openChat(page)
  await drop('bravo')
  await expect(input).toHaveAccessibleName('Send to Bravo')
  await input.fill('resume my draft')
  await page.locator('[data-navigation-id="person"]').click()
  await expect(page.locator('.person-layout')).toBeVisible()
  await expect(page.locator('.person-chat-surface')).toHaveCount(0)
  commands.length = 0
  await page.locator('[data-navigation-id="chat"]').click()
  await expect(input).toHaveAccessibleName('Send to Bravo')
  await expect(input).toHaveValue('resume my draft')
  await expect(pane('alpha')).toContainText('History of alpha')
  const background = streams.get('alpha')!
  background('run.started', {})
  background('message.delta', { delta: 'alpha in progress' })
  await expect(pane('alpha')).toContainText('alpha in progress')
  await input.press('Enter')
  await expect.poll(() => commands.filter(item => item.name === 'run')).toEqual([{ name: 'run', id: 'bravo', input: 'resume my draft' }])
  streams.get('bravo')!('run.started', {})
  await page.locator('.chat-input-area .input-actions button').last().click()
  await expect.poll(() => commands.filter(item => item.name === 'abort').map(item => item.id)).toEqual(['bravo'])
  background('message.delta', { delta: ' continues' })
  await expect(pane('alpha')).toContainText('alpha in progress continues')
  expect(errors).toEqual([])
})

test('adds a new conversation only on first send and preserves the original composer on cancellation', async ({ page }) => {
  const { errors, commands, input, pane } = await openChat(page)
  await input.fill('original draft')
  const create = async () => {
    await page.getByRole('button', { name: 'Chat workbench' }).click()
    await page.locator('.n-dropdown-option').filter({ hasText: 'New Chat' }).click()
    await expect(page.locator('.new-chat-compose textarea')).toBeVisible()
  }
  await create()
  await page.keyboard.press('Escape')
  await expect(input).toHaveValue('original draft')
  await expect(page.locator('.chat-pane')).toHaveCount(0)
  await create()
  await page.locator('.new-chat-compose textarea').fill('start new')
  await page.locator('.new-chat-compose textarea').press('Enter')
  await expect(page.locator('.chat-pane')).toHaveCount(2)
  const created = await page.locator('.pane-active').getAttribute('data-session-id')
  expect(created).not.toBe('alpha')
  await expect.poll(() => commands.filter(item => item.name === 'run')).toEqual([{ name: 'run', id: created, input: 'start new' }])
  await pane('alpha').locator('.pane-select').click()
  await expect(input).toHaveValue('original draft')
  expect(errors).toEqual([])
})

test('retains the saved group on transient failure and ignores stale recovery after a new drop', async ({ page }) => {
  const { sessions, input, pane, drop, errors } = await openChat(page)
  await drop('bravo')
  await expect(input).toHaveAccessibleName('Send to Bravo')
  const missing = sessions.shift()!
  const path = '**/api/studio/sessions/alpha'
  await page.route(path, route => route.fulfill({ status: 503, json: {} }))
  await page.reload()
  await expect(page.getByText('Could not restore the workbench. Reload to try again.')).toBeVisible()
  await expect(page.locator('.chat-main-content')).toContainText('History of bravo')
  await page.unroute(path)
  const pending = Promise.withResolvers<void>()
  await page.route(path, async route => {
    await pending.promise
    await route.fulfill({ json: { session: missing } })
  })
  const requested = page.waitForRequest(path)
  await page.reload()
  await requested
  await drop('charlie')
  await expect(input).toHaveAccessibleName('Send to Charlie')
  const received = page.waitForResponse(path)
  pending.resolve()
  await (await received).finished()
  await expect(pane('alpha')).toHaveCount(0)
  await page.reload()
  await expect(pane('bravo')).toBeVisible()
  await expect(pane('charlie')).toBeVisible()
  await expect(pane('alpha')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('keeps independent reading positions and message references when moving panes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 })
  const { errors, pane, input, drop } = await openChat(page, 36)
  await drop('bravo')
  const alpha = pane('alpha'), bravo = pane('bravo')
  const transcript = alpha.locator('.virtual-message-list')
  await expect(input).toHaveAccessibleName('Send to Bravo')
  await expect(bravo).toContainText('History of bravo #36')
  await bravo.locator('.reference-bubble-btn').last().click()
  await expect(page.locator('.message-reference-preview')).toContainText('History of bravo')
  const top = () => transcript.evaluate(element => element.scrollTop)
  await expect.poll(top).toBeGreaterThan(500)
  await transcript.hover()
  const before = await top()
  await page.mouse.wheel(0, -470)
  await expect.poll(top).toBeLessThan(before - 300)
  const reading = await top()
  const original = (await alpha.boundingBox())!
  await alpha.locator('.pane-select').dragTo(bravo)
  await expect.poll(async () => (await alpha.boundingBox())!.x).toBeGreaterThan(original.x)
  await expect(input).toHaveAccessibleName('Send to Alpha')
  await expect(page.locator('.message-reference-preview')).toHaveCount(0)
  await expect(page.locator('.header-workspace-button')).toHaveAttribute('title', '/fixture/alpha')
  await bravo.locator('.pane-select').click()
  await expect(page.locator('.message-reference-preview')).toContainText('History of bravo')
  await expect.poll(top).toBeCloseTo(reading, 0)
  expect(errors).toEqual([])
})
