/* global console, document, navigator */
// F03_REMINDERS_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F03_REMINDERS_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})
const savePath = '/api/reminders/maintenance'

async function setup(api, lang, unit) {
  const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal((await reset.json()).profile, 'small')
  const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
  assert.equal(login.status(), 200)
  const headers = { 'X-CSRF-Token': (await (await api.get('/api/auth/csrf-token')).json()).csrf_token }
  assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)
  const post = async (path, data) => {
    const response = await api.post('/api/' + path, { headers, data })
    assert.equal(response.status(), 201, path)
    return response.json()
  }
  const { vehicle } = await post('vehicles', {
    name: 'Service plan', distance_unit: unit, current_mileage: 15100,
    maintenance_intervals: { oil_change: 7600, coolant: 33000 },
  })
  const vehicle_id = vehicle.id
  const service = async data => (await post('services', { vehicle_id, amount: 40, ...data })).entry
  const oil = await service({ service_type: 'oil_change', date: '2026-01-31', odometer: 12400 })
  const coolant = await service({ service_type: 'coolant', date: '2026-02-28',
    odometer: 13000, next_due_mileage: 47000 })
  const reminders = async () => {
    const response = await api.get('/api/reminders?vehicle_id=' + vehicle_id)
    assert.equal(response.status(), 200)
    const data = await response.json()
    assert.equal(data.reminders.length, data.total)
    return data.reminders
  }
  assert.deepEqual(await reminders(), [])
  return { vehicle, headers, oil, coolant, service, reminders }
}

async function visit(lang, mobile) {
  const unit = mobile ? 'miles' : 'km'
  const tag = [lang, mobile ? 'phone' : 'keyboard', unit].join('-')
  const { common, maintenancePreview, reminders: labels, reminderDetail } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const capture = async name => {
    if (env.F03_SCREENSHOTS === '1') {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + name + '.png'), scale: 'css' })
    }
  }
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'America/Los_Angeles',
      locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang],
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    const api = context.request
    const { vehicle, headers, oil, coolant, service, reminders } = await setup(api, lang, unit)
    const path = '/vehicles/' + vehicle.id
    const preview = '/api' + path + '/maintenance-preview'
    const errors = [], submissions = []
    page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => {
      if (req.url() === server.origin + savePath) submissions.push(req)
    })
    const activate = async field => {
      await field.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return field.tap()
      await field.focus()
      assert.ok(await field.evaluate(node => document.activeElement === node && node.matches(':focus-visible')))
      await field.press(await field.getAttribute('type') === 'checkbox' ? 'Space' : 'Enter')
    }
    const fits = async field => assert.ok(await field.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    const toggle = page.getByRole('button', { name: maintenancePreview.title, exact: true })
    const panel = page.locator('#maintenance-preview')
    const field = name => panel.locator('#preview-' + name)
    const save = field('save'), link = field('reminder-link')
    const oilSelected = async () => assert.equal(await field('component').inputValue(), 'oil_change')
    const open = async () => {
      const [response] = await Promise.all([page.waitForResponse(server.origin + preview), activate(toggle)])
      assert.equal(response.status(), 200)
      await oilSelected()
    }
    const load = async () => {
      await page.goto(path + '/health')
      await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
      await open()
    }
    const submit = async status => {
      assert.ok(await save.isEnabled())
      const [response] = await Promise.all([page.waitForResponse(server.origin + savePath), activate(save)])
      assert.equal(response.status(), status)
      assert.equal(response.request().method(), 'POST')
      assert.equal(await response.request().headerValue('X-GearCargo-Mutation-Version'), '1')
      assert.ok(await response.request().headerValue('Idempotency-Key'))
      if (status >= 400) await field('failure').waitFor()
      else {
        await field('success').waitFor()
        await link.waitFor()
      }
      return response
    }
    const checkPreferences = async () => {
      assert.equal(await field('email').isChecked(), false)
      assert.equal(await field('push').isChecked(), true)
      if (lang !== 'ro') assert.equal(await field('days').inputValue(), '3')
    }
    const tabThroughSettings = async () => {
      await field('reset').focus()
      const order = ['email', 'push', ...(lang === 'ro' ? [] : ['days']), 'save']
      for (const name of order) {
        await page.keyboard.press('Tab')
        assert.equal(await page.evaluate(() => document.activeElement.id), 'preview-' + name)
        // Check real focus even when the app needs to scroll past its fixed bars.
        await page.waitForFunction(() => {
          const node = document.activeElement
          const { x, y, width, height } = node.getBoundingClientRect()
          return node.matches(':focus-visible') && node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        }, null, { timeout: 2500 })
      }
    }
    await load()
    assert.equal(await field('due-mileage').getAttribute('data-value'), '20000')
    await save.waitFor()
    assert.equal(await save.innerText(), maintenancePreview.create)
    // There is already a scheduled coolant follow-up. Keep the service intact.
    await field('component').selectOption('coolant')
    assert.equal(await panel.locator('#preview-work li[data-kind="next_due"][data-id="' + coolant.id + '"]').count(), 1)
    const conflict = await submit(409)
    assert.equal((await conflict.json()).code, 'MAINTENANCE_MATCH')
    assert.equal(await field('failure').innerText(), maintenancePreview.match)
    assert.deepEqual(await reminders(), [])
    await field('component').selectOption('oil_change')

    if (lang === 'es') {
      // Cached previews remain useful offline but cannot queue a save.
      server.traffic.offline = true
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine)
      await page.waitForFunction(() => !document.querySelector('#preview-save:enabled'))
      await activate(toggle)
      await open()
      await field('cached').waitFor()
      assert.equal(await save.count(), 0)
      await activate(toggle)
      server.traffic.offline = false
      await context.setOffline(false)
      await page.waitForFunction(() => navigator.onLine)
      await open()
      assert.equal(submissions.length, 1)
      await field('distance').fill('')
    }
    if (lang !== 'ro') {
      await field('months').fill('24')
      assert.equal(await field('due-date').getAttribute('datetime'), '2028-01-31')
      await field('days').fill('3')
    }
    if (!mobile) await tabThroughSettings()
    await activate(field('email'))
    await checkPreferences()
    await fits(page.locator('html'))
    await fits(panel)
    await capture('choices')

    if (lang === 'en') {
      // The database commit succeeds, but the proxy loses the first reply.
      let committed
      server.traffic.beforeReply = (row, status) => {
        if (row.path === savePath) {
          committed = status
          server.traffic.beforeReply = null
          throw new Error('Dropped reply')
        }
      }
      await submit(502)
      assert.equal(committed, 201)
      assert.equal((await reminders()).length, 1)
    }
    const created = await submit(201)
    if (lang === 'en') {
      assert.equal(await created.headerValue('Idempotent-Replay'), 'true')
      assert.equal(submissions.length, 3)
      assert.equal(await submissions[1].headerValue('Idempotency-Key'), await submissions[2].headerValue('Idempotency-Key'))
      assert.deepEqual(submissions[1].postDataJSON(), submissions[2].postDataJSON())
    }
    const { reminder, outcome } = await created.json()
    assert.equal(outcome, 'created')
    assert.equal(reminder.maintenance_component, 'oil_change')
    assert.equal(reminder.maintenance_service_id, oil.id)
    assert.equal(reminder.notify_email, false)
    assert.equal(reminder.notify_push, true)
    assert.equal(reminder.title, translations[lang].vehicleHealth.components_oil_change)
    assert.equal(reminder.due_date, lang === 'ro' ? null : '2028-01-31')
    assert.equal(reminder.due_mileage, lang === 'es' ? null : 20000)
    if (lang !== 'ro') assert.equal(reminder.notify_days_before, 3)
    assert.deepEqual(await reminders(), [reminder])
    assert.equal(await link.getAttribute('href'), '/reminders/' + reminder.id)
    assert.equal(await panel.locator('#preview-work li[data-kind="reminder"][data-id="' + reminder.id + '"]').count(), 1)
    assert.equal(await field('distance').inputValue(), lang === 'es' ? '' : '7600')
    assert.equal(await save.innerText(), maintenancePreview.update)
    await link.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await capture('saved')
    await fits(panel)
    if (lang === 'en') {
      await load()
      await checkPreferences()
      await field('distance').fill('8100')
      const edited = await submit(200)
      assert.notEqual(await edited.request().headerValue('Idempotency-Key'), await created.request().headerValue('Idempotency-Key'))
      const update = await edited.json()
      assert.equal(update.outcome, 'updated')
      assert.equal(update.reminder.id, reminder.id)
      assert.equal(update.reminder.due_mileage, 20500)
      assert.equal(await field('distance').inputValue(), '8100')
      assert.deepEqual(await reminders(), [update.reminder])
      // Log the completed work, then apply the next interval twice.
      const recent = await service({ service_type: 'oil_change', date: '2026-06-01', odometer: 15800 })
      for (let i = 0; i < 2; i++) {
        const result = await api.put('/api' + path, { headers, data: { maintenance_intervals: { oil_change: 9000, coolant: 33000 } } })
        assert.equal(result.status(), 200)
      }
      await load()
      await checkPreferences()
      assert.equal(await field('months').inputValue(), '24')
      assert.equal(await field('due-mileage').getAttribute('data-value'), '24800')
      const next = (await (await submit(201)).json()).reminder
      assert.notEqual(next.id, reminder.id)
      assert.equal(next.maintenance_service_id, recent.id)
      assert.equal(next.due_date, '2028-06-01')
      assert.equal(next.due_mileage, 24800)
      assert.equal(next.notify_email, false)
      assert.equal(next.notify_push, true)
      const records = await reminders()
      assert.equal(records.length, 2)
      assert.equal(records.find(row => row.id === reminder.id).completed, true)
      assert.deepEqual(records.filter(row => !row.completed && !row.dismissed), [next])

      // Matching the existing follow-up exactly links it to a single reminder.
      await field('component').selectOption('coolant')
      await field('distance').fill('34000')
      assert.equal(await field('due-mileage').getAttribute('data-value'), '47000')
      const linked = (await (await submit(201)).json()).reminder
      assert.equal(linked.source_service_id, coolant.id)
      assert.equal(linked.maintenance_service_id, coolant.id)
      assert.equal(linked.due_date, null)
      assert.equal(linked.due_mileage, 47000)
      const work = (await (await api.get(preview)).json()).work.filter(row => row.source_service_id === coolant.id)
      assert.deepEqual(work.map(row => [row.kind, row.id]), [['reminder', linked.id]])
      const beforeArchive = await reminders()
      assert.equal(beforeArchive.length, 3)

      // Archive the vehicle while this panel is still open.
      assert.equal((await api.post('/api' + path + '/archive', { headers })).status(), 200)
      await activate(field('push'))
      const archived = await submit(409)
      assert.equal((await archived.json()).code, 'VEHICLE_ARCHIVED')
      assert.equal(await field('failure').innerText(), maintenancePreview.archived)
      assert.equal(await save.count(), 0)
      assert.deepEqual(await reminders(), beforeArchive)
    } else {
      if (lang === 'es') {
        // Reopening a date-only choice must not restore the vehicle's distance.
        await load()
        await checkPreferences()
        assert.equal(await field('distance').inputValue(), '')
        assert.equal(await field('due-mileage').count(), 0)
      }
      await activate(link)
      assert.equal(await page.locator('#reminder-title').innerText(), reminder.title)
      if (lang === 'ro') {
        // Changing mileage in the regular editor must protect the manual edit.
        await activate(page.getByRole('link', { name: reminderDetail.edit, exact: true }))
        assert.equal(await page.locator('#due_date').inputValue(), '')
        await page.locator('#due_mileage').fill('21300')
        await page.locator('#notes').fill('Garage confirmed')
        const [edited] = await Promise.all([
          page.waitForResponse(res => res.request().method() === 'PUT' && res.url() === server.origin + '/api/reminders/' + reminder.id),
          activate(page.getByRole('button', { name: common.save, exact: true })),
        ])
        assert.equal(edited.status(), 200)
        const [manual] = await reminders()
        assert.equal(manual.title, reminder.title)
        assert.equal(manual.description, 'Garage confirmed')
        assert.equal(manual.due_date, null)
        assert.equal(manual.due_mileage, 21300)
        assert.equal(manual.notify_email, false)
        await page.goto('/reminders')
        const card = page.locator('a[href="/reminders/' + manual.id + '"]')
        await card.waitFor()
        assert.ok((await card.innerText()).includes(manual.title))
        assert.ok((await card.innerText()).replace(/\D/g, '').includes('21300'))
        await load()
        await link.waitFor()
        await panel.getByText(maintenancePreview.protected, { exact: true }).waitFor()
        assert.deepEqual(await reminders(), [manual])
      } else {
        await activate(page.getByRole('button', { name: labels.markComplete, exact: true }))
        await page.locator('article').getByText(reminderDetail.completed, { exact: true }).waitFor()
        await load()
        await panel.getByText(maintenancePreview.closed, { exact: true }).waitFor()
        const [closed] = await reminders()
        assert.ok(closed.completed)
      }
      assert.equal(await save.count(), 0)
      assert.equal((await reminders()).length, 1)
    }
    assert.deepEqual(errors, [])
    assert.equal(submissions.length, lang === 'en' ? 7 : 2)
    console.log('PASS', tag, { en: 'retry, update and next service', ro: 'mileage only and manual edit',
      es: 'offline, date only and completion' }[lang], submissions.length, 'schedule requests')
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
