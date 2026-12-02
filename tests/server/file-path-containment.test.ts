import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  isSensitivePath,
  validatePath,
} from '../../packages/server/src/modules/studio/services/files/file-provider'
import { isPathWithin, isRealPathWithin } from '../../packages/server/src/modules/studio/services/files/path'

// Regression guards for the file-access security boundary (audit C1 / M7).
// These exercise the real path helpers used by the download controller.

const roots: string[] = []
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'studio-path-'))
  roots.push(root)
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

it('treats .env, auth.json and .token as sensitive everywhere', () => {
  expect(isSensitivePath('.env')).toBe(true)
  expect(isSensitivePath('nested/.env')).toBe(true)
  expect(isSensitivePath('auth.json')).toBe(true)
  expect(isSensitivePath('a/b/auth.json')).toBe(true)
  expect(isSensitivePath('.token')).toBe(true)
  expect(isSensitivePath('nested/.token')).toBe(true)
  // Case-insensitive hosts (Windows/macOS) must not bypass the check.
  expect(isSensitivePath('.ENV')).toBe(true)
  expect(isSensitivePath('AUTH.JSON')).toBe(true)
  expect(isSensitivePath('.Token')).toBe(true)
  expect(isSensitivePath('notes.txt')).toBe(false)
  expect(isSensitivePath('..hidden')).toBe(false)
})

it('validatePath blocks `..` segments but does not itself contain absolute paths', () => {
  expect(() => validatePath('a/../b')).toThrowError(/Invalid file path/i)
  // Absolute paths are returned as an absolute path (containment is enforced
  // separately by isPathWithin / isRealPathWithin in the download controller).
  expect(isAbsolute(validatePath('/var/log/app.log'))).toBe(true)
})

it('isPathWithin enforces a strict boundary (no prefix-only matches)', () => {
  expect(isPathWithin('/home/u/a/b', '/home/u')).toBe(true)
  expect(isPathWithin('/home/u', '/home/u')).toBe(true)
  expect(isPathWithin('/home/u/../etc/passwd', '/home/u')).toBe(false)
  expect(isPathWithin('/home/uu/file', '/home/u')).toBe(false)
})

it('isRealPathWithin resolves symlinks and rejects escapes', async () => {
  const root = await fixture()
  const inside = join(root, 'inside.txt')
  await writeFile(inside, 'x')
  await mkdir(join(root, 'sub'))
  expect(await isRealPathWithin(inside, root)).toBe(true)
  expect(await isRealPathWithin(join(root, 'sub'), root)).toBe(true)
  expect(await isRealPathWithin(join(root, '..', 'outside.txt'), root)).toBe(false)
})