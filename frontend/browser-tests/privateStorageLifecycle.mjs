/* eslint-disable no-undef */
// Real Chromium + built service worker + Flask cookie-authentication acceptance.
// See docs/PRIVATE_BROWSER_DATA.md for the isolated fixture and invocation.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { join, resolve, extname } from 'node:path'
import { createRequire } from 'node:module'

const root = resolve(process.env.GC_FRONTEND || '.')
const before = process.env.GC_BEFORE_FRONTEND && resolve(process.env.GC_BEFORE_FRONTEND)
const output = resolve(process.env.GC_BROWSER_OUTPUT || '/tmp/gearcargo-gc011/browser')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const require = createRequire(join(root, 'package.json'))
const { build } = require('esbuild')
await mkdir(output, { recursive: true })
for (const [label, source] of [['fixed', root], ['before', before]]) {
  if (!source) continue
  await build({ entryPoints: [join(source, 'browser-tests/privateStorageHarness.jsx')], bundle: true,
    outfile: join(output, `${label}-harness.js`), format: 'esm', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' } })
}

let lateResponse, lateSeen = false
// The requests that end a session or keep it going, and what the fixture answered each of them, cookies included.
const SIGN_OUT_API = '/api/auth/logout', RENEWAL_API = '/api/auth/refresh', SESSION_CHECK_API = '/api/auth/me'
const ACCESS_COOKIE = 'access_token', SESSION_COOKIES = [ACCESS_COOKIE, 'refresh_token']
const OK = 200, UNAUTHORIZED = 401
const sessionAnswers = []
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/api/auth/private-test') {
      res.setHeader('Content-Type', 'text/html'); res.setHeader('Cache-Control', 'no-store')
      res.end('<!doctype html><div id="root"></div><script type="module" src="/__gc011-harness.js"></script>'); return
    }
    if (req.url === '/__gc011-harness.js') {
      res.setHeader('Content-Type', 'application/javascript'); res.setHeader('Cache-Control', 'no-store')
      res.end(await readFile(join(output, 'fixed-harness.js'))); return
    }
    if (req.url.startsWith('/uploads/') || req.url.startsWith('/media/')) {
      res.setHeader('Content-Type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"><text>PRIVATE-PHOTO-A</text></svg>'); return
    }
    if (req.url.includes('gc011=expire')) {
      res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'SESSION_EXPIRED', error: 'Expired test session' })); return
    }
    if (req.url.startsWith('/api/') || req.url.startsWith('/__gc007/')) {
      const proxy = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: req.method, path: req.url,
        headers: { ...req.headers, 'x-gc007-fixture': 'disposable-browser-only' } }, response => {
        if ([SIGN_OUT_API, RENEWAL_API].includes(req.url)) sessionAnswers.push({ request: req.url, status: response.statusCode, cookies: response.headers['set-cookie'] || [] })
        if (req.url.includes('gc011=late')) {
          const chunks = []; response.on('data', c => chunks.push(c)); response.on('end', () => {
            lateResponse = () => { res.writeHead(response.statusCode, response.headers); res.end(Buffer.concat(chunks)) }; lateSeen = true
          }); return
        }
        res.writeHead(response.statusCode, response.headers); response.pipe(res)
      })
      proxy.on('error', () => { res.statusCode = 502; res.end('Fixture unavailable') }); req.pipe(proxy); return
    }
    const path = req.url.split('?')[0]
    const file = join(root, 'dist', path === '/' ? 'index.html' : path)
    const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream'); res.setHeader('Cache-Control', 'no-store')
    res.end(await readFile(file))
  } catch { res.statusCode = 404; res.end('Not found') }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const results = []
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, label) { for (let n = 0; n < 200; n++) { if (await fn()) return; await pause(100) } throw new Error(`Timed out: ${label}`) }
async function harness(context, prepare = async () => {}) {
  const page = await context.newPage()
  page.on('pageerror', error => results.push({ browserError: error.message }))
  await prepare(page)
  await page.goto(`${origin}/api/auth/private-test`)
  await page.waitForFunction(() => window.gc011 && !window.gc011.auth.isLoading)
  await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready })
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  return page
}
async function login(page, account) {
  await page.evaluate(account => window.gc011.auth.login(`queue-${account.toLowerCase()}@example.invalid`, 'BrowserFixture123!'), account)
  await page.waitForFunction(account => window.gc011.auth.user?.username === `queue_${account}`, account)
}
async function inventory(page) {
  return page.evaluate(async () => ({ caches: await caches.keys(), settings: await gc011.db.settings.toArray(),
    privateLocal: ['auth_session', 'userEmail', 'username', 'gearcargo_user_location', 'gearcargo_fuel_prices'].filter(key => localStorage.getItem(key)),
    state: await gc011.mutationDb.state.toArray(), pending: await gc011.mutationDb.pending.toArray(),
    held: await gc011.mutationDb.quarantine.toArray(), receipts: (await gc011.mutationDb.receipts.toArray()).map(row => ({ ...row, blob: !!row.blob })) }))
}
function assertPurged(data) {
  assert(!data.caches.some(name => name.startsWith('gearcargo-private-') || ['images', 'api-cache', 'media-cache', 'share-target-cache'].includes(name)))
  assert(!data.settings.some(row => row.key === 'user'))
  assert.equal(data.privateLocal.length, 0)
  assert(!data.state.some(row => row.key === 'private-profile' || row.key.startsWith('private-client:')))
  assert(data.caches.some(name => name.includes('precache')), 'App shell remains cached')
}
async function warm(page) {
  await page.evaluate(async () => {
    await gc011.api.get('/vehicles')
    await fetch('/uploads/car.svg?signature=private-A'); await fetch('/media/receipt.svg')
    const image = new Image(); image.src = '/uploads/car.svg?signature=image-A'; document.body.append(image)
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject })
  })
}
async function share(page, content = 'original share A') {
  return page.evaluate(async content => { const body = new FormData(); body.append('receipt', new File([content], 'share.jpg', { type: 'image/jpeg' })); const result = await fetch('/share-target', { method: 'POST', body }); return result.url }, content)
}
// FIX-145: the redirect names the stored file, and the page reads the file it names.
const shareHandle = redirect => new URL(redirect).searchParams.get('share')
const takeShare = (page, handle) => page.evaluate(async handle => {
  const result = await gc011.workerMessage('TAKE_SHARED_RECEIPT', { handle })
  return result.receipt ? result.receipt.blob.text() : null
}, handle)
const CONCURRENT_READ_TRIALS = 3
const SHARED_FILE_LIMIT_BYTES = 10 * 1024 * 1024 // config/sharedReceipt.js
// What an open tab does by itself while another tab signs in. Each of these runs in that tab until it is told
// to stop, and then says what it saw.
const LIFETIME_CHECK_MILLISECONDS = 30000 // AuthContext.jsx
const BETWEEN_CHECKS_MILLISECONDS = 1
const QUEUE_DATABASE = 'GearCargoMutationIdentity', STATE_STORE = 'state', SESSION_KEY = 'active'
const PRIVATE_READ = '/api/vehicles', PRIVATE_SESSION_UNAVAILABLE = 409
// The page's own timer waits 30 seconds, so the tab keeps what it gives the timer and the runner runs it.
const keepLifetimeChecks = page => page.addInitScript(every => {
  const setRealInterval = window.setInterval
  window.gc011LifetimeChecks = []
  window.setInterval = (callback, delay, ...rest) => {
    if (delay === every) window.gc011LifetimeChecks.push(callback)
    return setRealInterval(callback, delay, ...rest)
  }
}, LIFETIME_CHECK_MILLISECONDS)
// Every session stored: read-write transactions on one store run in the order they were created, and each look
// is created inside the one before it, so whatever the worker stores between two transactions of its own is read.
const watchStoredSessions = ({ database, store, key }) => {
  window.gc011Busy = true
  window.gc011Activity = new Promise((resolve, reject) => {
    const opening = indexedDB.open(database)
    opening.onerror = () => reject(opening.error)
    opening.onsuccess = () => {
      const sessions = []
      const look = () => {
        const transaction = opening.result.transaction(store, 'readwrite'), reading = transaction.objectStore(store).get(key)
        reading.onerror = () => reject(reading.error)
        reading.onsuccess = () => {
          const session = { owner: reading.result?.identity?.owner_id ?? null, unlocked: reading.result?.privateUntil > Date.now() }
          if (JSON.stringify(session) !== JSON.stringify(sessions.at(-1))) sessions.push(session)
          if (window.gc011Busy) { look(); return }
          transaction.oncomplete = () => { opening.result.close(); resolve(sessions) }
        }
      }
      look()
    }
  })
}
const runLifetimeChecks = betweenChecks => {
  window.gc011Busy = true
  window.gc011Activity = (async () => {
    let times = 0
    while (window.gc011Busy) {
      window.gc011LifetimeChecks.forEach(check => check())
      times += 1
      await new Promise(resolve => setTimeout(resolve, betweenChecks))
    }
    return times
  })()
}
const readPrivateData = path => {
  window.gc011Busy = true
  window.gc011Activity = (async () => {
    const answers = []
    while (window.gc011Busy) answers.push((await fetch(path)).status)
    return answers
  })()
}
async function signInBeside(page, account, tab, activity, argument) {
  await page.evaluate(() => gc011.auth.logout())
  await tab.evaluate(activity, argument)
  await login(page, account)
  const seen = await tab.evaluate(() => { window.gc011Busy = false; return window.gc011Activity })
  const session = (await inventory(page)).state.find(row => row.key === SESSION_KEY)
  assert(session.identity && session.privateUntil > Date.now(), 'The sign-in is stored with its lifetime')
  return seen
}
try {
  const context = await browser.newContext()
  // Migration must remove old unscoped receipts and images before any login.
  const seed = await context.newPage(); await seed.goto(`${origin}/offline.html`)
  await seed.evaluate(async () => {
    for (const name of ['images', 'api-cache', 'media-cache', 'share-target-cache']) await (await caches.open(name)).put('/legacy-private', new Response('private legacy'))
    await new Promise((resolve, reject) => { const req = indexedDB.open('GearCargoDB', 30); req.onupgradeneeded = () => req.result.createObjectStore('settings', { keyPath: 'key' }); req.onsuccess = () => {
      const db = req.result, tx = db.transaction('settings', 'readwrite'); tx.objectStore('settings').put({ key: 'user', value: { id: 1, username: 'legacy private' } }); tx.oncomplete = () => { db.close(); resolve() }
    }; req.onerror = reject })
  })
  const page = await harness(context); await seed.close()
  assertPurged(await inventory(page))
  assert.equal(await page.evaluate(async () => (await fetch('/api/csrf-token')).status), 200)
  assert.equal(await page.evaluate(async () => (await fetch('/api/reports/shared/invalid-fixture-token')).status), 404)
  results.push({ scenario: 'Upgrade removes unscoped API/media/images/share caches and cached profile; app assets remain', passed: true })

  const sharedBeforeLogin = await share(page)
  assert(sharedBeforeLogin.endsWith('/login?share=sign-in-required'))
  await login(page, 'A')
  assert.equal(await page.evaluate(async () => (await gc011.workerMessage('TAKE_SHARED_RECEIPT')).receipt), null)
  results.push({ scenario: 'Receipt shared before login is discarded and cannot reach the next account', passed: true })

  const vehicle = await page.evaluate(async () => (await gc011.api.post('/vehicles', { name: 'GC011 Offline Vehicle' })).data.vehicle)
  await warm(page)
  let data = await inventory(page)
  assert(data.caches.some(name => name.endsWith('-media') && name.startsWith('gearcargo-private-')))
  assert(!data.caches.includes('images'))
  await share(page)
  const original = await page.evaluate(async () => { const result = await gc011.workerMessage('TAKE_SHARED_RECEIPT'); return result.receipt?.blob.text() })
  assert.equal(original, 'original share A')
  assert.equal(await page.evaluate(async () => (await gc011.workerMessage('TAKE_SHARED_RECEIPT')).receipt), null)

  const red = shareHandle(await share(page, 'red')), blue = shareHandle(await share(page, 'blue'))
  assert(red && blue && red !== blue)
  assert.equal(await takeShare(page, blue), 'blue')
  assert.equal(await takeShare(page, red), 'red')
  assert.equal(await takeShare(page, red), null)
  for (let trial = 0; trial < CONCURRENT_READ_TRIALS; trial++) {
    const contested = shareHandle(await share(page, 'contested'))
    const readers = await page.evaluate(async handle => {
      const read = async () => (await gc011.workerMessage('TAKE_SHARED_RECEIPT', { handle })).receipt?.blob.text() ?? null
      return Promise.all([read(), read()])
    }, contested)
    assert.deepEqual(readers.filter(Boolean), ['contested'])
  }
  results.push({ scenario: 'Two shares stay apart, each is read by its handle, and one of two concurrent readers gets a file', passed: true })

  // FIX-146: a file the worker will not keep is refused by its reason, not sent to sign in.
  const shareOfSize = bytes => page.evaluate(async bytes => {
    const body = new FormData(); body.append('receipt', new File([new Uint8Array(bytes)], 'share.jpg', { type: 'image/jpeg' }))
    return (await fetch('/share-target', { method: 'POST', body })).url
  }, bytes)
  const atLimit = await shareOfSize(SHARED_FILE_LIMIT_BYTES)
  assert(shareHandle(atLimit))
  assert.equal((await page.evaluate(async handle => (await gc011.workerMessage('TAKE_SHARED_RECEIPT', { handle })).receipt?.blob.size, shareHandle(atLimit))), SHARED_FILE_LIMIT_BYTES)
  assert((await shareOfSize(SHARED_FILE_LIMIT_BYTES + 1)).endsWith('/share-target?refused=tooLarge'))
  assert((await shareOfSize(0)).endsWith('/share-target?refused=empty'))
  results.push({ scenario: 'A signed-in share at the size limit is kept; one byte over and an empty file are refused by their reason', passed: true })
  results.push({ scenario: 'Signed uploads use private caches; same-owner shared receipt is read once', passed: true })

  // Real production app shell, not the harness, must restore the scoped offline profile.
  await context.setOffline(true)
  const offlinePage = await context.newPage(); offlinePage.on('console', message => console.log('Offline console:', message.text())); offlinePage.on('pageerror', error => console.log('Offline page error:', error.message)); await offlinePage.goto(`${origin}/vehicles`)
  try { await offlinePage.getByText('GC011 Offline Vehicle', { exact: true }).waitFor({ timeout: 15000 }) } catch (error) { console.log('Offline URL/body/online', offlinePage.url(), await offlinePage.locator('body').innerText(), await offlinePage.evaluate(() => navigator.onLine)); console.log('Storage', JSON.stringify(await inventory(page))); throw error }
  await offlinePage.close()
  await page.evaluate(async vehicleId => gc011.saveExpenseWithReceipt({ resource: 'fuel', payload: { vehicle_id: vehicleId, date: '2026-10-31', liters: 5, total_cost: 10, odometer: 10 }, config: gc011.mutationOptions(), file: new File(['%PDF original pending'], 'pending.pdf', { type: 'application/pdf' }) }), vehicle.id)
  await page.evaluate(() => gc011.auth.logout())
  data = await inventory(page); assertPurged(data)
  assert.equal(data.pending.length, 0); assert.equal(data.held.length, 1); assert.equal(data.receipts.length, 1); assert(data.receipts[0].blob)
  assert.equal(data.receipts[0].status, 'identity_changed')
  const signedOutOffline = await context.newPage(); await signedOutOffline.goto(`${origin}/vehicles`)
  await signedOutOffline.waitForURL('**/login', { timeout: 15000 }); await signedOutOffline.close()
  await context.setOffline(false)
  await login(page, 'B')
  assert.deepEqual(await page.evaluate(async () => (await gc011.workerMessage('REVIEW_RECEIPTS', { identity: gc011.getBoundIdentity(), action: { type: 'list' } })).entries), [])
  results.push({ scenario: 'Offline app reload works while unlocked; logout purges private data and retains only quarantined owner-bound work; B cannot review A files', passed: true })

  await login(page, 'A'); await warm(page); await share(page)
  const second = await harness(context)
  await second.waitForFunction(() => gc011.auth.isAuthenticated)
  await page.evaluate(() => { window.late = fetch('/api/vehicles?gc011=late').then(async r => ({ status: r.status, text: await r.text() })) })
  await until(() => lateSeen, 'old response ready')
  await page.evaluate(() => gc011.auth.logout()); await login(page, 'B')
  lateResponse()
  assert.equal((await page.evaluate(() => window.late)).status, 409)
  await second.waitForFunction(() => !gc011.auth.isAuthenticated)
  assert.equal(await second.evaluate(async () => (await fetch('/api/vehicles')).status), 409)
  assert.equal(await page.evaluate(async () => (await gc011.workerMessage('TAKE_SHARED_RECEIPT')).receipt), null)
  data = await inventory(page)
  const current = data.state.find(row => row.key === 'active')
  assert(data.caches.filter(name => name.startsWith('gearcargo-private-')).every(name => name.includes(current.identity.owner_key)))
  await second.close()
  results.push({ scenario: 'A→B clears shared receipts and other tabs; late A response cannot repopulate caches or reach B', passed: true })

  await warm(page)
  await page.evaluate(async () => { history.replaceState(null, '', '/login'); try { await gc011.api.get('/vehicles?gc011=expire') } catch { /* Expected expiry. */ } })
  await page.waitForFunction(() => !gc011.auth.isAuthenticated)
  assertPurged(await inventory(page))
  results.push({ scenario: 'Definitive session expiry purges cache/profile and clears the UI even on the login page', passed: true })

  await login(page, 'A'); await warm(page)
  await page.evaluate(async () => { const state = await gc011.getQueueState(); await gc011.mutationDb.state.put({ ...state, privateUntil: Date.now() - 1 }) })
  await context.setOffline(true)
  const expired = await context.newPage(); await expired.goto(`${origin}/vehicles`)
  await expired.waitForURL('**/login', { timeout: 15000 })
  await until(async () => !(await inventory(page)).caches.some(name => name.startsWith('gearcargo-private-')), 'offline expiry cleanup')
  assertPurged(await inventory(page))
  await expired.close(); await context.setOffline(false)
  results.push({ scenario: 'Expired offline profile cannot unlock on reload; private data is purged and the offline login shell remains', passed: true })
  await login(page, 'A'); await warm(page)
  const failedCleanup = await page.evaluate(async () => {
    const prototype = Object.getPrototypeOf(caches), remove = prototype.delete
    prototype.delete = async function (name) { if (name.startsWith('gearcargo-private-')) throw new Error('Injected cleanup failure'); return remove.call(this, name) }
    try { await gc011.auth.login('queue-b@example.invalid', 'BrowserFixture123!'); return false } catch { return true } finally { prototype.delete = remove }
  })
  assert(failedCleanup)
  assert.equal(await page.evaluate(async () => (await (await fetch('/api/auth/me')).json()).username), 'queue_A')
  await login(page, 'B')
  results.push({ scenario: 'Cleanup failure blocks account switching before cookie changes; retry completes cleanup', passed: true })

  // A session that names its owner and has no lifetime left is ended by every lifetime check: an open page's,
  // each 30 seconds, and the worker's, at each private read. A sign-in stored in two steps was such a session
  // between them, and was refused when a check fell there.
  const beside = await harness(context, keepLifetimeChecks)
  assert((await beside.evaluate(() => window.gc011LifetimeChecks.length)) > 0, 'An open page keeps a lifetime check')
  const sessions = await signInBeside(page, 'A', beside, watchStoredSessions, { database: QUEUE_DATABASE, store: STATE_STORE, key: SESSION_KEY })
  assert(sessions.some(session => session.owner && session.unlocked), 'The sign-in was watched')
  assert.deepEqual(sessions.filter(session => session.owner && !session.unlocked), [], 'No stored session names an owner without a lifetime')
  assert((await signInBeside(page, 'A', beside, runLifetimeChecks, BETWEEN_CHECKS_MILLISECONDS)) > 0, 'Lifetime checks ran during the sign-in')
  const answers = await signInBeside(page, 'A', beside, readPrivateData, PRIVATE_READ)
  assert(answers.length > 0 && answers.every(status => status === PRIVATE_SESSION_UNAVAILABLE), 'Private reads were refused during the sign-in')
  await beside.close()
  results.push({ scenario: 'A sign-in is stored bound and unlocked at once; another tab\'s lifetime checks and private reads during it change nothing', passed: true })

  // A sign-out lets go of the sign-in on the device first, and the server ends the session only of a request whose
  // access token it accepts. Past the token's hour the browser no longer sends that cookie. The sign-out is then
  // renewed and sent again; left at the refusal, the server went on honouring the session and the browser kept
  // its refresh token.
  const sessionCookiesKept = async () => (await context.cookies(origin + RENEWAL_API)).map(cookie => cookie.name).filter(name => SESSION_COOKIES.includes(name))
  const serverAnswers = async cookies => (await fetch(origin + SESSION_CHECK_API, { headers: { cookie: cookies } })).status
  const storedSession = async () => (await inventory(page)).state.find(row => row.key === SESSION_KEY)
  await context.clearCookies({ name: ACCESS_COOKIE })
  sessionAnswers.length = 0
  await page.evaluate(() => gc011.auth.logout())
  assert.deepEqual(sessionAnswers.map(answer => `${answer.request} ${answer.status}`),
    [`${SIGN_OUT_API} ${UNAUTHORIZED}`, `${RENEWAL_API} ${OK}`, `${SIGN_OUT_API} ${OK}`], 'The sign-out is refused, the session renewed and the sign-out carried out')
  assert.deepEqual(await sessionCookiesKept(), [], 'The browser keeps no session cookie')
  const renewedCookies = sessionAnswers.find(answer => answer.request === RENEWAL_API).cookies.map(cookie => cookie.split(';')[0]).join('; ')
  assert.equal(await serverAnswers(renewedCookies), UNAUTHORIZED, 'The server refuses the session it renewed for the sign-out')
  assert.equal((await storedSession()).signOutOwed, undefined, 'A sign-out the server has carried out leaves nothing owed')
  assertPurged(await inventory(page))
  results.push({ scenario: 'A sign-out past the access token\'s hour is renewed and sent again; the server ends the session and the browser keeps no session cookie', passed: true })

  // A sign-out the server is never told of (the device is offline here) leaves the browser at the sign-in form with
  // cookies the server goes on answering as the account. The device stores that the server is still to be told in
  // the same step as the sign-out, and the next start of the application sends the sign-out before it asks
  // anything else. Left unsent, the start found the session working and left it so.
  await login(page, 'A')
  await context.setOffline(true)
  await page.evaluate(() => gc011.auth.logout())
  await context.setOffline(false)
  assert.equal((await storedSession()).signOutOwed, true, 'The device stores that the server is still to be told')
  const keptCookies = (await context.cookies(origin + SESSION_CHECK_API)).map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
  assert.equal(await serverAnswers(keptCookies), OK, 'The server still answers the cookies the browser kept')
  sessionAnswers.length = 0
  const startedAgain = await context.newPage(); await startedAgain.goto(`${origin}/vehicles`)
  await startedAgain.waitForURL('**/login', { timeout: 15000 })
  assert.deepEqual(sessionAnswers.filter(answer => answer.request === SIGN_OUT_API).map(answer => answer.status), [OK], 'The start sends the sign-out and the server carries it out')
  assert(!sessionAnswers.some(answer => answer.request === RENEWAL_API && answer.status === OK), 'The start renews nothing')
  assert.equal(await serverAnswers(keptCookies), UNAUTHORIZED, 'The server refuses the cookies the browser had kept')
  assert.deepEqual(await sessionCookiesKept(), [], 'The browser keeps no session cookie')
  assert.equal((await storedSession()).signOutOwed, undefined, 'Nothing is owed once the server has ended the session')
  await startedAgain.close()
  assertPurged(await inventory(page))
  results.push({ scenario: 'A sign-out the server was never told of is sent by the next start of the application; the server ends the session and the browser keeps no session cookie', passed: true })
  await context.close()
  console.log(JSON.stringify(results, null, 2))
} finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
