import { personSessionId } from '../../contracts/person-session'
import { personError, personRevision, personText } from '../../contracts/person'
import { requireExistingWorkspaceDirectory } from '../workspace/directory'
import { hasProjectCollaboration, listPersonProjects, selectedPersonProject } from '../../repositories/person-projects'
import { personCreationWorkspace } from './workspace'
import { createSession, getSessionContextMessage, renameSession } from '../../repositories/session-store'
import { personDisplayMessages } from '../chat-run/person-display'
import { assertPersonBotNameAvailable, beginPersonSessionDeletion, listPersonSessions, requirePersonSession } from '../../repositories/person-session-store'
import { clearPersonHistory, personHasPendingWork } from '../../repositories/person-history-store'
import { personUpdated } from '../../repositories/person-updates'
import { getChatRunServer } from '../../public/chat-run'
import { effectivePersonSettings, personUser, personModelSelection, validatePersonSelection, PERSON_REASONING_EFFORTS } from './catalog'
import { ensurePersonSession, personChatBusy } from './chat-agent'
import { stopPersonSessionTasks } from './tasks'
import { stopPersonSessionFlows } from './stage-flows'
import { DEFAULT_PERSON_BOT_TYPE, personBot } from '../../../../../../shared/person-bots'
import { personDb, personSettings, personTransaction } from '../../repositories/person-store'

export function personConversations(userId: number, query = '', offset = 0) {
  personUser(userId)
  const sessions = listPersonSessions(userId, query.slice(0, 200), offset, 51)
  return { sessions: sessions.slice(0, 50).map(session => {
    if (!session.matched_message_id) return session
    // Sanitize the complete source, never a substring that may start inside thinking.
    const source = getSessionContextMessage(session.id, Number(session.matched_message_id))
    const content = source ? personDisplayMessages(session.id, [source])[0].content : ''
    const index = content.toLowerCase().indexOf(query.toLowerCase())
    return { ...session, matched_message_id: index >= 0 ? session.matched_message_id : null,
      snippet: index >= 0 ? content.slice(Math.max(0, index - 80), index + 160) : null }
  }), next_offset: sessions.length > 50 ? offset + 50 : null, projects: listPersonProjects(userId), project_delete_mode: 'cascade' }
}

export async function createPersonConversation(userId: number, title: unknown, input: Record<string, unknown> = {}) {
  personUser(userId)
  const name = personText(title, 'conversation name', 100)
  const checkProjectAndName = () => {
    const project = selectedPersonProject(userId, input.project_id)
    assertPersonBotNameAvailable(userId, project?.id ?? null, name)
    return project
  }
  checkProjectAndName()
  const bot = personBot(input.bot_type ?? DEFAULT_PERSON_BOT_TYPE)
  if (!bot) throw personError('Unknown bot type')
  const stored = personSettings(userId)
  const initial = { ...stored.settings }
  const checkRevision = () => {
    if (input.expected_revision !== undefined && personSettings(userId).revision !== personRevision(input.expected_revision)) throw personError('Settings changed; reload and retry', 409)
  }
  checkRevision()
  if (input.model !== undefined) {
    if (!input.model || typeof input.model !== 'object' || Array.isArray(input.model)) throw personError('Invalid model')
    initial.model = await personModelSelection(userId, input.model as Record<string, unknown>)
    await validatePersonSelection(userId, initial.model)
  }
  if (input.reasoning_effort !== undefined) {
    if (typeof input.reasoning_effort !== 'string' || (input.reasoning_effort !== '' && !PERSON_REASONING_EFFORTS.includes(input.reasoning_effort as any))) throw personError('Invalid reasoning effort')
    initial.reasoningEffort = input.reasoning_effort
  }
  let defaultAgentId: string | null = null
  if (input.default_agent_id !== undefined && input.default_agent_id !== null && input.default_agent_id !== '') {
    const agentId = personText(input.default_agent_id, 'default_agent_id', 100)
    if (!stored.settings.agents.some(agent => agent.id === agentId)) throw personError('Execution agent not found', 404)
    defaultAgentId = agentId
  }
  const { settings, reasoning_efforts } = await effectivePersonSettings(userId, { ...stored, settings: initial })
  if (input.reasoning_effort && !reasoning_efforts.includes(input.reasoning_effort as any)) throw personError('Model does not support this reasoning effort')
  personUser(userId)
  checkRevision()
  checkProjectAndName()
  const id = personSessionId()
  const workspace = personCreationWorkspace(input.workspace, settings.model?.profile || 'default', id)
  const project = personTransaction(() => {
    // Recheck after model resolution and workspace allocation under the insertion lock.
    const target = checkProjectAndName()
    checkRevision()
    if (defaultAgentId && !personSettings(userId).settings.agents.some(agent => agent.id === defaultAgentId)) throw personError('Execution agent not found', 404)
    requireExistingWorkspaceDirectory(workspace)
    createSession({ id, user_id: userId, studio_user_id: userId, title: name, bot_type: bot.type, project_id: target?.id ?? null,
      source: 'builtin_agent', agent: 'ekko-agent', agent_preset: 'person', agent_mode: 'scoped',
      profile: settings.model?.profile || 'default', workspace, push_enabled: false })
    personDb().prepare('INSERT INTO person_conversation_settings VALUES (?,?,?)')
      .run(id, userId, JSON.stringify({ model: initial.model, reasoningEffort: settings.reasoningEffort, workspace, defaultAgentId }))
    return target
  })
  personUpdated(userId)
  return { ...(await ensurePersonSession(userId, id)).session, project_name: project?.name ?? null }
}

export function renamePersonConversation(userId: number, sessionId: string, title: unknown) {
  personUser(userId)
  const name = personText(title, 'conversation name', 100)
  personTransaction(() => {
    const session = requirePersonSession(userId, sessionId)
    assertPersonBotNameAvailable(userId, session.project_id ?? null, name, sessionId)
    if (!renameSession(sessionId, name)) throw personError('Failed to rename session', 500)
  })
  personUpdated(userId)
  return { ok: true }
}

export function movePersonConversation(userId: number, sessionId: string, input: Record<string, unknown>) {
  personUser(userId)
  for (const key of ['project_id', 'expected_project_id']) {
    const value = input[key]
    if (value !== null && (typeof value !== 'string' || !value.trim())) {
      throw personError(`Expected ${key} to be a project ID or null`)
    }
  }
  return personTransaction(() => {
    const session = requirePersonSession(userId, sessionId)
    const project = selectedPersonProject(userId, input.project_id)
    const result = { id: sessionId, project_id: project?.id ?? null, project_name: project?.name ?? null }
    const current = session.project_id ?? null
    if (current === result.project_id) return result
    if (current !== input.expected_project_id) throw personError('Bot project changed; reopen the project picker', 409)
    const db = personDb()
    if (personChatBusy(userId, sessionId) || personHasPendingWork(userId, sessionId) || hasProjectCollaboration(userId, sessionId)) {
      throw personError('Finish or stop active Bot work before moving projects', 409)
    }
    if (session.title) assertPersonBotNameAvailable(userId, result.project_id, session.title)
    // Context indexes and in-flight history snapshots are keyed by history revision.
    db.prepare('UPDATE sessions SET project_id=?, history_revision=history_revision+1 WHERE id=?').run(result.project_id, sessionId)
    personUpdated(userId)
    return result
  })
}

export async function deletePersonConversation(userId: number, sessionId: string, expectedRevision: unknown) {
  personUser(userId)
  const session = requirePersonSession(userId, sessionId)
  const revision = personRevision(expectedRevision)
  if (session.history_revision !== revision) throw Object.assign(new Error('Conversation changed; reload and retry'), { status: 409 })
  const release = beginPersonSessionDeletion(userId, sessionId)
  try {
    await stopPersonSessionFlows(userId,sessionId)
    const server = getChatRunServer()
    await server?.abortSession?.(sessionId, 'Person conversation deleted', { waitForTermination: true })
    await stopPersonSessionTasks(userId, sessionId)
    personUser(userId)
    const result = clearPersonHistory(userId, sessionId, revision, true)
    for (const id of result.sessionIds) await server?.disposeSession?.(id)
    personUpdated(userId)
    return { deleted: true, session_id: sessionId }
  } finally { release() }
}
