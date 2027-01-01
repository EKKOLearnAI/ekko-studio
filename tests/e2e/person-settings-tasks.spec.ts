import { dragTaskToEdge, hoverShortcut } from './fixtures/person-task-dock'
import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { mockPersonResume } from './fixtures/person-resume'
import type { PersonTask, PersonTimelineItem } from '../../packages/client/src/api/person'

async function setup(page: Page, mode: 'empty' | 'smart' | 'assigned' = 'empty', resume = false) {
  const errors: string[] = [], queries: Record<string, unknown>[] = [], actions: Record<string, unknown>[] = []
  const sessions = ['大厨', '空 Bot'].map((title, index) => ({ id: `person-main-${index}`, title, bot_type: 'dachu',
    workspace: `/fixture/${index}`, profile: 'default', source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped', history_revision: 0, started_at: 1, last_active: 1 }))
  const tasks: PersonTask[] = ['检查接口', '生成页面'].map((title, index) => ({ id: `task-${index}`, title, summary: `${title}的任务记录`,
    session_id: sessions[0].id, session_title: sessions[0].title, status: 'open', revision: 1, updated_at: 1000 + index,
    execution_id: `execution-${index}`, execution_state: index ? 'running' : 'finished', running: !!index,
    selection_json: JSON.stringify({ runtime: 'codex', profile: 'default', mode: 'scoped', provider: 'fixture', model: 'test-model' }), completion_evidence: '' }))
  const state = { fail: false, omitFromRecent: false, running: false }
  const agents = (mode === 'empty' ? [] : ['开发助手', '文档助手']).map((name, index) => ({
    id: `agent-${index + 1}`, name, description: '', selection: JSON.parse(tasks[0].selection_json),
  }))
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => localStorage.setItem('hermes_locale', 'zh'))
  let card: PersonTimelineItem | undefined
  const socket = await mockPersonResume(page, sessionId => {
    const items = card?.task?.session_id === sessionId ? [card] : []
    return { messages: [], personFlows: { flows: [], active_flows: [], active_flow_count: 0, history_cleared_at: 0,
      card_updates: items, timeline: { items, has_more: false, before: null, history_revision: 0 } } }
  })
  function updateTitle(title: string, status = 'running') {
    if (!card?.task) throw new Error('No manual task')
    card.task.title = title
    card.task.state = status
    tasks.find(task => task.id === card!.id)!.title = title
    socket.publish(card.task.session_id)
  }
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request(), url = new URL(request.url())
    let json: unknown = {}
    if (url.pathname === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (url.pathname === '/api/auth/avatar') json = { avatar: '' }
    else if (url.pathname.includes('/profiles')) json = { profiles: [{ name: 'default', active: true }] }
    else if (url.pathname === '/api/studio/person/conversations') json = { sessions, next_offset: null }
    else if (url.pathname === '/api/studio/person') {
      const session = sessions.find(session => session.id === url.searchParams.get('session_id'))
      json = { session: session || null, settings: { model: { profile: 'default', provider: 'fixture', model: 'test-model' }, agents, defaultAgentId: mode === 'assigned' ? 'agent-2' : null, workspace: session?.workspace || '', timezone: 'Asia/Shanghai', maxSteps: 12, maxConcurrentTasks: 6, taskTimeoutMinutes: 60, compressionThreshold: null },
        revision: 0, busy: false, history_revision: 0, can_clear: false, inherits_global_model: true, reasoning_efforts: [], compression: { enabled: false, threshold: .8, globalThreshold: .8 }, contextTokens: 16000,
        tasks: tasks.filter(task => task.session_id === session?.id && (!state.omitFromRecent || task.id !== card?.id)), active_tasks: state.running && card ? [tasks[0]] : [], active_agent_task_count: state.running && card ? 1 : 0, schedules: [], memories: [], interactions: [], flows: [] }
    } else if (url.pathname === '/api/studio/person/tasks/query') {
      const query = request.postDataJSON(); queries.push(query)
      if (state.fail) return route.fulfill({ status: 503, json: { error: 'fixture unavailable' } })
      json = { tasks: tasks.filter(task => task.session_id === query.session_id && (!query.status || task.status === query.status) && (!query.search || task.title.includes(query.search))) }
    } else if (url.pathname === '/api/studio/person/tasks/apply') {
      const action = request.postDataJSON(); actions.push(action)
      if (action.action === 'create_manual') {
        const task = { ...tasks[0], id: 'manual-1', title: action.input[0].text.split('\n')[0], summary: action.input[0].text, execution_id: 'manual-run', manual_control: 1 }
        tasks.unshift(task)
        const timestamp = Date.now()
        card = { kind: 'task', id: task.id, timestamp, cursor: 'manual-cursor', task: {
          id: task.id, title: task.title, created_at: timestamp, session_id: task.session_id,
          agent: 'codex', summary: task.summary, state: state.running ? 'running' : 'queued',
        } }
        return route.fulfill({ json: { task, card } })
      }
      const task = tasks.find(task => task.id === action.task_id)!
      task.revision++
      if (action.action === 'handoff') task.manual_control = 0
      else if (action.action === 'stop') { task.execution_state = 'interrupted'; task.running = false }
      else task.status = action.action === 'close' ? 'closed' : 'open'
      json = { task }
    } else if (/\/person\/tasks\/[^/]+\/chat$/.test(url.pathname)) {
      const task = tasks.find(task => url.pathname.includes(`/${task.id}/`))!
      const session = { ...sessions[0], id: `person-task-${task.id}`, title: task.title, source: 'coding_agent', agent: 'codex' }
      const execution = { id: task.execution_id, session_id: session.id, state: 'finished', created_at: 1 }
      json = { task, session, execution, executions: [execution], pending: [], canInsert: false, canRemove: false }
    } else if (url.pathname.includes('/messages/paginated')) json = { messages: [], total: 0, hasMore: false }
    else if (url.pathname === '/api/studio/workspace/directories') json = { directories: [] }
    await route.fulfill({ json })
  })
  await openFixture(page, 'person-conversation-layout', resume)
  await expect(page.locator('.person-title')).toHaveText('大厨')
  return { errors, queries, actions, state, updateTitle, socket, sessions }
}

async function openFixture(page: Page, fixture: string, resume = false) {
  const entry = '/@fs/' + resolve(`tests/e2e/fixtures/${fixture}.ts`).replaceAll('\\', '/').replace(/^\//, '')
  await page.route(url => url.pathname === '/__settings_tasks__', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><script type="module" src="${entry}"></script></body></html>` }))
  await page.goto(resume ? '/__settings_tasks__?resume=1' : '/__settings_tasks__')
}
async function openTasks(page: Page) {
  await page.locator('.person-header-actions').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: '任务', exact: true }).click()
}

test('opens task chat during a burst of slow sidebar reads and refreshes the list once afterwards', async ({ page }) => {
  const { errors, socket, sessions } = await setup(page, 'empty', true)
  await openTasks(page)
  await expect(page.locator('.person-settings-tasks .task-title')).toHaveCount(2)
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  await page.route(url => url.pathname === '/api/studio/person/conversations', async route => {
    const call = ++reads
    const snapshot = sessions.map(session => ({ ...session }))
    if (call === 1) await slow
    await route.fulfill({ json: { sessions: snapshot, next_offset: null } })
  })
  try {
    socket.publish(sessions[0].id)
    await expect.poll(() => reads).toBe(1)
    sessions[1].title = '最新名称'
    for (let i = 0; i < 6; i++) socket.publish(sessions[0].id)
    const detail = page.waitForRequest('**/api/studio/person/tasks/task-0/chat')
    await page.locator('.person-settings-tasks .task-title').first().click()
    expect((await detail).headers()['x-request-id']).toBeTruthy()
    await expect(page.locator('.task-chat-heading .task-identity-title')).toHaveText('检查接口')
    await expect(page.locator('.person-task-chat textarea').first()).toBeVisible()
    expect(socket.requested).toContain('person-task-task-0')
    expect(reads).toBe(1)
  } finally { release() }
  await expect(page.locator('.person-sidebar')).toContainText('最新名称')
  expect(reads).toBe(2)
  expect(errors).toEqual([])
})

test('retries a failed task detail read without starting a premature resume', async ({ page }) => {
  const { errors, socket } = await setup(page, 'empty', true)
  await openTasks(page)
  await page.route('**/person/tasks/task-0/chat', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }), { times: 1 })
  await page.locator('.person-settings-tasks .task-title').first().click()
  const panel = page.locator('.person-task-chat')
  await expect(panel.locator('.task-chat-alert')).toContainText('任务加载失败')
  expect(socket.requested).not.toContain('person-task-task-0')
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(panel.locator('textarea').first()).toBeVisible()
  expect(socket.requested).toContain('person-task-task-0')
  expect(errors).toEqual([])
})

test('moves Bot tasks into settings with search, filtering, status changes and task conversation access', async ({ page }, testInfo) => {
  const { errors, queries, actions } = await setup(page)
  const header = page.locator('.person-header-actions')
  for (const name of ['任务', '协作流程']) await expect(header.getByRole('button', { name, exact: true })).toHaveCount(0)
  await openTasks(page)
  await expect(page.getByRole('tab', { name: '任务', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.session-tasks-drawer')).toHaveCount(0)
  const panel = page.locator('.person-settings-tasks')
  await expect(panel.locator('.task-title')).toHaveText(['检查接口', '生成页面'])
  await panel.getByRole('button', { name: '搜索任务或会话', exact: true }).click()
  await panel.getByRole('textbox', { name: '搜索任务或会话', exact: true }).fill('检查')
  await expect(panel.locator('.task-title')).toHaveText(['检查接口'])
  await panel.getByRole('button', { name: '修改任务状态：检查接口', exact: true }).filter({ visible: true }).click()
  await page.getByRole('menuitem', { name: '已关闭', exact: true }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(panel.locator('.task-row')).toContainText('已关闭')
  await panel.getByRole('button', { name: '筛选任务状态', exact: true }).click()
  await page.getByRole('menuitem', { name: '未完成', exact: true }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(panel).toContainText('没有符合条件的任务')
  await panel.getByRole('button', { name: '筛选任务状态', exact: true }).click()
  await page.getByRole('menuitem', { name: '已关闭', exact: true }).click()
  await expect(panel.locator('.task-title')).toHaveText(['检查接口'])
  await testInfo.attach('tasks-in-settings', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await panel.getByRole('button', { name: '在会话中查看：检查接口', exact: true }).click()
  await expect(page.locator('.task-chat-heading .task-identity-title')).toHaveText('检查接口')
  await expect(page.locator('.person-workspace-drawer')).toHaveCount(0)
  expect(queries.every(query => query.session_id === 'person-main-0')).toBe(true)
  expect(actions).toMatchObject([{ task_id: 'task-0', action: 'close', expected_revision: 1 }])
  expect(errors).toEqual([])
})

test('keeps loading, retry, stop and empty task states usable in narrow settings', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { errors, queries, actions, state } = await setup(page)
  state.fail = true
  await openTasks(page)
  const panel = page.locator('.person-settings-tasks')
  await expect(panel).toContainText('任务加载失败')
  state.fail = false
  await panel.getByRole('button', { name: '重试', exact: true }).click()
  await expect(panel.locator('.task-title')).toHaveCount(2)
  await panel.getByRole('button', { name: '停止任务', exact: true }).click()
  await expect(panel.getByRole('button', { name: '停止任务', exact: true })).toHaveCount(0)
  await expect(panel.locator('.task-row').filter({ hasText: '生成页面' })).toContainText('已中断')
  expect(await panel.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(false)
  await testInfo.attach('tasks-in-settings-mobile', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await page.keyboard.press('Escape')
  await page.evaluate(() => (window as any).personWorkspaceFixture.router.push({ name: 'hermes.person', query: { session: 'person-main-1' } }))
  await expect(page.locator('.person-title')).toHaveText('空 Bot')
  await openTasks(page)
  await expect(panel).toContainText('会话中记录的任务会显示在这里')
  expect(queries.at(-1)?.session_id).toBe('person-main-1')
  expect(actions).toMatchObject([{ task_id: 'task-1', action: 'stop', execution_id: 'execution-1' }])
  expect(errors).toEqual([])
})

test('retains the ordinary chat task drawer when sharing its list with settings', async ({ page }) => {
  const changes: unknown[] = []
  const task = { id: 'ordinary-task', title: '普通聊天任务', summary: '保留现有抽屉行为', session_id: 'session-a', session_title: '普通会话', profile: 'default', source: 'builtin_agent', agent: 'ekko-agent', status: 'open', updated_at: 1000, message_id: 12 }
  await page.addInitScript(() => localStorage.setItem('hermes_locale', 'zh'))
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request(), url = new URL(request.url())
    if (request.method() === 'PATCH') { changes.push(request.postDataJSON()); task.status = request.postDataJSON().status }
    await route.fulfill({ json: url.pathname === '/api/studio/session-tasks' ? { tasks: [task], total: 1, has_more: false } : {} })
  })
  await openFixture(page, 'session-tasks-drawer')
  const drawer = page.locator('.session-tasks-drawer')
  await expect(drawer.locator('.task-count')).toHaveText('1')
  await expect(drawer.getByRole('link', { name: '在会话中查看：普通聊天任务', exact: true })).toHaveAttribute('href', '/session/session-a?profile=default&message=12')
  await drawer.getByRole('button', { name: '修改任务状态：普通聊天任务', exact: true }).filter({ visible: true }).click()
  await page.getByRole('menuitem', { name: '已完成', exact: true }).click()
  await expect(drawer.locator('.task-row')).toContainText('已完成')
  expect(changes).toEqual([{ status: 'completed', expected_updated_at: 1000 }])
})

async function openAddMenu(page: Page) {
  await page.locator('.person-compose').getByRole('button', { name: '添加', exact: true }).click()
  const items = page.getByRole('menuitem')
  await expect(items).toHaveText(['新建任务', '添加媒体'])
  return items
}

test('Smart Match asks for a one-off Agent and needs no handoff after sending', async ({ page }) => {
  const { errors, actions } = await setup(page, 'smart')
  const drawer = page.locator('.person-task-chat')
  const choices = page.getByRole('radiogroup', { name: '选择任务智能体' })
  const settings: string[] = []
  page.on('request', request => {
    if (request.url().includes('/person/settings') && request.method() !== 'GET') settings.push(request.url())
  })
  await expect(page.locator('.person-header-actions').getByRole('button', { name: '新建任务' })).toHaveCount(0)
  await (await openAddMenu(page)).first().click()
  await expect(choices).toBeVisible()
  await expect(choices.getByRole('radio')).toHaveCount(2)
  await expect(drawer).toHaveCount(0)
  await choices.getByRole('radio', { name: '文档助手' }).click()
  await expect(drawer.locator('.empty-state')).toHaveText('开始与 文档助手 对话')
  await expect(drawer.locator('.n-select')).toHaveCount(0)
  await drawer.locator('.task-chat-close').click()
  await expect(drawer).toHaveCount(0)
  expect(actions).toHaveLength(0)
  await (await openAddMenu(page)).first().click()
  await choices.getByRole('radio', { name: '开发助手' }).click()
  await expect(drawer.locator('.empty-state')).toHaveText('开始与 开发助手 对话')
  await expect(page.locator('.person-agent-selector-button')).toContainText('智能匹配')
  expect(settings).toEqual([])
  await drawer.locator('textarea').fill('分析登录失败')
  await drawer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(drawer.locator('.task-identity-title')).toHaveText('分析登录失败')
  await expect(drawer.getByRole('button', { name: '交还 Bot' })).toHaveCount(0)
  await expect(drawer.locator('textarea')).toBeVisible()
  expect(actions).toMatchObject([{ action: 'create_manual', session_id: 'person-main-0', agent_id: 'agent-1', input: [{ type: 'text', text: '分析登录失败' }] }])
  await expect(drawer.locator('textarea')).toHaveAttribute('placeholder', '输入消息... (Enter 发送，Shift+Enter 换行)')
  await drawer.locator('.task-chat-close').click()
  await expect(drawer).toHaveCount(0)
  expect(actions).toHaveLength(1)
  expect(errors).toEqual([])
})

test('new tasks use the centered chat empty state and the same surface as the composer', async ({ page }, testInfo) => {
  const { errors, actions } = await setup(page, 'assigned')
  await (await openAddMenu(page)).first().click()
  const panel = page.locator('.person-task-chat')
  await expect(panel.locator('.empty-logo')).toBeVisible()
  await expect(panel).not.toHaveClass(/person-task-panel-enter-active/)
  await expect(panel.locator('.virtual-message-list-host')).toHaveText('开始与 文档助手 对话')
  await expect(panel.locator('textarea')).toHaveAttribute('placeholder', '输入消息... (Enter 发送，Shift+Enter 换行)')
  const backgrounds = new Set<string>()
  for (const [brightness, width] of [['dark', 1440], ['light', 390]] as const) {
    await page.setViewportSize({ width, height: 820 })
    await page.evaluate(brightness => (window as any).personWorkspaceFixture.theme.previewThemeSettings({ brightness }), brightness)
    const list = panel.locator('.virtual-message-list')
    const background = await list.evaluate(el => getComputedStyle(el).backgroundColor)
    backgrounds.add(background)
    await expect(panel.locator('.chat-input-area')).toHaveCSS('background-color', background)
    const [area, logo, label] = await Promise.all([list, panel.locator('.empty-logo'), panel.locator('.empty-state p')].map(
      locator => locator.evaluate(el => el.getBoundingClientRect().toJSON()),
    ))
    expect(Math.abs(logo.x + logo.width / 2 - (area.x + area.width / 2))).toBeLessThan(1)
    expect(Math.abs((logo.top + label.bottom) / 2 - (area.y + area.height / 2))).toBeLessThan(1)
    await testInfo.attach('task-draft-' + brightness, { body: await panel.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  }
  expect(backgrounds.size).toBe(2)
  expect(actions).toHaveLength(0)
  expect(errors).toEqual([])
})

test('an assigned Agent opens immediately and receives the task without a second picker', async ({ page }) => {
  const { errors, actions } = await setup(page, 'assigned')
  await (await openAddMenu(page)).first().click()
  await expect(page.locator('.person-agent-popover')).not.toBeVisible()
  const drawer = page.locator('.person-task-chat')
  await expect(drawer.locator('.empty-state')).toHaveText('开始与 文档助手 对话')
  await expect(drawer.locator('.n-select')).toHaveCount(0)
  expect(actions).toHaveLength(0)
  const picking = page.waitForEvent('filechooser')
  await drawer.getByRole('button', { name: '添加附件', exact: true }).click()
  await (await picking).setFiles([])
  await expect(page.getByRole('menuitem')).toHaveCount(0)
  await drawer.locator('textarea').fill('生成文档')
  await drawer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(drawer.locator('.task-identity-title')).toHaveText('生成文档')
  expect(actions).toMatchObject([{ action: 'create_manual', session_id: 'person-main-0', agent_id: 'agent-2' }])
  expect(errors).toEqual([])
})

test('mobile Add media opens the original file picker and task creation without Agents offers setup', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 820 })
  const { errors, actions } = await setup(page)
  const menu = await openAddMenu(page)
  const picking = page.waitForEvent('filechooser')
  await menu.last().click()
  const picker = await picking
  expect(picker.isMultiple()).toBe(true)
  await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
  await expect(page.locator('.person-compose .attachment-preview')).toContainText('notes.txt')
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await (await openAddMenu(page)).first().click()
  await expect(page.getByRole('dialog', { name: '请先添加执行智能体' })).toBeVisible()
  expect(actions).toHaveLength(0)
  expect(errors).toEqual([])
})

test('cancelling or switching Bots drops a one-off task choice and preserves the main composer', async ({ page }) => {
  const { errors, actions } = await setup(page, 'smart')
  const input = page.locator('.person-compose textarea')
  await input.fill('待发送的 Bot 草稿')
  const choices = page.getByRole('radiogroup', { name: '选择任务智能体' })
  await (await openAddMenu(page)).first().click()
  await expect(choices).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(choices).toBeHidden()
  await expect(input).toHaveValue('待发送的 Bot 草稿')
  await page.locator('.person-agent-selector-button').click()
  await expect(page.getByRole('radio', { name: /智能匹配/ })).toHaveAttribute('aria-checked', 'true')
  await input.click()
  await (await openAddMenu(page)).first().click()
  await expect(choices).toBeVisible()
  await page.evaluate(() => (window as any).personWorkspaceFixture.router.push({ name: 'hermes.person', query: { session: 'person-main-1' } }))
  await expect(page.locator('.person-title')).toHaveText('空 Bot')
  await expect(choices).toBeHidden()
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  expect(actions).toHaveLength(0)
  expect(errors).toEqual([])
})

for (const { mode, width } of [
  { mode: 'assigned', width: 1280 }, { mode: 'smart', width: 1280 }, { mode: 'assigned', width: 390 },
] as const) {
  test(`new task keeps Bot content steady throughout panel entry (${mode}, ${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await setup(page, mode)
    const menu = await openAddMenu(page)
    await page.evaluate(() => {
      const layout = document.querySelector<HTMLElement>('.person-chat-layout')!
      const main = layout.querySelector<HTMLElement>('.person-chat-main')!
      const initial = main.getBoundingClientRect()
      const frames: { shift: number; scroll: number; blank: boolean }[] = []
      ;(window as any).taskPanelFrames = frames
      function sample() {
        const drawer = layout.querySelector<HTMLElement>('.person-task-chat')
        const rect = main.getBoundingClientRect()
        const covered = drawer && drawer.getBoundingClientRect().left <= initial.left + 1 && Number(getComputedStyle(drawer).opacity) >= .99
        frames.push({ shift: Math.round(Math.abs(rect.x - initial.x) + Math.abs(rect.y - initial.y)), scroll: layout.scrollLeft,
          blank: !covered && getComputedStyle(main).visibility === 'hidden' })
        if (!drawer || drawer.classList.contains('person-task-panel-enter-active')) requestAnimationFrame(sample)
      }
      sample()
    })
    await menu.first().click()
    if (mode === 'smart') await page.getByRole('radio', { name: '开发助手' }).click()
    const panel = page.locator('.person-task-chat')
    await expect(panel.locator('textarea')).toBeVisible()
    await expect(panel).not.toHaveClass(/person-task-panel-enter-active/)
    if (width > 768) await expect(panel.locator('textarea')).toBeFocused()
    const frames = await page.evaluate(() => (window as any).taskPanelFrames)
    expect(frames.filter((frame: any) => frame.shift || frame.scroll || frame.blank)).toEqual([])
  })
}

test('a manual task card survives close and reload, updates in place and opens the latest task conversation', async ({ page }, testInfo) => {
  const { actions, errors, updateTitle, state } = await setup(page, 'assigned', true)
  await page.evaluate(() => (window as any).personWorkspaceFixture.theme.previewThemeSettings({ brightness: 'dark' }))
  const panel = page.locator('.person-task-chat')
  const card = page.locator('.person-chat-surface .person-task-return-card')
  const message = page.locator('.person-chat-surface .message.assistant').filter({ has: page.locator('.message-bubble .person-task-return-card') })
  const author = message.locator('.assistant-message-author')
  const opened: string[] = []
  page.on('request', request => {
    if (request.url().includes('/person/tasks/manual-1/chat')) opened.push(new URL(request.url()).search)
  })
  await (await openAddMenu(page)).first().click()
  await expect(card).toHaveCount(0)
  await panel.locator('textarea').fill('帮我看看登录页面，验证码一直超时\n请检查重试逻辑。')
  await panel.getByRole('button', { name: '发送', exact: true }).click()
  await expect(panel.locator('.task-identity-title')).toContainText('帮我看看登录页面')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  await expect(card).toHaveCount(1)
  await expect(author.locator('.message-author-name')).toHaveText('大厨')
  await expect(author.getByRole('img', { name: '大厨' })).toHaveAttribute('src', /\/person\/dachu\/idle\.png$/)
  await expect(message.locator('.message-time')).not.toBeEmpty()
  const bubble = message.locator('.message-bubble')
  await expect(bubble).toHaveCSS('width', '520px')
  await expect(card.locator('.task-return-title')).toContainText('帮我看看登录页面')
  await expect(card.locator('.task-return-logo')).toHaveAttribute('alt','Codex')
  await expect(card.getByRole('status')).toHaveText('排队中')
  await card.locator('summary').click()
  await expect(card.locator('details')).toHaveJSProperty('open', true)
  await expect(card.locator('.task-return-description')).toHaveText('帮我看看登录页面，验证码一直超时\n请检查重试逻辑。')
  await expect(panel).toHaveCount(0)
  const original = await card.elementHandle()
  updateTitle('修复登录验证码超时')
  await expect(card.locator('.task-return-title')).toHaveText('修复登录验证码超时')
  expect(await original!.evaluate(el => el.isConnected)).toBe(true)
  await expect(card.getByRole('status')).toHaveText('执行中')
  await expect(card.locator('details')).toHaveJSProperty('open', true)
  await expect(bubble).toHaveCSS('width', '520px')
  await testInfo.attach('manual-task-message', { body: await message.locator('.msg-body').screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  state.omitFromRecent = true
  await page.reload()
  await expect(card).toHaveCount(1)
  await expect(author.locator('.message-author-name')).toHaveText('大厨')
  await expect(card).toContainText('修复登录验证码超时')
  await expect(bubble).toHaveCSS('width', '520px')
  await testInfo.attach('collapsed-task-message', { body: await message.locator('.msg-body').screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await expect(page.locator('.person-chat-surface .empty-state')).toHaveCount(0)
  const reopen = opened.length
  await card.locator('.task-return-title').click()
  await expect(panel.locator('.task-identity-title')).toHaveText('修复登录验证码超时')
  // Only opening must resolve the latest execution. A subsequent live refresh
  // should retain the conversation that the user is currently reading.
  expect(opened[reopen]).toBe('')
  await expect(panel.locator('textarea')).toBeEnabled()
  updateTitle('处理登录验证码超时', 'finished')
  await expect(panel.locator('.task-identity-title')).toHaveText('处理登录验证码超时')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  await expect(card).toHaveCount(1)
  await expect(card.getByRole('status')).toHaveText('已完成')
  expect(opened.at(-1)).toBe('?execution_id=manual-run')
  expect(actions).toHaveLength(1)
  await page.locator('.person-sidebar .session-item').filter({ hasText: '空 Bot' }).dragTo(page.locator('.person-panes'))
  await expect(page.locator('.person-chat-surface')).toHaveCount(2)
  await expect(author.locator('.message-author-name')).toHaveText('大厨')
  await expect.poll(() => bubble.evaluate(el => el.clientWidth)).toBeLessThan(520)
  expect(await message.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(errors).toEqual([])
})

test('a running task in an empty Bot chat stays clear of the activity indicator on mobile', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { state } = await setup(page, 'assigned', true)
  state.running = true
  await (await openAddMenu(page)).first().click()
  const panel = page.locator('.person-task-chat')
  await panel.locator('textarea').fill('新建登录页面')
  await panel.getByRole('button', { name: '发送', exact: true }).click()
  await expect(panel.locator('.task-identity-title')).toHaveText('新建登录页面')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  const card = page.locator('.person-task-return-card')
  const indicator = page.locator('.person-task-island')
  await expect(indicator).toBeVisible()
  await expect(card).toBeVisible()
  const message = page.locator('.person-chat-surface .message.assistant').filter({ has: page.locator('.message-bubble .person-task-return-card') })
  await expect(message.locator('.assistant-message-author')).toHaveText('大厨')
  const top = await message.evaluate(el => el.getBoundingClientRect().top)
  expect(top).toBeGreaterThanOrEqual(await indicator.evaluate(el => el.getBoundingClientRect().bottom))
  expect(await message.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await testInfo.attach('running-card-mobile', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await card.locator('.task-return-title').click()
  await expect(panel.locator('.task-identity-title')).toHaveText('新建登录页面')
})

test('pins task icons from settings and a manual card in a split Bot without opening either on drop', async ({ page }) => {
  const { actions, errors, state, updateTitle } = await setup(page, 'assigned', true)
  const panel = page.locator('.person-task-chat')
  await openTasks(page)
  await dragTaskToEdge(page.locator('.person-settings-tasks .task-title').first())
  await page.mouse.up()
  await expect(page.locator('.person-workspace-drawer')).toHaveCount(0)
  await (await hoverShortcut(page, '大厨', '检查接口')).click()
  await expect(panel.locator('.task-identity-title')).toHaveText('检查接口')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)

  await (await openAddMenu(page)).first().click()
  await panel.locator('textarea').fill('登录问题')
  await panel.getByRole('button', { name: '发送', exact: true }).click()
  await expect(panel.locator('.task-identity-title')).toHaveText('登录问题')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  state.omitFromRecent = true
  await page.locator('.person-sidebar .session-item').filter({ hasText: '空 Bot' }).dragTo(page.locator('.person-panes'))
  await expect(page.locator('.person-chat-surface')).toHaveCount(2)
  const reads: string[] = []
  page.on('request', r => { if (r.url().includes('/person/tasks/manual-1/chat')) reads.push(new URL(r.url()).search) })
  await dragTaskToEdge(page.locator('.person-chat-surface .task-return-title'))
  await page.mouse.up()
  await expect(page.locator('.task-shortcut')).toHaveCount(2)
  await hoverShortcut(page, '大厨', '登录问题')
  updateTitle('修复验证码超时')
  const icon = await hoverShortcut(page, '大厨', '修复验证码超时')
  await expect(icon.locator('.task-logo.streaming')).toBeVisible()
  updateTitle('修复验证码超时', 'finished')
  await expect(icon.locator('.task-logo.streaming')).toHaveCount(0)
  expect(reads).toEqual([])
  await icon.click()
  await expect(panel.locator('.task-identity-title')).toHaveText('修复验证码超时')
  expect(reads[0]).toBe('')
  await expect(page.locator('.pane-active')).toHaveAttribute('data-session-id', 'person-main-0')
  await expect(page.locator('.person-chat-surface')).toHaveCount(2)
  expect(actions).toHaveLength(1)
  expect(errors).toEqual([])
})
