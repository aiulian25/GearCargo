/* eslint-disable no-undef */
// The offline write queue under Chromium's own Background Sync: the browser, not the page and not this script,
// decides when the built service worker replays a draft. It does so with no application tab, after the browser
// process was killed, after an attempt failed, after a worker update, and after the access token has run out.
// A draft that waits because the session could not be renewed also has to outlast the pages: neither an open
// page nor the application's start may take that renewal for a sign-out, and the start may not take a server
// that cannot check the sign-in just then for one either. Nor may a sign-in page opened once the access token
// has run out: it renews the session as any other page does, and ends the sign-in on the device only when the
// server refuses the renewal.
//
// Start backend/tests/browser_queue_fixture.py under Gunicorn, bound to a Unix socket, with
// GC_BROWSER_QUEUE_TEST=1, GC_BROWSER_CSRF_TEST=1 and CSRF_TRUSTED_ORIGINS=http://127.0.0.1:51914: as on a
// deployed server, a replay then needs request proof, which the worker has to fetch with no page open. Then,
// from the repository root, set GC_FRONTEND to the built frontend and GC_BACKEND_SOCKET to the socket
// (optionally GC_BROWSER_OUTPUT, PLAYWRIGHT_MODULE and GC_BEFORE_FRONTEND, an earlier built frontend for the
// worker to be updated from) and run `node frontend/browser-tests/backgroundSyncLifecycle.mjs`. The runner binds
// loopback port 51914. Playwright's headless shell has Background Sync switched off, so GC_CHROMIUM has to name
// a full Chromium. See docs/OFFLINE_RECOVERY.md.
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join, resolve } from 'node:path'

const root = resolve(process.env.GC_FRONTEND || '.')
const earlier = process.env.GC_BEFORE_FRONTEND && resolve(process.env.GC_BEFORE_FRONTEND)
const output = resolve(process.env.GC_BROWSER_OUTPUT || '/tmp/gearcargo-background-sync/browser')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const { build } = createRequire(join(root, 'package.json'))('esbuild')

const LOOPBACK = '127.0.0.1'
const PORT = 51914
const origin = `http://${LOOPBACK}:${PORT}`
const HARNESS_PAGE = '/api/auth/queue-test'
const HARNESS_SCRIPT = '/__gc007-harness.js'
const HARNESS_SOURCE = 'browser-tests/queueHarness.jsx'
const HARNESS_HTML = `<!doctype html><div id="root"></div><script type="module" src="${HARNESS_SCRIPT}"></script>`
const WORKER_SCRIPT = '/sw.js'
const API_PREFIX = '/api/'
const FIXTURE_PREFIX = '/__gc007/'
const FIXTURE_RECORDS = '/__gc007/records'
const FIXTURE_HEADER = { 'x-gc007-fixture': 'disposable-browser-only' }
const VEHICLES = '/vehicles'
const VEHICLES_API = '/api/vehicles'
const TODOS_API = '/api/todos'
const SESSION_RENEWAL_API = '/api/auth/refresh'
const IDENTITY_API = '/api/auth/offline-identity'
// The application's question at its start: who is signed in.
const SESSION_CHECK_API = '/api/auth/me'
const ACCESS_COOKIE = 'access_token'
const REFRESH_COOKIE = 'refresh_token'
// Any path that is not a sign-in page: on those the application's client renews the session only for its own
// question who is signed in, and the harness sits on one.
const APPLICATION_PATH = '/dashboard'
// A sign-in page, as a bookmark, a link or a share the worker could not keep opens it.
const SIGN_IN_PAGE = '/login'
// Where the installed application opens. The worker answers the navigation with the application it holds.
const START_PAGE = '/'
// What the application shows once it has started: its own navigation to a signed-in reader, or the sign-in form.
const NAVIGATION = 'nav'
const PASSWORD_FIELD = 'input[type="password"]'
// The code the application's client gives a request whose session renewal could not be made.
const RENEWAL_UNAVAILABLE = 'SESSION_RENEWAL_UNAVAILABLE'
const PRIVATE_CACHE_PREFIX = 'gearcargo-private-'
const PROOF_REFUSED = 'CSRF_INVALID'
const GET = 'GET', POST = 'POST'
const OK = 200, CREATED = 201, BAD_REQUEST = 400, UNAUTHORIZED = 401, NOT_FOUND = 404
const BAD_GATEWAY = 502, UNAVAILABLE = 503
const KEY_HEADER = 'idempotency-key'
const REPLAY_HEADER = 'idempotent-replay'
const REPLAYED = 'true'
const CONTENT_TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon' }
// What the server answers a signed-in request while it cannot read its sessions
// (backend/app/services/session_availability.py).
const SESSIONS_UNREADABLE = { error: 'Sign-in verification is temporarily unavailable. Please retry shortly.',
  code: 'AUTH_UNAVAILABLE' }
const SESSIONS_UNREADABLE_HEADERS = { 'Content-Type': CONTENT_TYPES['.json'], 'Cache-Control': 'no-store',
  'Retry-After': '5' }

// The tag is a promise to browsers that already hold a registration: a worker listening for another one would
// leave their drafts waiting for an open page.
const SYNC_TAG = 'workbox-background-sync:gearcargo-account-queue-v1'
const SYNC_SERVICE = 'backgroundSync'
const SYNC_PERMISSION = 'background-sync'
const GRANTED = 'granted'
// What Chromium's Background Sync log (DevTools, Application, Background services) calls each step.
const LOGGED = { registered: 'Registered sync', dispatched: 'Dispatched sync event', completed: 'Sync completed',
  failed: 'sync event failed' }
const NEXT_ATTEMPT_DELAY = 'Next Attempt Delay (ms)'
// Chromium waits five minutes before it repeats a failed sync; its Background Sync field trial shortens that. The
// worker holds a draft back for 30 seconds after a network failure, so the next attempt has to come later.
const BROWSER_RETRY_SECONDS = 35
const TRIAL = 'BackgroundSync'
const TRIAL_GROUP = 'ShortRetry'
const BROWSER_FLAGS = ['--no-sandbox', '--disable-dev-shm-usage', `--force-fieldtrials=${TRIAL}/${TRIAL_GROUP}`,
  `--force-fieldtrial-params=${TRIAL}.${TRIAL_GROUP}:initial_retry_delay_sec/${BROWSER_RETRY_SECONDS}`]
const BROWSER_PROCESS = 'browser'
const KILL = 'SIGKILL'
const WORKER = 'worker', PAGE = 'page'
const BLANK_TAB = 'about:blank'
const STOPPED = 'stopped'
const INSTALLING = 'installing'
const ACTIVATED = 'activated'
const SKIP_WAITING = 'SKIP_WAITING'

const QUEUE_DATABASE = 'GearCargoMutationIdentity'
const DRAFT_STORE = 'pending'
const PAUSED_STORE = 'quarantine'
const QUEUED = 'OFFLINE_QUEUED'
const NETWORK_FAILURE = 'NETWORK'

const MAIN_PROFILE = 'profile'
const UPDATE_PROFILE = 'update-profile'
const MILLISECONDS_PER_SECOND = 1000
const POLL_MILLISECONDS = 100
const WAIT_MILLISECONDS = 45_000
const OFFLINE_HOLD_MILLISECONDS = 5_000
const RETRY_MARGIN_MILLISECONDS = 15_000
// Longer than the three seconds the worker gives its other requests. A renewal cut short there would lose the
// session, since the server has replaced it by the time it answers.
const SLOW_RENEWAL_MILLISECONDS = 4_000
// Long enough for the worker to have to wait its turn while the page's renewal is on its way back.
const SHARED_RENEWAL_MILLISECONDS = 1_000
// Long enough for the requests of the application's first page to have been answered.
const START_SETTLE_MILLISECONDS = 2_000

// The synthetic first account of backend/tests/browser_queue_fixture.py, and the list its records come back in.
const ACCOUNT = { email: 'queue-a@example.invalid', username: 'queue_A', password: 'BrowserFixture123!', records: 'A' }
const VEHICLE = { make: 'Test', model: 'Fixture', fuel_type: 'petrol' }
const NAME = { tabless: 'Background sync with no application tab', killed: 'Background sync after a killed browser',
  retried: 'Background sync after a lost answer', updated: 'Background sync after a worker update',
  renewed: 'Background sync after the access token ran out', shared: 'Background sync while the page renews',
  unavailable: 'Background sync while a renewal is unavailable',
  patient: 'Background sync while a page cannot renew', signInPage: 'Background sync past a sign-in page' }

// The same build served twice has to differ by a byte for the browser to take it as an update.
const SAME_BUILD_MARK = '\n// The same build, served again as an update.\n'
const thisBuild = { root, harness: 'this-harness.js', workerMark: '' }
const updateFrom = earlier ? { root: earlier, harness: 'earlier-harness.js', workerMark: '' } : thisBuild
const updateTo = earlier ? thisBuild : { ...thisBuild, workerMark: SAME_BUILD_MARK }
const UPDATE_FROM = earlier ? 'an earlier build' : 'the same build'

await mkdir(output, { recursive: true })
for (const profile of [MAIN_PROFILE, UPDATE_PROFILE]) await rm(join(output, profile), { recursive: true, force: true })
for (const built of new Set([thisBuild, updateFrom])) {
  await build({ entryPoints: [join(built.root, HARNESS_SOURCE)], bundle: true, outfile: join(output, built.harness),
    format: 'esm', jsx: 'automatic', logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' } })
}

// What the server hands out, whether the answer to a vehicle write gets back to the browser, whether a session
// renewal is turned away, whether the application's question who is signed in is answered, how long a renewal's
// answer is kept back, and what the worker's checks of who is signed in wait for before they are answered.
let served = thisBuild
let answersLost = false
let renewalsUnavailable = false
let sessionChecksUnavailable = false
let renewalsHeldFor = 0
let workerChecksAwait = null
let pageRenewalReached = () => {}
const writes = [], renewals = [], sessionChecks = [], results = [], launched = []

// The worker's own requests name its script as their referrer; a page's name the page.
const sentBy = request => request.headers.referer === origin + WORKER_SCRIPT ? WORKER : PAGE

// The fixture never sees this renewal, so the session and its tokens stay as they were.
function turnRenewalAway(request, response) {
  renewals.push({ by: sentBy(request), status: UNAVAILABLE })
  request.resume()
  response.statusCode = UNAVAILABLE
  response.end('Renewal unavailable')
}

// Nor does it see this question: the session is as good as it was, and nobody has said otherwise.
function leaveSessionCheckUnanswered(request, response) {
  sessionChecks.push(UNAVAILABLE)
  request.resume()
  response.writeHead(UNAVAILABLE, SESSIONS_UNREADABLE_HEADERS)
  response.end(JSON.stringify(SESSIONS_UNREADABLE))
}

function proxyToFixture(request, response) {
  const write = request.method === POST && request.url === VEHICLES_API ? { key: request.headers[KEY_HEADER] } : null
  const renewal = request.method === POST && request.url === SESSION_RENEWAL_API
  const sessionCheck = request.method === GET && request.url === SESSION_CHECK_API
  const by = sentBy(request)
  const workerCheck = by === WORKER && request.method === GET && request.url === IDENTITY_API
  if (renewal && renewalsUnavailable) return turnRenewalAway(request, response)
  if (sessionCheck && sessionChecksUnavailable) return leaveSessionCheckUnanswered(request, response)
  if (renewal && by === PAGE) pageRenewalReached()
  if (write) writes.push(write)
  const upstream = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: request.method,
    path: request.url, headers: { ...request.headers, ...FIXTURE_HEADER } }, answer => {
    const lost = Boolean(write) && answersLost
    if (write) Object.assign(write, { status: answer.statusCode,
      replayed: answer.headers[REPLAY_HEADER] === REPLAYED, lost })
    if (renewal) renewals.push({ by, status: answer.statusCode })
    if (sessionCheck) sessionChecks.push(answer.statusCode)
    // The fixture has committed by the time it answers; the browser only sees its connection drop.
    if (lost) { answer.resume().on('end', () => request.socket.destroy()); return }
    const deliver = () => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response) }
    if (workerCheck && workerChecksAwait) { workerChecksAwait.then(deliver); return }
    if (renewal && renewalsHeldFor) { setTimeout(deliver, renewalsHeldFor); return }
    deliver()
  })
  upstream.on('error', () => { response.statusCode = BAD_GATEWAY; response.end('Fixture unavailable') })
  // The request goes to the fixture in one piece. Piped, its end is a write of its own, and when the fixture has
  // already answered (a refusal takes a millisecond) that write fails and the answer is lost with it.
  const body = []
  request.on('data', part => body.push(part))
  request.on('end', () => upstream.end(Buffer.concat(body)))
}

function serveHarnessPage(response) {
  response.setHeader('Content-Type', CONTENT_TYPES['.html'])
  response.setHeader('Cache-Control', 'no-store')
  response.end(HARNESS_HTML)
}

async function serveFile(path, file, response) {
  try {
    const body = await readFile(file)
    response.setHeader('Content-Type', CONTENT_TYPES[extname(path)] || 'application/octet-stream')
    response.setHeader('Cache-Control', 'no-store')
    response.end(path === WORKER_SCRIPT ? Buffer.concat([body, Buffer.from(served.workerMark)]) : body)
  } catch { response.statusCode = NOT_FOUND; response.end('Not found') }
}

const server = http.createServer((request, response) => {
  const path = request.url.split('?')[0]
  if (path === HARNESS_PAGE) return serveHarnessPage(response)
  if (path === HARNESS_SCRIPT) return serveFile(path, join(output, served.harness), response)
  if (path.startsWith(API_PREFIX) || path.startsWith(FIXTURE_PREFIX)) return proxyToFixture(request, response)
  return serveFile(path, join(served.root, 'dist', path), response)
})
await new Promise(listening => server.listen(PORT, LOOPBACK, listening))

const pause = milliseconds => new Promise(elapsed => setTimeout(elapsed, milliseconds))
async function until(condition, label, milliseconds = WAIT_MILLISECONDS) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    if (await condition()) return
    await pause(POLL_MILLISECONDS)
  }
  throw new Error(`Timed out: ${label}`)
}

// A browser on a profile folder, with one blank tab that keeps it running and reads its Background Sync log.
// The log lives in the profile, so a relaunched browser reports the earlier entries again.
async function launchBrowser(profile) {
  const context = await chromium.launchPersistentContext(join(output, profile), { headless: true,
    executablePath: process.env.GC_CHROMIUM || undefined, args: BROWSER_FLAGS })
  const devtools = await context.newCDPSession(context.pages()[0])
  const browser = { context, devtools, syncLog: [], workers: new Map() }
  launched.push(browser)
  devtools.on('BackgroundService.backgroundServiceEventReceived', ({ backgroundServiceEvent: entry }) => {
    if (entry.instanceId !== SYNC_TAG) return
    browser.syncLog.push({ step: entry.eventName, at: entry.timestamp * MILLISECONDS_PER_SECOND,
      details: Object.fromEntries(entry.eventMetadata.map(({ key, value }) => [key, value])) })
  })
  devtools.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const version of versions) browser.workers.set(version.versionId, version.runningStatus)
  })
  await devtools.send('BackgroundService.startObserving', { service: SYNC_SERVICE })
  await devtools.send('BackgroundService.setRecording', { shouldRecord: true, service: SYNC_SERVICE })
  await devtools.send('ServiceWorker.enable')
  return browser
}

async function killBrowser(browser) {
  const devtools = await browser.context.browser().newBrowserCDPSession()
  const { processInfo } = await devtools.send('SystemInfo.getProcessInfo')
  const gone = new Promise(closed => browser.context.once('close', closed))
  process.kill(processInfo.find(entry => entry.type === BROWSER_PROCESS).id, KILL)
  await gone
}

async function stopWorker(browser) {
  await browser.devtools.send('ServiceWorker.stopAllWorkers')
  await until(() => [...browser.workers.values()].every(running => running === STOPPED), 'the worker stops')
}

const loggedSince = (browser, moment) => browser.syncLog.filter(entry => entry.at >= moment)
const stepsSince = (browser, moment) => loggedSince(browser, moment).map(entry => entry.step)
const logged = (browser, moment, step) => () => stepsSince(browser, moment).includes(step)
// How long the browser said it would wait after the sync that failed, with room for the attempt itself.
function retryWait(browser, moment) {
  const failure = loggedSince(browser, moment).find(entry => entry.step === LOGGED.failed)
  return Number(failure.details[NEXT_ATTEMPT_DELAY]) + RETRY_MARGIN_MILLISECONDS
}
const openTabs = browser => browser.context.pages().map(tab => tab.url())

async function openApplication(browser) {
  const page = await browser.context.newPage()
  await page.goto(origin + HARNESS_PAGE)
  await page.waitForFunction(() => window.gc007 && !window.gc007.auth.isLoading)
  return page
}

async function installWorker(page) {
  await page.evaluate(async script => {
    await navigator.serviceWorker.register(script)
    await navigator.serviceWorker.ready
  }, WORKER_SCRIPT)
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
}

async function signIn(page) {
  await page.evaluate(({ email, password }) => window.gc007.auth.login(email, password), ACCOUNT)
  await page.waitForFunction(username => window.gc007.auth.user?.username === username, ACCOUNT.username)
}

// A signed-in write sent past the application's client, with no proof: only a server that asks for proof says so.
const proofRequired = page => page.evaluate(async ({ path, method, type, refused }) => {
  const answer = await fetch(path, { method, headers: { 'Content-Type': type }, body: JSON.stringify({}) })
  return (await answer.json()).code === refused
}, { path: TODOS_API, method: POST, type: CONTENT_TYPES['.json'], refused: PROOF_REFUSED })

const signedInAs = page => page.evaluate(() => window.gc007.auth.user?.username ?? null)
const controlledByWorker = page => page.evaluate(() => Boolean(navigator.serviceWorker.controller))
const syncPermission = page => page.evaluate(async name => (await navigator.permissions.query({ name })).state,
  SYNC_PERMISSION)
const registeredTags = page => page.evaluate(async () => (await navigator.serviceWorker.ready).sync.getTags())
const syncRegistered = page => async () => (await registeredTags(page)).includes(SYNC_TAG)

// The code the application's API client gives a write it could not send, or nothing when the server took it.
const saveVehicle = (page, name) => page.evaluate(async ({ path, vehicle }) => {
  try { await window.gc007.api.post(path, vehicle); return null } catch (failure) { return failure.code }
}, { path: VEHICLES, vehicle: { ...VEHICLE, name } })

const storedRows = (page, store) => page.evaluate(async ({ database, store }) => {
  const opening = indexedDB.open(database)
  await new Promise((opened, failed) => { opening.onsuccess = opened; opening.onerror = failed })
  const reading = opening.result.transaction(store).objectStore(store).getAll()
  await new Promise((read, failed) => { reading.onsuccess = read; reading.onerror = failed })
  opening.result.close()
  return reading.result
}, { database: QUEUE_DATABASE, store })

const storedDrafts = async page => (await storedRows(page, DRAFT_STORE)).map(row => ({
  key: row.metadata.operationId, name: JSON.parse(row.body).name, retryAt: row.metadata.retryAt ?? 0,
  failure: row.metadata.error?.code ?? null }))

// Drafts the worker has set aside for the reader to resume by hand, and why.
const pausedDrafts = async page => (await storedRows(page, PAUSED_STORE)).map(row => ({
  name: JSON.parse(row.body).name, reason: row.reason }))

// When an access token's lifetime ends the browser drops its cookie, and the next request carries none.
const forgetAccessToken = browser => browser.context.clearCookies({ name: ACCESS_COOKIE })
// The refresh token's cookie goes the same way at the end of its own, longer lifetime, and the server then
// refuses to renew the session.
const forgetRefreshToken = browser => browser.context.clearCookies({ name: REFRESH_COOKIE })

// A read by the application's own client, which renews the session itself when the server asks for a sign-in:
// the status of the answer or, when the client gave up, the failure's code, or its message when it has none.
const listVehicles = page => page.evaluate(async ({ away, path }) => {
  history.replaceState(null, '', away)
  try { return (await window.gc007.api.get(path)).status } catch (failure) { return failure.code ?? failure.message }
}, { away: APPLICATION_PATH, path: VEHICLES })

const shownPath = page => page.evaluate(() => location.pathname)

const privateCaches = page => page.evaluate(async prefix =>
  (await caches.keys()).filter(name => name.startsWith(prefix)), PRIVATE_CACHE_PREFIX)

// The application itself, opened as from its icon or on another of its pages, once its start has settled: where
// it is, and whether it asks for a sign-in.
async function startApplication(browser, openedOn = START_PAGE) {
  const application = await browser.context.newPage()
  await application.goto(origin + openedOn)
  await application.waitForSelector(`${NAVIGATION}, ${PASSWORD_FIELD}`)
  await pause(START_SETTLE_MILLISECONDS)
  const shown = await application.evaluate(field => ({ path: location.pathname,
    asksForSignIn: Boolean(document.querySelector(field)) }), PASSWORD_FIELD)
  await application.close()
  return shown
}

async function recordsNamed(name) {
  const records = await (await fetch(origin + FIXTURE_RECORDS)).json()
  return records[ACCOUNT.records].filter(recorded => recorded === name).length
}

const installUpdate = page => page.evaluate(async installing => {
  const registration = await navigator.serviceWorker.getRegistration()
  await registration.update()
  const update = registration.installing
  if (update?.state !== installing) return
  await new Promise(installed => update.addEventListener('statechange', installed, { once: true }))
}, INSTALLING)

// What the application's update prompt does once the reader accepts it. The worker takes the page over while it
// is still activating, so the wait is for the end of its activation.
const activateUpdate = page => page.evaluate(async ({ type, activated }) => {
  const update = (await navigator.serviceWorker.getRegistration()).waiting
  const inCharge = new Promise(reached => update.addEventListener('statechange', () => {
    if (update.state === activated) reached()
  }))
  update.postMessage({ type })
  await inCharge
}, { type: SKIP_WAITING, activated: ACTIVATED })

const workerVersions = page => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration()
  return { waiting: Boolean(registration.waiting), active: registration.active?.state ?? null,
    controlsThePage: navigator.serviceWorker.controller === registration.active }
})

async function scenario(name, work) {
  await work()
  results.push({ scenario: name, passed: true })
}

const firstSend = key => ({ key, status: CREATED, replayed: false, lost: false })
const renewedBy = (by, status = OK) => ({ by, status })
// The page's own attempt and the worker's first replay both reach the server and lose its answer; the browser's
// next attempt gets the answer the server kept for that key.
const lostTwiceThenAnswered = key => [{ ...firstSend(key), lost: true },
  { key, status: CREATED, replayed: true, lost: true }, { key, status: CREATED, replayed: true, lost: false }]
const FAILED_THEN_RETRIED = [LOGGED.registered, LOGGED.dispatched, LOGGED.failed, LOGGED.dispatched, LOGGED.completed]

try {
  let browser = await launchBrowser(MAIN_PROFILE)
  let page = await openApplication(browser)
  await installWorker(page)
  assert.equal(await syncPermission(page), GRANTED, 'This Chromium does not offer Background Sync (Playwright\'s ' +
    'headless shell has it switched off): set GC_CHROMIUM to a full Chromium')
  await signIn(page)
  assert.equal(await proofRequired(page), true, 'The fixture takes writes without request proof: start it with ' +
    `GC_BROWSER_CSRF_TEST=1 and CSRF_TRUSTED_ORIGINS=${origin}`)

  // Chromium writes cookies to the profile in batches, up to 30 seconds late, and at once on a clean exit. A
  // browser killed inside that window forgets the sign-in, and the worker then holds the draft for its account
  // instead of sending it.
  await scenario('A clean browser restart keeps the sign-in and the installed worker', async () => {
    await browser.context.close()
    browser = await launchBrowser(MAIN_PROFILE)
    page = await openApplication(browser)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.equal(await controlledByWorker(page), true)
  })

  await scenario('An offline write is acknowledged once it is stored and registered for a sync; the browser sends ' +
    'nothing while offline', async () => {
    const sent = writes.length, moment = Date.now()
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.tabless), QUEUED)
    const drafts = await storedDrafts(page)
    assert.deepEqual(drafts.map(draft => draft.name), [NAME.tabless])
    assert(drafts[0].key, 'The draft keeps the key its write was given')
    await until(syncRegistered(page), 'the worker registers a sync')
    await pause(OFFLINE_HOLD_MILLISECONDS)
    assert.deepEqual(stepsSince(browser, moment), [LOGGED.registered])
    assert.equal(writes.length, sent)
  })

  await scenario('With no application tab open, the browser replays the draft once when the network returns',
    async () => {
    const [draft] = await storedDrafts(page)
    const sent = writes.length, moment = Date.now()
    await page.close()
    assert.deepEqual(openTabs(browser), [BLANK_TAB])
    await browser.context.setOffline(false)
    await until(logged(browser, moment, LOGGED.completed), 'the browser finishes its sync')
    assert.deepEqual(stepsSince(browser, moment), [LOGGED.dispatched, LOGGED.completed])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.tabless), 1)
    page = await openApplication(browser)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  await scenario('A draft outlives a killed browser: relaunched with no application tab, the browser replays it ' +
    'once', async () => {
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.killed), QUEUED)
    const [draft] = await storedDrafts(page)
    await until(syncRegistered(page), 'the worker registers a sync')
    const sent = writes.length, moment = Date.now()
    await killBrowser(browser)
    browser = await launchBrowser(MAIN_PROFILE)
    await until(logged(browser, moment, LOGGED.completed), 'the relaunched browser finishes its sync')
    assert.deepEqual(stepsSince(browser, moment), [LOGGED.dispatched, LOGGED.completed])
    assert.deepEqual(openTabs(browser), [BLANK_TAB])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.killed), 1)
    page = await openApplication(browser)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  await scenario('A replay whose answer is lost fails the sync and keeps the draft and its key; the browser tries ' +
    'again by itself on a restarted worker, and the server keeps one record', async () => {
    const sent = writes.length, moment = Date.now()
    answersLost = true
    assert.equal(await saveVehicle(page, NAME.retried), QUEUED)
    await until(logged(browser, moment, LOGGED.failed), 'the browser records the failed sync')
    const [draft] = await storedDrafts(page)
    assert.equal(draft.failure, NETWORK_FAILURE)
    assert(draft.retryAt > Date.now(), 'The worker holds the draft back before its next attempt')
    assert.deepEqual(await registeredTags(page), [SYNC_TAG])
    assert.equal(await recordsNamed(NAME.retried), 1)
    await page.close()
    await stopWorker(browser)
    answersLost = false
    await until(logged(browser, moment, LOGGED.completed), 'the browser tries the sync again',
      retryWait(browser, moment))
    assert.deepEqual(stepsSince(browser, moment), FAILED_THEN_RETRIED)
    assert.deepEqual(writes.slice(sent), lostTwiceThenAnswered(draft.key))
    assert.equal(await recordsNamed(NAME.retried), 1)
    page = await openApplication(browser)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  // The first attempt fails at the server, not through DevTools' offline switch: Chromium keeps Background Sync
  // switched off for good once the worker that switch was applied to has been replaced.
  await scenario(`A worker updated from ${UPDATE_FROM} between a failed sync and the browser's next attempt: the ` +
    'new worker sends the draft and the server keeps one record', async () => {
    await browser.context.close()
    served = updateFrom
    browser = await launchBrowser(UPDATE_PROFILE)
    page = await openApplication(browser)
    await installWorker(page)
    await signIn(page)
    served = updateTo
    await installUpdate(page)
    assert.deepEqual(await workerVersions(page), { waiting: true, active: ACTIVATED, controlsThePage: true })
    const sent = writes.length, moment = Date.now()
    answersLost = true
    assert.equal(await saveVehicle(page, NAME.updated), QUEUED)
    await until(logged(browser, moment, LOGGED.failed), 'the browser records the failed sync')
    const drafts = await storedDrafts(page)
    await activateUpdate(page)
    assert.deepEqual(await workerVersions(page), { waiting: false, active: ACTIVATED, controlsThePage: true })
    assert.deepEqual(await storedDrafts(page), drafts)
    await page.close()
    answersLost = false
    await until(logged(browser, moment, LOGGED.completed), 'the browser tries the sync again on the new worker',
      retryWait(browser, moment))
    assert.deepEqual(stepsSince(browser, moment), FAILED_THEN_RETRIED)
    assert.deepEqual(writes.slice(sent), lostTwiceThenAnswered(drafts[0].key))
    assert.equal(await recordsNamed(NAME.updated), 1)
  })

  await scenario('A sync that finds the access token run out renews the session from the worker and waits for a ' +
    'slow answer: with no application tab the draft is sent once, nothing is paused and the sign-in stays',
    async () => {
    await browser.context.close()
    served = thisBuild
    browser = await launchBrowser(MAIN_PROFILE)
    page = await openApplication(browser)
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.renewed), QUEUED)
    const [draft] = await storedDrafts(page)
    await until(syncRegistered(page), 'the worker registers a sync')
    const sent = writes.length, renewed = renewals.length, moment = Date.now()
    await page.close()
    await forgetAccessToken(browser)
    renewalsHeldFor = SLOW_RENEWAL_MILLISECONDS
    await browser.context.setOffline(false)
    await until(logged(browser, moment, LOGGED.completed), 'the browser finishes its sync')
    renewalsHeldFor = 0
    assert.deepEqual(stepsSince(browser, moment), [LOGGED.dispatched, LOGGED.completed])
    assert.deepEqual(renewals.slice(renewed), [renewedBy(WORKER)])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.renewed), 1)
    page = await openApplication(browser)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await pausedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  // The server takes each refresh token once, so the worker must not renew a session the page is renewing. The
  // browser dispatches the sync the moment the network returns. The worker's first look at who is signed in is
  // answered once the page's renewal has reached the server, and that renewal's answer is kept back while the
  // worker waits its turn.
  await scenario('A sync that arrives while the page is renewing the session waits its turn and does not renew ' +
    'again: one renewal, the page stays signed in and the draft is sent once', async () => {
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.shared), QUEUED)
    const [draft] = await storedDrafts(page)
    await until(syncRegistered(page), 'the worker registers a sync')
    const sent = writes.length, renewed = renewals.length, moment = Date.now()
    await forgetAccessToken(browser)
    workerChecksAwait = new Promise(reached => { pageRenewalReached = reached })
    renewalsHeldFor = SHARED_RENEWAL_MILLISECONDS
    await browser.context.setOffline(false)
    const listed = listVehicles(page)
    await until(logged(browser, moment, LOGGED.completed), 'the browser finishes its sync')
    assert.equal(await listed, OK)
    renewalsHeldFor = 0
    workerChecksAwait = null
    assert.deepEqual(stepsSince(browser, moment), [LOGGED.dispatched, LOGGED.completed])
    assert.deepEqual(renewals.slice(renewed), [renewedBy(PAGE)])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.shared), 1)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await pausedDrafts(page), [])
  })

  await scenario('A renewal the server cannot take just then fails the sync and ends nothing: the browser\'s next ' +
    'attempt renews the session and sends the draft once, with nothing paused and the sign-in kept', async () => {
    const sent = writes.length, renewed = renewals.length, moment = Date.now()
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.unavailable), QUEUED)
    const [draft] = await storedDrafts(page)
    await until(syncRegistered(page), 'the worker registers a sync')
    await page.close()
    await forgetAccessToken(browser)
    renewalsUnavailable = true
    await browser.context.setOffline(false)
    await until(logged(browser, moment, LOGGED.failed), 'the browser records the failed sync')
    renewalsUnavailable = false
    assert.deepEqual(renewals.slice(renewed), [renewedBy(WORKER, UNAVAILABLE)])
    assert.equal(writes.length, sent)
    await until(logged(browser, moment, LOGGED.completed), 'the browser tries the sync again',
      retryWait(browser, moment))
    assert.deepEqual(stepsSince(browser, moment), FAILED_THEN_RETRIED)
    assert.deepEqual(renewals.slice(renewed), [renewedBy(WORKER, UNAVAILABLE), renewedBy(WORKER)])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.unavailable), 1)
    page = await openApplication(browser)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await pausedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  // What the worker leaves alone, a page has to leave alone too. Its own renewal fails the same way, and a
  // sign-out there would set the waiting draft aside, remove the private data and show the sign-in form, where
  // signing in sets the drafts aside as well.
  await scenario('A page that meets the same renewal fails its request and ends nothing, and the application ' +
    'opened meanwhile starts from the saved profile: the draft waits, the private data and the sign-in stay, ' +
    'the page\'s next request renews the session and the browser sends the draft once', async () => {
    assert.equal(await listVehicles(page), OK)
    const kept = await privateCaches(page)
    assert.notDeepEqual(kept, [])
    const sent = writes.length, renewed = renewals.length, moment = Date.now()
    await browser.context.setOffline(true)
    assert.equal(await saveVehicle(page, NAME.patient), QUEUED)
    const [draft] = await storedDrafts(page)
    await until(syncRegistered(page), 'the worker registers a sync')
    await forgetAccessToken(browser)
    renewalsUnavailable = true
    await browser.context.setOffline(false)
    await until(logged(browser, moment, LOGGED.failed), 'the browser records the failed sync')

    assert.equal(await listVehicles(page), RENEWAL_UNAVAILABLE)
    assert.equal(await shownPath(page), APPLICATION_PATH)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await startApplication(browser), { path: START_PAGE, asksForSignIn: false })
    assert.deepEqual((await storedDrafts(page)).map(waiting => waiting.key), [draft.key])
    assert.deepEqual(await pausedDrafts(page), [])
    const stillCached = await privateCaches(page)
    assert.deepEqual(kept.filter(name => !stillCached.includes(name)), [])
    renewalsUnavailable = false
    assert(renewals.slice(renewed).every(renewal => renewal.status === UNAVAILABLE), 'No renewal reached the server')
    assert.equal(writes.length, sent)

    assert.equal(await listVehicles(page), OK)
    await until(logged(browser, moment, LOGGED.completed), 'the browser tries the sync again',
      retryWait(browser, moment))
    assert.deepEqual(stepsSince(browser, moment), FAILED_THEN_RETRIED)
    assert.deepEqual(renewals.slice(renewed).filter(renewal => renewal.status === OK), [renewedBy(PAGE)])
    assert.deepEqual(writes.slice(sent), [firstSend(draft.key)])
    assert.equal(await recordsNamed(NAME.patient), 1)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await pausedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  // The start's own question, who is signed in, can meet a server that cannot check just then. That decides
  // nothing either: the sign-in form, where signing in sets the waiting drafts aside, is for a session that is
  // over.
  await scenario('The application opened while the server cannot check the sign-in starts from the saved ' +
    'profile and ends nothing: no renewal is asked for, the sign-in and the private data stay, and the next ' +
    'start is answered as usual', async () => {
    const kept = await privateCaches(page)
    assert.notDeepEqual(kept, [])
    const asked = sessionChecks.length, renewed = renewals.length
    sessionChecksUnavailable = true
    const unanswered = await startApplication(browser)
    sessionChecksUnavailable = false

    assert.deepEqual(unanswered, { path: START_PAGE, asksForSignIn: false })
    assert.deepEqual(sessionChecks.slice(asked), [UNAVAILABLE])
    assert.equal(renewals.length, renewed)
    assert.equal(await signedInAs(page), ACCOUNT.username)
    const stillCached = await privateCaches(page)
    assert.deepEqual(kept.filter(name => !stillCached.includes(name)), [])

    assert.deepEqual(await startApplication(browser), { path: START_PAGE, asksForSignIn: false })
    assert.deepEqual(sessionChecks.slice(asked), [UNAVAILABLE, OK])
  })

  // A sign-in page asks the same question at its start, and the server answers an access token that has run out
  // as it answers a visitor who never signed in. Taken for a sign-out, that answer would set the waiting draft
  // aside, remove the private data and sign the other tabs out, in a browser whose session is as good as it was.
  await scenario('A sign-in page opened once the access token has run out renews the session and goes on into ' +
    'the application: the draft waits, the private data and the sign-in stay, and the browser sends the draft ' +
    'once', async () => {
    const kept = await privateCaches(page)
    assert.notDeepEqual(kept, [])
    const sent = writes.length, moment = Date.now()
    answersLost = true
    assert.equal(await saveVehicle(page, NAME.signInPage), QUEUED)
    await until(logged(browser, moment, LOGGED.failed), 'the browser records the failed sync')
    answersLost = false
    const [draft] = await storedDrafts(page)
    const asked = sessionChecks.length, renewed = renewals.length
    await forgetAccessToken(browser)

    assert.deepEqual(await startApplication(browser, SIGN_IN_PAGE), { path: START_PAGE, asksForSignIn: false })
    assert.deepEqual(sessionChecks.slice(asked), [UNAUTHORIZED, OK])
    assert.deepEqual(renewals.slice(renewed), [renewedBy(PAGE)])
    assert.equal(await signedInAs(page), ACCOUNT.username)
    assert.deepEqual((await storedDrafts(page)).map(waiting => waiting.key), [draft.key])
    assert.deepEqual(await pausedDrafts(page), [])
    const stillCached = await privateCaches(page)
    assert.deepEqual(kept.filter(name => !stillCached.includes(name)), [])

    await until(logged(browser, moment, LOGGED.completed), 'the browser tries the sync again',
      retryWait(browser, moment))
    assert.deepEqual(stepsSince(browser, moment), FAILED_THEN_RETRIED)
    assert.deepEqual(writes.slice(sent), lostTwiceThenAnswered(draft.key))
    assert.equal(await recordsNamed(NAME.signInPage), 1)
    assert.deepEqual(await storedDrafts(page), [])
    assert.deepEqual(await pausedDrafts(page), [])
    assert.deepEqual(await registeredTags(page), [])
  })

  // What the sign-in pages' rule was for: a session that is over leaves no private data in the browser. Here the
  // refresh token has run out as well, so the renewal the page now asks for is refused.
  await scenario('A sign-in page opened once the refresh token has run out as well is refused the renewal and ' +
    'ends the sign-in on this device: the private data is removed, the other tab is signed out and the page ' +
    'asks for a sign-in', async () => {
    assert.notDeepEqual(await privateCaches(page), [])
    const asked = sessionChecks.length, renewed = renewals.length
    await forgetAccessToken(browser)
    await forgetRefreshToken(browser)

    assert.deepEqual(await startApplication(browser, SIGN_IN_PAGE), { path: SIGN_IN_PAGE, asksForSignIn: true })
    assert.deepEqual(sessionChecks.slice(asked), [UNAUTHORIZED])
    assert.deepEqual(renewals.slice(renewed), [renewedBy(PAGE, BAD_REQUEST)])
    assert.equal(await signedInAs(page), null)
    assert.deepEqual(await privateCaches(page), [])
  })

  console.log(JSON.stringify({ results, writes, renewals, sessionChecks }, null, 2))
  await writeFile(join(output, 'results.json'), JSON.stringify({ results, writes, renewals, sessionChecks }, null, 2))
} finally {
  const syncLogs = launched.map(browser => browser.syncLog)
  await writeFile(join(output, 'observed.json'),
    JSON.stringify({ results, writes, renewals, sessionChecks, syncLogs }, null, 2))
  for (const browser of launched) await browser.context.close().catch(() => {})
  server.closeAllConnections()
  await new Promise(closed => server.close(closed))
}
