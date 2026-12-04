import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('removes pnpm workspace links and preserves the built frontend', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-runtime-prune-'))
  try {
    const source = join(root, 'resources/python/linux-x64')
    const script = join(root, 'scripts/prune-python.mjs')
    mkdirSync(join(root, 'scripts'))
    copyFileSync('packages/desktop/scripts/prune-python.mjs', script)
    mkdirSync(join(source, 'venv'), { recursive: true })
    const workspaces = ['.', 'web', 'ui-tui', 'ui-tui/packages/hermes-ink', 'apps/shared']
    for (const workspace of workspaces) mkdirSync(join(source, workspace, 'node_modules'), { recursive: true })
    symlinkSync(join(source, 'apps/shared'), join(source, 'ui-tui/node_modules/shared'), 'junction')
    const bundle = join(source, 'ui-tui/dist/entry.js')
    mkdirSync(join(source, 'ui-tui/dist'))
    writeFileSync(bundle, 'bundled')

    execFileSync(process.execPath, [script], { env: { ...process.env, TARGET_OS: 'linux', TARGET_ARCH: 'x64' } })
    for (const workspace of workspaces) expect(existsSync(join(source, workspace, 'node_modules'))).toBe(false)
    expect(readFileSync(bundle, 'utf8')).toBe('bundled')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
