import type { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Take one consistent, private SQLite snapshot (including WAL pages) before upgrading populated rooms. */
export function backupBeforeGroupTasks(db: DatabaseSync) {
  const file = String(db.prepare('PRAGMA database_list').get()?.file || '')
  if (
    !file ||
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gc_task_links'").get() ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gc_messages'").get() ||
    !db.prepare('SELECT 1 FROM gc_messages LIMIT 1').get()
  )
    return
  const parent = join(dirname(file), 'backups')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const path = join(mkdtempSync(join(parent, 'before-group-tasks-')), 'studio.db')
  db.prepare('VACUUM INTO ?').run(path)
  return path
}

/** No migration of message bodies, attachments, membership or prior room summaries. */
export function initGroupTasks(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gc_task_links(
      messageId TEXT PRIMARY KEY, roomId TEXT NOT NULL, taskId TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gc_task_room ON gc_task_links(roomId,taskId);
    CREATE TABLE IF NOT EXISTS gc_task_sessions(
      scope TEXT PRIMARY KEY, roomId TEXT NOT NULL, taskId TEXT NOT NULL,
      agentSession TEXT NOT NULL, nativeSession TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gc_task_session_room ON gc_task_sessions(roomId,taskId);
    -- Keep only the room and request identifier. A delayed retry must not restore
    -- a retracted or deleted request, even after all its original rows are gone.
    CREATE TABLE IF NOT EXISTS gc_removed_inputs(
      roomId TEXT NOT NULL, messageId TEXT NOT NULL, PRIMARY KEY(roomId,messageId)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS gc_retire_input AFTER DELETE ON gc_messages
    WHEN OLD.role='user' AND coalesce(OLD.senderType,'')!='agent' BEGIN
      INSERT OR IGNORE INTO gc_removed_inputs(roomId,messageId) VALUES (OLD.roomId,OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS gc_forget_removed_inputs AFTER DELETE ON gc_rooms BEGIN
      DELETE FROM gc_removed_inputs WHERE roomId=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS gc_task_forget AFTER DELETE ON gc_messages BEGIN
      DELETE FROM gc_task_sessions WHERE roomId=OLD.roomId AND taskId IN
         (SELECT taskId FROM gc_task_links WHERE messageId=OLD.id AND roomId=OLD.roomId);
      DELETE FROM gc_task_links WHERE roomId=OLD.roomId AND (messageId=OLD.id OR taskId=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS gc_task_room_forget AFTER DELETE ON gc_rooms BEGIN
      DELETE FROM gc_task_sessions WHERE roomId=OLD.id;
      DELETE FROM gc_task_links WHERE roomId=OLD.id;
    END;
  `)
}
