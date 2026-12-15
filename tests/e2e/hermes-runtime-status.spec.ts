import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

type Bridge = { installed?: boolean; unavailableReason?: string; reachable: boolean; error?: string }

async function openMonitor(page: Page, initial: Bridge) {
  const state = { bridge: initial, restarts: 0 }
  await page.addInitScript(() => {
    localStorage.setItem('hermes_api_key', 'test.' + btoa(JSON.stringify({ role: 'super_admin' })) + '.fixture')
    localStorage.setItem('hermes_locale', 'en')
  })
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    const bridge = state.bridge
    if (path === '/api/studio/performance/runtime') return route.fulfill({ json: {
      timestamp: Date.now(), system: {}, web: { memory: {} }, sessions: { byProfile: {} },
      bridge: { ...bridge, endpoint: 'ipc://fixture', broker: { running: bridge.reachable }, workers: [] },
    } })
    if (path === '/api/hermes/profiles') return route.fulfill({ json: { profiles: [{ name: 'default', active: true }] } })
    if (path === '/api/hermes/profiles/runtime-statuses') return route.fulfill({ json: {
      profiles: [{ profile: 'default', bridge: { ...bridge, running: false }, gateway: { running: false } }],
    } })
    if (path.endsWith('/restart')) {
      state.restarts++
      return route.fulfill({ status: 409, json: { code: bridge.unavailableReason, error: 'fixture rejection' } })
    }
    return route.fulfill({ json: {} })
  })
  // Reuse the isolated router + profile selector shell with the real performance page.
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/history-navigation.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__monitor__', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__monitor__#/hermes/performance')
  await expect(page.getByText('Bridge Broker', { exact: true })).toBeVisible()
  return state
}

for (const [reason, label, installed] of [
  ['HERMES_NOT_INSTALLED', 'Hermes not installed', false],
  ['HERMES_PATH_MISSING', 'Hermes executable path missing', true],
  ['HERMES_ACTIVATION_FAILED', 'Hermes activation failed', false],
  ['HERMES_INVENTORY_FAILED', 'Hermes detection failed', false],
] as const) {
  test(`${reason} is visible without a socket error or usable restart buttons`, async ({ page }) => {
    const state = await openMonitor(page, { installed, reachable: false, unavailableReason: reason })
    await expect(page.locator('.performance-view')).toContainText(label)
    await expect(page.locator('.runtime-error')).toHaveCount(0)
    await page.getByTestId('profile-selector-select').click()
    await expect(page.locator('.profile-runtime-item')).toContainText(label)
    await expect(page.getByRole('button', { name: 'Restart Profile' })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Restart Gateway' })).toBeDisabled()
    expect(state.restarts).toBe(0)
  })
}

test('keeps a real connection error visible and lets an independent gateway restart', async ({ page }) => {
  await openMonitor(page, { installed: true, reachable: false, error: 'connect ENOENT /fixture' })
  await expect(page.locator('.runtime-error')).toContainText('connect ENOENT')
  await page.getByTestId('profile-selector-select').click()
  await expect(page.locator('.profile-runtime-item')).toContainText('Bridge unreachable')
  await expect(page.getByRole('button', { name: 'Restart Profile' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Restart Gateway' })).toBeEnabled()
})

test('refreshes a previously healthy profile if Hermes disappears before restart', async ({ page }) => {
  const state = await openMonitor(page, { installed: true, reachable: true })
  await expect(page.locator('.process-row').filter({ hasText: 'Bridge Broker' })).toContainText('Running')
  await page.getByTestId('profile-selector-select').click()
  const restart = page.getByRole('button', { name: 'Restart Profile' })
  await expect(restart).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Restart Gateway' })).toBeEnabled()
  state.bridge = { installed: false, reachable: false, unavailableReason: 'HERMES_NOT_INSTALLED' }
  await restart.click()
  await expect(page.locator('.profile-runtime-item')).toContainText('Hermes not installed')
  await expect(restart).toBeDisabled()
  expect(state.restarts).toBe(1)
})

test('automatic refresh recovers from a legacy error snapshot without hiding a later failure', async ({ page }) => {
  await page.clock.install()
  const state = await openMonitor(page, { reachable: false, error: 'legacy endpoint error' })
  await expect(page.locator('.runtime-error')).toContainText('legacy endpoint error')
  state.bridge = { installed: false, reachable: false }
  await page.clock.fastForward(5100)
  await expect(page.locator('.performance-view')).toContainText('Hermes not installed')
  await expect(page.locator('.runtime-error')).toHaveCount(0)
  state.bridge = { installed: true, reachable: false, error: 'connect ECONNREFUSED' }
  await page.clock.fastForward(5100)
  await expect(page.locator('.runtime-error')).toContainText('connect ECONNREFUSED')
})
