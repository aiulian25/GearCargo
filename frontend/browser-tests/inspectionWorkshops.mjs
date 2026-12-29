/* global caches, document, navigator, URL */
// F04_WORKSHOP_ONLY=1 scripts/benchmark-browser.sh
import assert from 'node:assert/strict'
import { translations } from '../src/i18n/translations.js'

const appointments = '/api/appointments'
const ledger = '/api/vehicles/1/expenses-summary'
const route = '/vehicles/1/appointments'
const plan = 'a[data-workshop="plan"]'
const disclosure = 'button[data-workshop="history"]'
const byTask = appointments + '/by-task'
const related = id => `[data-workshop-visit="${id}"]`
const button = (area, name) => area.getByRole('button', { name, exact: true })

// B01 fixes the euro at £0.80. Record the originals before the visit and
// compare the whole ledger after linking, including currency and counts.
async function prepareInvoices(api, headers, read) {
  const before = await read(api, ledger)
  async function invoice(kind, type, currency, amount) {
    const response = await api.post('/api/' + kind + 's', {
      headers, data: { vehicle_id: 1, date: '2026-06-15', [kind + '_type']: type, currency, amount },
    })
    assert.equal(response.status(), 201)
    return (await response.json()).entry
  }
  const service = await invoice('service', 'inspection', 'GBP', 53.25)
  const repair = await invoice('repair', 'brakes', 'EUR', 120)
  const file = await api.get('/__b03/receipt', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal(file.status(), 200)
  const upload = await api.post('/api/attachments', { headers, multipart: {
    file: { name: 'workshop.png', mimeType: 'image/png', buffer: await file.body() },
    vehicle_id: '1', entry_id: String(repair.id), category: 'invoice',
  } })
  assert.equal(upload.status(), 201)
  const receipt = (await upload.json()).attachment
  assert.equal(receipt.entry_id, repair.id)
  const recorded = await read(api, ledger)
  assert.equal(recorded.display_currency, 'GBP')
  assert.equal(recorded.entry_counts.total, before.entry_counts.total + 2)
  assert.equal(Math.round((recorded.recorded_total - before.recorded_total) * 100), 5325 + 9600)
  return { service, repair, receipt, recorded }
}

export async function verifyWorkshops({
  page, api, server, headers, lang, item, history, create, path, editor, read, activate, capture,
}) {
  const { common, appointments: labels, serviceTypes, repairTypes, taskWorkshop } = translations[lang]
  const { service, repair, receipt, recorded } = await prepareInvoices(api, headers, read)
  const titles = { service: serviceTypes.inspection, repair: repairTypes.brakes }
  const second = await api.post('/api/todos', { headers, data: {
    vehicle_id: 1, title: 'Check the spare wheel', due_date: '2026-06-01',
  } })
  assert.equal(second.status(), 201)
  const other = (await second.json()).todo
  const submit = async (control, target, status = 200) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === server.origin + target && r.request().method() === 'POST'),
      activate(control),
    ])
    assert.equal(response.status(), status)
    assert.ok(await response.request().headerValue('Idempotency-Key'))
    return response.json()
  }
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
  const form = page.getByRole('form')
  const todo = id => read(api, '/api/todos/' + id)
  const expenseReads = () => server.traffic.rows.filter(r => r.method === 'GET' && ['/api/services', '/api/repairs'].includes(r.path)).length

  // The task is beyond the due feed horizon, but is the exact work requested.
  await editor('date').fill('2030-04-15')
  const created = await submit(editor('save'), create, 201)
  const first = await todo(created.todo_id)
  await item.locator(plan).waitFor()
  assert.equal(server.traffic.rows.filter(r => r.path === byTask).length, 0)
  if (lang === 'en') {
    server.traffic.beforeReply = row => {
      if (row.path === byTask) {
        server.traffic.beforeReply = null
        throw new Error('Lose the first history response')
      }
    }
    await activate(item.locator(disclosure))
    await item.locator('[data-workshop="error"][role="alert"]').waitFor()
    assert.equal(await item.locator('[data-workshop="empty"]').count(), 0)
    await activate(item.locator('[data-workshop="retry"]'))
  } else await activate(item.locator(disclosure))
  await item.locator('[data-workshop="empty"]').waitFor()

  async function requestVisit(area, work, title, { withOther = false, offline = false } = {}) {
    const link = area.locator(plan)
    assert.equal(await link.getAttribute('href'), route + '?todo=' + work.id)
    const before = expenseReads()
    await activate(link)
    await form.waitFor()
    assert.equal(expenseReads(), before)
    assert.ok(await form.locator('#visit-title').evaluate(node => document.activeElement === node))
    assert.equal(await form.locator('#visit-title').inputValue(), work.title)
    assert.equal(await form.getByLabel(labels.task + ' 1', { exact: true }).inputValue(), work.title)
    assert.ok(await form.getByLabel(labels.prepared + ': ' + work.title, { exact: true }).isDisabled())
    await form.locator('#visit-title').fill(title)
    await form.locator('#visit-time_zone').fill('Europe/London')
    await form.locator('#visit-start_local').fill('2027-06-15T09:30')
    await form.locator('#visit-end_local').fill('2027-06-15T17:00')
    if (withOther) {
      assert.equal(await button(form, first.title).count(), 0)
      await activate(button(form, other.title))
    }
    await fits()
    // Once the draft has loaded, the existing queue can save the request.
    // On reconnect the selected task must survive and the visit must stay unconfirmed.
    const start = server.traffic.rows.length
    if (offline) {
      server.traffic.offline = true
      await page.context().setOffline(true)
      await page.waitForFunction(() => !navigator.onLine)
    }
    let visit = await submit(button(form, common.save), appointments, offline ? 202 : 201)
    await form.waitFor({ state: 'detached' })
    if (offline) {
      assert.equal(visit.code, 'OFFLINE_QUEUED')
      server.traffic.offline = false
      await page.context().setOffline(false)
      await page.getByRole('heading', { name: title, exact: true }).waitFor()
      const writes = server.traffic.rows.slice(start).filter(r => r.method === 'POST' && r.path === appointments)
      assert.deepEqual(writes.map(r => r.status), [201])
      const saved = await read(api, appointments + '?vehicle_id=1')
      const matches = saved.appointments.filter(v => v.title === title)
      assert.equal(matches.length, 1)
      visit = matches[0]
    }
    assert.equal(visit.vehicle_id, 1)
    assert.equal(visit.status, 'requested')
    assert.deepEqual(visit.tasks.map(t => t.todo_id), withOther ? [first.id, other.id] : [work.id])
    assert.ok(visit.tasks.every(t => !t.done))
    return visit
  }

  const article = visit => page.getByRole('article').filter({ has: page.getByRole('heading', { name: visit.title, exact: true }) })
  async function transition(visit, action) {
    await activate(button(article(visit), labels[action]))
    const result = await submit(button(page.getByRole('dialog'), common.confirm), `${appointments}/${visit.id}/${action}`)
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    return result
  }
  async function finish(visit, work, paid) {
    await transition(visit, 'confirm')
    await transition(visit, 'dropoff')
    const before = expenseReads()
    await activate(button(article(visit), labels.complete))
    await form.getByLabel(labels.no_cost, { exact: true }).waitFor()
    assert.equal(expenseReads(), before + 2)
    assert.equal(await form.locator('input:checked').count(), 0)
    assert.ok(await button(form, labels.complete).isDisabled())
    const select = control => activate(control, 'Space')
    for (const entry of [service, repair]) {
      const option = form.getByRole('checkbox', { name: new RegExp('^' + titles[entry.type] + ' · ') })
      if (paid) await select(option)
      else assert.equal(await option.count(), 0)
    }
    if (!paid) await select(form.getByLabel(labels.no_cost, { exact: true }))
    await select(form.getByLabel(work.title, { exact: true }))
    await fits()
    await capture(paid ? 'select-invoices' : 'no-expense')
    const result = await submit(button(form, labels.complete), `${appointments}/${visit.id}/complete`)
    await form.waitFor({ state: 'detached' })
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.tasks.filter(t => t.done).map(t => t.todo_id), [work.id])
    assert.deepEqual(result.expenses.map(e => e.entry_id), paid ? [service.id, repair.id] : [])
    for (const entry of result.expenses) {
      const link = article(visit).locator(`a[href="/vehicles/1/${entry.type}/add?edit=${entry.entry_id}"]`)
      assert.ok((await link.innerText()).includes(titles[entry.type]))
    }
    assert.equal((await todo(work.id)).completed, true)
    assert.deepEqual(await read(api, ledger), recorded)
  }

  async function followUp(area, taskId, ids) {
    const reads = () => server.traffic.rows.filter(r => r.path === byTask).length
    const before = reads()
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === byTask),
      activate(area.locator(disclosure)),
    ])
    const query = new URL(response.url()).searchParams
    assert.equal(query.get('vehicle_id'), '1')
    assert.equal(query.get('todo_id'), String(taskId))
    assert.equal(response.status(), 200)
    for (const id of ids) await area.locator(related(id)).waitFor()
    assert.equal(await area.locator('[data-workshop-visit]').count(), ids.length)
    assert.equal(reads(), before + 1)
    assert.equal(await page.evaluate(async url => !!(await caches.match(url)), response.url()), false)
    await fits()
  }

  const paid = await requestVisit(item, first, 'Wheel inspection', { withOther: true })
  await finish(paid, first, true)
  assert.equal((await todo(other.id)).completed, false)
  const editOther = () => page.goto('/vehicles/1/todo/add?edit=' + other.id)
  await editOther()
  await followUp(page, other.id, [paid.id])
  assert.equal(await page.locator(related(paid.id)).getAttribute('data-task-done'), 'false')
  assert.ok((await page.locator(related(paid.id)).innerText()).includes(taskWorkshop.unresolved))
  const cancelled = await requestVisit(page, other, 'Cancelled visit', { offline: lang === 'es' })
  assert.equal((await transition(cancelled, 'cancel')).status, 'cancelled')
  assert.equal((await todo(other.id)).completed, false)
  assert.deepEqual(await read(api, ledger), recorded)
  await editOther()
  const free = await requestVisit(page, other, 'Warranty visit')
  await finish(free, other, false)
  await editOther()
  await followUp(page, other.id, [paid.id, cancelled.id, free.id])
  assert.ok((await page.locator(related(free.id)).innerText()).includes(taskWorkshop.noExpenses))
  for (const visit of [cancelled, free]) {
    const row = page.locator(related(visit.id))
    assert.ok((await row.innerText()).includes(visit.id === free.id ? labels.completed : labels.cancelled))
    assert.equal(await row.getAttribute('data-task-done'), String(visit.id === free.id))
    assert.equal(await row.locator('a[href*="?edit="],a[href*="?open="]').count(), 0)
  }
  await activate(page.locator(related(paid.id)).locator(`a[href="${route}?visit=${paid.id}"]`))
  await article(paid).waitFor()
  await page.waitForFunction(title => document.activeElement.closest('article')?.innerText.includes(title), paid.title)

  await page.goto('/checklists')
  await page.locator('#inspection-vehicle').selectOption('1')
  await item.locator('[data-inspection-task="completed"]').waitFor()
  assert.equal((await read(api, path)).items.find(i => i.id === created.result_id).status, 'failed')
  if (lang === 'es') {
    await activate(page.locator('#inspection-reset'))
    await activate(page.locator('#inspection-confirm'))
    await history.locator('[data-inspection-task="completed"]').waitFor()
  }
  const follow = lang === 'es' ? history : item
  assert.equal(await follow.locator(plan).count(), 0)
  await followUp(follow, first.id, [paid.id])
  const row = follow.locator(related(paid.id))
  assert.equal(await row.getAttribute('data-task-done'), 'true')
  assert.ok((await row.innerText()).includes(taskWorkshop.resolved))
  assert.ok((await row.innerText()).includes('workshop.png'))
  for (const entry of [service, repair]) {
    const link = row.locator(`a[href="/vehicles/1/${entry.type}/add?edit=${entry.id}"]`)
    const text = await link.innerText()
    assert.ok(text.includes(titles[entry.type]))
    assert.match(text, entry.currency === 'GBP' ? /£|GBP/ : /€|EUR/)
    assert.ok(text.replace(',', '.').includes(entry.amount.toFixed(2)))
  }
  await row.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await capture('completed-visit')
  await activate(row.locator(`a[href="/vehicles/1/search?open=${receipt.id}"]`))
  await page.waitForFunction(id => [...document.images].some(image =>
    image.src.endsWith(`/api/attachments/${id}/view`) && image.alt === 'workshop.png' && image.naturalWidth === 680), receipt.id)
  await capture('receipt')
}
