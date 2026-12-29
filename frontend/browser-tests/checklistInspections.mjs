/* global caches, console, document, navigator, URL */
// F04_INSPECTIONS_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'
import { assertChecklistReads } from './performanceJourneys.mjs'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F04_INSPECTIONS_ONLY, '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

const tires = 'winter_tires'
const label = 'Verifică lanțurile'
const account = '/api/checklists'
const winter = account + '/winter'
const inspection = id => winter + '/inspections/' + id
const result = (snapshot, key) => snapshot.items.find(row => row.item_id === key)

async function prepare(api, lang) {
  const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal((await reset.json()).profile, 'small')
  const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
  assert.equal(login.status(), 200)
  const headers = { 'X-CSRF-Token': (await (await api.get('/api/auth/csrf-token')).json()).csrf_token }
  assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)
  const name = lang === 'en' ? 'Car 01' : 'Winter van'
  const created = await api.post('/api/vehicles', { headers, data: { name, distance_unit: 'km' } })
  assert.equal(created.status(), 201)
  const second = (await created.json()).vehicle.id
  const checked = await api.post(winter + '/items/' + tires, { headers })
  assert.equal((await checked.json()).completed, true)
  let custom
  if (lang === 'ro') {
    const added = await api.post(winter + '/custom-items', { headers, data: { label } })
    custom = (await added.json()).item.id
  }
  return { second, headers, custom }
}

async function visit(lang, mobile) {
  const tag = lang + (mobile ? '-touch' : '-keyboard')
  const { seasonalChecklists: labels, inspections, vehicleHealth } = translations[lang]
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  let context, page
  const capture = async name => {
    if (env.F04_SCREENSHOTS === '1') {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + name + '.png'), scale: 'css' })
    }
  }
  try {
    context = await browser.newContext({
      baseURL: server.origin, timezoneId: 'America/Los_Angeles', locale: { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang],
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
    })
    const api = context.request
    const { second, headers, custom } = await prepare(api, lang)
    const get = async path => {
      const response = await api.get(path)
      assert.equal(response.status(), 200)
      return response.json()
    }
    const legacy = await get(account)
    const before = await get(account + '/recommendations')
    server.traffic.rows.length = 0
    const errors = [], reads = [], writes = []
    page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', req => {
      const { pathname } = new URL(req.url())
      if (req.method() === 'GET') reads.push(pathname)
      else if (pathname.startsWith('/api/')) writes.push(pathname)
    })

    const activate = async field => {
      await field.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return field.tap()
      await field.focus()
      assert.ok(await field.evaluate(node => node === document.activeElement && node.matches(':focus-visible')))
      await field.press('Enter')
    }
    const tabTo = async target => {
      await page.keyboard.press('Tab')
      await page.waitForFunction(id => {
        const node = document.activeElement
        const { x, y, width, height } = node.getBoundingClientRect()
        return node.id === id && node.matches(':focus-visible') &&
          node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      }, 'inspection-' + target, { timeout: 2500 })
    }
    const field = name => page.locator('#inspection-' + name)
    const vehicle = field('vehicle')
    const item = key => page.locator('[data-inspection-item="' + key + '"] button[data-status]')
    const history = key => field('history').locator('[data-history-item="' + key + '"]')
    const expectStatus = async (key, status) => {
      await page.locator('[data-inspection-item="' + key + '"] button[data-status="' + status + '"]').waitFor()
      assert.ok((await item(key).innerText()).includes(inspections[status]))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    }
    const selectCar = async id => {
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === inspection(id) && r.request().method() === 'GET'),
        vehicle.selectOption(String(id)),
      ])
      assert.equal(response.status(), 200)
      const snapshot = await response.json()
      assert.equal(snapshot.vehicle_id, id)
      assert.equal(snapshot.checklist_id, 'winter')
      await expectStatus(tires, result(snapshot, tires).status)
      return snapshot
    }
    const edit = async (key, status, note) => {
      await activate(item(key))
      if (!mobile) await field('status').focus()
      await field('status').selectOption(status)
      if (status === 'failed') {
        if (!mobile) await tabTo('note')
        await field('note').fill(note)
        assert.equal(await field('note').getAttribute('maxlength'), '500')
      } else {
        assert.equal(await field('note').count(), 0)
      }
      if (!mobile) await tabTo('save')
    }
    const submit = async (id, status = 200, reset = false) => {
      const path = inspection(id) + (reset ? '/reset' : '')
      const [response, refreshed] = await Promise.all([
        page.waitForResponse(r => r.url() === server.origin + path && r.request().method() === 'POST'),
        status === 200 && page.waitForResponse(r => new URL(r.url()).pathname === inspection(id) && r.request().method() === 'GET'),
        activate(field(reset ? 'confirm' : 'save')),
      ])
      assert.equal(response.status(), status)
      assert.equal(await response.request().headerValue('X-GearCargo-Mutation-Version'), '1')
      assert.ok(await response.request().headerValue('Idempotency-Key'))
      const feedback = status === 200 ? field('success') : field('error')
      await feedback.waitFor()
      assert.equal(await feedback.getAttribute('role'), status === 200 ? 'status' : 'alert')
      if (!refreshed) return { response }
      const receipt = await response.json()
      assert.equal(receipt.action, reset ? 'reset' : 'save')
      assert.equal(receipt.vehicle_id, id)
      assert.equal(receipt.checklist_id, 'winter')
      assert.equal(refreshed.status(), 200)
      const snapshot = await refreshed.json()
      assert.equal(snapshot.occurrence, receipt.occurrence + (reset ? 1 : 0))
      if (!reset) assert.ok(snapshot.items.some(row => row.id === receipt.result_id))
      return { response, snapshot }
    }
    const accountCard = page.locator('main button:has(h3)').filter({ hasText: labels.winter.title })
    const showAccount = async () => {
      await vehicle.selectOption('')
      await accountCard.waitFor()
      if ((await accountCard.getAttribute('aria-expanded')) === 'false') await activate(accountCard)
      const checked = page.getByRole('button', { name: labels.items[tires], exact: true })
      assert.equal(await checked.getAttribute('aria-pressed'), 'true')
    }

    await page.goto('/checklists')
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    await accountCard.waitFor()
    assert.equal(await vehicle.inputValue(), '')
    assert.equal(await page.locator('label[for="inspection-vehicle"]').innerText(), inspections.inspect)
    if (lang === 'en') {
      const names = await vehicle.locator('option').filter({ hasText: 'Car 01' }).allTextContents()
      assert.equal(names.length, 2)
      assert.notEqual(names[0], names[1])
    }
    assert.equal(assertChecklistReads(reads, server.traffic.rows), 2)
    const initial = await selectCar(1)
    assert.ok(initial.items.every(row => row.id === null && row.status === 'unchecked'))
    assert.deepEqual(initial.history, [])
    const key = custom || tires
    const note = { en: 'Uneven tread', es: 'Desgaste irregular', ro: 'Lipsește o verigă' }[lang]
    await edit(key, 'failed', note)
    await capture('editor')
    let dropped
    if (lang === 'en') {
      // Drop the response only after the real server has recorded the result.
      let committed
      server.traffic.beforeReply = (row, status) => {
        if (row.path === inspection(1) && row.method === 'POST') {
          committed = status
          server.traffic.beforeReply = null
          throw new Error('Dropped reply')
        }
      }
      dropped = (await submit(1, 502)).response
      assert.equal(committed, 200)
      assert.equal(result(await get(inspection(1)), key).note, note)
    }
    if (lang === 'es') {
      server.traffic.offline = true
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine && !document.querySelector('#inspection-save:enabled'))
      assert.equal(await field('note').inputValue(), note)
      assert.deepEqual(writes, [])
      server.traffic.offline = false
      await context.setOffline(false)
      await page.waitForFunction(() => navigator.onLine && document.querySelector('#inspection-save:enabled'))
    }
    const { response: created, snapshot: recorded } = await submit(1)
    if (dropped) {
      assert.equal(await created.headerValue('Idempotent-Replay'), 'true')
      assert.equal(await created.request().headerValue('Idempotency-Key'), await dropped.request().headerValue('Idempotency-Key'))
      assert.deepEqual(created.request().postDataJSON(), dropped.request().postDataJSON())
    }
    const failed = result(recorded, key)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.note, note)
    assert.ok(failed.id && failed.revision)
    await expectStatus(key, 'failed')
    assert.ok((await item(key).innerText()).includes(note))
    // Check every Cache Storage bucket after the real service worker has
    // served a populated inspection. Include requests with query strings.
    assert.equal(await page.evaluate(async path =>
      Boolean(await caches.match(path, { ignoreSearch: true })), inspection(1)), false)
    await capture('saved')
    assert.deepEqual(await get(account), legacy)
    assert.deepEqual(await get(account + '/recommendations'), before)

    if (lang === 'en') {
      await selectCar(second)
      await expectStatus(tires, 'unchecked')
      assert.ok(!(await item(tires).innerText()).includes(note))
      await edit(tires, 'passed')
      const passed = result((await submit(second)).snapshot, tires)
      assert.equal(passed.status, 'passed')
      assert.equal(passed.note, null)
      assert.notEqual(passed.id, failed.id)
      await expectStatus(tires, 'passed')
      assert.deepEqual(result(await selectCar(1), tires), failed)
      await activate(field('reset'))
      const fresh = (await submit(1, 200, true)).snapshot
      assert.equal(fresh.occurrence, recorded.occurrence + 1)
      assert.ok(fresh.history.some(row => row.id === failed.id && row.note === note && row.reset_at))
      await expectStatus(tires, 'unchecked')
      assert.ok((await history(tires).innerText()).includes(note))
      await edit(tires, 'passed')
      const next = result((await submit(1)).snapshot, tires)
      assert.notEqual(next.id, failed.id)
      assert.equal(next.status, 'passed')
      // A receipt followed by a failed refresh must retry only the read.
      await edit(tires, 'failed', '')
      const count = writes.length
      server.traffic.beforeReply = row => {
        if (row.path === inspection(1) && row.method === 'GET') {
          server.traffic.beforeReply = null
          throw new Error('Refresh unavailable')
        }
      }
      await activate(field('save'))
      await field('success').waitFor()
      await field('error').waitFor()
      await activate(field('retry'))
      await expectStatus(tires, 'failed')
      assert.deepEqual(writes.slice(count), [inspection(1)])
      const updated = result(await get(inspection(1)), tires)
      assert.equal(updated.id, next.id)
      assert.ok(updated.revision > next.revision)
      assert.equal(updated.note, null)
      await edit(tires, 'unchecked')
      const cleared = result((await submit(1)).snapshot, tires)
      assert.equal(cleared.id, next.id)
      assert.equal(cleared.status, 'unchecked')
      await expectStatus(tires, 'unchecked')
      assert.ok((await history(tires).innerText()).includes(note))
      assert.deepEqual(result(await get(inspection(second)), tires), passed)
      await showAccount()
      assert.deepEqual(await get(account), legacy)
    } else if (lang === 'ro') {
      assert.equal(failed.custom_label, label)
      await showAccount()
      const [removed] = await Promise.all([
        page.waitForResponse(server.origin + winter + '/custom-items'),
        activate(page.getByRole('button', { name: labels.removeItem, exact: true })),
      ])
      assert.equal(removed.status(), 200)
      const updated = await selectCar(1)
      assert.equal(result(updated, key), undefined)
      assert.equal(await item(key).count(), 0)
      assert.ok(updated.history.some(row => row.id === failed.id && row.custom_label === label && row.note === note))
      const text = await history(key).innerText()
      assert.ok(text.includes(label) && text.includes(note))
      // The only recorded result belongs to a removed custom item. Closing
      // this occurrence must preserve that result and its original label.
      assert.ok(updated.items.every(row => row.id === null))
      assert.equal(updated.occurrence, recorded.occurrence)
      assert.equal(updated.can_reset, true)
      assert.equal(await field('reset').isEnabled(), true)
      await activate(field('reset'))
      const { response: reset, snapshot: fresh } = await submit(1, 200, true)
      assert.deepEqual(reset.request().postDataJSON().results, [])
      assert.equal(fresh.occurrence, recorded.occurrence + 1)
      assert.equal(fresh.can_reset, false)
      assert.equal(result(fresh, key), undefined)
      assert.ok(fresh.history.some(row => row.id === failed.id && row.occurrence === recorded.occurrence &&
        row.reset_at && row.status === 'failed' && row.custom_label === label && row.note === note))
      assert.equal(await field('reset').isEnabled(), false)
      const savedText = await history(key).innerText()
      assert.ok(savedText.includes(label) && savedText.includes(note))
      await field('checklist').selectOption('summer')
      await expectStatus('ac_check', 'unchecked')
      assert.equal(await history(key).count(), 0)
      await showAccount()
    } else {
      // The recommendation remains a separate service action, even while the
      // inspection records a problem on the very same vehicle.
      assert.deepEqual(writes, [inspection(1)])
      await activate(page.getByRole('button', { name: vehicleHealth.markDone + ': Expense 98', exact: true }))
      const dialog = page.getByRole('dialog')
      const [logged] = await Promise.all([
        page.waitForResponse(server.origin + '/api/vehicles/1/health/actions/complete'),
        activate(dialog.getByRole('button', { name: vehicleHealth.markDoneConfirm, exact: true })),
      ])
      assert.equal(logged.status(), 201)
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(result(await get(inspection(1)), key), failed)
      assert.deepEqual(await get(account), legacy)
      await selectCar(second)
      await edit(tires, 'passed')
      assert.equal((await api.post('/api/vehicles/' + second + '/archive', { headers })).status(), 200)
      await submit(second, 409)
    }
    assert.deepEqual(errors, [])
    console.log('PASS', tag, { en: 'lost reply, two same-name cars and reset', ro: 'removed-only custom result reset and history',
      es: 'offline, Mark Done and archive' }[lang])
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
