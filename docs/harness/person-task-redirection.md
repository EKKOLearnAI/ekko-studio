# Correct a task in its existing conversation

When users message the main Bot, the Bot compares each follow-up with the
saved goal and conversation. The Bot submits compatible additions through
`continue`. Studio saves them in the task queue and automatically requests
safe insertion when the current worker offers it for that input. If the
capability arrives during startup, only the original worker can claim the input.
Without a suitable capability, additions stay queued in order.
A replacement instruction stops the current execution and then sends the latest
request in the SAME task, Agent, workspace and native conversation. Never create
or switch to another conversation as part of correction, clear history, or ask
the user to choose an internal mode. Independent verifier sessions and scheduled
occurrences keep their existing lifecycle; they are not correction branches.

Manual messages sent from task details through POST
`/api/studio/person/tasks/:id/chat` always append through the existing continuation
service. This endpoint does not call the Bot model, interpret correction/stop
intent, cancel earlier inputs or change the saved goal. It retains input,
ownership, revision, conversation and queue checks, and the previous append
idempotency key format. Manual input waits for the active worker by default.
The task drawer offers a separate safe insertion action for each eligible
message alongside the existing insertion and removal controls.

## Safe insertion

The queue snapshot maps eligible message IDs to native turns in
`safeInsertRunIds`. Send `safe_queue_id` and `expected_run_id` with the usual
task revision, execution ID and idempotency key. Omit `queue_id` so an older
host cannot dispatch an immediate interruption. Acceptance and verification
cycles and pending redirections keep their own execution boundaries.

Native steering consumes a confirmed input in the same turn and returns
one result through the original worker, using the latest callback context.
An explicit rejection leaves the input queued. An unconfirmed delivery
requires checking the conversation before resending. For a native tool
boundary the runner waits for termination before starting the selected
follow-up in the same conversation. An unavailable boundary never triggers
an automatic immediate interruption.

## Manual follow-up result context

Task-detail input still returns to the owning Bot after execution. The trusted
HTTP entry records the normalized manual input on that execution's delivery
outbox, inside the admission transaction. The record is durable across pending
queue promotion, idempotent retries and callback recovery. It does not rewrite
the task title, saved goal, acceptance criteria or role route, and is removed
from any origin reused for later Bot work or schedules.

The callback includes the manual request's execution id, complete text and
attachment blocks, plus the returned execution's status, output and error. Its
continuation history includes the manual request after the older Bot context.
The Bot is told to report this user adjustment and its result, and not to treat
a changed target as an error solely because the saved title or original request
differs. Genuine failures still require accurate reporting. Explicit acceptance
and flow instructions remain active; a conflict with saved criteria must be
reported as a scope conflict rather than silently rewriting those criteria.
Linked verification callbacks carry the associated development execution's
manual request as context while retaining their own execution identity.

Ordinary result callbacks present the saved dispatch as historical data before
recent conversation evidence. The final input is the host receipt. Follow-up
tasks do not inherit the receipt as a new user message.

## Explicit cancellation

The Bot stop control and the task-detail Stop button record the stop on the
execution before aborting the worker. After acknowledgement, the Bot can report
the stop once with no tools, memory writes or wait dependencies. The latest
stop replaces earlier undelivered failure and interruption reports for that task.
If the worker has already failed or been interrupted, the Bot can stop outstanding
reports without changing the recorded outcome or producing another notification.

Stop in the main Bot composer silences the task whose result is being reported
and stops work dispatched by the interrupted turn. Studio matches the active
delivery claim and the turn ID within the owning conversation. It cancels the
affected tasks' uncommitted reports in the same transaction as the worker stop.
The cancellation survives native acknowledgement, retries and restart. A tool
still validating a dispatch checks the turn signal before committing. Other
tasks retain their results, even when their titles match. Execution history,
committed receipts and future schedule triggers remain intact.

The stopping turn and background callbacks cannot restart the stopped task.
A new user turn or task-detail message can resume it after acknowledgement.
An existing schedule retains its future triggers. Runtime interruptions and
direction corrections keep their own recovery paths.

## Stop before sending in the same conversation

One transaction saves the latest goal, title and requirements revision, cancels
old pending inputs and undelivered result callbacks, fences old active runs and
saves one replacement turn with the ORIGINAL execution session_id. It does not
create a session or change native session identity. If a task has never had an
execution conversation, its first turn provisions that single conversation.

The per-task `person_task_redirects` outbox blocks promotion, scheduler claims
and schedule dispatch until old workers, linked verification and active old
result handlers have confirmed termination. Native stop failures retain the
request for retry. The runner also waits for the previous task handler to finish
before claiming another turn, preventing session-level stop operations from
reaching the new request. A sent abort or terminal display event alone does not
satisfy the barrier.

Once released, the runner prepends an authoritative complete current brief to
the latest user input, explicitly superseding conflicting old instructions while
retaining applicable history and artifacts. The visible message is the ordinary
user input, preserving attachment blocks; host routing text stays out of chat.
Old answered questions are not promoted into the new authoritative brief.

Consecutive accepted corrections replace earlier pending requests in the same
session. Version checks and generations reject stale operations and late events.
Idempotent replay cannot replace newer requirements. Compatible additions wait
behind the correction in that same conversation. Explicit Stop cancels the saved
request and never revives it when an earlier stop completes.

Old result callbacks are cancelled and their handlers must unwind. Task changes
recheck callback authorization inside their transaction after asynchronous
capability validation. Independent tasks and newer main-Bot user turns are not
cancelled by a broad main-session stop.

## Conversation and UI continuity

The original conversation remains mounted and its full user/assistant history
stays visible. An earlier execution link preserves its historical receipt and opens the same
chat history; task controls still act on the current execution. A fresh observed revision can submit through that same
conversation after requirements change. No filtering hides correction-created
sessions, and no automatic session-switch code masks a split conversation.
Existing independently started/scheduled conversations remain browsable. A truly
separate obsolete conversation remains read-only; existing split history from the
previous implementation is not silently deleted or merged. A correction-created
empty split session that has never started is blocked before promotion/dispatch;
the saved latest request is retained and its original conversation binding needs
explicit repair. Already executed historical conversations are preserved.

## Boundaries and validation

Ownership, workspace, resource and stage checks remain authoritative. Closed
or expired stage tasks and fixed legacy role routes are not implicitly revived.
Correct the development task, not its linked independent verifier. Acceptance
retains criteria/presets and starts a fresh acceptance snapshot for corrected
requirements; its evidence history is not rewritten.

Main Bot messages still use its existing admission queue while that Bot is busy.
The task input endpoint works independently. Detached external work still relies
on the native runtime's termination guarantee; performed actions cannot be undone
by host cancellation.

Run person-task-redirection and person-task-input service tests, both acceptance
regression suites, person-manual-result, person-task-return-convergence,
person-chat-stop, person-task-wait, person-result-prompt and person-task-redirection Playwright
tests. Check actual
session identity, uninterrupted history/composer, latest authoritative input,
stop/unwind barriers, stale callbacks, retries and same-direction queue behavior.
