import { ref } from 'vue'
import type { Router } from 'vue-router'
import { eligibleOnEntry, recordStarUsage } from '@/utils/star-invitation'

export const historyListVisit = ref(0)
export const pendingInboxQuiet = ref(false)
let sequence = 0

export function enterHistoryList(router: Router) {
  const visit = ++sequence
  historyListVisit.value = eligibleOnEntry() ? visit : 0
  void router.push({ name: 'hermes.history', state: { starListVisit: visit } }).then(failure => {
    if (failure && historyListVisit.value === visit) historyListVisit.value = 0
  })
}

export function isCurrentListVisit(router: Router) {
  return historyListVisit.value !== 0 && router.options.history.state.starListVisit === historyListVisit.value
}

export function observeStudioUse(router: Router) {
  let day = ''
  function activity() {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return
    const now = new Date()
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-')
    if (day === today) return
    day = today
    void recordStarUsage(today).then(saved => { if (!saved && day === today) day = '' })
  }
  const forgetVisit = () => { historyListVisit.value = 0 }
  const stopRoute = router.afterEach((_to, _from, failure) => {
    if (!failure && !isCurrentListVisit(router)) forgetVisit()
  })
  window.addEventListener('popstate', forgetVisit, true)
  for (const event of ['focus', 'pointerdown', 'keydown']) window.addEventListener(event, activity, true)
  document.addEventListener('visibilitychange', activity)
  activity()
  return () => {
    stopRoute()
    forgetVisit()
    window.removeEventListener('popstate', forgetVisit, true)
    for (const event of ['focus', 'pointerdown', 'keydown']) window.removeEventListener(event, activity, true)
    document.removeEventListener('visibilitychange', activity)
  }
}
