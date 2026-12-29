/* global console, document, navigator */
// F02_REQUESTS_ONLY=1 scripts/benchmark-browser.sh
// Fresh profiles exercise both the page and the real worker against the local B03 fixture.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { URL } from 'node:url'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F02_REQUESTS_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const ids = ['fuel_prices', 'garage', 'due_soon', 'recent_transactions']
const prices = ['/api/external/fuel-prices', '/api/external/fuel-prices/history']
const garage = '/api/vehicles'
const badges = '/api/insurance/badges'
const due = '/api/due'
const recent = '/api/vehicles/recent-transactions'
const cases = [
  ['defaults', ids, [garage, badges, due, recent, ...prices]],
  ['garage-only', ['garage'], [garage, badges]],
  ['hidden-prices', ids.slice(1), [garage, badges, due, recent]],
  ['hidden-due', ['fuel_prices', 'garage', 'recent_transactions'], [garage, badges, recent, ...prices]],
  ['hidden-recent', ids.slice(0, 3), [garage, badges, due, ...prices]],
  ['feeds-only', ['due_soon', 'recent_transactions'], [garage, due, recent]],
  ['prices-only', ['fuel_prices'], prices],
  ['all-hidden', [], []],
]
const { dashboardLayout: labels, common } = translations.en
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

// Check actual B03 content, not just a panel or loading placeholder.
function ready(visible) {
  const main = document.querySelector('main')
  if (!main) return false
  const shown = Array.from(main.querySelectorAll('[data-dashboard-widget]'), node => node.dataset.dashboardWidget)
  if (shown.join() !== visible.join()) return false
  if (!visible.length) return main.querySelector('h2')?.textContent === 'All widgets are hidden'
  if (visible.includes('garage')) {
    const card = main.querySelector('[data-vehicle-id="1"] a:has(h3)')
    if (card?.querySelector('h3')?.textContent !== 'Car 01' || !card.querySelector('img')?.naturalWidth
        || !card.querySelector('[title^="Insurance expiring:"], [title="Insurance is active"]')) return false
  }
  if (visible.includes('due_soon') && !main.querySelector('#due-soon-list li a')) return false
  if (visible.includes('recent_transactions')
      && main.querySelectorAll('[data-dashboard-widget="recent_transactions"] a[href*="/timeline?type="]').length !== 5) return false
  return !visible.includes('fuel_prices') || main.querySelector('[data-dashboard-widget="fuel_prices"]').textContent.includes('Test station')
}

async function visit(mobile, name, visible, expected) {
  const toggling = name === 'toggle'
  const tag = (mobile ? 'phone-' : 'desktop-') + name
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'UTC', locale: 'en-GB',
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    const api = context.request
    const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
    assert.equal((await reset.json()).profile, 'small')
    const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
    assert.equal(login.status(), 200)
    const csrf = await api.get('/api/auth/csrf-token')
    const layout = { version: 1, widgets: [...ids, 'fleet_forecast'].map(id => ({ id, visible: visible.includes(id) })),
      pinned_actions: [], favourite_vehicle_id: null }
    const saved = await api.put('/api/auth/me', { headers: { 'X-CSRF-Token': (await csrf.json()).csrf_token },
      data: { dashboard_layout: layout, location_auto_detect: toggling } })
    assert.equal(saved.status(), 200)
    const { user } = await saved.json()
    assert.deepEqual(user.dashboard_layout, layout)
    assert.equal(user.location_auto_detect, toggling)
    server.traffic.rows.length = 0
    const page = await context.newPage()
    const errors = [], requests = []
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => requests.push({ method: req.method(), path: new URL(req.url()).pathname }))
    const dialog = page.locator('#location-priming-title')
    const main = page.locator('main')
    const press = name => {
      const button = main.getByRole('button', { name, exact: true })
      return mobile ? button.tap() : button.click()
    }

    // The proxy records worker reads too. Counting page requests separately
    // catches duplicates satisfied by a cache. Ignore only non-API assets.
    async function check(stage, reads, photos, readyMs = null) {
      await sleep(350)
      assert.deepEqual(errors, [])
      assert.equal(await dialog.count(), 0)
      const network = server.traffic.rows.splice(0)
      const logical = requests.splice(0)
      const rows = network.filter(r => r.path.startsWith('/api/'))
      const wanted = reads.map(path => 'GET ' + path)
      if (stage === 'open') wanted.push('GET /api/app-version', 'GET /api/auth/me', 'GET /api/auth/offline-identity')
      else if (stage !== 'preview') wanted.push('GET /api/auth/csrf-token', 'PUT /api/auth/me')
      const paths = rows.map(r => r.method + ' ' + r.path)
      console.log(JSON.stringify({ tag, stage, readyMs, api: rows.length, down: rows.reduce((n, r) => n + r.down, 0), paths }))
      assert.ok(rows.every(row => row.status === 200), tag + ' ' + stage)
      for (const trace of [logical, network]) {
        const calls = trace.filter(r => r.path.startsWith('/api/')).map(r => r.method + ' ' + r.path)
        assert.deepEqual(calls.sort(), wanted.sort(), tag + ' ' + stage)
        if (!photos) assert.ok(!trace.some(r => /^\/(uploads|media)\//.test(r.path)), tag + ' hidden vehicle photo')
      }
      const profile = rows.find(row => row.path === '/api/auth/me')
      for (const row of rows.filter(row => reads.includes(row.path))) {
        assert.ok(row.start >= profile.end, tag + ' ' + row.path + ' before layout confirmation')
      }
    }

    const start = performance.now()
    await page.goto('/', { waitUntil: 'commit' })
    await page.waitForFunction(ready, visible)
    const readyMs = Math.round((performance.now() - start) * 10) / 10
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    await check('open', expected, visible.includes('garage'), readyMs)
    if (!toggling) return

    // A draft must not start reads or ask for location. After each save
    // the already visible feeds share their one garage read.
    async function show(id, next, reads, prompt = false) {
      await press(labels.customise)
      const box = main.locator('[data-widget-id="' + id + '"] input')
      if (mobile) await box.tap()
      else await box.press('Space')
      await press(labels.preview)
      const panel = main.locator('[data-dashboard-widget="' + id + '"]')
      if (next.includes(id)) await panel.getByText(labels.afterSave, { exact: true }).waitFor()
      else await panel.waitFor({ state: 'detached' })
      await check('preview', [], false)
      await press(common.back)
      await press(common.save)
      if (prompt) {
        await dialog.waitFor()
        assert.ok(!requests.some(r => prices.includes(r.path)))
        await page.keyboard.press('Escape')
      }
      await page.waitForFunction(ready, next)
      await check(id, reads, next.includes('garage'))
    }
    await show('due_soon', ['due_soon'], [garage, due])
    await show('recent_transactions', ids.slice(2), [recent])
    await show('fuel_prices', ['fuel_prices', ...ids.slice(2)], prices, true)
    await show('fuel_prices', ids.slice(2), [])
    await show('fuel_prices', ['fuel_prices', ...ids.slice(2)], []) // today's copy
    await show('garage', ids, [badges])
  } finally {
    await context?.close()
    await server.close()
  }
}

try {
  for (const mobile of [false, true]) {
    for (const args of cases) await visit(mobile, ...args)
    await visit(mobile, 'toggle', [], [])
  }
} finally {
  await browser.close()
}
