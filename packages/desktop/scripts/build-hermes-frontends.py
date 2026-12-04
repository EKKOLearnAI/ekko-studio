"""Build the TUI and dashboard with the toolchain pinned by a pnpm-based Hermes checkout."""

import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


def build(source: Path, target: str) -> None:
    sys.path.insert(0, str(source))
    from hermes_cli.source_build import build_source_tui, build_source_web, prepare_source_dependencies
    from pm.build_operations import prepare_tools, verified_tools

    with TemporaryDirectory(prefix="studio-hermes-frontend-") as temp:
        store = prepare_tools(["pnpm"], out=Path(temp), target=target)
        tools = verified_tools(["pnpm"], source_store=store, target=target)
        # npm run sets its own user agent. Windows passes the key to Python in
        # uppercase, which can shadow pnpm's lifecycle value in Hermes' preinstall.
        base_env = {key: value for key, value in os.environ.items() if key.lower() != "npm_config_user_agent"}
        env = tools.environment({**base_env, "CI": "1", "HERMES_PYTHON": sys.executable})
        prepare_source_dependencies(source, ("ui-tui", "web"), env=env, explicit=True)
        build_source_tui(source, env=env)
        build_source_web(source, env=env)


if __name__ == "__main__":
    build(Path(sys.argv[1]).resolve(), sys.argv[2])
