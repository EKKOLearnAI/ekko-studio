import { getPluginManager } from './host'
import { json } from './schema'
import { contextJson } from './context-json'
import type { Json, MessageBeforeSendChannel, PluginHook, PluginIdentity } from '../../contracts/plugins'
import type { ContentBlock } from '../../contracts/runs/session'

export interface BeforeSendMessageInput {
  channel: MessageBeforeSendChannel
  content: string | ContentBlock[]
  displayContent?: string | ContentBlock[] | null
  sessionId?: string
  roomId?: string
  taskId?: string
  agent?: string
  mode?: 'scoped' | 'global'
  mentions?: unknown[]
}

export interface BeforeSendMessageResult {
  content: string | ContentBlock[]
  displayContent?: string | ContentBlock[] | null
  hasDisplayContent: boolean
  mentions?: unknown[]
  hasMentions: boolean
}

function beforeSendError(message: string, code: 'PLUGIN_MESSAGE_DENIED' | 'PLUGIN_MESSAGE_INVALID' = 'PLUGIN_MESSAGE_INVALID'): Error {
  return Object.assign(new Error(message), { status: 400, code })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isValidMessageContent(value: unknown): value is string | ContentBlock[] {
  if (typeof value === 'string') return true
  if (!Array.isArray(value)) return false
  return value.every(block => {
    if (!isPlainRecord(block)) return false
    if (block.type === 'text') return typeof block.text === 'string'
    if (block.type === 'image' || block.type === 'file') {
      if (block.path !== undefined && typeof block.path !== 'string') return false
      if (block.url !== undefined && typeof block.url !== 'string') return false
      if (block.name !== undefined && typeof block.name !== 'string') return false
      if (block.media_type !== undefined && typeof block.media_type !== 'string') return false
      if (block.context !== undefined && typeof block.context !== 'string') return false
      if (block.video_frame !== undefined && typeof block.video_frame !== 'boolean') return false
      return true
    }
    return false
  })
}

export function hasMessageBeforeSendHooks(identity: PluginIdentity): boolean {
  return getPluginManager().hasHooks(identity, 'message.beforeSend')
}

export async function transformMessageBeforeSend(
  identity: PluginIdentity,
  input: BeforeSendMessageInput,
  signal?: AbortSignal,
): Promise<BeforeSendMessageResult> {
  if (!getPluginManager().hasHooks(identity, 'message.beforeSend')) {
    return {
      content: input.content,
      ...(input.displayContent !== undefined ? { displayContent: input.displayContent } : {}),
      hasDisplayContent: input.displayContent !== undefined,
      ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
      hasMentions: input.mentions !== undefined,
    }
  }
  const payload: Record<string, Json> = {
    channel: input.channel,
    content: contextJson(input.content),
    ...(input.displayContent !== undefined ? { displayContent: contextJson(input.displayContent) } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.roomId ? { roomId: input.roomId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(Array.isArray(input.mentions) ? { mentions: contextJson(input.mentions) } : {}),
  }
  const result = await getPluginManager().transform(identity, 'message.beforeSend', payload, signal)
  if (result.deny) throw beforeSendError(result.deny, 'PLUGIN_MESSAGE_DENIED')
  const next = result.value === undefined ? payload : result.value
  if (!isPlainRecord(next)) throw beforeSendError('Plugin returned an invalid message payload')
  if (next.channel !== input.channel) throw beforeSendError('Plugin cannot change message channel')
  for (const field of ['sessionId', 'roomId', 'taskId', 'agent', 'mode'] as const) {
    if (field in next && next[field] !== payload[field]) {
      throw beforeSendError(`Plugin cannot change message ${field}`)
    }
  }
  if (!isValidMessageContent(next.content)) throw beforeSendError('Plugin returned invalid message content')
  const hasDisplayContent = 'displayContent' in next
  let displayContent: string | ContentBlock[] | null | undefined
  if (hasDisplayContent) {
    if (next.displayContent !== null && !isValidMessageContent(next.displayContent)) {
      throw beforeSendError('Plugin returned invalid message displayContent')
    }
    displayContent = next.displayContent as string | ContentBlock[] | null
  }
  const hasMentions = 'mentions' in next
  let mentions: unknown[] | undefined
  if (hasMentions) {
    if (!Array.isArray(next.mentions) || next.mentions.some(item => !isPlainRecord(item))) {
      throw beforeSendError('Plugin returned invalid message mentions')
    }
    mentions = next.mentions
  }
  return {
    content: next.content,
    ...(hasDisplayContent ? { displayContent } : {}),
    hasDisplayContent,
    ...(hasMentions ? { mentions } : {}),
    hasMentions,
  }
}

/** Structural adapter: the Studio host does not import a concrete agent runtime. */
export function pluginRunHooks(identity: PluginIdentity, signal?: AbortSignal) {
  const transform = async <T>(hook: PluginHook, value: T): Promise<T> => {
    if (!getPluginManager().hasHooks(identity, hook)) return value
    const input = hook === 'context.transform' ? contextJson(value) : json(value)
    const result = await getPluginManager().transform(identity, hook, input, signal)
    if (result.deny) throw new Error(result.deny)
    return (result.value === undefined ? value : result.value) as T
  }
  const messages = async <T extends { role: string }>(hook: PluginHook, value: T[]): Promise<T[]> => {
    if (!getPluginManager().hasHooks(identity, hook)) return value
    const result = await transform(hook, value)
    if (!Array.isArray(result) || result.some(item => !item || !['system', 'user', 'assistant', 'tool'].includes(item.role))) throw new Error('Plugin returned invalid messages')
    return result
  }
  return {
    transformInput: <T extends { role: string }>(value: T[]) => messages('input.transform', value),
    transformContext: <T extends { role: string }>(value: T[]) => messages('context.transform', value),
    async beforeTool(name: string, input: Record<string, unknown>) {
      const result = await transform('tool.before', { name, input })
      if (result.name !== name || !result.input || typeof result.input !== 'object' || Array.isArray(result.input)) throw new Error('Plugin may transform tool arguments but cannot replace the tool')
      return result.input
    },
    async afterTool<T extends { ok: boolean; content: string }>(name: string, input: Record<string, unknown>, result: T): Promise<T> {
      const next = await transform('tool.after', { name, input, result })
      if (!next.result || typeof next.result.ok !== 'boolean' || typeof next.result.content !== 'string') throw new Error('Plugin returned an invalid tool result')
      return next.result
    },
  }
}
