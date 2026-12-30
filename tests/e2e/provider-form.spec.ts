import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { PROVIDER_PRESETS } from '../../packages/server/src/modules/studio/contracts/providers'

const allProviders = PROVIDER_PRESETS.map(p => ({ ...p, provider: p.value }))

async function choose(page: Page, label: string) {
  const select = page.locator('.n-select').first()
  await select.click()
  await select.locator('input').fill(label)
  await page.locator('.n-base-select-option').getByText(label, { exact: true }).click()
  await expect(page.getByRole('button', { name: 'Fetch' })).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('hermes_locale', 'en'))
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/available-models')) {
      return route.fulfill({ json: { allProviders, groups: [], default: '' } })
    }
    if (url.pathname.endsWith('/provider-models') && route.request().method() === 'GET') {
      const provider = url.searchParams.get('provider')
      const models = allProviders.find(p => p.provider === provider)?.models
      return route.fulfill({ json: { provider, models, visible_models: models, model_aliases: {} } })
    }
    return route.fulfill({ json: {} })
  })
  const entry = '/@fs/' + resolve('tests/e2e/fixtures/provider-form.ts').replaceAll('\\', '/').replace(/^\//, '')
  await page.route('**/__provider_form__', route => route.fulfill({
    contentType: 'text/html', body: `<div id="app"></div><script type="module" src="${entry}"></script>`,
  }))
  await page.goto('/__provider_form__')
})

test('a different provider starts with an empty credential', async ({ page }) => {
  const key = page.locator('[name=new-provider-api-key]')
  await choose(page, 'DeepSeek')
  await key.fill('first-provider-only')
  await choose(page, 'GMI Cloud')
  await expect(key).toHaveValue('')
})

for (const change of ['provider', 'key']) {
  test(`a late manual fetch cannot replace the catalog after changing the ${change}`, async ({ page }) => {
    const pending = Promise.withResolvers<void>()
    await page.route('**/api/hermes/provider-models', async route => {
      await pending.promise
      await route.fulfill({ json: { models: ['obsolete-result'] } })
    })
    await choose(page, 'DeepSeek')
    await page.locator('[name=new-provider-api-key]').fill('first-provider-only')
    const started = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/provider-models'))
    await page.getByRole('button', { name: 'Fetch' }).click()
    const request = await started
    if (change === 'provider') await choose(page, 'GMI Cloud')
    else await page.locator('[name=new-provider-api-key]').fill('replacement')
    pending.resolve()
    await (await request.response())!.finished()
    await page.locator('.n-select').last().click()
    await expect(page.locator('.n-base-select-option').filter({ hasText: 'obsolete-result' })).toHaveCount(0)
    const provider = change === 'provider' ? 'gmi' : 'deepseek'
    const current = allProviders.find(p => p.provider === provider)!.models[0]
    await expect(page.locator('.n-base-select-option').getByText(current, { exact: true })).toBeVisible()
  })
}
