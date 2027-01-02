import { SHARE_REFUSED, SHARED_FILE_LIMIT_BYTES } from './config/sharedReceipt'
import { PRIVATE_CACHE_PREFIX, privateCacheName, privateSessionValid } from './utils/privateStorage'
import { SESSION_ENDED_CODES } from './config/session'

export const isPrivatePath = url => /^\/(api|media|uploads)(\/|$)/.test(url.pathname)
export const publicApiRead = url => url.pathname === '/api/csrf-token' || url.pathname.startsWith('/api/reports/shared/')
const onlineOnly = response => response?.headers.get('X-GearCargo-Online-Only') === '1'
// Keep generated copies, charging, inspections and visit follow-up out of both cache buckets.
const networkOnly = url => /^\/api\/attachments\/\d+\/clean-download$/.test(url.pathname)
  || url.pathname === '/api/vehicles/charging-defaults'
  || /^\/api\/vehicles\/\d+\/(?:charging|electric-review)(?:\/|$)/.test(url.pathname)
  || (/^\/api\/vehicles\/\d+\/expense-records$/.test(url.pathname) && url.searchParams.get('category') === 'charging')
  || (/^\/api\/vehicles\/\d+\/timeline$/.test(url.pathname) && url.searchParams.get('type')?.trim().toLowerCase() === 'charging')
  || url.pathname === '/api/appointments/by-task'
  || /^\/api\/checklists\/[^/]+\/inspections\//.test(url.pathname)
export const cacheablePrivateApi = url => url.pathname.startsWith('/api/') && !networkOnly(url) && !/^\/api\/reconciliation(?:\/|$)/.test(url.pathname) && !publicApiRead(url) && !['/api/auth/', '/api/admin/', '/api/csrf-token', '/api/backup/', '/api/push/'].some(prefix => url.pathname.startsWith(prefix))
const unavailable = () => Response.json({ code: 'PRIVATE_SESSION_UNAVAILABLE', error: 'Sign in online to unlock private data.' }, { status: 409, headers: { 'Cache-Control': 'no-store' } })
export const noStore = response => {
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', 'no-store')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// Unique generation/revision namespaces plus checks before AND after put prevent
// a late old response from repopulating the next account's cache after a purge.
// Refreshes saved copies of the given API paths outside any page, under the
// same scope and expiry guards as a page read. Stops at a response that is
// not OK (an ended session, a server error) or when no private scope is open.
export async function refreshPrivatePaths(privateCache, origin, paths) {
  for (const path of paths) {
    const response = await privateCache.handle({ request: new Request(new URL(path, origin), { credentials: 'include' }), background: true })
    if (!response.ok) return false
  }
  return true
}

const SHARE_PATH = '/__shared_receipt'
const SHARED_AT_HEADER = 'X-Shared-At'
const SHARE_LIFETIME_MILLISECONDS = 15 * 60 * 1000
// Each waiting file can be ten megabytes.
const WAITING_SHARES_LIMIT = 5

export function createPrivateCache({ storage, getState, clientRevision, expire, fetchFn = fetch, now = Date.now }) {
  const current = async scope => { const state = await getState(); return privateSessionValid(state, now()) && state.revision === scope.revision }
  async function scopeFor(clientId, background) {
    const state = await getState()
    if (!privateSessionValid(state, now())) {
      if (state.identity) await expire(state.revision)
      return null
    }
    if (!background && (!clientId || await clientRevision(clientId) !== state.revision)) return null
    return state
  }
  const sharedAt = response => Number(response.headers.get(SHARED_AT_HEADER)) || 0
  // An entry from the earlier worker has no time; it is as old as the session and still readable once.
  const isStaleShare = response => response.headers.has(SHARED_AT_HEADER) && now() - sharedAt(response) > SHARE_LIFETIME_MILLISECONDS
  async function waitingShares(cache) {
    const entries = []
    for (const key of await cache.keys()) {
      const response = await cache.match(key)
      if (response) entries.push({ key, response })
    }
    return entries.sort((first, second) => sharedAt(first.response) - sharedAt(second.response))
  }
  async function dropStaleShares(cache) {
    const entries = await waitingShares(cache)
    const beyondLimit = entries.slice(0, Math.max(0, entries.length - WAITING_SHARES_LIMIT))
    for (const entry of entries) {
      if (isStaleShare(entry.response) || beyondLimit.includes(entry)) await cache.delete(entry.key)
    }
  }
  async function put(scope, kind, key, response) {
    const name = privateCacheName(scope, kind)
    if (!(await current(scope))) return false
    const cache = await storage.open(name)
    await cache.put(key, response)
    if (!(await current(scope))) { await storage.delete(name); return false }
    const keys = await cache.keys()
    for (const old of keys.slice(0, Math.max(0, keys.length - 100))) await cache.delete(old)
    return true
  }
  // Reads of one address can finish out of order. Each is numbered when it starts, and a copy is
  // kept only if no later read of that address has been kept already (FIX-269).
  // ponytail: numbers live as long as the worker; a read cannot outlive the worker that started it.
  let readsStarted = 0
  const newestKept = new Map()
  return {
    handle: async ({ request, event, background = false }) => {
      const scope = await scopeFor(event?.clientId, background)
      if (!scope) return unavailable()
      const url = new URL(request.url), kind = url.pathname.startsWith('/api/') && request.destination !== 'image' ? 'api' : 'media'
      // Generated copies are one-off exports, even when requested as images.
      let allowed = kind === 'media' ? !networkOnly(url) : cacheablePrivateApi(url)
      const name = privateCacheName(scope, kind)
      const cached = async () => {
        if (!allowed || !(await current(scope))) return null
        const cache = await storage.open(name)
        const response = await cache.match(request)
        // A prior worker may have saved a marked response during an upgrade.
        if (onlineOnly(response)) {
          await cache.delete(request, { ignoreVary: true })
          return null
        }
        return await current(scope) ? response : null
      }
      if (kind === 'media') { const hit = await cached(); if (hit) return hit }
      let response
      const readNumber = ++readsStarted
      try {
        response = await fetchFn(new Request(request, { cache: 'no-store' }))
      } catch (error) {
        const hit = await cached()
        // A saved projection or service history can be stale even while
        // the browser reports a connection. Mark only the fallback copy.
        if (hit && (url.pathname === '/api/forecast' || /^\/api\/vehicles\/\d+\/maintenance-preview$/.test(url.pathname))) {
          const saved = noStore(hit)
          saved.headers.set('X-GearCargo-Cached', '1')
          return saved
        }
        if (hit) return hit
        throw error
      }
      if (!(await current(scope))) return unavailable()
      // Never mask authentication failures with an old successful response.
      if (response.status === 401) {
        const data = await response.clone().json().catch(() => ({}))
        if (background || SESSION_ENDED_CODES.has(data.code)) await expire(scope.revision)
        return noStore(response)
      }
      // Keeping a copy is optional: a full or broken cache must not turn the fresh answer into the
      // old copy or an error (FIX-081).
      const keepCopy = async () => {
        if (allowed && onlineOnly(response)) {
          // Mixed history can start including charging details at the same URL.
          // Disable fallback before eviction so an error cannot replay the old page.
          allowed = false
          if (await storage.has(name)) {
            await (await storage.open(name)).delete(request, { ignoreVary: true })
            if (!(await current(scope))) { await storage.delete(name); return false }
          }
        }
        if (!(allowed && response.ok)) return true
        const copyKey = `${name} ${request.url}`
        if ((newestKept.get(copyKey) ?? 0) > readNumber) return true
        newestKept.set(copyKey, readNumber)
        return await put(scope, kind, request, noStore(response.clone()))
      }
      const kept = await keepCopy().catch(error => {
        console.warn('Could not keep a private copy of', url.pathname, error)
        return true
      })
      if (!kept) return unavailable()
      return await current(scope) ? noStore(response) : unavailable()
    },
    share: async (request, clientId) => {
      const scope = await scopeFor(clientId, true)
      // Never hand an anonymous receipt to the next login.
      if (!scope) return { refused: SHARE_REFUSED.SIGNED_OUT }
      const data = await request.formData(), file = data.get('receipt')
      // Each reason gets its own answer: a file that is too large is not a sign-in problem (FIX-146).
      if (!file || typeof file === 'string' || !file.size) return { refused: SHARE_REFUSED.EMPTY }
      if (file.size > SHARED_FILE_LIMIT_BYTES) return { refused: SHARE_REFUSED.TOO_LARGE }
      // Every accepted file gets its own entry and handle. One fixed key let a second share
      // replace the first while both redirects reported success (FIX-145).
      const handle = crypto.randomUUID()
      const saved = await put(scope, 'share', new URL(`${SHARE_PATH}/${handle}`, request.url).href, new Response(file, { headers: {
        'Content-Type': file.type || 'application/octet-stream', 'X-Shared-Filename': encodeURIComponent(file.name || 'receipt.jpg'),
        [SHARED_AT_HEADER]: String(now()),
      } }))
      if (!saved) return { refused: SHARE_REFUSED.NOT_KEPT }
      await dropStaleShares(await storage.open(privateCacheName(scope, 'share')))
      return { handle }
    },
    // `handle` names the share to read. A page from before handles sends none and gets the
    // oldest waiting file, which is also how an entry stored by the earlier worker is read.
    takeShare: async (clientId, handle) => {
      const scope = await scopeFor(clientId)
      if (!scope) return null
      const cache = await storage.open(privateCacheName(scope, 'share'))
      const key = handle
        ? (await cache.keys()).find(request => new URL(request.url).pathname === `${SHARE_PATH}/${handle}`)
        : (await waitingShares(cache))[0]?.key
      const response = key && await cache.match(key)
      // Deleting is the claim: of two readers that both found the entry, only one removes it.
      if (!response || !(await cache.delete(key))) return null
      if (isStaleShare(response)) return null
      const blob = await response.blob()
      return await current(scope) ? { blob, name: decodeURIComponent(response.headers.get('X-Shared-Filename') || 'receipt.jpg') } : null
    },
  }
}
export { PRIVATE_CACHE_PREFIX }
