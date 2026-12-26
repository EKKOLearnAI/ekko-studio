"""The end-of-turn sync counts a session's messages without loading every row (#4135)."""
import importlib
from pathlib import Path
import sqlite3
import sys
import threading
import types
import unittest

BRIDGE_DIR = Path(__file__).resolve().parents[2] / "packages/server/src/modules/hermes/services/bridge/python"
sys.path.insert(0, str(BRIDGE_DIR))
bridge = importlib.import_module("bridge_pool")


class _Holder:
    def __init__(self, db):
        self.db = db

    def get_for_profile(self, profile):
        return self.db


class _NoLoadMixin:
    def get_messages(self, session_id):
        raise AssertionError("get_messages() loads every row and must not be used for a count")


class _StoreBackedDb(_NoLoadMixin):
    """Hermes 1.x: hermes_state.SessionDB forwards to a store handle."""

    def __init__(self, ids):
        self._lock = threading.Lock()
        self.asked = []
        self._store = types.SimpleNamespace(messages=types.SimpleNamespace(active_message_ids=self._ids))
        self._rows = ids

    def _ids(self, session_id):
        self.asked.append(session_id)
        return tuple(self._rows.get(session_id, ()))


class _SqliteDb(_NoLoadMixin):
    """An older SessionDB that holds its own SQLite connection."""

    def __init__(self):
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(":memory:")
        self._conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, content TEXT, active INTEGER)")

    def add(self, session_id, active=1):
        self._conn.execute("INSERT INTO messages (session_id, content, active) VALUES (?, 'x', ?)", (session_id, active))


class _LoadOnlyDb:
    def __init__(self, rows):
        self.rows = rows

    def get_messages(self, session_id):
        return list(self.rows)


class MessageCountTests(unittest.TestCase):
    def count(self, db, session_id="session-1"):
        pool = bridge.AgentPool()
        pool._db = _Holder(db)
        return pool._session_db_message_count(session_id, None)

    def test_store_backed_db_counts_active_ids_without_loading_rows(self):
        db = _StoreBackedDb({"session-1": [1, 2, 5], "other": [3]})
        self.assertEqual(self.count(db), 3)
        self.assertEqual(db.asked, ["session-1"])

    def test_sqlite_db_counts_only_this_sessions_active_rows(self):
        db = _SqliteDb()
        for _ in range(4):
            db.add("session-1")
        db.add("session-1", active=0)
        db.add("other")
        self.assertEqual(self.count(db), 4)

    def test_count_matches_get_messages_for_the_same_rows(self):
        db = _SqliteDb()
        for active in (1, 1, 0, 1):
            db.add("session-1", active=active)
        loaded = db._conn.execute("SELECT * FROM messages WHERE session_id = ? AND active = 1", ("session-1",)).fetchall()
        self.assertEqual(self.count(db), len(loaded))

    def test_db_without_a_cheap_count_still_loads_the_rows(self):
        self.assertEqual(self.count(_LoadOnlyDb([{"role": "user"}, {"role": "assistant"}])), 2)

    def test_a_failing_count_reports_no_count_instead_of_loading(self):
        db = _StoreBackedDb({})

        def broken(session_id):
            raise RuntimeError("store closed")

        db._store.messages.active_message_ids = broken
        self.assertIsNone(self.count(db))

    def test_no_db_reports_no_count(self):
        pool = bridge.AgentPool()
        pool._db = _Holder(None)
        self.assertIsNone(pool._session_db_message_count("session-1", None))

    def test_tail_sync_appends_only_the_rows_the_agent_did_not_persist(self):
        ids = {"session-1": [1, 2]}
        db = _StoreBackedDb(ids)
        appended = []

        def append_message(**kwargs):
            appended.append(kwargs["content"])
            ids["session-1"].append(len(ids["session-1"]) + 1)

        db.append_message = append_message
        pool = bridge.AgentPool()
        pool._db = _Holder(db)
        session = bridge.AgentSession("session-1", types.SimpleNamespace())
        before = pool._session_db_message_count("session-1", None)
        # The agent itself flushed the first generated message during the turn.
        ids["session-1"].append(3)
        history = [{"role": "user", "content": "earlier"}]
        result = {"messages": history + [
            {"role": "user", "content": "now"},
            {"role": "assistant", "content": "first"},
            {"role": "assistant", "content": "second"},
        ]}
        pool._sync_result_tail_to_session_db(session, result, history, None, before)
        self.assertEqual(appended, ["second"])


if __name__ == "__main__":
    unittest.main()
