/* global console, document, navigator, requestAnimationFrame */
// F03_PREVIEW_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F03_PREVIEW_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

// Create records through the real routes, independently of the preview.
async function seed(api, lang, unit) {
  const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal((await reset.json()).profile, 'small')
  const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
  assert.equal(login.status(), 200)
  const headers = { 'X-CSRF-Token': (await (await api.get('/api/auth/csrf-token')).json()).csrf_token }
  assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)
  const create = async (path, data) => {
    const response = await api.post('/api/' + path, { headers, data })
    assert.equal(response.status(), 201, path)
    return response.json()
  }
  const { vehicle } = await create('vehicles', {
    name: 'Preview', distance_unit: unit, current_mileage: 15100,
    maintenance_intervals: { oil_change: 7600, coolant: 33000, spark_plugs: 'disabled' },
  })
  const vehicle_id = vehicle.id
  const service = async data => (await create('services', { vehicle_id, amount: 40, ...data })).entry
  const reminder = async data => (await create('reminders', {
    vehicle_id, notify_email: false, notify_push: false, ...data,
  })).reminder
  const old = await service({ service_type: 'oil_change', date: '2023-01-01', odometer: 1123,
    next_due_date: '2024-01-01', next_due_mileage: 8723 })
  const oil = await service({ service_type: 'oil_change', date: '2024-02-29', odometer: 12400,
    next_due_date: '2025-02-28', next_due_mileage: 20000 })
  // B03 fixes today at 2026-06-15. A later booking cannot supply past readings.
  const booking = await service({ service_type: 'coolant', date: '2027-04-16', odometer: 14500 })
  await service({ service_type: 'coolant', date: '2025-01-31' })
  const dated = await reminder({ title: 'Workshop booking', due_date: '2025-02-28' })
  const mileage = await reminder({ title: 'Tire check', due_date: '2025-05-02', due_mileage: 20300 })
  const related = await reminder({ title: translations[lang].vehicleHealth.components_oil_change,
    reminder_type: 'oil_change', due_date: '2025-06-01' })
  return { vehicle, old, oil, booking, dated, mileage, related }
}

async function visit(lang, mobile) {
  const unit = mobile ? 'miles' : 'km'
  const tag = [lang, mobile ? 'phone' : 'keyboard', unit].join('-')
  const { common, maintenancePreview, vehicleHealth } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const capture = async suffix => {
    if (env.F03_SCREENSHOTS === '1') {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + suffix + '.png'), scale: 'css' })
    }
  }
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'America/Los_Angeles',
      locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang],
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    const api = context.request
    const { vehicle, old, oil, booking, dated, mileage, related } = await seed(api, lang, unit)
    const path = '/vehicles/' + vehicle.id
    const url = '/api' + path + '/maintenance-preview'
    const snapshot = async () => {
      const result = []
      for (const resource of ['services', 'reminders']) {
        const records = await api.get('/api/' + resource + '?vehicle_id=' + vehicle.id)
        assert.equal(records.status(), 200)
        result.push(await records.json())
      }
      return result
    }
    const before = await snapshot()
    assert.equal(before[0].total, 4)
    assert.equal(before[1].total, 3)
    const errors = [], writes = [], reads = []
    page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => {
      const target = req.url().slice(server.origin.length)
      if (target === url) reads.push(req.method())
      if (/^\/api\/(vehicles|services|reminders)(?:\/|$)/.test(target) && req.method() !== 'GET') writes.push(target)
    })
    const offline = async state => {
      server.traffic.offline = state
      await context.setOffline(state)
      await page.waitForFunction(expected => navigator.onLine !== expected, state)
    }
    const activate = async el => {
      await el.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node && node.matches(':focus-visible')))
      await el.press('Enter')
    }
    const fits = async locator => assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const main = page.locator('main')
    const toggle = main.getByRole('button', { name: maintenancePreview.title, exact: true })
    const panel = main.locator('#maintenance-preview')
    const component = panel.locator('#preview-component')
    const date = panel.locator('#preview-date')
    const months = panel.locator('#preview-months')
    const odometer = panel.locator('#preview-odometer')
    const distance = panel.locator('#preview-distance')
    const dueDate = panel.locator('#preview-due-date')
    const threshold = panel.locator('#preview-due-mileage')
    const work = (kind, item) => panel.locator(`#preview-work li[data-kind="${kind}"][data-id="${item.id}"]`)
    const checkTabOrder = async (width, height) => {
      await page.setViewportSize({ width, height })
      await toggle.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await toggle.focus()
      const controls = ['component', 'date', 'months', 'odometer', 'distance', 'reset']
      for (const key of ['Tab', 'Shift+Tab']) {
        const order = key === 'Tab' ? [...controls, 'matches'] : [...controls].reverse()
        for (const name of order) {
          // Reproduce the narrow layout after scrolling up from the matches.
          // Chromium can otherwise focus a date segment behind the top bar.
          if (width < 640 && key === 'Shift+Tab' && name === 'date') {
            await months.evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }))
          }
          // Chromium gives each part of a date its own focus stop.
          for (let i = 0; i < 5; i++) {
            await page.keyboard.press(key)
            if (name === 'date' || !(await date.evaluate(el => el === document.activeElement))) break
          }
          const target = name === 'matches' ? panel.getByRole('list', { name: maintenancePreview.existing })
            : panel.locator('#preview-' + name)
          assert.ok(await target.evaluate(node => node === document.activeElement), key + ' to ' + name)
          // Allow the app's smooth scroll to finish. The native date picker
          // has internal focus targets, including the calendar button.
          await page.waitForFunction(async () => {
            const node = document.activeElement
            const { x, y, width, height } = node.getBoundingClientRect()
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            if (node.getBoundingClientRect().y !== y) return false
            const hit = document.elementFromPoint(x + width / 2, y + height / 2)
            return node.contains(hit) && (node.type === 'date' || node.matches(':focus-visible'))
          }, null, { timeout: 2500 })
        }
      }
    }
    const select = async key => {
      if (mobile) await component.selectOption(key)
      else {
        const target = await component.evaluate((el, key) => [...el.options].findIndex(o => o.value === key), key)
        assert.ok(target >= 0)
        await component.press('Home')
        for (let i = 0; i < target; i++) await component.press('ArrowDown')
      }
      assert.equal(await component.inputValue(), key)
    }

    await page.goto(path + '/health')
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    await main.getByRole('heading', { name: vehicleHealth.overallHealth }).waitFor()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(reads, [])
    let trigger = toggle
    if (lang === 'es') {
      // No preview has been cached yet. A failed read must offer a retry.
      await offline(true)
      await activate(toggle)
      await panel.getByRole('alert').waitFor()
      assert.equal(await component.count(), 0)
      await offline(false)
      trigger = panel.getByRole('button', { name: common.retry, exact: true })
    }
    const [response] = await Promise.all([page.waitForResponse(server.origin + url), activate(trigger)])
    assert.equal(response.status(), 200)
    assert.equal(await response.headerValue('X-GearCargo-Cached'), null)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    const preview = await response.json()
    assert.equal(preview.vehicle_id, vehicle.id)
    assert.equal(preview.distance_unit, unit)
    assert.equal(preview.work_truncated, false)
    assert.equal(preview.work.some(item => item.kind === 'next_due' && item.id === old.id), false)
    await component.waitFor()
    assert.equal(await component.locator('option[value=spark_plugs]').count(), 0)
    await select('oil_change')
    if (!mobile) {
      if (lang === 'en') {
        await checkTabOrder(320, 568)
        await checkTabOrder(390, 844)
      }
      await checkTabOrder(1440, 900)
    }
    assert.equal(await date.inputValue(), '2024-02-29')
    assert.equal(await panel.locator('[aria-live] bdi').innerText(), translations[lang].serviceTypes.oilChange)
    assert.equal(await months.inputValue(), '')
    assert.equal(await odometer.inputValue(), '12400')
    assert.equal(await distance.inputValue(), '7600')
    assert.equal(await threshold.getAttribute('data-value'), '20000')
    assert.ok((await threshold.innerText()).includes(common[unit]))
    assert.equal(await dueDate.count(), 0)
    assert.equal(await work('next_due', oil).count(), 1)
    assert.equal(await work('service', booking).count(), 0)
    assert.equal(await work('reminder', related).count(), 1)
    assert.equal(await work('reminder', dated).count(), 0)
    assert.equal(await work('reminder', mileage).count(), 0)
    await months.fill('12')
    assert.equal(await dueDate.getAttribute('datetime'), '2025-02-28')
    const reasons = await work('next_due', oil).innerText()
    assert.ok(reasons.includes(translations[lang].serviceTypes.oilChange))
    for (const reason of ['samePart', 'sameDate', 'sameMileage']) assert.ok(reasons.includes(maintenancePreview[reason]))
    assert.ok((await panel.innerText()).includes(maintenancePreview.earliest))
    assert.equal(await work('reminder', dated).count(), 1)
    assert.ok((await work('reminder', dated).innerText()).includes(dated.title))
    await fits(page.locator('html'))
    await fits(panel)
    await threshold.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await capture('both')
    await months.fill('13')
    assert.equal(await dueDate.getAttribute('datetime'), '2025-03-29')
    assert.equal(await work('reminder', dated).count(), 0)
    await distance.fill('7900')
    assert.equal(await threshold.getAttribute('data-value'), '20300')
    assert.equal(await work('reminder', mileage).count(), 1)
    await months.fill('12')
    assert.equal(await work('reminder', dated).count(), 1)

    // The newest service is missing a reading. Never substitute zero or
    // the vehicle's current mileage. A date proposal is still possible.
    await select('coolant')
    assert.equal(await date.inputValue(), '2025-01-31')
    assert.equal(await work('service', booking).count(), 1)
    assert.equal(await odometer.inputValue(), '')
    assert.equal(await threshold.count(), 0)
    await months.fill('1')
    assert.equal(await dueDate.getAttribute('datetime'), '2025-02-28')
    await odometer.fill('11000')
    assert.equal(await threshold.getAttribute('data-value'), '44000')

    // An inherited example is not a confirmed threshold. Enter both inputs
    // by hand, using zero as a deliberate first reading.
    await select('cabin_filter')
    await panel.locator('#preview-missing-history').waitFor()
    for (const field of [date, months, odometer, distance]) assert.equal(await field.inputValue(), '')
    await months.fill('1')
    assert.equal(await dueDate.count(), 0)
    assert.equal(await date.getAttribute('aria-invalid'), 'true')
    await date.fill('2024-01-31')
    assert.equal(await dueDate.getAttribute('datetime'), '2024-02-29')
    await odometer.fill('0')
    await distance.fill('7500')
    assert.equal(await threshold.getAttribute('data-value'), '7500')
    assert.equal(await dueDate.getAttribute('datetime'), '2024-02-29')
    await months.fill('')
    assert.equal(await dueDate.count(), 0)
    await fits(panel)
    await select('oil_change')
    assert.equal(await distance.inputValue(), '7900')
    assert.equal(await threshold.getAttribute('data-value'), '20300')
    await activate(panel.locator('#preview-reset'))
    assert.equal(await distance.inputValue(), '7600')
    assert.equal(await work('reminder', mileage).count(), 0)
    assert.equal(await months.inputValue(), '')
    assert.equal(await dueDate.count(), 0)
    await months.fill('8')
    assert.equal(await dueDate.getAttribute('datetime'), '2024-10-29')
    assert.deepEqual(reads, Array(lang === 'es' ? 2 : 1).fill('GET'))

    await activate(toggle)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    if (lang === 'es') {
      // Reopen with network disconnected. Only the saved response is usable.
      await offline(true)
      const [copy] = await Promise.all([page.waitForResponse(server.origin + url), activate(toggle)])
      assert.equal(await copy.headerValue('X-GearCargo-Cached'), '1')
      assert.deepEqual(await copy.json(), preview)
      await panel.locator('#preview-cached').waitFor()
      await select('oil_change')
      assert.equal(await threshold.getAttribute('data-value'), '20000')
      assert.equal(await months.inputValue(), '')
      assert.equal(await dueDate.count(), 0)
      await offline(false)
    }
    assert.deepEqual(writes, [])
    assert.deepEqual(await snapshot(), before)
    assert.equal((await (await api.get('/api' + path)).json()).revision, preview.revision)
    assert.deepEqual(errors, [])
    console.log('PASS', tag, lang === 'es' ? 'offline retry and saved copy' : 'date and distance', 'no mutations')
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
