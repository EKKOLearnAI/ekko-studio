import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('associates an execution Agent next to attach button, switches back to smart match, and supports draft creation', async ({ page }) => {
  const errors: string[] = []
  const settingsRequests: Array<Record<string, unknown>> = []
  const createRequests: Array<Record<string, unknown>> = []

  const agents = [
    {
      id: 'agent-code',
      name: '代码助手',
      description: '负责编写与调试前端及后端代码',
      selection: { runtime: 'ekko', mode: 'scoped', profile: 'default', provider: 'fixture', model: 'test-model', reasoningEffort: '' },
    },
    {
      id: 'agent-writer',
      name: '文档助手',
      description: '负责产品文档与方案撰写',
      selection: { runtime: 'hermes', mode: 'scoped', profile: 'default', provider: 'fixture', model: 'test-model', reasoningEffort: '' },
    },
  ]

  const session = {
    id: 'person-main-agent-bind',
    title: '研发助理',
    bot_type: 'zhezhe',
    workspace: '/fixture/bot-agent',
    profile: 'default',
    source: 'builtin_agent',
    agent: 'ekko-agent',
    agent_preset: 'person',
    agent_mode: 'scoped',
    history_revision: 0,
    started_at: 1,
    last_active: 1,
  }
  const sessions = [session]
  let revision = 1
  const defaultAgentBySession: Record<string, string | null> = { [session.id]: null }

  const snapshotFor = (sessionId: string | null) => ({
    session: sessionId ? sessions.find(item => item.id === sessionId) ?? null : null,
    settings: {
      model: { profile: 'default', provider: 'fixture', model: 'test-model' },
      reasoningEffort: '',
      defaultAgentId: sessionId ? (defaultAgentBySession[sessionId] ?? null) : null,
      agents,
      workspace: session.workspace,
      timezone: 'Asia/Shanghai',
      maxSteps: 12,
      maxConcurrentTasks: 6,
      taskTimeoutMinutes: 60,
      compressionThreshold: null,
    },
    revision,
    busy: false,
    history_revision: 0,
    can_clear: false,
    inherits_global_model: true,
    reasoning_efforts: [],
    compression: { enabled: false, threshold: 0.8, globalThreshold: 0.8 },
    contextTokens: 16000,
    tasks: [],
    active_tasks: [],
    active_agent_task_count: 0,
    schedules: [],
    memories: [],
    interactions: [],
    flows: [],
  })

  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    localStorage.setItem('hermes_locale', 'zh')
    ;(window as any).__APP_VERSION__ = 'test'
  })
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.pathname === '/api/auth/me') return route.fulfill({ json: { user: { id: 1, username: 'fixture', role: 'super_admin' } } })
    if (url.pathname === '/api/auth/avatar') return route.fulfill({ json: { avatar: '' } })
    if (url.pathname.includes('/profiles')) return route.fulfill({ json: { profiles: [{ name: 'default', active: true }] } })
    if (url.pathname === '/api/studio/person/conversations' && request.method() === 'GET') {
      return route.fulfill({ json: { sessions, next_offset: null } })
    }
    if (url.pathname === '/api/studio/person/conversations' && request.method() === 'POST') {
      const body = request.postDataJSON()
      createRequests.push(body)
      const created = {
        ...session,
        id: 'person-main-created',
        title: body.title,
        bot_type: body.bot_type || 'zhezhe',
        last_active: 2,
      }
      sessions.unshift(created)
      defaultAgentBySession[created.id] = body.default_agent_id ?? null
      return route.fulfill({ json: created })
    }
    if (url.pathname === '/api/studio/person/settings' && request.method() === 'PUT') {
      const body = request.postDataJSON()
      settingsRequests.push(body)
      revision++
      if (body.session_id && Object.hasOwn(body, 'default_agent_id')) {
        defaultAgentBySession[body.session_id] = body.default_agent_id ?? null
      }
      const snap = snapshotFor(body.session_id || null)
      return route.fulfill({
        json: {
          settings: snap.settings,
          revision: snap.revision,
          inherits_global_model: snap.inherits_global_model,
          reasoning_efforts: snap.reasoning_efforts,
          compression: snap.compression,
          contextTokens: snap.contextTokens,
        },
      })
    }
    if (url.pathname === '/api/studio/person') {
      return route.fulfill({ json: snapshotFor(url.searchParams.get('session_id')) })
    }
    if (url.pathname === '/api/studio/workspace/directories') return route.fulfill({ json: { directories: [] } })
    return route.fulfill({ json: {} })
  })

  const entry = '/@fs/' + resolve('tests/e2e/fixtures/person-conversation-layout.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__person_agent_selector__', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html lang="zh"><body><div id="app"></div><script type="module" src="${entry}"></script></body></html>`,
  }))

  async function openSession(sessionId: string) {
    await page.waitForFunction(() => !!(window as any).personWorkspaceFixture)
    await page.evaluate(async id => {
      await (window as any).personWorkspaceFixture.router.push({ name: 'hermes.person', query: { session: id } })
    }, sessionId)
    await expect(page.locator('.person-agent-selector-button')).toBeVisible()
  }

  await page.goto('/__person_agent_selector__')
  await openSession(session.id)

  // Selector button sits immediately next to the attach (+) button in the input toolbar.
  const trigger = page.locator('.input-top-bar .person-agent-selector-button')
  await expect(trigger).toContainText('智能匹配')
  const orderOk = await page.locator('.input-top-bar').evaluate(bar => {
    const buttons = Array.from(bar.querySelectorAll('button'))
    const attachIndex = buttons.findIndex(btn => btn.classList.contains('toolbar-icon-button'))
    const selectorIndex = buttons.findIndex(btn => btn.classList.contains('person-agent-selector-button'))
    return attachIndex >= 0 && selectorIndex === attachIndex + 1
  })
  expect(orderOk).toBe(true)

  // Open popover and verify Smart Match + all configured execution agents are listed.
  await trigger.click()
  const popover = page.getByRole('radiogroup', { name: '关联智能体' })
  await expect(popover).toBeVisible()
  await expect(popover.getByRole('radio', { name: /智能匹配/ })).toHaveAttribute('aria-checked', 'true')
  await expect(popover.getByRole('radio', { name: /代码助手/ })).toBeVisible()
  await expect(popover.getByRole('radio', { name: /文档助手/ })).toBeVisible()

  // Select 代码助手 and verify persistence across reload.
  await popover.getByRole('radio', { name: /代码助手/ }).click()
  await expect(popover).toBeHidden()
  await expect(trigger).toContainText('代码助手')
  expect(settingsRequests.at(-1)).toMatchObject({ session_id: session.id, default_agent_id: 'agent-code' })

  await page.reload()
  await openSession(session.id)
  await expect(page.locator('.person-agent-selector-button')).toContainText('代码助手')

  // Switch back to Smart Match.
  await page.locator('.person-agent-selector-button').click()
  const reopened = page.getByRole('radiogroup', { name: '关联智能体' })
  await expect(reopened.getByRole('radio', { name: /代码助手/ })).toHaveAttribute('aria-checked', 'true')
  await reopened.getByRole('radio', { name: /智能匹配/ }).click()
  await expect(page.locator('.person-agent-selector-button')).toContainText('智能匹配')
  expect(settingsRequests.at(-1)).toMatchObject({ session_id: session.id, default_agent_id: null })

  // Draft new BOT conversation also exposes the selector and submits default_agent_id.
  await page.getByRole('button', { name: '新建 BOT 角色' }).click()
  const draftTrigger = page.locator('.person-agent-selector-button')
  await expect(draftTrigger).toContainText('智能匹配')
  await draftTrigger.click()
  await page.getByRole('radiogroup', { name: '关联智能体' }).getByRole('radio', { name: /文档助手/ }).click()
  await expect(draftTrigger).toContainText('文档助手')

  await page.locator('#person-conversation-name').fill('写作搭档')
  await page.locator('.input-textarea').fill('帮我写份需求说明')
  await page.locator('.input-textarea').press('Enter')
  await expect.poll(() => createRequests.length).toBe(1)
  expect(createRequests[0]).toMatchObject({ title: '写作搭档', default_agent_id: 'agent-writer' })
  await expect(page.locator('.person-agent-selector-button')).toContainText('文档助手')

  expect(errors).toEqual([])
})
