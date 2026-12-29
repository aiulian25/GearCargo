/* global console, document, navigator */
// F03_TEMPLATES_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F03_TEMPLATES_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

async function visit(lang, mobile) {
  const unit = mobile ? 'miles' : 'km'
  const tag = [lang, mobile ? 'phone' : 'keyboard', unit].join('-')
  const { common, vehicles, maintenance, vehicleHealth } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const capture = async suffix => {
    if (env.F03_SCREENSHOTS === '1') {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + suffix + '.png'), scale: 'css' })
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
    const headers = { 'X-CSRF-Token': (await (await api.get('/api/auth/csrf-token')).json()).csrf_token }
    assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)

    const errors = [], writes = [], reads = [], healthReads = []
    const catalogue = '/api/vehicles/maintenance-templates'
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => {
      const path = req.url().slice(server.origin.length)
      if (path.startsWith(catalogue)) reads.push(path)
      if (/^\/api\/vehicles\/\d+\/health$/.test(path)) healthReads.push(path)
      if (/^\/api\/vehicles(?:\/\d+)?$/.test(path) && ['POST', 'PUT'].includes(req.method())) {
        writes.push({ path, data: req.postDataJSON(), headers: req.headers(), method: req.method() })
      }
    })
    const main = page.locator('main')
    const button = name => main.getByRole('button', { name, exact: true })
    const activate = async (el, key = 'Enter') => {
      await el.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node && node.matches(':focus-visible')))
      await el.press(key)
    }
    const fits = async locator => assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const choose = main.locator('#maintenance-choose')
    const select = page.locator('#maintenance-template')
    const apply = page.locator('#template-apply')
    const keep = page.locator('#template-keep')
    const cancel = page.locator('#template-cancel')
    const row = key => page.locator('[data-component="' + key + '"]')
    const tick = key => activate(page.locator('#template-' + key), 'Space')
    // Tab naturally, without scrolling the controls into view on behalf of
    // the app. Focus must stay visible past the dialog's header and footer.
    const checkTabOrder = async () => {
      const ids = await page.getByRole('dialog').locator('input[type=checkbox]:enabled').evaluateAll(
        nodes => nodes.map(node => node.id))
      assert.equal(ids.length, 11)
      const check = async (key, id) => {
        await page.keyboard.press(key)
        const focused = await page.evaluate(() => {
          const node = document.activeElement
          const { x, y, width, height } = node.getBoundingClientRect()
          const hit = document.elementFromPoint(x + width / 2, y + height / 2)
          return { id: node.id, focusVisible: node.matches(':focus-visible'), unobscured: node.contains(hit) }
        })
        assert.deepEqual(focused, { id, focusVisible: true, unobscured: true }, key + ' to ' + id)
      }
      for (const id of [...ids, 'template-apply']) await check('Tab', id)
      for (const id of [...ids.reverse(), 'maintenance-template']) await check('Shift+Tab', id)
    }
    const pick = async (powertrain, trigger = choose) => {
      await activate(trigger)
      await select.waitFor()
      if (mobile) await select.selectOption(powertrain)
      else {
        if (trigger === choose) {
          assert.ok(await cancel.evaluate(node => document.activeElement === node))
          await page.keyboard.press('Tab')
          assert.ok(await select.evaluate(node => document.activeElement === node))
        }
        await select.press('Home')
        const index = await select.evaluate((el, value) => [...el.options].findIndex(o => o.value === value), powertrain)
        for (let i = 0; i < index; i++) await select.press('ArrowDown')
        assert.equal(await select.inputValue(), powertrain)
      }
      await row('oil_change').waitFor()
      assert.equal(await page.locator('[data-component]').count(), 11)
      assert.ok((await row('brake_pads').innerText()).includes(vehicleHealth.components_brake_pads))
      await fits(page.locator('html'))
      await fits(page.getByRole('dialog'))
    }
    const stage = async () => {
      await activate(apply)
      await select.waitFor({ state: 'hidden' })
    }
    const offline = async state => {
      server.traffic.offline = state
      await context.setOffline(state)
      await page.waitForFunction(expected => navigator.onLine !== expected, state)
    }
    const save = async (path, intervals, revision, expectedStatus = revision ? 200 : 201) => {
      const method = revision ? 'PUT' : 'POST'
      const [saved] = await Promise.all([
        page.waitForResponse(r => r.url() === server.origin + path && r.request().method() === method),
        activate(button(common.save)),
      ])
      assert.equal(saved.status(), expectedStatus)
      const write = writes.at(-1)
      assert.equal(write.path, path)
      assert.equal(write.method, method)
      assert.equal(write.headers['if-match'], revision ? '"' + revision + '"' : undefined)
      assert.equal(write.headers['x-gearcargo-mutation-version'], '1')
      assert.ok(write.headers['idempotency-key'])
      assert.ok(!Object.keys(write.data).some(k => k.startsWith('mi_') || k === 'intervals'))
      assert.deepEqual(write.data.maintenance_intervals, intervals)
      const result = await saved.json()
      if (saved.ok()) {
        await page.waitForURL('/vehicles/' + result.vehicle.id + (intervals ? '/health' : ''))
        assert.deepEqual(result.vehicle.maintenance_intervals, intervals)
      }
      return result
    }

    // A diesel example can be selected independently of fuel type. One
    // omitted component and one typed override travel in the create itself.
    await page.goto('/vehicles/add')
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    for (const [field, value] of Object.entries({ name: 'Sample', make: 'Example', model: 'Test', current_mileage: '22000' })) {
      await main.locator('#' + field).fill(value)
    }
    if (mobile) await activate(button(vehicles.miles))
    await activate(main.locator('form details summary'))
    await activate(button(maintenance.intervalsTitle))
    assert.deepEqual(reads, [])
    await choose.waitFor()
    const catalogueURL = catalogue + '?distance_unit=' + unit
    let trigger = choose
    if (lang === 'es') {
      // A first offline visit has no catalogue yet. Leaving the draft in
      // place and retrying after reconnecting should be sufficient.
      await offline(true)
      await activate(choose)
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('alert').waitFor()
      assert.equal(await dialog.locator('#template-apply:enabled').count(), 0)
      assert.equal(await main.locator('#name').inputValue(), 'Sample')
      await offline(false)
      trigger = dialog.getByRole('button', { name: common.retry, exact: true })
    }
    const [fetched] = await Promise.all([page.waitForResponse(server.origin + catalogueURL), pick('diesel', trigger)])
    const { templates } = await fetched.json()
    const firstReads = lang === 'es' ? [catalogueURL, catalogueURL] : [catalogueURL]
    assert.deepEqual(reads, firstReads)
    assert.equal(await row('spark_plugs').getAttribute('data-action'), 'disable')
    assert.equal(await row('oil_change').getAttribute('data-action'), 'add')
    if (!mobile) await checkTabOrder()
    await tick('battery')
    await capture('add')
    await stage()
    const brake = main.locator('#mi_brake_pads')
    const oil = main.locator('#mi_oil_change')
    assert.equal(await main.locator('#mi_battery').inputValue(), '')
    assert.equal(await oil.inputValue(), mobile ? '6000' : '10000')
    await brake.fill('21000')
    const initial = { ...templates.diesel, brake_pads: 21000 }
    delete initial.battery
    assert.equal(writes.length, 0)
    const [initialHealth, { vehicle }] = await Promise.all([
      page.waitForResponse(r => /\/api\/vehicles\/\d+\/health$/.test(r.url())),
      save('/api/vehicles', initial),
    ])
    assert.equal(vehicle.fuel_type, 'petrol')
    assert.equal(vehicle.distance_unit, unit)
    const path = '/vehicles/' + vehicle.id
    const url = '/api' + path
    const get = async (suffix = '') => (await api.get(url + suffix)).json()
    assert.equal((await initialHealth.json()).components.oil_change.interval, initial.oil_change)
    assert.deepEqual(healthReads, [url + '/health'])
    const current = await get()
    assert.deepEqual(current.maintenance_intervals, initial)

    // Preview and cancel must leave the draft, revision and server intact.
    await page.goto(path + '/edit')
    await brake.waitFor()
    assert.deepEqual(reads, firstReads)
    await pick('electric')
    assert.ok(await keep.isChecked())
    assert.equal(await row('brake_pads').getAttribute('data-action'), 'preserve')
    assert.equal(await row('battery').getAttribute('data-action'), 'add')
    await activate(keep, 'Space')
    assert.equal(await row('brake_pads').getAttribute('data-action'), 'replace')
    await capture('edit')
    if (mobile) await activate(cancel)
    else await page.keyboard.press('Escape')
    await select.waitFor({ state: 'hidden' })
    if (!mobile) await page.waitForFunction(() => document.activeElement.id === 'maintenance-choose')
    assert.equal(await brake.inputValue(), '21000')
    assert.equal(await oil.inputValue(), String(initial.oil_change))
    assert.equal((await get()).revision, current.revision)
    assert.equal(writes.length, 1)

    // Choose which conflict to preserve. Reopening the same example must
    // retain unsaved manual edits too, even before the vehicle is saved.
    await pick('electric')
    assert.ok(await keep.isChecked())
    await activate(keep, 'Space')
    await tick('brake_pads')
    await stage()
    assert.ok(await main.locator('#mi_oil_change_disabled').isChecked())
    assert.equal(await brake.inputValue(), '21000')
    await brake.fill('21500')
    await pick('electric')
    assert.ok(await apply.isDisabled())
    assert.equal(await row('brake_pads').getAttribute('data-action'), 'preserve')
    await activate(cancel)
    assert.equal(await brake.inputValue(), '21500')
    assert.equal(writes.length, 1)
    assert.deepEqual(reads, [...firstReads, catalogueURL])
    const edited = { ...templates.electric, brake_pads: 21500 }
    const [healthRead] = await Promise.all([
      page.waitForResponse(server.origin + url + '/health'),
      save(url, edited, current.revision),
    ])
    assert.equal(writes.length, 2)
    assert.deepEqual((await get()).maintenance_intervals, edited)

    const health = await healthRead.json()
    assert.deepEqual(healthReads, [url + '/health', url + '/health'])
    assert.equal(health.components.brake_pads.interval, 21500)
    assert.equal(health.components.brake_pads.status, 'overdue')
    const status = button(vehicleHealth.componentStatus)
    await activate(status)
    const panel = status.locator('..')
    for (const [key, amount] of Object.entries(edited)) {
      assert.equal(health.components[key]?.interval, amount === 'disabled' ? undefined : amount)
      assert.equal(await panel.getByText(vehicleHealth['components_' + key], { exact: true }).count(),
        amount === 'disabled' ? 0 : 1)
    }

    if (lang === 'en') {
      assert.equal((await api.post(url + '/archive', { headers })).status(), 200)
      await page.goto(path + '/edit')
      await brake.waitFor()
      assert.ok(await brake.isDisabled())
      assert.equal(await choose.count(), 0)
      assert.equal((await api.post(url + '/unarchive', { headers })).status(), 200)
      assert.deepEqual((await get()).maintenance_intervals, edited)
    }
    const restored = await get()
    await page.goto(path + '/edit')
    await pick('electric')
    assert.ok(await apply.isDisabled())
    await activate(cancel)
    assert.equal(await brake.inputValue(), '21500')
    await activate(button(maintenance.resetIntervals))
    await main.getByText(maintenance.resetPending, { exact: true }).waitFor()
    assert.equal(await oil.inputValue(), '')
    assert.ok(await oil.isEnabled())
    assert.equal(writes.length, 2)
    if (lang === 'ro') {
      // Competing tab saves after the preview. Its changes must win.
      await pick('hybrid')
      await stage()
      const result = await api.put(url, { headers, data: { name: 'Other tab' } })
      assert.equal(result.status(), 200)
      const conflict = await save(url, templates.hybrid, restored.revision, 409)
      assert.equal(conflict.code, 'REVISION_CONFLICT')
      await main.getByText(maintenance.conflict, { exact: true }).waitFor()
      assert.equal(page.url(), server.origin + path + '/edit')
      assert.equal((await get()).name, 'Other tab')
      assert.deepEqual((await get()).maintenance_intervals, edited)
      assert.equal(await oil.inputValue(), String(templates.hybrid.oil_change))
    } else if (lang === 'es') {
      // The editor has already loaded this unit's catalogue.
      await offline(true)
      await pick('petrol')
      await stage()
      await activate(button(common.save))
      await page.waitForURL(path)
      const write = writes.at(-1)
      assert.equal(write.headers['if-match'], '"' + restored.revision + '"')
      assert.deepEqual(write.data.maintenance_intervals, templates.petrol)
      server.traffic.rows.length = 0
      await offline(false)
      const replay = () => server.traffic.rows.filter(row => row.method === 'PUT' && row.path === url)
      for (let i = 0; i < 100 && !replay()[0]?.status; i++) await sleep(100)
      assert.deepEqual(replay().map(row => row.status), [200])
      assert.deepEqual((await get()).maintenance_intervals, templates.petrol)
    } else {
      await save(url, null, restored.revision)
      assert.equal((await get()).maintenance_intervals, null)
      assert.equal((await get('/health')).components.oil_change.interval, templates.petrol.oil_change)
    }
    assert.equal(writes.length, 3)
    assert.deepEqual(errors, [])
    console.log('PASS', tag, { en: 'archive, restore, reset', ro: 'stale edit', es: 'offline replay' }[lang],
      reads.length, 'catalogue reads')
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
