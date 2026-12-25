import type { DatabaseSync } from 'node:sqlite'

export interface TaskRow {
  id: string
  senderId: string
  senderName: string
  timestamp: number
  role: string
  content: string
  tool_name?: string | null
  tool_calls?: unknown[] | null
  finish_reason?: string | null
}

export function groupTaskId(db: DatabaseSync, room: string, message: string) {
  return String(
    db.prepare('SELECT taskId FROM gc_task_links WHERE roomId=? AND messageId=?').get(room, message)?.taskId || '',
  )
}

/** Always called in the message savepoint. An existing message can never be retargeted. */
export function linkGroupMessage(db: DatabaseSync, room: string, message: string, root: string) {
  if (!root) return
  const anchor = db
    .prepare(
      "SELECT 1 FROM gc_messages WHERE roomId=? AND id=? AND role='user' AND COALESCE(senderType,'')!='agent'",
    )
    .get(room, root)
  if (!anchor) throw new Error('Task source message unavailable')
  const insert = db.prepare(`INSERT OR IGNORE INTO gc_task_links(messageId,roomId,taskId)
    SELECT id,roomId,? FROM gc_messages WHERE roomId=? AND id=?`)
  for (const id of new Set([root, message])) {
    insert.run(root, room, id)
    if (groupTaskId(db, room, id) !== root) throw new Error('Task identity changed')
  }
}

export interface RoomTask {
  id: string
  title: string
  senderId: string
  updated: number
  lastAgent: string | null
  turns: number
  recentReply?: string
  lastRequester?: string
}

export function roomTasks(db: DatabaseSync, room: string, offset = 0, forMatching = false): RoomTask[] {
  return db
    .prepare(
      `
    WITH recent AS (
      SELECT l.taskId, MAX(l.rowid) AS last, MAX(m.timestamp) AS updated, COUNT(*) AS turns
      FROM gc_task_links l JOIN gc_messages m ON m.id=l.messageId AND m.roomId=l.roomId
      WHERE l.roomId=? AND m.role IN ('user','assistant') AND coalesce(m.tool_calls,'[]') IN ('','[]')
      GROUP BY l.taskId ORDER BY last DESC LIMIT 100 OFFSET ?
    )
    SELECT root.id,substr(CASE WHEN substr(root.content,1,1)='[' AND json_valid(root.content)
      THEN coalesce(json_extract(root.content,'$[0].text'),json_extract(root.content,'$[0].name'),'')
      ELSE root.content END,1,400) AS title, root.senderId, r.updated, r.turns,
      ${
        forMatching
          ? `(SELECT substr(a.content,1,300) FROM gc_task_links b JOIN gc_messages a ON a.id=b.messageId
       WHERE b.roomId=root.roomId AND b.taskId=root.id AND a.role='assistant' AND coalesce(a.tool_calls,'[]') IN ('','[]')
       AND coalesce(a.finish_reason,'') NOT IN ('streaming','tool_calls','error') ORDER BY b.rowid DESC LIMIT 1) AS recentReply,
      (SELECT m.senderId FROM gc_task_links l JOIN gc_messages m ON m.id=l.messageId
       WHERE l.roomId=root.roomId AND l.taskId=root.id AND m.role='user' ORDER BY l.rowid DESC LIMIT 1) AS lastRequester,`
          : ''
      }
      (SELECT a.senderName FROM gc_task_links b JOIN gc_messages a ON a.id=b.messageId
       WHERE b.roomId=root.roomId AND b.taskId=root.id AND a.role='assistant' AND coalesce(a.tool_calls,'[]') IN ('','[]')
       ORDER BY b.rowid DESC LIMIT 1) AS lastAgent
    FROM recent r JOIN gc_messages root ON root.id=r.taskId AND root.roomId=? ORDER BY r.last DESC
  `,
    )
    .all(room, offset, room) as unknown as RoomTask[]
}

// Fetch decisions and artifacts from the source messages. Never copy hidden reasoning
// or resurrect deleted messages. Ranking older hits is independent of the chat window.
export function taskHistory(db: DatabaseSync, room: string, task: string, current: string, includeTools: boolean) {
  const rows = db
    .prepare(
      `SELECT m.id,m.senderId,m.senderName,m.role,m.timestamp,m.finish_reason,m.tool_name,
    CASE WHEN length(m.content)>6000 THEN substr(m.content,1,3600)||' … '||substr(m.content,-2300)
         ELSE m.content END AS content
    FROM gc_task_links l JOIN gc_messages m ON m.roomId=l.roomId AND m.id=l.messageId
    WHERE l.roomId=? AND l.taskId=? AND m.id!=? AND coalesce(m.tool_calls,'[]') IN ('','[]')
      AND (m.role!='user' OR l.rowid < (SELECT rowid FROM gc_task_links WHERE roomId=l.roomId AND messageId=?))
      AND (m.role IN ('user','assistant') OR (m.role='tool' AND ? AND m.tool_name NOT IN ('run_usage','task_plan','workspace_diff')))
      AND coalesce(m.finish_reason,'') NOT IN ('streaming','tool_calls')
      AND (m.role!='assistant' OR coalesce(m.finish_reason,'')!='error')
    ORDER BY (m.id=l.taskId) DESC,l.rowid DESC LIMIT 160`,
    )
    .all(room, task, current, current, Number(includeTools))
  return rows as unknown as TaskRow[]
}

export function taskFiles(db: DatabaseSync, room: string, task: string) {
  return db
    .prepare(
      `SELECT DISTINCT f.path, f.change_type
    FROM gc_task_links l JOIN gc_messages m ON m.id=l.messageId AND m.roomId=l.roomId
    JOIN workspace_run_changes c ON c.message_id=m.id AND c.room_id=m.roomId
    JOIN workspace_run_change_files f ON f.change_id=c.change_id
    WHERE l.roomId=? AND l.taskId=? AND m.tool_name='workspace_diff'
    ORDER BY l.rowid DESC LIMIT 24`,
    )
    .all(room, task)
}
