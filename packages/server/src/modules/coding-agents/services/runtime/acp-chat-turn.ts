import { NativeAcpTurn } from '../../protocol/acp/turn'
import { acpMcpServers, applyNativeAcpUpdate } from '../../protocol/acp/events'
import type { ManagedCodingAgentRun } from './run-manager'
import type { NativeTurnHost } from './turn-host'
import { startNativeTurnProcess } from './native-turn-process'
import type { CodingAgentImageInput } from '../../protocol/types'

export function startAcpChatTurn(definition: { name: string; acpArgs: readonly string[]; acpFullAccessArgs?: readonly string[] }, run: ManagedCodingAgentRun, input: string, systemPrompt: string, host: NativeTurnHost, images: CodingAgentImageInput[] = []) {
  const isAsk = run.launch.permissionMode === 'ask'
  const acpArgs = isAsk ? definition.acpArgs : (definition.acpFullAccessArgs || definition.acpArgs)
  const { child, text, session, finish, isFinished } = startNativeTurnProcess(run, input, systemPrompt, host, {
    name: definition.name, args: () => [...run.launch.args, ...acpArgs],
    emptyPrompt: images.length ? 'Inspect the attached images.' : '',
  })
  let connection: NativeAcpTurn | undefined
  connection = new NativeAcpTurn(child, {
    session, permissionRequired: run.launch.approvalRequired,
    ...(isAsk && host.requestApproval ? {
      requestPermission: async ({ toolCall, options }) => {
        const allow = options.find((entry: any) => entry?.kind === 'allow_once') || options.find((entry: any) => entry?.kind === 'allow_always')
        const reject = options.find((entry: any) => entry?.kind === 'reject_once') || options.find((entry: any) => entry?.kind === 'reject_always')
        if (!allow) return null
        const title = String(toolCall?.title || `${definition.name} permission required`)
        const rawInput = toolCall?.rawInput
        const description = typeof rawInput === 'string'
          ? rawInput
          : String(rawInput?.command || rawInput?.cmd || rawInput?.path || rawInput?.file_path || rawInput?.url || title)
        const choice = await host.requestApproval!({ title, description, command: title })
        if (choice === 'once') return allow.optionId
        return reject?.optionId || null
      },
    } : {}),
    update: update => { if (!run.exited && !run.stoppedByUser && !isFinished()) { host.touch(); applyNativeAcpUpdate(update, host) } },
  })
  run.nativeAcpTurn = connection
  void connection.prompt({ cwd: run.launch.workspaceDir, text, images,
    nativeSessionId: run.nativeResumeReady ? run.launch.agentNativeSessionId : undefined,
    mcpServers: acpMcpServers(run.launch.nativeMcpServers || {}),
    model: run.launch.mode === 'global' ? run.launch.model : undefined,
    reasoningEffort: run.launch.mode === 'global' ? run.launch.reasoningEffort : undefined,
  }).then(reason => finish(['end_turn', 'max_tokens'].includes(reason) ? undefined : `${definition.name} stopped: ${reason}`))
    .catch(error => { finish(host.processError(error)); host.terminate(child) })
    .finally(() => {
      connection?.dispose()
      if (run.nativeAcpTurn === connection) run.nativeAcpTurn = undefined
      if (host.isRunning(child)) run.currentChildKillTimer = setTimeout(() => host.forceKill(child), 1500)
    })
}
