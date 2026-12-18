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

test('a native Codex chat displays and restores raw reasoning levels from the model catalog', async ({ page }) => {
  await mountChat(page)
  const model = 'gpt-6.3-astra'
  const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  let saved = 'medium'
  await page.route('**/api/coding-agents/models?*', route => route.fulfill({ json: {
    agents: [{ agentId: 'codex', status: 'ready', models: [{ id: model, name: model, reasoningEfforts }] }],
  } }))
  await page.route(/\/api\/studio\/sessions(?:\?|$)/, route => {
    const global = new URL(route.request().url()).searchParams.get('source') === 'global_agent'
    return route.fulfill({ json: { sessions: global ? [] : [{
      id: 'astra', source: 'coding_agent', agent: 'codex', agent_mode: 'global', provider: 'global',
      profile: 'default', title: 'Astra', started_at: 1, model, message_count: 2, reasoning_effort: saved,
    }] } })
  })
  await page.route('**/api/studio/sessions/astra/reasoning-effort', route => {
    saved = route.request().postDataJSON().reasoningEffort
    return route.fulfill({ json: { ok: true, reasoning_effort: saved } })
  })
  await page.goto('/__chat_credentials__?session=astra')
  const label = page.locator('.reasoning-effort-label')
  await expect(label).toHaveText('medium')
  await page.locator('.reasoning-effort-button').click()
  await expect(page.locator('.reasoning-effort-slider-range span')).toHaveText(['low', 'persistent'])
  const control = page.locator('.effort-control')
  await expect(control.locator('.effort-value')).toHaveText('medium')
  await expect(control.locator('canvas')).toBeVisible()
  const rail = page.locator('.reasoning-effort-slider .n-slider-rail')
  const box = (await rail.boundingBox())!
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2)
  await expect.poll(() => saved).toBe('persistent')
  await expect(control.locator('.effort-value')).toHaveText('persistent')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await control.getByRole('slider').press('ArrowLeft')
  await expect.poll(() => saved).toBe('ultra')
  await expect(control.locator('.effort-value')).toHaveText('ultra')
  await control.getByRole('slider').press('ArrowRight')
  await expect.poll(() => saved).toBe('persistent')
  await control.getByRole('slider').press('Escape')
  await expect(control.locator('canvas')).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await expect(label).toHaveText('persistent')
  expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

type PermissionSaveError = { status: number; json: Record<string, string> }
async function mountPermissionChat(page: Page, checkSave: (route: Route) => PermissionSaveError | void) {
  await mountChat(page)
  let mode = 'full_access'
  await page.route(/\/api\/studio\/sessions(?:\?|$)/, route => {
    const global = new URL(route.request().url()).searchParams.get('source') === 'global_agent'
    return route.fulfill({ json: { sessions: global ? [] : [{ id: 'shield', source: 'coding_agent', agent: 'pi',
      profile: 'default', title: 'Current chat', started_at: 1, model: 'model-a', message_count: 2, permission_mode: mode }] } })
  })
  await page.route('**/api/studio/sessions/shield/permission-mode', route => {
    const error = checkSave(route)
    if (error) return route.fulfill(error)
    expect(route.request().postDataJSON().profile).toBe('default')
    mode = route.request().postDataJSON().permission_mode
    return route.fulfill({ json: { ok: true, permission_mode: mode } })
  })
  await page.goto('/__chat_credentials__?session=shield')
  return page.getByRole('button', { name: /^Permission Mode:/ })
}

test('an existing chat shows its saved permission and keeps the switch available across reloads', async ({ page }) => {
  let rejectSave = false
  const shield = await mountPermissionChat(page, () => {
    if (rejectSave) return { status: 503, json: { error: 'Save unavailable' } }
  })
  await expect(shield).toHaveAccessibleName('Permission Mode: Full Access')
  await expect(shield).toHaveText('Full Access')
  await shield.click()
  await page.getByRole('radio', { name: /^Ask\b/ }).click()
  await expect(shield).toHaveAccessibleName('Permission Mode: Ask')
  await page.reload()
  await expect(shield).toHaveAccessibleName('Permission Mode: Ask')
  await expect(shield).toHaveText('Ask')
  await expect(page.locator('.chat-header')).not.toContainText('Ask')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(shield).toHaveText('')
  await expect(shield.locator('svg')).toBeVisible()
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

test('changes permission in place using the current login and preserves the draft', async ({ page }) => {
  const writes: string[] = []
  let signIns = 0
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/auth/login') signIns++ })
  const shield = await mountPermissionChat(page, route => { writes.push(route.request().headers().authorization) })
  const token = await page.evaluate(() => localStorage.getItem('hermes_api_key'))
  const draft = page.locator('.input-textarea')
  await draft.fill('My unsent message')
  await shield.click()
  await page.getByRole('radio', { name: /^Ask\b/ }).click()
  await expect(shield).toHaveText('Ask')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(draft).toHaveValue('My unsent message')
  expect(writes).toEqual([`Bearer ${token}`])
  expect(signIns).toBe(0)
})

test('sends a new chat with the selected frontend profile despite a saved default form', async ({ page }) => {
  await mountChat(page)
  await page.goto('/__chat_credentials__')
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await page.getByRole('button', { name: 'Chat settings', exact: true }).click()
  await page.locator('.new-chat-settings-panel input[type=password]').fill('default-only-key')
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('hermes_new_chat_form_v1:1:credential'))).toContain('default-only-key')
  await page.evaluate(() => localStorage.setItem('hermes_active_profile_name', 'coder'))
  await page.goto('/__chat_credentials__?configured=1')
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await page.locator('.new-chat-compose textarea').fill('check profile')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).credentialFixture.created[0])).toMatchObject({
    profile: 'coder', provider: 'custom:coder', model: 'model-b',
  })
  expect(await page.evaluate(() => (window as any).credentialFixture.created[0].apiKey)).toBeUndefined()
})
