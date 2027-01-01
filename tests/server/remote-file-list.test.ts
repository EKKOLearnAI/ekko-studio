import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { SSHFileProvider } from '../../packages/server/src/modules/studio/services/files/file-provider'

// These tests replace ssh with a script that runs the command on this machine.
// The providers need GNU ls and stat on the remote side, as on Linux.
const linuxOnly = it.skipIf(process.platform !== 'linux')
const originalPath = process.env.PATH
let root: string
let home: string
let provider: SSHFileProvider

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'studio-remote-')))
  home = join(root, 'home')
  const bin = join(root, 'bin')
  await mkdir(home)
  await mkdir(bin)
  await writeFile(join(bin, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n')
  await chmod(join(bin, 'ssh'), 0o755)
  process.env.PATH = `${bin}${delimiter}${originalPath}`
  provider = new SSHFileProvider('host', 'user', undefined, home)
})

afterEach(async () => {
  process.env.PATH = originalPath
  await rm(root, { recursive: true, force: true })
})

linuxOnly('lists symlinks like their target and skips dangling ones', async () => {
  await mkdir(join(home, 'releases'))
  await writeFile(join(home, 'releases', 'app.log'), 'hello')
  await symlink('releases', join(home, 'current'))
  await symlink('releases/app.log', join(home, 'latest.log'))
  await symlink('missing', join(home, 'dangling'))

  const entries = await provider.listDir(home)

  expect(entries.map(({ path, isDir }) => [path, isDir]).sort()).toEqual([
    ['current', true],
    ['latest.log', false],
    ['releases', true],
  ])
  expect(entries.find(entry => entry.name === 'latest.log')?.size).toBe(5)
  expect((await provider.listDir(join(home, 'current'))).map(entry => entry.path)).toEqual(['current/app.log'])
  expect(await provider.stat(join(home, 'current'))).toMatchObject({ name: 'current', isDir: true })
})

linuxOnly('keeps every space in a file name', async () => {
  const names = ['a  b.txt', ' leading.txt', 'trailing.txt ']
  for (const name of names) await writeFile(join(home, name), name)

  const entries = await provider.listDir(home)

  expect(entries.map(entry => entry.name).sort()).toEqual([...names].sort())
  for (const entry of entries) expect(String(await provider.readFile(join(home, entry.path)))).toBe(entry.name)
})

linuxOnly('still reports a missing directory', async () => {
  await expect(provider.listDir(join(home, 'missing'))).rejects.toMatchObject({ code: 'not_found' })
})
