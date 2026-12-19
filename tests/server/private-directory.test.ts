import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensurePrivateDirectory } from '../../packages/server/src/modules/studio/public/private-directory'

const posixOnly = it.skipIf(process.platform === 'win32')
let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'studio-private-dir-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const modeOf = async (path: string) => (await stat(path)).mode & 0o777

posixOnly('removes group and other access from an existing data directory', async () => {
  const home = join(root, 'home')
  await ensurePrivateDirectory(home)
  await chmod(home, 0o755)
  const database = join(home, 'studio.db')
  await writeFile(database, 'chat', { mode: 0o644 })

  await ensurePrivateDirectory(home)

  expect(await modeOf(home)).toBe(0o700)
  // Files keep their own mode: the directory alone keeps other users out.
  expect(await modeOf(database)).toBe(0o644)
})

posixOnly('creates a missing data directory without group or other access', async () => {
  const home = join(root, 'nested', 'home')
  await ensurePrivateDirectory(home)
  expect(await modeOf(home)).toBe(0o700)
})

posixOnly('keeps the owner permissions of an already private directory', async () => {
  const home = join(root, 'home')
  await ensurePrivateDirectory(home)
  await chmod(home, 0o500)
  await ensurePrivateDirectory(home)
  expect(await modeOf(home)).toBe(0o500)
  await chmod(home, 0o700)
})
