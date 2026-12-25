import { mkdir, realpath, symlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** The group runtime has a new config and MCP lease on every turn. Codex needs
 * the original rollout in CODEX_HOME/sessions even when resuming by thread ID.
 * Share only that directory between runs of the same host-issued Agent session. */
export async function linkGroupCodexSessions(runHome: string) {
  const taskHome = dirname(dirname(runHome))
  if (basename(dirname(runHome)) !== 'runs' || basename(dirname(taskHome)) !== 'tasks') {
    throw new Error('Expected a task-specific group runtime directory')
  }
  const sessions = join(taskHome, 'sessions')
  const target = join(runHome, 'sessions')
  await mkdir(sessions, { recursive: true, mode: 0o700 })
  await mkdir(runHome, { recursive: true, mode: 0o700 })
  try {
    await symlink(sessions, target, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
      (await realpath(target)) !== (await realpath(sessions))
    )
      throw error
  }
}
