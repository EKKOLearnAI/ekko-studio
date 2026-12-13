import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'

async function openDevicePanel(page: Page, query = '') {
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/cloud-workspace.ts').replace(/^\//, '')
  await page.route('**/__workspace__*', route => route.fulfill({ contentType: 'text/html',
    body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__workspace__' + query)
  await expect(page.getByTestId('remote-device-local')).toBeVisible()
}

test('keeps URL setup independent of cloud sign-in and hides pairing in URL remote mode', async ({ page }) => {
  const cloudCalls: string[] = []
  await page.route('https://api.ekkostudio.xyz/**', route => {
    cloudCalls.push(route.request().url())
    return route.abort()
  })
  await openDevicePanel(page, '?signedOut')
  const panel = page.getByTestId('remote-devices-panel')
  await expect(panel).not.toContainText('EkkoCloud')
  await expect(panel.getByRole('heading')).toHaveText('Remote devices')
  await panel.getByRole('button', { name: 'Add remote device' }).click()
  await page.locator('#remote-device-name').fill('LAN')
  await page.locator('#remote-device-url').fill('http://localhost:6060')
  await page.getByText('Studio pairing code', { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in to EkkoCloud' })).toBeVisible()
  await expect(page.getByPlaceholder('Studio pairing code')).toBeDisabled()
  await page.getByText('URL', { exact: true }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByTestId('remote-device-url-0')).toContainText('LAN')
  await expect(page.getByTestId('remote-device-url-0')).toContainText('http://localhost:6060')
  await page.getByTestId('remote-device-url-0').getByRole('button', { name: 'Open in new window' }).click()
  expect(await page.evaluate(() => (window as any).openedUrls)).toEqual(['url-0'])
  await expect(page.getByTestId('remote-device-local')).toContainText('Current device')
  await page.goto('/__workspace__?remoteMode')
  await expect(panel.getByRole('button', { name: 'Paired devices' })).toHaveCount(0)
  await panel.getByRole('button', { name: 'Add remote device' }).click()
  await expect(page.locator('#remote-device-name')).toBeVisible()
  await expect(page.getByText('Studio pairing code', { exact: true })).toHaveCount(0)
  expect(cloudCalls).toEqual([])
})

test('signs in from the pairing option and enables the code only after approval', async ({ page }) => {
  let approved = false
  const calls: string[] = []
  await page.route('https://api.ekkostudio.xyz/api/studio/website-account/**', route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()!
    calls.push(action)
    const reply = (data: object) => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { ok: true, ...data } })
    if (action === 'start') return reply({ cloud: true, viewer: '1'.repeat(64), approval: '2'.repeat(64), expiresAt: Date.now() + 300000 })
    if (action === 'status') return reply(approved
      ? { cloud: true, status: 'active', label: 'test', nonce: '3'.repeat(64) } : { status: 'pending' })
    if (action === 'token') return reply({ accessToken: '4'.repeat(64), expiresAt: Date.now() + 3600000 })
    if (action === 'entitlements') return reply({ access: {
      mode: 'paid', hstudio: { active: true, permanent: true, expiresAt: null }, cloud: { active: true, expiresAt: null },
    } })
    return route.abort()
  })
  await openDevicePanel(page, '?signedOut')
  await page.getByRole('button', { name: 'Add remote device' }).click()
  await page.getByText('Studio pairing code', { exact: true }).click()
  await page.getByRole('button', { name: 'Sign in to EkkoCloud' }).click()
  await expect(page.locator('.website-code')).toHaveText('22222222')
  approved = true
  await expect(page.getByPlaceholder('Studio pairing code')).toBeEnabled({ timeout: 10000 })
  await expect.poll(() => calls).toContain('entitlements')
  expect(calls).not.toContain('pair')
})

test('local, A and B stay open together through streaming, failures, reconnect and closing one window', async ({ page, browser, baseURL }) => {
  const devices = ['A', 'B'].map(name => ({ machineId: 'hwui_' + name.repeat(20), connectionId: name, online: true, name }))
  const runs: string[] = []
  const localWrites: string[] = []
  const uploads: Record<string, Buffer> = {}
  const fileWrites: string[] = []
  let stalled = false
  let rejectOpen = false
  const terminalInput: string[] = []
  const replies: string[] = []
  const reads: string[] = []
  const actions: string[] = []
  let workflowState = 'idle'
  const pairings: unknown[] = []
  let pluginEnabled = true
  const room = { id: 'team', name: 'My team' }
  let dropConnection!: () => void
  let recovering = false
  let completeA!: () => void
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url())
    if (url.hostname !== 'api.ekkostudio.xyz') {
      localWrites.push(url.pathname)
      return route.abort()
    }
    const device = devices.find(d => d.connectionId === route.request().postDataJSON().connectionId)
    if (url.pathname.endsWith('/remote/pair')) {
      pairings.push(route.request().postDataJSON().pairing)
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { ok: true, ...devices[0] } })
    }
    if (device?.name === 'B' && rejectOpen && url.pathname.endsWith('/connect')) {
      rejectOpen = false
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { ok: false, error: 'offline' } })
    }
    await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { ok: true, devices, cloud: true, nonce: 'b'.repeat(64),
      accessToken: 'c'.repeat(64), expiresAt: Date.now() + 3600000, ticket: 'd'.repeat(64), machineId: device?.machineId } })
  })
  await page.routeWebSocket('**/socket.io/**', socket => {
    let device = devices[0]!
    let chunk: ((bytes: Buffer) => void) | undefined
    let uploadId = ''
    let staged = Buffer.alloc(0)
    let content = Buffer.alloc(0)
    socket.send('0' + JSON.stringify({ sid: 'relay', upgrades: [], pingInterval: 60000, pingTimeout: 60000 }))
    const emit = (event: string, data: unknown) => socket.send('42/app-relay,' + JSON.stringify([event, data]))
    socket.onMessage(raw => {
      if (Buffer.isBuffer(raw) && chunk) {
        const receive = chunk
        chunk = undefined
        return receive(raw)
      }
      const text = String(raw)
      if (text.startsWith('40/app-relay,')) {
        const auth = JSON.parse(text.slice(text.indexOf(',') + 1))
        device = devices.find(d => d.machineId === auth.machineId)!
        dropConnection = () => { recovering = true; socket.close() }
        socket.send('40/app-relay,{"sid":"fixture"}')
        emit('relay.ready', { ...device, hostConnected: true, capabilities: ['socket.chat-run', 'socket.global-agent'] })
      }
      const binary = text.startsWith('451-/app-relay,')
      if (!binary && !text.startsWith('42/app-relay,')) return
      const start = text.indexOf('[')
      const [event, data] = JSON.parse(text.slice(start))
      const ackId = text.slice(binary ? 4 : 2, start)
      const ack = (value: object) => socket.send('43' + ackId + JSON.stringify([value]))
      const session = { profile: 'default', id: 'same', title: 'Chat ' + device.name, agent: 'ekko-agent', source: 'builtin_agent' }
      if (event === 'http.download.chunk') {
        expect(data.id).toBe('download-' + device.name)
        socket.send('461-' + ackId + JSON.stringify([{ id: data.id, totalBytes: content.length, receivedBytes: content.length,
          done: true, bodyBytes: { _placeholder: true, num: 0 } }]))
        return socket.send(content)
      }
      if (event === 'http.request') {
        const url = new URL(data.path, 'https://fixture.invalid')
        const json = (body: object) => ack({ status: 200, body })
        if (data.method !== 'GET') actions.push(device.name + ' ' + url.pathname)
        if (url.pathname === '/api/hermes/kanban/boards') return json({ boards: [{ slug: 'dev', name: 'Dev' }] })
        if (url.pathname === '/api/hermes/kanban/complete') {
          expect(data.body.task_ids).toEqual(['task'])
          return json({ ok: true })
        }
        if (url.pathname === '/api/hermes/kanban') {
          if (data.method === 'POST') return json({ task: { title: data.body.title } })
          return json({ tasks: [{ id: 'task', title: 'Design notes', status: 'todo' }] })
        }
        if (url.pathname === '/api/navigation') {
          if (data.method === 'PUT') expect(data.body.items).toContain('chat')
          return json({ items: ['chat'] })
        }
        if (url.pathname === '/api/studio/plugins/demo') {
          expect(data.method).toBe('PATCH')
          expect(data.body).toEqual({ enabled: false, revision: 2 })
          pluginEnabled = false
          return json({ ok: true })
        }
        if (url.pathname === '/api/studio/plugins') return json({ revision: 2,
          plugins: [{ manifest: { name: 'Calendar demo', id: 'demo', version: '1' }, status: pluginEnabled ? 'active' : 'disabled', enabled: pluginEnabled }] })
        if (url.pathname === '/api/studio/group-chat/rooms') return json({ rooms: [room] })
        if (url.pathname === '/api/studio/group-chat/rooms/team') return json({ room, messages: [] })
        if (url.pathname === '/api/studio/workflows') return json({ workflows: [{ id: 'task', name: 'Morning news', profile: 'default' }] })
        if (url.pathname === '/api/studio/workflows/task/run') {
          workflowState = 'pending_approval'
          return json({ ok: true, status: 'accepted' })
        }
        if (url.pathname === '/api/studio/workflows/task/runs/test/nodes/verify/approval') {
          expect(data.body).toEqual({ approved: true, executionId: 'check' })
          workflowState = 'running'
          return json({ ok: true })
        }
        if (url.pathname === '/api/studio/workflows/task/runs/test/stop') {
          workflowState = 'stopped'
          return json({ ok: true })
        }
        if (url.pathname.endsWith('/complete') && data.path.includes('app-uploads')) {
          expect(staged).toEqual(Buffer.from([11, 12, 13]))
          return json({ files: [{ path: '/target/attached.dat', name: 'attached.dat' }] })
        }
        if (data.path.startsWith('/api/studio/app-uploads')) {
          fileWrites.push(device.name)
          if (data.method === 'POST') {
            uploadId = data.body.id
            staged = Buffer.alloc(0)
            return ack({ status: 200, body: { id: uploadId, maxChunkBytes: 2, nextOffset: 0 } })
          }
          if (data.method === 'DELETE') {
            expect(data.path).toBe('/api/studio/app-uploads/' + uploadId)
            staged = Buffer.alloc(0)
            return ack({ status: 200, body: { ok: true } })
          }
          expect(data.path).toBe('/api/studio/app-uploads/' + uploadId + '/chunks?offset=' + staged.length)
          chunk = bytes => {
            staged = Buffer.concat([staged, bytes])
            ack({ status: 200, body: { id: uploadId, nextOffset: staged.length } })
          }
          return
        }
        if (url.pathname.includes('/workspace-file')) {
          expect(data.headers['x-hermes-profile']).toBe('default')
          expect(data.headers.authorization).toBeUndefined()
          expect(url.searchParams.get('workspaceRoot')).toBe('/work')
          expect(url.pathname).toContain('/sessions/same/')
          const path = url.searchParams.get('path')
          if (url.pathname.endsWith('/list')) {
            const entries = path === '' ? [{ name: 'docs', path: 'docs', isDir: true }] :
              [{ name: 'same.txt', path: 'docs/same.txt', isDir: false, size: 5 }]
            if (path === 'docs' && uploads[device.name]) {
              entries.push({ name: 'new.bin', path: 'docs/new.bin', isDir: false, size: 3 })
            }
            return ack({ status: 200, body: { path, entries } })
          }
          if (url.pathname.endsWith('/upload')) {
            fileWrites.push(device.name)
            expect(data.body).toEqual({ uploadId, path: 'docs/new.bin' })
            if (uploads[device.name]) return ack({ status: 409, body: { code: 'EEXIST' } })
            uploads[device.name] = staged
            return ack({ status: 200, body: { ok: true, path: data.body.path } })
          }
          expect(url.searchParams.get('download')).toBe('1')
          if (stalled) return
          content = path === 'docs/new.bin' ? uploads[device.name]! : Buffer.from('doc ' + device.name)
          return ack({ status: 200, download: { id: 'download-' + device.name, totalBytes: content.length } })
        }
        if (data.path.includes('/messages/paginated')) {
          return ack({ status: 200, body: { session, offset: 1, hasMore: false, messages: [
            { id: 1, role: 'user', content: 'Earlier message' },
            { id: 2, role: 'assistant', content: 'History ' + device.name },
          ] } })
        }
        const body = data.path.startsWith('/api/app/profiles')
          ? { profiles: [{ name: 'default' }], workspace: { version: 1, userId: 1, username: 'demo', files: true, terminal: true, globalAgent: true } }
          : data.method === 'POST' ? { session: { ...session, id: 'new', title: 'Created' } } : { sessions: [
            session, { ...session, id: 'global', title: 'Remote global', source: 'global_agent' },
          ] }
        return ack({ status: 200, body: JSON.stringify(body) })
      }
      if (event === 'socket.close') return
      const notify = (event: string, payload: object) => emit('socket.event', { id: data.id, namespace: data.namespace, event, payload })
      if (event === 'socket.open' && data.query?.session_state === '1') {
        notify('sessions.state.snapshot', { sessions: [
          { sessionId: 'same', profile: 'default', unread: true, lastMessageId: 3 },
          { sessionId: 'global', profile: 'other', unread: true, lastMessageId: 5 },
        ] })
      }
      if (event === 'socket.open' && data.namespace === '/terminal') {
        expect(data.query).toEqual({ profile: 'default', source: 'single', sourceId: 'same' })
      }
      if (data.ack) {
        const answer = (payload: object) => ack({ id: data.id, ok: true, payload })
        const ok = (data: object = {}) => answer({ ok: true, data })
        const shell = { id: 'shell', shell: 'zsh', pid: 123, cwd: '/work', exitCode: null }
        switch (data.event) {
          case 'terminal.capabilities': return ok({ available: true, version: 1, outputPush: true })
          case 'terminal.list': return ok({ terminals: [] })
          case 'terminal.create': return ok({ terminal: shell })
          case 'terminal.attach': return ok({ ...shell, lease: 'bound' })
          case 'terminal.input':
            expect(data.payload.lease).toBe('bound')
            terminalInput.push(data.payload.data)
            return ok()
          case 'terminal.read':
            if (data.payload.cursor === 0) notify('terminal.output', { lease: 'bound', terminalId: 'shell',
              cursor: 1, latest: 1, exitCode: null, chunks: [{ seq: 1, data: 'remote$ ' }] })
            return ok()
          case 'sessions.read':
            reads.push(device.name + ':' + data.payload.sessionId)
            return ok()
          case 'workflow.status.subscribe':
            expect(data.payload.profile).toBe('default')
            return ok({ statuses: [{ workflowId: 'task', status: workflowState, runId: 'test', updatedAt: Date.now(),
              pendingApprovals: workflowState === 'pending_approval' ? [{ executionId: 'check', nodeId: 'verify' }] : [] }] })
          case 'join': return answer({ roomId: 'team', messages: [{ id: '01', senderName: 'Alex', roomId: 'team', content: 'Team message' }] })
          case 'message': return answer({ id: data.payload.id })
          default: return ok()
        }
      }
      ack({ id: data.id, ok: true })
      if (event !== 'socket.event') return
      const push = (event: string, fields = {}) => emit('socket.event', {
        id: data.id, namespace: data.namespace, event, payload: { session_id: data.payload.session_id, ...fields },
      })
      if (data.event === 'resume') {
        expect(data.namespace).toBe(data.payload.session_id === 'global' ? '/global-agent' : '/chat-run')
        push('resumed', { workspace: '/work', isWorking: recovering, hasMoreBefore: true, messageLoadedCount: 1,
          events: recovering ? [{ event: 'message.delta', data: { delta: 'Recovered reply' } }] : [],
          messages: [{ id: 2, role: 'assistant', content: 'History ' + device.name }] })
        recovering = false
      }
      if (data.event === 'run') {
        if (Array.isArray(data.payload.input)) {
          expect(data.payload.input[1]).toMatchObject({ type: 'file', path: '/target/attached.dat', name: 'attached.dat' })
          push('run.started')
          return push('run.completed', { output: 'Received file' })
        }
        runs.push(device.name + '/' + data.payload.input)
        push('run.started')
        push('message.delta', { delta: 'Streaming ' + device.name })
        if (device.name === 'A') completeA = () => push('run.completed', { output: 'Finished A' })
        if (device.name === 'A') push('approval.requested', { approval_id: 'one', command: 'pwd' })
      }
      if (data.event === 'approval.respond') {
        replies.push(data.payload.choice)
        push('approval.resolved', { approval_id: 'one' })
        push('clarify.requested', { clarify_id: 'two', question: 'Which folder?' })
      }
      if (data.event === 'clarify.respond') {
        replies.push(data.payload.response)
        push('clarify.resolved', { clarify_id: 'two' })
      }
      if (data.event === 'abort') push('abort.completed')
    })
  })

  // A separate browser context per machine stands in for Electron's persisted Session.
  const contexts = await Promise.all(devices.map(() => browser.newContext({ baseURL })))
  const children = new Map<string, Page>()
  const views = () => page.evaluate(() => (window as any).views as Record<string, string>)
  await page.exposeFunction('deliver', (id: string, data: unknown) =>
    children.get(id)?.evaluate(value => (window as any).receive(value), data))
  await openDevicePanel(page)
  const add = page.getByRole('button', { name: 'Add remote device' })
  const pairingMethod = page.getByText('Studio pairing code', { exact: true })
  const code = page.getByPlaceholder('Studio pairing code')
  await add.click()
  await pairingMethod.click()
  await expect(page.locator('#remote-device-url')).toHaveCount(0)
  await code.fill('invalid')
  await page.getByRole('button', { name: 'Add and connect' }).click()
  await expect(page.getByText(/Invalid or expired code/)).toBeVisible()
  await code.fill('cancelled')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await add.click()
  await pairingMethod.click()
  await expect(code).toHaveValue('')
  expect(pairings).toEqual([])
  const pairing = { t: 'hsac', v: 1, c: 'cloud', m: devices[0]!.machineId, p: '1709c565-7d14-4e4b-9314-ce99cbc67d3d',
    k: 'K'.repeat(43), e: Math.floor(Date.now() / 1000) + 90 }
  await code.fill(JSON.stringify(pairing))
  await page.getByRole('button', { name: 'Add and connect' }).click()
  await expect(page.getByRole('button', { name: 'Open in new window' })).toBeEnabled()
  expect(pairings).toEqual([{ machineId: pairing.m, preconnectId: pairing.p, matchingCode: pairing.k }])
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.studio-remote-modal')).toBeHidden()
  await page.getByRole('button', { name: 'Paired devices' }).click()
  async function enter(index: number) {
    const row = page.locator('.device').filter({ has: page.getByTitle(devices[index]!.machineId) })
    await row.getByRole('button', { name: 'Connect', exact: true }).click()
    await row.getByRole('button', { name: 'Open in new window' }).click()
    await expect(page.locator('.studio-remote-modal')).toBeHidden()
    const id = (await views())[devices[index]!.connectionId]!
    const child = await contexts[index]!.newPage()
    children.set(id, child)
    await child.exposeFunction('command', (data: unknown) => page.evaluate(([id, command]) =>
      (window as any).command(id, command), [id, data]))
    await child.addInitScript(() => {
      const view = window as any
      view.cloudChat = {
        send(command: any) {
          if (command.action?.bytes) command.action.bytes = Array.from(new Uint8Array(command.action.bytes))
          if (command.attachment?.bytes) command.attachment.bytes = Array.from(new Uint8Array(command.attachment.bytes))
          return view.command(command)
        },
        listen(fn: Function) {
          view.receive = (update: any) => {
            if (update.result?.bytes) update.result.bytes = Uint8Array.from(update.result.bytes).buffer
            fn(update)
          }
        },
      }
    })
    await child.goto('/cloud-chat.html')
    await expect(child.getByText('History ' + devices[index]!.name)).toBeVisible()
    expect(new URL(child.url()).hash).toBe('')
    return child
  }

  try {
    const first = await enter(0)
    for (const index of [0, 1, 0]) {
      const view = index === 0 ? first : await enter(index)
      const input = view.locator('textarea')
      await view.getByRole('button', { name: 'Files', exact: true }).click()
      await expect(view.locator('.location')).toContainText('/work')
      if (runs.length < 2) await view.getByRole('button', { name: 'docs' }).click()
      const doc = view.locator('li').filter({ hasText: 'same.txt' })
      await doc.getByText('Preview').click()
      await expect(view.locator('.preview pre')).toHaveText('doc ' + devices[index]!.name)
      if (!runs.length) {
        const file = { name: 'new.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 17, 255]) }
        const picker = view.locator('.files input[type=file]')
        await picker.setInputFiles(file)
        const uploaded = view.locator('li').filter({ hasText: file.name })
        await expect(uploaded).toBeVisible()
        await picker.setInputFiles({ ...file, buffer: Buffer.from([1, 2, 3]) })
        await expect(view.getByText(/already exists/)).toBeVisible()
        const download = view.waitForEvent('download')
        await uploaded.getByText('Download').click()
        expect(await readFile(await (await download).path())).toEqual(file.buffer)
      }
      await expect(view.getByText('new.bin', { exact: true })).toHaveCount(index === 0 ? 1 : 0)
      await view.keyboard.press('Escape')
      await expect(view.locator('.files')).toBeHidden()
      if (runs.length === 2) {
        await expect(input).toHaveValue('draft A')
        await expect(view.getByText('attached.dat', { exact: true })).toBeVisible()
        await view.getByRole('button', { name: 'Send' }).click()
        await expect(view.getByText('Received file')).toBeVisible()
        await view.getByRole('button', { name: /New Chat/ }).click()
        await expect(view.locator('.title')).toHaveText('Created')
        await view.getByText('Back to this computer').click()
        expect(Object.keys(await views())).toEqual(['A'])
        await page.getByRole('button', { name: 'Paired devices' }).click()
        await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
        await expect.poll(views).toEqual({})
        await page.keyboard.press('Escape')
        await first.close()
      } else {
        const name = devices[index]!.name
        await expect(input).toHaveValue('')
        if (index === 0) {
          await view.getByRole('button', { name: 'Terminal', exact: true }).click()
          await view.getByRole('button', { name: 'New Terminal' }).click()
          await expect(view.locator('.xterm-rows')).toContainText('remote$')
          await view.locator('.xterm-helper-textarea').focus()
          await view.keyboard.type('pwd')
          await expect.poll(() => terminalInput.join('')).toBe('pwd')
          // Escape belongs to the focused terminal application.
          await view.locator('.n-drawer-header__close').click()
          await expect(view.locator('.shell')).toBeHidden()
          async function openPage(label: string) {
            await view.locator('aside .n-select').click()
            await view.locator('.n-base-select-option').getByText(label, { exact: true }).click()
          }
          async function confirm(label: string) {
            await view.getByRole('button', { name: label, exact: true }).click()
            await view.locator('.n-popconfirm:visible button').last().click()
          }
          await openPage('Kanban')
          await expect(view.getByText('Design notes')).toBeVisible()
          await view.getByPlaceholder('New Task').fill('Remote task')
          await view.getByRole('button', { name: 'Create', exact: true }).click()
          await expect.poll(() => actions.includes('A /api/hermes/kanban')).toBe(true)
          await confirm('Complete')
          await expect.poll(() => actions.includes('A /api/hermes/kanban/complete')).toBe(true)
          await openPage('Workflow')
          await expect(view.getByText('Morning news')).toBeVisible()
          await confirm('Start')
          await view.getByRole('button', { name: 'Agree', exact: true }).click()
          await expect.poll(() => workflowState).toBe('running')
          await view.getByRole('button', { name: 'Stop', exact: true }).click()
          await expect.poll(() => workflowState).toBe('stopped')
          await openPage('Plugins')
          await expect(view.getByText(/Calendar demo/)).toBeVisible()
          await confirm('Disable')
          await expect(view.getByRole('button', { name: 'Enable', exact: true })).toBeVisible()
          expect(new URL(view.url()).hash).toBe('')
          await openPage('Settings')
          await expect(view.getByText('Navigation settings')).toBeVisible()
          await view.getByRole('button', { name: 'Save', exact: true }).click()
          await expect.poll(() => actions.includes('A /api/navigation')).toBe(true)
          await openPage('Group Chat')
          await expect(view.getByText('Team message')).toBeVisible()
          await view.locator('.tools textarea').fill('Team reply')
          await view.getByRole('button', { name: 'Send' }).click()
          await expect(view.getByText('Team reply')).toBeVisible()
          await openPage('Global Agent')
          await expect(view.locator('.title')).toHaveText('Remote global')
          await openPage('Chat')
          await expect(view.locator('.title')).toHaveText('Chat A')
          await view.getByRole('button', { name: /More/ }).click()
          await expect(view.getByText('Earlier message')).toBeVisible()
          await expect(view.getByText('History A')).toHaveCount(1)
        }
        if (index === 1) await expect(view.getByText('attached.dat')).toHaveCount(0)
        await input.fill('hello')
        await view.getByRole('button', { name: 'Send' }).click()
        await expect(view.getByText('Streaming ' + name)).toBeVisible()
        if (index === 0) {
          await view.getByRole('button', { name: 'Allow once' }).click()
          await view.getByPlaceholder('Type your answer...').fill('docs')
          await view.getByRole('button', { name: 'Reply' }).click()
          await expect(view.locator('.question')).toBeHidden()
          const chooser = view.waitForEvent('filechooser')
          await view.locator('footer .n-button').first().click()
          await (await chooser).setFiles({
            name: 'attached.dat', mimeType: 'application/octet-stream', buffer: Buffer.from([11, 12, 13]),
          })
          await expect(view.getByText('attached.dat')).toBeVisible()
          rejectOpen = true
          await view.getByText('Paired devices').click()
          await page.locator('.device').filter({ has: page.getByTitle(devices[1]!.machineId) })
            .getByRole('button', { name: 'Connect', exact: true }).click()
          await expect(page.getByText(/Check your network/)).toBeVisible()
          await expect(view.getByText('Streaming A')).toBeVisible()
        }
        if (index === 1) {
          stalled = true
          await view.getByRole('button', { name: 'Files', exact: true }).click()
          await doc.getByText('Preview').click()
          await expect(view.locator('.transfer')).toContainText('same.txt')
          dropConnection()
          await expect(view.locator('.files')).toBeHidden()
          stalled = false
          await expect(view.getByText('Recovered reply')).toBeVisible()
          await expect(view.getByText('Streaming B')).toHaveCount(0)
          await view.getByRole('button', { name: 'Stop' }).click()
          await expect(view.getByRole('button', { name: 'Send' })).toBeVisible()
        }
        await input.fill('draft ' + name)
        if (index === 1) {
          const { A, B } = await views()
          expect(A).toBeTruthy()
          expect(B).toBeTruthy()
          await expect(first.getByText('Streaming A')).toBeVisible()
          await expect(first.locator('textarea')).toHaveValue('draft A')
          await expect(page.getByTestId('remote-device-local')).toBeVisible()
          await view.getByText('Paired devices').click()
          await page.locator('.device').filter({ has: page.getByTitle(devices[0]!.machineId) })
            .getByRole('button', { name: 'Show window' }).click()
          expect(await page.evaluate(() => (window as any).focused)).toBe(A)
          expect(await views()).toEqual({ A, B })
          await page.evaluate(id => (window as any).command(id, { type: 'closed' }), B)
          await view.close()
          expect(await views()).toEqual({ A })
          completeA()
          await expect(first.getByText('Finished A')).toBeVisible()
          await first.reload()
          await expect(first.getByText('History A')).toBeVisible()
        }
      }
    }
    expect(runs).toEqual(['A/hello', 'B/hello'])
    expect(pairings).toHaveLength(1)
    expect(replies).toEqual(['once', 'docs'])
    expect(reads).toContain('A:same')
    expect(reads.some(value => value.includes('global'))).toBe(false)
    expect(new Set(fileWrites)).toEqual(new Set(['A']))
    expect(uploads).toEqual({ A: Buffer.from([0, 17, 255]) })
    expect(localWrites).toEqual([])
    expect(await page.evaluate(() => localStorage.getItem('draft:same'))).toBe('local draft')
    await expect(page.locator('.studio-remote-modal')).toBeHidden()
  } finally { await Promise.all(contexts.map(c => c.close())) }
})
