import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'

async function setup(page: Page, password = false, role = 'super_admin') {
  await page.addInitScript(({ blocked, role }) => {
    localStorage.setItem('hermes_api_key', 'test.' + btoa(JSON.stringify({ role, sub: '1' })) + '.fixture')
    const devices = [{ id: 'desk', name: '工作室电脑', serverUrl: 'https://studio.example.com' }]
    const list = () => ({ activeDeviceId: null, activeServerUrl: null, devices: devices.slice() })
    let phase = 'off'
    const state = () => phase !== 'online' ? { phase, peers: [] } : {
      phase, network: 'Ekko Lab', self: { id: 'local', name: 'mac-mini', ip: '100.86.32.18', online: true },
      peers: [
        { id: 'laptop', name: 'MacBook Pro', ip: '100.86.32.19', online: true },
        { id: 'linux', name: 'Linux', ip: '100.86.32.20', online: false },
      ],
    }
    const calls: string[] = []
    Object.assign(window, {
      __APP_VERSION__: 'fixture', calls,
      hermesDesktop: {
        isDesktop: true,
        remoteDevices: {
          list,
          add: (device: any) => { devices.push({ ...device, id: 'new' }); return list() },
          remove: (id: string) => { devices.splice(devices.findIndex(d => d.id === id), 1); return list() },
          open: (id: string | null) => {
            calls.push('saved:' + id)
            if (id === 'desk' && (window as any).holdDesk) return (window as any).holdDesk
          },
        },
        studioNetwork: {
          state,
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
  await expect(page.getByTestId('peer-linux').getByRole('button')).toBeDisabled()
  await page.getByTestId('peer-laptop').getByRole('button').click()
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
  await page.getByTestId('peer-laptop').getByRole('button').click()
  await expect(page.locator('.n-dialog')).toHaveCount(0)
  await page.evaluate(() => (window as any).failDesk())
  await expect(desk.getByRole('alert')).toContainText('无法连接')
  await expect(page.getByTestId('remote-device-local')).toContainText('当前设备')
  await desk.getByText('在新窗口打开').click()
  await expect(desk.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).calls)).toEqual(['saved:desk', 'network:laptop', 'saved:desk'])
})
