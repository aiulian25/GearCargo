/* global console, document, indexedDB, navigator */
// F03_INTERVALS_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F03_INTERVALS_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

async function pendingIntervals() {
  const result = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const db = await result(indexedDB.open('GearCargoMutationIdentity'))
  try {
    const rows = await result(db.transaction('pending').objectStore('pending').getAll())
    return rows.map(({ path, method, headers, body }) => ({
      path, method, revision: headers['If-Match'], intervals: JSON.parse(body).maintenance_intervals,
    }))
  } finally { db.close() }
}

async function visit(lang, mobile) {
  const unit = mobile ? 'miles' : 'km'
  const tag = [lang, mobile ? 'phone' : 'keyboard', unit].join('-')
  const { maintenance, common, vehicleHealth } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const capture = async suffix => {
    if (env.F03_SCREENSHOTS === '1') {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + suffix + '.png'), fullPage: true, scale: 'css' })
    }
  }
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'UTC',
      locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang],
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    const api = context.request
    const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
    assert.equal((await reset.json()).profile, 'small')
    const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
    assert.equal(login.status(), 200)
    const csrf = await api.get('/api/auth/csrf-token')
    const headers = { 'X-CSRF-Token': (await csrf.json()).csrf_token }
    assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)
    const added = await api.post('/api/vehicles', { headers, data: {
      name: 'Example EV', make: 'Example', model: 'Example', year: 2024,
      fuel_type: 'electric', distance_unit: unit, current_mileage: 22000,
    } })
    assert.equal(added.status(), 201)
    const { vehicle } = await added.json()
    assert.equal(vehicle.maintenance_intervals, null)
    // Compare the form's legacy defaults with all eleven catalogue entries.
    // The test reads the catalogue directly, the editor does not need to.
    const catalogue = await api.get('/api/vehicles/maintenance-templates?distance_unit=' + unit)
    assert.equal(catalogue.status(), 200)
    const { templates } = await catalogue.json()
    assert.equal(Object.keys(templates.petrol).length, 11)
    const path = '/vehicles/' + vehicle.id
    const url = '/api' + path
    const errors = [], writes = []
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => {
      if (req.method() === 'PUT' && req.url() === server.origin + url) {
        writes.push({ data: req.postDataJSON(), match: req.headers()['if-match'] })
      }
    })
    const main = page.locator('main')
    const button = name => main.getByRole('button', { name, exact: true })
    const activate = async (el, key = 'Enter') => {
      await el.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node))
      await el.press(key)
    }
    const oil = main.locator('#mi_oil_change')
    const brake = main.locator('#mi_brake_pads')
    const oilDisabled = main.locator('#mi_oil_change_disabled')
    const sparkDisabled = main.locator('#mi_spark_plugs_disabled')
    const changed = { oil_change: 'disabled', spark_plugs: 'disabled', brake_pads: 21000 }
    const open = async () => {
      await page.goto(path + '/edit')
      await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
      await main.locator('#name').waitFor()
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    }
    const save = async (expected, sent, revision) => {
      const response = page.waitForResponse(r => r.url() === server.origin + url && r.request().method() === 'PUT')
      await activate(button(common.save))
      const saved = await response
      assert.equal(saved.status(), 200)
      await page.waitForURL(path)
      const { data, match } = writes.at(-1)
      assert.equal(match, '"' + revision + '"')
      assert.ok(!Object.keys(data).some(k => k.startsWith('mi_') || k === 'intervals'))
      assert.deepEqual(data.maintenance_intervals, sent)
      assert.deepEqual((await saved.json()).vehicle.maintenance_intervals, expected)
      const record = await (await api.get(url)).json()
      assert.deepEqual(record.maintenance_intervals, expected)
      return record
    }

    // Selecting electric alone must keep the original defaults.
    await open()
    await activate(button(maintenance.intervalsTitle))
    const placeholders = await main.locator('input[id^="mi_"]:not([type=checkbox])').evaluateAll(inputs =>
      Object.fromEntries(inputs.map(el => [el.id.slice(3), Number(el.placeholder)])))
    assert.deepEqual(placeholders, templates.petrol)
    assert.equal(await oil.getAttribute('placeholder'), mobile ? '6000' : '10000')
    assert.equal(await brake.getAttribute('placeholder'), mobile ? '31000' : '50000')
    assert.equal(await main.locator('#mi_timing_belt').getAttribute('placeholder'), mobile ? '62000' : '100000')
    assert.equal(await oilDisabled.isChecked(), false)
    const hint = await main.locator('#maintenance-hint').textContent()
    assert.ok(hint.includes(maintenance.examplesHint) && hint.includes(maintenance.intervalsHint))
    await activate(oilDisabled, 'Space')
    await activate(sparkDisabled, 'Space')
    assert.ok(await oil.isDisabled())
    assert.ok(await sparkDisabled.isChecked())
    await brake.fill('1.5')
    await activate(button(common.save))
    await main.getByText(maintenance.invalidInterval, { exact: true }).waitFor()
    assert.equal(writes.length, 0)
    await brake.fill('21000')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
    await capture('changed')
    const applied = await save(changed, changed, vehicle.revision)
    const healthRead = page.waitForResponse(r => r.url() === server.origin + url + '/health')
    await page.goto(path + '/health')
    const health = await (await healthRead).json()
    assert.equal(health.components.oil_change, undefined)
    assert.equal(health.components.spark_plugs, undefined)
    assert.equal(health.components.brake_pads.interval, 21000)
    assert.equal(health.components.brake_pads.distance_unit, unit)
    const actions = health.recommended_actions.map(action => action.component)
    assert.ok(actions.includes('brake_pads'))
    assert.ok(!actions.includes('oil_change') && !actions.includes('spark_plugs'))
    const status = button(vehicleHealth.componentStatus)
    await status.waitFor()
    if (mobile) {
      // Brake fluid is at 22,000 of 25,000 miles, or 88%.
      const soon = main.getByText(vehicleHealth.action_due_soon_desc)
      assert.match(await soon.textContent(), /88%/)
    }
    await activate(status)
    const panel = status.locator('..')
    await panel.getByText(maintenance.examplesHint).waitFor()
    for (const component of Object.keys(templates.petrol)) {
      const text = vehicleHealth['components_' + component]
      assert.equal(await panel.getByText(text, { exact: true }).count(), changed[component] === 'disabled' ? 0 : 1)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
    await capture('health')
    // Refreshing the cached score leaves the editable revision unchanged.
    const loaded = await (await api.get(url)).json()
    assert.equal(loaded.revision, applied.revision)
    await open()
    assert.ok(await oilDisabled.isChecked())
    assert.equal(await brake.inputValue(), '21000')
    await main.locator('#name').fill('Renamed EV')
    const renamed = await save(changed, undefined, loaded.revision)
    assert.equal(renamed.name, 'Renamed EV')
    await open()
    assert.ok(await sparkDisabled.isChecked())
    await activate(button(maintenance.resetIntervals))
    await main.getByText(maintenance.resetPending, { exact: true }).waitFor()
    assert.equal(await oilDisabled.isChecked(), false)
    assert.equal(await sparkDisabled.isChecked(), false)
    assert.equal(await brake.inputValue(), '')
    assert.equal(writes.length, 2)
    if (lang === 'es') {
      // The offline queue must distinguish a complete reset from opting out
      // of just one component, and keep the displayed record revision.
      server.traffic.offline = true
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine)
      if (mobile) await activate(oilDisabled, 'Space')
      await activate(button(common.save))
      await page.waitForURL(path)
      const intervals = mobile ? { oil_change: 'disabled' } : null
      assert.deepEqual(await page.evaluate(pendingIntervals), [
        { path: url, method: 'PUT', revision: '"' + renamed.revision + '"', intervals },
      ])
      server.traffic.rows.length = 0
      server.traffic.offline = false
      await context.setOffline(false)
      for (let attempt = 0; attempt < 100 && (await page.evaluate(pendingIntervals)).length; attempt++) {
        await sleep(100)
      }
      assert.deepEqual(await page.evaluate(pendingIntervals), [])
      const replay = server.traffic.rows.filter(row => row.method === 'PUT' && row.path === url)
      assert.deepEqual(replay.map(row => row.status), [200])
      assert.deepEqual((await (await api.get(url)).json()).maintenance_intervals, intervals)
    } else {
      await save(null, null, renamed.revision)
      const restored = await (await api.get(url + '/health')).json()
      assert.equal(restored.components.oil_change.interval, mobile ? 6000 : 10000)
      assert.equal(restored.components.brake_pads.interval, mobile ? 31000 : 50000)
    }
    assert.equal(writes.length, 3)
    assert.deepEqual(errors, [])
    console.log('PASS', tag, lang === 'es' ? 'offline replay' : 'online reset')
  } catch (error) {
    console.error('FAILED', tag)
    await capture('failed')
    throw error
  } finally {
    try { await context?.close() } finally { await server.close() }
  }
}

try {
  console.log('Chromium', browser.version())
  for (const mobile of [false, true]) {
    for (const lang of ['en', 'ro', 'es']) await visit(lang, mobile)
  }
} finally { await browser.close() }
