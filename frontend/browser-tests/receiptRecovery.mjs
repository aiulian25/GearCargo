/* eslint-disable no-undef */
// Real Chromium + built service worker + Flask cookie-authentication acceptance.
// See docs/RECEIPT_DRAFTS.md and docs/OFFLINE_RECOVERY.md for the isolated fixture.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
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
  await build({ entryPoints: [join(source, 'browser-tests/receiptHarness.jsx')], bundle: true,
    outfile: join(output, `${label}-harness.js`), format: 'esm', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' } })
}

const served = mode === 'before' ? join(before, 'dist') : resolve(process.env.GC_BUILD || join(root, 'dist'))
const servedLabel = mode === 'before' ? 'before' : 'fixed'
let blockWrites = false, uploadStatus = null, linkConflict = false, loseUpload = false
let uploadRequests = 0, uploadedResponses = 0, linkRequests = 0
let chargingEdits = 0
let linkGate, loseParent = false
const parentReplies = []
const ordinaryWrite = req => req.method !== 'GET' && /^\/api\/(fuel|attachments|vehicles\/\d+\/charging)(\/|$)/.test(req.url)
const server = http.createServer(async (req, res) => {
  try {
    // Inspect persisted rows after a browser restart, before the app binds
    // identity and its foreground listener can consume the pending operation.
    if (req.url === '/api/auth/storage-check') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      res.end('<!doctype html><title>Storage check</title>')
      return
    }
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
      if (req.method === 'POST' && req.url === '/api/attachments') {
        uploadRequests++
        if (uploadStatus) { res.writeHead(uploadStatus, { 'Content-Type': 'application/json' }); res.end('{}'); return }
      }
      if (req.method === 'PUT' && /^\/api\/attachments\/\d+$/.test(req.url)) linkRequests++
      if (linkConflict && req.method === 'PUT' && /^\/api\/attachments\/\d+$/.test(req.url)) {
        res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'REVISION_CONFLICT', current: { revision: 1, vehicle_id: 1, entry_id: null } })); return
      }
      const proxy = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: req.method,
        path: req.url, headers: { ...req.headers, 'x-gc007-fixture': 'disposable-browser-only' } }, response => {
        if (req.method === 'PUT' && /^\/api\/vehicles\/\d+\/charging\/\d+$/.test(req.url) && response.statusCode === 200) {
          chargingEdits++
        }
        if (req.method === 'POST' && req.url === '/api/fuel' && response.statusCode === 201) {
          parentReplies.push({ key: req.headers['idempotency-key'], replayed: response.headers['idempotent-replay'] === 'true' })
          // Drop every answer until the worker persists the failure. The
          // browser may repeat a request on a broken keep-alive connection.
          if (loseParent) {
            response.resume().on('end', () => req.socket.destroy())
            return
          }
        }
        if (linkGate && req.method === 'PUT' && /^\/api\/attachments\/\d+$/.test(req.url) && response.statusCode === 200) {
          // The database commit alone cannot tell the page the link succeeded.
          linkGate.release = () => { res.writeHead(response.statusCode, response.headers); response.pipe(res) }
          return
        }
        if (req.method === 'POST' && req.url === '/api/attachments' && response.statusCode === 201) {
          uploadedResponses++
          if (loseUpload) {
            loseUpload = false
            uploadStatus = 500
            response.resume()
            response.on('end', () => req.socket.destroy())
            return
          }
        }
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      })
      proxy.on('error', () => { res.statusCode = 502; res.end('Fixture unavailable') })
      req.pipe(proxy)
      return
    }
    const path = req.url.split('?')[0]
    const file = join(served, path === '/' ? 'index.html' : path)
    const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream')
    res.setHeader('Cache-Control', 'no-store')
    const content = await readFile(file)
    res.end(path === '/sw.js' ? Buffer.concat([Buffer.from('delete Object.getPrototypeOf(self.registration).sync;\n'), content]) : content)
  } catch { res.statusCode = 404; res.end('Not found') }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const results = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, label, timeout = 45000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await fn()) return; await sleep(100) }
  throw new Error(`Timed out: ${label}`)
}
async function pageIn(context, register = true, fuel = null) {
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => results.push({ browserError: error.message }))
  await page.goto(`${origin}/api/auth/queue-test${fuel ? '?fuel=' + fuel : ''}`)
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
const PDF = '%PDF-1.4\n% original offline receipt\n%%EOF\n'
async function uploadDocument(page, vehicleId) {
  return page.evaluate(async ({ vehicleId, text }) => {
    const file = new File([text], 'existing.pdf', { type: 'application/pdf' })
    const response = await window.gc010.attachmentApi.upload(file, { vehicleId,
      operationKey: window.gc010.receiptUploadKey(file), identity: window.gc010.getBoundIdentity() })
    return response.data.attachment.id
  }, { vehicleId, text: PDF })
}
async function localRows(page) {
  return page.evaluate(async () => {
    const db = await new Promise(resolve => { const r = indexedDB.open('GearCargoMutationIdentity'); r.onsuccess = () => resolve(r.result) })
    try { return await new Promise(resolve => { const r = db.transaction('receipts').objectStore('receipts').getAll(); r.onsuccess = () => resolve(r.result.map(({ blob, ...row }) => ({ ...row, bytes: blob?.size }))) }) }
    finally { db.close() }
  })
}
async function force(page) { return message(page, { type: 'FORCE_SYNC', identity: await identity(page) }) }
async function review(page, type, row) { return message(page, { type: 'REVIEW_RECEIPTS', identity: await identity(page), action: { type, id: row?.id, version: row?.version } }) }
async function save(page, vehicle, name, extra = {}) {
  return page.evaluate(async ({ vehicle, name, text, extra }) => window.gc010.save({ resource: 'fuel', payload: { vehicle_id: vehicle, liters: 10, total_price: 20, notes: name },
    config: window.gc007.mutationOptions(), file: new File([text], 'original.pdf', { type: 'application/pdf' }), ...extra }), { vehicle, name, text: PDF, extra })
}
async function counts(page, note) {
  return page.evaluate(async note => {
    const entries = (await window.gc007.api.get('/fuel')).data.entries.filter(row => row.notes === note)
    const attachments = (await window.gc007.api.get('/attachments')).data.attachments
    return { entries, attachments }
  }, note)
}
async function finish(page) { await until(async () => { await force(page); return (await localRows(page)).length === 0 }, 'receipt linked') }
const progressLabels = { saved: 'Saved on this device', syncing: 'Syncing', synced: 'Synced', action: 'Action required' }
async function expectProgress(page, state) {
  const progress = page.locator(`[data-receipt-status="${state}"]`)
  await progress.waitFor({ timeout: state === 'syncing' ? 1800 : 10000 })
  assert.ok((await progress.innerText()).includes(progressLabels[state]))
  if (state !== 'synced') assert.equal(await page.locator('[data-receipt-status="synced"]').count(), 0)
  if (state === 'saved' || state === 'action') {
    await progress.locator('a[href="/settings#offline-changes"]').waitFor()
  }
}
async function waitForDraft(page, check, label) {
  let draft
  await until(async () => {
    const [row] = await localRows(page)
    if (!row || !check(row)) return false
    draft = row
    return true
  }, label)
  return draft
}
async function fillOfflineForm(context, vehicleId, note, register = true) {
  const form = await pageIn(context, register, vehicleId)
  await form.locator('input[name="mileage"]').fill('123')
  await form.locator('input[name="liters"]').fill('10')
  await form.locator('input[name="price_per_liter"]').fill('2')
  await form.locator('textarea[name="notes"]').fill(note)
  blockWrites = true
  await context.setOffline(true)
  await form.waitForFunction(() => !navigator.onLine)
  await form.locator('input[type="file"]').first().setInputFiles({ name: 'original.pdf', mimeType: 'application/pdf', buffer: Buffer.from(PDF) })
  return form
}
async function checkFailedSave(form, note, error) {
  const pending = await rows(form)
  const submit = form.getByRole('button', { name: 'Save', exact: true })
  await submit.click()
  await form.getByRole('alert').filter({ hasText: error }).waitFor()
  assert.equal(await submit.isEnabled(), true)
  assert.equal(await form.locator('textarea[name="notes"]').inputValue(), note)
  assert.equal(await form.locator('input[type="file"]').first().evaluate(el => el.files[0].text()), PDF)
  assert.deepEqual(await rows(form), pending)
  assert.deepEqual(await localRows(form), [])
  await form.close()
  blockWrites = false
  await context.setOffline(false)
}
let context, profile
async function reopenBrowser() {
  const next = await chromium.launchPersistentContext(profile, { headless: true,
    executablePath: process.env.GC_CHROMIUM || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  await next.addInitScript(() => { if (globalThis.ServiceWorkerRegistration) delete ServiceWorkerRegistration.prototype.sync })
  return next
}
async function expenseReceipts() {
  let page = await pageIn(context, false)
  await login(page, 'A')
  const vehicle = await page.evaluate(async () => (await window.gc007.api.post('/vehicles', { name: 'Receipt car', make: 'Test', model: 'Fixture', fuel_type: 'petrol' })).data.vehicle)
  const missing = await fillOfflineForm(context, vehicle.id, 'Missing worker', false)
  assert.equal(await missing.evaluate(() => !!navigator.serviceWorker.controller), false)
  await checkFailedSave(missing, 'Missing worker', /Reload online to enable receipt storage/)
  results.push({ scenario: 'Missing worker keeps the real form, expense and selected File editable without a queued write', passed: true })
  await page.close()

  // Close at the user-visible acknowledgement, without polling IndexedDB or
  // sending a sync request that could give an unfinished write time to commit.
  const form = await fillOfflineForm(context, vehicle.id, 'GC010 offline form')
  assert.equal(await context.serviceWorkers()[0].evaluate(() => 'sync' in self.registration), false)
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  await form.waitForURL(origin + '/vehicles/' + vehicle.id)
  await context.close()
  console.log('Browser closed immediately after the acknowledged save')
  context = await reopenBrowser()
  const probe = await context.newPage()
  await probe.goto(origin + '/api/auth/storage-check')
  const pending = await rows(probe)
  const drafts = await localRows(probe)
  assert.equal(pending.length, 1)
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].id, pending[0].id)
  assert.equal(drafts[0].bytes, Buffer.byteLength(PDF))
  assert.equal(JSON.parse(pending[0].body).notes, 'GC010 offline form')
  await probe.close()
  blockWrites = false
  page = await pageIn(context)
  await until(async () => !(await localRows(page)).length, 'automatic restart replay without SyncManager')
  await expectProgress(page, 'synced')
  const offline = await counts(page, 'GC010 offline form')
  assert.equal(offline.entries.length, 1)
  assert.equal(offline.attachments.length, 1)
  assert.equal(offline.attachments[0].entry_id, offline.entries[0].id)
  assert.equal(await page.evaluate(async id => (await fetch(`/api/attachments/${id}/download`)).text(), offline.attachments[0].id), PDF)
  results.push({ scenario: 'Real expense form: offline File, tab close, worker restart, reconnect, original bytes linked exactly once', passed: true })

  // A previously uploaded document must commit alongside its parent even
  // with no Blob. Reconnect the same page without a manual sync message.
  const attachmentId = await uploadDocument(page, vehicle.id)
  const beforeReference = uploadRequests
  blockWrites = true
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.equal((await save(page, vehicle.id, 'Existing receipt', { file: null, attachmentId })).receiptPending, true)
  await expectProgress(page, 'saved')
  const [reference] = await localRows(page)
  assert.equal(reference.id, (await rows(page))[0].id)
  assert.equal(reference.attachmentId, attachmentId)
  assert.equal(reference.bytes, undefined)
  blockWrites = false
  linkGate = {}
  try {
    await context.setOffline(false)
    await until(() => linkGate.release, 'link response held after server commit')
    await expectProgress(page, 'syncing')
    assert.equal((await localRows(page))[0].attachmentId, attachmentId)
  } finally {
    linkGate.release?.()
    linkGate = null
  }
  await until(async () => !(await localRows(page)).length, 'automatic replay after reconnect')
  await expectProgress(page, 'synced')
  const linked = await counts(page, 'Existing receipt')
  assert.equal(linked.entries.length, 1)
  assert.equal(linked.attachments.find(row => row.id === attachmentId)?.entry_id, linked.entries[0].id)
  assert.equal(uploadRequests, beforeReference)
  results.push({ scenario: 'Offline reference shows Saved on this device, then Syncing until the link reply, then Synced without a second upload', passed: true })

  // A committed expense whose response never reaches the worker is still
  // unconfirmed locally. Respect its real backoff before requesting replay.
  const startingReplies = parentReplies.length
  const startingUploads = uploadRequests
  loseParent = true
  assert.equal((await save(page, vehicle.id, 'Lost parent response')).receiptPending, true)
  await until(async () => (await rows(page))[0]?.metadata.error?.code === 'NETWORK', 'lost parent response persisted')
  loseParent = false
  const [waiting] = await rows(page)
  const [waitingReceipt] = await localRows(page)
  assert.equal(waitingReceipt.id, waiting.id)
  assert.equal(waitingReceipt.parentId, null)
  assert.equal(uploadRequests, startingUploads)
  await expectProgress(page, 'saved')
  const beforeRetry = await counts(page, 'Lost parent response')
  assert.equal(beforeRetry.entries.length, 1)
  assert.equal(beforeRetry.attachments.filter(row => row.entry_id === beforeRetry.entries[0].id).length, 0)
  await sleep(Math.max(0, waiting.metadata.retryAt - Date.now()))
  await finish(page)
  await expectProgress(page, 'synced')
  const answers = parentReplies.slice(startingReplies)
  assert.ok(answers.length >= 2)
  assert.equal(answers[0].replayed, false)
  assert.ok(answers.slice(1).every(reply => reply.replayed))
  assert.ok(answers.every(reply => reply.key === waiting.metadata.operationId))
  const afterRetry = await counts(page, 'Lost parent response')
  assert.equal(afterRetry.entries.length, 1)
  assert.equal(afterRetry.entries[0].id, beforeRetry.entries[0].id)
  assert.equal(afterRetry.attachments.filter(row => row.entry_id === beforeRetry.entries[0].id).length, 1)
  assert.equal(uploadRequests, startingUploads + 1)
  results.push({ scenario: 'Lost expense reply stays local, replays the same operation key and confirms one expense with one correct link', passed: true })

  // The reviewed path must already have linked the existing document when
  // the server commits, even before a lost response can be retried.
  const reviewedId = await uploadDocument(page, vehicle.id)
  const revision = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data.fuel_receipt_revision, reviewedId)
  assert.ok(Number.isSafeInteger(revision))
  const note = 'Reviewed EUR receipt'
  const intent = {
    file: null, attachmentId: reviewedId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: { vehicle_id: vehicle.id, receipt_attachment_id: reviewedId, receipt_revision: revision,
      date: '2026-03-06', liters: 20, price_per_liter: 1.555, total_cost: 31.06, currency: 'EUR', notes: note },
  }
  const requests = { uploadRequests, linkRequests }
  const otherTab = await pageIn(context)
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  const submit = () => save(page, vehicle.id, note, intent)
  const pair = await Promise.all([submit(), submit()])
  assert.ok(pair.every(result => result.receiptPending))
  await assert.rejects(save(otherTab, vehicle.id, note, { ...intent, config: await otherTab.evaluate(() => window.gc007.mutationOptions()) }), /RECEIPT_ALREADY_QUEUED/)
  await otherTab.close()
  assert.equal((await rows(page)).length, 1)
  assert.equal((await localRows(page)).length, 1)
  loseParent = true
  await context.setOffline(false)
  await until(async () => (await rows(page))[0]?.metadata.error?.code === 'NETWORK', 'lost reviewed receipt reply')
  loseParent = false
  const [retry] = await rows(page)
  const committed = await counts(page, note)
  assert.equal(committed.entries.length, 1)
  const [fill] = committed.entries
  assert.equal(fill.total_price, 31.06)
  assert.equal(fill.currency, 'EUR')
  assert.equal(fill.odometer, null)
  assert.deepEqual(committed.attachments.filter(a => a.entry_id === fill.id).map(a => a.id), [reviewedId])
  await sleep(Math.max(0, retry.metadata.retryAt - Date.now()))
  await finish(page)
  await expectProgress(page, 'synced')
  assert.equal((await rows(page)).length, 0)
  assert.ok(parentReplies.some(reply => reply.replayed && reply.key === intent.config.headers['Idempotency-Key']))
  assert.deepEqual({ uploadRequests, linkRequests }, requests)
  assert.deepEqual(await counts(page, note), committed)
  results.push({ scenario: 'Two offline tabs and a lost reviewed fuel reply leave one expense, original file and link', passed: true })

  // A retry and an independent service save must agree on who owns the
  // document, even when neither tab can ask the server before saving.
  const invoiceId = await uploadDocument(page, vehicle.id)
  const invoice = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data, invoiceId)
  assert.equal(invoice.repair_receipt_revision, invoice.revision)
  assert.equal(invoice.service_receipt_revision, invoice.revision)
  const invoiceRequests = { uploadRequests, linkRequests }
  const invoiceFields = {
    vehicle_id: vehicle.id, receipt_attachment_id: invoiceId, receipt_revision: invoice.revision,
    date: '2026-04-24', parts_cost: 37.50, labor_cost: 62.50, total_cost: 120, currency: 'EUR',
    description: 'Replace brake pads', shop_name: 'East End',
  }
  const repair = {
    resource: 'repairs', file: null, attachmentId: invoiceId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: { ...invoiceFields, repair_types: ['brakes'] },
  }
  const serviceTab = await pageIn(context)
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.ok((await save(page, vehicle.id, '', repair)).receiptPending)
  assert.ok((await save(page, vehicle.id, '', repair)).receiptPending)
  await assert.rejects(save(serviceTab, vehicle.id, '', {
    resource: 'services', file: null, attachmentId: invoiceId,
    payload: { ...invoiceFields, service_types: ['brake_service'] },
  }), /RECEIPT_ALREADY_QUEUED/)
  await serviceTab.close()
  assert.deepEqual((await rows(page)).map(row => row.path), ['/api/repairs'])
  assert.deepEqual((await localRows(page)).map(row => row.attachmentId), [invoiceId])
  await context.setOffline(false)
  await finish(page)
  await expectProgress(page, 'synced')
  const { repairs, services, document } = await page.evaluate(async id => ({
    repairs: (await window.gc007.api.get('/repairs')).data.entries,
    services: (await window.gc007.api.get('/services')).data.entries,
    document: (await window.gc010.attachmentApi.get(id)).data,
  }), invoiceId)
  assert.equal(services.length, 0)
  assert.equal(repairs.length, 1)
  assert.equal(repairs[0].amount, 120)
  assert.equal(repairs[0].currency, 'EUR')
  assert.deepEqual(repairs[0].attachments.map(item => item.id), [invoiceId])
  assert.deepEqual(document.expense_link, { kind: 'repair', id: repairs[0].id })
  assert.deepEqual({ uploadRequests, linkRequests }, invoiceRequests)
  results.push({ scenario: 'An offline repair retry and competing service leave one final total and the original invoice', passed: true })

  // A reviewed one-off can have an unreadable location. Replay must not
  // invent a renewal or upload a second copy of the stored document.
  const parkingId = await uploadDocument(page, vehicle.id)
  const ticket = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data, parkingId)
  assert.equal(ticket.parking_receipt_revision, ticket.revision)
  const parkingRequests = { uploadRequests, linkRequests }
  const parking = {
    resource: 'parking', file: null, attachmentId: parkingId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: {
      vehicle_id: vehicle.id, receipt_attachment_id: parkingId, receipt_revision: ticket.parking_receipt_revision,
      date: '2026-04-24', parking_type: 'street', amount: 12.5, currency: 'EUR', location: '', recurring: false,
    },
  }
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.ok((await save(page, vehicle.id, '', parking)).receiptPending)
  assert.ok((await save(page, vehicle.id, '', parking)).receiptPending)
  assert.deepEqual((await rows(page)).map(row => row.path), ['/api/parking'])
  await context.setOffline(false)
  await finish(page)
  await expectProgress(page, 'synced')
  const payments = await page.evaluate(async () => (await window.gc007.api.get('/parking')).data.entries)
  assert.equal(payments.length, 1)
  assert.equal(payments[0].amount, 12.5)
  assert.equal(payments[0].currency, 'EUR')
  assert.equal(payments[0].recurring, false)
  assert.equal(payments[0].permit_expires, null)
  assert.equal(payments[0].recurrence_type, null)
  assert.equal(payments[0].next_due_date, null)
  assert.deepEqual(payments[0].attachments.map(item => item.id), [parkingId])
  assert.deepEqual({ uploadRequests, linkRequests }, parkingRequests)
  results.push({ scenario: 'Offline parking retries save one payment with the original ticket and no renewal', passed: true })

  // A separately entered validity date is not consent to start a tax series.
  const taxId = await uploadDocument(page, vehicle.id)
  const taxFile = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data, taxId)
  assert.equal(taxFile.tax_receipt_revision, taxFile.revision)
  const taxRequests = { uploadRequests, linkRequests }
  const tax = {
    resource: 'taxes', file: null, attachmentId: taxId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: {
      vehicle_id: vehicle.id, receipt_attachment_id: taxId, receipt_revision: taxFile.tax_receipt_revision,
      tax_type: 'road_tax', description: 'Vehicle licence', date: '2026-04-24', amount: 12.5, currency: 'EUR',
      valid_until: '2027-04-24', status: 'paid', recurring: false,
    },
  }
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.ok((await save(page, vehicle.id, '', tax)).receiptPending)
  assert.ok((await save(page, vehicle.id, '', tax)).receiptPending)
  assert.deepEqual((await rows(page)).map(row => row.path), ['/api/taxes'])
  await context.setOffline(false)
  await finish(page)
  await expectProgress(page, 'synced')
  const { taxes, taxLink } = await page.evaluate(async id => ({
    taxes: (await window.gc007.api.get('/taxes')).data.entries,
    taxLink: (await window.gc010.attachmentApi.get(id)).data.expense_link,
  }), taxId)
  assert.equal(taxes.length, 1)
  const [paidTax] = taxes
  assert.equal(paidTax.paid_date, tax.payload.date)
  assert.equal(paidTax.due_date, tax.payload.valid_until)
  assert.equal(paidTax.description, tax.payload.description)
  assert.equal(paidTax.amount, tax.payload.amount)
  assert.equal(paidTax.currency, tax.payload.currency)
  assert.equal(paidTax.recurring, false)
  assert.equal(paidTax.recurrence_type, null)
  assert.equal(paidTax.next_due_date, null)
  assert.deepEqual(paidTax.attachments.map(item => item.id), [taxId])
  assert.deepEqual(taxLink, { kind: 'tax', id: paidTax.id })
  assert.deepEqual({ uploadRequests, linkRequests }, taxRequests)
  results.push({ scenario: 'An offline tax retry preserves payment and validity dates with one original file and no schedule', passed: true })

  // Policies own the document through a separate foreign key, never entry_id.
  const insuranceId = await uploadDocument(page, vehicle.id)
  const insuranceFile = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data, insuranceId)
  assert.equal(insuranceFile.insurance_receipt_revision, insuranceFile.revision)
  const insuranceRequests = { uploadRequests, linkRequests }
  const insurance = {
    resource: 'insurance', file: null, attachmentId: insuranceId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: {
      vehicle_id: vehicle.id, receipt_attachment_id: insuranceId, receipt_revision: insuranceFile.insurance_receipt_revision,
      provider: 'Finch Cover', policy_type: 'comprehensive', premium: 12.5, currency: 'EUR', payment_frequency: 'monthly',
      start_date: '2026-04-24', end_date: '2027-04-23', auto_renew: false,
    },
  }
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.ok((await save(page, vehicle.id, '', insurance)).receiptPending)
  assert.ok((await save(page, vehicle.id, '', insurance)).receiptPending)
  assert.deepEqual((await rows(page)).map(row => row.path), ['/api/insurance'])
  await context.setOffline(false)
  await finish(page)
  await expectProgress(page, 'synced')
  const { policies, insuranceDocument } = await page.evaluate(async id => ({
    policies: (await window.gc007.api.get('/insurance')).data.policies,
    insuranceDocument: (await window.gc010.attachmentApi.get(id)).data,
  }), insuranceId)
  assert.equal(policies.length, 1)
  const [policy] = policies
  assert.equal(policy.premium, 12.5)
  assert.equal(policy.payment_frequency, 'monthly')
  assert.equal(policy.annualized_premium, 150)
  assert.equal(policy.document_attachment_id, insuranceId)
  assert.deepEqual(policy.attachments.map(item => item.id), [insuranceId])
  assert.equal(insuranceDocument.entry_id, null)
  assert.deepEqual(insuranceDocument.expense_link, { kind: 'insurance', id: policy.id })
  assert.deepEqual({ uploadRequests, linkRequests }, insuranceRequests)
  results.push({ scenario: 'Offline insurance retries save one policy with its premium and original document', passed: true })

  // The chosen item amount already covers both blades. Retrying the purchase
  // must preserve one total, one document and unknown wear.
  const purchaseId = await uploadDocument(page, vehicle.id)
  const purchaseFile = await page.evaluate(async id => (await window.gc010.attachmentApi.get(id)).data, purchaseId)
  assert.equal(purchaseFile.consumable_receipt_revision, purchaseFile.revision)
  const purchaseRequests = { uploadRequests, linkRequests }
  const purchase = {
    resource: 'consumables', file: null, attachmentId: purchaseId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: {
      vehicle_id: vehicle.id, receipt_attachment_id: purchaseId, receipt_revision: purchaseFile.consumable_receipt_revision,
      consumable_type: 'wipers', description: 'Front blades', date: '2026-04-24', amount: 19.5, currency: 'EUR', quantity: 2,
    },
  }
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  assert.ok((await save(page, vehicle.id, '', purchase)).receiptPending)
  assert.ok((await save(page, vehicle.id, '', purchase)).receiptPending)
  assert.deepEqual((await rows(page)).map(row => row.path), ['/api/consumables'])
  await context.setOffline(false)
  await finish(page)
  await expectProgress(page, 'synced')
  const { purchases, purchaseLink, due } = await page.evaluate(async id => ({
    purchases: (await window.gc007.api.get('/consumables')).data.entries,
    purchaseLink: (await window.gc010.attachmentApi.get(id)).data.expense_link,
    due: (await window.gc007.api.get('/consumables/due')).data.items,
  }), purchaseId)
  assert.equal(purchases.length, 1)
  const [item] = purchases
  for (const field of ['consumable_type', 'description', 'date', 'quantity', 'amount', 'currency']) {
    assert.equal(item[field], purchase.payload[field])
  }
  assert.equal(item.wear.status, 'unknown')
  assert.deepEqual(due, [])
  assert.deepEqual(item.attachments.map(file => file.id), [purchaseId])
  assert.deepEqual(purchaseLink, { kind: 'consumable', id: item.id })
  assert.deepEqual({ uploadRequests, linkRequests }, purchaseRequests)
  results.push({ scenario: 'Offline consumable retries retain one item total and document with no wear alert', passed: true })

  // Make a real stale edit. The attachment must follow the corrected expense
  // after explicit review, despite the repair taking a new mutation key.
  const expense = await page.evaluate(async vehicleId => {
    const { api, mutationOptions } = window.gc007
    const created = await api.post('/fuel', { vehicle_id: vehicleId, liters: 10, total_price: 20, notes: 'Original expense' })
    const original = created.data.entry
    await api.put('/fuel/' + original.id, { notes: 'Newer server edit' }, mutationOptions(original))
    return original
  }, vehicle.id)
  const uploadsBeforeEdit = uploadRequests
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  const editConfig = await page.evaluate(row => window.gc007.mutationOptions(row), expense)
  await save(page, vehicle.id, 'Reviewed expense', { editId: expense.id, config: editConfig })
  await expectProgress(page, 'saved')
  await context.setOffline(false)
  await expectProgress(page, 'action')
  assert.equal(uploadRequests, uploadsBeforeEdit)
  assert.equal((await localRows(page))[0].parentId, null)
  await page.getByRole('button', { name: 'Review drafts', exact: true }).click()
  await page.getByRole('button', { name: 'Review this draft', exact: true }).click()
  await page.getByRole('cell', { name: 'Newer server edit', exact: true }).waitFor()
  await page.getByRole('cell', { name: 'Reviewed expense', exact: true }).waitFor()
  await page.getByRole('button', { name: 'Queue reviewed change', exact: true }).click()
  await page.getByRole('button', { name: 'Queue reviewed change', exact: true }).waitFor({ state: 'detached' })
  await finish(page)
  await expectProgress(page, 'synced')
  const revised = await counts(page, 'Reviewed expense')
  assert.deepEqual(revised.entries.map(row => row.id), [expense.id])
  assert.equal(revised.attachments.filter(row => row.entry_id === expense.id).length, 1)
  assert.equal(uploadRequests, uploadsBeforeEdit + 1)
  results.push({ scenario: 'A stale parent revision needs review, then the reviewed edit links the receipt once to the original entry', passed: true })

  for (const status of [413, 500]) {
    uploadStatus = status
    assert.equal((await save(page, vehicle.id, `GC010 upload ${status}`)).receiptPending, true)
    let draft = await waitForDraft(page, row => row.error?.httpStatus === status, 'upload failure ' + status)
    assert(draft.parentId && draft.bytes === Buffer.byteLength(PDF))
    await expectProgress(page, status === 413 ? 'action' : 'saved')
    await page.getByText('Expense saved; receipt not attached yet', { exact: false }).first().waitFor()
    const originalKey = draft.uploadKey
    await page.goto(`${origin}/api/auth/queue-test`)
    await page.waitForFunction(() => window.gc010 && window.gc007.auth.user)
    draft = (await localRows(page))[0]
    assert.equal(draft.uploadKey, originalKey)
    await expectProgress(page, status === 413 ? 'action' : 'saved')
    await page.getByText('Receipts waiting to attach', { exact: false }).first().waitFor()
    const downloaded = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download original' }).click()
    const file = await downloaded
    assert.equal((await readFile(await file.path())).toString(), PDF)
    await page.screenshot({ path: join(output, `receipt-${status}.png`), fullPage: true })
    uploadStatus = null
    assert.equal((await review(page, 'retry', draft)).success, true)
    await finish(page)
    await expectProgress(page, 'synced')
    const after = await counts(page, `GC010 upload ${status}`)
    assert.equal(after.entries.length, 1)
    assert.equal(after.attachments.filter(row => row.entry_id === after.entries[0].id).length, 1)
    results.push({ scenario: `Upload ${status}: visible pending status, reload, original download and same-key retry`, passed: true })
  }

  const beforeScan = (await counts(page, '')).attachments.length
  await page.evaluate(async ({ vehicle, text }) => {
    const file = new File([text], 'scanned.pdf', { type: 'application/pdf' })
    await window.gc010.attachmentApi.upload(file, { vehicleId: vehicle,
      operationKey: window.gc010.receiptUploadKey(file), identity: window.gc010.getBoundIdentity() })
    // Simulate the OCR response having committed before its callback hands off
    // an ID: save must reuse the upload identity instead of creating an orphan.
    await window.gc010.save({ resource: 'fuel', payload: { vehicle_id: vehicle, liters: 10, total_price: 20, notes: 'GC010 OCR handoff' },
      config: window.gc007.mutationOptions(), file })
  }, { vehicle: vehicle.id, text: PDF })
  await finish(page)
  const scanned = await counts(page, 'GC010 OCR handoff')
  assert.equal(scanned.attachments.length, beforeScan + 1)
  assert.equal(scanned.attachments.filter(row => row.entry_id === scanned.entries[0].id).length, 1)
  results.push({ scenario: 'OCR upload/expense-save race shares the original upload key and leaves no duplicate file', passed: true })

  linkConflict = true
  assert.equal((await save(page, vehicle.id, 'GC010 link conflict')).receiptPending, true)
  let draft = await waitForDraft(page, row => row.status === 'mutation_conflict', 'link conflict')
  assert.equal(draft.status, 'mutation_conflict')
  assert(draft.attachmentId && draft.bytes)
  await expectProgress(page, 'action')
  const conflictAttachmentId = draft.attachmentId
  const beforeLinkRetry = uploadRequests
  linkConflict = false
  // The fixture supplies the real initial upload revision (1); PDFs may finish
  // extraction meanwhile, so refresh the conflict through the real endpoint.
  await review(page, 'retry', draft)
  await force(page)
  draft = (await localRows(page))[0]
  if (draft) { assert.equal(draft.status, 'mutation_conflict'); await review(page, 'retry', draft) }
  await finish(page)
  await expectProgress(page, 'synced')
  assert.equal(uploadRequests, beforeLinkRetry)
  const recoveredConflict = await counts(page, 'GC010 link conflict')
  assert.equal(recoveredConflict.entries.length, 1)
  assert.deepEqual(recoveredConflict.attachments.filter(row => row.entry_id === recoveredConflict.entries[0].id).map(row => row.id), [conflictAttachmentId])
  results.push({ scenario: 'Link 409 retains Blob and uploaded ID; explicit retry links without another upload', passed: true })

  const attachmentsBeforeLoss = (await counts(page, '')).attachments.length
  loseUpload = true
  await save(page, vehicle.id, 'GC010 lost upload response')
  draft = await waitForDraft(page, row => row.status === 'retry' && loseUpload === false, 'lost upload response')
  assert(draft && draft.bytes)
  uploadStatus = null
  await review(page, 'retry', draft)
  await finish(page)
  const lost = await counts(page, 'GC010 lost upload response')
  assert.equal(lost.entries.length, 1)
  assert.equal(lost.attachments.length, attachmentsBeforeLoss + 1)
  assert.equal(lost.attachments.filter(row => row.entry_id === lost.entries[0].id).length, 1)
  assert(uploadedResponses >= 2)
  results.push({ scenario: 'Upload commits then response is lost: persistent key prevents duplicate files', passed: true })

  blockWrites = true; await context.setOffline(true)
  await save(page, vehicle.id, 'GC010 A private receipt')
  await expectProgress(page, 'saved')
  const aDraft = (await localRows(page))[0]
  const requestsBeforeSwitch = uploadRequests
  await page.evaluate(() => window.gc007.auth.logout())
  await page.locator('[data-receipt-status]').waitFor({ state: 'detached' })
  await context.setOffline(false); await login(page, 'B'); blockWrites = false
  await force(page)
  assert.equal(uploadRequests, requestsBeforeSwitch)
  assert.deepEqual((await review(page, 'list')).entries, [])
  assert.equal(await page.locator('[data-receipt-status]').count(), 0)
  assert.equal(await page.getByText('original.pdf', { exact: true }).count(), 0)
  await login(page, 'A')
  await expectProgress(page, 'action')
  const owned = (await review(page, 'list')).entries
  assert(owned.some(row => row.id === aDraft.id && row.hasFile))
  assert.equal(uploadRequests, requestsBeforeSwitch)
  await page.getByRole('button', { name: 'Review drafts', exact: true }).click()
  await page.getByRole('button', { name: 'Review this draft', exact: true }).click()
  await page.getByRole('button', { name: 'Resume for this account', exact: true }).click()
  await page.getByRole('button', { name: 'Resume for this account', exact: true }).waitFor({ state: 'detached' })
  await finish(page)
  await expectProgress(page, 'synced')
  assert.equal(uploadRequests, requestsBeforeSwitch + 1)
  const resumed = await counts(page, 'GC010 A private receipt')
  assert.equal(resumed.entries.length, 1)
  assert.equal(resumed.attachments.filter(row => row.entry_id === resumed.entries[0].id).length, 1)
  results.push({ scenario: 'Logout clears progress, B sees no file or status and only A can resume the receipt and confirm its link', passed: true })

  // Removing a draft also empties the local queue. It must never look like a
  // successful link, even after a previously successful save in the same tab.
  uploadStatus = 413
  await save(page, vehicle.id, 'Discard receipt only')
  await waitForDraft(page, row => row.error?.httpStatus === 413, 'rejected receipt for removal')
  await expectProgress(page, 'action')
  await page.getByRole('button', { name: 'Remove local receipt draft', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await until(async () => !(await localRows(page)).length, 'original owner removes the local file')
  uploadStatus = null
  await page.locator('[data-receipt-status]').waitFor({ state: 'detached' })
  const discarded = await counts(page, 'Discard receipt only')
  assert.equal(discarded.entries.length, 1)
  assert.equal(discarded.attachments.filter(row => row.entry_id === discarded.entries[0].id).length, 0)
  results.push({ scenario: 'Explicit receipt removal clears the status without reporting a synced attachment or deleting the expense', passed: true })

  // An IDB quota failure must abort BOTH writes and leave the form's File usable.
  const quota = await fillOfflineForm(context, vehicle.id, 'Keep this expense')
  const worker = context.serviceWorkers()[0]
  await worker.evaluate(() => {
    self.gc010Put = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (...args) { if (this.name === 'receipts') throw new DOMException('test quota', 'QuotaExceededError'); return self.gc010Put.apply(this, args) }
  })
  try {
    await checkFailedSave(quota, 'Keep this expense', /quota/i)
  } finally {
    await worker.evaluate(() => { IDBObjectStore.prototype.add = self.gc010Put })
  }
  results.push({ scenario: 'Quota failure aborts both writes and leaves the real form and File editable', passed: true })

  // The worker and page have no SyncManager. An online save should attempt
  // replay promptly and recover via the normal foreground timer after backoff.
  uploadStatus = 503
  const started = Date.now()
  assert.equal((await save(page, vehicle.id, 'Automatic retry')).receiptPending, true)
  const failed = await waitForDraft(page, row => row.error?.httpStatus === 503, 'initial foreground attempt')
  assert(Date.now() - started < 10000, 'first replay waited for the periodic retry')
  assert.equal(failed.status, 'retry')
  await expectProgress(page, 'saved')
  uploadStatus = null
  await until(async () => !(await localRows(page)).length, 'automatic foreground retry after backoff', 80000)
  assert(Date.now() >= failed.retryAt)
  await expectProgress(page, 'synced')
  const recovered = await counts(page, 'Automatic retry')
  assert.equal(recovered.entries.length, 1)
  assert.equal(recovered.attachments.filter(row => row.entry_id === recovered.entries[0].id).length, 1)
  results.push({ scenario: 'Foreground upload retries a 503 automatically after backoff without Background Sync', passed: true })
}

// F05-F. A distinct garage, account session and browser profile keep every
// assertion independent of the fuel fixture. Set GC_CHARGING_ONLY=1 for this group.
async function chargingReceipts() {
  let page = await pageIn(context, false)
  await login(page, 'A')
  const vehicle = await page.evaluate(async () => (await window.gc007.api.post('/vehicles', {
    name: 'Receipt EV', fuel_type: 'electric',
  })).data.vehicle)
  const base = '/vehicles/' + vehicle.id
  const collection = base + '/charging'
  const go = path => page.evaluate(path => {
    history.pushState({}, '', path)
    dispatchEvent(new PopStateEvent('popstate'))
  }, path)
  const button = name => page.getByRole('button', { name, exact: true })
  const field = name => page.locator('form [name="' + name + '"]')
  const read = path => page.evaluate(async path => (await window.gc007.api.get(path)).data, path)
  const offline = async () => {
    blockWrites = true
    await context.setOffline(true)
    await page.waitForFunction(() => !navigator.onLine)
  }
  const reconnect = async () => {
    blockWrites = false
    await context.setOffline(false)
    await page.waitForFunction(() => navigator.onLine)
  }
  const photo = async name => {
    const bytes = await page.locator('form').screenshot({ type: 'jpeg' })
    await page.locator('form input[type=file]').first().setInputFiles({ name, mimeType: 'image/jpeg', buffer: bytes })
    return bytes
  }
  const checkPhoto = async (file, bytes, id) => {
    assert.equal(file.vehicle_id, vehicle.id)
    assert.equal(file.entry_id, id)
    assert.equal(file.category, 'receipt')
    const stored = await page.evaluate(async id => {
      const response = await fetch('/api/attachments/' + id + '/download')
      return Array.from(new Uint8Array(await response.arrayBuffer()))
    }, file.id)
    assert(Buffer.from(stored).equals(bytes), 'The linked original must match the selected JPEG')
  }
  const saveForm = async () => {
    await button('Save').click()
    await page.waitForURL(origin + base)
  }
  const checkLedger = async (expected, linked) => {
    const sessions = await read(collection)
    const summary = await read(base + '/expenses-summary?year=2025')
    const documents = await read('/attachments?vehicle_id=' + vehicle.id)
    assert.equal(sessions.total, expected.length)
    assert.equal(summary.entry_counts.charging, expected.length)
    assert.equal(summary.totals.charging, expected.reduce((sum, cents) => sum + cents, 0) / 100)
    assert.equal(summary.totals.grand_total, summary.totals.charging)
    assert.deepEqual(sessions.entries.map(row => row.amount).sort(), expected.map(cents => (cents / 100).toFixed(2)).sort())
    assert.equal(documents.total, linked)
    for (const document of documents.attachments) {
      const parent = sessions.entries.find(row => row.id === document.entry_id)
      assert(parent?.attachments.some(file => file.id === document.id))
      assert.deepEqual(document.expense_link, { kind: 'charging', id: parent.id })
    }
    return sessions.entries
  }

  // A page with no controlling worker must not imply a local save.
  await go(base + '/fuel/add')
  await field('energy_kwh').fill('20')
  await offline()
  await page.getByText(/Charging requires an internet connection/).waitFor()
  assert.equal(await button('Save').isDisabled(), true)
  assert.deepEqual(await rows(page), [])
  await page.close()
  await context.setOffline(false)
  blockWrites = false
  results.push({ scenario: 'A charging form without worker support stays explicitly online only', passed: true })

  // Open from the cached vehicle header, not from an already mounted editor.
  // No worker on the first visit. Open a new, bound tab after it takes over.
  const installer = await pageIn(context)
  page = await pageIn(context)
  await installer.close()
  await read(base + '?view=header')
  const uploads = uploadRequests
  const links = linkRequests
  const edits = chargingEdits
  await offline()
  await go(base + '/fuel/add')
  await field('date').fill('2025-04-10')
  await field('location_type').selectOption('public')
  await field('energy_kwh').fill('20,125')
  await field('tariff_per_kwh').fill('0.25')
  await field('fixed_fee').fill('1.50')
  await field('billed_total').fill('6.20')
  await field('notes').fill('Offline EV')
  await field('measurement_point').selectOption('charger')
  await field('odometer').fill('1000')
  await page.locator('details#charge-evidence > summary').press('Enter')
  await field('end_charge_percent').fill('80,25')
  await field('session_order').fill('1')
  await field('history_complete').selectOption('false')
  const jpeg = await photo('charge.jpg')
  await saveForm()
  // Cold restart immediately on the form's acknowledgement, without waiting
  // for progress events or letting the page inspect the queue before exit.
  await context.close()
  context = await reopenBrowser()
  const probe = await context.newPage()
  await probe.goto(origin + '/api/auth/storage-check')
  const pending = await rows(probe)
  const receipts = await localRows(probe)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].path, '/api' + collection)
  assert.equal(pending[0].method, 'POST')
  assert.equal(JSON.parse(pending[0].body).billed_total, '6.20')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].id, pending[0].id)
  assert.equal(receipts[0].resource, 'charging')
  assert.equal(receipts[0].vehicleId, vehicle.id)
  assert.equal(receipts[0].bytes, jpeg.length)
  assert.equal(uploadRequests, uploads)
  await probe.close()
  blockWrites = false
  page = await pageIn(context)
  await until(async () => !(await localRows(page)).length, 'charging receipt after browser restart')
  await expectProgress(page, 'synced')
  await force(page)
  assert.deepEqual(await rows(page), [])
  const [first] = await checkLedger([620], 1)
  assert.equal(first.energy_kwh, '20.125')
  assert.equal(first.measurement_point, 'charger')
  assert.equal(first.odometer, 1000)
  assert.equal(first.end_charge_percent, '80.25')
  assert.equal(first.session_order, 1)
  assert.equal(first.history_complete, false)
  assert.equal(first.cost_basis, 'billed')
  assert.equal(first.attachments.length, 1)
  await checkPhoto(first.attachments[0], jpeg, first.id)
  assert.equal(uploadRequests, uploads + 1)
  assert.equal(linkRequests, links)
  assert.equal(chargingEdits, edits + 1)
  results.push({ scenario: 'Offline charge survives immediate browser restart with one billed total, original JPEG and single link', passed: true })

  // Save against the revision the edit form actually displayed. No upload
  // until the user accepts a repair against the newer server revision.
  const item = collection + '/' + first.id
  await go(item + '/edit')
  await field('notes').fill('Offline bill')
  await field('billed_total').fill('7,30')
  await page.evaluate(async ({ item, first }) => {
    const { api, mutationOptions } = window.gc007
    await api.put(item, { notes: 'Remote bill', billed_total: '8.40' }, mutationOptions(first))
  }, { item, first })
  await offline()
  const editPhoto = await photo('updated.jpg')
  await saveForm()
  await expectProgress(page, 'saved')
  const [edit] = await rows(page)
  assert.equal(edit.path, '/api' + item)
  assert.equal(edit.headers['If-Match'], '"' + first.revision + '"')
  await reconnect()
  await expectProgress(page, 'action')
  assert.equal(uploadRequests, uploads + 1)
  assert.equal((await localRows(page))[0].parentId, null)
  await checkLedger([840], 1)
  await button('Review drafts').click()
  await button('Review this draft').click()
  for (const text of ['Remote bill', 'Offline bill', '8.40', '7.30']) {
    await page.getByRole('cell', { name: text, exact: true }).waitFor()
  }
  await page.locator('article [name=billed_total]').fill('7,35')
  await button('Queue reviewed change').click()
  await button('Queue reviewed change').waitFor({ state: 'detached' })
  await finish(page)
  await expectProgress(page, 'synced')
  const [updated] = await checkLedger([735], 2)
  assert.equal(updated.id, first.id)
  assert.equal(updated.notes, 'Offline bill')
  assert.equal(updated.attachments.length, 2)
  await checkPhoto(updated.attachments.find(file => file.id !== first.attachments[0].id), editPhoto, first.id)
  assert.equal(uploadRequests, uploads + 2)
  assert.equal(linkRequests, links)
  // In addition to the first link, the server edit, reviewed edit and second link committed.
  assert.equal(chargingEdits, edits + 4)
  results.push({ scenario: 'Conflicting charge edit pauses the JPEG until explicit repair and retains both links on the same session', passed: true })

  await offline()
  await go(base + '/fuel/add')
  await field('date').fill('2025-04-11')
  await field('energy_kwh').fill('9')
  await field('billed_total').fill('1.99')
  await field('notes').fill('Owner A charge')
  const privatePhoto = await photo('owner-a.jpg')
  await saveForm()
  await expectProgress(page, 'saved')
  const [draft] = await localRows(page)
  await page.evaluate(() => window.gc007.auth.logout())
  await page.locator('[data-receipt-status]').waitFor({ state: 'detached' })
  await context.setOffline(false)
  await login(page, 'B')
  blockWrites = false
  await force(page)
  assert.deepEqual((await review(page, 'list')).entries, [])
  assert.deepEqual((await message(page, { type: 'REVIEW_OFFLINE_QUEUE', action: 'list', identity: await identity(page) })).entries, [])
  assert.equal(await page.locator('[data-receipt-status]').count(), 0)
  assert.equal(await page.getByText('owner-a.jpg', { exact: true }).count(), 0)
  assert.equal(uploadRequests, uploads + 2)
  await login(page, 'A')
  await expectProgress(page, 'action')
  assert.equal((await review(page, 'list')).entries[0].id, draft.id)
  await checkLedger([735], 2)
  await button('Review drafts').click()
  await button('Review this draft').click()
  await button('Resume for this account').click()
  await button('Resume for this account').waitFor({ state: 'detached' })
  await finish(page)
  await expectProgress(page, 'synced')
  const resumed = (await checkLedger([735, 199], 3)).find(row => row.notes === 'Owner A charge')
  assert.equal(resumed.amount, '1.99')
  assert.equal(resumed.attachments.length, 1)
  await checkPhoto(resumed.attachments[0], privatePhoto, resumed.id)
  assert.equal(uploadRequests, uploads + 3)
  assert.equal(linkRequests, links)
  assert.equal(chargingEdits, edits + 5)
  results.push({ scenario: 'Offline charging photo stays private on account change until the original account resumes it', passed: true })

  // A reviewed upload already has a server ID. The parent claims it in
  // the same transaction. Retrying the local save must not upload or link again.
  const attachmentId = await uploadDocument(page, vehicle.id)
  const { revision } = await read('/attachments/' + attachmentId)
  const intent = {
    resource: 'charging', file: null, attachmentId, config: await page.evaluate(() => window.gc007.mutationOptions()),
    payload: { vehicle_id: vehicle.id, date: '2025-04-12', location_type: 'public', billed_total: '0.00',
      currency: 'GBP', notes: 'Uploaded charge', receipt_attachment_id: attachmentId, receipt_revision: revision },
  }
  await offline()
  const submit = () => save(page, vehicle.id, 'Uploaded charge', intent)
  assert.ok((await Promise.all([submit(), submit()])).every(result => result.receiptPending))
  assert.equal((await rows(page)).length, 1)
  const [reference] = await localRows(page)
  assert.equal(reference.attachmentId, attachmentId)
  assert.equal(reference.bytes, undefined)
  await reconnect()
  await until(async () => !(await localRows(page)).length, 'charging reviewed receipt')
  await expectProgress(page, 'synced')
  const reviewed = (await checkLedger([735, 199, 0], 4)).find(row => row.notes === 'Uploaded charge')
  assert.deepEqual(reviewed.attachments.map(file => file.id), [attachmentId])
  assert.equal(uploadRequests, uploads + 4)
  assert.equal(linkRequests, links)
  assert.equal(chargingEdits, edits + 5)
  results.push({ scenario: 'Duplicate offline submission of a reviewed receipt reuses its upload and makes one free charge with no second link request', passed: true })
}

async function runIsolated(run) {
  profile = await mkdtemp(join(output, 'profile-'))
  try {
    context = await reopenBrowser()
    await run()
  } finally {
    await context?.close().catch(() => {})
    await rm(profile, { recursive: true, force: true })
  }
}

try {
  if (process.env.GC_CHARGING_ONLY !== '1') await runIsolated(expenseReceipts)
  if (mode !== 'before') await runIsolated(chargingReceipts)
  assert.deepEqual(results.filter(row => row.browserError), [])
  console.log(JSON.stringify(results, null, 2))
} catch (error) { console.log(JSON.stringify(results, null, 2)); throw error } finally {
  await new Promise(resolve => server.close(resolve))
}
