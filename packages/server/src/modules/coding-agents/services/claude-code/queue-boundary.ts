import { readFileSync } from 'node:fs'

// Static command. No paths, credentials, tool inputs or queued text are interpolated
// into the shell. Only the Studio-managed child receives the per-turn marker path.
const hook = [
  "const fs = require('node:fs'), marker = process.env.EKKO_CLAUDE_QUEUE_BOUNDARY",
  "const event = JSON.parse(fs.readFileSync(0, 'utf8'))",
  "if (!marker || event.agent_id || !event.session_id) process.exit(0)",
  "if (event.hook_event_name === 'SessionStart') fs.writeFileSync(marker + '.ready', event.session_id, {flag:'wx', mode:384})",
  "if (event.hook_event_name !== 'PostToolBatch') process.exit(0)",
  "try { if (fs.readFileSync(marker + '.ready', 'utf8') !== event.session_id) process.exit(0); fs.renameSync(marker, marker + '.reached') } catch { process.exit(0) }",
  "console.log(JSON.stringify({continue:false}))",
].join('; ')

export function claudeQueueHooks(existing?: unknown) {
  const hooks: Record<string, unknown> = existing && typeof existing === 'object' ? { ...existing } : {}
  for (const event of ['SessionStart', 'PostToolBatch']) {
    const previous = hooks[event]
    hooks[event] = [
      ...(Array.isArray(previous) ? previous : []),
      { hooks: [{ type: 'command', command: `node -e "${hook}"`, timeout: 5 }] },
    ]
  }
  return hooks
}

export function claudeBoundaryReady(marker: string, version: string, sessionId: string): boolean {
  // Conservative minimum: the first CLI build tested end-to-end with this adapter.
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!parts || Number(parts[1]) !== 2 || Number(parts[2]) < 1
    || (Number(parts[2]) === 1 && Number(parts[3]) < 348) || !sessionId) return false
  try { return readFileSync(marker + '.ready', 'utf8') === sessionId } catch { return false }
}
