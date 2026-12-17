import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

async function openPreviewPage(page: Page, fixture: string) {
  const bytes = await readFile('packages/client/public/relay-logo.png')
  await page.addInitScript(() => localStorage.setItem('hermes_locale', 'zh'))
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    if (url.pathname.startsWith('/api/studio/files/')) {
      if (url.searchParams.get('path') === '/images/panel.png') {
        expect(url.searchParams.get('profile')).toBe('workspace')
      }
      return route.fulfill({ contentType: 'image/png', body: bytes })
    }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures', fixture + '.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__images__', route => route.fulfill({
    contentType: 'text/html',
    body: `<div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__images__')
  return bytes
}

async function saveImage(page: Page, name: string, original: Buffer) {
  const item = page.getByText('下载图片', { exact: true })
  const pending = page.waitForEvent('download')
  await item.click()
  const download = await pending
  expect(download.suggestedFilename()).toBe(name)
  expect(await readFile(await download.path())).toEqual(original)
  await expect(item).toBeHidden()
}

test('right-click downloads the current Markdown and file previews without closing them', async ({ page }) => {
  const original = await openPreviewPage(page, 'image-preview-download')
  await page.locator('.markdown-body img').click()
  const image = page.getByRole('dialog').locator('img')
  await image.click({ button: 'right' })
  await expect(page.getByText('下载图片')).toBeVisible()
  await image.click({ button: 'right', position: { x: 2, y: 2 } })
  await page.keyboard.press('Escape')
  await expect(page.getByText('下载图片')).toBeHidden()
  await expect(image).toBeVisible()
  await image.click({ button: 'right' })
  await saveImage(page, '示例 图.png', original)
  await expect(image).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(image).toBeHidden()

  const panel = page.locator('.preview-image')
  await panel.click({ button: 'right' })
  await saveImage(page, 'panel.png', original)
  await expect(panel).toBeVisible()
})

test('keeps the original name and bytes for an unsent image attachment', async ({ page }) => {
  const original = await openPreviewPage(page, 'chat-pending-send')
  const name = '本地附件.png'
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'image/png', buffer: original })
  await page.getByRole('button', { name, exact: true }).click()
  const image = page.getByRole('dialog').locator('img')
  await image.click({ button: 'right' })
  await saveImage(page, name, original)
  await image.click()
  await expect(image).toBeHidden()
})
