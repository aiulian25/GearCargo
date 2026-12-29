/* global window, navigator, URL, console, caches */
// Run through scripts/benchmark-browser.sh. Only synthetic, local data.
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { env, versions } from 'node:process'
import { cpus, release, totalmem } from 'node:os'
import { assertChecklistReads, assertDashboardReads, assertPrecache, dashboard, journeys } from './performanceJourneys.mjs'
import { serve } from './performanceServer.mjs'
import { observeVisit, summarizeVisit } from './performanceVitals.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
const playwright = createRequire(env.PLAYWRIGHT_MODULE || import.meta.url)('playwright/package.json').version
const { GC_BROWSER_OUTPUT: output, GC_GARAGE_PROFILE: profile } = env
const repeats = Number(env.B03_REPEATS || 3)
assert.ok(Number.isInteger(repeats) && repeats >= 2, 'Repeat each journey at least twice')
assert.ok(['small', 'large'].includes(profile))
const devices = {
  desktop: { width: 1440, height: 900, scale: 1, cpu: 1, latency: 0, down: 0, up: 0 },
  mobile: { width: 390, height: 844, scale: 2, cpu: 4, latency: 40, down: 1500000, up: 500000 },
}
const headers = { 'X-B03-Fixture': 'disposable-browser-only' }
const round = n => Math.round(n * 10) / 10
const totals = rows => rows.reduce((sum, row) => ({
  requests: sum.requests + 1, down: sum.down + (row.down || 0), up: sum.up + (row.up || 0),
}), { requests: 0, down: 0, up: 0 })

async function scriptTime(session) {
  const { metrics } = await session.send('Performance.getMetrics')
  return metrics.find(item => item.name === 'ScriptDuration').value * 1000
}

async function visit(server, deviceName, dir, phase, trial) {
  const { traffic, origin } = server
  const device = devices[deviceName]
  const mobile = deviceName === 'mobile'
  const offline = phase === 'offline'
  const clean = phase === 'clean' || phase === 'outage'
  if (offline) await server.close()
  traffic.fault = phase === 'outage'
  const id = [deviceName, trial, phase].join('-')
  const context = await chromium.launchPersistentContext(dir, {
    baseURL: origin, offline, executablePath: env.GC_CHROMIUM || chromium.executablePath(),
    viewport: { width: device.width, height: device.height }, deviceScaleFactor: device.scale,
    isMobile: mobile, hasTouch: mobile, locale: 'en-GB', timezoneId: 'UTC',
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
  })
  const page = context.pages()[0]
  const errors = []
  const events = {}
  page.on('pageerror', error => errors.push(error.name))
  page.setDefaultTimeout(30000)
  let step = 'setup'
  try {
    if (clean) {
      const reset = await context.request.post('/__b03/reset', { headers })
      assert.equal((await reset.json()).receiptCount, 1)
      const login = await context.request.post('/api/auth/login', { data: {
        email: 'garage@example.invalid', password: 'BrowserFixture123!',
      } })
      assert.equal(login.status(), 200)
    }
    await page.addInitScript(observeVisit)
    await page.addInitScript(() => {
      window.addEventListener('click', () => { window.__b03Click = window.performance.now() }, true)
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: device.cpu })
    if (offline) {
      await context.setOffline(true)
      await cdp.send('Network.enable')
      assert.equal(await page.evaluate(() => navigator.onLine), false)
    }
    await cdp.send('Performance.enable')
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      for (const version of versions) events[version.status] ??= performance.now()
    })
    await cdp.send('ServiceWorker.enable')
    const browser = (await cdp.send('Browser.getVersion')).product
    const logical = []
    const pendingPhotos = new Set()
    page.on('request', request => {
      if (request.url().startsWith(origin + '/')) logical.push(new URL(request.url()).pathname)
      if (request.url().startsWith(origin + '/uploads/')) pendingPhotos.add(request)
    })
    page.on('requestfinished', request => pendingPhotos.delete(request))
    page.on('requestfailed', request => pendingPhotos.delete(request))
    const shots = join(output, 'screenshots')
    await mkdir(shots, { recursive: true })
    const measure = async (name, action) => {
      step = name
      const navigation = name === 'dashboard'
      const index = traffic.rows.length
      const first = logical.length
      const baseline = await scriptTime(cdp)
      const start = performance.now()
      const response = await action.start()
      if (offline) {
        // The first real document can replace Chromium's blank-tab renderer,
        // resetting its emulated connection status even though the server is down.
        await cdp.send('Network.overrideNetworkState', {
          offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none',
        })
      }
      await action.usable()
      const usable = performance.now()
      await action.final()
      const final = performance.now()
      const scriptMs = round((await scriptTime(cdp)) - baseline)
      const result = { profile, device: deviceName, phase, trial, name, browser, scriptMs }
      const clock = await page.evaluate(() => ({
        now: window.performance.now(), click: window.__b03Click, ack: window.__b03ReceiptAck,
        closed: window.__b03FormClosed,
      }))
      // A tap can include Playwright scrolling into view. Time from the actual
      // DOM click instead. Navigation and file selection have no click.
      const offset = navigation || name === 'receipt_select' ? 0
        : (performance.now() - start) - (clock.now - clock.click)
      result.usableMs = round(usable - start - offset)
      result.finalMs = round(final - start - offset)
      assert.ok(result.usableMs >= 0 && result.finalMs >= result.usableMs)
      if (name === 'receipt') {
        result.ackMs = round(clock.ack - clock.click)
        result.closedMs = round(clock.closed - clock.click)
        assert.ok(result.ackMs > 0 && result.ackMs <= result.closedMs && result.closedMs <= result.finalMs,
          'Expected local acknowledgement, form close and full vehicle content in order')
      }
      if (navigation) {
        assert.equal(response.fromServiceWorker(), !clean)
        assert.equal(await page.evaluate(() => navigator.onLine), !offline)
        if (traffic.fault) await page.getByText('Fuel prices unavailable', { exact: true }).waitFor()
        await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
        const precache = await page.evaluate(async () => {
          const cache = (await caches.keys()).find(key => key.includes('precache'))
          const keys = cache ? await (await caches.open(cache)).keys() : []
          return keys.map(request => new URL(request.url).pathname)
        })
        assertPrecache(precache, logical.slice(first))
        result.precached = precache.length
        if (clean) {
          result.installMs = round(events.activated - events.installing)
          result.activatedMs = round(events.activated - start)
          assert.ok(result.installMs > 0, JSON.stringify(events))
        }
      }
      // A quiet interval after navigation doesn't imply the worker has linked
      // this receipt. Wait outside the UI timers, counting the entire replay.
      const isLink = row => row.method === 'PUT' && row.path === action.linkPath
      await page.waitForLoadState('load')
      for (let i = 0; i < 100; i++) {
        const size = traffic.rows.length
        await sleep(100)
        if (name === 'receipt' && !traffic.rows.slice(index).some(isLink)) continue
        if (!pendingPhotos.size && size === traffic.rows.length && traffic.rows.slice(index).every(r => r.end)) break
      }
      assert.equal(pendingPhotos.size, 0, 'unfinished photo request')
      if (navigation) Object.assign(result, await action.settled(logical.slice(first)))
      const rows = traffic.rows.slice(index)
      assert.ok(rows.every(r => r.end), 'unfinished HTTP response')
      if (name === 'receipt') {
        const links = rows.filter(isLink)
        assert.equal(links.length, 1, 'Expected one link request for the selected receipt')
        assert.equal(links[0].status, 200)
        result.linkMs = round(links[0].end - start - offset)
        await page.locator('[data-receipt-status="synced"]').waitFor({ timeout: 5000 })
      }
      const app = rows.filter(r => !r.install)
      const install = rows.filter(r => r.install)
      result.pageRequests = logical.slice(first)
      if (navigation) result.coreReads = assertDashboardReads(result.pageRequests, rows, offline)
      if (name === 'checklists') result.coreReads = assertChecklistReads(result.pageRequests, rows)
      result.transfer = totals(app)
      result.worker = totals(install)
      result.requests = rows.map(row => ({ ...row, start: round(row.start - start), end: round(row.end - start) }))
      if (offline) assert.equal(rows.length, 0, 'offline request leaked to the proxy')
      if (clean && navigation) assert.ok(install.length && rows.some(r => r.path === '/sw.js'))
      if (traffic.fault) assert.ok(app.some(r => r.path === '/api/external/fuel-prices' && r.status === 503))
      const bad = rows.filter(r => r.status >= 400 && !(traffic.fault && r.path === '/api/external/fuel-prices' && r.status === 503))
      assert.deepEqual(bad.map(r => [r.path, r.status]), [])
      assert.deepEqual(errors, [])
      result.screenshot = 'screenshots/' + id + '-' + name + '.png'
      await page.screenshot({ path: join(output, result.screenshot), scale: 'css' })
      await appendFile(join(output, 'samples.jsonl'), JSON.stringify(result) + '\n')
      console.log(id, name, result.usableMs, result.finalMs, result.installMs ?? '', result.ackMs ?? '')
    }
    await measure('dashboard', dashboard(page, profile, offline))
    if (!offline && !traffic.fault) {
      const file = await context.request.get('/__b03/receipt', { headers })
      const receipt = { name: 'b03.png', mimeType: 'image/png', buffer: await file.body() }
      assert.equal(receipt.buffer.length, 1024 * 1024)
      await journeys(page, { measure, receipt, profile, mobile })
    }
    const trace = await page.evaluate(() => window.__b03Visit())
    const visit = { profile, device: deviceName, phase, trial, browser, ...summarizeVisit(trace), trace }
    assert.ok(visit.lcpMs > 0, 'Missing dashboard paint')
    if (!offline && !traffic.fault) assert.ok(visit.interactions, 'Missing interaction samples')
    await appendFile(join(output, 'visits.jsonl'), JSON.stringify(visit) + '\n')
  } catch (error) {
    console.error(id, step, errors, traffic.rows.slice(-12).map(r => [r.path, r.status]))
    console.error('Worker lifecycle', events, 'Failed requests',
      traffic.rows.filter(row => !row.status || row.status >= 400).map(row => [row.path, row.status]))
    await page.screenshot({ path: join(output, id + '-failed.png'), timeout: 3000 }).catch(() => {})
    await writeFile(join(output, id + '-failed.txt'), (await page.locator('body').innerText()).slice(0, 1800))
    throw error
  } finally {
    await context.close()
  }
}

const settings = { profile, devices, repeats, lazyPhotos: true, receiptTimings: true, vitals: true, node: versions.node, playwright, os: release(),
  cpu: cpus()[0].model, memory: totalmem(), revision: env.VITE_GIT_SHA, buildDate: env.VITE_BUILD_DATE,
  version: env.VITE_APP_VERSION }
await writeFile(join(output, 'settings.json'), JSON.stringify(settings, null, 2), { flag: 'wx' })
for (const device of Object.keys(devices).reverse()) {
  for (let trial = 1; trial <= repeats; trial++) {
    for (const phases of [['clean', 'returning', 'offline'], ['outage']]) {
      const dir = await mkdtemp(join(output, 'profile-'))
      const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, devices[device])
      try {
        for (const phase of phases) await visit(server, device, dir, phase, trial)
      } finally {
        await server.close()
        await rm(dir, { recursive: true, force: true })
      }
    }
  }
}
