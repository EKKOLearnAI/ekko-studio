import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))

import { terminateProcessTree } from '../../packages/ekko-agent/src/tools/process-tree'

// Process calls are mocked so the Windows and missing-group paths run on any CI platform.
const PID = 4242
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

class FakeChild extends EventEmitter {
  pid = PID
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kill = vi.fn(() => true)
  stdout = { destroy: vi.fn() }
  stderr = { destroy: vi.fn() }
}

function fakeChild(): FakeChild & ChildProcess {
  return new FakeChild() as FakeChild & ChildProcess
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...platform, value })
}

beforeEach(() => {
  vi.useFakeTimers()
  execFile.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  Object.defineProperty(process, 'platform', platform)
})

describe('terminateProcessTree on Windows', () => {
  beforeEach(() => setPlatform('win32'))

  // Maintainer review on #4161: a descendant keeps the pipes open after the root exited.
  it.each([
    ['exit code', { exitCode: 0 }],
    ['signal code', { signalCode: 'SIGTERM' as NodeJS.Signals }],
  ])('skips taskkill for a root that already exited (%s) but still closes the pipes', (_name, state) => {
    const child = Object.assign(fakeChild(), state)

    terminateProcessTree(child)
    vi.advanceTimersByTime(2_000)

    expect(execFile).not.toHaveBeenCalled()
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.stdout!.destroy).toHaveBeenCalledOnce()
    expect(child.stderr!.destroy).toHaveBeenCalledOnce()
  })

  // Maintainer review on #4161: taskkill stalls and its callback never fires.
  it('bounds taskkill with a timeout and stops a running root at the deadline without the callback', () => {
    const child = fakeChild()

    terminateProcessTree(child)

    expect(execFile).toHaveBeenCalledWith(
      'taskkill.exe',
      ['/PID', String(PID), '/T', '/F'],
      expect.objectContaining({ timeout: 2_000, windowsHide: true }),
      expect.any(Function),
    )
    vi.advanceTimersByTime(1_999)
    expect(child.kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(child.kill).toHaveBeenCalledOnce()
    expect(child.stdout!.destroy).toHaveBeenCalledOnce()
  })

  it('does not kill the handle at the deadline when the root exited meanwhile', () => {
    const child = fakeChild()

    terminateProcessTree(child)
    child.exitCode = 1
    vi.advanceTimersByTime(2_000)

    expect(child.kill).not.toHaveBeenCalled()
    expect(child.stdout!.destroy).toHaveBeenCalledOnce()
  })

  it('falls back to the child handle when taskkill reports an error', () => {
    const child = fakeChild()

    terminateProcessTree(child)
    execFile.mock.calls[0][3](new Error('taskkill failed'))

    expect(child.kill).toHaveBeenCalledOnce()
  })
})

describe('terminateProcessTree on POSIX', () => {
  beforeEach(() => setPlatform('linux'))

  // Maintainer review on #4161: the group is already gone when SIGTERM is sent.
  it('skips the delayed SIGKILL when the group does not exist but still closes the pipes', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    })
    const child = fakeChild()

    terminateProcessTree(child)
    vi.advanceTimersByTime(2_000)

    expect(kill).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalledWith(-PID, 'SIGTERM')
    expect(child.stdout!.destroy).toHaveBeenCalledOnce()
    expect(child.stderr!.destroy).toHaveBeenCalledOnce()
  })

  it('still sends SIGKILL to a group that survives SIGTERM', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const child = fakeChild()

    terminateProcessTree(child)
    vi.advanceTimersByTime(2_000)

    expect(kill.mock.calls).toEqual([[-PID, 'SIGTERM'], [-PID, 'SIGKILL']])
    expect(child.stdout!.destroy).toHaveBeenCalledOnce()
  })

  it('still sends SIGKILL when SIGTERM fails with a different error', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    }).mockReturnValue(true)

    terminateProcessTree(fakeChild())
    vi.advanceTimersByTime(2_000)

    expect(kill).toHaveBeenLastCalledWith(-PID, 'SIGKILL')
  })
})
