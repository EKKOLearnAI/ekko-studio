import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PluginManager } from '../../packages/server/src/modules/studio/services/plugins/manager'
import { describe, expect, it } from 'vitest'
import type { PluginIdentity } from '../../packages/server/src/modules/studio/contracts/plugins'
import { manifest } from '../../packages/server/src/modules/studio/services/plugins/schema'

const declaration = { protocol: 1, pages: ['chat'], targets: ['tool'] }
const base = { apiVersion: 1, id: 'reader', name: 'Reader', version: '1.0.0', client: 'reader.js', permissions: ['page.script'], pageScript: declaration }
const user: PluginIdentity = { userId: 1, profile: 'demo', sessionId: 'a' }
describe('installed page modules', () => {
  it('rejects invalid page declarations and preserves existing client plugins', () => {
    expect(manifest(base).pageScript).toEqual(declaration)
    for (const mode of ['restricted', 'trusted']) {
      expect(() => manifest({ ...base, pageScript: { ...declaration, mode } })).toThrow('Remove pageScript.mode')
    }
    const { pageScript: _script, ...legacy } = base
    expect(manifest({ ...legacy, permissions: ['ui'] }).pageScript).toBeUndefined()
    for (const change of [{ permissions: ['ui'] }, { pageScript: null }, { client: undefined, server: 'server.mjs' }, { pageScript: { ...declaration, pages: ['login'] } },
      { pageScript: { ...declaration, protocol: 2 } }, { pageScript: { ...declaration, targets: ['input'] } }])
      expect(() => manifest({ ...base, ...change })).toThrow()
  })
  it('installs the Chat Trace example from its directory and serves it only in chat', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'studio-chat-trace-test-'))
    const manager = new PluginManager(temp, { authorize() {}, api: async () => null, emit() {}, log() {} })
    try {
      const source = resolve('tests/fixtures/plugins/chat-trace')
      const installed = await manager.install(user, source, manager.snapshot().revision)
      expect(manager.pageScripts('chat')).toEqual([])
      await manager.update(user, 'chat-trace', installed.revision, { enabled: true })
      const [entry] = manager.pageScripts('chat')
      expect(entry).toMatchObject({ id: 'chat-trace', targets: ['activity', 'reasoning', 'tool'] })
      expect(manager.pageScript(user, entry.id).read('chat', entry.instance).source)
        .toBe(await readFile(join(source, 'page.mjs'), 'utf8'))
      expect(manager.pageScripts('history')).toEqual([])
    } finally { await manager.close(); await rm(temp, { recursive: true, force: true }) }
  })
  it('keeps a plugin’s server and ordinary client view available alongside its page module', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'studio-page-plugin-test-'))
    const manager = new PluginManager(join(temp, 'state'), { authorize() {}, api: async () => null, emit() {}, log() {} })
    try {
      const source = join(temp, 'plugin')
      await mkdir(source)
      const mixed = { ...base, server: 'server.mjs', permissions: ['ui', 'page.script'],
        views: [{ id: 'settings', title: 'Settings', slot: 'settings' }] }
      const client = 'export function mount() {}\nexport function mountPage() {}'
      await writeFile(join(source, 'package.json'), JSON.stringify({ name: base.id, version: base.version }))
      await writeFile(join(source, 'plugin.json'), JSON.stringify(mixed))
      await writeFile(join(source, 'reader.js'), client)
      await writeFile(join(source, 'server.mjs'), "export function apply(ctx) { ctx.extensions.rpc.register('ping', () => 'pong') }")
      const { revision } = await manager.install(user, source, manager.snapshot().revision)
      await manager.update(user, base.id, revision, { enabled: true })
      expect(await manager.client(user, base.id)).toBe(client)
      const [entry] = manager.pageScripts('chat')
      expect(manager.pageScript(user, base.id).read('chat', entry.instance).source).toBe(client)
      expect(await manager.runtime(user, base.id).invoke('rpc', 'ping', {}, user)).toBe('pong')
    } finally { await manager.close(); await rm(temp, { recursive: true, force: true }) }
  })
  it('serves the enabled installed module and pins its source across reload, disable and restore', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'studio-page-script-test-'))
    const manager = new PluginManager(join(temp, 'state'), { authorize() {}, api: async () => null, emit() {}, log() {} })
    try {
      const source = join(temp, 'plugin')
      await mkdir(source)
      await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'reader', version: '1.0.0' }))
      await writeFile(join(source, 'plugin.json'), JSON.stringify(base))
      await writeFile(join(source, 'reader.js'), 'export function mountPage() {}')
      const installed = await manager.install(user, source, manager.snapshot().revision)
      expect(manager.pageScripts('chat')).toEqual([])
      const enabled = await manager.update(user, 'reader', installed.revision, { enabled: true })
      const pkg = manager.pageScript(user, 'reader')
      const [entry] = manager.pageScripts('chat')
      expect(pkg.read('chat', entry.instance).source).toBe('export function mountPage() {}')
      expect(manager.pageScripts('history')).toEqual([])
      expect(() => pkg.read('history', entry.instance)).toThrow('Page not declared')
      await expect(manager.client(user, 'reader')).rejects.toThrow('ui')
      const installedEntry = join(manager.runtime(user, 'reader').record.directory, 'reader.js')
      await writeFile(installedEntry, 'export function mountPage(root) { root.focus() }')
      expect(pkg.read('chat', entry.instance).source).not.toContain('focus')
      const reloaded = await manager.update(user, 'reader', enabled.revision, { action: 'reload' })
      expect(() => pkg.read('chat', entry.instance)).toThrow('instance changed')
      const replacement = manager.pageScript(user, 'reader')
      expect(() => replacement.read('chat', entry.instance)).toThrow('instance changed')
      expect(replacement.read('chat', replacement.instance).source).toContain('focus')
      const stopped = await manager.update(user, 'reader', reloaded.revision, { enabled: false })
      expect(manager.pageScripts('chat')).toEqual([])
      expect(() => manager.pageScript(user, 'reader')).toThrow()
      await manager.update(user, 'reader', stopped.revision, { enabled: true })
      const restored = new PluginManager(join(temp, 'state'), { authorize() {}, api: async () => null, emit() {}, log() {} })
      try {
        await restored.restore()
        const [active] = restored.pageScripts('chat')
        expect(restored.pageScript(user, 'reader').read('chat', active.instance).source).toContain('focus')
        expect(active.instance).not.toBe(replacement.instance)
      } finally { await restored.close() }
    } finally { await manager.close(); await rm(temp, { recursive: true, force: true }) }
  })
})
