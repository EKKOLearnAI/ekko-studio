import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

test('rejects a dropped folder and keeps the files dropped with it', async ({ page }, testInfo) => {
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({
    json: new URL(route.request().url()).pathname === '/api/auth/me' ? { user: { id: 1, username: 'fixture', role: 'super_admin' } } : {},
  }))
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/chat-pending-send.ts').replace(/^\//, '')
  await page.route('**/__folder_drop__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__folder_drop__')

  const folder = testInfo.outputPath('project')
  const file = testInfo.outputPath('notes.txt')
  await mkdir(folder, { recursive: true })
  await writeFile(resolve(folder, 'inner.txt'), 'inner')
  await writeFile(file, 'notes')

  const box = (await page.locator('.chat-input-area').boundingBox())!
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const data = { items: [], files: [folder, file], dragOperationsMask: 1 }
  const cdp = await page.context().newCDPSession(page)
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...point, data })

  await expect(page.locator('.attachment-preview')).toHaveCount(1)
  await expect(page.locator('.attachment-preview')).toContainText('notes.txt')
  await expect(page.getByText('Folders cannot be attached: project')).toBeVisible()
})
