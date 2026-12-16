# Tool-Boundary Queue Insertion

Updated 2026-12-16

## Current behavior

In single chat, the arrow interrupts the foreground turn immediately. A shield
appears beside it only when the active runtime offers a safe boundary. The
shield can submit text inside the active turn or start a new user turn after
a native batch hook releases the previous one.

- Ekko and compatible Hermes workers can interrupt a model request and let an
  already dispatched batch of tools finish.
- Pi uses the Studio extension's native `turn_end` callback. Claude Code uses
  `PostToolBatch` after a successful `SessionStart` handshake on a tested CLI
  version. A request during generation waits for a batch or natural completion.
- Codex uses app-server v2 for both permission modes on verified CLI versions
  (0.177.4 or newer). Studio waits for outstanding tool items to finish
  before dispatch. A `turn/steer` response and the matching completed
  `userMessage` must identify the same turn. Other versions keep the
  existing approval or exec transport.
- ACP v1 adapters and plugins negotiate `_meta.steering.supported` per connection.
  Built-in ACP sessions wait for terminal updates for all active tools
  before sending, so Copilot can finish a foreground command.
  Only an `injected` outcome on `_session/steering` confirms delivery. A
  `promptRequired` reply leaves the input in place. Studio's private DSH
  adapter acknowledges a native steer when the agent claims that message.
- Plugins can opt into same-turn delivery via `registerSteering` or use
  `registerAcpSteering` for a negotiated ACP prompt. OMP 19.7+ uses its
  native input hook to enqueue a non-interrupting user aside for the next step.
  MiniMax Code also supports a negotiated `mcode/session/steer` method.
  Studio records early plugin confirmations after pending tool results. These paths accept
  plain text only. Commands, attachments and incompatible launch settings
  retain the existing queue and interrupt options.
- Plugins can opt in per run through `ctx.queueInsertion?.registerToolBoundary()`.
  The plugin finishes the batch and returns a normal result before Studio
  starts the selected message. Other adapters retain the interrupt action.

The `run.queued` and resume snapshots carry `safe_insert_run_id` for eligible
messages. A safe `insert_queued_run` uses `mode: "safe"`, `safe_queue_id`, and
`expected_run_id`. Omitting the legacy `queue_id` prevents older hosts from
interrupting on a safe request. Refusal leaves the queue intact. Legacy
requests without a mode retain each runtime's original behavior.

During native delivery the queue snapshot sets `steering_pending` on the
selected item. The item cannot be removed after dispatch. A successful
`run.queued` event carries `dequeued_queue_id` and `steered: true`. Clients
close the current assistant segment and continue streaming under the same
turn. A lost receipt removes the pending item and reports
`delivery_unconfirmed` without resending. Explicit rejection keeps FIFO
order. No safe request falls back to an immediate interruption.

The following design notes describe the original rollout and alternatives
considered before per-turn capability negotiation.

## Historical design for stopping before a new turn

Studio already has a message queue. While a session is busy, a new user message
is added to `SessionState.queue`, the client receives `run.queued`, and the
message is started after the active run ends. The current queue does not ask the
active run to stop, so a long agentic run may perform many more model and tool
rounds before the queued message is processed.

The desired behavior is different from steering:

```text
current user turn
  -> model response
  -> current tool batch
  -> stop current turn
  -> queued user message starts a new turn
```

The queued text must remain a user message with its own turn identity. This
preserves role ordering, native Coding Agent session history, usage accounting,
and the user's ability to see exactly where the new request entered the
conversation.

## Terminology

- **Active turn**: the run currently owned by a Studio chat session.
- **Tool batch**: all tool calls emitted by one assistant/model response. A
  batch may execute sequentially or concurrently.
- **Tool boundary**: the point after that batch has resolved and before the
  runtime starts another model request.
- **Boundary stop**: a foreground-only stop requested for queue insertion.
- **Hard stop**: the existing explicit user abort, which may cancel an active
  tool and background work immediately.
- **Strict boundary**: the runtime itself makes the stop decision before its
  next model request.
- **Best-effort boundary**: Studio observes an external event and interrupts a
  child process; the child may already have started its next model request.

## Goals

- Reuse the current FIFO queue and add an explicit insertion arrow to each
  eligible queued message.
- Keep ordinary sends as ordinary FIFO queue operations until the user clicks
  the arrow.
- Stop immediately when no tool batch is executing.
- Never interrupt a tool call merely because a new message was queued.
- Never issue another model request after a strict runtime reaches the selected
  tool boundary.
- Submit the dequeued message through the normal run path as a new user turn.
- Support Hermes Agent and Ekko Agent, including their Global Agent chat
  surfaces, through one capability-based server contract. Support Claude Code,
  Codex, and Pi through immediate process interruption and native resume.
- Keep explicit hard stop behavior available while a boundary stop is waiting.
- Preserve already-detached background delegations unless the user explicitly
  requests a hard stop.
- Make request, boundary, terminal, and dequeue ordering observable and
  testable.

## Non-Goals

- Do not implement this by calling Hermes `/steer` or `/queue`.
- Do not use Codex `turn/steer`; it changes the active turn rather than creating
  a new user turn.
- Do not inject queued text into tool results or model context.
- Do not persist every queue transition to the messages table.
- Do not make the in-memory queue durable across a server restart in the first
  implementation.
- Do not change explicit slash-command behavior while a run is active.
- Do not treat detached background agents as part of the foreground tool batch.
- Do not claim strict Codex behavior until the runtime exposes and Studio tests
  a synchronous pre-model boundary.

## Current Behavior

### Server Queue

`packages/server/src/modules/studio/sockets/chat-run.ts` enqueues a `QueuedRun`
when `state.isWorking` is true. `dequeueNextQueuedRun()` removes the head and
passes it back through `handleRun()`. The queued user message therefore already
has the correct normal-turn execution path.

Natural completion in Hermes Bridge and Ekko Agent handlers dequeues the next
run. `markAbortCompleted()` also dequeues after an explicit abort. The
implemented coordinator adds the safe request that ends the active turn at a
tool boundary after the user clicks the insertion arrow.

### Hermes Agent

The Python Agent Bridge receives synchronous `tool_start_callback` and
`tool_complete_callback` calls, but TypeScript reads those events by polling
Bridge output. A TypeScript listener cannot provide a strict boundary: Hermes
may return from the callback and begin its next model iteration before Studio
observes `tool.completed`.

Hermes does have a useful internal boundary. Its conversation loop invokes
`_execute_tool_calls(...)`, then continues to the next loop iteration. A
Bridge-owned post-tool-batch hook can set the foreground interrupt state after
`_execute_tool_calls(...)` returns and before the next provider request.

### Ekko Agent

`packages/ekko-agent/src/runtime/runtime.ts` owns the full loop:

```text
model request -> assistant tool calls -> execute tool calls -> next loop step
```

The runtime currently receives an external `AbortSignal`, but it has no
session-scoped method for requesting a graceful boundary stop. Because Studio
owns Ekko Agent, this method can be added directly without protocol inference.

### Claude Code

Studio launches Claude Code with `claude -p --output-format stream-json`.
Claude's current `PostToolBatch` hook runs after every tool call in the current
batch has resolved and before the next model request. Returning
`decision: "block"` or `continue: false` stops the agentic loop at that point.
The `--settings <file-or-json>` flag allows Studio to add a per-process hook
without modifying user or repository settings.

### Codex

Studio currently launches `codex exec --json` and observes `item.started` and
`item.completed` JSON lines. These lines are subprocess output, not a blocking
callback. Killing the process after the final observed tool item is useful, but
there is a race in which Codex may already have started the next model request.

Codex App Server exposes `item/completed` notifications and `turn/interrupt`,
but the public contract does not state that a client can atomically pause the
turn between an item completion and the next model request. Migrating transports
alone must therefore not be presented as a strict guarantee.

## User-Visible Semantics

Only explicit arrow clicks arm queue insertion. Clicking an item promotes it to
the queue head and arms one boundary stop for the active run. While that request
is pending, additional rapid clicks are idempotent and the remaining messages
stay FIFO.

Recommended phases:

```text
queued
  -> waiting_for_tool_batch       tool batch is executing
  -> stopping_current_turn        boundary reached or no tool was active
  -> starting_queued_message      old run is terminal
  -> running
```

The queue UI should show a compact state such as “Waiting for current tools to
finish” or “Stopping current response.” It should not expose internal commands
or synthetic hook messages.

If the user presses the existing Stop button, hard stop supersedes the boundary
request and keeps its current immediate-cancellation semantics.

## Shared Server Design

### Session State

Add one run-scoped control object to `SessionState`:

```ts
type BoundaryGuarantee = 'strict' | 'best_effort'
type QueueInsertionGuarantee = 'strict' | 'immediate'

interface QueueInsertionControl {
  generation: string
  runId?: string
  runMarker?: string
  queueId: string
  runtime: 'hermes' | 'ekko' | 'claude-code' | 'codex' | 'pi'
  guarantee: QueueInsertionGuarantee
  phase:
    | 'requesting'
    | 'waiting_for_tool_batch'
    | 'stopping_current_turn'
    | 'terminalizing'
  requestedAt: number
  boundaryReachedAt?: number
}
```

`generation` and the immutable run identity prevent a late tool completion,
hook callback, or child-process exit from stopping the next queued run.

### Runtime Contract

Expose a neutral adapter contract from the run owner:

```ts
type BoundaryInterruptResult =
  | {
      status: 'interrupted_now'
      guarantee: BoundaryGuarantee
    }
  | {
      status: 'waiting_for_tool_batch'
      guarantee: BoundaryGuarantee
      activeToolCount?: number
    }
  | {
      status: 'already_requested'
      guarantee: BoundaryGuarantee
    }
  | {
      status: 'unsupported'
      fallback: 'best_effort' | 'wait_for_natural_completion'
    }

requestBoundaryInterrupt(
  sessionId: string,
  expectedRunId?: string,
): Promise<BoundaryInterruptResult>
```

The method name describes the behavior, not the underlying runtime mechanism.
Hermes, Ekko, and Coding Agent managers implement it independently.

### Queue Trigger

When the insertion arrow is clicked for a normal queued message:

1. Validate that the queue item is a visible user/command item and the active
   runtime is Hermes, Ekko, Claude Code, Codex, or Pi.
2. Promote the selected item to the queue head and emit the authoritative
   `run.queued` snapshot to every page in the session room.
3. Create `QueueInsertionControl` if the active run has no insertion request.
4. Call the active runtime's `requestBoundaryInterrupt(...)` once.
5. Emit the returned phase and guarantee. Repeated clicks reuse the existing
   generation without issuing another runtime request.

Goal-continuation entries and background-delivery entries cannot be selected
for insertion. A selected real queued user message takes priority over them.

### Terminalization And Dequeue

Boundary stop must not call the current hard-abort path wholesale. Hard abort
also interrupts background delegations, settles them as interrupted, and may
destroy a Bridge session. Queue insertion needs a foreground-only terminal
path.

Extract shared flush, usage, workspace-diff, state-reset, and dequeue behavior
into a terminalizer used by:

- natural completion;
- boundary completion;
- hard-abort completion where behavior is currently shared.

For a boundary stop, emit the existing terminal event with explicit metadata:

```ts
{
  event: 'run.completed',
  interrupted: true,
  stop_reason: 'queue_insertion',
  boundary_guarantee: 'strict' | 'best_effort',
  queue_remaining: number
}
```

For Hermes and Ekko, the old run is not a failure. Any assistant text and
completed tool results that existed before the boundary remain in history. The
one-shot coding-agent adapter uses the existing `run.failed` terminal channel
with `interrupted: true`, `stop_reason: "queue_insertion"`, and
`interruption_mode: "immediate"`; clients treat that as an intentional stop.
Both paths then call the existing `dequeueNextQueuedRun()`, which submits the
queued content as a normal new user turn.

### Socket Event

Keep `run.queued` as the authoritative queue-content event and add a small
state event:

```ts
run.queue_insertion.updated
```

Payload:

```ts
{
  event: 'run.queue_insertion.updated',
  session_id: string,
  run_id?: string,
  queue_id: string,
  phase:
    | 'waiting_for_tool_batch'
    | 'stopping_current_turn'
    | 'starting_queued_message'
    | 'cancelled',
  guarantee: 'strict' | 'immediate'
}
```

This event is state, not a chat message, and must not be persisted into model
history.

## Runtime Adapters

### Claude Code, Codex, And Pi: Immediate One-Shot Interruption

The shipped coding-agent adapter does not wait for a tool boundary. It marks
the current one-shot invocation as intentionally stopped, terminates its child
process, waits for the process streams to close so final buffered output is
captured, persists the partial assistant response and workspace diff, then
releases the selected queue item. The next run uses the existing Claude
`--resume`, Codex `exec resume`, or Pi session-file flow.

The run ID check prevents a stale insertion request from stopping a newer run.
Natural child-exit handling is suppressed after the intentional stop so it
cannot emit a second terminal event or dequeue twice.

### Hermes Agent: Strict Bridge Boundary

Add an Agent Bridge action such as:

```text
request_boundary_interrupt(session_id, expected_run_id)
```

The implementation belongs in the Python worker because it is the last Studio
layer that runs synchronously inside the Hermes turn.

Add run-scoped fields to `AgentSession` for:

- current Bridge run ID;
- foreground phase (`model`, `tool_batch`, or `idle`);
- pending boundary generation;
- whether the boundary has been crossed.

When creating the `AIAgent`, install one Bridge-owned post-tool-batch wrapper:

1. Mark the session as `tool_batch` before calling the original
   `_execute_tool_calls(...)`.
2. Let the original method finish the complete batch, including concurrent
   calls.
3. In `finally`, atomically inspect the pending boundary generation.
4. If pending, set a foreground-loop interrupt before returning to the Hermes
   conversation loop.
5. Emit the Bridge control event `run.boundary_interrupt` when the run settles.

The wrapper must be installed once per agent instance and capability-checked
when Hermes is upgraded. It changes no Hermes files and sends no Hermes
instruction. A future public Hermes post-tool-batch callback should replace the
instance wrapper when available.

If the request arrives while the phase is not `tool_batch`, interrupt the
foreground provider call immediately. Do not use the existing broad
`AgentPool.interrupt()` behavior unchanged: that path also suppresses and
interrupts background delegations. Add a foreground-only helper that cancels
the active provider/tool-loop thread without propagating to detached child
agents.

The request and wrapper must use the same lock. If the batch finishes just
before the request acquires the lock, the request observes `model`/`idle` and
performs the immediate stop. If the request wins first, the wrapper consumes
the latch before the next model request. TypeScript `tool.completed` polling is
used only for display and persistence, never as the control signal.

### Ekko Agent: Strict Internal Method

Implement the capability in the Ekko package and expose it through a thin
Studio adapter:

```ts
AgentRuntime.requestBoundaryInterrupt({ sessionId, expectedRunId? })
GlobalEkkoAgent.requestBoundaryInterrupt({ sessionId, expectedRunId? })
```

`AgentRuntime` should own an active-run registry keyed by foreground session and
run ID. Each entry tracks:

- an internal abort controller linked to the host signal;
- current phase (`model` or `tool_batch`);
- the pending boundary generation;
- whether a boundary result has already been emitted.

The current `toolCalls` array is one batch. Even though Ekko executes its calls
sequentially today, a pending boundary is checked after the entire array is
resolved and before the next `for (step...)` iteration starts. This makes the
behavior stable if Ekko later adds parallel tool execution.

At the boundary, return a graceful run result with the runtime-owned finish
reason `boundary_interrupt`, and emit `run.completed` rather than treating the
stop as a model or tool failure. If the phase is `model`, abort the internal
provider request immediately and convert that known internal abort into the
same graceful boundary result. Queue ownership remains outside Ekko Agent;
Hermes Studio maps `boundary_interrupt` to its own `queue_insertion` policy.

Only the matching foreground run is affected. Detached Ekko subagents remain
running. A foreground `delegate_task` that is part of the current batch is
allowed to finish like any other foreground tool.

### Future Claude Code: Strict Hook Boundary

For supported Claude Code versions, add Studio-owned `PreToolUse` and
`PostToolBatch` command hooks through the per-process `--settings` argument. Do
not write `~/.claude/settings.json`, `.claude/settings.json`, or
`.claude/settings.local.json`.

The hook should invoke a Studio helper using an argument array. The helper
contacts a loopback or local-domain IPC endpoint with:

- an unguessable per-child capability token;
- Studio session and run identity;
- the hook's Claude native session ID.

`PreToolUse` announces the tool-call ID before Claude starts the tool.
`PostToolBatch` clears the active batch only after every call has resolved. The
server serializes those phase changes with queue insertion requests. This
avoids treating a running tool as idle merely because its stream-json
`tool_use` event has not reached Studio yet.

At `PostToolBatch`, the endpoint atomically checks the pending boundary
generation. It returns no decision when the run should continue. When a queued
insertion is pending, the helper prints a supported stop decision such as
`{"continue": false, "stopReason":
"studio_queue_insertion:<generation>"}`. Claude Code then ends the loop before
its next model call.

If a queue request wins the race just before `PreToolUse`, the run is already
in the immediate-stop phase. The `PreToolUse` helper must return a supported
stop/deny response so that the not-yet-started tool cannot slip through while
the child interrupt is being delivered. If `PreToolUse` wins first, the tool is
considered active and is allowed to finish before `PostToolBatch` stops the
loop.

Studio must recognize and suppress its own synthetic stop reason so it is not
stored or rendered as assistant content. Other user-configured hooks continue
to run under Claude's normal merge rules.

When the hook-owned phase reports that no tool batch is active, the Coding
Agent manager uses the existing child interrupt path immediately. The native
Claude session ID remains available, so the queued turn starts with the
existing `--resume` flow.

Feature detection is required. If the installed Claude Code does not support
the required hooks, a hook cannot contact Studio, or policy disables the hooks,
the adapter reports `best_effort` and falls back to observed `tool_use` /
`tool_result` events plus child interruption. The UI and logs must not call
that fallback strict.

### Future Codex: Tool-Boundary Capability

For the current `codex exec --json` transport:

1. Track unfinished Codex tool items in `codexToolBlocks`.
2. If a boundary request arrives with no unfinished item, interrupt the child
   immediately.
3. Otherwise latch the request.
4. When the last observed tool item completes, send `SIGINT` once.
5. Preserve the Codex native thread ID and start the queued turn through the
   existing `codex exec resume` path.

This is best-effort because `item.completed` is read after Codex writes it to
stdout. Instrument the time between the item event and process interruption so
the race is measurable.

A later Codex implementation may migrate Studio to App Server for better
lifecycle control and use `turn/interrupt` instead of process signals.
`turn/steer` remains out of scope. The adapter can be promoted to `strict` only
after one of these is true:

- Codex exposes a blocking post-tool-batch hook;
- Codex exposes an atomic “interrupt before next model request” operation; or
- Studio owns tool dispatch and can hold the next model step itself.

App Server item notifications followed by `turn/interrupt` are not, by
themselves, proof of an atomic boundary.

### Direct Non-Agent Runs

For run sources that cannot execute local tools, there is no tool batch to
wait for. Abort their existing `AbortController` immediately and terminalize
the run as `queue_insertion`.

## Capability Matrix

| Runtime | Control point | Initial guarantee | Fallback |
| --- | --- | --- | --- |
| Hermes Agent | Python Bridge post-tool-batch wrapper | Strict | Disable automatic insertion if the runtime hook is incompatible |
| Ekko Agent | Internal runtime method before the next model step | Strict | None; fail the capability test in development |
| Claude Code | Current child-process interruption | Immediate, not tool-safe | Future `PreToolUse` + `PostToolBatch` hook boundary |
| Codex | Current child-process interruption | Immediate, not tool-safe | Future atomic App Server or blocking boundary |
| Pi | Current RPC-process interruption | Immediate, not tool-safe | Future runtime-owned boundary |
| Direct API response | Studio-owned abort signal, no tools | Strict immediate stop | Existing hard-stop mechanics |

## Race And Lifecycle Rules

### Request Versus Tool Completion

The runtime adapter, not Socket.IO display events, decides whether a tool batch
is active. The request and boundary check must be serialized by the runtime's
own lock or event loop.

### Parallel And Sequential Tools

All tool calls already issued in the current assistant response finish. The
runtime does not start another model request and does not execute tools from a
future assistant response.

### Tool Failure

A failed tool call still counts as resolved. Once every call in the batch is
completed or failed, the boundary is eligible.

### Approval And Clarification

A tool waiting for approval has not started executing. A queue insertion should
cancel the pending foreground approval/clarification and stop immediately.
Cleanup must prevent an orphaned promise or a late response from reaching the
next run.

### Queue Editing

If the user removes the only real queued message before the boundary is
crossed, clear the visible insertion state. Runtime boundary requests are
one-way once accepted, so the old turn may still stop. If another real queued
message remains, retarget the insertion state to that queue head. Once the
runtime has crossed the boundary, removing the queue head cannot resume the old
turn; the next remaining item starts, or the session becomes idle.

### Duplicate Requests

One boundary generation may be consumed once. Repeated socket submissions,
reconnect replay, duplicate hook calls, and duplicate tool completion events
must return `already_requested` or no-op.

### Stale Completion

Every callback checks the expected run ID and generation. A late callback from
the prior run must never stop the dequeued run.

### Hard Stop

Hard stop clears the boundary latch and follows the existing abort behavior,
including cancellation of active tools and background work. Late boundary
callbacks become no-ops.

### Background Delegation

Detached background tasks are not active foreground tools. They continue and
may deliver their results later. Queue insertion must not call the existing
background-suppression path. If the currently executing foreground tool is a
synchronous delegation, it finishes before the boundary.

### Server Restart

The first version inherits the current in-memory queue limitation. On restart,
Studio may reattach to the active runtime but cannot reconstruct unsaved queued
messages. Durable queues are a separate design.

## Persistence And Accounting

No database migration is required for the initial version.

- The queued message remains optimistic/in-memory until dequeued, matching the
  current queue.
- Completed tool calls and partial assistant text are flushed before the old
  run terminal event.
- The queued input is persisted once, when its normal run begins.
- Usage already reported by the old run is retained.
- No usage is fabricated for a cancelled provider request.
- Workspace diffs close against the old run before the queued run takes its
  checkpoint.
- Session `end_reason` should not be set to `complete` between the two runs.

If durable queue recovery is later added, persist queue items and boundary
generations in a dedicated table rather than as premature user messages.

## Security And Compatibility

- Construct Claude and Codex invocations with argument arrays.
- Keep helper tokens out of logs, chat events, and process listings where
  practical.
- Bind hook IPC to loopback or a user-private local socket.
- Reject mismatched native session IDs, Studio run IDs, and generations.
- Expire helper tokens when the child exits.
- Do not let a repository-provided hook forge a Studio boundary event.
- Preserve user and managed Claude settings; Studio's temporary hook must merge
  without weakening policy.
- Probe Hermes private-hook compatibility at worker startup and fail closed for
  explicit boundary insertion if the expected callable shape changes.

## Observability

Add structured logs and counters for:

- boundary requested by runtime and guarantee;
- immediate stop versus wait-for-tools;
- boundary reached;
- request-to-boundary latency;
- boundary-to-terminal latency;
- terminal-to-dequeue latency;
- duplicate or stale callbacks;
- Claude hook IPC unavailable or unsupported;
- Codex best-effort interruption delay;
- fallback to natural completion.

Do not log queued message text or hook capability tokens.

## Implementation Phases

### Phase 1: Shared Coordinator And Ekko Agent — Complete

- Add `QueueInsertionControl` and the runtime adapter contract.
- Extract safe boundary terminalization/dequeue behavior.
- Add Ekko's internal `requestBoundaryInterrupt()` implementation.
- Add socket state and client queue-state rendering.

This establishes the contract in a runtime Studio fully owns.

### Phase 2: Hermes Agent — Complete

- Add the Bridge request/action and run identity checks.
- Install the post-tool-batch wrapper and foreground-only interrupt.
- Add runtime compatibility probing.
- Verify detached background delegations continue.

### Phase 3: One-Shot Coding Agents — Complete

- Enable the insertion arrow for Claude Code, Codex, and Pi.
- Persist partial output, stop the child, wait for close, and release the
  selected queued message through the normal run path.
- Preserve native resume identity and identify the stop as immediate.

### Phase 4: Strict Claude Code Boundary — Deferred

- Add temporary `PreToolUse` and `PostToolBatch` settings.
- Add authenticated local hook IPC and helper.
- Detect unsupported or disabled hooks.
- Suppress Studio's synthetic stop marker from chat history.

### Phase 5: Codex Tool Boundary — Deferred

- Evaluate App Server migration separately.
- Replace immediate interruption with a tool-safe adapter only when an atomic
  runtime boundary is available and covered by integration tests.

Immediate insertion is enabled now for all three one-shot coding agents. Future
strict adapters can replace that behavior per runtime without changing queue
or resume semantics.

## Test Plan

### Shared Server Tests

- Clicking a queued user message arms exactly one boundary and promotes it to
  the head.
- Rapid additional clicks do not duplicate the boundary request.
- Goal-continuation entries cannot arm the boundary.
- Boundary completion flushes old output before dequeuing.
- The dequeued item becomes one normal user message.
- Removing the final queued item disarms a pending boundary.
- Hard stop supersedes and clears the boundary.
- A stale run ID or generation cannot affect the next run.
- Workspace diff and usage belong to the correct run.

### Hermes Bridge Tests

- Request during a sequential tool batch finishes the complete batch and makes
  no next model request.
- Request during a parallel batch waits for every active call.
- Request immediately before/after batch completion is race-safe.
- Request during model streaming interrupts immediately.
- Tool failure still reaches the boundary.
- Approval and clarification waits are cleaned up.
- Background delegations are not interrupted.
- Duplicate and stale Bridge actions are no-ops.
- Runtime upgrade/callable mismatch disables the feature clearly.

### Ekko Agent Tests

- `requestBoundaryInterrupt()` during the model phase aborts the provider call.
- The method during a tool batch allows all current calls to finish.
- No model request occurs after the boundary.
- The run returns the graceful runtime-owned `boundary_interrupt` finish reason.
- Foreground session/run matching prevents cross-session interruption.
- Background subagents continue.
- External hard abort retains its stronger behavior.

### Claude Code Tests

- Temporary settings do not modify user or project files.
- `PreToolUse` marks a tool active before execution begins.
- A queue request immediately before `PreToolUse` prevents that tool from
  starting.
- A queue request immediately after `PreToolUse` waits for the batch.
- The helper allows the loop when no boundary is pending.
- The helper stops at `PostToolBatch` when the generation is armed.
- Parallel tool batches finish before stop.
- The synthetic stop reason is neither displayed nor persisted.
- User-defined hooks still run.
- Invalid token/session/run identity is rejected.
- Child exit expires the capability.
- Unsupported hook versions use and report the configured fallback.

### Codex Tests

- No active tool causes immediate child interruption.
- The last observed active item triggers one interruption.
- Multiple or out-of-order item events do not duplicate terminalization.
- Native thread ID survives and the queued turn resumes normally.
- Interruption delay is measured.
- Tests and UI never label the adapter strict.

### Immediate Coding-Agent Tests

- Claude Code, Codex, and Pi all terminalize once and release the queue once.
- Partial assistant output and workspace changes are persisted before dequeue.
- The queued run does not start until the interrupted child streams close.
- A stale run ID cannot stop the current child.

### Client And End-To-End Tests

- Queue state changes render without adding chat messages.
- Reconnect restores the server's current insertion phase.
- Cancelling queued messages updates the boundary state.
- A boundary-stopped turn followed by a queued turn has correct message order.
- Existing explicit Stop and natural queue completion remain unchanged.

Chat-chain implementation must run the focused validation set specified in
`docs/harness/validation.md`.

## Acceptance Criteria

- On Hermes and Ekko, clicking the arrow during a tool batch causes zero
  subsequent model requests in the old turn.
- No active tool is cancelled by explicit queue insertion.
- When no tool is active, the old turn begins stopping immediately.
- The queued text appears exactly once as the next normal user message.
- No slash command, steer marker, tool-result injection, or synthetic hook
  warning enters model-visible history.
- Detached background work is preserved.
- Claude Code, Codex, and Pi expose the arrow and perform immediate interruption;
  the UI does not describe this path as a safe tool-boundary stop.

## Expected Change Surface

Likely implementation touchpoints:

- `packages/server/src/modules/studio/sockets/chat-run.ts`
- `packages/server/src/modules/studio/services/chat-run/types.ts`
- `packages/server/src/modules/studio/services/chat-run/abort.ts`
- `packages/server/src/modules/studio/services/chat-run/handle-bridge-run.ts`
- `packages/server/src/modules/studio/services/chat-run/handle-ekko-agent-run.ts`
- `packages/server/src/modules/hermes/services/bridge/client.ts`
- `packages/server/src/modules/hermes/services/bridge/python/bridge_server.py`
- `packages/server/src/modules/hermes/services/bridge/python/bridge_broker.py`
- `packages/server/src/modules/hermes/services/bridge/python/bridge_pool.py`
- `packages/ekko-agent/src/runtime/runtime.ts`
- `packages/server/src/modules/ekko/services/manager.ts`
- `packages/server/src/modules/coding-agents/runtime/run-manager.ts`
- `packages/client/src/stores/hermes/chat.ts`
- queue-related client components and every locale file
- server, Ekko runtime, Bridge Python, client, and end-to-end tests

## References

- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-usage)
- [Claude Code settings precedence](https://code.claude.com/docs/en/settings)
- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
