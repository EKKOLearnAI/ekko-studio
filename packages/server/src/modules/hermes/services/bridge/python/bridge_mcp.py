"""Keep Studio-managed MCP subprocesses attached to their owning bridge."""
from __future__ import annotations

import importlib
import json
import os
from types import ModuleType
from typing import Any


def import_hermes_mcp_module(component: str) -> ModuleType:
    """Load a reorganized or legacy Hermes MCP module."""
    names = [f"tools.mcp.{component}"]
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
