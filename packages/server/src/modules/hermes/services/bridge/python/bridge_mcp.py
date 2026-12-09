"""Integrate the worker with the MCP runtime exposed by its Hermes version."""
from __future__ import annotations

import importlib
import json
import os
import sys
from types import ModuleType
from typing import Any


def import_hermes_mcp_module(component: str) -> ModuleType:
    """Load a reorganized or legacy Hermes MCP module."""
    names = [f"tools.mcp.{component}"]
    modern = {"config": "transport", "discovery": "manager"}.get(component)
    if modern:
        names.append(f"tools.mcp.{modern}")
    if component != "client":
        names.append(f"tools.mcp_tool_{component}")
    for name in names:
        try:
            return importlib.import_module(name)
        except ModuleNotFoundError as exc:
            # Fall back only when the candidate or its parent package is absent.
            missing = exc.name
            if not missing or (missing != name and not name.startswith(f"{missing}.")):
                raise
    return importlib.import_module("tools.mcp_tool")


class _ManagedMcpRuntime:
    """Hermes 1.0 keeps MCP connections and tool registrations in the worker's profile."""

    def __init__(self, mcp):
        self.manager = mcp.get_mcp_manager()
        self.lookup = mcp.get_live_mcp_server_if_idle
        self.discover = self.manager.discover
        self.reconcile = self.manager.reconcile

    def tasks(self):
        tasks = {}
        for name in self.manager.connected_names():
            _, task = self.lookup(name)
            if task is not None:
                tasks[name] = task
        return tasks

    def statuses(self, configs):
        valid = {name: cfg for name, cfg in configs.items() if isinstance(cfg, dict)}
        return {row["name"]: row for row in self.manager.status(valid)}

    def register(self, configs):
        return self.manager.discover(allowed_names=list(configs))

    def shutdown(self, names=None):
        owned = self.manager.connected_names()
        targets = None if names is None else set(names)
        self.manager.shutdown(names=targets)
        return len(owned if targets is None else owned & targets)

    def remove(self, name):
        # Reconcile evicts lazy registrations that have no live transport.
        self.manager.reconcile()


class _LegacyMcpRuntime:
    """Hermes 0.x exposes the connection table and MCP event loop directly."""

    def __init__(self):
        client = import_hermes_mcp_module("client")
        self.servers, self.lock = client._servers, client._lock
        self.run_on_loop = import_hermes_mcp_module("loop")._run_on_mcp_loop
        discovery = import_hermes_mcp_module("discovery")
        self.discover = discovery.discover_mcp_tools
        self.reconcile = self.discover
        self.register = discovery.register_mcp_servers

    def tasks(self):
        with self.lock:
            return dict(self.servers)

    def statuses(self, configs):
        return {}

    def shutdown(self, names=None):
        if names is None:
            names = self.tasks()
        stopped = 0
        for name in names:
            with self.lock:
                task = self.servers.get(name)
            if task is None:
                continue
            try:
                self.run_on_loop(lambda: task.shutdown(), timeout=15)
            except Exception as exc:
                print(f"[mcp-server-shutdown] failed for {name}: {exc}", file=sys.stderr, flush=True)
            finally:
                with self.lock:
                    if self.servers.get(name) is task:
                        self.servers.pop(name, None)
            stopped += 1
        return stopped

    def remove(self, name):
        self.shutdown([name])


def get_mcp_runtime():
    try:
        mcp = importlib.import_module("tools.mcp")
    except ModuleNotFoundError as exc:
        if exc.name not in {"tools", "tools.mcp"}:
            raise
    else:
        if hasattr(mcp, "get_mcp_manager"):
            return _ManagedMcpRuntime(mcp)
    return _LegacyMcpRuntime()


def install_studio_mcp_env() -> None:
    raw = os.environ.get("HERMES_AGENT_BRIDGE_STUDIO_MCP_ENV", "")
    if not raw:
        return
    owner = json.loads(raw)
    if not isinstance(owner, dict) or not owner.get("HERMES_WEB_UI_URL"):
        raise RuntimeError("Studio Bridge MCP owner environment is invalid")
    module = import_hermes_mcp_module("config")
    original = getattr(module, "_build_safe_env", None)
    if not callable(original):
        raise RuntimeError("Hermes runtime does not expose the MCP launch environment builder")
    if getattr(original, "_studio_bridge_owner", False):
        return

    def build_env(user_env: dict[str, Any] | None) -> dict[str, Any]:
        if isinstance(user_env, dict) and user_env.get("HERMES_WEB_UI_MANAGED_MCP") == "1":
            # Rewrite a copy at launch, including reconnect/reload. Never persist
            # instance routing to the shared profile or alter user-owned servers.
            user_env = {**user_env, **owner}
            user_env["HERMES_WEB_UI_PROFILE"] = os.environ.get("HERMES_AGENT_BRIDGE_WORKER_PROFILE") or "default"
            user_env.pop("HERMES_WEB_UI_TOKEN", None)
            # One shared MCP process can serve concurrent group plan contexts.
            # Select their restricted credential on each request, never in worker state.
            user_env["HERMES_MCP_CONTEXT_CREDENTIALS"] = "1"
        return original(user_env)

    build_env._studio_bridge_owner = True  # type: ignore[attr-defined]
    module._build_safe_env = build_env
