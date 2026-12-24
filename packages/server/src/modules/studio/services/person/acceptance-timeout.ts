// Zero is reserved for cycles that have not started. Preserve the distinction
// when carrying a cycle into a repair or recovering interrupted task inputs.
const NO_DEADLINE = -1

export function acceptanceDeadline(saved: number, timeoutMinutes?: number) {
  if (saved !== 0) return saved
  return timeoutMinutes === undefined ? NO_DEADLINE : Date.now() + timeoutMinutes * 60_000
}

export function acceptanceDeadlineExpired(deadline: number) {
  return deadline !== NO_DEADLINE && deadline <= Date.now()
}

export function acceptanceRunMinutes(deadline: number, taskTimeoutMinutes: number) {
  if (deadline === NO_DEADLINE) return taskTimeoutMinutes
  const remaining = Math.max(0.001, (deadline - Date.now()) / 60_000)
  return taskTimeoutMinutes === -1 ? remaining : Math.min(taskTimeoutMinutes, remaining)
}

export function scheduleAcceptanceTimeout(deadline: number, expire: () => void) {
  if (deadline === NO_DEADLINE) return
  return setTimeout(expire, Math.max(0, deadline - Date.now())).unref()
}
