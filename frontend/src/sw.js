
// Dev-only logger — compiled to a no-op in production builds by Vite
// so no internal details leak to the browser console in production.
const log = import.meta.env.DEV ? console.log.bind(console) : () => {}

import { SHARE_REFUSED } from './config/sharedReceipt'
import { sharedReceiptDestination } from './utils/sharedReceipt'
import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL, matchPrecache } from 'workbox-precaching'
import { registerRoute, NavigationRoute, setCatchHandler } from 'workbox-routing'
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies'
import { ExpirationPlugin } from 'workbox-expiration'
import { CacheableResponsePlugin } from 'workbox-cacheable-response'
import { REMINDER_REFRESH_TAG } from './utils/syncTags'
import { OFFLINE_REMINDER_PATHS } from './utils/reminderUrls'
import { createPrivateCache, isPrivatePath, publicApiRead, noStore, refreshPrivatePaths } from './swPrivateCache'
import { migratePrivateStorage, purgePrivateStorage, bindPrivateSession, restorePrivateClient } from './utils/privateStorage'
import { discardEntries, suspendQueueIdentity } from './db/mutationQueue'
import { receiptStore } from './db/receiptDrafts'
import { commitReceiptExpense, createReceiptProgress, createReceiptQueue } from './swReceiptQueue'
import { identityHeaders, sameIdentity } from './utils/offlinePolicy'
import { createAccountQueue, fetchOfflineIdentity } from './swAccountQueue'
import { createSessionIdentity } from './swSession'
import { SESSION_RENEWAL_TIMEOUT_MILLISECONDS } from './config/session'
import { QUEUE_NAME, isOfflineWrite } from './utils/offlinePolicy'
import { chargingTarget } from './utils/mutationProtocol'
import { CHARGING_QUEUE_HEADER, CHARGING_QUEUE_PROBE } from './utils/chargingQueue'
import { mutationDb, getQueueState, quarantineEntry, quarantineLegacyQueue, durableQueue, resumeEntry, withQueueLock } from './db/mutationQueue'
import { findClientToFocus, parsePushData, notificationTarget, showTarget } from './swNotifications'
import { createCsrfTransport } from './utils/csrf'

// ============================================================
// BACKGROUND SYNC CONFIGURATION
// ============================================================

const notifyClients = async message => {
  for (const client of await self.clients.matchAll()) client.postMessage(message)
}
// Lazy migration: an installing worker must not move the active worker's data.
let migration
const queueReady = () => (migration ||= quarantineLegacyQueue(self.location.origin).then(migratePrivateStorage).catch(error => { migration = null; throw error }))
const syncTag = `workbox-background-sync:${QUEUE_NAME}`
const timedFetch = (request, options = {}) => fetch(request, { ...options, signal: AbortSignal.timeout(3000) })
const csrfFetch = createCsrfTransport(timedFetch, self.location.origin).fetch
const patientFetch = (request, options = {}) => fetch(request, { ...options, signal: AbortSignal.timeout(SESSION_RENEWAL_TIMEOUT_MILLISECONDS) })
const sessionIdentity = createSessionIdentity({ fetchFn: timedFetch,
  renewalFetch: createCsrfTransport(patientFetch, self.location.origin).fetch, locks: self.navigator.locks })
async function expirePrivateSession(revision) {
  const state = await suspendQueueIdentity(null, revision)
  if (!state) return
  await purgePrivateStorage(state.revision)
  await notifyClients({ type: 'OFFLINE_IDENTITY_SUSPENDED', revision: state.revision })
}
const privateCache = createPrivateCache({ storage: caches, getState: getQueueState,
  clientRevision: async id => (await mutationDb.state.get(`private-client:${id}`))?.revision,
  expire: expirePrivateSession,
})
const verifiedIdentity = async () => {
  const state = await getQueueState()
  // Only a worker bound to an account renews a session. With none, the server's answer is taken as it comes.
  const identity = await (state.identity ? sessionIdentity() : fetchOfflineIdentity(timedFetch))
  if (state.identity && !sameIdentity(state.identity, identity)) await expirePrivateSession(state.revision)
  return identity
}
const mutationQueue = durableQueue(self.location.origin)
const notifyReceipt = createReceiptProgress({ clients: self.clients, db: mutationDb })
const receipts = createReceiptQueue({ store: receiptStore, getState: getQueueState, getIdentity: verifiedIdentity, fetchFn: csrfFetch,
  origin: self.location.origin, notifyReceipt })
const accountQueue = createAccountQueue({
  queue: mutationQueue, origin: self.location.origin,
  getIdentity: verifiedIdentity, fetchFn: csrfFetch, notifyClients, notifyReceipt,
  store: {
    receiptCount: receiptStore.count, receiptVersion: receiptStore.version, replayReceipts: receipts.replay, receiptReview: receipts.review,
    withLock: withQueueLock, getState: getQueueState, bind: bindPrivateSession, quarantine: quarantineEntry, resume: resumeEntry,
    count: ownerKey => mutationDb.quarantine.where('ownerKey').equals(ownerKey).count(),
    list: ownerKey => mutationDb.quarantine.where('ownerKey').equals(ownerKey).toArray(),
    remove: discardEntries,
    lastCommit: async ownerKey => (await mutationDb.state.get(`committed:${ownerKey}`))?.at || null,
  },
})
const scheduleSync = async () => {
  try { await self.registration.sync?.register(syncTag) } catch { /* foreground replay remains available */ }
}
self.addEventListener('sync', event => {
  if (event.tag !== syncTag) return
  event.waitUntil((async () => {
    await queueReady()
    const result = await accountQueue.replay()
    if (result.count || result.receiptCount) throw new Error('Some drafts are waiting for another attempt.')
  })())
})

// ============================================================
// PRECACHING
// ============================================================

// Precache all assets generated by the build
precacheAndRoute(self.__WB_MANIFEST)

// Clean up old caches
cleanupOutdatedCaches()

// SPA navigation fallback - serve index.html for all navigation requests
const navigationHandler = createHandlerBoundToURL('/index.html')
const navigationRoute = new NavigationRoute(navigationHandler, {
  // Exclude API routes and the offline fallback page from SPA navigation handling.
  // offline.html must be reachable directly so setCatchHandler can return it.
  denylist: [/^\/api/, /^\/offline\.html$/],
})
registerRoute(navigationRoute)

// Take control of clients immediately after activation
self.addEventListener('activate', (event) => {
  event.waitUntil(queueReady().then(() => self.clients.claim()))
})

// Cache Google Fonts stylesheets
registerRoute(
  ({ url }) => url.origin === 'https://fonts.googleapis.com',
  new StaleWhileRevalidate({
    cacheName: 'google-fonts-stylesheets',
  })
)

// Cache Google Fonts webfonts
registerRoute(
  ({ url }) => url.origin === 'https://fonts.gstatic.com',
  new CacheFirst({
    cacheName: 'google-fonts-webfonts',
    plugins: [
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
      new ExpirationPlugin({
        maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
        maxEntries: 30,
      }),
    ],
  })
)

// Cache Material Icons
registerRoute(
  ({ url }) => url.href.includes('material-icons') || url.href.includes('Material+Icons'),
  new CacheFirst({
    cacheName: 'material-icons',
    plugins: [
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
      new ExpirationPlugin({
        maxAgeSeconds: 60 * 60 * 24 * 365,
        maxEntries: 10,
      }),
    ],
  })
)

// Private reads (including signed /uploads URLs) never enter public caches.
// Auth bootstrap stays network-only; its expiry cleanup is acknowledged by api.js.
registerRoute(
  ({ url }) => url.origin === self.location.origin && publicApiRead(url),
  async ({ request }) => noStore(await fetch(new Request(request, { cache: 'no-store' }))),
)
registerRoute(
  ({ url }) => url.origin === self.location.origin && isPrivatePath(url) && !url.pathname.startsWith('/api/auth/'),
  async context => { await queueReady(); return privateCache.handle(context) },
)
// Only public images use the long-lived generic cache. Legacy `images` is
// purged once on upgrade because it could contain signed vehicle uploads.
registerRoute(
  ({ url, request }) => request.destination === 'image' && !(url.origin === self.location.origin && isPrivatePath(url)),
  new CacheFirst({ cacheName: 'public-images-v1', plugins: [
    new CacheableResponsePlugin({ statuses: [0, 200] }),
    new ExpirationPlugin({ maxEntries: 100, maxAgeSeconds: 60 * 60 * 24 * 30 }),
  ] }),
)

// ============================================================
// BACKGROUND SYNC FOR API MUTATIONS (POST, PUT, DELETE)
// Queue failed requests when offline and retry when back online
// ============================================================

// A failed request is queued only when the route AND its captured identity
// qualify. Every other operation follows normal online error handling.
for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
  registerRoute(
    ({ url, request }) => isOfflineWrite(url, request.method, self.location.origin)
      && (!chargingTarget(url, request.method, self.location.origin) || request.headers.get(CHARGING_QUEUE_HEADER) === '1'),
    async ({ request, event }) => {
      try { return await fetch(request.clone()) } catch (error) {
        await queueReady()
        if (!(await accountQueue.enqueue(request))) throw error
        event.waitUntil(scheduleSync())
        // An affirmative durable-storage acknowledgment, never an assumed save
        // inferred from navigator.onLine or a generic network failure.
        return Response.json({ code: 'OFFLINE_QUEUED' }, { status: 202, headers: { 'Cache-Control': 'no-store', 'X-GearCargo-Queued': '1' } })
      }
    },
    method,
  )
}

// Cache static assets
registerRoute(
  ({ request }) =>
    request.destination === 'script' ||
    request.destination === 'style',
  new StaleWhileRevalidate({
    cacheName: 'static-resources',
  })
)

// ============================================================
// WEB SHARE TARGET — receive a shared receipt image
// ============================================================
// An anonymous share is discarded. A signed-in share belongs to the current
// identity/revision and is read once through an acknowledged worker message.
registerRoute(
  ({ url, request }) => url.pathname === '/share-target' && request.method === 'POST',
  async ({ request, event }) => {
    await queueReady()
    let outcome
    try { outcome = await privateCache.share(request, event.clientId) } catch { outcome = { refused: SHARE_REFUSED.NOT_KEPT } }
    return Response.redirect(new URL(sharedReceiptDestination(outcome), self.location.origin), 303)
  },
  'POST',
)

// ============================================================
// OFFLINE FALLBACK
// ============================================================
// I16: offline.html is included in self.__WB_MANIFEST via globPatterns (*.html).
// Workbox assigns it a content-hash revision; when the file changes the hash
// changes, the new SW downloads and caches the updated page, and
// cleanupOutdatedCaches() removes the stale copy — automatic versioning.
//
// setCatchHandler fires only when ALL other routes fail (e.g. network down
// while offline). matchPrecache resolves the versioned cache key automatically.
setCatchHandler(async ({ request }) => {
  if (request.destination === 'document') {
    const cached = await matchPrecache('/offline.html')
    return cached || Response.error()
  }
  return Response.error()
})

// ============================================================
// MESSAGE HANDLING
// ============================================================

// Every identity change is acknowledged only after pending writes have been
// quarantined. No message can provide credentials or relabel an existing entry.
self.addEventListener('message', event => {
  const type = event.data?.type
  if (type === CHARGING_QUEUE_PROBE) {
    event.ports[0]?.postMessage({ charging: 1 })
    return
  }
  if (type === 'SKIP_WAITING') { self.skipWaiting(); return }
  const supported = ['CLEAR_API_CACHE', 'PURGE_PRIVATE_STORAGE', 'GET_PENDING_SYNC_COUNT', 'FORCE_SYNC',
    'SUSPEND_OFFLINE_QUEUE', 'BIND_OFFLINE_IDENTITY', 'REVIEW_OFFLINE_QUEUE', 'SAVE_RECEIPT_EXPENSE', 'REVIEW_RECEIPTS', 'RESTORE_PRIVATE_CLIENT', 'TAKE_SHARED_RECEIPT']
  if (!supported.includes(type)) return
  event.waitUntil((async () => {
    try {
      await queueReady()
      let result
      if (type === 'SAVE_RECEIPT_EXPENSE') {
        const state = await getQueueState()
        if (!sameIdentity(state.identity, event.data.identity)) throw new Error('Sign-in changed. Reload before saving.')
        const parent = event.data.parent
        const request = new Request(new URL(parent.path, self.location.origin), { method: parent.method,
          body: JSON.stringify(parent.payload), headers: { 'Content-Type': 'application/json', ...parent.headers, ...identityHeaders(state.identity) } })
        await commitReceiptExpense({
          accountQueue, request, receipt: event.data.receipt, state, port: event.ports[0],
          online: event.data.online !== false && self.navigator.onLine,
          scheduleSync, notifyClients, notifyReceipt,
        })
        return
      } else if (type === 'REVIEW_RECEIPTS') {
        result = await accountQueue.receiptReview(event.data.identity, event.data.action)
      } else if (type === 'CLEAR_API_CACHE') {
        const state = await getQueueState()
        await expirePrivateSession(state.revision)
        result = { success: true }
      } else if (type === 'SUSPEND_OFFLINE_QUEUE' || type === 'PURGE_PRIVATE_STORAGE') {
        await purgePrivateStorage(event.data.revision)
        result = await accountQueue.suspend(event.data.revision)
      } else if (type === 'BIND_OFFLINE_IDENTITY') {
        result = await accountQueue.bind(event.data.identity, event.data.revision, event.source?.id)
      } else if (type === 'RESTORE_PRIVATE_CLIENT') {
        await restorePrivateClient(event.data.identity, event.source?.id)
        result = { success: true }
      } else if (type === 'TAKE_SHARED_RECEIPT') {
        result = { receipt: await privateCache.takeShare(event.source?.id, event.data.handle) }
      } else if (type === 'GET_PENDING_SYNC_COUNT') {
        result = await accountQueue.status(event.data.identity)
      } else if (type === 'REVIEW_OFFLINE_QUEUE') {
        result = await accountQueue.review(event.data.identity, event.data.action)
      } else {
        result = await accountQueue.replay(event.data.identity)
        if (result.count || result.receiptCount) await scheduleSync()
      }
      event.ports[0]?.postMessage(result)
    } catch (error) {
      event.ports[0]?.postMessage({ success: false, error: error.message })
    }
  })())
})

// ============================================================
// PUSH NOTIFICATIONS
// ============================================================

// Handle push notifications
self.addEventListener('push', (event) => {
  if (!event.data) return

  // R4-28: a non-JSON push used to throw here and the notification was dropped
  // without a trace.
  const data = parsePushData(event.data)
  
  const options = {
    body: data.body || 'New notification',
    icon: '/icons/logo-192.png',
    badge: '/icons/logo-72.png',
    vibrate: [100, 50, 100],
    data: {
      url: notificationTarget(data, self.location.origin),
    },
    actions: data.actions || [],
    tag: data.tag || 'gearcargo-notification',
    renotify: true,
  }
  
  event.waitUntil(
    self.registration.showNotification(data.title || 'GearCargo', options)
  )
})

// Handle notification click
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  
  const urlToOpen = notificationTarget(event.notification, self.location.origin)
  
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        // R4-28: compare paths, not an absolute URL against a path — the old
        // check never matched, so every click opened a duplicate tab.
        const existing = findClientToFocus(clientList, urlToOpen)
        if (existing) {
          return showTarget(existing, urlToOpen)
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(urlToOpen)
        }
      })
  )
})

// ============================================================
// PUSH SUBSCRIPTION LIFECYCLE
// ============================================================

// Decode a base64url VAPID key into the Uint8Array applicationServerKey expects.
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  const outputArray = new Uint8Array(rawData.length)
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}

// The browser rotates/expires push subscriptions periodically. Without handling
// this event the user silently stops receiving notifications. Re-subscribe with
// the current VAPID key and re-register with the server (the httpOnly auth
// cookie rides along automatically; if the session is gone the POST 401s and we
// simply give up until the user opens the app again).
async function resubscribeToPush() {
  try {
    const response = await fetch('/api/push/vapid-key', { credentials: 'include' })
    if (!response.ok) return
    const { public_key: vapidPublicKey } = await response.json()
    if (!vapidPublicKey) return

    const newSubscription = await self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    })

    // Best-effort device hints (no PII beyond the UA string the server already sees).
    const ua = self.navigator?.userAgent || ''
    let deviceType = 'desktop'
    if (/Mobile|Android|iPhone|iPad/.test(ua)) deviceType = /iPad/.test(ua) ? 'tablet' : 'mobile'

    await csrfFetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: newSubscription.toJSON(),
        device_type: deviceType,
      }),
    })
    log('Push subscription renewed after pushsubscriptionchange')
  } catch (error) {
    console.error('Failed to renew push subscription:', error)
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(resubscribeToPush())
})

// ============================================================
// PERIODIC BACKGROUND SYNC — keep reminders fresh while closed
// ============================================================

// Periodic reads use the same scope, expiry and late-response guards as pages.
async function refreshRemindersCache() {
  try {
    await queueReady()
    if (!(await verifiedIdentity())) return
    await refreshPrivatePaths(privateCache, self.location.origin, OFFLINE_REMINDER_PATHS)
  } catch (error) { log('Periodic reminder refresh skipped:', error) }
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag === REMINDER_REFRESH_TAG) {
    event.waitUntil(refreshRemindersCache())
  }
})

log('GearCargo Service Worker loaded with Background Sync support')
