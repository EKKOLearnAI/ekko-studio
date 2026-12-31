import type { DatabaseSync } from 'node:sqlite'

const initialized = new WeakSet<DatabaseSync>()

export function initSessionReplayTables(db: DatabaseSync) {
  if (initialized.has(db)) return
  db.exec(`CREATE TABLE IF NOT EXISTS session_replay_runs (
    session_id TEXT NOT NULL,
    run_marker TEXT NOT NULL,
    status TEXT NOT NULL,
    user_role TEXT,
    user_content TEXT,
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    PRIMARY KEY (session_id, run_marker)
  );
  CREATE INDEX IF NOT EXISTS idx_session_replay_runs_latest
    ON session_replay_runs(session_id, status, completed_at);
  CREATE TABLE IF NOT EXISTS session_replay_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    run_marker TEXT NOT NULL,
    seq INTEGER NOT NULL,
    t_offset_ms INTEGER NOT NULL,
    event TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_replay_events_run
    ON session_replay_events(session_id, run_marker, seq);`)
  initialized.add(db)
}
