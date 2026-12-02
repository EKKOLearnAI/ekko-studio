import { test, expect, type Page, type Route } from '@playwright/test'
import { resolve } from 'node:path'

async function mountChat(page: Page, availability?: (route: Route) => Promise<void>) {
  page.on('pageerror', error => console.log('fixture error:', error.stack))
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    let json: any = {}
    if (path === '/api/agents/availability' && availability) return availability(route)
    if (path === '/api/agents/availability') json = { agents: [{ id: 'codex', installed: true, available: true, source: 'user-cli' }] }
    else if (path === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (path === '/api/hermes/profiles') json = { profiles: [{ name: 'default', active: true }] }
    else if (path.endsWith('/session-categories')) json = { categories: [] }
    else if (path.endsWith('/sessions')) json = { sessions: [] }
    else if (path.endsWith('/directories')) json = { directories: [] }
    return route.fulfill({ json })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/new-chat-credentials.ts').replace(/^\//, '')
  await page.route('**/__chat_credentials__*', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
}

test('restores a manual key only while the profile still needs one', async ({ page }) => {
  await mountChat(page)
  await page.goto('/__chat_credentials__')
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  const settings = page.getByRole('button', { name: 'Chat settings', exact: true })
  await settings.click()
  await page.locator('.new-chat-settings-panel input[type=password]').fill('stale-manual-key')
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('hermes_new_chat_form_v1:1:credential'))).toContain('stale-manual-key')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.locator('.new-chat-compose textarea').fill('manual credentials')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).credentialFixture.created[0]?.apiKey)).toBe('stale-manual-key')

  // Reopen after the server reports a configured key_env credential for this profile/provider.
  await page.goto('/__chat_credentials__?configured=1')
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await settings.click()
  await expect(page.locator('.new-chat-settings-panel input[type=password]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.locator('.new-chat-compose textarea').fill('profile credentials')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).credentialFixture.created.length)).toBe(1)
  expect(await page.evaluate(() => (window as any).credentialFixture.created[0].apiKey)).toBeUndefined()
})

test('can start an Ekko chat while Agent inventory is pending or fails', async ({ page }) => {
  const inventory = Promise.withResolvers<void>()
  await mountChat(page, async route => {
    await inventory.promise
    await route.fulfill({ status: 503, json: { error: 'Agent inventory unavailable' } })
  })
  await page.goto('/__chat_credentials__?configured=1')
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  const agentCards = page.locator('.agent-cards')
  const ekko = agentCards.getByRole('button', { name: 'Ekko', exact: true })
  await expect(agentCards).toHaveAttribute('aria-busy', 'true')
  await expect(ekko).toBeEnabled()
  await expect(ekko).toHaveAttribute('aria-pressed', 'true')
  inventory.resolve()
  await expect(agentCards).toHaveAttribute('aria-busy', 'false')
  await page.locator('.new-chat-compose textarea').fill('hello Ekko')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).credentialFixture.created[0]?.agent)).toBe('ekko-agent')
})

test('an existing chat shows its saved permission and keeps the switch available across reloads', async ({ page }) => {
  await mountChat(page)
  let mode = 'full_access'
  let rejectSave = false
  await page.route(/\/api\/studio\/sessions(?:\?|$)/, route => {
    const global = new URL(route.request().url()).searchParams.get('source') === 'global_agent'
    return route.fulfill({ json: { sessions: global ? [] : [{ id: 'shield', source: 'coding_agent', agent: 'pi',
      profile: 'default', title: 'Current chat', started_at: 1, model: 'model-a', message_count: 2, permission_mode: mode }] } })
  })
  await page.route('**/api/studio/sessions/shield/permission-mode', route => {
    if (rejectSave) return route.fulfill({ status: 403, json: { error: 'Forbidden' } })
    mode = route.request().postDataJSON().permission_mode
    return route.fulfill({ json: { ok: true, permission_mode: mode } })
  })
  await page.goto('/__chat_credentials__?session=shield')
  const shield = page.getByRole('button', { name: /^Permission Mode:/ })
  await expect(shield).toHaveAccessibleName('Permission Mode: Full Access')
  await shield.click()
  await page.getByRole('radio', { name: /^Ask\b/ }).click()
  await expect(shield).toHaveAccessibleName('Permission Mode: Ask')
  await page.reload()
  await expect(shield).toHaveAccessibleName('Permission Mode: Ask')
  rejectSave = true
  await shield.click()
  await page.getByRole('radio', { name: /^Full Access/ }).click()
  await expect(page.getByText('Save failed', { exact: true })).toBeVisible()
  await expect(shield).toHaveAccessibleName('Permission Mode: Ask')
  rejectSave = false
  await shield.click()
  await page.getByRole('radio', { name: /^Full Access/ }).click()
  await expect(shield).toHaveAccessibleName('Permission Mode: Full Access')
})
