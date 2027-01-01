import { execFile, type ChildProcess } from 'node:child_process'

const KILL_GRACE_MS = 2_000

/**
 * Stop a command together with the processes it started.
 *
 * On POSIX the child must have been spawned with `detached: true`, so that it
 * leads its own process group. Whatever still runs after the grace period is
 * killed, and the output pipes are closed: a descendant that left the group
 * would otherwise hold them open and the child would never emit `close`.
 */
export function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  const windows = process.platform === 'win32'
  // A group that never existed (ESRCH) has nothing to SIGKILL, and its id may be reused.
  let groupGone = false
  if (windows) {
    // After the root exited its PID may belong to an unrelated process, so taskkill must not target it.
    if (!hasExited(child)) {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: KILL_GRACE_MS }, error => {
        if (error && !hasExited(child)) child.kill()
      })
    }
  } else {
    groupGone = signalProcessGroup(pid, 'SIGTERM') === 'gone'
  }
  const forceTimer = setTimeout(() => {
    if (windows) {
      // The taskkill callback may never fire; do not wait for it to stop a root that is still running.
      if (!hasExited(child)) child.kill()
    } else if (!groupGone) {
      signalProcessGroup(pid, 'SIGKILL')
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }, KILL_GRACE_MS)
  child.once('close', () => {
    // Descendants with their own output can outlive the pipes. Once the group is
    // empty its id may be reused, so do not signal it again.
    if (windows || signalProcessGroup(pid, 0) !== 'alive') clearTimeout(forceTimer)
  })
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** `gone` means no process group with this id exists (ESRCH). */
function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): 'alive' | 'gone' | 'failed' {
  try {
    return process.kill(-pid, signal) ? 'alive' : 'gone'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'failed'
  }
}
