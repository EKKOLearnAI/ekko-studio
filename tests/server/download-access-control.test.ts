import { beforeEach, describe, expect, it, vi } from 'vitest'

// Audit C1 regression: the download controller must (a) require super_admin for
// non-share downloads and (b) contain absolute paths to the profile home or the
// upload directory. Dependencies are mocked so the test focuses on the gate.

const flags = { withinProfile: false, withinUpload: false }

vi.mock('../../packages/server/src/modules/studio/public/profile-config', () => ({
  getActiveProfileName: () => 'default',
  getProfileDir: () => '/profile/home',
}))

vi.mock('../../packages/server/src/modules/studio/services/files/file-provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../packages/server/src/modules/studio/services/files/file-provider')>()
  return {
    ...actual,
    isInUploadDir: () => flags.withinUpload,
    validatePath: (p: string) => p,
    resolveProfileFilePath: (p: string) => `/profile/home/${p}`,
    createFileProvider: async () => ({ readFile: async () => Buffer.from('file-data') }),
    localProvider: { readFile: async () => Buffer.from('file-data') },
  }
})

vi.mock('../../packages/server/src/modules/studio/services/files/path', () => ({
  isRealPathWithin: async () => flags.withinProfile,
}))

vi.mock('../../packages/server/src/modules/studio/services/session-shares/access', () => ({
  authorizeShareDownload: async () => '/share/file.txt',
}))

vi.mock('../../packages/server/src/modules/studio/services/files/app-image-preview', () => ({
  createAppImagePreview: async (data: Buffer) => ({ data, mime: 'image/png', optimized: false, originalBytes: data.length }),
}))

import { download } from '../../packages/server/src/modules/studio/controllers/download'

function makeCtx(path: string, role?: string, sessionShare?: unknown) {
  const ctx: any = {
    query: { path },
    state: { user: role ? { role } : undefined, profile: { name: 'default' }, sessionShare },
    set() {},
  }
  return ctx
}

beforeEach(() => { flags.withinProfile = false; flags.withinUpload = false })

describe('download access control (C1)', () => {
  it('rejects non-super-admin downloads with 403', async () => {
    const ctx = makeCtx('notes.txt', 'user')
    await download(ctx)
    expect(ctx.status).toBe(403)
    expect(ctx.body.error).toMatch(/Super administrator/i)
  })

  it('rejects an absolute path outside the profile home and upload dir (400 invalid_path)', async () => {
    const ctx = makeCtx('/etc/passwd', 'super_admin')
    await download(ctx)
    expect(ctx.status).toBe(400)
    expect(ctx.body.code).toBe('invalid_path')
  })

  it('rejects sensitive files such as .env (400 invalid_path)', async () => {
    const ctx = makeCtx('.env', 'super_admin')
    await download(ctx)
    expect(ctx.status).toBe(400)
    expect(ctx.body.code).toBe('invalid_path')
  })

  it('rejects the JWT-signing secret .token (400 invalid_path)', async () => {
    const ctx = makeCtx('.token', 'super_admin')
    await download(ctx)
    expect(ctx.status).toBe(400)
    expect(ctx.body.code).toBe('invalid_path')
  })

  it('serves a contained file for a super admin', async () => {
    flags.withinProfile = true
    const ctx = makeCtx('docs/readme.md', 'super_admin')
    await download(ctx)
    expect(ctx.status).toBeUndefined()
    expect(Buffer.from(ctx.body).toString()).toBe('file-data')
  })

  it('allows session-share downloads without a super-admin login', async () => {
    const ctx = makeCtx('anything.txt', undefined, { share: { id: 's1' } })
    await download(ctx)
    expect(ctx.status).toBeUndefined()
    expect(Buffer.from(ctx.body).toString()).toBe('file-data')
  })
})