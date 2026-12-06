const cacheKey = 'studio.star-invitation.v1'
const startKey = 'studio.star-invitation.window-start'
const delay = 30 * 60_000

export function remainingStarInvitationDelay() {
  const now = Date.now()
  let started = now - performance.now()
  try {
    // Reloading the same window keeps its timer. A new window starts its own.
    const saved = Number(sessionStorage.getItem(startKey))
    if (saved > 0 && saved <= now) started = saved
    else sessionStorage.setItem(startKey, String(started))
  } catch { /* The current page can still keep time. */ }
  return Math.max(0, delay - (now - started))
}

// Web Locks are unavailable on plain HTTP LAN deployments. A read-write
// IndexedDB transaction also gives one window at a time access to the claim.
function claimOnHttp(claim: () => void) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(cacheKey, 1)
    open.onerror = () => reject(open.error)
    open.onupgradeneeded = () => open.result.createObjectStore('claims')
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('claims', 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      tx.objectStore('claims').get(cacheKey).onsuccess = claim
      db.close()
    }
  })
}

export async function showStarInvitationOnce(canShow: () => boolean, show: () => void) {
  function claim() {
    try {
      const state = JSON.parse(localStorage.getItem(cacheKey) ?? '{"shown":0}')
      if (state.shown !== 0 || !canShow()) return
      // Keep the v1 record readable by older open tabs, including snoozed users.
      localStorage.setItem(cacheKey, JSON.stringify({ turns: [], shown: 1 }))
      show()
    } catch { /* Skip the optional prompt if its one-time marker cannot be saved. */ }
  }

  try {
    if (navigator.locks) await navigator.locks.request(cacheKey, claim)
    else await claimOnHttp(claim)
  } catch { /* An unavailable storage lock cannot safely claim the prompt. */ }
}
