import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('preserves an unconfirmed native preset on timeout and retries the same selection', async ({ page }) => {
  const session = { id: 'person-main-fixture', title: 'Bot', bot_type: 'zhezhe', workspace: '/fixture', profile: 'default',
    source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped', history_revision: 0, started_at: 1, last_active: 1 }
  const snapshot = { session, settings: { model: { profile: 'default', provider: 'fixture', model: 'test-model' },
    agents: [], workspace: session.workspace, reasoningEffort: '', timezone: 'UTC', maxSteps: 12, maxConcurrentTasks: 6, taskTimeoutMinutes: 60 },
    revision: 1, busy: false, history_revision: 0, can_clear: false, inherits_global_model: true, reasoning_efforts: [],
    compression: { enabled: false, threshold: 0.8 }, contextTokens: 16000, tasks: [], active_tasks: [], schedules: [], memories: [], interactions: [], flows: [] }
  const writes: unknown[] = []
  await page.addInitScript(() => localStorage.setItem('hermes_locale', 'zh'))
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request(), path = new URL(request.url()).pathname
    let json: unknown = {}
    if (path === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (path.includes('/profiles')) json = { profiles: [{ name: 'default', active: true }] }
    else if (path.endsWith('/person/conversations')) json = { sessions: [session], next_offset: null }
    else if (path.endsWith('/person')) json = snapshot
    else if (path.endsWith('/person/agent-models')) json = { profiles: ['default'], groups: [] }
    else if (path.endsWith('/person/capabilities')) json = { native_allowed: true, agents: [{ runtime: 'pi', installed: true }] }
    else if (path.endsWith('/coding-agents/models')) json = { agents: [{ agentId: 'pi', name: 'Pi', status: 'ready', models: [{ id: 'fixture/pi', name: 'Pi test' }] }] }
    else if (path.endsWith('/person/settings')) {
      const body = request.postDataJSON()
      writes.push(body)
      if (writes.length === 1) return route.fulfill({ status: 409, json: { code: 'PERSON_NATIVE_MODEL_TIMEOUT', error: 'timeout' } })
      snapshot.settings.agents = body.agents
      snapshot.revision++
      json = snapshot
    } else if (path.includes('/messages/paginated')) json = { messages: [], total: 0, hasMore: false }
    else if (path.endsWith('/workspace/directories')) json = { directories: [] }
    await route.fulfill({ json })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/person-conversation-layout.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__native_timeout__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__native_timeout__')
  await page.locator('.person-header-actions').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: /智能体|Agents/ }).click()
  await page.getByRole('button', { name: /^添加\s*(?:Agent|智能体)$/ }).click()
  await page.getByRole('button', { name: 'Pi', exact: true }).click()
  const name = page.getByRole('textbox', { name: 'Agent 名称', exact: true })
  await name.fill('Pi bot')
  await page.locator('.field-wide textarea').fill('Test')
  await page.getByLabel('启动方式', { exact: true }).click()
  await page.locator('.n-base-select-option').filter({ hasText: /^全局$/ }).click()
  await page.locator('.native-model-trigger').click()
  await page.getByRole('menuitemradio', { name: /Pi test|fixture\/pi/ }).click()
  const save = page.getByRole('button', { name: '保存', exact: true })
  await save.click()
  await expect(page.locator('.person-agent-settings')).toContainText('模型加载失败')
  await expect(name).toHaveValue('Pi bot')
  await save.click()
  await expect(page.locator('.agent-card')).toContainText('Pi bot')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual(writes[0])
  expect(writes[1]).toMatchObject({ agents: [{ selection: { runtime: 'pi', mode: 'global', model: 'fixture/pi' } }] })
})
