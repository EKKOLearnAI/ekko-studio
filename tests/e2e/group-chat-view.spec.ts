import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

for (const empty of [false, true]) {
  test(`opens group chat without a retirement notice ${empty ? 'with no rooms' : 'with existing rooms'}`, async ({ page }) => {
    const entry = '/@fs/' + resolve('tests/e2e/fixtures/group-chat-view.ts').replaceAll('\\', '/').replace(/^\//, '')
    const panel = '/@fs/' + resolve('tests/e2e/fixtures/group-chat-panel.ts').replaceAll('\\', '/').replace(/^\//, '')
    await page.route('**/components/hermes/group-chat/GroupChatPanel.vue*', route => route.fulfill({
      contentType: 'application/javascript',
      body: `export { default } from ${JSON.stringify(panel)}`,
    }))
    await page.route('**/__group_chat_view__*', route => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="zh"><head><meta charset="utf-8"></head><body><div id="app"></div><script type="module" src="${entry}"></script></body></html>`,
    }))
    await page.goto(`/__group_chat_view__${empty ? '?empty=1' : ''}`)
    await expect(page.getByTestId('group-panel')).toBeVisible()
    await expect(page.getByRole('dialog', { includeHidden: true })).toHaveCount(0)
  })
}

test('shows localized Hermes profile remedies only on tagged group errors', async ({ page }) => {
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/group-profile-errors.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }))
  await page.route('**/__group_profile_errors__', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__group_profile_errors__')
  const bodies = page.locator('.msg-content')
  await expect(bodies).toHaveCount(5)
  await expect(bodies.nth(0)).toContainText('核对账号状态和配置授权')
  await expect(bodies.nth(0)).not.toContainText('挂载')
  await expect(bodies.nth(1)).toContainText('点击原角色头像，选择可用配置并保存')
  await expect(bodies.nth(2)).toContainText('核对数据卷挂载和目录读取权限')
  await expect(bodies.nth(3)).toContainText('Error: unrelated')
  await expect(bodies.nth(4)).toContainText('ordinary reply')
})

test('group task picker selects existing work, free discussion and a fresh task without carrying it across rooms', async ({ page }) => {
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/group-task-picker.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }))
  await page.route('**/__group_task_picker__', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__group_task_picker__')
  const selected = page.getByTestId('selected')
  await expect(selected).toHaveText('auto')
  for (const [label, value] of [['修复验证码 · QA', 'ref:task1'], ['自由讨论', 'free'], ['新建任务', 'new']]) {
    await page.getByTestId('group-task-picker').locator('.n-select').click()
    await page.getByText(label, { exact: true }).click()
    await expect(selected).toHaveText(value)
  }
  await page.getByText('切换群聊').click()
  await expect(selected).toHaveText('auto')
})
