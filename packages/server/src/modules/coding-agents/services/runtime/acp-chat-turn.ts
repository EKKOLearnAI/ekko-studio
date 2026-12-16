import { updateManagedPromptFileSync } from '../prompt-file'
import { isolatedCodingAgentChildEnv } from './child-env'
import { requestAcpPermission } from '../../protocol/acp/permission'
import { NativeAcpTurn } from '../../protocol/acp/turn'
import { startAntigravitySteering } from '../antigravity/steering'
import { acpMcpServers, applyNativeAcpUpdate } from '../../protocol/acp/events'
import type { CodingAgentRunLaunch, ManagedCodingAgentRun } from './run-manager'
import type { NativeTurnHost } from './turn-host'
import { startNativeTurnProcess } from './native-turn-process'
import type { CodingAgentImageInput } from '../../protocol/types'

export function acpApprovalArgs(launch: Pick<CodingAgentRunLaunch, 'agentId' | 'cursorCli' | 'permissionMode' | 'args'>): string[] | undefined {
  if (launch.permissionMode !== 'ask') return
  if (launch.agentId === 'opencode') return ['acp']
  if (launch.agentId === 'antigravity') return ['acp', '--stdio']
  const unifiedCursor = launch.agentId === 'cursor' && launch.cursorCli === 'grok-build'
  if (launch.agentId !== 'grok' && !unifiedCursor) return
  const args = launch.args.filter(arg => arg !== '--no-auto-update' && arg !== '--always-approve')
  return ['--no-auto-update', '--permission-mode', 'default', ...args, 'agent', ...(unifiedCursor ? ['--no-leader'] : []), 'stdio']
}

export function startAcpChatTurn(definition: { name: string; acpArgs: readonly string[]; acpFullAccessArgs?: readonly string[]; standaloneArgs?: boolean }, run: ManagedCodingAgentRun, input: string, systemPrompt: string, host: NativeTurnHost, images: CodingAgentImageInput[] = []) {
  const isAsk = run.launch.permissionMode === 'ask'
  const acpArgs = isAsk ? definition.acpArgs : (definition.acpFullAccessArgs || definition.acpArgs)
  if (definition.standaloneArgs && run.launch.promptFile) updateManagedPromptFileSync(run.launch.promptFile, systemPrompt)
  const steering = run.antigravitySteering = startAntigravitySteering(run, host.offerSteering)
  const env = { ...run.launch.env, ...steering?.env }
  const { child, text, session, finish, isFinished } = startNativeTurnProcess(run, input, systemPrompt, host, {
    name: definition.name, args: () => definition.standaloneArgs ? [...acpArgs] : [...run.launch.args, ...acpArgs],
    env: definition.standaloneArgs && run.launch.mode === 'scoped' ? isolatedCodingAgentChildEnv(env) : { ...process.env, ...env },
    cleanup: steering?.close,
    emptyPrompt: images.length ? 'Inspect the attached images.' : '',
  })
  let usage: unknown
  let connection: NativeAcpTurn | undefined
  connection = new NativeAcpTurn(child, {
    session: id => { session(id); steering?.session(id) },
    usage: value => { usage = value }, permissionRequired: run.launch.approvalRequired,
    offerSteering: steering ? undefined : host.offerSteering,
    ...(isAsk ? {
      requestPermission: ({ toolCall, options }) => requestAcpPermission(definition.name, toolCall, options, host.requestApproval),
    } : {}),
    update: update => {
      if (run.exited || run.stoppedByUser || isFinished()) return
      host.touch()
      steering?.acp(update)
      applyNativeAcpUpdate(update, host)
    },
  })
  run.nativeAcpTurn = connection
  void connection.prompt({ cwd: run.launch.workspaceDir, text, images,
    nativeSessionId: run.nativeResumeReady ? run.launch.agentNativeSessionId : undefined,
    mcpServers: acpMcpServers(run.launch.nativeMcpServers || {}),
    model: run.launch.mode === 'global' ? run.launch.model : undefined,
    reasoningEffort: run.launch.mode === 'global' ? run.launch.reasoningEffort : undefined,
  }).finally(() => steering?.close())
    .then(reason => finish(['end_turn', 'max_tokens'].includes(reason) ? undefined : `${definition.name} stopped: ${reason}`, usage))
    .catch(error => { finish(host.processError(error)); host.terminate(child) })
    .finally(() => {
      connection?.dispose()
      if (run.nativeAcpTurn === connection) run.nativeAcpTurn = undefined
      if (host.isRunning(child)) run.currentChildKillTimer = setTimeout(() => host.forceKill(child), 1500)
    })
}
