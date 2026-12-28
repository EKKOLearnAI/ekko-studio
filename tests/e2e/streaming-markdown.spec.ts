import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

async function openStream(page: Page) {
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

  return { answer, body: page.locator('.markdown-body') }
}

test('assistant keeps completed math while appending text and resolves references on finish', async ({ page }) => {
  const { answer, body } = await openStream(page)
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

test('a display following prose renders identically in one or two streaming updates', async ({ page }) => {
  const { answer, body } = await openStream(page)
  const first = '推导如下。\n\\[\nx\n- y\n'
  const full = first + '\\]\n\n# Next\n\n'
  await answer(full)
  await expect(body.locator('.katex-display')).toHaveCount(1)
  await expect(body.locator('ul')).toHaveCount(0)
  const single = await body.innerHTML()
  await answer(first)
  await expect(body.locator('.markdown-stream-tail')).toContainText('- y')
  await answer(full)
  await expect(body.locator('h1')).toHaveText('Next')
  expect(await body.innerHTML()).toBe(single)
})

test('later Markdown renders live after a fence crosses the preview budget', async ({ page }) => {
  const { answer, body } = await openStream(page)
  const start = '```text\n' + 'x'.repeat(16_000)
  await answer(start)
  const large = start + 'y'.repeat(400) + '\n'
  await answer(large)
  const full = large + '```\n\n# Later\n\n\\[z\\]\n'
  await answer(full)
  await expect(body.locator('h1')).toHaveText('Later')
  await expect(body.locator('.katex-display')).toHaveCount(1)
  await expect(body).toContainText('y'.repeat(400))
  await answer(full, false)
  await expect(body.locator('pre')).toContainText('y'.repeat(400))
  await expect(body.locator('.markdown-stream-tail')).toHaveCount(0)
  await expect(body.locator('.katex-display')).toHaveCount(1)
})
