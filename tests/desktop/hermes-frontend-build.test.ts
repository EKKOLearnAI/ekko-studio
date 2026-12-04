import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('lets the pinned pnpm identify itself when the desktop build runs inside npm', () => {
  const source = mkdtempSync(join(tmpdir(), 'hermes-frontend-build-'))
  try {
    for (const name of ['pm', 'hermes_cli']) {
      mkdirSync(join(source, name))
      writeFileSync(join(source, name, '__init__.py'), '')
    }
    writeFileSync(join(source, 'pm', 'build_operations.py'), `
from types import SimpleNamespace
def prepare_tools(names, *, out, target): return out
def verified_tools(names, *, source_store, target):
    return SimpleNamespace(environment=dict)
`)
    writeFileSync(join(source, 'hermes_cli', 'source_build.py'), `
import json
def prepare_source_dependencies(source, workspaces, *, env, explicit):
    print(json.dumps([k for k in env if k.lower() == 'npm_config_user_agent']))
    print(env['PNPM_CONFIG_STORE_DIR'])
def build_source_tui(source, *, env): pass
def build_source_web(source, *, env): pass
`)
    const output = execFileSync('python3', [
      resolve('packages/desktop/scripts/build-hermes-frontends.py'), source, 'win32-x64',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_user_agent: 'npm/11',
        NPM_CONFIG_USER_AGENT: 'npm/11',
        PNPM_CONFIG_STORE_DIR: source,
      },
    })
    expect(output.trim().split(/\r?\n/)).toEqual(['[]', source])
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
})
