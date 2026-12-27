"""Bridge sessions register config.yaml shell hooks."""
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

BRIDGE_DIR = Path(__file__).resolve().parents[2] / "packages/server/src/modules/hermes/services/bridge/python"
sys.path.insert(0, str(BRIDGE_DIR))
import bridge_runtime


class ShellHookRegistrationTests(unittest.TestCase):
    def test_registers_profile_hooks_without_auto_accepting(self):
        calls = []
        cfg = {"hooks": {"pre_tool_call": [{"command": "guard"}]}}
        shell_hooks = types.ModuleType("agent.shell_hooks")
        shell_hooks.register_from_config = lambda value, **kwargs: calls.append((value, kwargs))
        config = types.ModuleType("hermes_cli.config")
        config.load_config = lambda: cfg
        modules = {
            "agent": types.ModuleType("agent"),
            "agent.shell_hooks": shell_hooks,
            "hermes_cli": types.ModuleType("hermes_cli"),
            "hermes_cli.config": config,
        }
        with patch.dict(sys.modules, modules), patch.object(bridge_runtime, "_ensure_agent_imports"):
            bridge_runtime._register_shell_hooks()

        self.assertEqual(calls, [(cfg, {"accept_hooks": False})])


if __name__ == "__main__":
    unittest.main()
