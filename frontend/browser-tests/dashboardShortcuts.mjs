/* global console, document, indexedDB, navigator */
// F02_SHORTCUTS_ONLY=1 scripts/benchmark-browser.sh (add F02_SCREENSHOTS=1 for visual review)
// Fresh, disposable B03 snapshots. Use real browser inputs, API, worker and queue.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { URL } from 'node:url'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F02_SHORTCUTS_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const fixture = { 'X-B03-Fixture': 'disposable-browser-only' }
const forms = ['fuel', 'service', 'repair', 'parking', 'tax', 'insurance', 'consumable']
const pins = [...forms.map(name => 'add_' + name), 'scan_receipt']
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

async function pendingEntries() {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('GearCargoMutationIdentity')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    const read = db.transaction('pending').objectStore('pending').getAll()
    const rows = await new Promise((resolve, reject) => {
      read.onsuccess = () => resolve(read.result)
      read.onerror = () => reject(read.error)
    })
    return rows.map(({ path, body }) => {
      const { notes, vehicle_id } = JSON.parse(body)
      return { path, notes, vehicle_id }
    })
  } finally { db.close() }
}

async function visit(scenario, mobile, lang = 'en') {
  const tag = [scenario, mobile ? 'phone' : 'keyboard', lang].join('-')
  const { dashboardLayout: labels, common, receipt, shareTarget } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const screenshot = (name, fullPage = false) => {
    if (env.F02_SCREENSHOTS === '1' && env.GC_BROWSER_OUTPUT) {
      return page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + name + '.png'), scale: 'css', fullPage })
    }
  }
  const errors = []
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'UTC',
      locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang],
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    const api = context.request
    const reset = await api.post('/__b03/reset', { headers: fixture })
    assert.equal((await reset.json()).profile, 'small')
    const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
    assert.equal(login.status(), 200)
    const csrf = await api.get('/api/auth/csrf-token')
    const headers = { 'X-CSRF-Token': (await csrf.json()).csrf_token }
    // Hide all widgets, including the garage. A pinned action must work on its own.
    const layout = {
      version: 1,
      widgets: ['fuel_prices', 'garage', 'due_soon', 'recent_transactions', 'fleet_forecast'].map(id => ({ id, visible: false })),
      pinned_actions: scenario === 'configure' ? [] : pins,
      favourite_vehicle_id: ['configure', 'one', 'multiple'].includes(scenario) ? null : 1,
    }
    const saved = await api.put('/api/auth/me', { headers, data: { language: lang, dashboard_layout: layout } })
    assert.equal(saved.status(), 200)
    assert.deepEqual((await saved.json()).user.dashboard_layout, layout)
    let van
    if (['multiple', 'archived'].includes(scenario)) {
      const result = await api.post('/api/vehicles', { headers, data: { name: 'Van' } })
      assert.equal(result.status(), 201)
      van = (await result.json()).vehicle.id
    }
    const archive = async () => {
      const result = await api.post('/api/vehicles/1/archive', { headers, data: {} })
      assert.equal(result.status(), 200)
    }
    if (['zero', 'archived'].includes(scenario)) await archive()

    server.traffic.rows.length = 0
    const requests = server.traffic.rows
    const uploads = () => requests.filter(r => r.method === 'POST' && r.path === '/api/attachments')
    page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.on('pageerror', err => errors.push(err.name))
    const main = page.locator('main')
    const button = name => main.getByRole('button', { name, exact: true })
    const action = name => main.locator('[data-quick-action="' + name + '"]:enabled')
    const pick = id => main.locator('[data-pick-vehicle="' + id + '"]')
    let count = 0
    const activate = async (el, key = 'Enter') => {
      await el.scrollIntoViewIfNeeded()
      count++
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node))
      await el.press(key)
    }
    const expectForm = async (kind, id, name) => {
      await page.waitForURL('/vehicles/' + id + '/' + kind + '/add')
      await main.locator('form').waitFor()
      await main.getByText(name, { exact: true }).first().waitFor()
    }
    const checkForms = async kinds => {
      for (const kind of kinds) {
        await activate(action('add_' + kind))
        await expectForm(kind, 1, 'Car 01')
        await activate(button(common.close))
        await page.waitForURL('/')
      }
    }
    await page.goto('/')
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    await button(labels.customise).waitFor()
    const vehicleReads = () => requests.filter(r => r.path === '/api/vehicles').length
    if (scenario !== 'configure') await action('add_fuel').waitFor()
    assert.equal(vehicleReads(), scenario === 'configure' ? 0 : 1)
    assert.ok(!requests.some(r => /^\/(media|uploads)\/|^\/api\/(due|insurance|external|vehicles\/)/.test(r.path)))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))

    if (scenario === 'configure') {
      assert.equal(await main.locator('[data-quick-action]').count(), 0)
      await activate(button(labels.customise))
      await activate(main.locator('details[data-quick-editor] summary').filter({ hasText: labels.quickActions }))
      await main.locator('#dashboard-favourite').selectOption('1')
      assert.equal(vehicleReads(), 1)
      const order = ['scan_receipt', 'add_fuel']
      for (const pin of order) await activate(main.locator('#pin-' + pin), 'Space')
      await screenshot('editor', true)
      await activate(button(labels.preview))
      await main.locator('[inert] [data-quick-action="add_fuel"]').waitFor()
      await activate(button(common.save))
      await button(labels.customise).waitFor()
      await action('add_fuel').waitFor()
      await page.reload()
      await action('scan_receipt').waitFor()
      const profile = await (await api.get('/api/auth/me')).json()
      assert.deepEqual(profile.dashboard_layout, { ...layout, pinned_actions: order, favourite_vehicle_id: 1 })
      assert.deepEqual(await main.locator('[data-quick-action]').evaluateAll(
        nodes => nodes.map(el => el.dataset.quickAction)), order)
      await screenshot('home')
      count = 0
      await activate(action('add_fuel'))
      await expectForm('fuel', 1, 'Car 01')
      assert.equal(count, 1)
    } else if (scenario === 'forms') {
      await screenshot('home')
      await checkForms(forms)
      assert.equal(count, 2 * forms.length)
      assert.equal(requests.filter(r => r.method === 'POST').length, 0)
    } else if (scenario === 'zero') {
      await activate(action('add_fuel'))
      const add = main.locator('[data-add-vehicle]')
      await add.waitFor()
      assert.equal(await add.getAttribute('href'), '/vehicles/add')
      assert.equal(await main.locator('[data-pick-vehicle]').count(), 0)
      await activate(button(common.cancel))
      await add.waitFor({ state: 'hidden' })
    } else if (scenario === 'scan' || scenario === 'stale') {
      const open = async () => {
        await activate(action('scan_receipt'))
        await button(receipt.camera).waitFor()
        await main.locator('section[aria-labelledby="quick-scan-heading"]').getByText('Car 01', { exact: true }).waitFor()
      }
      const choose = async name => {
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), activate(button(name))])
        return chooser
      }
      await open()
      if (scenario === 'scan') {
        const camera = await choose(receipt.camera)
        assert.equal(await camera.element().getAttribute('capture'), 'environment')
        await camera.setFiles([])
        assert.ok(await button(shareTarget.scanButton).isDisabled())
        await activate(button(common.cancel))
        await button(receipt.camera).waitFor({ state: 'hidden' })
        assert.equal(new URL(page.url()).pathname, '/')
        assert.ok(await action('scan_receipt').evaluate(el => document.activeElement === el))
        await open()
      }
      const browse = await choose(receipt.browse)
      assert.equal(await browse.element().getAttribute('capture'), null)
      const file = await api.get('/__b03/receipt', { headers: fixture })
      assert.equal(file.status(), 200)
      await browse.setFiles({ name: 'Synthetic.png', mimeType: 'image/png', buffer: await file.body() })
      await main.getByText('Synthetic.png', { exact: true }).waitFor()
      assert.equal(uploads().length, 0)
      if (scenario === 'stale') {
        // Another tab archived the favourite while the draft was open.
        await archive()
        await activate(button(shareTarget.scanButton))
        await main.getByText(labels.vehicleUnavailable, { exact: true }).waitFor()
        await activate(button(common.cancel))
        await activate(page.getByRole('button', { name: translations[lang].unsavedChanges.discard, exact: true }))
        await activate(action('scan_receipt'))
        await main.locator('[data-add-vehicle]').waitFor()
        assert.equal(uploads().length, 0)
      } else {
        await activate(button(shareTarget.scanButton))
        await page.waitForURL(/\/vehicles\/1\/receipts\/\d+\/review$/)
        await main.getByText(common.vehicle + ' · Car 01', { exact: true }).waitFor()
        assert.equal(uploads().length, 1)
      }
      assert.ok(!requests.some(r => r.path.includes('share-target')))
    } else if (scenario === 'offline') {
      // Cache only the dashboard. No vehicle detail or header may be pre-warmed.
      await page.reload()
      await action('add_fuel').waitFor()
      assert.ok(!requests.some(r => /^\/api\/vehicles\/1/.test(r.path)))
      server.traffic.offline = true
      requests.length = 0
      await context.setOffline(true)
      await page.reload({ waitUntil: 'commit' })
      const network = await context.newCDPSession(page)
      await network.send('Network.overrideNetworkState', {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
      })
      await page.waitForFunction(() => !navigator.onLine)
      await activate(action('scan_receipt'))
      await main.getByText(labels.scanOffline, { exact: true }).waitFor()
      assert.ok(await button(shareTarget.scanButton).isDisabled())
      await activate(button(common.cancel))
      await checkForms(forms.slice(1))
      await activate(action('add_fuel'))
      await expectForm('fuel', 1, 'Car 01')
      assert.equal(await main.locator('#mileage').inputValue(), '10900')
      await main.locator('#liters').fill('10')
      await main.locator('#price_per_liter').fill('2')
      await main.locator('#notes').fill('F02-D offline')
      await activate(button(common.save))
      await page.waitForURL('/')
      assert.deepEqual(await page.evaluate(pendingEntries), [
        { path: '/api/fuel', vehicle_id: 1, notes: 'F02-D offline' },
      ])
      assert.equal(requests.length, 0)
    } else {
      await activate(action('add_fuel'))
      await pick(van || 1).waitFor()
      assert.equal(await main.locator('[data-pick-vehicle]').count(), scenario === 'multiple' ? 2 : 1)
      assert.equal(await pick(1).count(), scenario === 'archived' ? 0 : 1)
      await activate(pick(van || 1))
      await expectForm('fuel', van || 1, van ? 'Van' : 'Car 01')
      assert.equal(count, 2)
    }
    assert.deepEqual(errors, [])
    console.log(tag, 'passed, activations:', count)
  } catch (err) {
    console.error(tag, 'failed', errors)
    await screenshot('failed')
    throw err
  } finally {
    try { await context?.close() } finally { await server.close() }
  }
}

try {
  console.log('Chromium', browser.version())
  for (const mobile of [true, false]) {
    await visit('configure', mobile, mobile ? 'ro' : 'es')
    for (const scenario of ['forms', 'offline', 'scan', 'stale', 'zero', 'one', 'multiple', 'archived']) {
      await visit(scenario, mobile)
    }
  }
} finally { await browser.close() }
