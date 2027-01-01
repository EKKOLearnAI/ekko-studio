import { dragTaskToEdge, hoverShortcut } from './fixtures/person-task-dock'
import { test, expect, type Page, type Route } from '@playwright/test'
import { resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const selection = { runtime: 'codex', mode: 'scoped', profile: 'default', provider: 'fixture', model: 'test-model', reasoningEffort: '' }
async function setup(page: Page, fullShell = false, widths = { agent: 480, tools: 600 }, live = false) {
  const commands: { name: string; id: string; input?: string }[] = []
  const streams = new Map<string, (event: string, detail: object) => void>()
  const errors: string[] = [], posts: { path: string; body: any }[] = [], files: string[] = [], taskMutations: string[] = [], pinMutations: { path: string; body: any }[] = []
  const delayed = new Map<string, { promise: Promise<void>; release: () => void }>()
  function hold(path: string) {
    let release!: () => void
    const promise = new Promise<void>(done => { release = done })
    delayed.set(path, { promise, release })
    return () => { delayed.delete(path); release() }
  }
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(widths => {
    localStorage.setItem('hermes_locale', 'zh')
    localStorage.setItem('hermes_api_key', 'fixture.' + btoa(JSON.stringify({ sub: 1, role: 'user', username: 'fixture' })) + '.fixture')
    localStorage.setItem('hermes.person.agentPanelWidth', String(widths.agent))
    localStorage.setItem('hermes.person.toolDrawerWidth', String(widths.tools))
    const state = { available: true, activeProfileId: 'default', activeTabId: 'shared-tab', tabs: [{ id: 'shared-tab', profileId: 'default', title: '共享浏览器页', url: 'https://example.test/shared', loading: false, canGoBack: false, canGoForward: false, agentControl: 'idle' }], profiles: [{ id: 'default', name: 'Default' }], downloads: [], permissions: [], visible: true, maxTabs: 20 }
    ;(window as any).nativeViewportCalls = []
    const bridge: any = { getState: async () => state, setViewport: async (bounds: any, visible: boolean) => {
      ;(window as any).nativeViewportCalls.push({ ...bounds, visible })
    }, onStateChange: () => () => {}, onAnnotationRequest: (callback: any) => { (window as any).triggerAnnotation = () => callback({ tabId: 'shared-tab', mode: 'region' }); return () => {} } }
    for (const method of ['createTab','closeTab','activateTab','navigate','navigationAction','createProfile','chooseProfileRootDirectory','renameProfile','profileSwitchImpact','switchProfile','updateProfile','deleteProfile','clearProfileData','cancelDownload','takeOver','annotate','cancelAnnotation','updateAnnotationNote','captureAnnotations','clearAnnotations']) bridge[method] = async () => state
    const screenshot = { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', mediaType: 'image/png', width: 1, height: 1 }
    bridge.annotate = async () => ({ tabId: 'shared-tab', url: 'https://example.test/shared', title: '共享浏览器页', screenshot, marker: 1, region: { x: 0, y: 0, width: 1, height: 1 }, viewport: { width: 100, height: 100, scaleFactor: 1 } })
    bridge.captureAnnotations = async () => {
      ;(window as any).captureStarted = true
      await new Promise<void>(done => { (window as any).releaseCapture = done })
      return screenshot
    }
    ;(window as any).hermesDesktop = { isDesktop: true, browser: bridge }
  }, widths)
  const sessions: any[] = ['a','b','empty'].map((id,i) => ({ id: 'person-main-' + id, title: ['日常助手','研发 Bot','空 Bot'][i], workspace: '/fixture/' + id, bot_type: 'dachu', profile: 'default', source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped', history_revision: 0, started_at: 1, last_active: 1 }))
  sessions.push({ id: 'person-main-orphan', title: '无执行任务 Bot', workspace: '/fixture/orphan', bot_type: 'dachu', profile: 'default', source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped', history_revision: 0, started_at: 1, last_active: 1 })
  const tasks: any[] = ['a1','a2','b1'].map((id,i) => ({ id, session_id: sessions[i === 2 ? 1 : 0].id, title: ['统一 App 界面（保留顶部）','修复协作流程完成回传','研发任务'][i], summary: '', status: 'open', revision: 1, execution_id: 'run-' + id, execution_state: 'finished', running: true, selection_json: JSON.stringify({ ...selection, agentId: id, agentName: ['前端工程师','后端工程师','研发执行器'][i] }), completion_evidence: '', updated_at: 1 }))
  tasks.push({ id: 'orphan', session_id: 'person-main-orphan', title: '没有执行记录的任务', summary: '', status: 'open', revision: 1, execution_id: null, execution_state: 'finished', running: false, selection_json: JSON.stringify({ ...selection, agentId: 'orphan', agentName: '未启动 Agent' }), completion_evidence: '', updated_at: 1 })
  const taskSession = (task: any) => ({ id: 'person-task-' + task.id, title: task.title, profile: 'default', source: 'coding_agent', agent: 'codex', agent_mode: 'scoped', workspace: '/fixture/' + task.id, model: 'test-model', started_at: 1, last_active: 1 })
  if (live) {
    sessions[1].profile = 'second-profile'
    for (const [index, title] of ['设计助手', '资料整理', '日程管理', '内容校对'].entries()) {
      sessions.push({ ...sessions[0], id: 'person-main-extra-' + index, title })
    }
  }
  if (fullShell) await page.route('**/health', route => route.fulfill({ json: { status: 'ok' } }))
  await page.routeWebSocket('**/socket.io/**', ws => {
    ws.send('0' + JSON.stringify({ sid: 'fixture', upgrades: [], pingInterval: 60000, pingTimeout: 60000 }))
    ws.onMessage(raw => {
      const value = String(raw)
      if (value.startsWith('40')) ws.send(value.split(',')[0] + ',' + JSON.stringify({ sid: 'fixture' }))
      if (!value.startsWith('42')) return
      const start = value.indexOf('['), [event, data] = JSON.parse(value.slice(start))
      if (live && data.session_id) {
        commands.push({ name: event, id: data.session_id, input: data.input })
        streams.set(data.session_id, (name, detail) => ws.send(value.slice(0, start) + JSON.stringify([name, {
          event: name, session_id: data.session_id, run_id: 'run-' + data.session_id, ...detail,
        }])))
      }
      if (event === 'resume') ws.send(value.slice(0, start) + JSON.stringify(['resumed', { session_id: data.session_id, messages: [], isWorking: false, queueLength: 0, events: [], workspace: '/fixture', model: 'test-model', contextTokens: live ? 16000 : undefined }]))
    })
  })
  await page.route(url => url.pathname.startsWith('/api/'), async (route: Route) => {
    const request = route.request(), u = new URL(request.url())
    if (u.pathname.includes('/person/tasks') && request.method() !== 'GET') taskMutations.push(request.method() + ' ' + u.pathname)
    const gate = [...delayed].find(([path]) => {
      const expected = new URL(path, u.origin)
      return expected.pathname === u.pathname && [...expected.searchParams].every(([key, value]) => u.searchParams.get(key) === value)
    })?.[1]
    if (gate) await gate.promise
    let json: any = {}
    if (u.pathname === '/api/auth/me') json = { user: { id: 1, username: 'fixture', role: 'super_admin' } }
    else if (u.pathname === '/api/auth/avatar') json = { avatar: '' }
    else if (u.pathname === '/api/hermes/available-models') json = { groups: [{ provider: 'fixture', models: ['test-model'], label: 'Fixture' }], allProviders: [], default: 'test-model', default_provider: 'fixture' }
    else if (u.pathname.includes('/profiles')) json = { profiles: [{ name: 'default', active: true }] }
    else if (u.pathname.endsWith('/pin') && u.pathname.startsWith('/api/studio/sessions/')) {
      const id = decodeURIComponent(u.pathname.split('/').at(-2)!)
      const session = sessions.find(item => item.id === id)
      if (!session) return route.fulfill({ status: 404, json: { error: 'Conversation not found' } })
      pinMutations.push({ path: u.pathname, body: request.postDataJSON() })
      session.is_pinned = Boolean(request.postDataJSON()?.is_pinned)
      json = { ok: true, is_pinned: session.is_pinned }
    } else if (u.pathname === '/api/studio/person/conversations') {
      json = {
        sessions: [...sessions].sort((left, right) =>
          Number(Boolean(right.is_pinned)) - Number(Boolean(left.is_pinned))
          || Number(right.last_active || 0) - Number(left.last_active || 0)
          || left.id.localeCompare(right.id)),
        next_offset: null,
      }
    }
    else if (u.pathname === '/api/studio/person') {
      const session = sessions.find(s => s.id === u.searchParams.get('session_id'))
      const ownTasks = tasks.filter(t => t.session_id === session?.id)
      json = { projects: [{id:'design',name:'设计'}], session: session || null, settings: { model: { profile: 'default', provider: 'fixture', model: 'test-model' }, agents: live ? [{ id: 'agent', name: 'Agent', selection }] : [], workspace: session?.workspace || '', timezone: 'Asia/Shanghai', maxSteps: 12, maxConcurrentTasks: 6, taskTimeoutMinutes: 60, compressionThreshold: null }, revision: 0, busy: false, history_revision: 0, can_clear: false, inherits_global_model: true, reasoning_efforts: [], compression: { enabled: false, threshold: .8, globalThreshold: .8 }, contextTokens: 16000, tasks: ownTasks, active_tasks: ownTasks, active_agent_task_count: ownTasks.length, schedules: [], memories: [], interactions: [], flows: [] }
    } else if (/\/person\/tasks\/[^/]+\/chat$/.test(u.pathname)) {
      const task = tasks.find(t => u.pathname.includes('/' + t.id + '/'))!
      if (request.method() === 'POST') posts.push({ path: u.pathname, body: request.postDataJSON() })
      const execution = { id: task.execution_id, session_id: taskSession(task).id, state: 'finished', created_at: 1 }
      json = { task, session: taskSession(task), execution, executions: [execution], pending: [], canInsert: false, canRemove: false }
    } else if (u.pathname === '/api/studio/sessions') json = { sessions: [] }
    else if (u.pathname === '/api/studio/sessions/context-length') json = { context_length: 128000 }
    else if (u.pathname.includes('/messages/paginated')) {
      const task = tasks.find(t => u.pathname.includes('person-task-' + t.id))!
      json = { session: task ? taskSession(task) : sessions[0], messages: [], total: 0, hasMore: false }
    } else if (u.pathname.includes('/workspace-files/list')) {
      files.push(u.pathname)
      json = { entries: [{ name: u.pathname.includes('person-task-a1') ? 'a1-only.txt' : u.pathname.includes('person-task-a2') ? 'a2-only.txt' : 'bot-only.txt', path: 'only.txt', isDir: false, size: 1, modTime: '2026-11-04' }] }
    } else if (u.pathname === '/api/studio/workspace/directories') json = { directories: [] }
    await route.fulfill({ json }).catch(() => {})
  })
  const entry = '/@fs/' + resolve(fullShell ? 'packages/client/src/main.ts' : 'tests/e2e/fixtures/person-conversation-layout.ts').replace(/^\//, '')
  await page.route('**/__conversation_layout__*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="zh"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><script type="module" src="${entry}"></script></body></html>` }))
  await page.goto('/__conversation_layout__' + (fullShell ? '#/person' : live ? '?resume&live' : ''))
  await expect(page.locator('.person-title')).toHaveText('日常助手')
  return { errors, posts, files, tasks, sessions, hold, taskMutations, pinMutations, commands, streams }
}
async function chooseTask(page: Page, title: string) {
  await page.getByRole('button', { name: /日常助手.*Agent/ }).click()
  await page.getByRole('button', { name: title, exact: true }).click()
}
async function bot(page: Page, id: string) { await page.locator('.person-sidebar .session-item').filter({ hasText: id }).click() }
async function tools(page: Page) {
  await page.locator('.person-header-actions button[aria-controls^="person-files-panel"]').click()
  await expect(page.locator('.person-tools-panel')).toBeVisible()
  await expect(page.locator('.person-tools-panel')).toHaveCSS('transform', 'none')
}
async function evidence(page: Page, name: string, data?: unknown) {
  const dir = process.env.CONVERSATION_LAYOUT_EVIDENCE_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: resolve(dir, name + '.png'), animations: 'disabled' })
  if (data) await writeFile(resolve(dir, name + '.json'), JSON.stringify(data, null, 2))
}
const rects = (page: Page) => page.locator('.person-task-chat, .person-tools-panel').evaluateAll(elements => elements.map(el => {
  const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }
}))

test('keeps a Bot video clickable and playing while the reply streams and receives its saved ID', async ({ page }) => {
  const { errors } = await setup(page)
  const requests: string[] = []
  await page.route('**/api/studio/files/download?**', route => {
    requests.push(new URL(route.request().url()).searchParams.get('path')!)
    return route.fulfill({ path: 'tests/e2e/fixtures/plugin-video.mp4', contentType: 'video/mp4' })
  })
  await page.evaluate(() => {
    const session = (window as any).personWorkspaceFixture.chat.activeSession
    session.messages = [{
      id: 'live', role: 'assistant', isStreaming: true, timestamp: 1,
      content: '# 第一版\n\n**[试玩](/game/index.html)**　｜　**[▶ 实机演示](</游戏/首版 演示.mp4>)**\n\n后续说明',
    }]
  })
  const video = page.locator('.markdown-video')
  const caption = page.getByRole('button', { name: /实机演示/ })
  await expect(caption).toBeVisible()
  await video.evaluate((el: HTMLVideoElement) => { el.loop = true })
  await caption.hover()
  await page.mouse.down()
  await page.evaluate(() => { (window as any).personWorkspaceFixture.chat.activeSession.messages[0].content += '还在输出' })
  await page.mouse.up()
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0)
  await page.evaluate(() => {
    const { chat, alignWorkspaceChangeAssistantMessage } = (window as any).personWorkspaceFixture
    const messages = chat.activeSession.messages
    messages[0].content += '\n\n## 完成'
    messages[0].isStreaming = false
    alignWorkspaceChangeAssistantMessage(messages, { assistant_message_id: '42' }, 'live')
  })
  await expect(page.locator('[data-message-id="42"] video')).toBeVisible()
  await expect(video).toHaveJSProperty('paused', false)
  expect(requests).toEqual(['/游戏/首版 演示.mp4'])
  await caption.click()
  await expect(video).toHaveJSProperty('paused', true)
  expect(errors).toEqual([])
})

test('retries a failed Bot video in place and keeps a resend independent of the history player', async ({ page }) => {
  const { errors } = await setup(page)
  let attempts = 0
  await page.route('**/api/studio/files/download?**', route => {
    if (++attempts === 1) return route.fulfill({ status: 404 })
    return route.fulfill({ path: 'tests/e2e/fixtures/plugin-video.mp4', contentType: 'video/mp4' })
  })
  await page.evaluate(() => {
    const session = (window as any).personWorkspaceFixture.chat.activeSession
    session.loadedMessageCount = 301 // Exercise the virtualized history path as well.
    session.messages = [{ id: '1', role: 'assistant', content: '[首发](/demo.mp4)', timestamp: 1 }]
  })
  const history = page.locator('#message-1 video')
  await page.getByRole('button', { name: /首发.*重试/ }).click()
  await expect.poll(() => history.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0)
  await expect(page.locator('.markdown-video-retry')).toBeHidden()
  expect(attempts).toBe(2)
  await history.evaluate((el: HTMLVideoElement) => el.pause())
  await page.evaluate(() => {
    const session = (window as any).personWorkspaceFixture.chat.activeSession
    session.messages.push({ id: '2', role: 'assistant', content: '[重发](/demo.mp4)', timestamp: 2 })
  })
  await page.getByRole('button', { name: '重发' }).click()
  await expect.poll(() => page.locator('#message-2 video').evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0)
  await expect(history).toHaveJSProperty('paused', true)
  expect(errors).toEqual([])
})

test('retains panel elements, geometry and browser tab across Agent and Bot switches; restores each Bot selection', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await tools(page)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await expect(page.locator('.browser-panel .tab')).toContainText('共享浏览器页')
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
  await page.locator('.task-chat-resize').press('ArrowLeft')
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '512px')
  const resize = await page.locator('.person-tools-resize').boundingBox()
  await page.mouse.move(resize!.x + 3, resize!.y + 100)
  await page.mouse.down(); await page.mouse.move(resize!.x - 37, resize!.y + 100); await page.mouse.up()
  await expect(page.locator('.person-tools-panel')).toHaveCSS('width', '640px')
  const before = await rects(page)
  await page.evaluate(() => { (window as any).savedPanels = [...document.querySelectorAll('.person-task-chat, .person-tools-panel, .browser-panel')] })
  await evidence(page, '01-before', before)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  expect(await rects(page)).toEqual(before)
  const release = state.hold('/api/studio/person?session_id=person-main-b')
  await bot(page, '研发 Bot')
  await expect(page.locator('.person-title')).toHaveText('研发 Bot')
  expect(await rects(page)).toEqual(before)
  await expect(page.locator('.task-chat-heading')).not.toContainText(state.tasks[1].title)
  release()
  await expect(page.locator('.task-chat-heading .task-identity-title')).toHaveText('研发任务')
  expect(await rects(page)).toEqual(before)
  await bot(page, '日常助手')
  await expect(page.locator('.task-chat-heading .task-identity-title')).toHaveText(state.tasks[1].title)
  expect(await rects(page)).toEqual(before)
  expect(await page.evaluate(() => (window as any).savedPanels.every((el: Element, i: number) => el === document.querySelectorAll('.person-task-chat, .person-tools-panel, .browser-panel')[i]))).toBe(true)
  await evidence(page, '02-restored', { geometry: await rects(page), errors: state.errors })
  await bot(page, '空 Bot')
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  expect(await rects(page)).toEqual([before[1]])
  await expect(page.getByRole('tab', { name: '浏览器', exact: true })).toHaveAttribute('aria-selected', 'true')
  await evidence(page, '03-empty-bot')
  expect(state.errors).toEqual([])
})

for (const workspaceOpen of [false, true]) {
  test(`closes the Agent only after the current Bot confirms no tasks; workspace ${workspaceOpen ? 'open' : 'closed'} is preserved`, async ({ page }) => {
    await page.setViewportSize({ width: 2048, height: 1152 })
    const state = await setup(page, true)
    await chooseTask(page, state.tasks[0].title)
    await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
    if (workspaceOpen) await tools(page)
    const workspaceBefore = workspaceOpen ? await page.locator('.person-tools-panel').boundingBox() : null
    const release = state.hold('/api/studio/person?session_id=person-main-empty')
    await bot(page, '空 Bot')
    await expect(page.locator('.person-title')).toHaveText('空 Bot')
    await expect(page.locator('.person-task-chat .task-chat-loading')).toBeVisible()
    await expect(page.locator('.person-task-chat')).not.toContainText(state.tasks[0].title)
    await expect(page.locator('.person-tools-panel')).toHaveCount(workspaceOpen ? 1 : 0)
    await evidence(page, `empty-loading-${workspaceOpen}`)
    release()
    await expect(page.locator('.person-task-chat')).toHaveCount(0)
    await expect(page.locator('.person-tools-panel')).toHaveCount(workspaceOpen ? 1 : 0)
    if (workspaceOpen) {
      expect(await page.locator('.person-tools-panel').boundingBox()).toEqual(workspaceBefore)
      await expect.poll(() => state.files.some(path => path.includes('/person-main-empty/'))).toBe(true)
    }
    await evidence(page, `empty-confirmed-${workspaceOpen}`, { taskMutations: state.taskMutations, errors: state.errors })
    // Closing an empty panel does not implicitly open it again on another Bot.
    await bot(page, '日常助手')
    await expect(page.locator('.person-task-chat')).toHaveCount(0)
    await chooseTask(page, state.tasks[1].title)
    await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
    await expect(page.locator('.person-tools-panel')).toHaveCount(workspaceOpen ? 1 : 0)
    expect(state.taskMutations).toEqual([])
    expect(state.errors).toEqual([])
  })
}

test('does not treat a failed or stale Bot snapshot as confirmation of no tasks', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page, true)
  await chooseTask(page, state.tasks[0].title)
  await tools(page)
  const emptyUrl = (url: URL) => url.pathname === '/api/studio/person' && url.searchParams.get('session_id') === 'person-main-empty'
  await page.route(emptyUrl, route => route.fulfill({ status: 503, json: { error: 'fixture unavailable' } }))
  await bot(page, '空 Bot')
  await expect(page.locator('.person-alert')).toContainText('fixture unavailable')
  await expect(page.locator('.person-task-chat .task-chat-loading')).toBeVisible()
  await expect(page.locator('.person-tools-panel')).toBeVisible()
  await evidence(page, 'empty-request-failed', { taskMutations: state.taskMutations })
  await page.unroute(emptyUrl)
  await bot(page, '日常助手')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  const release = state.hold('/api/studio/person?session_id=person-main-empty')
  await bot(page, '空 Bot')
  await expect(page.locator('.person-task-chat .task-chat-loading')).toBeVisible()
  await bot(page, '研发 Bot')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  release()
  // Force a new successful response so the canceled old read has been overtaken.
  await bot(page, '日常助手')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-tools-panel')).toContainText('a1-only.txt')
  await evidence(page, 'empty-stale-ignored', { taskMutations: state.taskMutations, errors: state.errors })
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('collapses Bot projects independently and restores the sidebar preference after reload', async ({ page }) => {
  const { sessions } = await setup(page)
  const rows = [
    { title: '产品助手', project_id: 'portal', project_name: '客户门户', bot_type: 'xiaohe' },
    { title: '接口助手', project_id: 'portal', project_name: '客户门户', bot_type: 'zhezhe' },
    { title: '设计助手', project_id: 'website', project_name: '官网改版', bot_type: 'yingying' },
    { title: '日常助手', project_id: null, project_name: null, bot_type: 'xingxing' },
  ]
  rows.forEach((row, i) => Object.assign(sessions[i], row, { last_active: 100 - i }))
  await page.reload()
  const sidebar = page.locator('.person-sidebar')
  const group = (name: string) => sidebar.getByRole('button', { name, exact: true })
  const row = (title: string) => sidebar.locator('.session-item').filter({ hasText: title })
  await expect(group('未归属')).toHaveAttribute('aria-expanded', 'true')
  await group('客户门户').press('Enter')
  await expect(row('产品助手')).toBeHidden()
  await expect(row('接口助手')).toBeHidden()
  await expect(page.locator('.person-title')).toHaveText('产品助手')
  await expect(row('日常助手')).toBeVisible()
  await group('客户门户').press('Space')
  await expect(row('接口助手')).toBeVisible()
  await group('官网改版').click()
  await page.reload()
  await expect(group('官网改版')).toHaveAttribute('aria-expanded', 'false')
  await expect(row('设计助手')).toBeHidden()
  await expect(row('接口助手')).toBeVisible()
  await evidence(page, 'bot-projects-collapsed')
  await group('未归属').click()
  await expect(row('日常助手')).toBeHidden()
  await group('未归属').click()
  await row('日常助手').click()
  await expect(page.locator('.person-title')).toHaveText('日常助手')
})

test('moves a Bot from its context menu and expands the destination project', async ({ page }) => {
  const { sessions } = await setup(page)
  Object.assign(sessions[1], { project_id: 'design', project_name: '设计' })
  await page.reload()
  const sidebar = page.locator('.person-sidebar')
  const destination = sidebar.getByRole('button', { name: '设计', exact: true })
  await destination.click()
  await expect(destination).toHaveAttribute('aria-expanded', 'false')
  const writes: unknown[] = []
  await page.route('**/person/conversations/person-main-a/project', route => {
    expect(route.request().method()).toBe('PUT')
    const body = route.request().postDataJSON()
    writes.push(body)
    Object.assign(sessions[0], { project_id: body.project_id, project_name: '设计' })
    return route.fulfill({ json: sessions[0] })
  })
  const row = sidebar.locator('.session-item').filter({ hasText: '日常助手' })
  await row.click({ button: 'right' })
  await page.getByText('移动到项目…', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('radio', { name: '未归属' })).toBeChecked()
  await dialog.getByText('设计', { exact: true }).click()
  await expect(dialog.getByText(/历史对话/)).toBeVisible()
  await dialog.getByRole('button', { name: '移动到「设计」' }).click()
  await expect(dialog).toBeHidden()
  await expect(destination).toHaveAttribute('aria-expanded', 'true')
  expect(writes).toEqual([{ project_id: 'design', expected_project_id: null }])
  await destination.click()
  await expect(row).toBeHidden()
})

test('deletes all project Bots after confirmation and selects a surviving conversation', async ({ page }) => {
  const { sessions } = await setup(page)
  const projects = [{ id: 'design', name: '设计' }]
  Object.assign(sessions[1], { project_id: 'design', project_name: '设计' })
  let blockDelete = true
  await page.route(url => url.pathname === '/api/studio/person/conversations', route => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill({ json: { sessions, next_offset: null, projects, project_delete_mode: 'cascade' } })
  })
  await page.route('**/api/studio/person/projects', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const created = { id: 'empty-proj', name: route.request().postDataJSON().name }
    projects.push(created)
    return route.fulfill({ json: created })
  })
  await page.route('**/api/studio/person/projects/*', route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop()!)
    if (route.request().method() === 'PUT') {
      const name = route.request().postDataJSON().name
      if (projects.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
        return route.fulfill({ status: 409, json: { code: 'PERSON_PROJECT_NAME_EXISTS', error: 'A project with this name already exists' } })
      }
      const target = projects.find(p => p.id === id)!
      target.name = name
      for (const s of sessions) if (s.project_id === id) s.project_name = name
      return route.fulfill({ json: target })
    }
    if (route.request().method() === 'DELETE') {
      expect(route.request().postDataJSON()).toEqual({ delete_bots: true })
      if (blockDelete) {
        blockDelete = false
        return route.fulfill({ status: 409, json: { error: 'Finish or stop active Bot work before deleting this project' } })
      }
      const idx = projects.findIndex(p => p.id === id)
      if (idx >= 0) projects.splice(idx, 1)
      const deleted = sessions.filter(s => s.project_id === id)
      for (const bot of deleted) sessions.splice(sessions.indexOf(bot), 1)
      return route.fulfill({ json: { deleted: true, id, deleted_session_ids: deleted.map(s => s.id), deleted_tasks: 1 } })
    }
    return route.fallback()
  })
  await page.reload()
  const sidebar = page.locator('.person-sidebar')
  await expect(page.locator('.person-compose')).toBeVisible()
  await sidebar.getByRole('button', { name: '会话列表操作' }).click()
  await expect(page.getByText('新建项目', { exact: true })).toBeVisible()
  await page.waitForTimeout(150)
  await evidence(page, 'studio-list-more-menu')
  await page.getByText('新建项目', { exact: true }).click()
  const createDialog = page.getByRole('dialog')
  await createDialog.getByRole('textbox', { name: '项目名称' }).fill('临时项目')
  await createDialog.getByRole('button', { name: '创建', exact: true }).click()
  await expect(createDialog).toBeHidden()
  await expect(sidebar.getByRole('button', { name: '临时项目', exact: true })).toBeVisible()

  const emptyRow = sidebar.locator('.person-project-row').filter({ hasText: '临时项目' })
  await sidebar.getByRole('button', { name: '未归属', exact: true }).click()
  await emptyRow.locator('.person-project-menu-button').click()
  await expect(page.getByText('重命名项目', { exact: true })).toBeVisible()
  await page.waitForTimeout(150)
  await evidence(page, 'studio-project-menu')
  await page.getByText('重命名项目', { exact: true }).click()
  const renameDialog = page.getByRole('dialog')
  await renameDialog.getByRole('textbox', { name: '项目名称' }).fill('设计')
  await renameDialog.getByRole('button', { name: '确定', exact: true }).click()
  await expect(renameDialog.getByText('已存在同名项目。')).toBeVisible()
  await renameDialog.getByRole('textbox', { name: '项目名称' }).fill('研发项目')
  await renameDialog.getByRole('button', { name: '确定', exact: true }).click()
  await expect(renameDialog).toBeHidden()
  await expect(sidebar.getByRole('button', { name: '研发项目', exact: true })).toBeVisible()

  const designRow = sidebar.locator('.person-project-row').filter({ hasText: '设计' })
  await sidebar.locator('.session-item').filter({ hasText: '研发 Bot' }).click()
  await expect(page.locator('.person-title')).toHaveText('研发 Bot')
  await designRow.locator('.person-project-menu-button').click()
  await page.getByText('删除项目', { exact: true }).click()
  const deleteDialog = page.getByRole('dialog')
  await expect(deleteDialog.getByText(/确定删除「设计」吗？.*所有 Bot.*任务.*记忆.*无法恢复/)).toBeVisible()
  await page.waitForTimeout(200)
  await evidence(page, 'studio-project-delete-modal')
  await deleteDialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(deleteDialog.getByText(/请先完成或停止该项目中正在进行的 Bot 工作/)).toBeVisible()
  await expect(page.locator('.person-title')).toHaveText('研发 Bot')
  await deleteDialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(deleteDialog).toBeHidden()
  await expect(sidebar.getByRole('button', { name: '设计', exact: true })).toHaveCount(0)
  await expect(sidebar.locator('.session-item').filter({ hasText: '研发 Bot' })).toHaveCount(0)
  await expect(page.locator('.person-title')).toHaveText('日常助手')
  await expect(sidebar.getByRole('button', { name: '未归属', exact: true })).toHaveAttribute('aria-expanded', 'false')
  await expect(sidebar.getByRole('button', { name: '研发项目', exact: true })).toBeVisible()
})

test('pins Person conversations ahead of newer unpinned conversations and persists the pin state', async ({ page }) => {
  const state = await setup(page, true)
  state.sessions[0].title = 'Older Bot'
  state.sessions[0].last_active = 100
  state.sessions[1].title = 'Newer Bot'
  state.sessions[1].last_active = 200
  state.sessions[2].last_active = 50
  await page.reload()
  const rows = () => page.locator('.person-sidebar .session-item')
  await expect(rows()).toHaveCount(4)
  await expect(rows().nth(0)).toContainText('Newer Bot')
  await expect(rows().nth(1)).toContainText('Older Bot')
  await rows().filter({ hasText: 'Older Bot' }).click({ button: 'right' })
  await page.locator('.n-dropdown-option:visible').filter({ hasText: /^置顶$|^Pin$/ }).click()
  await expect(rows().nth(0)).toContainText('Older Bot')
  await expect(rows().nth(0).locator('.session-item-pin')).toBeVisible()
  expect(state.pinMutations.at(-1)).toEqual({
    path: '/api/studio/sessions/person-main-a/pin',
    body: { is_pinned: true },
  })
  await rows().filter({ hasText: 'Older Bot' }).click({ button: 'right' })
  const unpin = page.locator('.n-dropdown-option:visible').filter({ hasText: /^取消置顶$|^Unpin$/ })
  await expect(unpin).toBeVisible()
  await expect(unpin).not.toHaveClass(/n-dropdown-option--disabled/)
  await page.reload()
  await expect(rows().nth(0)).toContainText('Older Bot')
  await expect(rows().nth(0).locator('.session-item-pin')).toBeVisible()
})

test('does not open the Agent panel for a Bot whose tasks have no execution to view', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page, true)
  await chooseTask(page, state.tasks[0].title)
  await bot(page, '无执行任务 Bot')
  await expect(page.locator('.person-title')).toHaveText('无执行任务 Bot')
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await bot(page, '日常助手')
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.person-task-chat')).toBeVisible()
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})


test('rejects late Agent reads, refreshes files and sends only to the current Agent', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page)
  const release = state.hold('/api/studio/person/tasks/a1/chat')
  await chooseTask(page, state.tasks[0].title)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  release()
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await tools(page)
  await expect(page.locator('.person-tools-panel')).toContainText('a2-only.txt')
  await page.locator('.person-task-chat textarea').fill('只发送给当前 Agent')
  await page.locator('.person-task-chat').getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => state.posts.length).toBe(1)
  expect(state.posts[0].path).toContain('/tasks/a2/chat')
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-tools-panel')).toContainText('a1-only.txt')
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
  await expect(page.locator('.person-tools-panel')).not.toContainText('a2-only.txt')
  expect(state.errors).toEqual([])
  await evidence(page, '04-current-files', { posts: state.posts, files: state.files, errors: state.errors })
})

test('protects unsaved files when changing Bot or Agent and when closing the Agent panel', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const state = await setup(page)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await page.evaluate(() => { (window as any).personWorkspaceFixture.files.editingFile = { path: 'unsaved.txt', content: 'draft', originalContent: 'original', language: 'text', workspaceSessionId: 'person-task-a1' } })
  await bot(page, '研发 Bot')
  await expect(page.locator('.person-title')).toHaveText('日常助手')
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await page.locator('.task-chat-heading').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.locator('.person-task-chat')).toBeVisible()
  expect(await page.evaluate(() => (window as any).personWorkspaceFixture.files.editingFile.content)).toBe('draft')
  expect(state.errors).toEqual([])
})

test('shows two distinguishable Agent rows at mobile width with left logos spanning both lines', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const state = await setup(page)
  await page.getByRole('button', { name: /日常助手.*Agent/ }).click()
  const rows = page.locator('.activity-row .person-task-identity')
  await expect(rows).toHaveCount(2)
  const dimensions = await rows.evaluateAll(elements => elements.map(el => {
    const logo = el.querySelector('.task-identity-logo')!.getBoundingClientRect(), name = el.querySelector('.task-identity-name')!.getBoundingClientRect(), title = el.querySelector('.task-identity-title')!.getBoundingClientRect()
    return { logo: { x: logo.x, y: logo.y, height: logo.height }, name: { x: name.x, y: name.y, height: name.height }, title: { x: title.x, y: title.y, height: title.height }, overflow: el.scrollWidth > el.clientWidth }
  }))
  for (const r of dimensions) { expect(r.logo.x).toBeLessThan(r.name.x); expect(r.name.y).toBeLessThan(r.title.y); expect(r.logo.height).toBe(r.name.height + r.title.height); expect(r.overflow).toBe(false) }
  await expect(rows.nth(0)).toContainText('前端工程师')
  await expect(rows.nth(1)).toContainText('后端工程师')
  await evidence(page, '05-mobile-identity', { dimensions, errors: state.errors })
  await page.getByRole('button', { name: state.tasks[1].title, exact: true }).click()
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  await tools(page)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await expect(page.locator('.browser-panel .tab')).toContainText('共享浏览器页')
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await evidence(page, '06-mobile-agent')
  expect(state.errors).toEqual([])
})

test('ignores a late file listing after changing Agent and keeps a deliberately closed tools panel closed', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const state = await setup(page)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  const oldPath = '/api/studio/sessions/person-task-a1/workspace-files/list'
  const release = state.hold(oldPath)
  const pending = page.waitForRequest(u => new URL(u.url()).pathname === oldPath)
  await tools(page)
  await pending
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.person-tools-panel')).toContainText('a2-only.txt')
  release()
  await expect.poll(() => state.files.includes(oldPath)).toBe(true)
  await expect(page.locator('.person-tools-panel')).toContainText('a2-only.txt')
  await expect(page.locator('.person-tools-panel')).not.toContainText('a1-only.txt')
  await page.locator('.person-tools-close').click()
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await bot(page, '研发 Bot')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  expect(state.errors).toEqual([])
})

test('keeps identity and controls readable through light/dark, wallpaper, regional transparency and reset', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const state = await setup(page)
  await chooseTask(page, state.tasks[0].title)
  await tools(page)
  for (const [name, brightness, opacity, wallpaper] of [
    ['light', 'light', 1, false], ['dark-wallpaper', 'dark', 0.6, true],
    ['light-transparent', 'light', 0, true], ['reset', 'light', 1, false],
  ] as const) {
    await page.evaluate(({ brightness, opacity, wallpaper }) => {
      const theme = (window as any).personWorkspaceFixture.theme
      theme.previewThemeSettings({ brightness, appearance: { global: { opacity: .7 }, regions: opacity === 1 ? {} : { card: { opacity, blur: 4, radius: 10, backgroundColor: '#627a94' } } } })
      // Use the same wallpaper CSS inputs as the application, without fetching a user's image.
      document.documentElement.classList.toggle('theme-has-custom-background', wallpaper)
      document.documentElement.style.setProperty('--app-background-image', wallpaper ? 'linear-gradient(120deg, #607080, #a0a090)' : 'none')
    }, { brightness, opacity, wallpaper })
    await expect(page.locator('.task-chat-heading .task-identity-name')).toBeVisible()
    await expect(page.locator('.task-chat-heading .task-identity-title')).toBeVisible()
    // Visibility becomes true before the panel's entrance opacity transition settles.
    await expect(page.locator('.task-chat-heading').locator('..')).toHaveCSS('opacity', '1')
    const visual = await page.locator('.task-chat-heading').evaluate(el => {
      const n = el.querySelector('.task-identity-name')!, logo = el.querySelector('.task-identity-logo')!
      return { color: getComputedStyle(n).color, background: getComputedStyle(el.parentElement!).backgroundColor, opacity: getComputedStyle(el.parentElement!).opacity, logoHeight: logo.getBoundingClientRect().height, name: n.textContent }
    })
    expect(visual.opacity).toBe('1')
    expect(visual.logoHeight).toBe(28)
    await page.getByRole('tab', { name: '浏览器', exact: true }).click()
    await expect(page.getByRole('tab', { name: '浏览器', exact: true })).toHaveAttribute('aria-selected', 'true')
    await evidence(page, 'theme-' + name, visual)
  }
  expect(state.errors).toEqual([])
})

test('does not submit a browser annotation capture to an Agent selected while capture was pending', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await tools(page)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await expect(page.locator('.browser-panel .tab')).toContainText('共享浏览器页')
  await page.evaluate(() => (window as any).triggerAnnotation())
  const send = page.locator('.annotation-session-bar button').last()
  await expect(send).toBeVisible()
  await send.click()
  await expect.poll(() => page.evaluate(() => (window as any).captureStarted)).toBe(true)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  await page.evaluate(() => (window as any).releaseCapture())
  await page.waitForFunction(() => !document.querySelector('.annotation-session-bar .n-button--loading'))
  expect(state.posts).toEqual([])
  expect(state.errors).toEqual([])
  await evidence(page, '07-annotation-context', { posts: state.posts, errors: state.errors })
})

test('opens only the Agent from a closed workspace and preserves explicit closed state through switches', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page)
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-title')).toHaveText(state.tasks[1].title)
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await bot(page, '研发 Bot')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await evidence(page, '08-agent-only', { fileRequests: state.files, errors: state.errors })
  expect(state.files).toEqual([])
  expect(state.errors).toEqual([])
})

test('keeps the workspace to the right of Agent when the workspace was opened first; manual close survives switches', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page)
  await tools(page)
  await expect(page.locator('.person-tools-panel')).toContainText('bot-only.txt')
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-tools-panel')).toContainText('a1-only.txt')
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
  const bounds = async () => ({ agent: await page.locator('.person-task-chat').boundingBox(), tools: await page.locator('.person-tools-panel').boundingBox() })
  await expect.poll(async () => { const r = await bounds(); return r.agent!.x + r.agent!.width <= r.tools!.x }).toBe(true)
  const opened = await bounds()
  await evidence(page, '09-workspace-opened-first', opened)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.person-tools-panel')).toContainText('a2-only.txt')
  expect(await bounds()).toEqual(opened)
  await bot(page, '研发 Bot')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  await expect(page.locator('.person-tools-panel')).toContainText('bot-only.txt')
  expect(await bounds()).toEqual(opened)
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await bot(page, '日常助手')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await tools(page)
  await expect(page.locator('.person-tools-panel')).toContainText('a1-only.txt')
  const reopened = await bounds()
  expect(reopened.agent!.x + reopened.agent!.width).toBeLessThanOrEqual(reopened.tools!.x)
  // The header toggle is also an explicit user close, not an Agent action.
  await page.locator('.person-header-actions button[aria-controls^="person-files-panel"]').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  expect(state.errors).toEqual([])
})

test('uses the application shell and real chat resume for Agent-only, explicit workspace open and both switch states', async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 1152 })
  const state = await setup(page, true)
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('后端工程师')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await tools(page)
  await expect(page.locator('.person-tools-panel')).toContainText('a2-only.txt')
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-tools-panel')).toContainText('a1-only.txt')
  await bot(page, '研发 Bot')
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  await expect(page.locator('.person-tools-panel')).toContainText('bot-only.txt')
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await bot(page, '日常助手')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('前端工程师')
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.person-task-chat textarea')).toBeVisible()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await evidence(page, '10-full-application-agent-only', { errors: state.errors, files: state.files })
  expect(state.errors).toEqual([])
})

test('keeps native browser bounds aligned after position-only layout transitions without covering Agent', async ({ page }) => {
  await page.setViewportSize({ width: 1988, height: 1248 })
  const state = await setup(page, true)
  await tools(page)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
  const native = () => page.evaluate(() => (window as any).nativeViewportCalls.at(-1))
  const actual = () => page.locator('.native-viewport').boundingBox()
  await expect.poll(async () => Math.abs((await native())?.x - (await actual())!.x)).toBeLessThan(1)
  // Native views are separate from DOM painting: a same-size relocation does
  // not trigger ResizeObserver. Exercise both an animated and a final position.
  await page.locator('.browser-panel').evaluate(el => {
    const panel = el as HTMLElement
    panel.style.transition = 'transform 120ms linear'
    panel.style.transform = 'translateX(24px)'
  })
  await expect.poll(async () => Math.abs((await native())?.x - (await actual())!.x)).toBeLessThan(1)
  await expect(page.locator('.browser-panel')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 24, 0)')
  await expect.poll(async () => Math.abs((await native())?.x - (await actual())!.x)).toBeLessThan(1)
  await page.locator('.browser-panel').evaluate(el => { (el as HTMLElement).style.transform = '' })
  await expect(page.locator('.browser-panel')).toHaveCSS('transform', 'none')
  await expect.poll(async () => Math.abs((await native())?.x - (await actual())!.x)).toBeLessThan(1)
  const agent = (await page.locator('.person-task-chat').boundingBox())!
  const workspace = (await page.locator('.person-tools-panel').boundingBox())!
  const final = await native()
  expect(agent.x + agent.width).toBeLessThanOrEqual(workspace.x)
  expect(final.visible).toBe(true)
  expect(final.x).toBeGreaterThanOrEqual(agent.x + agent.width)
  // Unchanged geometry must not flood the Electron IPC channel.
  const before = await page.evaluate(() => (window as any).nativeViewportCalls.length)
  await page.waitForTimeout(150)
  expect(await page.evaluate(() => (window as any).nativeViewportCalls.length)).toBe(before)
  // A native view must also respect inherited CSS visibility (mobile/route
  // layouts can hide a panel while leaving its bounding box unchanged).
  await page.locator('.person-tools-panel').evaluate(el => { (el as HTMLElement).style.visibility = 'hidden' })
  await expect.poll(async () => (await native())?.visible).toBe(false)
  await page.locator('.person-tools-panel').evaluate(el => { (el as HTMLElement).style.visibility = '' })
  await expect.poll(async () => (await native())?.visible).toBe(true)
  await evidence(page, '11-native-alignment', { agent, workspace, native: final, viewport: await actual(), errors: state.errors })
  expect(state.errors).toEqual([])
})

test('keeps Bot Agent workspace order with wide saved panels, Agent close/reopen and workspace remount', async ({ page }) => {
  await page.setViewportSize({ width: 1988, height: 1248 })
  const state = await setup(page, true, { agent: 840, tools: 1200 })
  await tools(page)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '840px')
  await expect(page.locator('.person-task-chat')).toHaveCSS('transform', 'none')
  async function alignment() {
    const bot = (await page.locator('.person-chat-surface').boundingBox())!
    const agent = (await page.locator('.person-task-chat').boundingBox())!
    const workspace = (await page.locator('.person-tools-panel').boundingBox())!
    const viewport = (await page.locator('.native-viewport').boundingBox())!
    const native = await page.evaluate(() => (window as any).nativeViewportCalls.at(-1))
    expect(bot.width).toBeGreaterThanOrEqual(agent.width + workspace.width)
    expect(Math.abs((bot.x + bot.width) - (workspace.x + workspace.width))).toBeLessThanOrEqual(1)
    expect(agent.x + agent.width).toBeLessThanOrEqual(workspace.x + 1)
    expect(workspace.x + workspace.width).toBeLessThanOrEqual(1988)
    await expect.poll(async () => {
      const r = (await page.locator('.native-viewport').boundingBox())!
      const n = await page.evaluate(() => (window as any).nativeViewportCalls.at(-1))
      return Math.max(Math.abs(n.x - r.x), Math.abs(n.y - r.y), Math.abs(n.width - r.width), Math.abs(n.height - r.height))
    }).toBeLessThanOrEqual(1)
    return { bot, agent, workspace, viewport, native }
  }
  const before = await alignment()
  await page.locator('.task-chat-heading').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await expect(page.locator('.person-tools-panel')).toBeVisible()
  await chooseTask(page, state.tasks[1].title)
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '840px')
  await expect(page.locator('.person-task-chat')).toHaveCSS('transform', 'none')
  await alignment()
  await bot(page, '研发 Bot')
  await expect(page.locator('.task-chat-heading .task-identity-name')).toHaveText('研发执行器')
  await alignment()
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => (window as any).nativeViewportCalls.at(-1)?.visible)).toBe(false)
  await bot(page, '日常助手')
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await tools(page)
  await expect(page.locator('.native-viewport')).toBeVisible()
  const after = await alignment()
  await evidence(page, '12-wide-panel-order', { before, after, errors: state.errors })
  expect(state.errors).toEqual([])
})

test('overlays the Agent task drawer and workspace panel without squeezing the Bot conversation surface', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const state = await setup(page, true, { agent: 480, tools: 420 })
  const beforeSurface = (await page.locator('.person-chat-surface').boundingBox())!
  await chooseTask(page, state.tasks[0].title)
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '480px')
  await expect(page.locator('.person-task-chat')).toHaveCSS('transform', 'none')
  const openedSurface = (await page.locator('.person-chat-surface').boundingBox())!
  const openedAgent = (await page.locator('.person-task-chat').boundingBox())!
  expect(Math.abs(openedSurface.width - beforeSurface.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(openedSurface.x - beforeSurface.x)).toBeLessThanOrEqual(1)
  expect(Math.abs((openedAgent.x + openedAgent.width) - (openedSurface.x + openedSurface.width))).toBeLessThanOrEqual(1)
  await tools(page)
  const bothSurface = (await page.locator('.person-chat-surface').boundingBox())!
  const bothAgent = (await page.locator('.person-task-chat').boundingBox())!
  const bothTools = (await page.locator('.person-tools-panel').boundingBox())!
  expect(Math.abs(bothSurface.width - beforeSurface.width)).toBeLessThanOrEqual(1)
  expect(Math.abs((bothTools.x + bothTools.width) - (bothSurface.x + bothSurface.width))).toBeLessThanOrEqual(1)
  expect(bothAgent.x + bothAgent.width).toBeLessThanOrEqual(bothTools.x + 1)
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await page.locator('.task-chat-resize').press('ArrowLeft')
  await expect(page.locator('.person-task-chat')).toHaveCSS('width', '512px')
  const resizedSurface = (await page.locator('.person-chat-surface').boundingBox())!
  expect(Math.abs(resizedSurface.width - beforeSurface.width)).toBeLessThanOrEqual(1)
  await page.locator('.task-chat-heading').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  const closedSurface = (await page.locator('.person-chat-surface').boundingBox())!
  expect(Math.abs(closedSurface.width - beforeSurface.width)).toBeLessThanOrEqual(1)
  expect(state.errors).toEqual([])
})

test('distinguishes same-named Bots by project only while sharing a split view', async ({ page }) => {
  const { sessions, errors } = await setup(page)
  Object.assign(sessions[0], { project_id: 'portal', project_name: '客户门户' })
  Object.assign(sessions[1], { title: '日常助手', project_id: 'design', project_name: '设计' })
  await page.reload()
  const heading = page.locator('.person-title')
  const grid = page.locator('.person-panes')
  const input = page.locator('.person-compose textarea.input-textarea')
  await expect(heading).toHaveText('日常助手')
  await page.locator('.person-sidebar .session-item[href*="person-main-b"]').dragTo(grid)
  const titles = grid.locator('.pane-select')
  await expect(titles).toHaveText(['日常助手 · 客户门户', '日常助手 · 设计'])
  await expect(titles.first()).toHaveAttribute('title', '日常助手 · 客户门户')
  await expect(heading).toHaveText('日常助手 · 设计')
  await expect(input).toHaveAccessibleName('发送给 日常助手 · 设计')
  await titles.first().click()
  await expect(heading).toHaveText('日常助手 · 客户门户')
  await expect(input).toHaveAccessibleName('发送给 日常助手 · 客户门户')
  await evidence(page, 'bot-split-projects')
  await grid.getByRole('button', { name: '关闭 日常助手 · 设计 的分屏' }).click()
  await expect(heading).toHaveText('日常助手')
  await expect(page.locator('.composer-recipient')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('keeps all Bot panes live on one screen with one shared composer and workspace', async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 960 })
  const state = await setup(page, false, undefined, true)
  const pane = (id: string) => page.locator(`.person-chat-surface[data-session-id="person-main-${id}"]`)
  const input = page.locator('.person-compose textarea.input-textarea')
  await expect(input).toBeVisible()
  const originalInput = await input.elementHandle()
  const drag = async (title: string, id: string) => {
    await page.locator('.person-sidebar .session-item').filter({ hasText: title }).dragTo(page.locator('.person-panes'))
    await expect(input).toBeFocused()
    await expect(input).toHaveAccessibleName('发送给 ' + title)
    await expect(page.locator('.pane-active')).toHaveAttribute('data-session-id', 'person-main-' + id)
    await expect.poll(() => state.streams.has('person-main-' + id)).toBe(true)
  }
  await input.fill('draft A')
  await drag('研发 Bot', 'b')
  await input.fill('draft B')
  await drag('空 Bot', 'empty')
  await drag('无执行任务 Bot', 'orphan')
  await drag('研发 Bot', 'b')
  await expect(page.locator('.person-chat-surface')).toHaveCount(4)
  await expect(page.locator('.person-chat-main textarea.input-textarea')).toHaveCount(1)
  expect(await originalInput!.evaluate(element => element === document.activeElement)).toBe(true)
  await expect(input).toHaveValue('draft B')
  await tools(page)
  const workspace = (id: string) => expect.poll(() => state.files.at(-1)).toContain('/person-main-' + id + '/')
  await workspace('b')
  await pane('a').locator('.person-chat-messages').click({ position: { x: 16, y: 100 } })
  await expect(input).toBeFocused()
  await workspace('a')
  await expect(input).toHaveValue('draft A')
  await expect(input).toHaveAccessibleName('发送给 日常助手')
  await pane('b').locator('.pane-select').click()
  await workspace('b')
  await expect(input).toBeFocused()
  await page.locator('.person-tools-close').click()
  await expect(page.locator('.person-tools-panel')).toHaveCount(0)
  await page.evaluate(() => (window as any).personWorkspaceFixture.chat.refreshSessionListOnly())
  const ids = ['a', 'b', 'empty', 'orphan']
  const publish = (id: string, event: string, detail = {}) => state.streams.get('person-main-' + id)!(event, detail)
  for (const id of ids) {
    publish(id, 'run.started')
    publish(id, 'message.delta', { delta: 'stream-' + id })
  }
  for (const id of ids) await expect(pane(id)).toContainText('stream-' + id)
  await page.setViewportSize({ width: 1140, height: 700 })
  await bot(page, '无执行任务 Bot')
  await expect(input).toBeFocused()
  await expect(input).toBeInViewport()
  for (const id of ids) await expect(pane(id)).toBeInViewport({ ratio: .99 })
  for (const id of ids) publish(id, 'message.delta', { delta: '-continued' })
  for (const id of ids) await expect(pane(id)).toContainText('stream-' + id + '-continued')
  await bot(page, '日常助手')
  await expect(input).toBeFocused()
  await expect(input).toBeInViewport()
  await page.setViewportSize({ width: 1536, height: 960 })
  await evidence(page, 'bot-split-live')
  await pane('b').locator('.pane-select').click()
  await expect(input).toBeFocused()
  await pane('b').locator('.pane-close').click()
  await expect(input).toBeFocused()
  await expect(page.locator('.person-chat-surface')).toHaveCount(3)
  for (const id of ['empty', 'orphan']) await pane(id).locator('.pane-close').click()
  await expect(page.locator('.person-chat-surface')).toHaveCount(1)
  await expect(input).toHaveValue('draft A')
  await expect(pane('a')).toContainText('stream-a-continued')
  expect(state.commands.filter(item => item.name === 'resume').map(item => item.id)).toEqual(ids.map(id => 'person-main-' + id))
  expect(state.commands.filter(item => item.name === 'abort')).toEqual([])
  expect(state.errors).toEqual([])
})

test('sends and stops only the chosen Bot while another pane continues to stream', async ({ page }) => {
  const { commands, errors, streams } = await setup(page, false, undefined, true)
  const panes = page.locator('.person-chat-surface')
  const first = panes.first(), second = panes.nth(1)
  await page.locator('.person-sidebar .session-item').filter({ hasText: '研发 Bot' }).dragTo(page.locator('.person-panes'))
  const input = page.locator('.person-compose textarea.input-textarea')
  await expect(input).toHaveAccessibleName('发送给 研发 Bot')
  await expect(input).toBeFocused()
  await input.fill('只发给研发')
  await input.press('Enter')
  await expect.poll(() => commands.filter(item => item.name === 'run')).toEqual([
    { name: 'run', id: 'person-main-b', input: '只发给研发' },
  ])
  const reply = streams.get('person-main-b')!
  reply('run.started', {})
  reply('message.delta', { delta: '研发进度' })
  await first.locator('.pane-select').click()
  await expect(input).toHaveAccessibleName('发送给 日常助手')
  await input.fill('只发给日常')
  await input.press('Enter')
  await expect.poll(() => commands.filter(item => item.name === 'run').at(-1)).toEqual(
    { name: 'run', id: 'person-main-a', input: '只发给日常' })
  const daily = streams.get('person-main-a')!
  daily('run.started', {})
  daily('message.delta', { delta: '日常进度' })
  await expect(first).toContainText('日常进度')
  await expect(first).not.toContainText('研发进度')
  await expect(second).toContainText('研发进度')
  await expect(second).not.toContainText('日常进度')
  await second.locator('.pane-select').click()
  await expect(input).toHaveAccessibleName('发送给 研发 Bot')
  await page.locator('.person-compose .input-actions button').last().click()
  await expect.poll(() => commands.filter(item => item.name === 'abort').map(item => item.id)).toEqual(['person-main-b'])
  daily('message.delta', { delta: '继续更新' })
  await expect(first).toContainText('日常进度继续更新')
  expect(errors).toEqual([])
})

test('swaps, docks, resizes and resets Bot panes without remounting transcripts or the shared input', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const state = await setup(page, false, undefined, true)
  const panes = page.locator('.person-chat-surface')
  const grid = page.locator('.person-panes')
  const input = page.locator('.person-compose textarea.input-textarea')
  const original = await panes.first().elementHandle()
  for (const title of ['研发 Bot', '空 Bot']) {
    await page.locator('.person-sidebar .session-item').filter({ hasText: title }).dragTo(grid)
    await expect(input).toHaveAccessibleName('发送给 ' + title)
  }
  const box = async (i: number) => (await panes.nth(i).boundingBox())!
  const initial = await box(0)
  const second = await box(1)
  const title = panes.first().locator('.pane-select')
  const preview = page.locator('.pane-drag-preview')
  await title.hover()
  await page.mouse.down()
  await expect(preview).toHaveCount(0)
  await page.mouse.move(second.x + second.width / 2, second.y + second.height / 2, { steps: 12 })
  await expect(preview).toHaveText('日常助手')
  await expect(panes.nth(1)).toHaveAttribute('data-drop', 'center')
  await evidence(page, 'bot-split-drag')
  await page.mouse.up()
  await expect(preview).toHaveCount(0)
  await expect.poll(async () => (await box(0)).x).toBe(second.x)
  await title.dragTo(panes.nth(2), { targetPosition: { x: 14, y: 120 } })
  await expect.poll(async () => (await box(0)).y).toBe((await box(2)).y)
  expect((await box(0)).x).toBeLessThan((await box(2)).x)
  const divider = page.locator('.pane-divider[aria-orientation="vertical"]').first()
  const rect = (await divider.boundingBox())!
  const before = (await box(0)).width
  await page.mouse.move(rect.x + 3, rect.y + 40)
  await page.mouse.down()
  await page.mouse.move(rect.x + 85, rect.y + 40, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await box(0)).width).toBeGreaterThan(before + 60)
  await expect(input).toHaveCount(1)
  await evidence(page, 'bot-split-arranged')
  const tile = page.getByRole('button', { name: '自动平铺' })
  await expect(tile).toHaveText('')
  await tile.click()
  await expect(tile).toBeDisabled()
  await expect.poll(() => box(0)).toEqual(initial)
  expect(await original!.evaluate(element => element.isConnected)).toBe(true)
  expect(state.commands.filter(c => c.name === 'resume')).toHaveLength(3)
  expect(state.errors).toEqual([])
})

test('restores the Bot split and its active recipient after visiting ordinary chat', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { commands, errors, streams, hold } = await setup(page, true, undefined, true)
  const grid = page.locator('.person-panes')
  const input = page.locator('.person-compose textarea.input-textarea')
  const panes = grid.locator('.person-chat-surface:visible')
  for (const title of ['研发 Bot', '空 Bot']) {
    await page.locator('.person-sidebar .session-item').filter({ hasText: title }).dragTo(grid)
    await expect(input).toHaveAccessibleName('发送给 ' + title)
  }
  const divider = grid.locator('.pane-divider[aria-orientation="vertical"]').first()
  const initial = await divider.getAttribute('aria-valuenow')
  await divider.press('ArrowRight')
  await expect(divider).not.toHaveAttribute('aria-valuenow', initial!)
  const adjusted = await divider.getAttribute('aria-valuenow')
  await evidence(page, 'bot-split-before-navigation')
  const release = hold('/api/studio/sessions')
  const list = page.waitForRequest(r => new URL(r.url()).pathname === '/api/studio/sessions')
  await page.locator('[data-navigation-id="chat"]').click()
  await list
  await expect(page.locator('.person-layout')).toHaveCount(0)
  commands.length = 0
  await page.locator('[data-navigation-id="person"]').click()
  await expect(panes).toHaveCount(3)
  await expect(input).toHaveAccessibleName('发送给 空 Bot')
  await expect(divider).toHaveAttribute('aria-valuenow', adjusted!)
  await expect.poll(() => commands.filter(c => c.name === 'resume').map(c => c.id).sort())
    .toEqual(['person-main-a', 'person-main-b', 'person-main-empty'])
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/studio/sessions')
  release()
  await (await response).finished()
  const reply = streams.get('person-main-b')!
  reply('run.started', {})
  reply('message.delta', { delta: '后台进度' })
  await expect(panes.nth(1)).toContainText('后台进度')
  await evidence(page, 'bot-split-after-navigation')
  await input.fill('只发给空 Bot')
  await input.press('Enter')
  await expect.poll(() => commands.filter(c => c.name === 'run')).toEqual([
    { name: 'run', id: 'person-main-empty', input: '只发给空 Bot' },
  ])
  expect(errors).toEqual([])
})

test('keeps a saved Bot group behind a solo link, prunes deleted panes and honors closing the split', async ({ page }) => {
  const { sessions, errors } = await setup(page, true)
  const grid = page.locator('.person-panes')
  const panes = grid.locator('.person-chat-surface:visible')
  for (const title of ['研发 Bot', '空 Bot']) {
    await page.locator('.person-sidebar .session-item').filter({ hasText: title }).dragTo(grid)
    await expect(page.locator('.person-title')).toHaveText(title)
  }
  await page.locator('[data-navigation-id="chat"]').click()
  await expect(page.locator('.person-layout')).toHaveCount(0)
  sessions.splice(2, 1)
  await page.route('**/api/studio/person?*session_id=person-main-empty', route =>
    route.fulfill({ status: 404, json: { error: 'Conversation not found' } }))
  await page.goto('/__conversation_layout__#/person?session=person-main-orphan')
  await expect(panes).toHaveCount(1)
  await expect(panes).toHaveAttribute('data-session-id', 'person-main-orphan')
  await bot(page, '日常助手')
  await expect(grid.locator('.pane-select')).toHaveText(['日常助手', '研发 Bot'])
  await page.reload()
  await expect(panes).toHaveCount(2)
  await expect(grid.locator('.pane-active')).toHaveAttribute('data-session-id', 'person-main-a')
  await grid.locator('.pane-active .pane-close').click()
  await expect(panes).toHaveCount(1)
  await expect(panes).toHaveAttribute('data-session-id', 'person-main-b')
  await page.reload()
  await expect(panes).toHaveCount(1)
  await expect(panes).toHaveAttribute('data-session-id', 'person-main-b')
  expect(errors).toEqual([])
})

test('opens an ungrouped Bot alone and returns to the live layout without implicitly adding it', async ({ page }) => {
  const { errors, streams, commands } = await setup(page, false, undefined, true)
  const grid = page.locator('.person-panes')
  const visible = grid.locator('.person-chat-surface:visible')
  const input = page.locator('.person-compose textarea.input-textarea')
  await page.locator('.person-sidebar .session-item').filter({ hasText: '研发 Bot' }).dragTo(grid)
  await expect(visible).toHaveCount(2)
  await input.fill('研发草稿')
  await page.locator('.person-compose input[type=file]').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') })
  await expect(page.locator('.person-compose')).toContainText('draft.txt')
  await page.locator('.pane-divider').press('ArrowRight')
  const width = (await visible.first().boundingBox())!.width
  await bot(page, '空 Bot')
  await expect(visible).toHaveCount(1)
  await expect(visible).toHaveAttribute('data-session-id', 'person-main-empty')
  await expect(input).toHaveValue('')
  await expect(page.locator('.person-compose')).not.toContainText('draft.txt')
  const reply = streams.get('person-main-b')!
  reply('run.started', {})
  reply('message.delta', { delta: '后台继续更新' })
  await bot(page, '研发 Bot')
  await expect(visible).toHaveCount(2)
  await expect(visible.last()).toContainText('后台继续更新')
  await expect(input).toHaveAccessibleName('发送给 研发 Bot')
  await expect(input).toHaveValue('研发草稿')
  await expect(page.locator('.person-compose')).toContainText('draft.txt')
  await expect.poll(async () => (await visible.first().boundingBox())!.width).toBe(width)
  expect(commands.filter(item => item.name === 'resume').map(item => item.id))
    .toEqual(['person-main-a', 'person-main-b', 'person-main-empty'])
  expect(errors).toEqual([])
})

test('highlights each running Bot pane independently of focus and respects reduced motion', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 768 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const { streams, errors } = await setup(page, false, undefined, true)
  const grid = page.locator('.person-panes')
  const panes = grid.locator('.person-chat-surface')
  const input = page.locator('.person-compose textarea.input-textarea')
  for (const title of ['研发 Bot', '设计助手', '资料整理']) {
    await page.locator('.person-sidebar .session-item').filter({ hasText: title }).dragTo(grid)
    await expect(input).toHaveAccessibleName('发送给 ' + title)
  }
  const status = (i: number) => panes.nth(i).locator('.pane-running')
  const glow = (i: number) => panes.nth(i).evaluate(el => getComputedStyle(el, '::before').animationName)
  const daily = streams.get('person-main-a')!
  const development = streams.get('person-main-b')!
  await expect(grid.locator('.pane-running')).toHaveCount(0)
  daily('run.started', {})
  daily('message.delta', { delta: '正在整理今天的会议纪要。' })
  await expect(status(0)).toHaveText('执行中')
  await expect.poll(() => glow(0)).not.toBe('none')
  expect(await glow(3)).toBe('none')
  await panes.first().locator('.pane-select').click()
  await expect(input).toHaveAccessibleName('发送给 日常助手')
  development('run.started', {})
  development('message.delta', { delta: '正在检查工作区的改动。' })
  await expect(status(1)).toBeVisible()
  expect(await glow(0)).not.toBe('none')
  expect(await glow(1)).not.toBe('none')
  await evidence(page, 'bot-split-running')
  daily('run.completed', { output: '已整理好今天的会议纪要。' })
  await expect(status(0)).toHaveCount(0)
  expect(await glow(0)).toBe('none')
  expect(await glow(1)).not.toBe('none')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => glow(1)).toBe('none')
  await expect(status(1)).toHaveText('执行中')
  await expect(input).toHaveAccessibleName('发送给 日常助手')
  const divider = grid.locator('.pane-divider[aria-orientation="vertical"]').first()
  for (let step = 0; step < 7; step++) await divider.press('ArrowRight')
  await expect(status(1)).toBeInViewport({ ratio: 1 })
  const badge = (await status(1).boundingBox())!
  const tasks = (await panes.nth(1).locator('.person-task-island__toggle').boundingBox())!
  expect(badge.x + badge.width).toBeLessThan(tasks.x)
  await evidence(page, 'bot-split-narrow')
  expect(errors).toEqual([])
})

test('fits eight live Bot transcripts and the shared input on one laptop screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 768 })
  const state = await setup(page, false, undefined, true)
  const grid = page.locator('.person-panes')
  const input = page.locator('.person-compose textarea.input-textarea')
  for (const item of state.sessions.slice(1)) {
    await page.locator('.person-sidebar .session-item').filter({ hasText: item.title }).dragTo(grid)
    await expect(input).toHaveAccessibleName('发送给 ' + item.title)
  }
  for (const item of state.sessions) {
    await expect.poll(() => state.streams.has(item.id)).toBe(true)
    const push = state.streams.get(item.id)!
    push('run.started', {})
    push('message.delta', { delta: item.title + '已收到消息' })
  }
  const panes = grid.locator('.person-chat-surface')
  await expect(panes).toHaveCount(8)
  const labels = grid.locator('.pane-running span')
  await expect(labels).toHaveCount(8)
  expect(await labels.evaluateAll(items => items.every(el => el.clientWidth >= el.scrollWidth))).toBe(true)
  await expect(input).toBeInViewport({ ratio: 1 })
  for (const item of state.sessions) {
    await expect(grid.getByText(item.title + '已收到消息', { exact: true })).toBeInViewport()
  }
  const overlaps = await panes.evaluateAll(items => {
    const rects = items.map(el => el.getBoundingClientRect())
    return rects.some((a, i) => rects.slice(i + 1).some(b => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))
  })
  expect(overlaps).toBe(false)
  await expect.poll(() => grid.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0)
  const recipient = page.locator('.person-compose .composer-recipient')
  const usage = page.locator('.person-compose .context-info')
  await expect(usage).toContainText('16.0k')
  await expect(page.locator('.person-compose .context-bar')).toBeVisible()
  const nameRect = (await recipient.boundingBox())!
  const usageRect = (await usage.boundingBox())!
  expect(usageRect.x - nameRect.x - nameRect.width).toBeLessThan(18)
  expect(Math.abs(usageRect.y - nameRect.y)).toBeLessThan(4)
  await evidence(page, 'bot-split-eight')
  await page.evaluate(() => {
    const theme = (window as any).personWorkspaceFixture.theme
    theme.previewThemeSettings({ brightness: 'dark', appearance: { global: { opacity: .7 }, regions: { card: { opacity: 0, blur: 4, radius: 10, backgroundColor: '#627a94' } } } })
    document.documentElement.classList.add('theme-has-custom-background')
    document.documentElement.style.setProperty('--app-background-image', 'linear-gradient(120deg, #394454, #293442)')
  })
  await panes.first().locator('.pane-select').click()
  await expect(input).toHaveAccessibleName('发送给 日常助手')
  await expect(input).toBeFocused()
  await evidence(page, 'bot-split-eight-dark')
  const target = (await panes.nth(2).boundingBox())!
  await panes.first().locator('.pane-select').hover()
  await page.mouse.down()
  await page.mouse.move(target.x + target.width - 12, target.y + target.height / 2, { steps: 8 })
  await expect(panes.nth(2)).toHaveAttribute('data-drop', 'right')
  await expect(page.locator('.pane-drag-preview')).toHaveText('日常助手')
  await expect(page.locator('.pane-drag-preview')).toBeInViewport({ ratio: 1 })
  await evidence(page, 'bot-split-drag-dark')
  await page.keyboard.press('Escape')
  await expect(page.locator('.pane-drag-preview, [data-drop]')).toHaveCount(0)
  await page.mouse.up()
  expect(await panes.nth(2).boundingBox()).toEqual(target)
  expect(state.errors).toEqual([])
})

test('pins a running task as one Agent logo without opening or resizing until click', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const state = await setup(page)
  const main = page.locator('.person-chat-main')
  const original = (await main.boundingBox())!
  const input = main.locator('textarea.input-textarea')
  const panel = page.locator('.person-task-chat')
  const icons = page.locator('.task-shortcut')
  const reads: string[] = []
  page.on('request', r => { if (r.url().includes('/person/tasks/') && r.url().includes('/chat')) reads.push(new URL(r.url()).pathname) })
  await input.fill('Bot draft')
  await page.locator('.person-task-island__toggle').click()
  const row = page.getByRole('button', { name: state.tasks[1].title, exact: true })
  await dragTaskToEdge(row)
  await evidence(page, 'task-drop')
  await page.mouse.move(original.x + original.width / 2, 360, { steps: 6 })
  await page.mouse.up()
  await expect(page.locator('.person-task-drop')).toHaveCount(0)
  await expect(icons).toHaveCount(0)
  await expect(panel).toHaveCount(0)

  for (let repeat = 0; repeat < 2; repeat++) {
    if (repeat) await page.locator('.person-task-island__toggle').click()
    await dragTaskToEdge(row)
    await page.mouse.up()
    await expect(icons).toHaveCount(1)
    await expect(page.locator('.person-task-island__toggle')).toHaveAttribute('aria-expanded', 'false')
  }
  await page.mouse.move(500, 400)
  await expect(page.locator('.task-shortcut-info')).toBeHidden()
  await expect(panel).toHaveCount(0)
  const pinned = (await main.boundingBox())!
  const logo = (await icons.boundingBox())!
  expect(pinned).toEqual(original)
  expect(original.x + original.width - logo.x - logo.width).toBeLessThan(24)
  await evidence(page, 'icon-only', { original, pinned, logo })
  const icon = await hoverShortcut(page, '日常助手', state.tasks[1].title)
  await evidence(page, 'icon-hover')
  expect(reads).toEqual([])
  await icon.click()
  await expect(panel.locator('.task-identity-title')).toHaveText(state.tasks[1].title)
  await expect(panel).toHaveCSS('transform', 'none')
  expect(reads[0]).toBe('/api/studio/person/tasks/a2/chat')
  expect(await main.boundingBox()).toEqual(original)
  await evidence(page, 'icon-click', { reads })
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  await expect(input).toHaveValue('Bot draft')
  await hoverShortcut(page, '日常助手', state.tasks[1].title)
  await page.locator('.task-shortcut-info').getByRole('button', { name: '移除' }).click()
  await expect(icons).toHaveCount(0)
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('pins an open task without losing its draft and respects cancellation, file guards and mobile', async ({ page }) => {
  const state = await setup(page)
  const desktop = page.viewportSize()!
  await chooseTask(page, state.tasks[0].title)
  const panel = page.locator('.person-task-chat')
  const title = panel.locator('.task-identity-title')
  const draft = panel.locator('textarea.input-textarea')
  await draft.fill('Agent draft')
  await dragTaskToEdge(title)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(page.locator('.person-task-drop, .task-shortcut')).toHaveCount(0)
  await expect(draft).toHaveValue('Agent draft')
  await dragTaskToEdge(title)
  await page.mouse.up()
  await expect(panel).toBeHidden()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('.task-shortcut')).toHaveCount(0)
  await expect(page.locator('.person-chat-main')).toBeVisible()
  await page.setViewportSize(desktop)
  const icon = await hoverShortcut(page, '日常助手', state.tasks[0].title)
  await page.evaluate(() => { (window as any).personWorkspaceFixture.files.editingFile = { path: 'draft.txt', content: 'draft', originalContent: 'saved', language: 'text', workspaceSessionId: 'person-main-a' } })
  await icon.click()
  await expect(panel).toBeHidden()
  await page.evaluate(() => { (window as any).personWorkspaceFixture.files.editingFile = null })
  await icon.click()
  await expect(panel).toBeVisible()
  await expect(draft).toHaveValue('Agent draft')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('.task-shortcut')).toHaveCount(0)
  await expect(panel).toHaveCSS('width', '390px')
  await panel.locator('.task-chat-close').click()
  await page.locator('.person-task-island__toggle').click()
  const row = page.getByRole('button', { name: state.tasks[1].title, exact: true })
  await expect(row).toHaveJSProperty('draggable', false)
  await row.click()
  await expect(title).toHaveText(state.tasks[1].title)
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('pins a task across Bot switches with its own execution logo and title', async ({ page }) => {
  const state = await setup(page)
  state.tasks[2].execution_selection_json = JSON.stringify({ runtime: 'claude-code' })
  await bot(page, '研发 Bot')
  await expect(page.locator('.person-title')).toHaveText('研发 Bot')
  await page.locator('.person-task-island__toggle').click()
  await dragTaskToEdge(page.getByRole('button', { name: '研发任务', exact: true }))
  await page.mouse.up()
  await bot(page, '日常助手')
  await expect(page.locator('.person-title')).toHaveText('日常助手')
  const icon = await hoverShortcut(page, '研发 Bot', '研发任务', /claude-code\.svg$/)
  await icon.click()
  await expect(page.locator('.person-task-chat .task-identity-title')).toHaveText('研发任务')
  await expect(page.locator('.person-title')).toHaveText('日常助手')
  await page.locator('.task-chat-close').click()
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await icon.press('Delete')
  await expect(page.locator('.task-shortcut')).toHaveCount(0)
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('pins multiple tasks in one vertical bar and scrolls to the correct tasks without a scrollbar', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 880 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const state = await setup(page)
  const titles = ['检查接口', '验证登录', '整理消息', '审阅代码', '检查配置', '生成文档', '更新页面', '发布前检查']
  const runtimes = ['codex', 'claude-code', 'qwen', 'pi', 'kimi', 'cursor', 'opencode', 'hermes']
  const tasks = titles.map((title, i) => ({
    ...state.tasks[2], id: 'pin-' + i, execution_id: 'run-pin-' + i, title,
    selection_json: JSON.stringify({ runtime: runtimes[i] }),
  }))
  state.tasks.splice(2, 1, ...tasks)
  await bot(page, '研发 Bot')
  await expect(page.locator('.person-title')).toHaveText('研发 Bot')
  const main = page.locator('.person-chat-main')
  const original = await main.boundingBox()
  const panel = page.locator('.person-task-chat')
  const dock = page.locator('.person-task-dock')
  const icons = dock.locator('.task-shortcut')
  const reads: string[] = []
  page.on('request', r => { if (r.url().includes('/person/tasks/') && r.url().includes('/chat')) reads.push(new URL(r.url()).pathname) })
  for (const [i, title] of titles.entries()) {
    await page.locator('.person-task-island__toggle').click()
    await dragTaskToEdge(page.getByRole('button', { name: title, exact: true }))
    await page.mouse.up()
    await expect(icons).toHaveCount(i + 1)
    await expect(icons.nth(i)).toHaveAccessibleName('研发 Bot · ' + title)
  }
  await page.mouse.move(400, 300)
  await expect(dock).toHaveCount(1)
  await expect(panel).toHaveCount(0)
  expect(await main.boundingBox()).toEqual(original)
  const boxes = await icons.evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().toJSON()))
  expect(boxes.every((box, i) => box.left === boxes[0].left && (!i || box.top >= boxes[i - 1].bottom))).toBe(true)
  const style = await dock.evaluate(el => {
    const css = getComputedStyle(el)
    return { background: css.backgroundColor, radius: css.borderRadius, shadow: css.boxShadow, scrollbar: css.scrollbarWidth }
  })
  expect(style.background).not.toBe('rgba(0, 0, 0, 0)')
  expect(parseFloat(style.radius)).toBeGreaterThan(0)
  expect(style.shadow).not.toBe('none')
  expect(style.scrollbar).toBe('none')
  await expect(icons.last()).toBeInViewport({ ratio: 1 })
  await evidence(page, 'multi-icons', { style, boxes })
  await page.setViewportSize({ width: 1360, height: 520 })
  const scroll = () => dock.evaluate(el => ({ top: el.scrollTop, height: el.clientHeight, content: el.scrollHeight }))
  const before = await scroll()
  const bar = (await dock.boundingBox())!
  expect(bar.y + bar.height).toBeLessThan((await page.locator('.person-compose').boundingBox())!.y)
  expect(before.content).toBeGreaterThan(before.height)
  await expect(icons.last()).not.toBeInViewport()
  await dock.hover()
  await page.mouse.wheel(0, 640)
  await expect(icons.last()).toBeInViewport({ ratio: 1 })
  await expect(icons.first()).not.toBeInViewport()
  const after = await scroll()
  expect(after.top).toBeGreaterThan(before.top)
  await page.mouse.move(400, 300)
  await expect(page.locator('.task-shortcut-info')).toBeHidden()
  const last = await hoverShortcut(page, '研发 Bot', titles[7], /hermes\.png$/)
  await evidence(page, 'multi-scroll', { before, after })
  expect(reads).toEqual([])
  await last.click()
  await expect(panel.locator('.task-identity-title')).toHaveText(titles[7])
  expect(reads[0]).toBe('/api/studio/person/tasks/pin-7/chat')
  await panel.locator('.task-chat-close').click()
  await expect(panel).toHaveCount(0)
  await dock.hover()
  await page.mouse.wheel(0, -640)
  await expect(icons.first()).toBeInViewport({ ratio: 1 })
  await page.mouse.move(400, 300)
  await expect(page.locator('.task-shortcut-info')).toBeHidden()
  await (await hoverShortcut(page, '研发 Bot', titles[0])).click()
  await expect(panel.locator('.task-identity-title')).toHaveText(titles[0])
  expect(reads.at(-1)).toBe('/api/studio/person/tasks/pin-0/chat')
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('updates each pinned task light on Bot events, including after switching Bots', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const state = await setup(page, false, undefined, true)
  const tasks = state.tasks.slice(0, 2)
  await expect.poll(() => state.streams.has('person-main-a')).toBe(true)
  const icons = page.locator('.task-shortcut')
  const light = (index: number) => icons.nth(index).locator('.task-logo.streaming')
  const reads: string[] = []
  page.on('request', r => { if (r.url().includes('/person/tasks/') && r.url().includes('/chat')) reads.push(new URL(r.url()).pathname) })
  for (const task of tasks) {
    task.execution_state = 'running'
    await page.locator('.person-task-island__toggle').click()
    await dragTaskToEdge(page.getByRole('button', { name: task.title, exact: true }))
    await page.mouse.up()
  }
  await expect(icons).toHaveCount(2)
  await expect(light(0)).toBeVisible()
  await expect(light(1)).toBeVisible()
  await expect(icons.first()).toHaveAccessibleDescription('执行中')
  const logo = icons.first().locator('img')
  await expect(logo).toHaveAttribute('src', /codex-openai\.png$/)
  await expect(logo).toHaveCSS('opacity', '1')
  // Render the same SessionListItem used by ChatPanel. Compare the actual
  // pseudo-element keyframes so a second animation with similar colors fails.
  await page.evaluate(() => {
    const { sessionStates } = (window as any).personWorkspaceFixture
    sessionStates.sessions.set('person-main-a', { sessionId: 'person-main-a', working: true })
  })
  const session = page.locator('.session-item-agent-logo-wrap.streaming').first()
  await expect(session).toBeVisible()
  const glow = (el: Element) => {
    const style = getComputedStyle(el, '::before')
    const animation = el.getAnimations({ subtree: true }).find(a => a instanceof CSSAnimation && a.animationName.startsWith('rainbow-glow'))
    const frames = (animation?.effect as KeyframeEffect)?.getKeyframes().map(frame => [frame.offset, frame.boxShadow])
    return { frames, radius: style.borderRadius, inset: style.inset, duration: style.animationDuration,
      easing: style.animationTimingFunction, iterations: style.animationIterationCount }
  }
  const reference = await session.evaluate(glow)
  expect(reference.frames).toHaveLength(7)
  expect(await light(0).evaluate(glow)).toEqual(reference)
  const shadow = () => light(0).evaluate(el => getComputedStyle(el, '::before').boxShadow)
  const first = await shadow()
  await expect.poll(shadow).not.toBe(first)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await light(0).evaluate(glow)).toEqual(await session.evaluate(glow))
  expect(await shadow()).not.toBe('none')
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  // The first task still has a pending report. Only the second is executing.
  tasks[0].execution_state = 'finished'
  state.streams.get('person-main-a')!('person.updated', {})
  await expect(light(0)).toHaveCount(0)
  await expect(light(1)).toBeVisible()
  const stopped = await icons.first().locator('.task-logo').evaluate(el => getComputedStyle(el, '::before').boxShadow)
  expect(stopped).toBe('none')
  await evidence(page, 'running-one')
  tasks[0].execution_state = 'running'
  tasks[0].execution_selection_json = JSON.stringify({ ...selection, runtime: 'claude-code' })
  tasks[1].execution_state = 'waiting_approval'
  state.streams.get('person-main-a')!('person.updated', {})
  await expect(light(0)).toBeVisible()
  await expect(light(1)).toHaveCount(0)
  await expect(logo).toHaveAttribute('src', /claude-code\.svg$/)
  await bot(page, '研发 Bot')
  await expect.poll(() => state.streams.has('person-main-b')).toBe(true)
  await expect(light(0)).toBeVisible()
  tasks[0].execution_state = 'interrupted'
  tasks[1].execution_state = 'running'
  tasks[0].execution_selection_json = JSON.stringify({ ...selection, runtime: 'pi' })
  state.streams.get('person-main-b')!('person.updated', {})
  await expect(light(0)).toHaveCount(0)
  await expect(light(1)).toBeVisible()
  await expect(logo).toHaveAttribute('src', /pi\.svg$/)
  const icon = await hoverShortcut(page, '日常助手', tasks[1].title)
  await evidence(page, 'running-hover')
  expect(reads).toEqual([])
  await icon.click()
  await expect(page.locator('.person-task-chat .task-identity-title')).toHaveText(tasks[1].title)
  expect(reads[0]).toBe('/api/studio/person/tasks/a2/chat')
  tasks[1].execution_state = 'finished'
  tasks[1].running = false
  state.streams.get('person-main-b')!('person.updated', {})
  await expect(page.locator('.task-logo.streaming')).toHaveCount(0)
  await expect(icons).toHaveCount(2)
  await page.locator('.task-chat-close').click()
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await expect(icons.nth(1).locator('img')).toBeVisible()
  await expect(logo).toHaveAttribute('src', /pi\.svg$/)
  await evidence(page, 'running-ended')
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})

test('keeps a pinned task identifiable and clickable when the Agent image fails to load', async ({ page }) => {
  await page.route('**/coding-agents/codex-openai.png', route => route.abort())
  const state = await setup(page, true)
  const task = state.tasks[0]
  task.execution_state = 'running'
  task.execution_selection_json = JSON.stringify({ ...selection, agentId: 'worker', agentName: '前端工程师' })
  await page.locator('.person-task-island__toggle').click()
  await dragTaskToEdge(page.getByRole('button', { name: task.title, exact: true }))
  await page.mouse.up()
  const icon = page.locator('.task-shortcut')
  await expect(icon.getByRole('img', { name: 'Codex' })).toHaveText('C')
  await expect(icon.locator('.task-logo.streaming')).toBeVisible()
  await icon.hover()
  await expect(page.locator('.task-shortcut-info strong')).toHaveText(task.title)
  await expect(page.locator('.person-task-chat')).toHaveCount(0)
  await icon.click()
  await expect(page.locator('.person-task-chat .task-identity-title')).toHaveText(task.title)
  expect(state.taskMutations).toEqual([])
  expect(state.errors).toEqual([])
})
