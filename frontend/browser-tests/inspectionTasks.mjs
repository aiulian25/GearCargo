/* global caches, console, document, navigator, URL */
// F04_TASKS_ONLY=1 scripts/benchmark-browser.sh
// F04_TASK_OPTIONS_ONLY=1 scripts/benchmark-browser.sh
// F04_WORKSHOP_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'
import { assertChecklistReads } from './performanceJourneys.mjs'
import { serve } from './performanceServer.mjs'
import { verifyTaskOptions } from './taskOptions.mjs'
import { verifyWorkshops } from './inspectionWorkshops.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
const withOptions = env.F04_TASK_OPTIONS_ONLY === '1'
const withWorkshop = env.F04_WORKSHOP_ONLY === '1'
assert.ok(withWorkshop || withOptions || env.F04_TASKS_ONLY === '1')
assert.equal(env.GC_GARAGE_PROFILE, 'small')
const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

const winter = '/api/checklists/winter'
const path = winter + '/inspections/1'
const create = path + '/task'
const todos = '/api/todos?vehicle_id=1'
const task = state => '[data-inspection-task="' + state + '"]'
const result = (view, key) => view.items.find(row => row.item_id === key)
const field = (tab, key) => tab.locator('#inspection-' + key)
const entry = (tab, key) => tab.locator('[data-inspection-item="' + key + '"]')

async function read(api, url) {
  const response = await api.get(url)
  assert.equal(response.status(), 200)
  return response.json()
}

async function prepare(api, lang) {
  const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal((await reset.json()).profile, 'small')
  const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
  assert.equal(login.status(), 200)
  const headers = { 'X-CSRF-Token': (await read(api, '/api/auth/csrf-token')).csrf_token }
  assert.equal((await api.put('/api/auth/me', { headers, data: { language: lang } })).status(), 200)
  let key = 'winter_tires'
  if (lang === 'ro') {
    const custom = await api.post(winter + '/custom-items', { headers, data: { label: 'Verifică lanțurile' } })
    assert.equal(custom.status(), 200)
    key = (await custom.json()).item.id
  }
  const note = { en: 'Uneven tread', ro: 'Lipsește o verigă', es: 'Desgaste irregular' }[lang]
  const blank = await read(api, path)
  assert.ok(blank.items.every(item => item.status === 'unchecked'))
  const { occurrence, season_year, vehicle_revision } = blank
  const response = await api.post(path, { headers, data: {
    vehicle_revision, occurrence, season_year, item_id: key, result_revision: null, status: 'failed', note,
  } })
  assert.equal(response.status(), 200)
  const saved = result(await read(api, path), key)
  assert.equal(saved.status, 'failed')
  assert.equal(saved.note, note)
  assert.equal((await read(api, todos)).total, 0)
  return { key, saved, headers }
}

async function visit(lang, mobile) {
  const tag = lang + (mobile ? '-touch' : '-keyboard')
  const { inspections, seasonalChecklists } = translations[lang]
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
    const { key, saved, headers } = await prepare(api, lang)
    const title = saved.custom_label || seasonalChecklists.items[key]
    server.traffic.rows.length = 0
    const errors = [], writes = [], reads = []
    const activate = async (control, key = 'Enter') => {
      await control.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
      if (mobile) return control.tap()
      await control.focus()
      assert.ok(await control.evaluate(node => node === document.activeElement && node.matches(':focus-visible')))
      await control.press(key)
    }
    const open = async () => {
      const tab = await context.newPage()
      tab.setDefaultTimeout(10000)
      tab.on('pageerror', error => errors.push(error.name))
      tab.on('request', req => {
        const { pathname } = new URL(req.url())
        if (req.method() === 'GET') reads.push(pathname)
        else if (pathname.startsWith('/api/')) writes.push(pathname)
      })
      await tab.goto('/checklists')
      await tab.waitForFunction(lang => document.documentElement.lang === lang, lang)
      await tab.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
      await field(tab, 'vehicle').waitFor()
      if (!page) assert.equal(assertChecklistReads(reads, server.traffic.rows), 2)
      const [response] = await Promise.all([
        tab.waitForResponse(server.origin + path),
        field(tab, 'vehicle').selectOption('1'),
      ])
      const view = await response.json()
      assert.equal(view.task_version, env.F04_PREVIOUS_API === '1' ? undefined : 1)
      if (withOptions) assert.equal(view.task_options_version, env.F04_PREVIOUS_TASK_API === '1' ? undefined : 1)
      assert.deepEqual(result(view, key), saved)
      await entry(tab, key).locator('button[data-status="failed"]').waitFor()
      return tab
    }
    page = await open()
    const item = entry(page, key)
    const history = page.locator('[data-history-item="' + key + '"]')
    const editor = name => field(page, 'task-' + name)
    assert.ok((await item.innerText()).includes(saved.note))
    if (env.F04_PREVIOUS_API === '1') {
      assert.equal(await page.locator('[data-inspection-task]').count(), 0)
      await activate(item.locator('button[data-status]'))
      assert.equal(await field(page, 'note').inputValue(), saved.note)
      assert.deepEqual(writes, [])
      assert.deepEqual(errors, [])
      console.log('PASS', tag, 'previous API still displays and edits the finding')
      return
    }
    assert.equal(saved.task, null)
    assert.equal(await page.locator(task('create')).count(), 1)
    const offer = item.locator(task('create'))
    assert.equal(await offer.innerText(), inspections.taskOffer)
    const review = async () => {
      await activate(offer)
      await editor('title').waitFor()
      assert.equal(await editor('title').inputValue(), title)
      assert.ok((await item.locator('legend').innerText()).includes('Car 01'))
      assert.ok(await editor('title').evaluate(node => document.activeElement === node))
      assert.equal(await editor('description').inputValue(), saved.note)
      assert.equal(await editor('priority').inputValue(), 'medium')
      const today = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'))
      assert.equal(await editor('date').inputValue(), today)
      assert.equal(await editor('save').innerText(), inspections.taskCreate)
      assert.equal(await editor('cancel').innerText(), inspections.taskDecline)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    }
    await review()
    if (withWorkshop) {
      await verifyWorkshops({ page, api, server, headers, lang, item, history, create, path, editor, read, activate, capture })
      assert.deepEqual(errors, [])
      console.log('PASS', tag, 'selected work, service and repair, receipt, cancellation and no expense')
      return
    }
    if (withOptions) {
      await verifyTaskOptions({
        page, api, server, headers, lang, item, history, create, path, key, editor, read, activate, capture,
      })
      assert.deepEqual(errors, [])
      console.log('PASS', tag, env.F04_PREVIOUS_TASK_API === '1' ? 'previous task API' : 'task estimates and reminders')
      return
    }
    await editor('description').fill('Discard this draft')
    await activate(editor('cancel'))
    await editor('title').waitFor({ state: 'hidden' })
    assert.deepEqual(writes, [])
    assert.deepEqual(result(await read(api, path), key), saved)
    assert.equal((await read(api, todos)).total, 0)
    await review()
    await capture('draft')
    const inputs = { title: title + ' (1)', description: saved.note + ' (1)', priority: 'high', due_date: '2030-01-19' }
    await editor('title').fill(inputs.title)
    await editor('description').fill(inputs.description)
    await editor('priority').selectOption(inputs.priority)
    await editor('date').fill(inputs.due_date)
    const submit = async tab => {
      const [response] = await Promise.all([tab.waitForResponse(server.origin + create), activate(field(tab, 'task-save'))])
      const request = response.request()
      assert.equal(request.method(), 'POST')
      assert.equal(await request.headerValue('X-GearCargo-Mutation-Version'), '1')
      const operation = await request.headerValue('Idempotency-Key')
      assert.ok(operation)
      const payload = request.postDataJSON()
      assert.equal(payload.result_id, saved.id)
      assert.equal(payload.result_revision, saved.revision)
      if (response.status() === 502) return { operation, payload }
      assert.ok([201, 200].includes(response.status()))
      const receipt = await response.json()
      assert.equal(receipt.action, 'task')
      assert.equal(receipt.result_id, saved.id)
      assert.equal(receipt.created, response.status() === 201)
      await entry(tab, key).locator('a' + task('open')).waitFor()
      assert.equal(await field(tab, 'success').getAttribute('role'), 'status')
      assert.equal(await field(tab, 'success').innerText(), receipt.created ? inspections.taskCreated : inspections.taskExisting)
      return { receipt, operation, payload, replay: await response.headerValue('Idempotent-Replay') }
    }

    let receipt
    if (lang === 'en') {
      // Drop the first task response after the real transaction commits.
      let committed
      server.traffic.beforeReply = (row, status) => {
        if (row.path === create && row.method === 'POST') {
          committed = status
          server.traffic.beforeReply = null
          throw new Error('Dropped reply')
        }
      }
      const dropped = await submit(page)
      assert.equal(committed, 201)
      await field(page, 'error').waitFor()
      assert.equal(await field(page, 'error').getAttribute('role'), 'alert')
      assert.equal((await read(api, todos)).total, 1)
      const retried = await submit(page)
      assert.equal(retried.replay, 'true')
      assert.equal(retried.operation, dropped.operation)
      assert.deepEqual(retried.payload, dropped.payload)
      receipt = retried.receipt
    } else if (lang === 'ro') {
      // Two tabs read the same failed custom item and submit different drafts.
      const other = await open()
      await activate(entry(other, key).locator(task('create')))
      const attempts = await Promise.all([submit(page), submit(other)])
      assert.notEqual(attempts[0].operation, attempts[1].operation)
      assert.equal(attempts[0].receipt.todo_id, attempts[1].receipt.todo_id)
      assert.equal(attempts.filter(a => a.receipt.created).length, 1)
      const winner = attempts.find(a => a.receipt.created)
      receipt = winner.receipt
      for (const name of Object.keys(inputs)) inputs[name] = winner.payload[name]
      await other.close()
    } else {
      server.traffic.offline = true
      await context.setOffline(true)
      await page.waitForFunction(() => !navigator.onLine && !document.querySelector('#inspection-task-save:enabled'))
      assert.equal(await editor('description').inputValue(), inputs.description)
      assert.deepEqual(writes, [])
      server.traffic.offline = false
      await context.setOffline(false)
      await page.waitForFunction(() => navigator.onLine && document.querySelector('#inspection-task-save:enabled'))
      receipt = (await submit(page)).receipt
    }

    const id = receipt.todo_id
    const current = result(await read(api, path), key)
    assert.ok(id > 0)
    assert.equal(current.status, 'failed')
    assert.equal(current.note, saved.note)
    assert.equal(current.task.id, id)
    assert.equal(current.task.state, 'open')
    const tasks = await read(api, todos)
    assert.equal(tasks.total, 1)
    const [todo] = tasks.todos
    assert.equal(todo.id, id)
    assert.equal(todo.vehicle_id, 1)
    assert.equal(todo.completed, false)
    for (const [k, v] of Object.entries(inputs)) assert.equal(todo[k], v)
    assert.equal(await item.locator(task('create')).count(), 0)
    assert.equal(await page.evaluate(async p => !!(await caches.match(p, { ignoreSearch: true })), path), false)
    await capture('linked')

    const url = '/api/todos/' + id
    const editorUrl = '/vehicles/1/todo/add?edit=' + id
    const reopen = async link => {
      assert.equal(await link.getAttribute('href'), editorUrl)
      assert.equal(await link.innerText(), inspections.taskOpen)
      await activate(link)
      await page.waitForURL(server.origin + editorUrl)
      await page.locator('input#title').waitFor()
      for (const [name, value] of Object.entries(inputs)) {
        assert.equal(await page.locator('#' + name).inputValue(), value)
      }
    }
    if (lang === 'es') {
      await activate(field(page, 'reset'))
      await activate(field(page, 'confirm'))
      await history.locator('a' + task('open')).waitFor()
      assert.equal(await item.locator('[data-inspection-task]').count(), 0)
      assert.equal((await api.post(url + '/complete', { headers })).status(), 200)
      await field(page, 'vehicle').selectOption('')
      await field(page, 'vehicle').selectOption('1')
      const completed = history.locator('a' + task('completed'))
      await completed.waitFor()
      await reopen(completed)
      assert.equal((await read(api, url)).completed, true)
      assert.equal((await api.delete(url, { headers })).status(), 200)
      await page.goto('/checklists')
      await field(page, 'vehicle').selectOption('1')
      await history.locator(task('deleted')).waitFor()
      assert.equal(await history.locator(task('deleted')).innerText(), inspections.taskDeleted)
      const old = (await read(api, path)).history.find(row => row.id === saved.id)
      assert.equal(old.task.state, 'deleted')
      assert.equal(old.task.id, null)
      assert.equal(old.note, saved.note)
      assert.equal((await read(api, todos)).total, 0)
      assert.equal(await history.locator('a,button').count(), 0)
      // The next inspection offers work for the same item again.
      await activate(item.locator('button[data-status]'))
      await field(page, 'status').selectOption('failed')
      await activate(field(page, 'save'))
      await offer.waitFor()
      await activate(offer)
      await activate(editor('save'))
      await item.locator('a' + task('open')).waitFor()
      const next = await read(api, path)
      assert.equal(next.occurrence, old.occurrence + 1)
      assert.notEqual(result(next, key).id, old.id)
      assert.equal(result(next, key).task.state, 'open')
      assert.equal(next.history[0].task.state, 'deleted')
      assert.equal((await read(api, todos)).total, 1)
    } else {
      await reopen(item.locator('a' + task('open')))
      assert.equal((await read(api, todos)).total, 1)
      assert.deepEqual(writes, [create, create])
    }
    assert.deepEqual(errors, [])
    console.log('PASS', tag, { en: 'lost reply and reopening the linked task', ro: 'two tabs, one task for a custom item',
      es: 'offline, reset, completion, deletion and new inspection' }[lang])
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
