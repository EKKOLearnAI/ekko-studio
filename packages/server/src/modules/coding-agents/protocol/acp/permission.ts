import type { ApprovalChoice, ToolApproval } from '../../../studio/public/agent-approvals'

export type RequestToolApproval = (request: ToolApproval) => Promise<ApprovalChoice>

export async function requestAcpPermission(
  name: string, tool: any, options: any[], approve?: RequestToolApproval,
): Promise<string | null> {
  if (!approve || !Array.isArray(options) || options.some(value => typeof value?.optionId !== 'string' || !value.optionId) ||
      new Set(options.map(value => value.optionId)).size !== options.length) return null
  const id = (kind: string) => options.find(value => value?.kind === kind && typeof value.optionId === 'string')?.optionId
  const once = id('allow_once'), always = id('allow_always'), deny = id('reject_once')
  if (!once && !always) return deny || null
  const title = String(tool?.title || name)
  const raw = tool?.rawInput
  const details = typeof raw === 'string' ? raw : JSON.stringify(raw ?? tool?.locations ?? title)
  const choice = await approve({
    title, description: details.slice(0, 16000), command: title,
    // A display title or an elided input is insufficient to identify an operation.
    operation: raw != null && details.length <= 16000 ? [tool?.kind, title, raw, tool?.locations] : undefined,
    allowOnce: !!once, allowAlways: !!always,
  })
  if (choice === 'always') return always || null
  if (choice === 'once' || choice === 'session') return once || null
  return deny || null
}
