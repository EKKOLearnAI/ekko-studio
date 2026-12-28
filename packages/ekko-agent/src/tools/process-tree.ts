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
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, error => {
      if (error) child.kill()
    })
  } else {
    signalProcessGroup(pid, 'SIGTERM')
  }
  const forceTimer = setTimeout(() => {
    if (process.platform !== 'win32') signalProcessGroup(pid, 'SIGKILL')
    child.stdout?.destroy()
    child.stderr?.destroy()
  }, KILL_GRACE_MS)
  child.once('close', () => {
    // Descendants with their own output can outlive the pipes. Once the group is
    // empty its id may be reused, so do not signal it again.
    if (process.platform === 'win32' || !signalProcessGroup(pid, 0)) clearTimeout(forceTimer)
  })
}

/** Returns false when the group has no processes left. */
function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-pid, signal)
  } catch {
    return false
  }
}
