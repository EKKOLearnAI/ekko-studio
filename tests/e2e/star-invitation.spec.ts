import { expect, test, type Page } from '@playwright/test'

const key = 'studio.star-invitation.v1'
const minute = 60_000
const dialog = (page: Page) => page.getByRole('dialog', { name: '愿意给 Ekko Studio 一个 Star 吗？' })

async function openStudio(page: Page) {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
  await page.addInitScript(() => {
    localStorage.setItem('hermes_api_key', 'fixture.' + btoa(JSON.stringify({ sub: '1', role: 'super_admin' })) + '.fixture')
    localStorage.setItem('hermes_active_profile_name', 'default')
    localStorage.setItem('hermes_locale', 'zh')
  })
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname === '/health', route => {
    const responses: Record<string, unknown> = {
      '/health': { status: 'ok' }, '/api/auth/status': { hasPasswordLogin: true, hasUsers: true },
      '/api/auth/me': { user: { id: 1, username: 'Tester', role: 'super_admin' } },
      '/api/hermes/profiles': { profiles: [{ name: 'default', active: true }] },
      '/api/hermes/available-models': {
        groups: [{ provider: 'fixture', models: ['model'], has_api_key: true }], allProviders: [], default: 'model', default_provider: 'fixture',
      },
      '/api/studio/sessions': { sessions: [] }, '/api/studio/person/conversations': { sessions: [] },
      '/api/navigation': { items: ['studioPlugins', 'connections'] },
      '/api/studio/plugins': { revision: 1, plugins: [] },
      '/api/studio/plugins/events': { generation: 'test', cursor: 0, events: [] },
    }
    return route.fulfill({ json: responses[new URL(route.request().url()).pathname] ?? {} })
  })
  await page.goto('/#/studio/plugins')
  await expect(page.locator('[data-navigation-id="connections"]')).toBeVisible()
}

test('prompts after 30 minutes across navigation and reloads, once per local profile', async ({ page }) => {
  await openStudio(page)
  const started = await page.evaluate(() => Date.now() - performance.now())
  await page.clock.fastForward(15 * minute)
  await page.reload()
  await page.locator('[data-navigation-id="connections"]').click()
  const elapsed = await page.evaluate(() => Date.now()) - started
  await page.clock.fastForward(Math.floor(30 * minute - elapsed) - 1)
  await expect(dialog(page)).toHaveCount(0)
  await page.mouse.move(60, 80)
  await page.clock.fastForward(1)
  await expect(dialog(page)).toBeVisible()
  await expect(dialog(page).getByRole('link')).toHaveAttribute('href', 'https://github.com/EKKOLearnAI/ekko-studio')
  await expect(dialog(page).getByText('稍后提醒')).toHaveCount(0)
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click()
  await page.reload()
  await page.clock.fastForward(31 * minute)
  await expect(dialog(page)).toHaveCount(0)
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).shown, key)).toBe(1)
})

test('a window hidden at the deadline shows the invitation when it becomes visible', async ({ page }) => {
  await openStudio(page)
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }))
  await page.clock.fastForward(30 * minute)
  await expect(dialog(page)).toHaveCount(0)
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull()
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(dialog(page)).toBeVisible()
})

for (const webLocks of [true, false]) {
  test('two tabs share a single claim ' + (webLocks ? 'with Web Locks' : 'without Web Locks'), async ({ page, context }) => {
    if (!webLocks) await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
    const other = await context.newPage()
    await Promise.all([page.goto('/favicon.ico'), other.goto('/favicon.ico')])
    const claim = (tab: Page) => tab.evaluate(async () => {
      const path = '/src/utils/star-invitation.ts'
      const { showStarInvitationOnce } = await import(path)
      let shown = false
      await showStarInvitationOnce(() => true, () => { shown = true })
      return shown
    })
    expect((await Promise.all([claim(page), claim(other)])).filter(Boolean)).toHaveLength(1)
  })
}
