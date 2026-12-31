import { test, expect, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'

async function openFixture(page: Page, failures = 0) {
  const requests: Record<string, any>[] = [], errors: string[] = []
  const projects = [{ id: 'existing-project', name: '已有项目' }]
  let created: Record<string, any> | null = null
  const settings = { model: { profile: 'default', provider: 'fixture', model: 'test-model' }, reasoningEffort: '', agents: [{ id: 'worker', name: 'Worker', description: '', selection: { runtime: 'ekko', mode: 'scoped', profile: 'default', provider: 'fixture', model: 'test-model' } }], workspace: '', timezone: 'Asia/Shanghai', maxSteps: 12, maxConcurrentTasks: 6, taskTimeoutMinutes: 60, compressionThreshold: null }
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => { localStorage.setItem('hermes_locale', 'zh'); (window as any).__APP_VERSION__ = 'test' })
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const u = new URL(route.request().url())
    if (u.pathname === '/api/studio/person/projects') {
      const project = { id: 'created-project', name: route.request().postDataJSON().name }
      projects.push(project)
      return route.fulfill({ json: project })
    }
    if (u.pathname === '/api/studio/person/conversations' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON(); requests.push(body)
      if (failures-- > 0) return route.fulfill({ status: 409, json: { code: 'WORKSPACE_UNAVAILABLE', error: 'Failed to create the default Bot workspace: permission denied' } })
      created = { id: 'person-main-created', title: body.title, project_id: body.project_id ?? null, project_name: projects.find(p => p.id === body.project_id)?.name ?? null, workspace: body.workspace || '/fixture/.ekko/workspace/default/person-main-created', bot_type: body.bot_type, profile: 'default', source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped', history_revision: 0, started_at: 1, last_active: 1 }
      return route.fulfill({ json: created })
    }
    let json: any = {}
    if (u.pathname === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (u.pathname === '/api/auth/avatar') json = { avatar: '' }
    else if (u.pathname === '/api/studio/person/conversations') json = { sessions: created ? [created] : [], next_offset: null }
    else if (u.pathname === '/api/studio/person') json = { projects, session: u.searchParams.get('session_id') ? created : null, settings: { ...settings, workspace: created?.workspace || '' }, revision: 0, busy: false, history_revision: 0, can_clear: false, inherits_global_model: true, reasoning_efforts: [], compression: { enabled: false, threshold: 0.8, globalThreshold: 0.8 }, contextTokens: 16000, tasks: [], schedules: [], memories: [], interactions: [], flows: [], active_tasks: [] }
    else if (u.pathname === '/api/studio/workspace/directories') json = { directories: [] }
    else if (u.pathname === '/api/studio/workspace/folders') json = { base: '/fixture', current: '', folders: [{ name: 'manual', path: 'manual', fullPath: '/fixture/manual' }] }
    else if (u.pathname === '/api/studio/person/models') json = { groups: [] }
    return route.fulfill({ json })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/person-workspace.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__person_workspace__', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><script type="module" src="${entry}"></script></body></html>` }))
  await page.goto('/__person_workspace__')
  await expect(page.locator('.person-new-name-input')).toBeVisible()
  return { requests, errors }
}
async function screenshot(page: Page, name: string) {
  if (!process.env.BOT_WORKSPACE_EVIDENCE_DIR) return
  await mkdir(process.env.BOT_WORKSPACE_EVIDENCE_DIR, { recursive: true })
  await page.screenshot({ path: resolve(process.env.BOT_WORKSPACE_EVIDENCE_DIR, name + '.png'), animations: 'disabled' })
}
const folder = (page: Page) => page.locator('.bot-draft-row').getByRole('button', { name: '工作区', exact: true })
async function selectWorkspace(page: Page, value: string) {
  await folder(page).click()
  await page.locator('.folder-path-input input').fill(value)
  await expect(page.getByRole('button', { name: '确定', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '确定', exact: true }).click()
  await expect(page.locator('.n-dialog')).toHaveCount(0)
}

test('creates without opening the workspace picker and sends the first message at a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { requests, errors } = await openFixture(page)
  await page.locator('.new-chat-compose textarea').fill('使用默认工作区')
  await expect(folder(page)).toContainText('默认')
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
  await screenshot(page, 'default-draft-390')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]).not.toHaveProperty('workspace')
  await expect.poll(() => page.evaluate(() => (window as any).personWorkspaceFixture.sent)).toEqual(['使用默认工作区'])
  await expect(page.locator('.n-dialog')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('selects a project or creates one inline without losing the Bot draft', async ({page}) => {
  const { requests } = await openFixture(page)
  const picker = page.locator('.person-project-picker')
  const select = picker.getByRole('button', { name: /所属项目/ })
  await expect(select).toContainText('未选择')
  await page.locator('.new-chat-compose textarea').fill('项目里的第一条消息')
  await select.click()
  await page.getByText('已有项目', {exact:true}).click()
  await expect(select).toContainText('已有项目')
  await select.click()
  await page.getByText('＋ 新建项目', {exact:true}).click()
  await picker.getByPlaceholder('项目名称').fill('客户门户')
  await expect(page.getByRole('button', {name:'发送',exact:true})).toBeDisabled()
  await picker.getByRole('button',{name:'新建项目',exact:true}).click()
  await expect(select).toContainText('客户门户')
  await selectWorkspace(page, '/fixture/customer-portal-frontend')
  await expect(folder(page)).toContainText('customer-portal-frontend')
  await page.getByRole('textbox', { name: 'BOT名称', exact: true }).fill('产品助手')
  await page.locator('.new-chat-intro h1').click()
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    const fields = await Promise.all([page.locator('.person-new-name-input'), select, folder(page)].map(f => f.boundingBox()))
    const [name, project, workspace] = fields.map(box => box!)
    expect(Math.max(name.y, project.y, workspace.y) - Math.min(name.y, project.y, workspace.y)).toBeLessThan(2)
    expect(name.x + name.width).toBeLessThanOrEqual(project.x + 1)
    expect(project.x + project.width).toBeLessThanOrEqual(workspace.x + 1)
    expect(workspace.x + workspace.width).toBeLessThanOrEqual(width)
    await screenshot(page, 'bot-fields-' + width)
  }
  await expect(page.locator('.new-chat-compose textarea')).toHaveValue('项目里的第一条消息')
  await page.getByRole('button', {name:'发送',exact:true}).click()
  await expect.poll(() => requests[0]).toMatchObject({ title: '产品助手', project_id: 'created-project', workspace: '/fixture/customer-portal-frontend' })
  await expect(page.locator('.person-project-heading')).toContainText('客户门户')
})

test('clears the duplicate name warning when switching projects and retries with the same Bot draft', async ({ page }) => {
  const { requests, errors } = await openFixture(page)
  await page.route('**/person/conversations', route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON().project_id) return route.fallback()
    return route.fulfill({ status: 409, json: { code: 'PERSON_BOT_NAME_EXISTS', error: 'A BOT with this name already exists' } })
  })
  const name = page.getByRole('textbox', { name: 'BOT名称', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await name.fill('产品助手')
  await page.locator('.new-chat-compose textarea').fill('接着写')
  await send.click()
  await expect(page.locator('#person-bot-name-error')).toContainText('不能重名')
  await page.getByRole('button', { name: /所属项目/ }).click()
  await page.getByText('已有项目', { exact: true }).click()
  await expect(page.locator('#person-bot-name-error')).toHaveCount(0)
  await expect(name).toHaveValue('产品助手')
  await expect(page.locator('.new-chat-compose textarea')).toHaveValue('接着写')
  await send.click()
  await expect.poll(() => requests[0]).toMatchObject({ title: '产品助手', project_id: 'existing-project' })
  await expect.poll(() => page.evaluate(() => (window as any).personWorkspaceFixture.sent)).toEqual(['接着写'])
  expect(errors).toEqual([])
})

test('preserves manual directory selection in the create request', async ({ page }) => {
  const { requests, errors } = await openFixture(page)
  await selectWorkspace(page, '/fixture/manual')
  await folder(page).click()
  await expect(page.locator('.folder-path-input input')).toHaveValue('/fixture/manual')
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.locator('.new-chat-compose textarea').fill('使用手动目录')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0].workspace).toBe('/fixture/manual')
  await expect.poll(() => page.evaluate(() => (window as any).personWorkspaceFixture.sent)).toEqual(['使用手动目录'])
  expect(errors).toEqual([])
})

test('allows clearing a draft selection back to automatic default', async ({ page }) => {
  const { requests, errors } = await openFixture(page)
  await selectWorkspace(page, '/fixture/manual')
  await folder(page).click()
  await expect(page.getByText('不选择目录时，会像单聊一样自动创建独立工作区，也可以在此手动选择目录。', { exact: true })).toBeVisible()
  await page.locator('.folder-path-input input').fill('')
  await expect(page.getByRole('button', { name: '确定', exact: true })).toBeEnabled()
  await screenshot(page, 'clear-to-default')
  await page.getByRole('button', { name: '确定', exact: true }).click()
  await page.locator('.new-chat-compose textarea').fill('回到默认工作区')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]).not.toHaveProperty('workspace')
  expect(errors).toEqual([])
})

test('shows provisioning failure, retains the draft and supports retry', async ({ page }) => {
  const { requests, errors } = await openFixture(page, 1)
  await page.locator('.new-chat-compose textarea').fill('保留此消息重试')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.person-alert')).toContainText('Failed to create the default Bot workspace: permission denied')
  await expect(page.locator('.new-chat-compose textarea')).toHaveValue('保留此消息重试')
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
  await screenshot(page, 'provisioning-failure')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => requests.length).toBe(2)
  await expect.poll(() => page.evaluate(() => (window as any).personWorkspaceFixture.sent)).toEqual(['保留此消息重试'])
  expect(errors).toEqual([])
})
