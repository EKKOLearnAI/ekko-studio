import { createPersonProject, hasProjectCollaboration, listPersonProjects, renamePersonProject } from '../../repositories/person-projects'
import { deletePersonProjectMemory, personMemories } from './memory'
import { readPersonSession, personChatBusy } from './chat-agent'
import { personError, personRevision, personText } from '../../contracts/person'
import { personDb, personSettings, personTransaction, savePersonSettings,
  listPersonTasks, listPersonSchedules, personInteractions } from '../../repositories/person-store'
import { personUpdated } from '../../repositories/person-updates'
import { effectivePersonSettings, personModelSelection, personUser, validatePersonSelection, PERSON_REASONING_EFFORTS } from './catalog'
import { validatePersonAgents } from './agents'
import { isAbsolute } from 'node:path'
import { normalizeDirectoryTarget, requireExistingWorkspaceDirectory } from '../workspace/directory'
import { personHasPendingWork } from '../../repositories/person-history-store'
import { personConversationFlows } from './flow-conversation'
import { personBackgroundTaskCount } from '../../repositories/person-presence-store'
import { assertPersonBotNamesAvailable, projectPersonSessions } from '../../repositories/person-session-store'

export function addPersonProject(userId: number, name: unknown) {
  personUser(userId)
  const project = createPersonProject(userId, name)
  personUpdated(userId)
  return project
}

export function updatePersonProject(userId: number, projectId: unknown, name: unknown) {
  personUser(userId)
  const project = renamePersonProject(userId, projectId, name)
  personUpdated(userId)
  return project
}

export function deletePersonProject(userId: number, projectId: unknown) {
  personUser(userId)
  const id = personText(projectId, 'project_id', 100)
  const result = personTransaction(() => {
    const db = personDb()
    const project = db.prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? AND id=?').get(userId, id)
    if (!project) throw personError('Project not found', 404)
    const sessions = projectPersonSessions(userId, id)
    for (const session of sessions) {
      if (personChatBusy(userId, session.id) || personHasPendingWork(userId, session.id) || hasProjectCollaboration(userId, session.id)) {
        throw personError('Finish or stop active Bot work before deleting this project', 409)
      }
    }
    assertPersonBotNamesAvailable(userId, null, sessions.map(session => session.title))
    db.prepare("UPDATE sessions SET project_id=NULL, history_revision=history_revision+1 WHERE CAST(studio_user_id AS TEXT)=? AND id LIKE 'person-main-%' AND project_id=?")
      .run(String(userId), id)
    db.prepare('DELETE FROM person_projects WHERE owner_user_id=? AND id=?').run(userId, id)
    return { deleted: true, id, moved_count: sessions.length }
  })
  deletePersonProjectMemory(userId, id)
  personUpdated(userId)
  return result
}

export async function personSnapshot(userId: number, sessionId = '', options: { includeFlows?: boolean } = {}) {
  personUser(userId)
  const session = sessionId ? await readPersonSession(userId, sessionId) : { ...await effectivePersonSettings(userId), session: null }
  const busy = personChatBusy(userId, sessionId || undefined)
  return { ...session, projects: listPersonProjects(userId), tasks: sessionId ? listPersonTasks(userId, '', 0, { sessionId, limit: 100 }) : [],
    active_tasks: sessionId ? listPersonTasks(userId, '', 0, { sessionId, limit: 100, activeOnly: true }) : [],
    active_agent_task_count: sessionId ? personBackgroundTaskCount(userId, sessionId) : 0, memories: await personMemories(userId, sessionId || undefined),
    ...(options.includeFlows === false ? {} : sessionId ? personConversationFlows(userId,sessionId) : { flows:[],active_flow_count:0,active_flows:[] }),
    schedules: listPersonSchedules(userId, '', session.session?.project_id ?? null), interactions: personInteractions(userId, session.session?.project_id ?? null), busy,
    history_revision: session.session?.history_revision ?? 0, can_clear: !!session.session && !busy && !personHasPendingWork(userId, sessionId) }
}
export async function configurePerson(userId: number, input: Record<string, unknown>) {
  const sessionId = input.session_id === undefined ? undefined : personText(input.session_id, 'session_id', 100)
  if (!sessionId && ['model', 'reasoning_effort', 'use_global_default', 'workspace', 'default_agent_id'].some(key => input[key] !== undefined))
    throw personError('session_id is required for Bot settings')
  const sharedChange = ['timezone', 'agents', 'compressionThreshold', 'maxSteps', 'maxConcurrentTasks', 'taskTimeoutMinutes'].some(key => input[key] !== undefined)
  const busySession = sharedChange ? undefined : sessionId
  const old = personSettings(userId, sessionId)
  if (personChatBusy(userId, busySession)) throw personError('Wait for the current reply before changing settings', 409)
  if (input.contextTokens !== undefined) throw personError('Context capacity follows the selected model; set compressionThreshold instead')
  const settings = { ...old.settings }
  if (input.workspace !== undefined) {
    if (typeof input.workspace !== 'string' || input.workspace.length > 4000) throw personError('Invalid workspace')
    settings.workspace = normalizeDirectoryTarget(input.workspace.trim())
    if (settings.workspace && !isAbsolute(settings.workspace)) throw personError('Workspace must be an absolute path')
    settings.workspace = requireExistingWorkspaceDirectory(settings.workspace)
  }
  if (input.model && typeof input.model === 'object' && !Array.isArray(input.model)) {
    settings.model = await personModelSelection(userId, input.model as Record<string, unknown>)
    await validatePersonSelection(userId, settings.model)
  }
  if (input.use_global_default === true) settings.model = null
  if (input.reasoning_effort !== undefined) {
    if (typeof input.reasoning_effort !== 'string' || (input.reasoning_effort !== '' && !PERSON_REASONING_EFFORTS.includes(input.reasoning_effort as any))) throw personError('Invalid reasoning effort')
    settings.reasoningEffort = input.reasoning_effort
  }
  const effective = await effectivePersonSettings(userId, { ...old, settings })
  if (input.reasoning_effort && !effective.reasoning_efforts.includes(input.reasoning_effort as any)) throw personError('Model does not support this reasoning effort')
  settings.reasoningEffort = effective.settings.reasoningEffort
  if (input.timezone !== undefined) { settings.timezone = personText(input.timezone, 'timezone', 100); new Intl.DateTimeFormat('en-US', { timeZone: settings.timezone }) }
  if (input.agents !== undefined) settings.agents = await validatePersonAgents(userId, input.agents, old.settings.agents)
  if (input.default_agent_id !== undefined) {
    if (input.default_agent_id === null || input.default_agent_id === '') {
      settings.defaultAgentId = null
    } else {
      const agentId = personText(input.default_agent_id, 'default_agent_id', 100)
      if (!settings.agents.some(agent => agent.id === agentId)) throw personError('Execution agent not found', 404)
      settings.defaultAgentId = agentId
    }
  } else if (settings.defaultAgentId && !settings.agents.some(agent => agent.id === settings.defaultAgentId)) {
    settings.defaultAgentId = null
  }
  if (input.compressionThreshold !== undefined) {
    const value = input.compressionThreshold
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0.05 || value > 0.95)) throw personError('Invalid compressionThreshold')
    settings.compressionThreshold = value as number | null
  }
  for (const [key, min, max] of [['maxSteps', 2, 30], ['maxConcurrentTasks', 1, 12]] as const) {
    if (input[key] !== undefined) {
      const value = input[key]
      if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw personError(`Invalid ${key}`)
      settings[key] = Number(value)
    }
  }
  if (input.taskTimeoutMinutes !== undefined) {
    const value = input.taskTimeoutMinutes
    // Node timers overflow above 2^31-1 ms; -1 deliberately omits the timer.
    if (!Number.isSafeInteger(value) || (value !== -1 && (Number(value) < 1 || Number(value) > 35_791))) throw personError('Invalid taskTimeoutMinutes: use -1 or 1–35791 minutes')
    settings.taskTimeoutMinutes = Number(value)
  }
  if (personChatBusy(userId, busySession)) throw personError('Wait for the current reply before changing settings', 409)
  const workspace = input.workspace !== undefined ? requireExistingWorkspaceDirectory(settings.workspace) : undefined
  return effectivePersonSettings(userId, savePersonSettings(userId, settings, personRevision(input.expected_revision), workspace, sessionId))
}
// Service facade for the thin HTTP controller.
export { withPersonTaskReturns } from '../../repositories/person-return-store'
export { listPersonTasks, taskPersonExecutions, personEvents } from '../../repositories/person-store'

export { requirePersonSession } from '../../repositories/person-session-store'

export { getPersonFlow, listPersonFlows } from '../../repositories/person-stage-store'
