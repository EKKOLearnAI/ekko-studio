import { expect, test, type Locator } from '@playwright/test'
import { createHmac } from 'node:crypto'
import { resolve } from 'node:path'

async function expectReadableGeminiQuota(button: Locator) {
  for (const text of [/Gemini Models · 7\s*天/, '剩余 33.4%']) {
    const field = button.getByText(text, { exact: true })
    await expect(field).toBeVisible()
    const lines = await field.evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return { count: range.getClientRects().length, clipped: el.scrollWidth > el.clientWidth + 1 }
    })
    expect(lines).toEqual({ count: 1, clipped: false })
  }
}

test('renders compact account row with quota modal and completes device login flow', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))

  let expiredSession = true
  let copilotSignedIn = false
  let codebuddySignedIn = false
  let claudeSessionPercent = 34
  let pollCount = 0
  const twoHoursLater = new Date(Date.now() + 2 * 3600_000 + 15 * 60_000).toISOString()
  const fourDaysLater = new Date(Date.now() + 4 * 86400_000 + 3 * 3600_000).toISOString()

  const telemetryPayload = () => ({
    agents: {
      'claude-code': {
        id: 'claude-code',
        account: {
          supported: true,
          signedIn: true,
          label: 'ekko@studio.dev',
          plan: 'Max',
          expired: false,
          canLogin: true,
          loginMode: 'cli',
          checkedAt: new Date().toISOString(),
        },
        quota: {
          supported: true,
          plan: 'Max',
          ...(claudeSessionPercent === 41 ? { balanceText: '$5.00 / $50.00' } : { extraUsageText: '$4.20 / $50.00' }),
          windows: [
            { id: 'session', label: '5h', usedPercent: claudeSessionPercent, resetsAt: twoHoursLater },
            { id: 'weekly', label: '7d', usedPercent: claudeSessionPercent === 41 ? 100 : 62, resetsAt: fourDaysLater },
            { id: 'sonnet', label: 'Sonnet 7d', usedPercent: claudeSessionPercent === 41 ? 0 : 18, resetsAt: fourDaysLater },
          ],
          checkedAt: new Date().toISOString(),
        },
      },
      codex: {
        id: 'codex',
        account: {
          supported: true,
          signedIn: true,
          label: 'dev@openai.test',
          plan: 'Pro',
          expired: false,
          canLogin: true,
          loginMode: 'device',
          checkedAt: new Date().toISOString(),
        },
        quota: {
          supported: true,
          plan: 'Pro',
          balanceText: '0 credits',
          windows: [
            { id: 'primary', label: '5h', usedPercent: 82, resetsAt: twoHoursLater },
            { id: 'secondary', label: '7d', usedPercent: 94, resetsAt: fourDaysLater },
          ],
          checkedAt: new Date().toISOString(),
        },
      },
      copilot: {
        id: 'copilot',
        account: {
          supported: true,
          signedIn: copilotSignedIn,
          label: copilotSignedIn ? 'octocat' : undefined,
          plan: copilotSignedIn ? 'Pro+' : undefined,
          expired: false,
          canLogin: true,
          loginMode: 'device',
          checkedAt: new Date().toISOString(),
        },
        quota: {
          supported: true,
          plan: copilotSignedIn ? 'Pro+' : undefined,
          windows: copilotSignedIn
            ? [{ id: 'premium', label: 'Premium', usedPercent: 28, displayText: '84 / 300', resetsAt: fourDaysLater }]
            : [],
          checkedAt: new Date().toISOString(),
        },
      },
      antigravity: {
        id: 'antigravity',
        account: { supported: true, signedIn: true, label: 'studio.user@example.com', plan: 'Google AI Pro', checkedAt: twoHoursLater },
        quota: {
          supported: true,
          windows: [{ id: 'weekly', label: 'Gemini Models · 7d', usedPercent: 66.6, resetsAt: fourDaysLater }],
          checkedAt: twoHoursLater,
        },
      },
      cursor: {
        id: 'cursor',
        account: { supported: true, signedIn: true, label: 'Example', checkedAt: twoHoursLater },
        quota: { supported: true, windows: [], checkedAt: twoHoursLater },
      },
      codebuddy: {
        id: 'codebuddy',
        account: {
          supported: true,
          signedIn: codebuddySignedIn,
          label: codebuddySignedIn ? 'terminal-user' : undefined,
          canLogin: true,
          loginMode: 'terminal',
          checkedAt: new Date().toISOString(),
        },
        quota: {
          supported: false,
          windows: [],
          checkedAt: new Date().toISOString(),
        },
      },
    },
  })

  const installedTools = ['claude-code', 'codex', 'copilot', 'codebuddy', 'cursor', 'antigravity'].map(id => ({
    id,
    installed: true,
    version: id === 'claude-code' ? '2.1.317' : id === 'codex' ? '0.166.0' : '1.0.91',
    source: 'user-cli',
  }))

  await page.route(url => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (path === '/api/auth/me') return route.fulfill({ json: { user: { id: 1, username: 'Tester', role: 'super_admin' } } })
    if (path === '/api/agents/status') {
      return route.fulfill({ json: { revision: 1, agents: [{ id: 'hermes', installed: true, version: '1.0.0', source: 'user-cli' }, ...installedTools] } })
    }
    if (path === '/api/coding-agents') return route.fulfill({ json: { tools: installedTools } })
    if (path === '/api/studio/agents') {
      return route.fulfill({
        json: {
          agents: [
            {
              id: 'plugin:acme/helper',
              pluginId: 'acme',
              name: 'Acme Helper',
              vendor: 'Acme',
              description: '',
              icon: '',
              origin: 'plugin',
              modes: ['global'],
              surfaces: ['chat'],
              actions: { settings: false, checkUpdate: false, upgrade: false, account: true, quota: true, login: true },
              status: { installed: true, version: '2.0.0' },
            },
          ],
        },
      })
    }
    if (path === '/api/studio/agents/plugin%3Aacme%2Fhelper/telemetry') {
      return route.fulfill({
        json: {
          id: 'plugin:acme/helper',
          account: { supported: true, signedIn: true, label: 'plugin@acme.dev', plan: 'Team', canLogin: true, loginMode: 'device', checkedAt: new Date().toISOString() },
          quota: {
            supported: true,
            plan: 'Team',
            windows: [
              { id: 'monthly', label: 'Month', usedPercent: 51, resetsAt: fourDaysLater },
              { id: 'short', label: '5h', usedPercent: 75 }, { id: 'weekly', label: '7d', usedPercent: 90 },
            ],
            dashboardUrl: 'https://acme.example/usage', terminalCommand: 'fixture', terminalHint: '/usage',
            checkedAt: new Date().toISOString(),
          },
        },
      })
    }
    if (path === '/api/coding-agents/update-policies') {
      return route.fulfill({
        json: {
          agents: {
            'claude-code': { autoUpdate: true, autoUpdateSupported: true, status: 'current', currentVersion: '2.1.317', latestVersion: '2.1.317', checkedAt: '' },
            codex: { autoUpdate: false, autoUpdateSupported: true, status: 'current', currentVersion: '0.166.0', latestVersion: '0.166.0', checkedAt: '' },
            copilot: { autoUpdate: false, autoUpdateSupported: true, status: 'current', currentVersion: '1.0.91', latestVersion: '1.0.91', checkedAt: '' },
          },
        },
      })
    }
    if (path === '/api/coding-agents/telemetry') {
      if (url.searchParams.get('afterLogin') === 'true' && url.searchParams.get('agent') === 'codebuddy') codebuddySignedIn = true
      if (url.searchParams.get('refresh') === 'true' && url.searchParams.get('agent') === 'claude-code') {
        claudeSessionPercent = 41
      }
      return route.fulfill({ json: telemetryPayload() })
    }
    if (path === '/api/coding-agents/copilot/login' && request.method() === 'POST') {
      pollCount = 0
      return route.fulfill({
        json: {
          id: 'login_copilot_1',
          agentId: 'copilot',
          mode: 'device',
          state: 'waiting',
          url: 'https://github.com/login/device',
          code: 'ABCD-1234',
        },
      })
    }
    if (path === '/api/coding-agents/login/login_copilot_1' && request.method() === 'GET') {
      if (expiredSession) {
        expiredSession = false
        return route.fulfill({ status: 404, json: { error: 'Login session not found' } })
      }
      pollCount++
      if (pollCount >= 1) {
        copilotSignedIn = true
        return route.fulfill({
          json: {
            id: 'login_copilot_1',
            agentId: 'copilot',
            mode: 'device',
            state: 'done',
            user: 'octocat',
            plan: 'Pro+',
          },
        })
      }
      return route.fulfill({ json: { id: 'login_copilot_1', agentId: 'copilot', mode: 'device', state: 'waiting', code: 'ABCD-1234' } })
    }
    return route.fulfill({ json: {} })
  })

  await page.setViewportSize({ width: 1200, height: 900 })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/studio-plugin-agents.ts').replace(/^\//, '')
  await page.route('**/__agent_telemetry__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__agent_telemetry__#/agents')

  const claudeCard = page.getByTestId('agent-card-claude-code')
  const codexCard = page.getByTestId('agent-card-codex')
  const copilotCard = page.getByTestId('agent-card-copilot')
  const geminiQuota = page.getByTestId('agent-card-antigravity').getByTestId('agent-quota-btn')

  await expect(page.locator('.agent-manager-panel')).toHaveAttribute('aria-busy', 'false')
  await expect(claudeCard).toContainText('ekko@studio.dev')
  await expect(claudeCard).toContainText('Max')
  await expect(claudeCard.getByTestId('agent-quota-btn')).toHaveText(/7\s*天\s*剩余 38%/)
  await expect(codexCard).toContainText('dev@openai.test')
  await expect(codexCard.getByTestId('agent-quota-btn')).toHaveText(/7\s*天\s*剩余 6%/)
  await expect(copilotCard).toContainText('未登录')
  await expectReadableGeminiQuota(geminiQuota)

  await page.waitForTimeout(350)
  await page.screenshot({ path: testInfo.outputPath('agent-telemetry-light.png') })

  await claudeCard.getByTestId('agent-quota-btn').click()
  const quotaModal = page.getByTestId('agent-quota-modal')
  await expect(quotaModal).toBeVisible()
  await expect(quotaModal.getByTestId('agent-quota-window')).toHaveCount(3)
  await expect(quotaModal).toContainText('已用 34%')
  await expect(quotaModal).toContainText('剩余 66%')
  await expect(quotaModal).toContainText('额外支出（已花 / 上限）')
  await expect(quotaModal).toContainText('$4.20 / $50.00')
  await expect(quotaModal).not.toContainText('账户余额')
  await expect(quotaModal).toContainText('62%')
  await expect(quotaModal).toContainText(/Sonnet 7\s*天/)
  await page.waitForTimeout(250)
  await page.screenshot({ path: testInfo.outputPath('agent-quota-modal-light.png') })

  await quotaModal.getByTestId('agent-quota-refresh').click()
  await expect(quotaModal).toContainText('剩余 59%')
  await expect(quotaModal).toContainText('$5.00 / $50.00')
  await expect(quotaModal).not.toContainText('账户余额')
  const empty = quotaModal.getByRole('meter', { name: /^7\s*天$/ })
  const full = quotaModal.getByRole('meter', { name: /Sonnet/ })
  await expect(empty).toHaveAttribute('aria-valuenow', '0')
  await expect(full).toHaveAttribute('aria-valuenow', '100')
  await expect(empty.locator('.agent-quota-fill')).toHaveCSS('width', '0px')
  await expect(full.locator('.agent-quota-fill')).toHaveClass(/--normal/)
  await expect(claudeCard.getByTestId('agent-quota-btn')).toContainText('剩余 0%')
  await page.keyboard.press('Escape')
  await expect(quotaModal).toBeHidden()

  const unknown = page.getByTestId('agent-card-cursor').getByTestId('agent-quota-btn')
  await expect(unknown).toHaveText('暂无额度数据')
  await unknown.click()
  await expect(quotaModal).toContainText('暂无可用套餐用量数据')
  await expect(quotaModal.getByRole('meter')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await copilotCard.getByTestId('agent-sign-in-btn').click()
  const loginModal = page.getByTestId('agent-login-modal')
  await expect(loginModal).toBeVisible()
  await expect(loginModal.getByTestId('agent-login-code')).toContainText('ABCD-1234')
  await expect(loginModal.getByRole('alert')).toContainText('登录会话已结束')
  await loginModal.getByRole('button', { name: '重试' }).click()
  await expect(copilotCard).toContainText('octocat', { timeout: 10_000 })
  const copilotQuota = copilotCard.getByTestId('agent-quota-btn')
  await expect(copilotQuota).toHaveText(/Premium\s*剩余 72%/)
  await copilotQuota.click()
  await expect(quotaModal).toContainText('已用 28% · 84 / 300')
  await page.keyboard.press('Escape')

  const codebuddyCard = page.getByTestId('agent-card-codebuddy')
  await expect(codebuddyCard).toContainText('未登录')
  await codebuddyCard.getByTestId('agent-sign-in-btn').click()
  const terminalDrawer = page.getByTestId('agent-terminal-login-drawer')
  await expect(terminalDrawer).toBeVisible()
  await expect(terminalDrawer).toContainText('/login')
  await page.keyboard.press('Escape')
  await expect(terminalDrawer).toBeHidden()
  await expect(codebuddyCard).toContainText('terminal-user')

  const pluginCard = page.getByTestId('agent-card-plugin:acme/helper')
  await expect(pluginCard).toContainText('plugin@acme.dev')
  await expect(pluginCard).toContainText('Team')
  await expect(pluginCard.getByTestId('agent-quota-btn')).toHaveText(/7\s*天\s*剩余 10%/)
  await pluginCard.getByTestId('agent-quota-btn').click()
  const pluginQuotaModal = page.getByTestId('agent-quota-modal')
  await expect(pluginQuotaModal).toBeVisible()
  await expect(pluginQuotaModal).toContainText(/1\s*个月/)
  await expect(pluginQuotaModal).toContainText('剩余 49%')
  await expect(pluginQuotaModal.getByRole('meter', { name: /5\s*小时/ }).locator('.agent-quota-fill')).toHaveClass(/--warning/)
  await expect(pluginQuotaModal.getByRole('meter', { name: /7\s*天/ }).locator('.agent-quota-fill')).toHaveClass(/--danger/)
  await expect(pluginQuotaModal.getByRole('link')).toHaveAttribute('href', 'https://acme.example/usage')
  await pluginQuotaModal.getByRole('button', { name: '在终端查看用量' }).click()
  const pluginTerminal = page.getByTestId('plugin-terminal-login-drawer')
  await expect(pluginTerminal).toContainText('/usage')
  await page.keyboard.press('Escape')
  await expect(pluginTerminal).toBeHidden()
  await expect(pluginQuotaModal).toBeHidden()

  await page.evaluate(async () => { await (window as any).agentFixture.theme(true) })
  await page.waitForTimeout(350)
  await page.screenshot({ path: testInfo.outputPath('agent-telemetry-dark.png') })

  await page.setViewportSize({ width: 390, height: 844 })
  await expectReadableGeminiQuota(geminiQuota)
  await page.evaluate(async () => { await (window as any).agentFixture.theme(false) })
  await page.waitForTimeout(250)
  await claudeCard.scrollIntoViewIfNeeded()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('agent-telemetry-mobile.png') })

  await codexCard.getByTestId('agent-quota-btn').click()
  const mobileQuotaModal = page.getByTestId('agent-quota-modal')
  await expect(mobileQuotaModal).toBeVisible()
  await expect(mobileQuotaModal).toContainText('账户余额')
  await expect(mobileQuotaModal).toContainText('0 credits')
  for (const [name, remaining, used, tone] of [
    [/5\s*小时/, 18, 82, 'warning'], [/7\s*天/, 6, 94, 'danger'],
  ] as const) {
    const window = mobileQuotaModal.getByTestId('agent-quota-window').filter({ has: page.getByRole('meter', { name }) })
    const track = window.getByRole('meter')
    const fill = track.locator('.agent-quota-fill')
    await expect(track).toHaveAttribute('aria-valuetext', `剩余 ${remaining}%`)
    await expect(window).toContainText(`已用 ${used}%`)
    await expect(fill).toHaveClass(new RegExp(`--${tone}`))
    await expect.poll(() => track.evaluate(el => {
      const bar = el.firstElementChild!
      return Math.round(100 * bar.getBoundingClientRect().width / el.getBoundingClientRect().width)
    })).toBe(remaining)
  }
  await page.waitForTimeout(250)
  await page.screenshot({ path: testInfo.outputPath('agent-quota-modal-mobile.png') })

  expect(errors).toEqual([])
})

test('ordinary accounts can bind and replace a shared agent account from the manager', async ({ page }) => {
  const token = (id: string) => `test.${Buffer.from(JSON.stringify({ sub: id, role: 'admin', type: 'access', ...(id === '1' && { purpose: 'interactive' }) })).toString('base64url')}.fixture`
  await page.addInitScript(first => {
    if (!localStorage.getItem('hermes_api_key')) localStorage.setItem('hermes_api_key', first)
    if (localStorage.getItem('hermes_api_key') !== first) {
      Object.assign(window, { hermesDesktop: { isDesktop: true, getToken: async () => 'test-desktop-secret' } })
    }
  }, token('1'))
  let label = ''
  const callers: string[] = []
  const proofs: string[] = []
  const restricted: string[] = []
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/agents/availability') return route.fulfill({ json: { agents: [{ id: 'grok', installed: true, available: true, source: 'user-cli' }] } })
    if (path === '/api/studio/agents') return route.fulfill({ json: { agents: [] } })
    if (path === '/api/coding-agents/telemetry') return route.fulfill({ json: { agents: { grok: {
      account: { supported: true, signedIn: Boolean(label), label, canLogin: true, loginMode: 'device' },
      quota: { supported: false, windows: [] },
    } } } })
    if (path === '/api/coding-agents/grok/login' && route.request().method() === 'POST') {
      callers.push(route.request().headers().authorization)
      proofs.push(route.request().headers()['x-studio-agent-login'] || '')
      label = callers.length === 1 ? 'Shared One' : 'Shared Two'
      return route.fulfill({ json: { id: 'fixture-grok', agentId: 'grok', mode: 'device', state: 'done', user: label } })
    }
    if (path === '/api/agents/status' || path === '/api/coding-agents/update-policies') restricted.push(path)
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/studio-plugin-agents.ts').replace(/^\//, '')
  await page.route('**/__shared_accounts__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__shared_accounts__#/agents')
  const card = page.getByTestId('agent-card-grok')
  await card.getByTestId('agent-sign-in-btn').click()
  await expect(card).toContainText('Shared One')
  await page.evaluate(second => localStorage.setItem('hermes_api_key', second), token('2'))
  await page.reload()
  await expect(card).toContainText('Shared One')
  await expect(card.getByTestId('agent-settings-grok')).toHaveCount(0)
  await card.getByTestId('agent-more-grok').click()
  await page.getByRole('menuitem', { name: '重新登录' }).click()
  await expect(card).toContainText('Shared Two')
  expect(callers).toEqual([`Bearer ${token('1')}`, `Bearer ${token('2')}`])
  expect(proofs[0]).toBe('')
  const [minute, proof] = proofs[1].split('.')
  expect(proof).toBe(createHmac('sha256', 'test-desktop-secret').update(`studio-agent-login:${minute}:${token('2')}`).digest('base64url'))
  expect(restricted).toEqual([])
})

for (const id of ['antigravity', 'grok']) test(`keeps ${id} quota refresh reachable through reauthentication, stale readings and recovery`, async ({ page }, testInfo) => {
  let refreshes = 0
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const agy = id === 'antigravity'
  const tool = { id, installed: true, available: true, source: 'user-cli', version: agy ? '1.5.30' : '1.0.112' }
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (path === '/api/agents/status') return route.fulfill({ json: { revision: 1, agents: [tool] } })
    if (path === '/api/coding-agents') return route.fulfill({ json: { tools: [tool] } })
    if (path === '/api/coding-agents/update-policies') return route.fulfill({ json: { agents: {} } })
    if (path === '/api/studio/agents') return route.fulfill({ json: { agents: [] } })
    if (path === '/api/coding-agents/telemetry') {
      if (url.searchParams.get('agent') === tool.id && url.searchParams.get('refresh') === 'true') refreshes++
      const expired = refreshes === 0
      const stale = refreshes === 1
      const errorCode = expired ? 'reauth_required' : refreshes < 3 ? 'query_failed' : undefined
      return route.fulfill({ json: { agents: { [id]: {
        id: tool.id,
        account: { signedIn: true, expired, supported: true, canLogin: true, loginMode: agy ? 'terminal' : 'device', label: 'test@example.invalid' },
        quota: {
          supported: true, errorCode, error: errorCode && 'backend fallback',
          asOf: stale ? new Date(Date.now() - 600_000).toISOString() : undefined,
          windows: stale || !errorCode ? [{ id: 'weekly', label: '7d', usedPercent: stale ? 85 : 20 }] : [],
        },
      } } } })
    }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/studio-plugin-agents.ts').replace(/^\//, '')
  await page.route('**/__agent_quota__', route => route.fulfill({ contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>` }))
  await page.goto('/__agent_quota__#/agents')
  const card = page.getByTestId(`agent-card-${id}`)
  const button = card.getByTestId('agent-quota-btn')
  await expect(card).toContainText('登录已过期')
  await expect(button).toHaveText('需重新认证')
  await button.click()
  const modal = page.getByTestId('agent-quota-modal')
  const refresh = modal.getByTestId('agent-quota-refresh')
  if (agy) await expect(modal.getByRole('alert')).toContainText('打开 agy')
  else await expect(modal.getByRole('alert')).toHaveText('需重新认证')
  await expect(modal.getByRole('button', { name: '重新登录' })).toBeVisible()
  await modal.screenshot({ path: testInfo.outputPath(`${id}-reauth.png`) })
  await refresh.click()
  await expect(button).toContainText('前缓存')
  await expect(button).not.toContainText('15%')
  await expect(modal).toContainText('前缓存')
  await expect(modal.getByRole('alert')).toHaveText('额度查询失败')
  await expect(card).not.toContainText('登录已过期')
  await expect(modal.getByRole('button', { name: '重新登录' })).toHaveCount(0)
  await expect(modal).toContainText('剩余 15%')
  await modal.screenshot({ path: testInfo.outputPath(`${id}-stale.png`) })
  await refresh.click()
  await expect(button).toHaveText('额度查询失败')
  await expect(modal.getByRole('meter')).toHaveCount(0)
  await refresh.click()
  await expect(button).toContainText('剩余 80%')
  await expect(modal.getByRole('alert')).toHaveCount(0)
  await expect(modal).not.toContainText('前缓存')
  await expect(modal).not.toContainText('重新登录')
  expect(refreshes).toBe(3)
  expect(errors).toEqual([])
})
