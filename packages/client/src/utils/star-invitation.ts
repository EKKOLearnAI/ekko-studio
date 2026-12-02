const cacheKey = 'studio.star-invitation.v1'
export const reminderDelay = 30 * 24 * 60 * 60 * 1000

interface Invitation {
  firstDay?: string
  multipleDays?: boolean
  turns: string[]
  shown: number
  snoozedAt?: number
  newTask?: boolean
}

function read(): Invitation {
  return JSON.parse(localStorage.getItem(cacheKey) ?? '{"turns":[],"shown":0}')
}

// Serialize this one localStorage record between tabs, as Studio does for completion notices.
// With no safe shared storage/lock, skip the optional prompt.
async function change(update: (state: Invitation) => boolean, saved?: () => void) {
  try {
    return await navigator.locks?.request(cacheKey, () => {
      const state = read()
      if (update(state)) {
        localStorage.setItem(cacheKey, JSON.stringify(state))
        saved?.()
      }
      return true
    })
  } catch { return false }
}

export function recordStarUsage(day: string) {
  return change(state => {
    if (!state.firstDay) state.firstDay = day
    else if (!state.multipleDays && state.firstDay !== day) state.multipleDays = true
    else return false
    return true
  })
}

export function recordStarCompletion(key: string, started: number, now = Date.now()) {
  return change(state => {
    if (state.shown === 0 && state.turns.length < 3 && !state.turns.includes(key)) state.turns.push(key)
    else if (state.shown === 1 && state.snoozedAt != null && !state.newTask && started >= state.snoozedAt
      && now >= state.snoozedAt + reminderDelay && !state.turns.includes(key)) state.newTask = true
    else return false
    return true
  })
}

function eligible(state: Invitation, now: number) {
  return state.multipleDays && state.turns.length === 3 && (state.shown === 0
    || (state.shown === 1 && state.snoozedAt != null && state.newTask && now >= state.snoozedAt + reminderDelay))
}

export function eligibleOnEntry() {
  try { return !!eligible(read(), Date.now()) } catch { return false }
}

export function showStarInvitation(quiet: () => boolean, show: (first: boolean) => void) {
  let first = false
  return change(state => {
    if (!eligible(state, Date.now()) || !quiet()) return false
    first = ++state.shown === 1
    return true
  }, () => show(first))
}

export function snoozeStarInvitation() {
  return change(state => {
    if (state.shown !== 1 || state.snoozedAt != null) return false
    state.snoozedAt = Date.now()
    return true
  })
}
