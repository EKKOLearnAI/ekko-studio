import { afterEach, expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFileProvider } from '../../packages/server/src/modules/studio/services/files/file-provider'
import { statIfPresent } from '../../packages/server/src/modules/studio/services/files/file-operations'
import { serveWorkspaceFile } from '../../packages/server/src/modules/studio/services/files/file-preview'
import { abortAppUpload, appendAppUploadChunk, openAppUpload } from '../../packages/server/src/modules/studio/services/files/app-upload'
import { publishWorkspaceUpload, resolveTransferPath } from '../../packages/server/src/modules/studio/services/files/workspace-transfer'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'studio-file-'))
  roots.push(root)
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

it('resolves only paths inside the selected session workspace and Profile', async () => {
  const workspace = await fixture()
  const other = await fixture()
  const session = { workspace, profile: 'work' }
  await symlink(other, join(workspace, 'out'), 'junction')
  expect(await resolveTransferPath(session, 'work', workspace, '', true)).toMatchObject({ fullPath: workspace, relativePath: '' })
  for (const path of ['../a', '/a', 'a/../x', 'a\\x', 'C:/x', 'out/file', ' x ', 'a//b']) {
    await expect(resolveTransferPath(session, 'work', workspace, path)).rejects.toMatchObject({ code: 'invalid_path' })
  }
  await expect(resolveTransferPath(session, 'other', workspace, 'x')).rejects.toMatchObject({ code: 'workspace_changed' })
  await expect(resolveTransferPath(session, 'work', other, 'x')).rejects.toMatchObject({ code: 'workspace_changed' })
  await expect(resolveTransferPath({}, 'default', workspace, 'x')).rejects.toMatchObject({ code: 'workspace_changed' })
})

it('publishes a completed upload only once for its owner, without replacing files', async () => {
  const workspace = await fixture()
  const uploadDir = await fixture()
  const input = { id: 'cloud-upload', owner: '10', profile: 'default', name: 'data.bin', size: 3, uploadDir }
  const target = await resolveTransferPath({ workspace }, input.profile, workspace, input.name)
  await openAppUpload(input)
  await expect(publishWorkspaceUpload(target, input)).rejects.toMatchObject({ code: 'upload_incomplete' })
  const bytes = Buffer.from([0, 255, 42])
  await appendAppUploadChunk({ ...input, offset: 0, bytes })
  for (const changes of [{ owner: '20' }, { profile: 'other' }]) {
    await expect(publishWorkspaceUpload(target, { ...input, ...changes })).rejects.toMatchObject({ code: 'upload_forbidden' })
  }
  const sensitive = await resolveTransferPath({ workspace }, input.profile, workspace, '.ENV')
  await expect(publishWorkspaceUpload(sensitive, input)).rejects.toMatchObject({ code: 'permission_denied' })
  expect(await readdir(workspace)).toEqual([])
  await publishWorkspaceUpload(target, input)
  await expect(publishWorkspaceUpload(target, input)).rejects.toMatchObject({ code: 'upload_not_found' })
  await openAppUpload({ ...input, size: 0 })
  await expect(publishWorkspaceUpload(target, input)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(target.fullPath)).toEqual(bytes)
  expect(await readdir(uploadDir)).toEqual([])
})

it('keeps existing contents on conflicting creates and renames', async () => {
  const root = await fixture()
  const provider = new LocalFileProvider(root)
  const source = join(root, 'source')
  const dest = join(root, 'dest')
  await writeFile(source, 'first')
  await writeFile(dest, 'second')
  await expect(provider.writeFile(dest, Buffer.alloc(0), true)).rejects.toMatchObject({ code: 'EEXIST' })
  await expect(provider.renameFile(source, dest)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(dest, 'utf8')).toBe('second')
  await provider.renameFile(source, join(root, 'renamed'))
  expect(await readFile(join(root, 'renamed'), 'utf8')).toBe('first')
  const upper = join(root, 'RENAMED')
  await provider.renameFile(join(root, 'renamed'), upper)
  expect(await readdir(root)).toContain('RENAMED')
  await mkdir(join(root, 'first-dir'))
  await mkdir(join(root, 'next-dir'))
  await expect(provider.renameFile(join(root, 'first-dir'), join(root, 'next-dir'))).rejects.toMatchObject({ code: 'EEXIST' })
  await symlink(source, join(root, 'dangling'))
  expect(await statIfPresent(join(root, 'dangling'))).toBeNull()
})

it('streams only the original download length and serves empty files', async () => {
  const path = join(await fixture(), 'report.bin')
  const ctx: any = { query: { download: '1' }, set() {} }
  await writeFile(path, 'before')
  await serveWorkspaceFile(ctx, path, 'report.bin', true, false)
  await appendFile(path, 'after')
  const chunks = []
  for await (const chunk of ctx.body) chunks.push(chunk)
  expect(Buffer.concat(chunks).toString()).toBe('before')
  await writeFile(path, '')
  await serveWorkspaceFile(ctx, path, 'report.bin', true, false)
  expect(ctx.body.length).toBe(0)
})

it('reserves an upload ID before creating a partial file', async () => {
  const uploadDir = await fixture()
  const input = { id: 'upload-id', owner: 'owner', profile: 'default', name: 'a', size: 1, uploadDir }
  const first = openAppUpload(input)
  await expect(openAppUpload(input)).rejects.toMatchObject({ status: 409 })
  await first
  expect(await readdir(uploadDir)).toHaveLength(1)
  await abortAppUpload(input)
  expect(await readdir(uploadDir)).toEqual([])
})
