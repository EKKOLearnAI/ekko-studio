import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_AGENT_PERMISSION_MODE,
  builtinAgentPermissionModes,
  isDirectChatPermissionSurface,
  normalizeAgentPermissionMode,
  resolveEffectiveAgentPermissionMode,
} from '../../packages/server/src/modules/studio/contracts/agents/permission-mode'
import { NATIVE_CODING_AGENTS } from '../../packages/server/src/modules/coding-agents/services/registry/native-agents'
import { buildCursorTurnArgs } from '../../packages/server/src/modules/coding-agents/services/cursor/turn-process'
import { adaptDshAcpSource } from '../../packages/server/src/modules/coding-agents/services/dsh/acp-adapter'
import { PluginAgentRuntime } from '../../packages/server/src/modules/studio/services/plugins/agent-runtime'
import type { AgentDefinition } from '../../packages/plugin-sdk/src'

describe('agent permission mode contract', () => {
  it('defaults to full_access and normalizes unknown values safely', () => {
    expect(DEFAULT_AGENT_PERMISSION_MODE).toBe('full_access')
    expect(normalizeAgentPermissionMode(undefined)).toBe('full_access')
    expect(normalizeAgentPermissionMode('')).toBe('full_access')
    expect(normalizeAgentPermissionMode('invalid')).toBe('full_access')
    expect(normalizeAgentPermissionMode('full_access')).toBe('full_access')
    expect(normalizeAgentPermissionMode('ask')).toBe('ask')
  })

  it('declares honest built-in agent permission capabilities', () => {
    for (const id of ['ekko-agent', 'hermes', 'dsh', 'qwen', 'kimi', 'codebuddy', 'qoder', 'copilot', 'claude-code', 'claude', 'codex', 'pi', 'opencode', 'antigravity', 'grok', 'cursor', 'zcode']) {
      expect(builtinAgentPermissionModes(id)).toEqual(['full_access', 'ask'])
    }
    for (const id of ['unknown']) {
      expect(builtinAgentPermissionModes(id)).toEqual(['full_access'])
    }
  })

  it('uses the saved mode when a queued or resumed client still sends an older setting', () => {
    for (const [stored, requested] of [['ask', 'full_access'], ['full_access', 'ask']]) {
      expect(resolveEffectiveAgentPermissionMode({ stored, requested, source: 'coding_agent' })).toBe(stored)
    }
    expect(resolveEffectiveAgentPermissionMode({ stored: '', requested: 'ask', source: 'cli' })).toBe('ask')
  })

  it('only allows ask mode on direct single-chat surfaces when supported', () => {
    expect(isDirectChatPermissionSurface(undefined)).toBe(true)
    expect(isDirectChatPermissionSurface('cli')).toBe(true)
    expect(isDirectChatPermissionSurface('builtin_agent')).toBe(true)
    expect(isDirectChatPermissionSurface('coding_agent')).toBe(true)
    for (const nonDirect of ['group_chat', 'workflow', 'bot', 'global_agent', 'webhook']) {
      expect(isDirectChatPermissionSurface(nonDirect)).toBe(false)
      expect(resolveEffectiveAgentPermissionMode({
        requested: 'ask',
        source: nonDirect,
        supportedModes: ['full_access', 'ask'],
      })).toBe('full_access')
    }

    expect(resolveEffectiveAgentPermissionMode({
      requested: 'ask',
      source: 'builtin_agent',
      supportedModes: ['full_access', 'ask'],
    })).toBe('ask')
    expect(resolveEffectiveAgentPermissionMode({
      requested: 'ask',
      source: 'coding_agent',
      supportedModes: ['full_access'],
    })).toBe('full_access')
    expect(resolveEffectiveAgentPermissionMode({
      requested: undefined,
      source: 'coding_agent',
      supportedModes: ['full_access', 'ask'],
    })).toBe('full_access')
  })
})

describe('built-in coding agent permission integration', () => {
  it('configures full-access ACP flags for native ACP agents', () => {
    const byId = new Map(NATIVE_CODING_AGENTS.map(item => [item.id, item]))
    expect(byId.get('qwen')?.acpArgs).toEqual(['--acp', '--approval-mode', 'default'])
    expect(byId.get('qwen')?.acpFullAccessArgs).toEqual(['--acp', '--yolo'])
    expect(byId.get('kimi')?.acpFullAccessArgs).toEqual(['--auto', 'acp'])
    expect(byId.get('codebuddy')?.acpFullAccessArgs).toEqual(['--acp', '--permission-mode', 'bypassPermissions'])
    expect(byId.get('qoder')?.acpFullAccessArgs).toEqual(['--acp', '--dangerously-skip-permissions'])
    expect(byId.get('copilot')?.acpFullAccessArgs).toEqual(['--acp', '--allow-all'])
    expect(byId.get('zcode')?.acpFullAccessArgs).toEqual([])
  })

  it('passes --force and --trust to Cursor headless turns', () => {
    const args = buildCursorTurnArgs([], '', false, [])
    expect(args).toContain('--force')
    expect(args).toContain('--trust')
  })

  it('switches DSH ACP adapter approval policy based on DSH_PERMISSION_MODE', async () => {
    const { readFile } = await import('node:fs/promises')
    const raw = await readFile(new URL('./fixtures/dsh/acp-0.2.2-rc.1.txt', import.meta.url), 'utf8')
    const adapted = adaptDshAcpSource(raw, '0.2.2-rc.1')
    expect(adapted).toContain('process.env.DSH_PERMISSION_MODE === "ask" ? "ask" : "never"')
  })
})

describe('plugin agent runtime permissionMode handling', () => {
  it('exposes permissionModes, passes permissionMode, and short-circuits approve in full_access', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'plugin-permission-mode-'))
    const workspaceDir = join(tempDir, 'workspace')
    const runtimeDir = join(tempDir, 'runtime')
    await mkdir(workspaceDir, { recursive: true })
    const seenSessionModes: string[] = []
    const seenRunModes: string[] = []
    const approveSpy = vi.fn(async () => ({ outcome: 'denied' as const }))

    const definition: AgentDefinition = {
      id: 'demo',
      name: 'Demo Agent',
      vendor: 'Test',
      description: 'Test plugin agent',
      agentApiVersion: 1,
      management: {},
      modes: { global: { listModels: async () => ({ status: 'empty', models: [] }) } },
      features: {
        surfaces: ['chat'],
        streaming: true,
        resume: false,
        permissionModes: ['full_access', 'ask'],
      },
      getStatus: async () => ({ installed: true }),
      runtime: {
        createSession(ctx) {
          seenSessionModes.push(String(ctx.permissionMode))
          return {
            async run(_input, runCtx) {
              seenRunModes.push(runCtx.permissionMode)
              const decision = await runCtx.interactions.approve({
                operationId: 'op-1',
                title: 'Run shell',
                details: 'echo hi',
              })
              return {
                content: [{ type: 'text', text: decision.outcome }],
                finishReason: 'stop',
              }
            },
            dispose() {},
          }
        },
      },
    }

    const ns = { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [], namespace: () => ns }
    const owner: any = {
      record: { manifest: { id: 'demo', icon: '' } },
      ports: { authorize: async () => {} },
      context: () => ({ log: { debug() {}, info() {}, warn() {}, error() {} } }),
      runContext: () => ({ state: { plugin: ns } }),
      withIdentity: async (_identity: unknown, signal: AbortSignal, fn: (s: AbortSignal) => Promise<unknown>) => fn(signal),
    }

    try {
      const runtime = new PluginAgentRuntime(owner, definition)
      expect(runtime.descriptor().permissionModes).toEqual(['full_access', 'ask'])

      const fullResult = await runtime.execute({
        identity: { userId: 1, profile: 'default', surface: 'chat', sessionId: 'same-chat', runId: 'r-1' },
        mode: 'global',
        permissionMode: 'full_access',
        paths: { runtimeDir, workspaceDir },
        model: { model: 'demo-model' },
        request: { input: [{ type: 'text', text: 'hi' }], history: [], instructions: [], options: {} },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000,
        mcpServers: {},
        emit: async () => {},
        attachments: {
          resolve: async () => { throw new Error('unused') },
          read: async () => { throw new Error('unused') },
        },
        interactions: {
          approve: approveSpy,
          clarify: async () => ({ outcome: 'dismissed' }),
        },
      })
      expect(fullResult.content).toEqual([{ type: 'text', text: 'approved' }])
      expect(approveSpy).not.toHaveBeenCalled()

      const askResult = await runtime.execute({
        identity: { userId: 1, profile: 'default', surface: 'chat', sessionId: 'same-chat', runId: 'r-2' },
        mode: 'global',
        permissionMode: 'ask',
        paths: { runtimeDir, workspaceDir },
        model: { model: 'demo-model' },
        request: { input: [{ type: 'text', text: 'hi' }], history: [], instructions: [], options: {} },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000,
        mcpServers: {},
        emit: async () => {},
        attachments: {
          resolve: async () => { throw new Error('unused') },
          read: async () => { throw new Error('unused') },
        },
        interactions: {
          approve: approveSpy,
          clarify: async () => ({ outcome: 'dismissed' }),
        },
      })
      expect(askResult.content).toEqual([{ type: 'text', text: 'denied' }])
      expect(approveSpy).toHaveBeenCalledTimes(1)
      expect(seenSessionModes).toEqual(['full_access', 'ask'])
      expect(seenRunModes).toEqual(['full_access', 'ask'])
      await runtime.closeSessions()
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
