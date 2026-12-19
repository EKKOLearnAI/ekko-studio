# Native Coding Agent model discovery

## Studio provider protocol selection

Scoped chats and BOT selections use Studio's provider catalog. An explicit
selection keeps its saved protocol; automatic inference never replaces a fixed provider API mode.
In **Auto (match model)** mode, known provider/endpoint rules take priority.
Other custom HTTP(S) endpoints use conservative conversation-model defaults:
numeric GPT conversation families use Responses, and Claude Opus, Sonnet and
Haiku families use Anthropic Messages. Namespaces are ignored for matching,
but the original model ID is sent unchanged.

Dedicated image, audio, realtime, transcription, speech, embedding and search
model names do not receive these generic conversation defaults. Catalog entries
whose output modalities exclude text are also left unresolved. Unknown aliases
require manual protocol selection. These defaults do not probe endpoint support
or guarantee cache hits; use a fixed provider mode or a manual selection when a
relay requires another protocol.

Switching models recomputes the automatic protocol. Scoped single chats and BOT
main conversations retain their protocol confirmation rules. BOT execution-agent
settings inherit a known model or provider protocol without confirmation, and
reselecting the same model preserves its saved protocol and reasoning effort.
Saved presets have no protocol provenance, so every valid saved protocol is
treated as an explicit choice. Without a valid saved choice, unknown or unsupported
metadata, or a selection event that disagrees with the catalog, requires confirmation;
cancelling leaves the saved selection unchanged. A per-model map is authoritative:
missing or null entries do not inherit the provider default. Native Global mode
retains CLI configuration.

## Native model directory

`GET /api/coding-agents/models` is the single authenticated API for the native
model directories of all fourteen Coding Agents. It does not read Studio's
Hermes Profile model picker or start a Studio chat/run. The server's global CLI
homes and existing native credentials determine the result.

Query parameters:

| Parameter | Meaning |
| --- | --- |
| `agent` | Optional Coding Agent ID, such as `codex` or `claude-code`. Omit to read all directories. Unknown IDs return HTTP 400. |
| `refresh` | `true` requests live discovery. The default `false` reads Studio's saved directory and discovers missing lists. Concurrent refreshes share a discovery. |

For example, `GET /api/coding-agents/models?agent=codex&refresh=true` returns:

```json
{
  "agents": [{
    "agentId": "codex",
    "name": "Codex",
    "status": "ready",
    "source": "app-server",
    "scope": "available",
    "models": [{ "id": "example-model", "name": "Example Model", "hidden": false }],
    "checkedAt": "2026-10-10T00:00:00.000Z",
    "cached": false
  }]
}
```

The array preserves the agent registry order. Each entry has its own status:
`ready`, `empty`, `not_installed`, `auth_required`, `unsupported`, `timeout`, or
`error`. Individual discovery failures still return HTTP 200 and do not discard
other agents' results. An empty list is not evidence that the account is logged
out; `auth_required` means the native command explicitly rejected authentication.
An older CLI that does not expose the required protocol returns `unsupported`.
If a refresh fails or returns no models and Studio has a previous directory,
the response keeps `status: ready`, `cached: true`, the saved models and their
original `checkedAt`. The optional `refreshStatus` reports the failure or `empty`.
Without a saved directory, the response reports the discovery status directly.

`scope` distinguishes an account's `available` directory, the native
`configured` directory, and a shipped `builtin` directory. Neither a configured
nor a builtin directory proves that every entry can be used by the account.
Native model IDs, aliases and provider prefixes are preserved. In particular,
Claude Code aliases can refer to models selected in native settings.
Claude Code labels show the concrete `resolvedModel` returned by native
initialization, when available (for example, `claude-opus-5-5`).
When the native default alias resolves to another listed model, the picker
shows that model once and keeps the separate Agent default choice. Provider
counts exclude that empty default choice. The native catalog retains both
aliases so saved selections still display and execute correctly.
Existing Global chats and workflow session panels use the same label resolver
for their input toolbar and tooltip. They keep the saved native selector for
continuation; when discovery has no matching entry, the saved ID is displayed
unchanged rather than inferring a different model.
The selection still submits the original native value, such as `opus` or a
context-window suffix, so display metadata does not change CLI execution.
Older CLI responses without `resolvedModel` keep their original labels. Optional
context limits, input modalities and reasoning efforts are returned only when
the native discovery response provides them. Codex includes hidden entries.

The Claude Code directory comes from the installed CLI's native selectors,
independently of Studio's Claude OAuth provider directory. The latter can
contain a provider API result or a cached fallback preset. Its model count and
IDs must not be copied into native discovery or used to infer CLI availability.

## Adapters

| Agent | Native discovery | Scope |
| --- | --- | --- |
| Codex | App Server `initialize` then paginated `model/list` | available |
| Claude Code | Stream JSON control initialization, with no prompt or persisted session | available |
| Pi | `--list-models` | available |
| Grok | Isolated `agent --no-leader stdio`: initialization model state and `x.ai/models/list`; older transport fallback to `models` | available; builtin when the text CLI advertises defaults without authentication |
| OpenCode | `models` using its connected providers/configuration | configured |
| Cursor | `models` | available |
| Antigravity | `models` | available |
| Qoder | `--list-models` | available |
| Qwen, Kimi, CodeBuddy | ACP `initialize` and `session/new` selectors | configured |
| Copilot | SDK transport `models.list` with Content-Length framing | available |
| DSH | Native `acp` profile selectors | configured |
| ZCode | Exact desktop `builtinProviderModelRules` IDs; native option rules supply reasoning levels | builtin |

ACP discovery can create an empty native session to obtain its selectors. It
never sends `session/prompt` or accepts permission/tool/filesystem callbacks. It
closes the native session when the agent advertises that capability, then stops
the discovery process. Native CLI plugins and configuration are still native
code and may execute during initialization. DSH's native ACP profile can differ
from the Web profile used by Studio runs. ZCode installations without a supplied
builtin provider config return `unsupported` rather than an invented directory.
Grok discovery uses only initialization and model-list requests; it does not
create a native session or attach to the user's running Grok leader. Its native
model metadata supplies the supported reasoning efforts, ordered from low to
high for the Studio selector.

ZCode resolves `reasoningLevel` from its native model, API, provider-site,
template and provider rule layers, including personal and manual overrides.
Regex rules describe capabilities of existing models; they do not add model IDs
to the directory. Choices vary by model: for example, GLM-5.3 can offer
`low`/`high`/`max`, while GLM-5-Turbo can offer `disabled`/`enabled`.

## Implementation

Shared orchestration and bounded transports live in
`packages/server/src/modules/coding-agents/services/models`. Each agent owns its
adapter in `services/<agent>/models.ts`. Platform command discovery is injected
from the existing Coding Agent service entrypoint, including desktop PATH
resolution, Windows command shims and ZCode desktop resources. Runtime scratch
directories are created under the Studio data home and removed after discovery.

At most three discoveries run concurrently. Each child process has a 20-second
total deadline and a 4 MiB output limit. Cleanup kills its process tree.
Studio saves the picker directory under `coding-agent/model-catalog` in its
state directory, keyed by the native runtime and CLI home/configuration paths.
It survives restarts and has no time limit. Explicit refresh atomically replaces
the file only when the nonempty list or its public metadata changes. Refresh
after changing login or configuration in the same CLI home.

Runtime and preset checks never use the file. Live discovery retains its
bounded in-memory cache for 60 seconds on success or empty results and 5 seconds
on failure, scoped to the native environment and known local file metadata.
Neither the saved directory nor the response includes credentials,
account objects, raw native configuration, CLI diagnostics, prompts or upstream
provider error bodies.

### Bot preset saves

The settings form sends all presets. The server checks access, installation
and mode even for unchanged entries. For an existing ID whose global runtime,
profile, provider, model and effort still match the stored selection, it skips
model discovery. A fully native default needs no model lookup. New or changed
choices are validated concurrently before a single revision-checked write.

For CLI-backed agents and global plugins, a save can use a successful server
catalog less than 15 minutes old if a refresh times out or is still pending
one second after it started. The catalog must confirm the visible model (or
native default for an effort-only choice) and the requested effort. Timeouts
never renew that age. Completed results, including removals and authentication
errors, supersede earlier results. Built-in catalogs are separated by runtime,
CLI environment and known local auth/config metadata. Plugin snapshots belong
to one registration, user and profile. External account changes can remain
invisible until a refresh completes. ZCode reads local configuration directly.

A browser cache cannot authorize a save. Without confirmation, validation
allows one retry after a fast timeout within a five-second discovery budget.
If still unverified, the API returns HTTP 409 with `PERSON_NATIVE_MODEL_TIMEOUT`
and writes nothing. The picker can finish its probe and the user can retry or
choose the native default. Manual refresh, execution and provider-scoped model
checks do not use this fallback.

The client API helper is `fetchCodingAgentModels({ agent?, refresh? })` in
`packages/client/src/api/coding-agents.ts`.

## New chats in global mode

The new-chat composer uses this endpoint for the selected global Coding Agent.
Its model list is independent of Hermes Profile providers, aliases and custom
models. Hidden entries are omitted. The default entry leaves model selection to
the native CLI; an explicit selection applies to this conversation. Choices are
remembered per agent, separately from scoped-mode settings. Discovery failures
leave the native default available, and the picker offers a refresh action.

Desktop, Web and App read the same directory when the picker opens. They share
in-flight reads and keep visible controls populated during a refresh. No native
directory is restored from client storage. Plugin catalogs remain Profile-scoped.
Discovery does not block starting a conversation with native defaults or a
remembered selection. The picker uses one loading indicator on its refresh button.

The reasoning selector uses the selected model's native `reasoningEfforts`.
Antigravity and Cursor encode effort in native model IDs. Discovery retains all
literal IDs and adds `modelFamily`, `modelFamilyName`, and `reasoningEffort`.
The picker shows one row per family, with only its discovered effort variants;
Fast and Thinking remain separate families. A native alias without an effort
suffix supplies a default choice when present. Otherwise, each offered choice
maps to a real fixed-effort ID, including families with just one read-only level.
The session reasoning-effort API supports paired updates with both
`reasoningEffort` and the target native `model`. The server
validates that the IDs belong to the same family and persists/broadcasts them
together. Failed writes restore both values. Fixed Antigravity variants launch
with `--model` alone; conflicting model/effort pairs are rejected before launch.
CLI adapters can supplement native model metadata with explicitly advertised
`--help` choices; Pi only applies these to models whose native table supports
thinking. ACP thought-level choices describe its current model and are attached
only to that model. Without advertised choices, Studio cannot offer a validated
effort selector; this does not establish that the model cannot reason. Some
agents fix their effort internally or do not expose it through discovery.
The new-chat draft allows model and effort selection before starting. Created and
restored global Coding Agent single chats also allow switching native models
(including reverting to the Agent default) and supported reasoning efforts
mid-conversation while preserving the native session ID, unless a plugin Agent
explicitly sets `features.modelSwitching: false`. Refreshing native capabilities
never clears a saved effort. Subsequent global messages apply the updated native
model ID and reasoning effort.
Scoped Coding Agent single chats allow effort changes using the selected model's
supported levels, and subsequent messages use the updated effort.

## Group chat and workflows

Group-chat members and workflow nodes use the same Model / Global launch modes
and shared model dialog. Model mode selects a Studio Profile provider and model;
Global mode selects a native CLI model while retaining its native provider and
credentials. Global model and effort choices use the same cached discovery as
single-chat drafts, including effort-to-model-ID mapping for Cursor and
Antigravity. Switching modes in an editor retains each mode's selection.

Global group members, Agent presets and workflow nodes persist their native
model and advertised reasoning effort. Their editors allow changes before the
next run; workflow run snapshots remain read-only. Both normal and recursive
workflow execution forward these selections, and workflow sessions display the
saved effort. Empty selections use native defaults. Legacy scoped settings for
global-only agents are cleared rather than passed to a native CLI.

Older Global workflow nodes retained a Studio `provider` alongside ignored
Model-mode values. Loading or executing these nodes clears their model and effort
before enabling native overrides, preserving their original native defaults.
Saving persists the migrated values. New Global workflow selections must omit
`provider` or set it to an empty string; their native model and effort are kept.
Kimi's advertised `off` / `on` thought levels are stored and forwarded unchanged
by workflow nodes, group members and Agent presets.

Global runs carry the chosen model and reasoning effort through session storage
and resumed runs while retaining native authentication and provider settings.
CLI agents receive native flags, and ACP agents receive native session model and
thought-level configuration before prompting. ZCode selects builtin models via
a private provider-config overlay without changing the user's native settings.
The overlay also carries the selected ZCode `options.reasoningLevel`, validated
against that provider/model's native enum. Grok receives `--reasoning-effort`.
