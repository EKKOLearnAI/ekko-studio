import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'

async function open(page: Page, at: string) {
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    let json: any = {}
    if (path === '/api/agents/availability') json = { agents: [{ id: 'codex', installed: true, available: true, source: 'user-cli' }] }
    else if (path === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (path === '/api/hermes/profiles') json = { profiles: [{ name: 'default', active: true }] }
    else if (path.endsWith('/session-categories')) json = { categories: [] }
    else if (path.endsWith('/sessions')) {
      const global = new URL(route.request().url()).searchParams.get('source') === 'global_agent'
      json = { sessions: global ? [] : [{ id: 'existing', source: 'cli', profile: 'default', title: 'Existing chat', started_at: 1, model: 'model-a', message_count: 2 }] }
    } else if (path.endsWith('/directories')) json = { directories: [] }
    return route.fulfill({ json })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/new-chat-shortcut.ts').replace(/^\//, '')
  await page.route('**/__new_chat_shortcut__*', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto(`/__new_chat_shortcut__?at=${encodeURIComponent(at)}`)
}

const created = (page: Page) => page.evaluate(() => (window as any).shortcutFixture.created)

// Browsers keep Ctrl+N for themselves, so send the key event the desktop app receives.
const pressNewChat = (page: Page) => page.evaluate(() => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, cancelable: true }))
})

test('Ctrl+N opens the New Chat page with its agent and keeps a started draft', async ({ page }) => {
  await open(page, '/session/existing')
  await expect(page.getByText('Existing chat').first()).toBeVisible()
  await pressNewChat(page)
  await expect(page.locator('.agent-cards').getByRole('button', { name: 'Ekko', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(await created(page)).toEqual([])
  const draft = page.locator('.new-chat-compose textarea')
  await draft.fill('hello Ekko')
  await pressNewChat(page)
  await expect(draft).toHaveValue('hello Ekko')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(async () => (await created(page))[0]?.agent).toBe('ekko-agent')
})

test('Ctrl+N opens the New Chat page from another page', async ({ page }) => {
  await open(page, '/jobs')
  await expect(page.getByRole('heading', { name: 'Jobs' })).toBeVisible()
  await pressNewChat(page)
  await expect(page.locator('.new-chat-compose textarea')).toBeVisible()
  expect(await created(page)).toEqual([])
})
