import { readOfflineIdentity } from './swAccountQueue'
import { SESSION_LOCK_WAIT_MILLISECONDS, SESSION_REFRESH_LOCK, SESSION_REFRESH_PATH, SESSION_RENEWAL_REFUSED_STATUSES,
  SESSION_RENEWAL_UNAVAILABLE_MESSAGE } from './config/session'

// The worker's check of who is signed in. A page renews an access token that has run out and carries on, and the
// worker does the same: under the lock the pages hold for their own renewal, and only if the session still does
// not work once the lock is the worker's. A renewal the server refuses means nobody is signed in. One that
// cannot be made is an error, so that drafts wait for the next attempt and the sign-in is left alone.
export function createSessionIdentity({ fetchFn, renewalFetch, locks, lockWait = SESSION_LOCK_WAIT_MILLISECONDS }) {
  async function renewalAccepted() {
    const response = await renewalFetch(SESSION_REFRESH_PATH, { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: '{}' })
    if (response.ok) return true
    if (SESSION_RENEWAL_REFUSED_STATUSES.includes(response.status)) return false
    throw new Error(SESSION_RENEWAL_UNAVAILABLE_MESSAGE)
  }

  async function renewInTurn() {
    const session = await readOfflineIdentity(fetchFn)
    if (!session.lapsed) return session.identity
    if (!(await renewalAccepted())) return null
    return (await readOfflineIdentity(fetchFn)).identity
  }

  return async function sessionIdentity() {
    const session = await readOfflineIdentity(fetchFn)
    if (!session.lapsed) return session.identity
    if (!locks) throw new Error(SESSION_RENEWAL_UNAVAILABLE_MESSAGE)
    return locks.request(SESSION_REFRESH_LOCK, { signal: AbortSignal.timeout(lockWait) }, renewInTurn)
  }
}
