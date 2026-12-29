/* global console, document, navigator */
// F02_LAYOUT_ONLY=1 scripts/benchmark-browser.sh
// A new browser context + the disposable B03 SQLite snapshot for each case.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F02_LAYOUT_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const ids = ['fuel_prices', 'garage', 'due_soon', 'recent_transactions']
const layout = (order = ids, hidden = []) => ({
  version: 1,
  widgets: [...order.map(id => ({ id, visible: !hidden.includes(id) })), { id: 'fleet_forecast', visible: false }],
  pinned_actions: ['scan_receipt', 'add_fuel'],
  favourite_vehicle_id: 1,
})
const password = 'BrowserFixture123!'
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

// Browser touch input drives the same pointer capture and hit-testing as a drag.
async function drag(page, from, to, mobile, vehicle = false) {
  await from.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  const [a, b] = await Promise.all([from.boundingBox(), to.boundingBox()])
  const x = a.x + a.width / 2
  const y = a.y + a.height / 2
  const end = b.y + (vehicle ? 40 : b.height * 0.8)
  if (mobile) {
    const cdp = await page.context().newCDPSession(page)
    try {
      const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
      })
      await touch('touchStart', y)
      if (vehicle) {
        await page.locator('#drag-ghost').waitFor()
        await touch('touchMove', end)
      } else {
        for (let i = 1; i <= 8; i++) await touch('touchMove', y + (end - y) * i / 8)
      }
      await touch('touchEnd')
      // Chromium suppresses the click from a tap immediately following a drag.
      await sleep(420)
    } finally { await cdp.detach() }
  } else if (vehicle) {
    await from.dragTo(to)
  } else {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, end, { steps: 8 })
    await page.mouse.up()
  }
}

async function visit(lang, mobile, scenario) {
  const tag = [lang, mobile ? 'phone' : 'desktop', scenario].join('-')
  const { common, dashboard, due, fuelPrices, recentTransactions, dashboardLayout: labels } = translations[lang]
  const titles = { fuel_prices: fuelPrices.title, garage: dashboard.yourGarage,
    due_soon: due.title, recent_transactions: recentTransactions.title }
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const errors = []
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'UTC',
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
      locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang] })
    const api = context.request
    const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
    assert.equal(reset.status(), 200)
    assert.equal((await reset.json()).profile, 'small')
    const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password } })
    assert.equal(login.status(), 200)
    const csrf = await api.get('/api/auth/csrf-token')
    const headers = { 'X-CSRF-Token': (await csrf.json()).csrf_token }
    const profile = async () => (await (await api.get('/api/auth/me')).json()).dashboard_layout
    const setLayout = async value => {
      const response = await api.put('/api/auth/me', { headers, data: { language: lang, dashboard_layout: value } })
      assert.equal(response.status(), 200)
      assert.deepEqual((await response.json()).user.dashboard_layout, value)
    }
    const retry = scenario === 'retry' || scenario === 'hidden-retry'
    const hidden = scenario === 'hidden-retry' ? ['fuel_prices', 'garage'] : ['fuel_prices']
    const starting = retry ? layout(['due_soon', 'garage', 'fuel_prices', 'recent_transactions'], hidden) : layout()
    await setLayout(starting)
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => errors.push(error.name))
    const writes = []
    page.on('request', req => {
      if (req.method() === 'PUT' && req.url().endsWith('/api/auth/me')) writes.push(req.postDataJSON())
    })
    const main = page.locator('main')
    const button = name => main.getByRole('button', { name, exact: true })
    const activate = async el => {
      await el.scrollIntoViewIfNeeded()
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node))
      await el.press('Enter')
    }
    const press = name => activate(button(name))
    const row = id => main.locator('[data-widget-id="' + id + '"]')
    const handle = id => row(id).locator('[data-widget-handle]')
    const toggle = async id => {
      const box = row(id).getByRole('checkbox', { name: titles[id], exact: true })
      if (mobile) await box.tap()
      else await box.press('Space')
    }
    const panels = async (expected, preview = false) => {
      await button(preview ? common.back : labels.customise).waitFor()
      await main.locator('[aria-busy="true"]').first().waitFor({ state: 'hidden' })
      assert.deepEqual(await main.locator('[data-dashboard-widget]').evaluateAll(
        nodes => nodes.map(el => el.dataset.dashboardWidget)), expected)
    }
    const editor = async expected => {
      await row('garage').waitFor()
      assert.deepEqual(await main.locator('[data-widget-id]').evaluateAll(nodes => nodes.map(el => ({
        id: el.dataset.widgetId, visible: el.querySelector('input[type=checkbox]').checked,
      }))), expected.widgets)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
    }
    const save = async (oldValue, newValue) => {
      const n = writes.length
      await press(common.save)
      await panels(newValue.widgets.filter(w => w.visible).map(w => w.id))
      assert.deepEqual(writes.slice(n), [{ dashboard_layout: newValue, expected_dashboard_layout: oldValue }])
      assert.deepEqual(await profile(), newValue)
    }
    if (retry) {
      await context.route('**/api/vehicles', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
    }
    if (scenario === 'vehicles') {
      const car = await api.post('/api/vehicles', { headers, data: { name: 'Van' } })
      assert.equal(car.status(), 201)
    }
    await page.goto('/')
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    const cards = main.locator('[data-vehicle-id]')
    if (retry) {
      await button(dashboard.startingUpRetry).waitFor()
      assert.equal(await main.getByText(dashboard.noVehicles).count(), 0)
      await press(dashboard.startingUpRetry)
      await main.locator('#due-soon-list li a').first().waitFor()
      await main.locator('[data-dashboard-widget="recent_transactions"] li a').first().waitFor()
      assert.equal(await cards.count(), scenario === 'hidden-retry' ? 0 : 1)
      assert.equal(await button(dashboard.startingUpRetry).count(), 0)
      assert.deepEqual(writes, [])
      assert.deepEqual(await profile(), starting)
    } else {
      await cards.first().waitFor()
    }
    await panels(starting.widgets.filter(w => w.visible).map(w => w.id))
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    if (scenario === 'vehicles') {
      await activate(main.getByTitle(dashboard.reorderVehicles))
      assert.ok(await button(labels.customise).isDisabled())
      const order = () => cards.evaluateAll(nodes => nodes.map(el => el.dataset.vehicleId))
      const before = await order()
      assert.equal(before.length, 2)
      await drag(page, cards.first(), cards.last(), mobile, true)
      const reordered = [...before].reverse()
      await page.waitForFunction(first => document.querySelector('[data-vehicle-id]').dataset.vehicleId === first, reordered[0])
      assert.deepEqual(await order(), reordered)
      await press(common.save)
      await main.getByTitle(dashboard.reorderVehicles).waitFor()
      await page.reload()
      await cards.first().waitFor()
      assert.deepEqual(await order(), reordered)
      await panels(ids)
      assert.deepEqual(writes, [])
      await press(labels.customise)
      assert.equal(await main.getByTitle(dashboard.reorderVehicles).count(), 0)
      await press(labels.moveUp.replace('{name}', titles.garage))
      await save(layout(), layout(['garage', 'fuel_prices', 'due_soon', 'recent_transactions']))
      assert.deepEqual(await order(), reordered)
      assert.equal(server.traffic.rows.filter(r => r.path === '/api/vehicles/reorder').length, 1)
    } else if (scenario === 'accounts') {
      const switchTo = async username => {
        await page.goto('/settings')
        page.once('dialog', dialog => dialog.accept())
        await press(translations[lang].settings.logout)
        await page.locator('input[name=email]').fill(username + '@example.invalid')
        await page.locator('input[name=password]').fill(password)
        await activate(page.locator('form button[type=submit]'))
        await page.waitForURL(server.origin + '/')
      }
      await press(labels.customise)
      await toggle('garage')
      const hidden = layout(ids, ['garage'])
      await save(layout(), hidden)
      await switchTo('other')
      await main.getByRole('heading', { name: 'Other garage' }).waitFor()
      assert.deepEqual(await profile(), { ...layout(), pinned_actions: [], favourite_vehicle_id: null })
      // The second account has no due items, so check its configured visibility in the editor.
      await press(labels.customise)
      await editor(layout())
      await press(common.cancel)
      await switchTo('garage')
      await panels(['fuel_prices', 'due_soon', 'recent_transactions'])
      assert.deepEqual(await profile(), hidden)
    } else if (scenario === 'failed') {
      await press(labels.customise)
      await toggle('due_soon')
      const draft = layout(ids, ['due_soon'])
      await page.route('**/api/auth/me', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
      await press(common.save)
      await main.getByRole('alert').filter({ hasText: labels.failed }).waitFor()
      await editor(draft)
      assert.deepEqual(await profile(), layout())
      await save(layout(), draft)
      assert.equal(writes.length, 2)
      assert.deepEqual(writes[0], writes[1])
    } else if (scenario === 'conflict') {
      await press(labels.customise)
      await toggle('garage')
      const newer = layout(ids, ['fuel_prices'])
      await setLayout(newer)
      const response = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.request().method() === 'PUT')
      await press(common.save)
      assert.equal((await response).status(), 409)
      await main.getByRole('alert').filter({ hasText: labels.conflict }).waitFor()
      await editor(layout(ids, ['garage']))
      assert.ok(await button(common.save).isDisabled())
      assert.deepEqual(await profile(), newer)
      await press(labels.reload)
      await panels(ids.slice(1))
      assert.equal(writes.length, 1)
    } else if (scenario === 'editor') {
      await press(labels.customise)
      await editor(layout())
      await toggle('recent_transactions')
      await press(labels.moveUp.replace('{name}', titles.garage))
      const moved = ['garage', 'fuel_prices', 'due_soon', 'recent_transactions']
      await editor(layout(moved, ['recent_transactions']))
      await press(labels.preview)
      await panels(moved.slice(0, -1), true)
      assert.ok(await cards.first().evaluate(el => !!el.closest('[inert]')))
      await press(common.back)
      await editor(layout(moved, ['recent_transactions']))
      await press(labels.moveDown.replace('{name}', titles.garage))
      await editor(layout(ids, ['recent_transactions']))
      await press(common.cancel)
      await panels(ids)
      assert.deepEqual(writes, [])
      assert.deepEqual(await profile(), layout())

      await press(labels.customise)
      if (!mobile) {
        const target = handle('garage')
        await target.press('ArrowUp')
        await editor(layout(moved))
        assert.ok(await target.evaluate(el => el === document.activeElement))
        await target.press('ArrowDown')
        await editor(layout())
      }
      await drag(page, handle('fuel_prices'), handle('garage'), mobile)
      await editor(layout(moved))
      await toggle('fuel_prices')
      const changed = layout(moved, ['fuel_prices'])
      await editor(changed)
      await save(layout(), changed)
      const shown = ['garage', 'due_soon', 'recent_transactions']
      await page.reload()
      await cards.first().waitFor()
      await panels(shown)

      // Reopen the app with its real worker and only the last confirmed profile.
      server.traffic.offline = true
      await context.setOffline(true)
      await page.reload({ waitUntil: 'commit' })
      // Chromium can reset the online indicator on navigation even with the
      // proxy disconnected. Apply the device state to the new document too.
      const network = await context.newCDPSession(page)
      await network.send('Network.overrideNetworkState', {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
      })
      await page.waitForFunction(() => !navigator.onLine)
      await panels(shown)
      await press(labels.customise)
      await editor(changed)
      await main.getByText(labels.offline, { exact: true }).waitFor()
      await toggle('garage')
      assert.ok(await button(common.save).isDisabled())
      await press(common.cancel)
      await panels(shown)
      assert.equal(writes.length, 1)
      await network.detach()
      server.traffic.offline = false
      await context.setOffline(false)
      await page.reload()
      await cards.first().waitFor()
      await panels(shown)
      await press(labels.customise)
      for (const id of shown) await toggle(id)
      const empty = layout(moved, ids)
      await save(changed, empty)
      await page.reload()
      await main.getByText(labels.empty, { exact: true }).waitFor()
      await panels([])
      await press(labels.customise)
      await press(common.reset)
      await editor(layout())
      assert.deepEqual(await profile(), empty)
      await save(empty, layout())
      await cards.first().waitFor()
      assert.equal(server.traffic.rows.filter(r => r.path === '/api/vehicles/reorder').length, 0)
    }
    assert.deepEqual(errors, [])
    console.log('PASS', tag)
  } catch (error) {
    console.error('FAILED', tag, errors)
    await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-failed.png'), timeout: 3000 }).catch(() => {})
    throw error
  } finally {
    await context?.close()
    await server.close()
  }
}

try {
  for (const lang of ['en', 'ro', 'es']) {
    await visit(lang, false, 'editor')
    await visit(lang, true, 'editor')
  }
  await visit('en', false, 'vehicles')
  await visit('en', true, 'vehicles')
  await visit('en', true, 'retry')
  await visit('es', false, 'hidden-retry')
  await visit('es', true, 'failed')
  await visit('ro', false, 'conflict')
  await visit('en', false, 'accounts')
} finally {
  await browser.close()
}
