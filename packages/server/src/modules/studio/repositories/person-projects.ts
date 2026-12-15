import { randomUUID } from 'node:crypto'
import { personDb, personTransaction } from './person-store'
import { personError, personText } from '../contracts/person'

export interface PersonProject { id: string; name: string }

export function listPersonProjects(userId: number) {
  return personDb().prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? ORDER BY name,id').all(userId) as unknown as PersonProject[]
}

export function createPersonProject(userId: number, value: unknown): PersonProject {
  const name = personText(value, 'project name', 100).normalize('NFC')
  const db = personDb()
  db.prepare('INSERT INTO person_projects(id,owner_user_id,name) VALUES(?,?,?) ON CONFLICT(owner_user_id,name) DO NOTHING')
    .run(randomUUID(), userId, name)
  return db.prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? AND name=?').get(userId, name) as unknown as PersonProject
}

export function renamePersonProject(userId: number, projectId: unknown, value: unknown): PersonProject {
  const id = personText(projectId, 'project_id', 100)
  const name = personText(value, 'project name', 100).normalize('NFC')
  return personTransaction(() => {
    const db = personDb()
    const existing = db.prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? AND id=?').get(userId, id) as unknown as PersonProject | undefined
    if (!existing) throw personError('Project not found', 404)
    const conflict = db.prepare('SELECT id FROM person_projects WHERE owner_user_id=? AND name=? AND id!=?').get(userId, name, id)
    if (conflict) throw Object.assign(personError('A project with this name already exists', 409), { code: 'PERSON_PROJECT_NAME_EXISTS' })
    db.prepare('UPDATE person_projects SET name=? WHERE owner_user_id=? AND id=?').run(name, userId, id)
    return { id, name }
  })
}

export function selectedPersonProject(userId: number, value: unknown): PersonProject | null {
  if (value == null || value === '') return null
  const id = personText(value, 'project_id', 100)
  const project = personDb().prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? AND id=?').get(userId, id)
  if (!project) throw personError('Project not found', 404)
  return { id: String(project.id), name: String(project.name) }
}

/** A future handoff or designated reviewer may not have any work in its own session yet. */
export function hasProjectCollaboration(userId: number, sessionId: string): boolean {
  const db = personDb()
  const route = db.prepare(`SELECT 1 FROM session_tasks t
    WHERE t.owner_user_id=? AND t.status='open' AND json_extract(t.requirements_json,'$.flow.stopped')=0
      AND json_extract(t.requirements_json,'$.flow.completed')=0
      AND (t.session_id=? OR EXISTS (SELECT 1 FROM json_each(t.requirements_json,'$.flow.steps') step
        WHERE json_extract(step.value,'$.session_id')=? AND step.key>=json_extract(t.requirements_json,'$.flow.index')))
    LIMIT 1`).get(userId, sessionId, sessionId)
  if (route) return true
  return !!db.prepare(`SELECT 1 FROM person_acceptance a JOIN session_tasks t ON t.id=a.task_id
    WHERE t.owner_user_id=? AND (t.session_id=? OR json_extract(a.snapshot_json,'$.requirements.acceptance.reviewer_session_id')=?)
      AND a.execution_id=(SELECT id FROM person_executions WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1)
      AND ((t.status='open' AND a.state NOT IN ('passed','failed','blocked','interrupted'))
        OR EXISTS (SELECT 1 FROM person_deliveries d WHERE d.execution_id=a.execution_id AND d.state IN ('pending','queued')))
    LIMIT 1`).get(userId, sessionId, sessionId)
}
