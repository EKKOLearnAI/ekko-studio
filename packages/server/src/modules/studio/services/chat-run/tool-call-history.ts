import type { ChatMessage } from '../../contracts/runs/messages'
import { isChatFunctionCall, isToolArgumentObjectString } from '../../public/chat-tool-arguments'
import { isAssistantMessageSendable } from './message-format'

type ToolCall = NonNullable<ChatMessage['tool_calls']>[number] & { call_id?: string }

function replayToolCall(call: ToolCall): ToolCall | undefined {
  if (!isChatFunctionCall(call)) return call
  const args: unknown = call?.function?.arguments
  if (isToolArgumentObjectString(args)) return call
  // Some stored calls already contain a decoded object. Encode it on the replay copy.
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    try {
      const encoded = JSON.stringify(args)
      if (isToolArgumentObjectString(encoded)) return { ...call, function: { ...call.function, arguments: encoded } }
    } catch {
      // An unencodable legacy value invalidates only this call.
    }
  }
}

/** Apply after snapshot slicing so removing a broken pair cannot shift legacy snapshot indices. */
export function projectReplayToolCalls(history: readonly ChatMessage[]): ChatMessage[] {
  const pending = new Set<string>()
  const result: ChatMessage[] = []
  for (const message of history) {
    if (message.role === 'user') pending.clear()
    if (message.role === 'tool') {
      if (message.tool_call_id && pending.delete(message.tool_call_id)) result.push(message)
      continue
    }
    if (message.role !== 'assistant' || !message.tool_calls?.length) {
      result.push(message)
      continue
    }

    const kept: ToolCall[] = []
    for (const call of message.tool_calls as ToolCall[]) {
      const projected = replayToolCall(call)
      // An ID can be reused in a later turn, including after an interrupted call.
      if (call?.id) pending.delete(call.id)
      if (call?.call_id) pending.delete(call.call_id)
      if (projected) kept.push(projected)
    }
    const replay = { ...message }
    if (kept.length) {
      for (const call of kept) {
        pending.add(call.id)
        if (call.call_id) pending.add(call.call_id)
      }
      replay.tool_calls = kept
    } else {
      delete replay.tool_calls
      if (!isAssistantMessageSendable(replay)) continue
    }
    result.push(replay)
  }
  return result
}
