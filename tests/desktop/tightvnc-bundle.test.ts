import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { bundleTightVnc } from '../../packages/desktop/scripts/bundle-tightvnc.mjs'
import { installVncService } from '../../packages/desktop/src/main/vnc-service'

const { execFile, execFileSync } = vi.hoisted(() => ({ execFile: vi.fn(), execFileSync: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile, execFileSync }))
vi.mock('../../packages/desktop/src/main/tightvnc.json', async () => {
  const { createHash } = await import('node:crypto')
  const pin = (name: string, content: string) => ({
    name, size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
  })
  return { default: { version: 'test', installer: pin('setup.msi', 'MSI'), source: pin('source.zip', 'ZIP') } }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tightvnc-bundle-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const resourcesPath = join(dir, 'resources')
  vi.stubEnv('STUDIO_TIGHTVNC_DIR', dir)
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'win32' }, arch: { value: 'x64' }, resourcesPath: { value: resourcesPath },
  }))
  writeFileSync(join(dir, 'setup.msi'), 'MSI')
  writeFileSync(join(dir, 'source.zip'), 'ZIP')
  return { dir, resourcesPath, bundled: join(resourcesPath, 'tightvnc') }
}

it('only downloads the two pinned files when packaging Windows x64', () => {
  const { resourcesPath, bundled } = fixture()
  vi.stubEnv('STUDIO_TIGHTVNC_DIR', undefined)
  for (const [os, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['win32', 'arm64']]) {
    bundleTightVnc(resourcesPath, os, arch)
  }
  expect(execFileSync).not.toHaveBeenCalled()
  expect(existsSync(bundled)).toBe(false)
  execFileSync.mockReturnValueOnce(Buffer.from('MSI')).mockReturnValueOnce(Buffer.from('ZIP'))
  bundleTightVnc(resourcesPath, 'win32', 'x64')
  expect(execFileSync).toHaveBeenCalledTimes(2)
  expect(readFileSync(join(bundled, 'setup.msi'), 'utf8')).toBe('MSI')
  expect(readFileSync(join(bundled, 'source.zip'), 'utf8')).toBe('ZIP')
  expect(readFileSync(join(bundled, 'NOTICE.txt'), 'utf8')).toContain('source.zip')
})

it.each(['setup.msi', 'source.zip'])('rejects an altered build input %s before staging either file', (name) => {
  const { dir, resourcesPath, bundled } = fixture()
  writeFileSync(join(dir, name), 'bad')
  expect(() => bundleTightVnc(resourcesPath, 'win32', 'x64')).toThrow('integrity check failed')
  expect(existsSync(bundled)).toBe(false)
  expect(execFileSync).not.toHaveBeenCalled()
})

it('uses the verified bundled MSI offline, rechecks authorization and removes the temporary copy', async () => {
  const { resourcesPath, bundled } = fixture()
  bundleTightVnc(resourcesPath, 'win32', 'x64')
  await expect(installVncService(() => false, false)).rejects.toThrow('NETWORK_FORBIDDEN')
  expect(execFile).not.toHaveBeenCalled()
  let copy = ''
  execFile.mockImplementation((file, args, _options, done) => {
    expect(file).toMatch(/msiexec\.exe$/)
    copy = args[1]
    expect(copy).not.toBe(join(bundled, 'setup.msi'))
    expect(readFileSync(copy, 'utf8')).toBe('MSI')
    done(null)
  })
  await installVncService(() => true, false)
  expect(execFile).toHaveBeenCalledOnce()
  expect(existsSync(copy)).toBe(false)
  expect(execFileSync).not.toHaveBeenCalled()
})

it('does not launch a wizard or retry online for a missing or modified bundled MSI', async () => {
  const { resourcesPath, bundled } = fixture()
  await expect(installVncService(() => true, false)).rejects.toThrow('VNC_BUNDLE_INVALID')
  bundleTightVnc(resourcesPath, 'win32', 'x64')
  writeFileSync(join(bundled, 'setup.msi'), 'bad')
  await expect(installVncService(() => true, false)).rejects.toThrow('VNC_BUNDLE_INVALID')
  expect(execFile).not.toHaveBeenCalled()
  expect(execFileSync).not.toHaveBeenCalled()
})
