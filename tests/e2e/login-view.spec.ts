import { expect, test, type Page } from '@playwright/test'

async function openLogin(page: Page, options: { loginHandler?: (body: { username?: string; password?: string }) => { status?: number; json: unknown } } = {}) {
  await page.addInitScript(() => {
    localStorage.removeItem('hermes_api_key')
    localStorage.setItem('hermes_locale', 'en')
    localStorage.setItem('hermes_brightness', 'light')
    localStorage.setItem('hermes_style', 'ink')
  })
  await page.routeWebSocket('**/socket.io/**', () => {})
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname === '/health', async route => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/api/auth/status') {
      return route.fulfill({ json: { hasPasswordLogin: true, hasUsers: true } })
    }
    if (pathname === '/api/auth/login') {
      const body = route.request().postDataJSON() as { username?: string; password?: string }
      const response = options.loginHandler?.(body) ?? {
        json: {
          token: `fixture.${Buffer.from(JSON.stringify({ sub: '1', role: 'super_admin' })).toString('base64url')}.fixture`,
          userId: 1,
          theme: { fontSize: 14, textColor: null, accentColor: null, appearance: { global: {}, regions: {} }, background: null, updatedAt: 1 },
        },
      }
      return route.fulfill({ status: response.status ?? 200, json: response.json })
    }
    if (pathname === '/api/auth/locked-ips') {
      return route.fulfill({ json: { locks: [] } })
    }
    if (pathname === '/api/auth/me') {
      return route.fulfill({ json: { user: { id: 1, username: 'admin', role: 'super_admin' } } })
    }
    if (pathname === '/api/hermes/profiles') {
      return route.fulfill({ json: { profiles: [{ name: 'default', active: true }] } })
    }
    if (pathname === '/api/hermes/available-models') {
      return route.fulfill({ json: { groups: [], allProviders: [], profiles: [], default: '', default_provider: '' } })
    }
    if (pathname === '/api/studio/sessions') {
      return route.fulfill({ json: { sessions: [] } })
    }
    if (pathname === '/api/studio/session-categories') {
      return route.fulfill({ json: { categories: [] } })
    }
    return route.fulfill({ json: {} })
  })
  await page.goto('/#/?redirect=%2Fhermes%2Fsettings')
  await expect(page.getByRole('heading', { name: 'Ekko Studio' })).toBeVisible()
}

test('supports password visibility toggle, theme switching, and validation on login', async ({ page }) => {
  await openLogin(page)

  const passwordInput = page.locator('#login-password')
  const toggleBtn = page.getByRole('button', { name: 'Show password' })
  await expect(passwordInput).toHaveAttribute('type', 'password')
  await toggleBtn.click()
  await expect(passwordInput).toHaveAttribute('type', 'text')
  await expect(page.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true')

  const themeBtn = page.locator('.login-toolbar .theme-switch')
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
  await themeBtn.click()
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)

  await page.getByRole('button', { name: 'Login' }).click()
  await expect(page.getByRole('alert')).toContainText('Please enter username and password')

  await page.locator('#login-username').fill('admin')
  await expect(page.getByRole('alert')).toBeHidden()
})

test('shows copyable reset commands on lockout and logs in successfully', async ({ page }) => {
  let attempts = 0
  await openLogin(page, {
    loginHandler: () => {
      attempts += 1
      if (attempts === 1) {
        return { status: 429, json: { error: 'Too many attempts' } }
      }
      return {
        json: {
          token: `fixture.${Buffer.from(JSON.stringify({ sub: '1', role: 'super_admin' })).toString('base64url')}.fixture`,
          userId: 1,
          theme: { fontSize: 14, textColor: null, accentColor: null, appearance: { global: {}, regions: {} }, background: null, updatedAt: 1 },
        },
      }
    },
  })

  await page.locator('#login-username').fill('admin')
  await page.locator('#login-password').fill('123456')
  await page.getByRole('button', { name: 'Login' }).click()

  await expect(page.getByRole('alert')).toContainText('Too many failed attempts')
  await expect(page.locator('.login-lock-cmd code').first()).toHaveText('hermes-web-ui clear-login-locks --restart')

  const copyBtn = page.locator('.login-lock-cmd .login-copy-btn').first()
  await copyBtn.click()
  await expect(copyBtn).toHaveAttribute('aria-label', 'Copied')

  await page.getByRole('button', { name: 'Login' }).click()
  await expect(page).toHaveURL(/#\/hermes\/settings/)
})
