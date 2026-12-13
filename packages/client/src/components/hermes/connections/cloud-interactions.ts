import { onBeforeUnmount, ref } from 'vue'
import type { RunEvent } from '@/api/studio/chat'
import type { ChatCommand } from '@/api/studio/cloud-chat'

interface RequestEvent extends RunEvent {
  approval_id?: string; clarify_id?: string; question?: string; command?: string; description?: string
  choices?: string[]; initial_response?: string; stale?: boolean; resolved?: boolean
}
export function useCloudInteractions(send: (input: ChatCommand) => void) {
  const question = ref<{ id: string; kind: 'approval' | 'clarify'; description: string; command: string; choices: string[] }>()
  const answer = ref('')
  const waiting = ref(false)
  const failed = ref(false)
  let timer: ReturnType<typeof setTimeout>
  function reset() {
    clearTimeout(timer)
    question.value = undefined
    answer.value = ''
    waiting.value = failed.value = false
  }
  function handle(event: string, data: RequestEvent) {
    const kind = event.startsWith('approval.') ? 'approval' : 'clarify'
    const id = kind === 'approval' ? data.approval_id : data.clarify_id
    if (!id) return
    if (event === kind + '.requested') {
      if (id === question.value?.id) return
      reset()
      const choices = Array.isArray(data.choices) ? data.choices.filter(v => typeof v === 'string') : []
      const description = data.description || data.question || ''
      const command = typeof data.command === 'string' ? data.command : ''
      const allow = choices.length ? choices.includes('once') : true
      question.value = { id, kind, description, command, choices: kind === 'clarify' ? choices
        : allow && (command || description) ? ['deny', 'once'] : ['deny'] }
      answer.value = data.initial_response || ''
    } else if (event === kind + '.resolved' && id === question.value?.id) {
      if (data.resolved === false && !data.stale) { failed.value = true; waiting.value = false }
      else reset()
    }
  }
  function respond(sessionId: string, value: string) {
    const pending = question.value
    if (!pending || !value.trim() || waiting.value) return
    waiting.value = true
    failed.value = false
    clearTimeout(timer)
    timer = setTimeout(() => { failed.value = true; waiting.value = false }, 15000)
    send({ type: 'respond', kind: pending.kind, id: pending.id, sessionId, answer: value })
  }
  onBeforeUnmount(reset)
  return { question, answer, waiting, failed, handle, reset, respond }
}
