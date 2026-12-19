"""Hermes title API regression tests, adapted from PR #3467 (oiloveio)."""
import contextlib
from enum import Enum
import importlib
import io
import json
from pathlib import Path
import sys
import threading
import types
import unittest
from unittest.mock import patch

BRIDGE_DIR = Path(__file__).resolve().parents[2] / "packages/server/src/modules/hermes/services/bridge/python"
sys.path.insert(0, str(BRIDGE_DIR))
bridge = importlib.import_module("bridge_pool")


class FakeTitleSource(Enum):
    DERIVED = "derived"
    LLM = "llm"
    USER = "user"


class ShimPersistenceHarness:
    """Fake Hermes v0.23+ persistence.sessions repository and SessionDB compatibility shim."""

    RANK = {"derived": 0, "llm": 1, "user": 2}

    def __init__(self):
        self.rows = {}
        self.auto_writes = []
        self.user_writes = []
        self.scope = types.SimpleNamespace(profile_dir="/tmp/hermes-profile")
        self.sessions = types.SimpleNamespace(
            set_auto_title=self._set_auto_title,
            set_title=self._set_title,
            get_title=self._get_title,
            get_title_source=self._get_title_source,
            next_title_in_lineage=lambda base: f"{base} #2",
        )
        self.persistence = types.SimpleNamespace(
            scope=self.scope,
            read_only=False,
            sessions=self.sessions,
        )
        # Hermes v0.23+ SessionDB shim exposes set_session_title / get_session without set_auto_title.
        self.shim_db = types.SimpleNamespace(
            set_session_title=self._shim_set_session_title,
            get_session=self._shim_get_session,
        )

    def _set_auto_title(self, session_id, title, *, source):
        source_val = getattr(source, "value", source)
        if source_val == "user":
            raise ValueError("TitleSource.USER is not allowed in set_auto_title")
        current = self.rows.get(session_id)
        if current is not None and self.RANK[current[1]] >= self.RANK[source_val]:
            return False
        self.rows[session_id] = (title, source_val)
        self.auto_writes.append((session_id, title, source))
        return True

    def _set_title(self, session_id, title):
        self.rows[session_id] = (title, "user")
        self.user_writes.append((session_id, title))
        return True

    def _get_title(self, session_id):
        row = self.rows.get(session_id)
        return row[0] if row else None

    def _get_title_source(self, session_id):
        row = self.rows.get(session_id)
        return FakeTitleSource(row[1]) if row else None

    def _shim_set_session_title(self, session_id, title):
        return self._set_title(session_id, title)

    def _shim_get_session(self, session_id):
        row = self.rows.get(session_id)
        if row is None:
            return None
        return {"id": session_id, "title": row[0], "title_source": row[1]}


def has_upgraded_like_hermes(session_db, session_id, *, persistence=None):
    """Mirror Hermes title_generator._has_upgraded_title precedence."""
    try:
        if persistence is not None:
            source = persistence.sessions.get_title_source(session_id)
            return getattr(source, "value", source) not in (None, "derived")
        source_fn = getattr(session_db, "get_session_title_source", None)
        if source_fn is not None:
            return source_fn(session_id) not in (None, "derived")
        return bool(session_db.get_session_title(session_id))
    except Exception:
        return True


def persist_title_like_hermes(session_db, session_id, candidate, *, source, persistence=None):
    """Mirror Hermes title_generator._persist_session_title fallback chain."""
    if persistence is not None:
        if persistence.sessions.set_auto_title(session_id, candidate, source=FakeTitleSource(source)):
            return candidate
        return None
    auto_fn = getattr(session_db, "set_auto_title", None)
    if auto_fn is not None:
        return candidate if auto_fn(session_id, candidate, source=source) else None
    legacy_fn = getattr(session_db, "set_auto_title_if_empty", None)
    if legacy_fn is not None:
        return candidate if legacy_fn(session_id, candidate) else None
    if session_db.set_session_title(session_id, candidate) is False:
        raise RuntimeError(f"session {session_id} not found when storing title")
    return candidate


class TitleCompatibilityTests(unittest.TestCase):
    def setUp(self):
        self.pool = bridge.AgentPool()
        self.session = bridge.AgentSession("session-1", types.SimpleNamespace(api_key="secret-provider-key"))
        self.record = bridge.RunRecord("run-1", "session-1")
        self.pool._sessions["session-1"] = self.session
        self.db = object()
        self.history = [{"role": "user", "content": "中文问题"}, {"role": "assistant", "content": "answer"}]
        self.module = types.ModuleType("agent.title_generator")
        agent = types.ModuleType("agent")
        agent.__path__ = []
        agent.title_generator = self.module
        self.modules = patch.dict(sys.modules, {"agent": agent, "agent.title_generator": self.module})
        self.modules.start()
        self.addCleanup(self.modules.stop)
        self.stderr = io.StringIO()
        self.redirect = contextlib.redirect_stderr(self.stderr)
        self.redirect.__enter__()
        self.addCleanup(self.redirect.__exit__, None, None, None)

    def invoke(self, generate):
        self.module.maybe_auto_title = generate
        self.pool._maybe_auto_title(self.session, self.record, self.db, [{"type": "text", "text": "中文问题"}], "answer", self.history)

    def assert_success(self):
        self.assertFalse(any(event["event"] == "session.title.failed" for event in self.record.events))
        self.assertEqual(self.stderr.getvalue(), "")

    def assert_failure(self):
        self.assertEqual(self.record.events, [{"event": "session.title.failed", "session_id": "session-1", "reason": "title_generation_failed"}])
        self.assertEqual(self.stderr.getvalue(), "[hermes_bridge] auto-title failed\n")
        self.assertNotIn("secret-provider-key", json.dumps(self.record.events) + self.stderr.getvalue())
        self.assertEqual(self.record.status, "running")

    def test_old_signature_preserves_response_history_and_one_argument_callback(self):
        calls = []
        def old(session_db, session_id, user_message, assistant_response,
                conversation_history=None, failure_callback=None, main_runtime=None, title_callback=None):
            calls.append((session_db, session_id, user_message, assistant_response, conversation_history, main_runtime))
            title_callback("  旧标题  ")
        self.invoke(old)
        self.assertEqual(len(calls), 1)
        db, sid, prompt, response, history, runtime = calls[0]
        self.assertIs(getattr(db, "__wrapped__", db), self.db)
        self.assertEqual(sid, "session-1")
        self.assertIn("中文问题", prompt)
        self.assertIn("Title language", prompt)
        self.assertEqual(response, "answer")
        self.assertIs(history, self.history)
        self.assertEqual(runtime["api_key"], "secret-provider-key")
        self.assertEqual(self.record.events, [{"event": "session.title.updated", "session_id": "session-1", "run_id": "run-1", "title": "旧标题"}])
        self.assert_success()

    def test_new_signature_binds_history_once_and_accepts_source(self):
        calls = []
        def new(session_db, session_id, user_message, conversation_history=None,
                failure_callback=None, main_runtime=None, title_callback=None,
                runtime_validator=None, title_preview=None):
            calls.append(conversation_history)
            self.assertIsNone(runtime_validator)
            self.assertIsNone(title_preview)
            title_callback("即时标题", "derived")
            title_callback("升级标题", source="llm")
            title_callback("   ", "llm")
        self.invoke(new)
        self.assertEqual(calls, [self.history])
        self.assertEqual([e["source"] for e in self.record.events], ["derived", "llm"])
        self.assert_success()

    def test_minimal_legacy_api_omits_unsupported_options(self):
        calls = []
        def minimal(db, sid, message, assistant_response):
            calls.append(assistant_response)
        self.invoke(minimal)
        self.assertEqual(calls, ["answer"])
        self.assert_success()

    def test_keyword_only_options_and_extra_kwargs(self):
        calls = []
        def generate(db, sid, message, *, conversation_history=None, **kwargs):
            calls.append(conversation_history)
            self.assertNotIn("assistant_response", kwargs)
            kwargs["title_callback"]("title", "secret-provider-key")
        self.invoke(generate)
        self.assertEqual(calls, [self.history])
        self.assertNotIn("source", self.record.events[0])
        self.assert_success()

    def test_positional_only_legacy_parameters(self):
        calls = []
        def generate(db, sid, message, assistant_response, conversation_history=None, /):
            calls.append((assistant_response, conversation_history))
        self.invoke(generate)
        self.assertEqual(calls, [("answer", self.history)])
        self.assert_success()

    def test_internal_type_error_is_not_retried_or_leaked(self):
        calls = []
        def generate(db, sid, message, **kwargs):
            calls.append(sid)
            raise TypeError("provider https://secret-provider-key@example.test")
        self.invoke(generate)
        self.assertEqual(calls, ["session-1"])
        self.assert_failure()

    def test_incompatible_signature_fails_before_invocation(self):
        calls = []
        def generate(db, sid, message, unknown_required):
            calls.append(sid)
        self.invoke(generate)
        self.assertEqual(calls, [])
        self.assert_failure()

    def test_uninspectable_api_fails_closed(self):
        calls = []
        class Uninspectable:
            __signature__ = "secret-provider-key"
            def __call__(self, *args, **kwargs):
                calls.append(args)
        self.invoke(Uninspectable())
        self.assertEqual(calls, [])
        self.assert_failure()

    def test_failure_callback_is_safe_for_async_provider_payloads(self):
        callbacks = []
        def generate(db, sid, message, failure_callback=None):
            callbacks.append(failure_callback)
        self.invoke(generate)
        # The failure may arrive after the bridge's run has completed.
        self.record.status = "complete"
        callbacks[0]("secret-provider-key", error=RuntimeError("secret-provider-key"))
        self.assertEqual(self.record.status, "complete")
        self.assertEqual(self.record.events[0]["event"], "session.title.failed")
        self.assertNotIn("secret-provider-key", json.dumps(self.record.events) + self.stderr.getvalue())

    def test_deferred_upgrade_uses_runtime_starter_exactly_once(self):
        done = threading.Event()
        upgrade = threading.Thread(target=done.set, daemon=True)
        starts = []
        def start(thread):
            starts.append(thread)
            thread.start()
        self.module.start_title_upgrade = start
        self.invoke(lambda db, sid, message: upgrade)
        upgrade.join(timeout=2)
        self.assertTrue(done.is_set())
        self.assertEqual(starts, [upgrade])
        self.assert_success()

    def test_deferred_callback_can_update_a_completed_run(self):
        upgrades = []
        def generate(db, sid, message, title_callback=None, future_option="default"):
            self.assertEqual(future_option, "default")
            upgrade = threading.Thread(target=lambda: title_callback("升级标题", "llm"), daemon=True)
            upgrades.append(upgrade)
            return upgrade
        self.record.status = "complete"
        self.invoke(generate)
        upgrades[0].join(timeout=2)
        self.assertEqual(self.record.events, [{"event": "session.title.updated", "session_id": "session-1", "run_id": "run-1", "title": "升级标题", "source": "llm"}])
        self.assertEqual(self.record.status, "complete")
        self.assert_success()

    def test_deferred_upgrade_without_starter_has_thread_fallback(self):
        done = threading.Event()
        upgrade = threading.Thread(target=done.set, daemon=True)
        self.invoke(lambda db, sid, message: upgrade)
        upgrade.join(timeout=2)
        self.assertTrue(done.is_set())
        self.assert_success()

    def test_running_and_finished_threads_are_not_restarted(self):
        release = threading.Event()
        upgrade = threading.Thread(target=lambda: release.wait(2), daemon=True)
        self.module.start_title_upgrade = lambda thread: self.fail("already started")
        upgrade.start()
        try:
            self.invoke(lambda db, sid, message: upgrade)
        finally:
            release.set()
            upgrade.join(timeout=2)
        self.invoke(lambda db, sid, message: upgrade)
        self.assert_success()

    def test_starter_error_is_nonfatal_and_sanitized(self):
        upgrade = threading.Thread(target=lambda: None)
        def start(thread):
            raise RuntimeError("secret-provider-key")
        self.module.start_title_upgrade = start
        self.invoke(lambda db, sid, message: upgrade)
        self.assertIsNone(upgrade.ident)
        self.assert_failure()

    def test_missing_title_module_is_nonfatal_and_observable(self):
        with patch.dict(sys.modules, {"agent.title_generator": None}):
            del sys.modules["agent"].title_generator
            self.pool._maybe_auto_title(self.session, self.record, self.db, "hello", "answer", [])
        self.assert_failure()


    def test_title_poll_reports_an_atomic_callback_record(self):
        def generate(db, sid, message, title_callback=None):
            title_callback("summary", "llm")
        self.invoke(generate)
        self.pool._db = types.SimpleNamespace(get_for_profile=lambda profile: self.fail("must not read title/source separately"))
        self.assertEqual(self.pool.get_session_title("session-1", "p"), {
            "session_id": "session-1", "title": "summary", "source": "llm", "run_id": "run-1",
        })

    def test_title_poll_remains_compatible_with_legacy_stores(self):
        self.pool._db = types.SimpleNamespace(get_for_profile=lambda profile: types.SimpleNamespace(
            get_session_title=lambda sid: "legacy summary",
        ))
        self.assertEqual(self.pool.get_session_title("session-1"), {
            "session_id": "session-1", "title": "legacy summary",
        })

    def test_title_poll_does_not_expose_unknown_source_metadata(self):
        self.pool._db = types.SimpleNamespace(get_for_profile=lambda profile: types.SimpleNamespace(
            get_session_title=lambda sid: "summary",
            get_session_title_source=lambda sid: "secret-provider-key",
        ))
        result = self.pool.get_session_title("session-1")
        self.assertNotIn("source", result)
        self.assertNotIn("secret-provider-key", json.dumps(result))

    def test_old_producer_cannot_write_or_notify_a_new_generation(self):
        saved = []
        writes = []
        self.db = types.SimpleNamespace(set_auto_title=lambda *args, **kwargs: writes.append(args) or True)
        def generate(db, sid, message, title_callback=None):
            saved.append((db, title_callback))
        self.invoke(generate)
        self.session.title_generation = "new-run"
        self.session.title_update = None
        db, callback = saved[0]
        self.assertFalse(db.set_auto_title("session-1", "stale", source="llm"))
        callback("stale", "llm")
        self.assertEqual(writes, [])
        self.assertEqual(self.record.events, [])
        self.assertEqual(self.pool.get_session_title("session-1"), {"session_id": "session-1", "title": "", "run_id": "new-run"})

    def test_destroyed_and_recreated_session_rejects_old_producer(self):
        saved = []
        self.db = types.SimpleNamespace(set_session_title=lambda *args: self.fail("stale write"))
        def generate(db, sid, message, title_callback=None):
            saved.append((db, title_callback))
        self.invoke(generate)
        self.pool._sessions["session-1"] = bridge.AgentSession("session-1", object())
        self.assertFalse(saved[0][0].set_session_title("session-1", "stale"))
        saved[0][1]("stale", "llm")
        self.assertEqual(self.record.events, [])

    def test_passes_agent_interface_persistence_and_preserves_llm_provenance_over_shim_db(self):
        harness = ShimPersistenceHarness()
        self.db = harness.shim_db
        self.session = bridge.AgentSession(
            "session-1",
            types.SimpleNamespace(
                api_key="secret-provider-key",
                _session_db=harness.shim_db,
                persistence=harness.persistence,
            ),
        )
        self.pool._sessions["session-1"] = self.session

        init_session_mod = types.ModuleType("agent.agent_init_session")
        init_session_mod.agent_interface = lambda ag: (
            ag.persistence if getattr(ag, "_session_db", None) is not None and not ag.persistence.read_only else None
        )
        init_session_mod.stand_in_interface = lambda _db: None

        def v023_maybe_auto_title(
            session_db, session_id, user_message, conversation_history=None,
            failure_callback=None, main_runtime=None, title_callback=None,
            runtime_validator=None, title_preview=None, *, persistence=None,
        ):
            self.assertIsNotNone(persistence)
            self.assertIs(getattr(persistence, "__wrapped__", persistence), harness.persistence)
            instant = persist_title_like_hermes(
                session_db, session_id, "排查下是网络问题还是dmit问题", source="derived", persistence=persistence,
            )
            if instant and title_callback:
                title_callback(instant, "derived")
            if not has_upgraded_like_hermes(session_db, session_id, persistence=persistence):
                upgraded = persist_title_like_hermes(
                    session_db, session_id, "排查网络与DMIT问题", source="llm", persistence=persistence,
                )
                if upgraded and title_callback:
                    title_callback(upgraded, "llm")

        with patch.dict(sys.modules, {"agent.agent_init_session": init_session_mod}):
            sys.modules["agent"].agent_init_session = init_session_mod
            self.invoke(v023_maybe_auto_title)

        self.assertEqual(harness.user_writes, [])
        self.assertEqual(harness.rows["session-1"], ("排查网络与DMIT问题", "llm"))
        self.assertEqual(
            [(e["title"], e["source"]) for e in self.record.events],
            [("排查下是网络问题还是dmit问题", "derived"), ("排查网络与DMIT问题", "llm")],
        )
        self.assertEqual(self.pool.get_session_title("session-1"), {
            "session_id": "session-1",
            "title": "排查网络与DMIT问题",
            "source": "llm",
            "run_id": "run-1",
        })
        self.assert_success()

    def test_falls_back_to_agent_persistence_or_shim_store_and_ignores_readonly_handles(self):
        # Case A: agent_init_session is absent, session.agent exposes writable .persistence directly.
        harness_a = ShimPersistenceHarness()
        self.db = harness_a.shim_db
        self.session = bridge.AgentSession(
            "session-1",
            types.SimpleNamespace(api_key="secret-provider-key", persistence=harness_a.persistence),
        )
        self.pool._sessions["session-1"] = self.session
        received = []

        def capture_persistence(db, sid, message, *, persistence=None):
            received.append(persistence)
            if persistence is not None:
                persist_title_like_hermes(db, sid, "自动概括标题", source="llm", persistence=persistence)

        self.invoke(capture_persistence)
        self.assertIsNotNone(received[0])
        self.assertEqual(harness_a.rows["session-1"], ("自动概括标题", "llm"))
        self.assertEqual(harness_a.user_writes, [])

        # Case B: session.agent lacks persistence, while title_db shim carries writable _store.
        harness_b = ShimPersistenceHarness()
        harness_b.shim_db._store = harness_b.persistence
        harness_b.shim_db.read_only = False
        self.db = harness_b.shim_db
        self.session = bridge.AgentSession("session-1", types.SimpleNamespace(api_key="secret-provider-key"))
        self.pool._sessions["session-1"] = self.session
        self.record = bridge.RunRecord("run-2", "session-1")
        received.clear()
        self.invoke(capture_persistence)
        self.assertIsNotNone(received[0])
        self.assertEqual(harness_b.rows["session-1"], ("自动概括标题", "llm"))
        self.assertEqual(harness_b.user_writes, [])

        # Case C: read-only persistence or explicit _session_db=None must be ignored.
        readonly_persistence = types.SimpleNamespace(read_only=True, sessions=harness_b.sessions)
        self.db = object()
        self.session = bridge.AgentSession(
            "session-1",
            types.SimpleNamespace(persistence=readonly_persistence),
        )
        self.pool._sessions["session-1"] = self.session
        self.record = bridge.RunRecord("run-3", "session-1")
        received.clear()
        self.invoke(capture_persistence)
        self.assertIsNone(received[0])

        storeless_agent = types.SimpleNamespace(_session_db=None, persistence=harness_a.persistence)
        self.session = bridge.AgentSession("session-1", storeless_agent)
        self.pool._sessions["session-1"] = self.session
        self.record = bridge.RunRecord("run-4", "session-1")
        received.clear()
        self.invoke(capture_persistence)
        self.assertIsNone(received[0])

    def test_legacy_signature_without_persistence_bridges_shim_db_to_persistence_auto_title(self):
        harness = ShimPersistenceHarness()
        self.db = harness.shim_db
        self.session = bridge.AgentSession(
            "session-1",
            types.SimpleNamespace(api_key="secret-provider-key", persistence=harness.persistence),
        )
        self.pool._sessions["session-1"] = self.session

        persistence_pkg = types.ModuleType("persistence")
        persistence_pkg.__path__ = []
        conv_pkg = types.ModuleType("persistence.conversation")
        conv_pkg.__path__ = []
        sessions_mod = types.ModuleType("persistence.conversation.sessions")
        sessions_mod.TitleSource = FakeTitleSource

        def legacy_without_persistence(
            session_db, session_id, user_message, assistant_response,
            conversation_history=None, failure_callback=None, main_runtime=None, title_callback=None,
        ):
            self.assertEqual(assistant_response, "answer")
            instant = persist_title_like_hermes(session_db, session_id, "首句临时标题", source="derived")
            if instant and title_callback:
                title_callback(instant)
            if not has_upgraded_like_hermes(session_db, session_id):
                upgraded = persist_title_like_hermes(session_db, session_id, "兼容旧签名升级标题", source="llm")
                if upgraded and title_callback:
                    title_callback(upgraded)

        with patch.dict(sys.modules, {
            "persistence": persistence_pkg,
            "persistence.conversation": conv_pkg,
            "persistence.conversation.sessions": sessions_mod,
        }):
            self.invoke(legacy_without_persistence)

        self.assertEqual(harness.user_writes, [])
        self.assertEqual(harness.rows["session-1"], ("兼容旧签名升级标题", "llm"))
        self.assertEqual([w[2] for w in harness.auto_writes], [FakeTitleSource.DERIVED, FakeTitleSource.LLM])
        self.assert_success()

    def test_missing_persistence_and_shim_db_blocks_set_session_title_user_provenance_fallback(self):
        harness = ShimPersistenceHarness()
        self.db = harness.shim_db
        self.session = bridge.AgentSession("session-1", types.SimpleNamespace(api_key="secret-provider-key"))
        self.pool._sessions["session-1"] = self.session

        def fallback_only_title_generator(
            session_db, session_id, user_message, title_callback=None, *, persistence=None,
        ):
            self.assertIsNone(persistence)
            with contextlib.suppress(RuntimeError):
                persisted = persist_title_like_hermes(
                    session_db, session_id, "绝不能写成user来源", source="derived", persistence=persistence,
                )
                if persisted and title_callback:
                    title_callback(persisted, "derived")

        self.invoke(fallback_only_title_generator)
        self.assertEqual(harness.user_writes, [])
        self.assertNotIn("session-1", harness.rows)
        self.assertEqual(self.record.events, [])
        self.assert_success()

    def test_generation_persistence_blocks_stale_writes_and_user_set_title_while_forwarding_scope(self):
        harness = ShimPersistenceHarness()
        self.db = harness.shim_db
        self.session = bridge.AgentSession(
            "session-1",
            types.SimpleNamespace(api_key="secret-provider-key", persistence=harness.persistence),
        )
        self.pool._sessions["session-1"] = self.session
        captured = []

        def generate(db, sid, message, *, persistence=None):
            self.assertIs(persistence.scope, harness.scope)
            self.assertFalse(persistence.read_only)
            self.assertFalse(persistence.sessions.set_title(sid, "禁止写入user标题"))
            captured.append(persistence)

        self.invoke(generate)
        self.assertEqual(harness.user_writes, [])
        self.session.title_generation = "new-run"
        self.session.title_update = None
        self.assertFalse(captured[0].sessions.set_auto_title("session-1", "过期标题", source=FakeTitleSource.LLM))
        self.assertEqual(harness.auto_writes, [])
        self.assert_success()

    def test_title_poll_reads_from_shim_persistence_or_get_session_when_get_session_title_is_absent(self):
        harness = ShimPersistenceHarness()
        harness.rows["session-1"] = ("垫片持久化标题", "llm")
        harness.shim_db._store = harness.persistence
        harness.shim_db.read_only = False
        self.pool._sessions.clear()
        self.pool._db = types.SimpleNamespace(get_for_profile=lambda profile: harness.shim_db)
        self.assertEqual(self.pool.get_session_title("session-1", "default"), {
            "session_id": "session-1",
            "title": "垫片持久化标题",
        })

        # Fallback to get_session(session_id) when _store is absent.
        row_only_shim = types.SimpleNamespace(get_session=lambda sid: {"id": sid, "title": "行记录标题"})
        self.pool._db = types.SimpleNamespace(get_for_profile=lambda profile: row_only_shim)
        self.assertEqual(self.pool.get_session_title("session-1", "default"), {
            "session_id": "session-1",
            "title": "行记录标题",
        })

if __name__ == "__main__":
    unittest.main()
