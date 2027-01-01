import { test, expect, type Page, type Route } from '@playwright/test'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const chatTrace = readFileSync(resolve('tests/fixtures/plugins/chat-trace/page.mjs'), 'utf8')
const entry = '/@fs/' + resolve('tests/e2e/fixtures/page-scripts.ts').replaceAll('\\', '/').replace(/^\//, '')
// A bundled page module that customizes Studio-owned rows and keeps interactive details across updates.
const reader = `
export function mountPage(root, ctx) {
  const pluginId = window.frameElement.title
  const rows = new Map()
  const marker = 'data-fixture-' + pluginId
  const style = ctx.own(root.ownerDocument.createElement('style'))
  style.textContent = '[' + marker + '] { display: none !important }'
  root.append(style)
  function remove(handle, row) {
    row.element.removeAttribute(marker)
    row.view.remove()
    rows.delete(handle)
  }
  ctx.subscribe(({ items }) => {
    const handles = new Set(items.map(item => item.handle))
    for (const [handle, row] of rows) if (!handles.has(handle)) remove(handle, row)
    for (const { handle, element, kind, text } of items) {
      let row = rows.get(handle)
      if (!row) {
        const view = root.ownerDocument.createElement('details')
        const summary = root.ownerDocument.createElement('summary')
        const detail = root.ownerDocument.createElement('div')
        view.dataset.pagePlugin = pluginId
        view.append(summary, detail)
        element.after(view)
        if (REPLACE_NATIVE) element.setAttribute(marker, '')
        row = { view, element, summary, detail }
        rows.set(handle, row)
      }
      row.summary.textContent = kind + ' ' + text.slice(-75)
      row.detail.textContent = text.slice(-120)
    }
  })
  return () => { for (const [handle, row] of rows) remove(handle, row) }
}`
const trusted = `
export function mountPage(root, ctx) {
  const badge = ctx.own(root.ownerDocument.createElement('button'))
  badge.dataset.trustedFixture = ctx.sessionId
  badge.textContent = 'Trusted fixture'
  root.append(badge)
  badge.addEventListener('click', () => { badge.textContent = ctx.page + '/' + ctx.sessionId }, { signal: ctx.signal })
  root.setAttribute('data-trusted-mounted', 'true')
  return () => root.removeAttribute('data-trusted-mounted')
}`
const ids = ['reader-a', 'reader-b', 'reader-c', 'custom-layout']
const sessions = ['alpha', 'beta'].map(id => ({ id, title: id, profile: 'default', source: 'cli', started_at: 10, message_count: 2 }))
const declaration = { protocol: 1, pages: ['chat', 'history'], targets: ['activity', 'reasoning', 'tool'] }
function messagesFor(id: string, long: boolean, rows: number) {
  const messages = Array.from({ length: rows }, (_, i) => ({ id: i + 1, role: 'assistant', content: 'answer ' + i,
    reasoning: id + ' visible-' + i, timestamp: 10 + i }))
  if (long) { messages.at(-1)!.content += ' normal text'.repeat(3000); messages.at(-1)!.reasoning += ' reasoning'.repeat(400) }
  return messages
}
async function setup(page: Page, installed: string[], options: { long?: boolean; working?: boolean; replace?: boolean; rows?: number; broken?: boolean } = {}) {
  const { long = false, working = false, replace = false, rows = long ? 150 : 2 } = options
  const enabled = new Map(installed.map(id => [id, id + '-v1']))
  const bundles: string[] = [], errors: string[] = []
  let enumerations = 0
  let publish: ((event: string, fields: object) => void) | undefined
  page.on('pageerror', err => errors.push(String(err)))
  await page.addInitScript(() => {
    if (window !== window.top) return
    localStorage.setItem('hermes_api_key', 'test.' + btoa(JSON.stringify({ sub: 1, role: 'super_admin' })) + '.fixture')
    localStorage.setItem('hermes_active_session_default', 'alpha')
    localStorage.setItem('hermes_locale', 'en')
    localStorage.setItem('hermes_active_profile_name', 'default')
  })
  await page.routeWebSocket('**/socket.io/**', socket => {
    socket.send('0' + JSON.stringify({ sid: 'fixture', upgrades: [], pingInterval: 60000, pingTimeout: 60000 }))
    socket.onMessage(raw => {
      const text = String(raw)
      if (text.startsWith('40')) socket.send(text.split(',')[0] + ',' + JSON.stringify({ sid: 'fixture' }))
      if (!text.startsWith('42')) return
      const start = text.indexOf('['), [event, payload] = JSON.parse(text.slice(start))
      if (event === 'resume') {
        const messages = messagesFor(payload.session_id, long, rows)
        const prefix = text.slice(0, start)
        publish = (name, fields) => socket.send(prefix + JSON.stringify([name, { event: name, session_id: payload.session_id, ...fields }]))
        socket.send(text.slice(0, start) + JSON.stringify(['resumed', { session_id: payload.session_id, messages,
          isWorking: working, events: [], messageLoadedCount: messages.length, messageTotal: messages.length, hasMoreBefore: false }]))
      }
    })
  })
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url()), path = url.pathname, input = route.request().postDataJSON() || {}
    const ok = (json: unknown) => route.fulfill({ json })
    if (path.endsWith('/page-scripts')) {
      enumerations++
      const page = url.searchParams.get('page')!
      return ok({ scripts: [...enabled].map(([id, instance]) => ({ id, page, version: '1.0.0', instance, targets: declaration.targets })) })
    }
    const id = path.split('/').at(-2)!
    if (path.endsWith('/page-bundle')) {
      if (input.instance !== enabled.get(id)) return route.fulfill({ status: 409, json: {} })
      expect(input).toEqual({ instance: enabled.get(id), page: input.page })
      bundles.push(id + ':' + input.page)
      const source = options.broken && id === 'reader-a' ? `export function mountPage(root, ctx) {
          const partial = ctx.own(root.ownerDocument.createElement('aside'))
          partial.dataset.failedMount = ''
          root.ownerDocument.body.append(partial)
          throw new Error('fixture mount failure')
        }`
        : id === 'chat-trace' ? chatTrace
        : id === 'custom-layout' ? trusted : reader.replace('REPLACE_NATIVE', String(replace))
      return ok({ id, page: input.page, instance: enabled.get(id), source })
    }
    if (path === '/api/studio/plugins') return ok({ revision: 1, plugins: ids.map(id => ({
      manifest: { apiVersion: 1, id, name: id, version: '1.0.0', client: 'page.js', permissions: ['page.script'], pageScript: declaration },
      source: 'fixture', installedAt: 1, status: 'active', enabled: true, config: {}, actions: [], tools: [], commands: [],
    })) })
    if (path === '/api/auth/me') return ok({ user: { id: 1, username: 'fixture', role: 'super_admin' } })
    if (path === '/api/hermes/profiles') return ok({ profiles: [{ name: 'default', active: true }] })
    if (path === '/api/studio/sessions') return ok({ sessions: url.searchParams.get('source') ? [] : sessions })
    if (path.endsWith('/hermes/groups')) return ok({ groups: [{ source: 'cli', sessions, hasMore: false }], included: sessions })
    if (path.endsWith('/messages/paginated')) {
      const session = sessions.find(s => path.includes('/' + s.id + '/')) || sessions[0]
      const messages = messagesFor(session.id, long, rows)
      return ok({ session, messages, total: messages.length, hasMore: false, taskPlans: [], workspaceRunChanges: [] })
    }
    if (path.includes('/conversations/')) return ok({ session: sessions.find(s => path.endsWith(s.id)) || sessions[0] })
    if (path.endsWith('/settings')) return ok({ settings: {} })
    return ok({ sessions: [], categories: [], groups: [], plugins: [], entries: [], profiles: [], models: [], agents: [], tasks: [] })
  })
  if (!process.env.STUDIO_PAGE_PRODUCTION_FIXTURE) await page.route('**/__page_scripts__', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app" style="height:100vh"></div><script type="module" src="' + entry + '"></script>' }))
  const go = async (route: string) => {
    if (!page.url().includes('/__page_scripts__')) await page.goto('/__page_scripts__#' + route)
    else await page.evaluate(path => { location.hash = path }, route)
  }
  return { go, enabled, bundles, errors, publish: (name: string, fields: object) => publish!(name, fields), enumerations: () => enumerations }
}

test('enabled modules mount directly in ordinary chat, follow session switches and customize history details', async ({ page }) => {
  const host = await setup(page, ['reader-a', 'custom-layout'], { replace: true })
  await host.go('/hermes/chat')
  const preview = page.locator('[data-page-plugin="reader-a"]').last()
  await expect(preview).toContainText('alpha visible')
  await expect(page.locator('.thinking-block[data-fixture-reader-a]').last()).toBeHidden()
  await expect(page.locator('.thinking-block[data-fixture-reader-a]').last()).toBeAttached()
  await preview.locator('summary').click()
  await expect(preview.locator('div')).toBeVisible()
  await expect(preview.locator('div')).toContainText('alpha visible')
  await expect(page.locator('[data-trusted-fixture="alpha"]')).toHaveCount(1)
  await page.locator('[data-trusted-fixture="alpha"]').click()
  await expect(page.locator('[data-trusted-fixture="alpha"]')).toHaveText('chat/alpha')
  await host.go('/hermes/session/beta')
  await expect(preview).toContainText('beta visible')
  await expect(page.locator('[data-trusted-fixture="alpha"]')).toHaveCount(0)
  await expect(page.locator('[data-trusted-fixture="beta"]')).toHaveCount(1)
  host.enabled.clear()
  await page.evaluate(() => window.dispatchEvent(new Event('studio.plugins.changed')))
  await expect(preview).toHaveCount(0)
  await expect(page.locator('[data-trusted-mounted], [data-trusted-fixture], [data-fixture-reader-a]')).toHaveCount(0)
  await expect(page.locator('.thinking-block').last()).toBeVisible()
  await expect(page.locator('.message-list-shell')).toContainText('answer')
  host.enabled.set('reader-a', 'new-instance')
  await host.go('/hermes/history/session/alpha?profile=default')
  await expect(page.locator('.history-message-list-shell [data-page-plugin]').last()).toContainText('alpha visible')
  await page.locator('.history-message-list-shell [data-page-plugin] summary').last().click()
  await expect(page.locator('.history-message-list-shell [data-page-plugin][open]')).toContainText('alpha visible')
  await host.go('/studio/plugins')
  await expect(page.getByRole('button', { name: 'reader-a', exact: true })).toBeVisible()
  await expect(page.locator('[data-page-plugin], iframe[title="reader-a"], iframe[title="custom-layout"]')).toHaveCount(0)
  expect(host.bundles).toContain('reader-a:history')
  expect(host.errors).toEqual([])
})

test('customizes saved tools and reasoning in a history-only Hermes session', async ({ page }) => {
  const host = await setup(page, ['reader-a', 'custom-layout'], { replace: true })
  const archive = { id: 'archive', profile: 'default', source: 'cli', started_at: 1, message_count: 2 }
  await page.route(url => url.pathname.endsWith('/hermes/groups'), r => r.fulfill({ json: {
    groups: [{ source: 'cli', sessions: [archive], hasMore: false }], included: [archive],
  } }))
  await page.route('**/archive/messages/paginated?**', r => r.fulfill({ status: 404, json: {} }))
  await page.route('**/sessions/hermes/archive?**', r => r.fulfill({ json: { session: {
    ...archive,
    messages: [
      { id: 1, role: 'tool', tool_name: 'archived_lookup', content: 'recorded result', timestamp: 1 },
      { id: 2, role: 'assistant', reasoning: 'recorded reasoning', content: 'recorded answer', timestamp: 2 },
    ],
  } } }))
  await host.go('/hermes/history/session/archive?profile=default')
  const details = page.locator('.history-message-list-shell [data-page-plugin]')
  const tool = details.filter({ hasText: 'archived_lookup' }).first()
  await tool.locator('summary').click()
  await expect(tool.locator('div')).toBeVisible()
  await expect(details.filter({ hasText: 'recorded reasoning' }).first()).toBeVisible()
  await page.locator('[data-trusted-fixture=archive]').click()
  await expect(page.locator('[data-trusted-fixture=archive]')).toHaveText('history/archive')
  expect(host.errors).toEqual([])
})

test('idle chat skips polling, picks up an enable event and detects remote disable', async ({ page }) => {
  const host = await setup(page, [], { replace: true })
  await page.clock.install()
  await host.go('/hermes/session/alpha')
  await expect.poll(host.enumerations).toBeGreaterThan(0)
  const initial = host.enumerations()
  await page.clock.fastForward(25_000)
  expect(host.enumerations()).toBe(initial)
  expect(host.bundles).toEqual([])

  host.enabled.set('reader-a', 'fresh-instance')
  await page.evaluate(() => window.dispatchEvent(new Event('studio.plugins.changed')))
  const view = page.locator('[data-page-plugin="reader-a"]').last()
  await expect(view).toContainText('alpha visible')
  host.enabled.clear()
  await page.clock.fastForward(9000)
  await expect(view).toHaveCount(0)
  await expect(page.locator('.thinking-block').last()).toBeVisible()
  const last = host.enumerations()
  await page.clock.fastForward(25_000)
  expect(host.enumerations()).toBe(last)
})

test('a stalled catalog check releases the active module and its registered resources', async ({ page }) => {
  const host = await setup(page, ['reader-a'], { replace: true })
  await page.clock.install()
  await host.go('/hermes/session/alpha')
  const view = page.locator('[data-page-plugin="reader-a"]').last()
  await expect(view).toContainText('alpha visible')
  let stalled: Route | undefined
  await page.route(url => url.pathname.endsWith('/page-scripts'), route => { stalled = route })
  try {
    await page.clock.fastForward(9000)
    await expect.poll(() => !!stalled).toBe(true)
    await page.clock.fastForward(13_000)
    await expect(view).toHaveCount(0)
    await expect(page.locator('iframe[title="reader-a"]')).toHaveCount(0)
    await expect(page.locator('.thinking-block').last()).toBeVisible()
  } finally {
    await stalled?.abort().catch(() => {})
  }
})

test('customizes the original live thinking, tool controls and reasoning as deltas arrive', async ({ page }) => {
  const host = await setup(page, ['reader-a'], { working: true, replace: true })
  await host.go('/hermes/session/alpha')
  const views = page.locator('.streaming-indicator [data-page-plugin="reader-a"]')
  await expect(views.filter({ hasText: 'activity' }).first()).toBeVisible()
  host.publish('tool.started', { tool: 'fixture_lookup', tool_call_id: 'call-1', arguments: { internal: 'do-not-project' } })
  await expect(views.filter({ hasText: 'fixture_lookup' }).first()).toContainText('running')
  host.publish('reasoning.delta', { delta: 'streamed explanation' })
  await expect(views.filter({ hasText: 'streamed explanation' }).first()).toBeVisible()
  const tool = views.filter({ hasText: 'fixture_lookup' }).first()
  await tool.locator('summary').click()
  await expect(tool.locator('div')).toBeVisible()
  await expect(page.locator('.streaming-indicator .tool-call-item[data-fixture-reader-a]')).toBeHidden()
})

test('Chat Trace displays multiline live reasoning and preserves the reading position', async ({ page }) => {
  const host = await setup(page, ['chat-trace'], { working: true })
  await host.go('/hermes/session/alpha')
  const live = page.locator('.streaming-indicator .live-reasoning-detail')
  const reader = live.locator('.chat-trace-reader')
  await expect(reader).toBeAttached()
  const lines = Array.from({ length: 36 }, (_, i) => 'Streaming line ' + (i + 1)).join('\n')
  host.publish('reasoning.delta', { delta: lines })
  await expect(reader).toBeVisible()
  await expect.poll(() => reader.textContent()).toBe(lines)
  const distanceFromBottom = () => reader.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(() => reader.evaluate(el => el.scrollHeight > el.clientHeight * 2)).toBe(true)
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2)
  await reader.focus()
  await reader.press('Home')
  host.publish('reasoning.delta', { delta: '\nMore reasoning' })
  await expect(reader).toContainText('More reasoning')
  expect(await reader.evaluate(el => el.scrollTop)).toBe(0)
  await reader.press('End')
  host.publish('reasoning.delta', { delta: '\nLast line' })
  await expect(reader).toContainText('Last line')
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2)
  host.enabled.clear()
  await page.evaluate(() => window.dispatchEvent(new Event('studio.plugins.changed')))
  await expect(reader).toHaveCount(0)
  await expect(live.locator('.live-reasoning-body')).toBeVisible()
  await expect(live.locator('.live-reasoning-body')).toContainText('Last line')
  expect(host.errors).toEqual([])
})

test('reloads only a changed instance and releases it on identity loss', async ({ page }) => {
  const host = await setup(page, ['custom-layout', 'reader-a'])
  await host.go('/hermes/chat')
  const badge = page.locator('[data-trusted-fixture=alpha]')
  await badge.click()
  await expect(badge).toHaveText('chat/alpha')
  host.enabled.set('reader-a', 'updated-reader')
  await page.evaluate(() => window.dispatchEvent(new Event('studio.plugins.changed')))
  await expect.poll(() => host.bundles.filter(id => id === 'reader-a:chat').length).toBe(2)
  await expect(badge).toHaveText('chat/alpha')
  expect(host.bundles.filter(id => id === 'custom-layout:chat')).toHaveLength(1)
  await page.evaluate(() => {
    localStorage.removeItem('hermes_api_key')
    window.dispatchEvent(new StorageEvent('storage', { key: 'hermes_api_key' }))
  })
  await expect(page.locator('[data-page-plugin], [data-trusted-mounted], [data-trusted-fixture], iframe[title="reader-a"], iframe[title="custom-layout"]')).toHaveCount(0)
})

test('discards a late module download from a departed session', async ({ page }) => {
  const host = await setup(page, ['custom-layout'])
  let held: Route | undefined
  await page.route(url => url.pathname.endsWith('/page-bundle'), route => {
    if (!held) { held = route; return }
    return route.fallback()
  })
  await host.go('/hermes/session/alpha')
  await expect.poll(() => !!held).toBe(true)
  await host.go('/hermes/session/beta')
  const badge = page.locator('[data-trusted-fixture=beta]')
  await expect(badge).toHaveCount(1)
  await held!.fulfill({ json: { id: 'custom-layout', instance: 'custom-layout-v1', page: 'chat', source: trusted } }).catch(() => {})
  await badge.click()
  await expect(badge).toHaveText('chat/beta')
  await expect(page.locator('[data-trusted-fixture=alpha]')).toHaveCount(0)
  await expect(page.locator('iframe[title="custom-layout"]')).toHaveCount(1)
})

test('virtual chat rows release old decorations and bind to the newly visible messages', async ({ page }) => {
  const host = await setup(page, ['reader-a'], { rows: 420 })
  await host.go('/hermes/session/alpha')
  const scroller = page.locator('.message-list-shell .vue-recycle-scroller')
  await expect(scroller).toBeVisible()
  const last = scroller.locator('[data-message-id="420"] [data-page-plugin]')
  await expect(last).toContainText('visible-419')
  await page.waitForFunction(() => {
    const el = document.querySelector('.message-list-shell .vue-recycle-scroller')!
    const signature = el.scrollHeight + '/' + el.scrollTop
    const state = el as HTMLElement
    state.dataset.still = String(signature === state.dataset.geometry ? Number(state.dataset.still || 0) + 1 : 0)
    state.dataset.geometry = signature
    return Number(state.dataset.still) >= 8
  })
  await scroller.hover()
  await page.mouse.wheel(0, -7000)
  await expect(last).toHaveCount(0)
  await expect.poll(() => scroller.locator('.virtual-row[data-message-id]').evaluateAll(rows =>
    rows.length > 0 && rows.length < 420 && rows.every(row => {
      const views = row.querySelectorAll('[data-page-plugin]')
      return views.length === 1 && views[0]!.textContent!.includes('visible-' + (Number(row.getAttribute('data-message-id')) - 1))
    }))).toBe(true)
})

test('one failed module leaves the native transcript and its sibling module available', async ({ page }) => {
  const host = await setup(page, ['reader-a', 'custom-layout'], { broken: true })
  await host.go('/hermes/session/alpha')
  await expect(page.locator('[data-trusted-fixture=alpha]')).toHaveCount(1)
  await expect.poll(() => host.bundles).toContain('reader-a:chat')
  await expect(page.locator('iframe[title="reader-a"]')).toHaveCount(0, { timeout: 8000 })
  await expect(page.locator('.thinking-block').last()).toBeVisible()
  await expect(page.locator('[data-failed-mount], [data-page-plugin], [data-fixture-reader-a]')).toHaveCount(0)
})

test('multiple readers follow the same stream in a long chat and release their controls', async ({ page }) => {
  const readers = ['reader-a', 'reader-b', 'reader-c']
  const host = await setup(page, readers, { long: true, working: true })
  await host.go('/hermes/session/alpha')
  await expect(page.locator('.message-list-shell')).toContainText('normal text')
  const live = page.locator('.streaming-indicator')
  for (const id of readers) await expect(live.locator('[data-page-plugin="' + id + '"]').first()).toBeVisible()
  for (let i = 1; i <= 50; i++) host.publish('reasoning.delta', { delta: ' part-' + i })
  for (const id of readers) {
    await expect(live.locator('[data-page-plugin="' + id + '"]').filter({ hasText: 'part-50' }).first()).toBeVisible()
  }
  host.enabled.clear()
  await page.evaluate(() => window.dispatchEvent(new Event('studio.plugins.changed')))
  await expect(page.locator('[data-page-plugin]')).toHaveCount(0)
  await expect(live.locator('.live-reasoning-body')).toContainText('part-50')
  expect(host.errors).toEqual([])
})

test('binds chat page plugins only to the active workbench transcript', async ({ page }) => {
  const host = await setup(page, ['custom-layout'])
  await host.go('/hermes/session/alpha')
  await expect(page.locator('[data-trusted-fixture="alpha"]')).toHaveCount(1)
  await page.locator('.session-item[href*="/session/beta"]').first().dragTo(page.locator('.chat-main-content'))
  const active = page.locator('.chat-pane.pane-active')
  await expect(active.locator('[data-trusted-fixture="beta"]')).toHaveCount(1)
  await expect(page.locator('[data-trusted-fixture]')).toHaveCount(1)
  await page.locator('.chat-pane[data-session-id=alpha] .pane-select').click()
  await expect(active.locator('[data-trusted-fixture="alpha"]')).toHaveCount(1)
  await expect(page.locator('[data-trusted-fixture]')).toHaveCount(1)
  expect(host.errors).toEqual([])
})
