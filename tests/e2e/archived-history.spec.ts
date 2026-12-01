import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('finds an archived conversation in history and restores it', async ({ page }, testInfo) => {
  let archived = true
  const session = { id: 'archive-1', profile: 'default', source: 'coding_agent', agent: 'dsh', title: 'Archived planning', started_at: 1000, message_count: 1, is_archived: 1, webui_imported: true }
  await page.addInitScript(() => { (window as any).__APP_VERSION__ = 'fixture'; localStorage.setItem('hermes_api_key', 'fixture-token'); localStorage.setItem('hermes_locale', 'en'); localStorage.setItem('hermes_active_profile_name', 'default') })
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/me') return route.fulfill({ json: { user: { id: 1, role: 'super_admin' } } })
    if (path === '/api/hermes/profiles') return route.fulfill({ json: { profiles: [{ name: 'default', active: true }] } })
    if (path === '/api/studio/sessions/hermes/groups') return route.fulfill({ json: { groups: archived ? [] : [{ source: 'coding_agent', sessions: [{ ...session, is_archived: 0 }], hasMore: false }], included: [] } })
    if (path === '/api/studio/sessions' && url.searchParams.get('category') === 'archived') return route.fulfill({ json: { sessions: archived ? [session] : [], hasMore: false } })
    if (path.endsWith('/messages/paginated')) return route.fulfill({ json: { session, messages: [{ id: 1, role: 'assistant', content: 'Archived transcript', timestamp: 1000 }], total: 1, hasMore: false, taskPlans: [], workspaceRunChanges: [] } })
    if (path.endsWith('/unarchive')) { archived = false; return route.fulfill({ json: { ok: true } }) }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/history-navigation.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__archived_history__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__archived_history__#/hermes/history')
  await page.getByRole('button', { name: 'Archived sessions', exact: true }).click()
  await expect(page.getByText('Archived planning').first()).toBeVisible()
  await page.getByText('Archived planning').first().click()
  await expect(page.getByText('Archived transcript')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('archived-history.png') })
  await page.getByRole('button', { name: 'Unarchive', exact: true }).click()
  await expect.poll(() => archived).toBe(false)
  await expect(page.getByText('Archived planning')).toHaveCount(0)
  await page.getByRole('button', { name: 'Active sessions', exact: true }).click()
  await expect(page.getByText('Archived planning').first()).toBeVisible()
})

test('search can include archived results and opens them in the recovery view', async ({ page }) => {
  let included = false
  await page.addInitScript(() => { localStorage.setItem('hermes_locale', 'en'); localStorage.setItem('hermes_api_key', 'fixture-token') })
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/studio/search/sessions') {
      included = url.searchParams.get('includeArchived') === 'true'
      return route.fulfill({ json: { results: included ? [{ id: 'archive-1', profile: 'default', source: 'cli', title: 'Archived planning', started_at: 1000, is_archived: 1, matched_message_id: null, snippet: '', rank: 0 }] : [] } })
    }
    if (url.pathname === '/api/studio/sessions') return route.fulfill({ json: { sessions: [] } })
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/archived-search.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__archived_search__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__archived_search__#/hermes/history')
  await page.getByRole('textbox').fill('planning')
  await page.getByRole('checkbox', { name: 'Include archived sessions' }).check()
  await expect(page.getByText('Archived planning')).toBeVisible()
  expect(included).toBe(true)
  await page.getByText('Archived planning').click()
  await expect(page).toHaveURL(/history\/session\/archive-1\?archived=1&profile=default/)
})
