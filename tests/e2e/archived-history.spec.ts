import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

const entry = '/@fs/' + resolve('tests/e2e/fixtures/archived-search.ts').replaceAll('\\', '/').replace(/^\//, '')
const active = { id: 'active', profile: 'default', source: 'cli', title: 'Active plan', started_at: 2000 }
const archived = {
  id: 'old-plan', profile: 'default', source: 'coding_agent', title: 'Archived planning',
  is_archived: 1, started_at: 1000, message_count: 1, webui_imported: true,
}

async function openPage(page: Page, path: string) {
  await page.addInitScript(() => {
    (window as any).__APP_VERSION__ = 'fixture'
    localStorage.setItem('hermes_api_key', 'fixture-token')
    localStorage.setItem('hermes_locale', 'en')
    localStorage.setItem('hermes_active_profile_name', 'default')
  })
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    switch (url.pathname) {
      case '/api/auth/me':
        return route.fulfill({ json: { user: { id: 1, role: 'super_admin' } } })
      case '/api/hermes/profiles':
        return route.fulfill({ json: { profiles: [{ name: 'default', active: true }] } })
      case '/api/studio/sessions/hermes/groups': {
        // The selected archive is older than the first page of history.
        const included = url.searchParams.getAll('include').includes(archived.id) ? [archived] : []
        return route.fulfill({ json: { groups: [{ source: 'cli', sessions: [active], hasMore: false }], included } })
      }
      case '/api/studio/sessions/conversations/active/messages/paginated':
        return route.fulfill({ json: { session: active, messages: [], total: 0, hasMore: false } })
      case '/api/studio/sessions/conversations/old-plan/messages/paginated':
        return route.fulfill({ json: {
          session: archived, messages: [{ id: 42, role: 'assistant', content: 'Original transcript', timestamp: 1000 }],
          total: 1, hasMore: false, taskPlans: [], workspaceRunChanges: [],
        } })
      case '/api/studio/search/sessions': {
        const activeResult = { ...active, snippet: 'planning', matched_message_id: null, rank: 1 }
        const result = { ...archived, matched_message_id: 42, snippet: 'planning notes', rank: 3 }
        return route.fulfill({ json: { results: url.searchParams.get('includeArchived') === 'true' ? [activeResult, result] : [activeResult] } })
      }
      case '/api/studio/sessions':
        return route.fulfill({ json: { sessions: [] } })
      case '/api/studio/person/conversations':
        return route.fulfill({ json: { sessions: url.searchParams.has('search') ? [active] : [] } })
      default:
        return route.fulfill({ json: {} })
    }
  })
  await page.route('**/__archived_search__', route => route.fulfill({
    contentType: 'text/html', body: `<!doctype html><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  const route = path === 'person' ? '/person' : `/hermes/${path}`
  await page.goto(`/__archived_search__#${route}`)
}

test('History search includes archives on the first query and opens an older result', async ({ page }) => {
  await openPage(page, 'history')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const search = page.waitForRequest(req => new URL(req.url()).pathname === '/api/studio/search/sessions')
  await page.getByRole('textbox').fill('planning')
  expect(new URL((await search).url()).searchParams.get('includeArchived')).toBe('true')
  await page.getByRole('button', { name: /Archived planning/ }).click()
  await expect(page.getByText('Original transcript', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/history\/session\/old-plan\?profile=default$/)

  await page.keyboard.press('Control+k')
  await page.getByRole('textbox').fill('planning')
  await expect(page.locator('.result-item').filter({ hasText: 'Archived planning' })).toBeVisible()
})

test('opens a result beyond the loaded page when already viewing the same profile', async ({ page }) => {
  await openPage(page, 'history/session/active?profile=default')
  await expect(page.getByRole('banner')).toContainText('Active plan')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByRole('textbox').fill('planning')
  await page.getByRole('button', { name: /Archived planning/ }).click()
  await expect(page.getByText('Original transcript', { exact: true })).toBeVisible()
})

for (const path of ['chat', 'global-agent', 'person']) {
  test(`${path} search keeps its existing scope`, async ({ page }) => {
    await openPage(page, path)
    await page.waitForFunction(() => document.querySelector('#app')?.hasAttribute('data-v-app'))
    await page.keyboard.press('Control+k')
    const search = page.waitForRequest(req => {
      const url = new URL(req.url())
      return path === 'person' ? url.pathname === '/api/studio/person/conversations' && url.searchParams.has('search')
        : url.pathname === '/api/studio/search/sessions' && url.searchParams.has('q')
    })
    await page.getByRole('textbox').fill('planning')
    expect(new URL((await search).url()).searchParams.has('includeArchived')).toBe(false)
    await expect(page.locator('.result-item')).toHaveText([/Active plan/])
  })
}
