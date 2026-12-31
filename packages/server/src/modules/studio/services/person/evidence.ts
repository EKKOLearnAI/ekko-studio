import { recordedPersonAgent } from '../../../../../../shared/person-task-agent'
import { personDb, listPersonTasks } from '../../repositories/person-store'
import { asksAboutPriorWork, taskMatches } from '../task-relevance'

/** The caller checks the execution owner, task and project. Offsets count SQLite Unicode characters. */
export function eventEvidence(userId: number, execution: string, args: Record<string, unknown>) {
  const id = Number(args.event_id || 0)
  const after = Number(args.after || 0)
  const offset = id ? Number(args.offset || 0) : 0
  const query = id
    ? ''
    : String(args.search || '')
        .trim()
        .slice(0, 200)
  const size = id ? 6000 : 1200
  const rows = personDb()
    .prepare(
      `
    WITH matches AS (
      SELECT id,execution_id,kind,created_at,payload,
        CASE WHEN ?='' THEN ? ELSE max(0,instr(lower(payload),lower(?))-201) END AS start
      FROM person_events WHERE owner_user_id=? AND execution_id=?
        AND ${id ? 'id=?' : "id>? AND (?='' OR instr(lower(kind),lower(?)) OR instr(lower(payload),lower(?)))"}
      ORDER BY id LIMIT 8
    )
    SELECT id,execution_id,kind,created_at,start AS offset,length(payload) AS total,
      substr(payload,start+1,?) AS payload FROM matches ORDER BY id
  `,
    )
    .all(query, offset, query, userId, execution, ...(id ? [id] : [after, query, query, query]), size)
  return rows.map((row) => ({
    ...row,
    next_offset: Number(row.offset) + size < Number(row.total) ? Number(row.offset) + size : null,
  }))
}

// Keep older runs reachable without loading their entire (possibly multi-MB) outputs.
const manualPreview = `(SELECT substr((SELECT group_concat(coalesce(json_extract(value,'$.text'),json_extract(value,'$.name')),' ')
    FROM json_each(v.payload,'$.input')),1,400) FROM person_events v
  WHERE v.owner_user_id=person_executions.owner_user_id AND v.execution_id=person_executions.id
    AND v.kind='user.followup' ORDER BY v.id DESC LIMIT 1) AS manual_input`

function executionRecord(row: Record<string, unknown> = {}) {
  const { selection_json, ...record } = row
  return { ...record, execution_agent: recordedPersonAgent(selection_json) }
}

export function taskRunPage(userId: number, taskId: string, offset: number) {
  const runs = personDb()
    .prepare(
      `SELECT id,state,requirements_revision,selection_json,created_at,${manualPreview},
      substr(output,1,500) AS output_preview, length(output) AS output_length
    FROM person_executions WHERE owner_user_id=? AND task_id=? AND insertion_phase!='injected'
    ORDER BY created_at DESC,rowid DESC LIMIT 6 OFFSET ?`,
    )
    .all(userId, taskId, offset)
  return { executions: runs.slice(0, 5).map(executionRecord), next_execution_offset: runs.length > 5 ? offset + 5 : null }
}

export function executionDigest(userId: number, executionId: string) {
  const db = personDb()
  // Project from the live record. Retraction, redirection and history clearing need no second cache.
  const result = db
    .prepare(
      `SELECT id,state,requirements_revision,selection_json,${manualPreview},substr(output,1,210) AS result,
      CASE WHEN length(output)>210 THEN substr(output,max(211,length(output)-209)) END AS ending,
      length(output) AS output_length,substr(error,1,180) AS error
    FROM person_executions WHERE owner_user_id=? AND id=?`,
    )
    .get(userId, executionId)
  const events = db
    .prepare(
      `SELECT id,kind,CASE WHEN length(payload)>280 THEN substr(payload,1,120)||' … '||substr(payload,-160)
      ELSE payload END AS excerpt
    FROM person_events WHERE owner_user_id=? AND execution_id=?
    AND kind IN ('tool.completed','tool.failed','tool.result','run.failed','answer.delivered','workspace.diff')
    ORDER BY id DESC LIMIT 3`,
    )
    .all(userId, executionId)
  const actions = db
    .prepare(
      `SELECT kind,substr(coalesce(
      json_extract(payload,'$.tool_name'),json_extract(payload,'$.name'),json_extract(payload,'$.tool'),''),1,80) AS tool,
      count(*) AS count FROM person_events WHERE owner_user_id=? AND execution_id=?
      AND kind IN ('tool.completed','tool.failed') AND json_valid(payload)
      GROUP BY kind,tool ORDER BY kind DESC,count DESC LIMIT 8`,
    )
    .all(userId, executionId)
  // The live runtime reports changed files separately from tool output.
  const files = db
    .prepare(
      `SELECT e.id AS event_id,substr(json_extract(f.value,'$.path'),1,240) AS path,
      json_extract(f.value,'$.change_type') AS change_type
    FROM person_events e, json_each(CASE WHEN json_valid(e.payload) THEN e.payload END, '$.change.files') f
    WHERE e.owner_user_id=? AND e.execution_id=? AND e.kind='workspace.diff.completed'
      AND f.type='object' ORDER BY e.id DESC LIMIT 8`,
    )
    .all(userId, executionId)
  return { ...executionRecord(result), actions, files, evidence: events.reverse() }
}

// Follow-ups can introduce a new subject without changing the original title.
function matchTaskBriefs(userId: number, query: string, tasks: ReturnType<typeof listPersonTasks>) {
  const ids = tasks.map(task => task.execution_id).filter((id): id is string => !!id)
  const inputs = new Map<string, string>()
  if (ids.length) {
    const rows = personDb().prepare(`SELECT id,${manualPreview} FROM person_executions
      WHERE owner_user_id=? AND id IN (SELECT value FROM json_each(?))`).all(userId, JSON.stringify(ids))
    for (const row of rows) if (row.manual_input) inputs.set(String(row.id), String(row.manual_input))
  }
  return taskMatches(query, tasks, task => [task.title, inputs.get(task.execution_id || ''), task.summary.slice(0,300)].join(' '))
}

export function focusedTask(userId: number, sessionId: string, query: string) {
  const tasks = listPersonTasks(userId, '', 0, { sessionId, limit: 40 })
  // Rank the short title independently. A long description should not dilute
  // an exact topic name, and a title tie can still be resolved by the brief.
  const titles = taskMatches(query, tasks, (t) => t.title)
  const first = titles[0]
  const [match, other] =
    first && first.score !== titles[1]?.score && (first.score > 1 || first.overlap >= 0.5)
      ? titles
      : matchTaskBriefs(userId, query, tasks)
  const task =
    match && match.score !== other?.score && (match.score > 1 || match.overlap >= 0.5)
      ? match.item
      : !match && asksAboutPriorWork(query)
        ? tasks[0]
        : undefined
  if (!task?.execution_id) return
  return {
    task_id: task.id,
    title: task.title.slice(0, 120),
    manual_control: task.manual_control || 0,
    status: task.status,
    execution_id: task.execution_id,
    record: executionDigest(userId, task.execution_id),
  }
}
