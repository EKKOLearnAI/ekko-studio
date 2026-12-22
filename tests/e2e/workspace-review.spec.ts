import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

const patch = [
  'diff --git a/src/session.ts b/src/session.ts',
  '--- a/src/session.ts',
  '+++ b/src/session.ts',
  '@@ -16,4 +16,5 @@',
  ' export function isExpired(session: Session) {',
  '-  return session.expiry < Date.now()',
  '+  const now = Date.now()',
  '+  return session.expiry <= now',
  ' }',
  ' ',
].join('\n')

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/studio/session-categories') return route.fulfill({ json: { categories: [] } })
    if (path === '/api/auth/me') return route.fulfill({ json: { user: { id: 1, username: 'fixture', role: 'super_admin' } } })
    if (path.includes('/workspace-run-changes/')) {
      if (path.endsWith('/4')) return route.fulfill({ json: { file: { patch: null } } })
      return route.fulfill({ json: { file: { patch: path.endsWith('/2') ? '@@ -1 +1 @@\n-old\n+new' : patch } } })
    }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/workspace-review.ts').replace(/^\//, '')
  await page.route('**/__review__', route => route.fulfill({
    contentType: 'text/html', body: `<!doctype html><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__review__')
  await page.getByRole('button', { name: 'Review', exact: true }).click()
})

test('review notes survive closing and changing files and transfer to the original draft only', async ({ page }) => {
  const composer = page.locator('textarea').first()
  await composer.fill('Keep this draft.')
  const panel = page.locator('.workspace-review')
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  const input = panel.locator('textarea').first()
  await button('Comment on Old line 17').click()
  await input.fill('Check time units')
  await button('Done').click()
  await button('Comment on New line 17').click()
  await input.fill('Use the injected clock')
  await panel.getByRole('checkbox').click()
  await button('Next file').click()
  await button('File comment').click()
  await input.fill('Test equality')
  await button('Comments (3)').click()
  await panel.locator('.comment-list').getByText('Check time units').click()
  await expect(input).toHaveValue('Check time units')
  await button('Delete').click()
  await button('Close').click()
  await page.locator('.review-action').click()
  await expect(panel).toContainText('tests/session.ts')
  await button('Comments (2)').click()
  await panel.locator('.comment-list').getByText('Test equality').click()
  await input.fill('Test the expiry boundary')
  await button('Add comments to chat').click()
  await expect(composer).toHaveValue(/^Keep this draft\.\n\nCheck these review comments/)
  const text = await composer.inputValue()
  expect(text).toContain('"src/session.ts"\n- New line 17 "+  const now = Date.now()"\n  Use the injected clock')
  expect(text).toContain('"tests/session.ts"\n- Test the expiry boundary')
  expect(text).not.toContain('Check time units')
  expect(await page.evaluate(() => (window as any).sent)).toEqual([])
})

test('handles binary and partial changes, and prepares a read-only review request', async ({ page }) => {
  const panel = page.locator('.workspace-review')
  const next = panel.getByRole('button', { name: 'Next file' })
  await next.click()
  await next.click()
  await expect(panel.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled()
  await expect(panel.locator('.gutter')).toHaveCount(0)
  await next.click()
  await expect(panel.getByText(/This change set is incomplete/)).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible()
  await panel.getByRole('button', { name: 'Ask Agent to review' }).click()
  await expect(page.locator('textarea').first()).toHaveValue(/without editing them.*src\/session\.ts.*tests\/session\.ts.*return session.expiry <= now/s)
})

test('a pending review cannot add a patch to a different chat', async ({ page }) => {
  const panel = page.locator('.workspace-review')
  await expect(panel.locator('.gutter').first()).toBeVisible()
  let release!: () => void
  const paused = new Promise<void>(resolve => { release = resolve })
  await page.route('**/files/2', async route => {
    await paused
    await route.fulfill({ json: { file: { patch } } })
  })
  const request = page.waitForRequest('**/files/2')
  await panel.getByRole('button', { name: 'Ask Agent to review' }).click()
  await request
  await page.evaluate(() => {
    const { chat } = window as any
    chat.activeSession = { ...chat.activeSession, id: 'other', messages: [] }
    chat.activeSessionId = 'other'
  })
  await expect(panel).toBeHidden()
  const response = page.waitForResponse('**/files/2')
  release()
  await response
  await expect(page.locator('textarea').first()).toHaveValue('')
  expect(await page.evaluate(() => (window as any).sent)).toEqual([])
})

test.describe('narrow browser', () => {
  test.use({ viewport: { width: 390, height: 800 }, colorScheme: 'dark' })
  test('returns to the draft after adding feedback', async ({ page }) => {
    const panel = page.locator('.workspace-review')
    await panel.getByRole('button', { name: 'Comment on New line 18' }).click()
    await panel.locator('textarea').first().fill('Handle equality')
    expect(await panel.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true)
    await panel.getByRole('button', { name: 'Add comments to chat' }).click()
    await expect(panel).toBeHidden()
    await expect(page.locator('textarea').first()).toHaveValue(/New line 18.*\n  Handle equality/)
  })
})
