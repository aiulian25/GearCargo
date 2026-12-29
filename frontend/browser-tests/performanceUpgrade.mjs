/* global console, indexedDB, navigator, window */
// R01. R01_UPGRADE_ONLY=1 GC_PREVIOUS_BUILD=/path/to/dist scripts/benchmark-browser.sh
// Run both releases against one disposable B03 garage. Keep the same origin,
// browser profile, login and saved data throughout each round trip.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { dashboard, journeys, observeReceipt } from './performanceJourneys.mjs'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
const { GC_GARAGE_PROFILE: profile, GC_BROWSER_OUTPUT: output } = env
assert.ok(['small', 'large'].includes(profile))
const carCount = profile === 'small' ? 1 : 10
const headers = { 'X-B03-Fixture': 'disposable-browser-only' }
const old = resolve(env.GC_PREVIOUS_BUILD)
const current = resolve(env.GC_BUILD)

async function entry(build) {
  const html = await readFile(join(build, 'index.html'), 'utf8')
  const script = html.match(/<script type="module"[^>]+src="([^"]+)"/)?.[1]
  assert.ok(script, 'Missing release entry script')
  return script
}
const previousEntry = await entry(old)
const currentEntry = await entry(current)
assert.notEqual(previousEntry, currentEntry, 'Supply two distinct releases')

// Read all three stores in one transaction. An empty queue alone could also mean
// a lost draft or an edit moved to recovery.
async function queueState() {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('GearCargoMutationIdentity')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    const tx = db.transaction(['pending', 'receipts', 'quarantine'])
    const parents = tx.objectStore('pending').getAll()
    const receipts = tx.objectStore('receipts').getAll()
    const paused = tx.objectStore('quarantine').count()
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error) })
    return {
      edits: parents.result.map(row => ({ path: row.path, notes: JSON.parse(row.body).notes,
        bytes: receipts.result.find(child => child.id === row.id)?.blob?.size })),
      receipts: receipts.result.length, paused: paused.result,
    }
  } finally {
    db.close()
  }
}
const empty = { edits: [], receipts: 0, paused: 0 }

async function until(check, description) {
  for (let i = 0; i < 450; i++) {
    if (await check()) return
    await sleep(100)
  }
  assert.fail(description)
}

async function roundTrip(mobile) {
  const device = mobile ? 'mobile' : 'desktop'
  const root = await mkdtemp(join(output, device + '-'))
  const dist = join(root, 'dist')
  const errors = []
  let context, server, step = 'login'
  async function launch(offline) {
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      baseURL: server.origin, offline, executablePath: env.GC_CHROMIUM || chromium.executablePath(),
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile, locale: 'en-GB', timezoneId: 'UTC',
      args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
    })
    const page = context.pages()[0]
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(20000)
    return page
  }
  async function state() {
    const response = await context.request.get('/__b03/state', { headers })
    assert.equal(response.status(), 200)
    return response.json()
  }
  const activate = target => mobile ? target.tap() : target.click()
  const script = page => page.locator('script[type=module][src]').getAttribute('src')
  try {
    await symlink(old, dist)
    server = await serve(dist, env.GC_BACKEND_SOCKET, {})
    const { traffic } = server
    let page = await launch(false)
    const reset = await context.request.post('/__b03/reset', { headers })
    assert.equal(reset.status(), 200)
    const { fuelId } = await reset.json()
    const fuel = '/api/fuel/' + fuelId
    const login = await context.request.post('/api/auth/login', { data: {
      email: 'garage@example.invalid', password: 'BrowserFixture123!',
    } })
    assert.equal(login.status(), 200)
    const file = await context.request.get('/__b03/receipt', { headers })
    const receipt = { name: 'r01.png', mimeType: 'image/png', buffer: await file.body() }
    assert.equal(receipt.buffer.length, 1024 * 1024)
    await page.goto('/')
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')

    for (const [direction, build, from, to] of [
      ['upgrade', current, previousEntry, currentEntry], ['rollback', old, currentEntry, previousEntry],
    ]) {
      const label = [profile, device, direction].join(' ')
      const measure = async (name, action) => {
        step = direction + ' ' + name
        const start = traffic.rows.length
        await action.start()
        await action.usable()
        // B03 shows only the service alerts. P02-C adds insurance alerts
        // from the recommendations endpoint, checked in journeys().
        if (direction === 'upgrade' && name === 'checklists'
          && !traffic.rows.slice(start).some(row => row.path === '/api/checklists/recommendations')) {
          await page.waitForFunction(count => {
            const links = [...window.document.querySelectorAll('main a[href^="/vehicles/"]')]
            return links.length === count && window.document.querySelectorAll('main button:has(h3)').length === 4
              && links.every((link, i) => link.pathname === '/vehicles/' + (i + 1)
                && link.textContent.includes(count === 1 ? 'Expense 98' : 'Expense 998')
                && link.textContent.includes('Car ' + String(i + 1).padStart(2, '0')))
          }, carCount)
        } else await action.final()
        if (name === 'receipt') {
          await until(() => traffic.rows.slice(start).some(r =>
            r.method === 'PUT' && r.path === action.linkPath && r.status === 200), 'No successful receipt link')
        }
      }
      await measure('dashboard', dashboard(page, profile))
      assert.equal(await script(page), from)
      await journeys(page, { measure, mobile, profile, receipt })
      await until(async () => !(await page.evaluate(queueState)).receipts, 'Online receipt remained pending')
      assert.deepEqual(await page.evaluate(queueState), empty)
      console.log(label, from, 'navigation, edit, checklists and online receipt verified')

      step = direction + ' worker install'
      const before = await state()
      await page.goto('/vehicles/1/fuel/add?edit=' + fuelId)
      await page.waitForFunction(value => window.document.querySelector('main #notes')?.value === value, before.notes)
      await symlink(build, join(root, 'next'))
      await rename(join(root, 'next'), dist)
      const registration = await page.evaluateHandle(() => navigator.serviceWorker.getRegistration())
      await registration.evaluate(async reg => { await reg.update() })
      await page.waitForFunction(reg => reg.waiting?.state === 'installed', registration)
      const next = await registration.evaluateHandle(reg => reg.waiting)
      assert.equal(await script(page), from)

      // Save through the old form with the next worker installed but waiting.
      // Deny the proxy as well as the page, including background sync at startup.
      step = direction + ' save offline'
      traffic.offline = true
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine)
      const start = traffic.rows.length
      const note = 'Offline ' + label
      const pending = { edits: [{ path: fuel, notes: note, bytes: receipt.buffer.length }], receipts: 1, paused: 0 }
      await page.locator('main #notes').fill(note)
      await page.locator('main input[type=file]:not([capture])').setInputFiles(receipt)
      await page.getByText('1.0 MB', { exact: true }).waitFor()
      await page.evaluate(observeReceipt)
      await activate(page.getByRole('button', { name: 'Save', exact: true }))
      await page.waitForFunction(() => window.__b03ReceiptAck && window.__b03FormClosed)
      assert.deepEqual(await page.evaluate(queueState), pending)
      await next.evaluate(worker => worker.postMessage({ type: 'SKIP_WAITING' }))
      // The update can reload the document and invalidate the old JS handle.
      await page.waitForFunction(async () => {
        const reg = await navigator.serviceWorker.getRegistration()
        return !reg.waiting && reg.active?.state === 'activated' && reg.active === navigator.serviceWorker.controller
      })
      await context.close()

      step = direction + ' restart offline'
      page = await launch(true)
      const cdp = await context.newCDPSession(page)
      await cdp.send('Network.enable')
      const home = dashboard(page, profile, true)
      const response = await home.start()
      assert.ok(response.fromServiceWorker())
      // The first document can replace Chromium's initial offline renderer.
      await cdp.send('Network.overrideNetworkState', {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none',
      })
      await home.usable()
      // B03 never fetched /insurance/badges. The first offline launch of
      // P03-B must flag that unavailable panel but still render cached data.
      const missingBadges = direction === 'upgrade' && !traffic.rows.some(row => row.path === '/api/insurance/badges')
      if (missingBadges) {
        await page.locator('#insurance-error[role="alert"]').waitFor()
        await page.waitForFunction(count => {
          return window.document.querySelectorAll('main [data-vehicle-id] a:has(h3)').length === count
            && window.document.querySelector('#due-soon-list li a')
            && window.document.querySelectorAll('main ul:not(#due-soon-list) a[href*="/timeline?type="][href*="&focus="]').length === 5
        }, carCount)
        await page.locator('[data-receipt-status="saved"]').waitFor()
      } else await home.final()
      assert.equal(await page.evaluate(() => navigator.onLine), false)
      assert.equal(await script(page), to)
      assert.deepEqual(await page.evaluate(queueState), pending)
      assert.equal(traffic.rows.length, start)
      console.log(label, to, 'offline restart verified, one pending edit and one 1 MiB receipt')

      step = direction + ' reconnect'
      traffic.offline = false
      await context.setOffline(false)
      await cdp.send('Network.overrideNetworkState', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi',
      })
      await page.waitForFunction(() => navigator.onLine)
      await until(async () => !(await page.evaluate(queueState)).receipts, 'No automatic receipt replay on reconnect')
      assert.deepEqual(await page.evaluate(queueState), empty)
      const writes = traffic.rows.slice(start).filter(row => ['PUT', 'POST'].includes(row.method)
        && (row.path === fuel || row.path.startsWith('/api/attachments')))
      assert.deepEqual(writes.map(r => [r.method, r.status]), [['PUT', 200], ['POST', 201], ['PUT', 200]])
      assert.equal(writes[0].path, fuel)
      assert.equal(writes[1].path, '/api/attachments')
      assert.match(writes[2].path, /^\/api\/attachments\/\d+$/)
      const downloaded = await context.request.get(writes[2].path + '/download')
      assert.equal(downloaded.status(), 200)
      assert.ok((await downloaded.body()).equals(receipt.buffer), 'Original receipt bytes changed')
      assert.deepEqual(await state(), { ...before, notes: note, receiptCount: before.receiptCount + 1 })
      if (missingBadges) {
        await activate(page.locator('button[aria-describedby="insurance-error"]'))
        await home.final()
        console.log(label, 'previously uncached insurance alert and online retry verified')
      }
      assert.deepEqual(errors, [])
      console.log(label, 'one edit, upload and link, exact receipt bytes, zero pending or paused')
    }
  } catch (error) {
    console.error(profile, device, step, errors, server?.traffic.rows.slice(-10).map(row => [row.method, row.path, row.status]))
    await context?.pages()[0]?.screenshot({ path: join(output, device + '-failed.png'), fullPage: true, timeout: 3000 }).catch(() => {})
    throw error
  } finally {
    await context?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
}

for (const mobile of [false, true]) await roundTrip(mobile)
