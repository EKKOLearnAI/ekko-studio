import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

async function setup(page: Page, password = false, role = 'super_admin') {
  await page.addInitScript(({ blocked, role }) => {
    localStorage.setItem('hermes_api_key', 'test.' + btoa(JSON.stringify({ role, sub: '1' })) + '.fixture')
    const devices = [{ id: 'desk', name: '工作室电脑', serverUrl: 'https://studio.example.com' }]
    let localName: string | undefined
    const automatic = new Set<string>()
    const terminals = new Set<string>()
    const aliases: Record<string, string> = {}
    const list = () => ({ localName, activeDeviceId: null, activeServerUrl: null,
      devices: devices.map(device => ({ ...device, hasLogin: automatic.has(device.id) })) })
    let phase = sessionStorage.getItem('networkPhase') || 'off'
    const state = () => phase !== 'online' ? { phase, peers: [], terminalDevices: [...terminals] } : {
      terminalDevices: [...terminals],
      phase, network: 'Ekko Lab', self: { id: 'local', name: 'mac-mini', ip: '100.86.32.18', online: true },
      peers: [
        {
          id: 'laptop', name: aliases.laptop || 'MacBook Pro', ip: '100.86.32.19', hasLogin: automatic.has('laptop'),
          online: !sessionStorage.laptopStatus, unreachable: sessionStorage.laptopStatus === 'unreachable',
        },
        { id: 'linux', name: aliases.linux || 'Linux', ip: '100.86.32.20', online: false },
      ],
    }
    const calls: string[] = []
    Object.assign(window, {
      __APP_VERSION__: 'fixture', calls,
      hermesDesktop: {
        isDesktop: true,
        remoteDevices: {
          list,
          add: ({ name, serverUrl, login }: any) => {
            if (login?.username && login?.password) automatic.add('new')
            devices.push({ name, serverUrl, id: 'new' })
            return list()
          },
          saveLogin: (id: string, login: any) => {
            if (login) automatic.add(id)
            else automatic.delete(id)
            return list()
          },
          rename: (id: string | null, name: string) => {
            if (id === null) localName = name
            else devices.find(d => d.id === id)!.name = name
            return list()
          },
          remove: (id: string) => { devices.splice(devices.findIndex(d => d.id === id), 1); return list() },
          open: (id: string | null) => {
            calls.push('saved:' + id)
            if (id === 'desk' && (window as any).holdDesk) return (window as any).holdDesk
          },
        },
        studioNetwork: {
          state,
          setTerminal: (id: string, enabled: boolean) => {
            if (enabled) terminals.add(id)
            else terminals.delete(id)
            calls.push('terminal:' + id + ':' + enabled)
            return state()
          },
          saveLogin: (id: string, login: any) => {
            if (login) automatic.add(id)
            else automatic.delete(id)
            return state()
          },
          rename: (id: string, name: string, savedId?: string) => {
            aliases[id] = name
            if (savedId) devices.find(d => d.id === savedId)!.name = name
            return state()
          },
          start: () => { if (blocked) throw Error('NETWORK_PASSWORD'); phase = 'login'; return state() },
          login: () => { phase = 'online'; return state() },
          stop: () => { phase = 'off'; return state() },
          open: (id: string) => calls.push('network:' + id),
        },
      },
    })
  }, { blocked: password, role })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/studio-devices.ts').replace(/^\//, '')
  await page.route('**/__studio_devices__', route => route.fulfill({
    contentType: 'text/html',
    body: `<meta name="viewport" content="width=device-width, initial-scale=1"><style>#app,.n-config-provider{height:100vh}</style><div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: { devices: [] } }))
  await page.goto('/__studio_devices__#/hermes/connections?tab=remote&keep=1')
}

test('the main app requests a background resume on sign-in and on relaunch without opening the devices panel', async ({ page }) => {
  const token = 'test.' + Buffer.from(JSON.stringify({ role: 'super_admin', sub: '1' })).toString('base64url') + '.fixture'
  await page.addInitScript(() => {
    Object.assign(window, {
      hermesDesktop: {
        isDesktop: true, windowKind: 'main',
        studioNetwork: { resume: async () => { sessionStorage.resumes = Number(sessionStorage.resumes || 0) + 1 } },
      },
    })
  })
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname === '/health', route => {
    const data: Record<string, unknown> = {
      '/health': { status: 'ok' },
      '/api/auth/status': { hasPasswordLogin: true, hasUsers: true },
      '/api/auth/login': { token, userId: 1, theme: {} },
      '/api/auth/me': { user: { id: 1, username: 'Tester', role: 'super_admin' } },
      '/api/navigation': { items: ['studioPlugins', 'connections'] },
      '/api/studio/plugins': { revision: 1, plugins: [] },
      '/api/studio/plugins/events': { generation: 'test', cursor: 0, events: [] },
      '/api/hermes/profiles': { profiles: [{ name: 'default', active: true }] },
      '/api/hermes/available-models': {
        groups: [{ provider: 'fixture', models: ['model'], has_api_key: true }], allProviders: [], default: 'model', default_provider: 'fixture',
      },
    }
    return route.fulfill({ json: data[new URL(route.request().url()).pathname] ?? {} })
  })
  const resumes = () => page.evaluate(() => Number(sessionStorage.resumes || 0))
  await page.goto('/#/home')
  await expect(page.locator('.login-form')).toBeVisible()
  expect(await resumes()).toBe(0)
  await page.locator('.login-form input[type=text]').fill('Tester')
  await page.locator('.login-form input[type=password]').fill('fixture')
  await page.locator('.login-form button[type=submit]').click()
  await expect(page).toHaveURL(/#\/studio\/plugins/)
  await expect.poll(resumes).toBe(1)
  await page.reload()
  await expect.poll(resumes).toBe(2)
})

test('a failed background connection can be cancelled without starting it again', async ({ page }) => {
  await setup(page)
  const network = page.getByTestId('studio-network')
  await expect(network.getByText('开启组网')).toBeVisible()
  await page.evaluate(() => {
    const api = (window as any).hermesDesktop.studioNetwork
    api.state = () => ({ phase: 'failed', reconnect: true, peers: [] })
  })
  await page.getByRole('button', { name: /刷新/ }).click()
  await expect(network).toContainText('启动都会自动重连')
  await network.getByRole('button', { name: '取消自动重连' }).click()
  await expect(network.getByText('开启组网')).toBeVisible()
  await expect(network.getByText('取消自动重连')).toHaveCount(0)
})

test('one Studio tab retains saved devices alongside discovered peers and opens either without switching', async ({ page }, testInfo) => {
  await setup(page)
  const panel = page.getByTestId('remote-devices-panel')
  const network = page.getByTestId('studio-network')
  await expect(panel).toContainText('工作室电脑')
  await expect(panel.getByRole('button', { name: /切换|重启/ })).toHaveCount(0)
  await expect(page.getByText('远程设备', { exact: true })).toHaveCount(0)
  await page.getByText('小方盒', { exact: true }).first().click()
  await expect(page).toHaveURL(/tab=mcu/)
  await page.getByText('Studio', { exact: true }).first().click()
  await expect(page).toHaveURL(/tab=studio&keep=1/)
  await panel.getByText('手动添加').click()
  await page.locator('#remote-device-name').fill('家里电脑')
  await page.locator('#remote-device-url').fill('http://192.168.1.25:8748')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const manual = page.getByTestId('remote-device-new')
  await expect(manual).toContainText('家里电脑')
  await manual.getByText('在新窗口打开').click()
  await network.getByText('开启组网').click()
  await network.getByText('登录 Tailscale').click()
  await expect(network).toContainText('Ekko Lab')
  await expect(page.getByTestId('peer-linux').getByRole('button', { name: '在新窗口打开' })).toBeDisabled()
  await page.getByTestId('peer-laptop').getByRole('button', { name: '在新窗口打开' }).click()
  expect(await page.evaluate(() => (window as any).calls)).toEqual(['saved:new', 'network:laptop'])
  await page.screenshot({ path: testInfo.outputPath('studio-devices.png') })
  await network.getByText('断开组网').click()
  await page.locator('.n-dialog').getByRole('button', { name: '断开组网' }).click()
  await expect(page.getByTestId('peer-laptop')).toHaveCount(0)
  await expect(manual).toBeVisible()
  await manual.getByRole('button', { name: /删除/ }).click()
  await page.locator('.n-dialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(manual).toHaveCount(0)
})

test('automatic sign-in is opt-in, editable and forgettable per manual device and peer', async ({ page }) => {
  await setup(page)
  const username = page.locator('#device-login-username')
  const password = page.locator('#device-login-password')
  const eye = page.locator('.n-input').filter({ has: password }).locator('.n-input__eye')
  const save = page.getByRole('button', { name: '保存', exact: true })
  await page.getByText('手动添加').click()
  await page.locator('#remote-device-name').fill('家里电脑')
  await page.locator('#remote-device-url').fill('http://192.168.1.25:8748')
  await expect(password).toHaveCount(0)
  await page.getByRole('checkbox', { name: '自动登录' }).click()
  await expect(page.getByText(/HTTP 会明文传输密码/)).toBeVisible()
  await username.fill('tester')
  await save.click()
  await expect(page.getByText('请输入用户名和密码')).toBeVisible()
  await password.fill('example')
  await expect(password).toHaveAttribute('type', 'password')
  await eye.click()
  await expect(password).toHaveAttribute('type', 'text')
  await eye.click()
  await expect(password).toHaveAttribute('type', 'password')
  await expect(password).toHaveValue('example')
  await save.click()
  const manual = page.getByTestId('remote-device-new')
  await expect(manual.getByText('已启用自动登录')).toBeVisible()
  await page.getByText('开启组网').click()
  await page.getByText('登录 Tailscale').click()
  const peer = page.getByTestId('peer-laptop')
  await peer.getByText('自动登录', { exact: true }).click()
  await expect(password).toHaveValue('')
  await expect(page.getByText(/HTTP 会明文传输密码/)).toHaveCount(0)
  await username.fill('tester')
  await password.fill('example')
  await eye.click()
  await expect(password).toHaveAttribute('type', 'text')
  await save.click()
  for (const row of [peer, manual]) {
    await row.getByText('已启用自动登录').click()
    await expect(password).toHaveAttribute('type', 'password')
    await expect(password).toHaveValue('')
    await page.getByRole('button', { name: '清除登录信息' }).click()
    await expect(row.getByText('自动登录', { exact: true })).toBeVisible()
  }
})

test('AI terminal access is opt-in per device, requires confirmation and can be revoked immediately', async ({ page }, testInfo) => {
  await setup(page)
  const row = page.getByTestId('remote-device-desk')
  const toggle = row.getByRole('checkbox', { name: '允许 AI 使用远程终端' })
  await expect(toggle).toHaveCount(0)
  await row.getByText('自动登录', { exact: true }).click()
  await page.locator('#device-login-username').fill('tester')
  await page.locator('#device-login-password').fill('example')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  const dialog = page.locator('.n-dialog')
  await expect(dialog).toContainText('执行系统命令')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.n-dialog__icon')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '允许使用' })).toHaveClass(/n-button--primary-type/)
  await expect(page.getByText('已保存登录信息')).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('terminal-confirm.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await dialog.getByText('允许使用').click()
  await expect(toggle).toBeChecked()
  await expect(dialog).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('terminal-enabled.png'), animations: 'disabled' })
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  expect(await page.evaluate(() => (window as any).calls)).toEqual(['terminal:manual:desk:true', 'terminal:manual:desk:false'])
})

test('refresh and page reload update Tailscale availability and the open action', async ({ page }) => {
  await page.clock.install()
  await setup(page)
  await page.getByText('开启组网').click()
  await page.getByText('登录 Tailscale').click()
  const laptop = page.getByTestId('peer-laptop')
  const open = laptop.getByRole('button', { name: '在新窗口打开' })
  const refresh = page.getByRole('button', { name: /刷新/ })
  await expect(open).toBeEnabled()
  await page.evaluate(() => {
    sessionStorage.laptopStatus = 'unreachable'
    const api = (window as any).hermesDesktop.studioNetwork
    const state = api.state
    api.state = () => new Promise(resolve => {
      api.state = state
      api.finishRefresh = () => resolve(state())
    })
  })
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await page.evaluate(() => (window as any).hermesDesktop.studioNetwork.finishRefresh())
  await expect(laptop).toContainText('Tailscale · 无法连接')
  await expect(open).toBeDisabled()
  await page.evaluate(() => {
    sessionStorage.networkPhase = 'online'
    sessionStorage.laptopStatus = 'offline'
  })
  await page.reload()
  await expect(laptop).toContainText('Tailscale · 离线')
  await expect(open).toBeDisabled()
  await page.evaluate(() => sessionStorage.removeItem('laptopStatus'))
  await refresh.click()
  await expect(laptop).toContainText('Tailscale · 在线')
  await expect(open).toBeEnabled()
  await page.evaluate(() => { sessionStorage.laptopStatus = 'offline' })
  await page.clock.fastForward(10_000)
  await expect(laptop).toContainText('Tailscale · 离线')
  await expect(open).toBeDisabled()
  await expect(page.getByTestId('remote-device-desk')).toContainText('工作室电脑')
})

test('default password blocks sharing without disabling manual devices', async ({ page }) => {
  await setup(page, true)
  await page.getByRole('button', { name: '开启组网' }).click()
  await expect(page.getByText(/仍在使用默认密码/)).toBeVisible()
  await expect(page.getByRole('button', { name: '手动添加' })).toBeEnabled()
})

test('removing a manual alias leaves the matching Studio on the network', async ({ page }) => {
  await setup(page)
  await page.getByRole('button', { name: '手动添加' }).click()
  await expect(page.getByText('添加 Studio 设备')).toBeVisible()
  await page.locator('#remote-device-name').fill('笔记本')
  await page.locator('#remote-device-url').fill('http://100.86.32.19:8748')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('开启组网').click()
  await page.getByText('登录 Tailscale').click()
  const manual = page.getByTestId('remote-device-new')
  await expect(manual).toContainText('笔记本')
  await expect(manual).toContainText('Tailscale')
  await expect(page.getByTestId('peer-laptop')).toHaveCount(0)
  await manual.getByText('在新窗口打开').click()
  expect(await page.evaluate(() => (window as any).calls)).toEqual(['network:laptop'])
  await manual.getByRole('button', { name: /删除/ }).click()
  await page.locator('.n-dialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(manual).toHaveCount(0)
  await expect(page.getByTestId('peer-laptop')).toContainText('MacBook Pro')
  await page.setViewportSize({ width: 365, height: 760 })
  const panel = page.getByTestId('remote-devices-panel')
  await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('standard users keep manual connections without the private sharing controls', async ({ page }) => {
  await setup(page, false, 'user')
  await expect(page.getByText('工作室电脑')).toBeVisible()
  await expect(page.getByTestId('studio-network')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '手动添加' })).toBeEnabled()
})

test('a pending manual device leaves other Studio windows available and reports failures in its row', async ({ page }) => {
  await setup(page)
  const desk = page.getByTestId('remote-device-desk')
  await page.evaluate(() => {
    const state = window as any
    state.holdDesk = new Promise((_resolve, reject) => {
      state.failDesk = () => { state.holdDesk = null; reject(Error('REMOTE_DEVICE_UNREACHABLE')) }
    })
  })
  await desk.getByText('在新窗口打开').click()
  await expect(desk.getByRole('button', { name: /删除/ })).toBeDisabled()
  await page.getByText('开启组网').click()
  await page.getByText('登录 Tailscale').click()
  await page.getByTestId('peer-laptop').getByRole('button', { name: '在新窗口打开' }).click()
  await expect(page.locator('.n-dialog')).toHaveCount(0)
  await page.evaluate(() => (window as any).failDesk())
  await expect(desk.getByRole('alert')).toContainText('无法连接')
  await expect(page.getByTestId('remote-device-local')).toContainText('当前设备')
  await desk.getByText('在新窗口打开').click()
  await expect(desk.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).calls)).toEqual(['saved:desk', 'network:laptop', 'saved:desk'])
})

test('a timed-out Studio connection can retry without losing manual devices', async ({ page }) => {
  await setup(page)
  const network = page.getByTestId('studio-network')
  await expect(network.getByText('开启组网')).toBeVisible()
  await page.evaluate(() => {
    const api = (window as any).hermesDesktop.studioNetwork
    const start = api.start
    api.start = () => {
      api.start = start
      return { phase: 'timeout', peers: [] }
    }
  })
  await network.getByText('开启组网').click()
  await expect(network.getByRole('status')).toHaveText('连接超时')
  await expect(network).toContainText('检查网络或代理设置')
  await expect(page.getByTestId('remote-device-desk')).toContainText('工作室电脑')
  await network.getByRole('button', { name: '重试' }).click()
  await network.getByText('登录 Tailscale').click()
  await expect(network).toContainText('Ekko Lab')
})

test('edits local, manual and offline peer names, and keeps the peer alias on reconnect', async ({ page }, testInfo) => {
  await setup(page)
  const network = page.getByTestId('studio-network')
  const input = page.locator('#remote-device-name')
  const save = page.getByRole('button', { name: '保存', exact: true })
  async function edit(row: string, prev: string, name: string) {
    const target = page.getByTestId(row)
    await target.getByRole('button', { name: /重命名/ }).click()
    await expect(input).toHaveValue(prev)
    await expect(page.locator('#remote-device-url')).toHaveCount(0)
    await input.fill(name)
    await save.click()
    await expect(input).not.toBeVisible()
    await expect(target.locator('strong')).toHaveText(name.trim())
  }
  const desk = page.getByTestId('remote-device-desk')
  await desk.getByText('重命名').click()
  await input.fill('   ')
  await save.click()
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByRole('button', { name: '取消' }).click()
  await expect(desk).toContainText('工作室电脑')
  await edit('remote-device-desk', '工作室电脑', '  家里电脑  ')
  await expect(desk).toContainText('https://studio.example.com')
  await edit('remote-device-local', '本机', '主机')
  await network.getByText('开启组网').click()
  await network.getByText('登录 Tailscale').click()
  await edit('peer-linux', 'Linux', '离线服务器')
  await edit('peer-laptop', 'MacBook Pro', '笔记本')
  await network.getByText('断开组网').click()
  await page.locator('.n-dialog').getByRole('button', { name: '断开组网' }).click()
  await network.getByText('开启组网').click()
  await network.getByText('登录 Tailscale').click()
  await expect(page.getByTestId('peer-linux')).toContainText('离线服务器')
  await expect(page.getByTestId('peer-laptop')).toContainText('笔记本')
  await expect(page.getByTestId('remote-device-local')).toContainText('主机')
  await page.screenshot({ path: testInfo.outputPath('renamed.png') })
  await page.setViewportSize({ width: 375, height: 700 })
  const panel = page.getByTestId('remote-devices-panel')
  await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('renaming a merged entry preserves the alias when its manual address is deleted', async ({ page }) => {
  await setup(page)
  await page.getByText('手动添加').click()
  await page.locator('#remote-device-name').fill('临时名称')
  await page.locator('#remote-device-url').fill('http://100.86.32.19:8748')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const network = page.getByTestId('studio-network')
  await network.getByText('开启组网').click()
  await network.getByText('登录 Tailscale').click()
  const row = page.getByTestId('remote-device-new')
  await expect(row).toContainText('Tailscale')
  await row.getByText('重命名').click()
  await page.locator('#remote-device-name').fill('会议室')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(row).toContainText('会议室')
  await expect(page.getByTestId('peer-laptop')).toHaveCount(0)
  await row.getByRole('button', { name: /删除/ }).click()
  await page.locator('.n-dialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByTestId('peer-laptop')).toContainText('会议室')
})
