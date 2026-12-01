import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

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
          windows: [
            { id: 'session', label: '5h', usedPercent: claudeSessionPercent, resetsAt: twoHoursLater },
            { id: 'weekly', label: '7d', usedPercent: 62, resetsAt: fourDaysLater },
            { id: 'sonnet', label: 'Sonnet 7d', usedPercent: 18, resetsAt: fourDaysLater },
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
            windows: [{ id: 'monthly', label: 'Month', usedPercent: 51, resetsAt: fourDaysLater }],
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

  await expect(page.locator('.agent-manager-panel')).toHaveAttribute('aria-busy', 'false')
  await expect(claudeCard).toContainText('ekko@studio.dev')
  await expect(claudeCard).toContainText('Max')
  await expect(claudeCard.getByTestId('agent-quota-btn')).toContainText('62%')
  await expect(codexCard).toContainText('dev@openai.test')
  await expect(codexCard.getByTestId('agent-quota-btn')).toContainText('94%')
  await expect(copilotCard).toContainText('未登录')

  await page.waitForTimeout(350)
  await page.screenshot({ path: testInfo.outputPath('agent-telemetry-light.png') })

  await claudeCard.getByTestId('agent-quota-btn').click()
  const quotaModal = page.getByTestId('agent-quota-modal')
  await expect(quotaModal).toBeVisible()
  await expect(quotaModal.getByTestId('agent-quota-window')).toHaveCount(3)
  await expect(quotaModal).toContainText('34%')
  await expect(quotaModal).toContainText('62%')
  await expect(quotaModal).toContainText('Sonnet 7d')
  await page.waitForTimeout(250)
  await page.screenshot({ path: testInfo.outputPath('agent-quota-modal-light.png') })

  await quotaModal.getByTestId('agent-quota-refresh').click()
  await expect(quotaModal).toContainText('41%')
  await page.keyboard.press('Escape')
  await expect(quotaModal).toBeHidden()

  await copilotCard.getByTestId('agent-sign-in-btn').click()
  const loginModal = page.getByTestId('agent-login-modal')
  await expect(loginModal).toBeVisible()
  await expect(loginModal.getByTestId('agent-login-code')).toContainText('ABCD-1234')
  await expect(loginModal.getByRole('alert')).toContainText('登录会话已结束')
  await loginModal.getByRole('button', { name: '重试' }).click()
  await expect(copilotCard).toContainText('octocat', { timeout: 10_000 })
  await expect(copilotCard.getByTestId('agent-quota-btn')).toContainText('84 / 300')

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
  await expect(pluginCard.getByTestId('agent-quota-btn')).toContainText('51%')
  await pluginCard.getByTestId('agent-quota-btn').click()
  const pluginQuotaModal = page.getByTestId('agent-quota-modal')
  await expect(pluginQuotaModal).toBeVisible()
  await expect(pluginQuotaModal).toContainText('Month')
  await expect(pluginQuotaModal).toContainText('51%')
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
  await page.evaluate(async () => { await (window as any).agentFixture.theme(false) })
  await page.waitForTimeout(250)
  await claudeCard.scrollIntoViewIfNeeded()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('agent-telemetry-mobile.png') })

  await codexCard.getByTestId('agent-quota-btn').click()
  const mobileQuotaModal = page.getByTestId('agent-quota-modal')
  await expect(mobileQuotaModal).toBeVisible()
  await expect(mobileQuotaModal).toContainText('82%')
  await expect(mobileQuotaModal).toContainText('94%')
  await page.waitForTimeout(250)
  await page.screenshot({ path: testInfo.outputPath('agent-quota-modal-mobile.png') })

  expect(errors).toEqual([])
})
