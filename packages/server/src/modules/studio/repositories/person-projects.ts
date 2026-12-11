import { randomUUID } from 'node:crypto'
import { personDb } from './person-store'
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

export function selectedPersonProject(userId: number, value: unknown): PersonProject | null {
  if (value == null || value === '') return null
  const id = personText(value, 'project_id', 100)
  const project = personDb().prepare('SELECT id,name FROM person_projects WHERE owner_user_id=? AND id=?').get(userId, id)
  if (!project) throw personError('Project not found', 404)
  return { id: String(project.id), name: String(project.name) }
}
