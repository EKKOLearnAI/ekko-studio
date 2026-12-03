#!/usr/bin/env bash

set -u

resolve_studio_home() {
  if [[ -n "${EKKO_STUDIO_HOME:-}" ]]; then
    printf '%s' "$EKKO_STUDIO_HOME"
    return
  fi
  if [[ -n "${HERMES_WEB_UI_HOME:-}" ]]; then
    printf '%s' "$HERMES_WEB_UI_HOME"
    return
  fi
  if [[ -n "${HERMES_WEBUI_STATE_DIR:-}" ]]; then
    printf '%s' "$HERMES_WEBUI_STATE_DIR"
    return
  fi
  local user_home="${HOME:-/home/agent}"
  if [[ -d "${user_home}/.hermes-web-ui" ]]; then
    printf '%s' "${user_home}/.hermes-web-ui"
    return
  fi
  printf '%s' "${user_home}/.ekko-studio"
}

STUDIO_HOME="$(resolve_studio_home)"
if [[ -z "${NPM_CONFIG_PREFIX:-}" ]]; then
  export NPM_CONFIG_PREFIX="${STUDIO_HOME}/coding-agent/npm"
fi
case ":${PATH:-}:" in
  *":${NPM_CONFIG_PREFIX}/bin:"*) ;;
  *) export PATH="${NPM_CONFIG_PREFIX}/bin:${PATH:-}" ;;
esac

if [[ -n "${HERMES_PATCH_SCRIPT:-}" ]]; then
  if [[ ! -f "$HERMES_PATCH_SCRIPT" ]]; then
    printf '[studio] optional Hermes patch not found: %s\n' "$HERMES_PATCH_SCRIPT" >&2
  elif ! bash "$HERMES_PATCH_SCRIPT"; then
    printf '[studio] optional Hermes patch failed; continuing without it\n' >&2
  fi
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$SCRIPT_DIR/../dist/server/index.js" "$@"
