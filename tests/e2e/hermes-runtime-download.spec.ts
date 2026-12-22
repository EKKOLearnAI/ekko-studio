import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'

test('displays a safe failure and lets the user retry with one source', async ({ page }) => {
  const version = '0.23.6'
  const failure = {
    id: 'failed', kind: 'runtime', version, source: 'github', status: 'failed', stage: 'failed',
    failedStage: 'resolve', errorCode: 'limited', httpStatus: 429, error: 'private-signed-url',
  }
  const jobs: object[] = [failure]
  const requests: object[] = []
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    const json = (body: object) => route.fulfill({ json: body })
    if (path === '/api/auth/me') return json({ user: { id: 1, role: 'super_admin' } })
    if (path === '/api/agents/status') return json({ agents: [
      { id: 'hermes', installed: true, source: 'managed-runtime', version: '0.22.5' },
    ] })
    if (path === '/api/coding-agents') return json({ tools: [] })
    if (path === '/api/studio/agents') return json({ agents: [] })
    if (path.endsWith('/runtime-versions')) return json({
      platform: 'win-x64', canFallback: true,
      hermes: { installed: [], remoteVersions: [version], source: 'managed-runtime', cliInstallations: [] },
    })
    if (path.endsWith('/runtime-versions/jobs')) return json({ jobs })
    if (path.endsWith('/runtime-versions/runtime/download')) {
      requests.push(route.request().postDataJSON())
      const job = { id: 'new', kind: 'runtime', version, status: 'running', source: 'cf', stage: 'download',
        receivedBytes: 1024, totalBytes: 2048 }
      jobs.unshift(job)
      return json({ job })
    }
    return json({})
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/studio-plugin-agents.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__download__', route => route.fulfill({
    contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__download__#/agents')
  await page.getByRole('button', { name: '管理 Runtime' }).first().click()
  const tasks = page.locator('.job-list')
  await expect(tasks).toContainText('GitHub')
  await expect(tasks).toContainText('解析中 · HTTP 429 · 请求受限')
  await expect(tasks).not.toContainText('private-signed-url')
  await page.getByText('首选源暂时不可用时自动切换到另一个官方源').click()
  const cf = page.getByRole('button', { name: 'Cloudflare 下载' })
  await cf.click()
  await expect(tasks).toContainText('1.0 KB / 2.0 KB')
  expect(requests).toEqual([{ version, source: 'cf', allowFallback: false }])
  await expect(cf).toBeDisabled()
  await expect(page.getByRole('button', { name: 'GitHub 下载' })).toBeDisabled()
})
