"""Run bridge turns through the real pool and count the shell hooks they reach."""
import json
import sys
import tempfile
import threading
import unittest
from contextlib import ExitStack, nullcontext
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'packages/server/src/modules/hermes/services/bridge/python'))
import bridge_pool

EVENT = 'pre_tool_call'


class LegacyShellHooks(ModuleType):
    """The registrar of runtimes without sync_from_config: it only ever adds."""

    def __init__(self, home, manager):
        super().__init__('agent.shell_hooks')
        self._registered, self._registered_lock = set(), threading.Lock()
        self.home, self.manager = home, manager

    def _home_key(self):
        return str(self.home)

    def allowlist_path(self):
        return self.home / 'shell-hooks-allowlist.json'

    def iter_configured_hooks(self, cfg):
        return [SimpleNamespace(event=event, matcher=entry.get('matcher'), command=entry['command'])
                for event, entries in cfg['hooks'].items() for entry in entries if entry.get('command')]

    def _resolve_effective_accept(self, cfg, accept_hooks):
        return accept_hooks

    def register_from_config(self, cfg, accept_hooks):
        approvals = json.loads(self.allowlist_path().read_text(encoding='utf-8'))['approvals']
        for spec in self.iter_configured_hooks(cfg):
            key = (self._home_key(), spec.event, spec.matcher, spec.command)
            if key in self._registered or {'event': spec.event, 'command': spec.command} not in approvals:
                continue

            def callback(calls, command=spec.command):
                calls.append(command)

            callback.__name__ = f'shell_hook[{spec.event}:{spec.command}]'
            self.manager._hooks.setdefault(spec.event, []).append(callback)
            self._registered.add(key)


class ShellHookTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.home = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.manager = SimpleNamespace(_hooks={EVENT: [self.plugin_hook]})
        self.shell_hooks = LegacyShellHooks(self.home, self.manager)
        manager = self.manager

        class Agent:
            def __init__(self, **kwargs):
                self.__dict__.update(kwargs)
                self.tools = []

            def run_conversation(self, *args, **kwargs):
                calls = []
                for callback in manager._hooks.get(EVENT, []):
                    callback(calls)
                return {'final_response': ','.join(calls), 'messages': []}

        def module(name, **values):
            result = ModuleType(name)
            result.__dict__.update(values)
            return result

        self.stack.enter_context(patch.dict(sys.modules, {
            'run_agent': module('run_agent', AIAgent=Agent),
            'agent': module('agent', shell_hooks=self.shell_hooks),
            'agent.shell_hooks': self.shell_hooks,
            'hermes_cli': module('hermes_cli'),
            'hermes_cli.config': module('hermes_cli.config', load_config=self.load_config),
            'hermes_cli.plugins': module('hermes_cli.plugins', get_plugin_manager=lambda: self.manager),
            'hermes_yaml': module('hermes_yaml', safe_load=json.loads),
        }))
        self.stack.enter_context(patch.multiple(bridge_pool,
            _refresh_worker_profile_env=Mock(), _ensure_agent_imports=Mock(), _suppress_bridge_platform_hint=Mock(),
            _refresh_approval_allowlist=Mock(), _install_execute_code_approval_memory_patch=Mock(),
            _profile_env=lambda profile: nullcontext(), _discover_bridge_mcp_tools=lambda: [],
            _load_cfg=lambda: {}, _resolve_model=lambda cfg: 'model', _resolve_runtime=lambda *args: {},
            _load_fallback_model=lambda cfg: None, _cfg_max_turns=lambda *args: 90, _load_reasoning_config=lambda model: {},
            _load_service_tier=lambda: None, _load_enabled_toolsets=lambda: [], _load_disabled_toolsets=lambda: [],
            _mcp_tool_names_from_names=lambda names: names, _bridge_platform=lambda: 'test',
            _bind_session_workspace_cwd=lambda *args: False,
        ))
        self.pool = bridge_pool.AgentPool()
        self.pool._db = SimpleNamespace(get_for_profile=lambda profile: None, error=None)
        for method in ['_install_compression_hook', '_install_prepersist_dedup_hook', '_install_boundary_interrupt', '_install_usage_hook',
                       '_prepersist_user_message', '_bridge_context_ready_event']:
            setattr(self.pool, method, Mock(return_value=None))

    @staticmethod
    def plugin_hook(calls):
        calls.append('plugin')

    def load_config(self):
        return json.loads((self.home / 'config.yaml').read_text(encoding='utf-8'))

    def configure(self, *entries, approved=()):
        (self.home / 'config.yaml').write_text(json.dumps({'hooks': {EVENT: list(entries)}}), encoding='utf-8')
        self.shell_hooks.allowlist_path().write_text(
            json.dumps({'approvals': [{'event': EVENT, 'command': command} for command in approved]}), encoding='utf-8')

    def turn(self, session_id):
        record = self.pool.start_chat(session_id, 'hello')
        record.worker_thread.join(10)
        self.assertEqual(record.status, 'complete', record.error)
        return record.result['final_response'].split(',')

    def assert_turns(self, expected):
        """Check a session reused since the first turn and one created now."""
        self.assertEqual(self.turn('reused'), expected)
        self.assertEqual(self.turn(f'new-{len(self.pool._sessions)}'), expected)

    def test_approval_revocation_and_removal_apply_to_reused_and_new_sessions(self):
        guard, other = {'command': 'guard'}, {'command': 'other'}
        self.configure(guard, other, approved=['other'])
        self.assert_turns(['plugin', 'other'])
        self.configure(guard, other, approved=['other', 'guard'])
        self.assert_turns(['plugin', 'other', 'guard'])
        self.configure(guard, other, approved=['other'])
        self.assert_turns(['plugin', 'other'])
        self.configure(guard, approved=['other', 'guard'])
        self.assert_turns(['plugin', 'guard'])

    def test_changed_matcher_replaces_the_old_registration(self):
        self.configure({'command': 'guard', 'matcher': 'terminal'}, approved=['guard'])
        self.assert_turns(['plugin', 'guard'])
        self.configure({'command': 'guard', 'matcher': 'write_file'}, approved=['guard'])
        self.assert_turns(['plugin', 'guard'])
        self.assertEqual({key[2] for key in self.shell_hooks._registered}, {'write_file'})

    def test_unreadable_state_never_disarms_a_hook(self):
        self.configure({'command': 'guard'}, approved=['guard'])
        self.assert_turns(['plugin', 'guard'])
        self.configure({'comand': 'guard'}, approved=['guard'])
        self.assert_turns(['plugin', 'guard'])
        self.configure({'command': 'guard'})
        self.shell_hooks.allowlist_path().write_text('{', encoding='utf-8')
        self.assert_turns(['plugin', 'guard'])

    def test_upstream_sync_is_used_when_available(self):
        self.shell_hooks.sync_from_config = Mock()
        self.shell_hooks.register_from_config = Mock()
        self.assert_turns(['plugin'])
        self.assert_turns(['plugin'])
        self.assertEqual(self.shell_hooks.sync_from_config.call_count, 4)
        self.shell_hooks.sync_from_config.assert_called_with(self.load_config)
        self.shell_hooks.register_from_config.assert_not_called()


if __name__ == '__main__':
    unittest.main()
