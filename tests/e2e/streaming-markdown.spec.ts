import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('assistant keeps completed math while appending text and resolves references on finish', async ({ page }) => {
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }))
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/streaming-markdown.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__stream__', route => route.fulfill({
    contentType: 'text/html',
    body: `<div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__stream__')
  await expect(page.locator('#app')).toHaveAttribute('data-v-app', '')
  const answer = (content: string, isStreaming = true) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('answer', { detail }))
  }, { content, isStreaming })

  const body = page.locator('.markdown-body')
  const prefix = '# First\n\n\\[\nx^2\n\\]\n\n'
  await answer(prefix + 'partial **bold')
  await expect(body.locator('.katex-display')).toHaveCount(1)
  const formula = await body.locator('.katex').elementHandle()
  const middle = prefix + 'partial **bold** \\(y\\)\n\n## Next\n\n[link][id]\n\n'
  await answer(middle + '```js\nconst a = 1\n\n')
  await expect(body.locator('strong')).toHaveText('bold')
  await expect(body.locator('.katex')).toHaveCount(2)
  await expect(body.locator('pre')).toHaveCount(0)
  await expect(body.locator('h2')).toHaveAttribute('id', 'msg-stream-heading-2')
  const content = middle + '```js\nconst a = 1\n\n```\n\n[id]: https://example.org/\n'
  await answer(content)
  await expect(body.locator('pre')).toHaveCount(1)
  expect(await formula.evaluate(node => node.isConnected)).toBe(true)
  await answer(content, false)
  await expect(body.getByRole('link', { name: 'link' })).toHaveAttribute('href', 'https://example.org/')
  await expect(body.locator('.katex')).toHaveCount(2)
  await expect(body.locator('.markdown-stream-tail')).toHaveCount(0)
  const completed = await body.innerHTML()
  await answer('new message', false)
  await answer(content, false)
  expect(await body.innerHTML()).toBe(completed)

  await answer(prefix + '<img src=x>')
  await expect(body.locator('img')).toHaveCount(0)
  const stable = await body.locator('.katex').elementHandle()
  await answer(prefix + 'finished', false)
  await expect(body).toContainText('finished')
  expect(await stable.evaluate(node => node.isConnected)).toBe(true)
})
