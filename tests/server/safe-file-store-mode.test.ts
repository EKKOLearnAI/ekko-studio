import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { safeFileStore } from '../../packages/server/src/modules/studio/public/safe-file-store'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'safe-file-store-mode-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function mode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777
}

async function createWithMode(path: string, content: string, fileMode: number): Promise<void> {
  await writeFile(path, content)
  await chmod(path, fileMode)
}

it('keeps an existing 0600 file at 0600 after an atomic text write', async () => {
  const target = join(dir, '.env')
  await createWithMode(target, 'TOKEN=old\n', 0o600)
  expect(await mode(target)).toBe(0o600)

  await safeFileStore.writeText(target, 'TOKEN=new\n')

  expect(await mode(target)).toBe(0o600)
  expect(await readFile(target, 'utf-8')).toBe('TOKEN=new\n')
})

it('creates a new file with 0600 instead of the process umask mode', async () => {
  const target = join(dir, 'auth.json')

  await safeFileStore.writeText(target, '{}\n')

  expect(await mode(target)).toBe(0o600)
})

it('does not widen a file that was intentionally created permissive', async () => {
  const target = join(dir, 'config.yaml')
  await createWithMode(target, 'old: true\n', 0o644)

  await safeFileStore.writeText(target, 'new: true\n')

  // writeFile applies the process umask to the mode, so a strict umask may narrow the file.
  expect(await mode(target)).toBe(0o644 & ~process.umask())
})

it('forces the requested mode when writeText is given one explicitly', async () => {
  const target = join(dir, 'catalog.json')
  await createWithMode(target, 'old', 0o644)

  await safeFileStore.writeText(target, 'new', { mode: 0o600 })

  expect(await mode(target)).toBe(0o600)
  expect(await readFile(target, 'utf-8')).toBe('new')
})

it('removeTextIf only deletes the matching content', async () => {
  const target = join(dir, 'corrupt.json')
  await writeFile(target, 'corrupt')

  expect(await safeFileStore.removeTextIf(target, current => current === 'replaced')).toBe(false)
  expect(await readFile(target, 'utf-8')).toBe('corrupt')
  expect(await safeFileStore.removeTextIf(target, current => current === 'corrupt')).toBe(true)
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await safeFileStore.removeTextIf(target, () => true)).toBe(false)
})

it('preserves 0600 on every file written through a multi-file atomic update', async () => {
  const paths = ['.env', 'auth.json', '.anthropic_oauth.json', 'config.yaml', 'projection.json'].map(name => join(dir, name))
  for (const path of paths) await createWithMode(path, 'old\n', 0o600)

  await safeFileStore.updateTexts(paths, current => Object.fromEntries(paths.map(path => [path, current[path] ? 'new\n' : undefined])))

  for (const path of paths) expect(await mode(path)).toBe(0o600)
})