import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

for (const panel of ['single', 'group']) {
  for (const area of ['padding', 'input box']) {
    test(`attaches a file once when dropped on the ${area} of the ${panel} chat input`, async ({ page }, testInfo) => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(String(error.stack)))
      await page.routeWebSocket('**/socket.io/**', () => {})
      await page.route(url => url.pathname.startsWith('/api/'), route => {
        const path = new URL(route.request().url()).pathname
        let json: any = {}
        if (path === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
        else if (path.endsWith('/session-categories')) json = { categories: [] }
        else if (path.endsWith('/connections')) json = { connections: [] }
        return route.fulfill({ json })
      })
      const entry = '/@fs/' + resolve('tests/e2e/fixtures/panel-file-drop.ts').replace(/^\//, '')
      await page.route('**/__panel_drop__*', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
      await page.goto(`/__panel_drop__${panel === 'group' ? '?group=1' : ''}`)

      const folder = testInfo.outputPath('project')
      const file = testInfo.outputPath('notes.txt')
      await mkdir(folder, { recursive: true })
      await writeFile(file, 'notes')

      const input = page.locator('.chat-input-area')
      await expect(input).toBeVisible()
      const outer = (await input.boundingBox())!
      const inner = (await input.locator('.input-wrapper').boundingBox())!
      expect(inner.x - outer.x).toBeGreaterThan(4)
      const point = { x: area === 'padding' ? outer.x + 3 : inner.x + inner.width / 2, y: inner.y + inner.height / 2 }
      const data = { items: [], files: [folder, file], dragOperationsMask: 1 }
      const cdp = await page.context().newCDPSession(page)
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...point, data })

      await expect(page.locator('.attachment-preview')).toHaveCount(1)
      await expect(page.locator('.attachment-preview')).toContainText('notes.txt')
      await expect(page.getByText('Folders cannot be attached: project')).toHaveCount(1)
      expect(errors).toEqual([])
    })
  }
}
