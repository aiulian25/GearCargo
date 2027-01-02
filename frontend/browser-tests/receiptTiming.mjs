/* global document, window, navigator, indexedDB, crypto, MessageChannel, fetch, console, performance */
// P06-A. Use the disposable B03 garage only. Hold committed replies at the
// proxy so a slow server affects worker requests as well as page requests.
import assert from 'node:assert/strict'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { observeReceipt } from './performanceJourneys.mjs'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
const headers = { 'X-B03-Fixture': 'disposable-browser-only' }
const delay = 5000
const device = { latency: 40, down: 1500000, up: 500000 }
const mebibyte = 1024 * 1024
// Time for the worker to retry after its own request timeout, beyond carrying the uploads and the held replies.
const retryAllowanceMs = 15000
const pollMs = 250
const repeats = Number(env.P06_REPEATS || 3)
assert.ok(Number.isInteger(repeats) && repeats > 0)
const builds = [['current', env.GC_BUILD]]
if (env.GC_PREVIOUS_BUILD) builds.unshift(['previous', env.GC_PREVIOUS_BUILD])

// Start another receipt operation through the real worker before tapping Save.
// Wait for the older write at the proxy, not merely for a queued row.
async function enqueueOlder() {
  const identity = await (await fetch('/api/auth/offline-identity')).json()
  const channel = new MessageChannel()
  const reply = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data) })
  navigator.serviceWorker.controller.postMessage({
    type: 'SAVE_RECEIPT_EXPENSE', identity, online: true,
    parent: { path: '/api/fuel', method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-GearCargo-Mutation-Version': '1' },
      payload: { vehicle_id: 1, liters: 10, total_price: 20, notes: 'Earlier receipt' } },
    receipt: { name: 'earlier.pdf', blob: new window.Blob(['%PDF-1.4\n%%EOF']), uploadKey: crypto.randomUUID() },
  }, [channel.port2])
  const result = await reply
  channel.port1.close()
  if (!result.success) throw new Error('Could not queue the earlier save')
  if (!result.handlesReplay) navigator.serviceWorker.controller.postMessage({ type: 'FORCE_SYNC', identity })
}

async function snapshot() {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('GearCargoMutationIdentity')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    const tx = db.transaction(['pending', 'receipts'])
    const parents = tx.objectStore('pending').getAll()
    const receipts = tx.objectStore('receipts').getAll()
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error) })
    const parent = parents.result.find(row => JSON.parse(row.body).notes === 'P06 test')
    const receipt = receipts.result.find(row => row.id === parent?.id)
    return { bytes: receipt?.blob?.size, parents: parents.result.length, receipts: receipts.result.length }
  } finally {
    db.close()
  }
}

// The online check waits as long as the configured link needs to carry the upload and hold each reply:
// a 10 MiB receipt alone occupies the upload direction for about 21 seconds (FIX-231).
function deliveryBudgetMs(uploadBytes, writes) {
  return uploadBytes * 1000 / device.up + writes * (delay + device.latency) + retryAllowanceMs
}

async function within(budgetMs, failure, check) {
  const deadline = performance.now() + budgetMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (performance.now() > deadline) throw new Error(`${failure} within ${Math.round(budgetMs)} ms`)
    await sleep(pollMs)
  }
}

async function trial(browser, build, scenario, index) {
  const [label, directory] = build
  const offline = scenario === 'offline'
  const backlog = scenario === 'backlog'
  const sizeMiB = scenario === 'boundary' ? 10 : 1
  const server = await serve(directory, env.GC_BACKEND_SOCKET, device)
  const { origin, traffic } = server
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-GB', timezoneId: 'UTC' })
  const page = await context.newPage()
  const older = Promise.withResolvers()
  const held = []
  traffic.beforeReply = async (row, status) => {
    if (!['PUT', 'POST'].includes(row.method) || !/^\/api\/fuel(\/\d+)?$/.test(row.path)) return
    held.push({ status, row })
    if (row.path === '/api/fuel') older.resolve()
    await sleep(delay)
  }
  try {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    const reset = await context.request.post('/__b03/reset', { headers })
    assert.equal(reset.status(), 200)
    const { fuelId } = await reset.json()
    const login = await context.request.post('/api/auth/login', { data: {
      email: 'garage@example.invalid', password: 'BrowserFixture123!',
    } })
    assert.equal(login.status(), 200)
    await page.goto('/vehicles/1/fuel/add?edit=' + fuelId)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated'
      && document.querySelector('main #liters')?.value > 0, null, { timeout: 60000 })
    // Load under the active worker so it has the account's current binding.
    await page.reload()
    await page.waitForFunction(() => document.querySelector('main #liters')?.value > 0)
    await page.locator('main #notes').fill('P06 test')
    const save = page.getByRole('button', { name: 'Save', exact: true })
    if (offline) {
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine)
    }
    // A file picker can supply only a filename and bytes. Exercise the Blob
    // route without an early OCR upload or a server-side attachment reference.
    await page.evaluate(mib => {
      const bytes = new Uint8Array(mib * 1024 * 1024)
      bytes.set(new window.TextEncoder().encode('%PDF-1.4\n'))
      bytes.set(new window.TextEncoder().encode('%%EOF\n'), bytes.length - 6)
      const input = document.querySelector('main input[type=file]:not([capture])')
      const data = new window.DataTransfer()
      data.items.add(new window.File([bytes], 'receipt.pdf'))
      input.files = data.files
      input.dispatchEvent(new window.Event('change', { bubbles: true }))
    }, sizeMiB)
    await page.getByText(sizeMiB + '.0 MB', { exact: true }).waitFor()
    await save.scrollIntoViewIfNeeded()
    await page.evaluate(observeReceipt)
    if (backlog) {
      await page.evaluate(enqueueOlder)
      await Promise.race([older.promise, sleep(8000, null, { ref: false }).then(() => { throw new Error('No active backlog') })])
    }
    const client = await page.evaluate(() => ({ online: navigator.onLine, worker: navigator.serviceWorker.controller?.state }))
    assert.deepEqual(client, { online: !offline, worker: 'activated' }, 'Client or worker not as the case needs')
    await save.evaluate(button => button.addEventListener('click', () => {
      window.__p06Start = window.performance.now()
    }, { capture: true, once: true }))
    await save.tap()
    await page.waitForFunction(() => window.__b03FormClosed && window.__b03ReceiptAck)
    const timing = await page.evaluate(() => ({
      ackMs: Math.round((window.__b03ReceiptAck - window.__p06Start) * 10) / 10,
      closedMs: Math.round((window.__b03FormClosed - window.__p06Start) * 10) / 10,
    }))
    assert.ok(timing.ackMs > 0 && timing.ackMs <= timing.closedMs)
    const stored = await page.evaluate(snapshot)
    const receiptBytes = sizeMiB * mebibyte
    assert.deepEqual(stored, { bytes: receiptBytes, parents: backlog ? 2 : 1, receipts: backlog ? 2 : 1 })
    if (label === 'current') {
      assert.ok(timing.closedMs < 3000, 'Form waited for the worker network timeout')
      if (backlog) assert.ok(!held[0].row.end, 'Older request finished before the form closed')
    }
    // The local measurement is kept whatever the online check finds afterwards.
    const sample = { label, index, scenario, sizeMiB, ...timing, ...client }
    await appendFile(join(env.GC_BROWSER_OUTPUT, 'timings.jsonl'), JSON.stringify(sample) + '\n')
    console.log(sample)
    if (offline) {
      assert.equal(held.length, 0)
      return
    }
    const writes = backlog ? 2 : 1
    const budgetMs = deliveryBudgetMs(receiptBytes, writes)
    await within(budgetMs, 'The delayed fuel writes did not finish', () =>
      held.filter(({ row }) => row.end).length >= writes && held.some(({ row }) => row.method === 'PUT' && row.end))
    for (const { row, status } of held.filter(({ row }) => row.end)) {
      assert.ok(row.end - row.start >= delay)
      assert.ok(status === 200 || status === 201)
    }
    // The held reply outlasts the worker's timeout, so the receipt links on a later retry, which
    // receiptRecovery.mjs checks together with the emptied queue.
    const state = await context.request.get('/__b03/state', { headers })
    assert.equal((await state.json()).notes, 'P06 test')
    const delivery = { label, index, scenario, sizeMiB, budgetMs: Math.round(budgetMs), delayedWrites: held.length }
    await appendFile(join(env.GC_BROWSER_OUTPUT, 'deliveries.jsonl'), JSON.stringify(delivery) + '\n')
    console.log(delivery)
  } finally {
    await context.close()
    await server.close()
  }
}

const browser = await chromium.launch({ executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'] })
try {
  for (let index = 1; index <= repeats; index++) {
    for (const build of index % 2 ? builds : [...builds].reverse()) {
      for (const scenario of ['empty', 'backlog', 'offline', 'boundary']) {
        await trial(browser, build, scenario, index)
      }
    }
  }
} finally {
  await browser.close()
}
