/* eslint-disable no-undef */
// Real Chromium + built service worker + Flask cookie-authentication acceptance.
// See docs/OFFLINE_RECOVERY.md (isolated browser checks) for the fixture and invocation.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { join, resolve, extname } from 'node:path'
import { createRequire } from 'node:module'

const root = resolve(process.env.GC_FRONTEND || '.')
const before = process.env.GC_BEFORE_FRONTEND && resolve(process.env.GC_BEFORE_FRONTEND)
const output = resolve(process.env.GC_BROWSER_OUTPUT || '/tmp/gearcargo-gc007/browser')
const mode = process.env.GC_BROWSER_MODE || 'fixed'
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const require = createRequire(join(root, 'package.json'))
const { build } = require('esbuild')
await mkdir(output, { recursive: true })
for (const [label, source] of [['fixed', root], ['before', before]]) {
  if (!source) continue
  await build({ entryPoints: [join(source, 'browser-tests/mutationHarness.jsx')], bundle: true,
    outfile: join(output, `${label}-harness.js`), format: 'esm', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' } })
}

let served = mode === 'before' ? before : root
let servedLabel = mode === 'before' ? 'before' : 'fixed'
let blockWrites = false
let loseFuelResponse = false
let committedFuelResponse
let committedFuelKey
const ordinaryWrite = req => req.method !== 'GET' && /^\/api\/(vehicles|fuel|todos)(\/|$)/.test(req.url)
const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/auth/queue-test')) {
      res.setHeader('Content-Type', 'text/html')
      res.setHeader('Cache-Control', 'no-store')
      res.end('<!doctype html><div id="root"></div><script type="module" src="/__gc007-harness.js"></script>')
      return
    }
    if (req.url === '/__gc007-harness.js') {
      res.setHeader('Content-Type', 'application/javascript')
      res.setHeader('Cache-Control', 'no-store')
      res.end(await readFile(join(output, `${servedLabel}-harness.js`)))
      return
    }
    if (req.url.startsWith('/api/') || req.url.startsWith('/__gc007/')) {
      if (blockWrites && ordinaryWrite(req)) { req.socket.destroy(); return }
      const capture = loseFuelResponse && req.url === '/api/fuel' && req.method === 'POST'
      const headers = { ...req.headers, 'x-gc007-fixture': 'disposable-browser-only' }
      // The lost response is parsed directly by Node, before browser decompression.
      if (capture) headers['accept-encoding'] = 'identity'
      const proxy = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: req.method,
        path: req.url, headers }, response => {
        if (capture) {
          loseFuelResponse = false
          blockWrites = true
          committedFuelKey = req.headers['idempotency-key']
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('end', () => { committedFuelResponse = Buffer.concat(chunks).toString(); req.socket.destroy() })
          return
        }
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      })
      proxy.on('error', () => { res.statusCode = 502; res.end('Fixture unavailable') })
      req.pipe(proxy)
      return
    }
    const path = req.url.split('?')[0]
    const file = join(served, 'dist', path === '/' ? 'index.html' : path)
    const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream')
    res.setHeader('Cache-Control', 'no-store')
    res.end(await readFile(file))
  } catch { res.statusCode = 404; res.end('Not found') }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM || undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const results = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, label) {
  for (let n = 0; n < 450; n++) { if (await fn()) return; await sleep(100) }
  throw new Error(`Timed out: ${label}`)
}
async function pageIn(context, register = true, edit = null) {
  const page = await context.newPage()
  page.on('pageerror', error => results.push({ browserError: error.message }))
  await page.goto(`${origin}/api/auth/queue-test${edit ? '?edit=' + edit : ''}`)
  await page.waitForFunction(() => window.gc007 && !window.gc007.auth.isLoading)
  if (register) {
    await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready })
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  }
  return page
}
async function login(page, account) {
  await page.evaluate(account => window.gc007.auth.login(`queue-${account.toLowerCase()}@example.invalid`, 'BrowserFixture123!'), account)
  await page.waitForFunction(account => window.gc007.auth.user?.username === `queue_${account}`, account)
}
async function rows(page) {
  return page.evaluate(async () => {
    const read = async (name, store) => {
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = reject })
      try {
        if (!db.objectStoreNames.contains(store)) return []
        return await new Promise(resolve => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result) })
      } finally { db.close() }
    }
    const pending = await read('GearCargoMutationIdentity', 'pending')
    const legacy = await read('workbox-background-sync', 'requests')
    return [...pending, ...legacy.map(row => ({ queueName: row.queueName, metadata: row.metadata,
      path: new URL(row.requestData.url).pathname, headers: row.requestData.headers,
      body: row.requestData.body ? new TextDecoder().decode(row.requestData.body) : '' }))]
  })
}
async function identity(page) { return page.evaluate(async () => (await fetch('/api/auth/offline-identity')).json()) }
async function message(page, data) {
  return page.evaluate(data => new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => reject(new Error('Worker acknowledgement timed out')), 20000)
    channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); resolve(event.data) }
    navigator.serviceWorker.controller.postMessage(data, [channel.port2])
  }), data)
}
async function sync(page, queueName = 'gearcargo-account-queue-v1') {
  const cdp = await page.context().newCDPSession(page)
  let registrationId
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    registrationId = registrations.find(reg => reg.scopeURL === origin + '/')?.registrationId || registrationId
  })
  await cdp.send('ServiceWorker.enable')
  await until(() => registrationId, 'worker registration')
  await cdp.send('ServiceWorker.dispatchSyncEvent', { origin, registrationId, tag: `workbox-background-sync:${queueName}`, lastChance: true })
  await cdp.detach()
}
async function offlineCharging(page, vehicleId) {
  const url = `/vehicles/${vehicleId}/charging`
  const session = { vehicle_id: vehicleId, date: '2025-05-01', location_type: 'public',
    energy_basis: 'metered', energy_kwh: '20.000', tariff_per_kwh: '0.250000', fixed_fee: '1.50' }
  async function replay(method, entry, data) {
    blockWrites = true
    const saved = await page.evaluate(async ({ method, vehicleId, entry, data }) => {
      const { chargingApi, mutationOptions } = window.gc007
      const config = mutationOptions(entry)
      try {
        if (method === 'POST') await chargingApi.create(vehicleId, data, config)
        else if (method === 'PUT') await chargingApi.update(vehicleId, entry.id, data, config)
        else await chargingApi.delete(vehicleId, entry.id, config)
      } catch (error) {
        return { code: error.code, status: error.response?.status, key: config.headers['Idempotency-Key'] }
      }
    }, { method, vehicleId, entry, data })
    assert.equal(saved?.code, 'OFFLINE_QUEUED')
    assert.equal(saved.status, 202)
    const pending = await rows(page)
    assert.equal(pending.length, 1)
    const [row] = pending
    assert.equal(row.method, method)
    assert.equal(row.path, '/api' + url + (entry ? '/' + entry.id : ''))
    assert.equal(row.metadata.operationId, saved.key)
    assert.equal(row.headers['Idempotency-Key'], saved.key)
    assert.equal(row.headers['If-Match'], entry ? `"${entry.revision}"` : undefined)
    assert.deepEqual(JSON.parse(row.body), data)
    blockWrites = false
    await sync(page)
    await until(async () => (await rows(page)).length === 0, `charging ${method} drains`)
    return page.evaluate(async url => (await window.gc007.api.get(url)).data, url)
  }
  const created = await replay('POST', null, session)
  assert.equal(created.total, 1)
  const [entry] = created.entries
  assert.equal(entry.vehicle_id, vehicleId)
  assert.equal(entry.amount, '6.50')

  // Older tabs do send mutation headers, but do not recognise a durable 202.
  // They must see a failed request, as must inherently online-only actions.
  blockWrites = true
  const failures = await page.evaluate(async ({ vehicleId, url, session, entry }) => {
    const { api, chargingApi, mutationOptions } = window.gc007
    const item = url + '/' + entry.id
    const writes = [
      api.post(url, session, mutationOptions()),
      api.put(item, { billed_total: '9.00' }, mutationOptions(entry)),
      api.delete(item, mutationOptions(entry)),
      chargingApi.setDefaults({ currency: 'GBP', tariff_per_kwh: '0.300000' }, mutationOptions()),
      chargingApi.delete(vehicleId, entry.id, { ...mutationOptions(entry), params: { documents: 'delete' } }),
    ]
    return Promise.all(writes.map(request => request.then(() => 'unexpected success', error => error.code)))
  }, { vehicleId, url, session, entry })
  assert.deepEqual(failures, Array(5).fill('ERR_NETWORK'))
  assert.deepEqual(await rows(page), [])

  const edited = await replay('PUT', entry, { vehicle_id: vehicleId, billed_total: '6.20' })
  assert.equal(edited.total, 1)
  const [updated] = edited.entries
  assert.equal(updated.id, entry.id)
  assert.equal(updated.amount, '6.20')
  assert.notEqual(updated.revision, entry.revision)
  const deleted = await replay('DELETE', updated, null)
  assert.equal(deleted.total, 0)
  results.push({ scenario: 'Offline charging create, edit and delete', queuedAndReplayed: 3,
    unmarkedAndOnlineOnlyRejected: failures.length, remaining: deleted.total })
}
try {
  const context = await browser.newContext()
  const page = await pageIn(context)
  await login(page, 'A')
  const vehicle = await page.evaluate(async () => (await window.gc007.api.post('/vehicles', { name: 'Two editors', make: 'Test', model: 'Fixture', fuel_type: 'petrol' })).data.vehicle)
  loseFuelResponse = true
  const lost = await page.evaluate(async vehicleId => {
    const payload = { vehicle_id: vehicleId, liters: 10, total_price: 20 }
    const config = window.gc007.mutationOptions()
    window.retryFuel = { payload, config }
    try { await window.gc007.api.post('/fuel', payload, config); return false } catch { return true }
  }, vehicle.id)
  assert(lost && committedFuelResponse, 'The fixture must lose a response after the server commits')
  await until(async () => (await rows(page)).length === 1, 'durable queued expense')
  const queued = (await rows(page))[0]
  assert.equal(queued.metadata.version, 3)
  assert.equal(queued.metadata.operationId, committedFuelKey)
  blockWrites = false
  await sync(page)
  await until(async () => (await rows(page)).length === 0, 'retry drains the queue')
  const replay = await page.evaluate(async () => {
    const { payload, config } = window.retryFuel
    const response = await window.gc007.api.post('/fuel', payload, config)
    const list = await window.gc007.api.get('/fuel')
    return { body: response.data, status: response.status, replayed: response.headers['idempotent-replay'], entries: list.data.entries }
  })
  assert.equal(replay.status, 201)
  assert.equal(replay.replayed, 'true')
  assert.deepEqual(replay.body, JSON.parse(committedFuelResponse))
  assert.equal(replay.entries.length, 1)
  results.push({ scenario: 'Commit then lost response, worker replay and manual retry', expenses: replay.entries.length, exactResponse: true })

  const editorA = await pageIn(context, true, vehicle.id)
  const editorB = await pageIn(context, true, vehicle.id)
  const inputA = editorA.locator('input[name="name"]')
  const inputB = editorB.locator('input[name="name"]')
  await inputA.waitFor(); await inputB.waitFor()
  await inputA.fill('Saved by first editor')
  await inputB.fill('Unsaved second editor')
  const saved = editorA.waitForResponse(r => r.url().endsWith(`/api/vehicles/${vehicle.id}`) && r.request().method() === 'PUT')
  await editorA.locator('button.btn-primary').first().click()
  assert.equal((await saved).status(), 200)
  const rejected = editorB.waitForResponse(r => r.url().endsWith(`/api/vehicles/${vehicle.id}`) && r.request().method() === 'PUT')
  await editorB.locator('button.btn-primary').first().click()
  const conflict = await rejected
  assert.equal(conflict.status(), 409)
  assert.equal((await conflict.json()).current.name, 'Saved by first editor')
  await editorB.getByText('This record changed after you opened it. Reload and review before saving.').first().waitFor()
  assert.equal(await inputB.inputValue(), 'Unsaved second editor')
  await editorB.screenshot({ path: join(output, 'stale-editor.png'), fullPage: true })
  results.push({ scenario: 'Two real edit forms in separate tabs', first: 200, stale: 409, draftRetained: true, conflictVisible: true })

  // A stale offline update must remain reviewable instead of claiming success.
  blockWrites = true
  const scope = await identity(page)
  const originalRevision = vehicle.revision
  await page.evaluate(async ({ id, revision }) => {
    try { await window.gc007.api.put(`/vehicles/${id}`, { name: 'Queued stale draft' }, window.gc007.mutationOptions(revision)) } catch { /* transport failure */ }
  }, { id: vehicle.id, revision: originalRevision })
  await until(async () => (await rows(page)).length === 1, 'queued stale edit')
  blockWrites = false
  await sync(page)
  await until(async () => (await rows(page)).length === 0, 'conflict moved to review')
  const held = await message(page, { type: 'REVIEW_OFFLINE_QUEUE', action: 'export', identity: scope })
  assert(held.entries.some(entry => entry.reason === 'mutation_conflict' && entry.body.includes('Queued stale draft')))
  results.push({ scenario: 'Offline revision conflict', retainedForReview: true })

  if (mode !== 'before') {
    const charge = await page.evaluate(async id => {
      const { api, mutationOptions } = window.gc007
      const url = '/vehicles/' + id + '/charging'
      const base = '/vehicles/' + id
      const history = [base + '/timeline', base + '/recent-activity', '/vehicles/recent-transactions', '/vehicles/charging-defaults',
        base + '/timeline?type=charging', base + '/expense-records?category=charging&year=2025']
      await api.get(history[0]) // warm a previously cacheable page
      const intent = mutationOptions()
      const data = { date: '2025-04-30', location_type: 'public', energy_basis: 'metered',
        energy_kwh: '20.000', tariff_per_kwh: '0.250000', fixed_fee: '1.50' }
      const first = (await api.post(url, data, intent)).data.entry
      const retry = (await api.post(url, data, intent)).data.entry
      const item = url + '/' + first.id
      const bill = (await api.put(item, { billed_total: '6.20' }, mutationOptions(first))).data.entry
      const list = (await api.get(url)).data
      const saved = (await api.get(item)).data
      for (const path of history) {
        const response = await api.get(path)
        if (response.headers['x-gearcargo-online-only'] !== '1') throw new Error('Missing online-only marker on ' + path)
      }
      const cached = (await Promise.all((await caches.keys()).map(async key =>
        (await (await caches.open(key)).keys()).some(req => {
          const { pathname, search } = new URL(req.url)
          return pathname.startsWith('/api' + url) || history.some(path => pathname + search === '/api' + path)
        })
      ))).some(Boolean)
      await api.delete(item, mutationOptions(bill))
      return { estimate: first.amount, same: first.id === retry.id, total: list.total,
        billed: saved.amount, cached, remaining: (await api.get(url)).data.total }
    }, vehicle.id)
    assert.deepEqual(charge, { estimate: '6.50', same: true, total: 1, billed: '6.20', cached: false, remaining: 0 })
    results.push({ scenario: 'Charging retry and online-only reads', ...charge })
    await offlineCharging(page, vehicle.id)
  }
  console.log(JSON.stringify(results, null, 2))
  await context.close()
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
