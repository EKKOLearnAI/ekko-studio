import { test, expect, type Page, type Route } from '@playwright/test'
import { resolve } from 'node:path'

const first = { id: 'one', profile: 'default', source: 'cli', title: 'First chat' }
const second = { id: 'two', profile: 'work', source: 'cli', title: 'Second chat' }
const global = { id: 'global', profile: 'default', source: 'global_agent', title: 'Global run' }

async function openSelection(page: Page, rows: typeof first[], archive: (route: Route) => Promise<void>) {
  const calls: { sessions: { id: string; profile: string }[]; header?: string }[] = []
  const deletes: string[] = []
  await page.addInitScript(() => localStorage.setItem('hermes_active_profile_name', 'default'))
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'DELETE' || url.pathname.endsWith('/batch-delete')) deletes.push(url.pathname)
    if (url.pathname === '/api/studio/sessions/batch-archive' && req.method() === 'POST') {
      calls.push({ sessions: req.postDataJSON().sessions, header: req.headers()['x-hermes-profile'] })
      return archive(route)
    }
    let json: unknown = {}
    if (url.pathname === '/api/studio/sessions') {
      const globalOnly = url.searchParams.get('source') === 'global_agent'
      json = { sessions: rows.filter(row => (row.source === 'global_agent') === globalOnly)
        .map((row, index) => ({ ...row, started_at: 1700000000 - index, message_count: 1, model: 'model-a' })) }
    } else if (url.pathname === '/api/auth/me') json = { user: { id: 1, role: 'super_admin' } }
    else if (url.pathname === '/api/hermes/profiles') json = { profiles: [{ name: 'default', active: true }, { name: 'work' }] }
    else if (url.pathname.endsWith('/session-categories')) json = { categories: [] }
    else if (url.pathname.endsWith('/availability')) json = { agents: [] }
    return route.fulfill({ json })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/new-chat-credentials.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__batch_archive__*', route => route.fulfill({
    contentType: 'text/html', body: `<!doctype html><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__batch_archive__?session=' + rows[0].id)
  const sidebar = page.locator('aside.session-list')
  await sidebar.getByRole('button', { name: 'Session list actions' }).click()
  await page.getByText('Batch selection', { exact: true }).click()
  const toolbar = sidebar.locator('.session-list-toolbar')
  const open = toolbar.getByRole('button', { name: 'Archive', exact: true })
  await expect(open).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'Select all' }).click()
  await expect(toolbar).toContainText(rows.length + ' selected')
  const dialog = page.getByRole('dialog')
  const confirm = dialog.getByRole('button', { name: 'Archive', exact: true })
  const close = dialog.getByRole('button', { name: 'Close', exact: true }).last()
  return { calls, deletes, toolbar, sidebar, open, dialog, confirm, close }
}

test('confirms a unique count, explains exclusions, cancels without writing and keeps delete separate', async ({ page }) => {
  const ui = await openSelection(page, [first, global], route => route.abort())
  await ui.open.click()
  await expect(ui.dialog).toContainText('Archive 1 of 2 selected sessions?')
  await expect(ui.dialog).toContainText('Running tasks will continue')
  await expect(ui.dialog).toContainText('Global run')
  await expect(ui.dialog).toContainText('Global agent sessions cannot be archived')
  await ui.dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(ui.toolbar).toHaveText('2 selected')
  await ui.toolbar.getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByText('Delete 2 selected sessions?', { exact: true })).toBeVisible()
  await expect(ui.open).toBeDisabled()
  expect(ui.calls).toEqual([])
  expect(ui.deletes).toEqual([])
})

test('locks duplicate submissions, removes only successes and retries the selected failure', async ({ page }) => {
  const pending = Promise.withResolvers<void>()
  let attempt = 0
  const ui = await openSelection(page, [first, second], async route => {
    attempt++
    await pending.promise
    const results = attempt === 1 ? [{ ...second, status: 'archived' }, { ...first, status: 'forbidden' }]
      : [{ ...first, status: 'archived' }]
    await route.fulfill({ json: { results } })
  })
  await ui.open.click()
  await ui.confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect.poll(() => ui.calls.length).toBe(1)
  await expect(ui.confirm).toBeDisabled()
  await expect(ui.toolbar.getByRole('button', { name: 'Delete' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(ui.dialog).toBeVisible()
  pending.resolve()
  await expect(ui.dialog).toContainText('Archived 1')
  await expect(ui.dialog).toContainText('First chat')
  await expect(ui.dialog).toContainText('You do not have permission')
  await ui.close.click()
  await expect(ui.sidebar.getByText('Second chat', { exact: true })).toHaveCount(0)
  await expect(ui.toolbar).toHaveText('1 selected')
  await expect(ui.sidebar.locator('[role=checkbox][aria-checked=true]').first()).toBeVisible()
  expect(ui.calls[0].header).toBeUndefined()
  expect(ui.calls[0].sessions).toEqual([{ id: 'one', profile: 'default' }, { id: 'two', profile: 'work' }])
  await ui.open.click()
  await expect(ui.dialog).toContainText('Archive 1 of 1 selected sessions?')
  await ui.confirm.click()
  await expect(ui.toolbar).toHaveCount(0)
  await expect(ui.sidebar.getByText('First chat', { exact: true })).toHaveCount(0)
  expect(ui.calls).toHaveLength(2)
  expect(ui.calls[1].sessions).toEqual([{ id: 'one', profile: 'default' }])
  expect(ui.deletes).toEqual([])
})

test('sends only eligible targets and retains both excluded and failed rows', async ({ page }) => {
  const ui = await openSelection(page, [first, second, global], route => route.fulfill({ json: {
    results: [{ ...first, status: 'failed' }, { ...second, status: 'archived' }],
  } }))
  await ui.open.click()
  await expect(ui.dialog).toContainText('Archive 2 of 3 selected sessions?')
  await ui.confirm.click()
  await expect(ui.dialog).toContainText('Archived 1')
  await expect(ui.dialog.locator('li').filter({ hasText: 'First chat' })).toContainText('Could not save the archive status')
  await expect(ui.dialog.locator('li').filter({ hasText: 'Global run' })).toContainText('Global agent sessions cannot be archived')
  await ui.close.click()
  await expect(ui.toolbar).toHaveText('2 selected')
  await expect(ui.sidebar.getByText('Second chat', { exact: true })).toHaveCount(0)
  expect(ui.calls[0].sessions.map(s => s.id)).toEqual(['one', 'two'])
  expect(ui.deletes).toHaveLength(0)
})

test('an entirely ineligible selection gives reasons without an archive request', async ({ page }) => {
  const ui = await openSelection(page, [global], route => route.abort())
  await ui.open.click()
  await expect(ui.dialog).toContainText('Global run')
  await expect(ui.confirm).toHaveCount(0)
  await ui.close.click()
  await expect(ui.toolbar).toHaveText('1 selected')
  expect(ui.calls).toHaveLength(0)
})

test('keeps both sessions after transport failure and treats missing item results as unconfirmed', async ({ page }) => {
  let attempt = 0
  const ui = await openSelection(page, [first, second], route => ++attempt === 1
    ? route.abort() : route.fulfill({ json: { results: [{ ...second, status: 'already_archived' }] } }))
  await ui.open.click()
  await ui.confirm.click()
  await expect(ui.dialog.locator('li')).toHaveCount(2)
  await expect(ui.dialog).toContainText('Could not confirm the result')
  await ui.close.click()
  await expect(ui.toolbar).toHaveText('2 selected')
  await ui.open.click()
  await ui.confirm.click()
  await expect(ui.dialog.locator('li')).toHaveCount(1)
  await expect(ui.dialog).toContainText('First chat')
  await expect(ui.dialog).toContainText('Could not confirm the result')
  await ui.close.click()
  await expect(ui.toolbar).toHaveText('1 selected')
  expect(ui.deletes).toHaveLength(0)
})
