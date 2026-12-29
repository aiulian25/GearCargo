/* global document, navigator */
// F04-C extends the F04-B production journey after opening Plan maintenance.
import assert from 'node:assert/strict'
import { env } from 'node:process'
import { translations } from '../src/i18n/translations.js'

const options = ['estimate_amount', 'estimate_currency', 'reminder_enabled']
const ledger = '/api/vehicles/1/expenses-summary'
const add = '/vehicles/1/todo/add'

function checkOptions(record, amount, currency, enabled) {
  assert.equal(record.estimate_amount, amount)
  assert.equal(record.estimate_currency, currency)
  assert.equal(record.reminder_enabled, enabled)
  assert.ok(!Object.hasOwn(record, 'notification_state'))
}

export async function verifyTaskOptions({
  page, api, server, headers, lang, item, history, create, path, key, editor, read, activate, capture,
}) {
  const previous = env.F04_PREVIOUS_TASK_API === '1'
  const { common, taskOptions: labels } = translations[lang]
  const amount = { en: '12.50', ro: '0.00', es: null }[lang]
  const currency = amount === null ? null : 'GBP'
  const wantsReminder = lang !== 'ro'
  const initial = await read(api, ledger)
  assert.equal(initial.display_currency, 'GBP')
  assert.ok(initial.entry_counts.total > 0)

  const estimate = page.locator('#todo-estimate')
  const reminder = page.locator('#todo-reminder')
  const date = page.locator('#due_date')
  const save = page.getByRole('button', { name: common.save, exact: true })
  const verifyForm = async (input, checkbox, code) => {
    if (previous) {
      assert.equal(await input.count() + await checkbox.count(), 0)
      return
    }
    const label = field => field.evaluate(node => node.labels[0].innerText.trim())
    assert.ok((await label(input)).includes(labels.estimate))
    assert.ok((await label(input)).includes(code))
    assert.equal(await label(checkbox), labels.reminder)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
  }
  const verifyDisplay = async (row, paused = false) => {
    const price = row.locator('[data-task-estimate]')
    const alert = row.locator('[data-task-reminder]')
    if (amount === null) assert.equal(await price.count(), 0)
    else {
      const text = await price.innerText()
      assert.ok(text.includes(labels.estimate) && text.includes('GBP'))
      assert.ok(text.replace(',', '.').includes(amount))
    }
    if (wantsReminder) assert.equal(await alert.innerText(), paused ? labels.reminderPaused : labels.reminderPending)
    else assert.equal(await alert.count(), 0)
  }
  const submit = async (control, url, method) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === server.origin + url && r.request().method() === method),
      activate(control),
    ])
    const request = response.request()
    if (previous) assert.ok(options.every(field => !Object.hasOwn(request.postDataJSON(), field)))
    assert.ok(await request.headerValue('Idempotency-Key'))
    return response
  }

  await verifyForm(editor('estimate'), editor('reminder'), 'GBP')
  if (!previous) {
    // On a narrow screen the preceding row can sit under the sticky app bar
    // even when the browser considers the textarea inside the viewport.
    await editor('priority').focus()
    await editor('priority').evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }))
    await page.keyboard.press('Shift+Tab')
    await page.waitForFunction(() => {
      const node = document.activeElement
      const { x, y, width, height } = node.getBoundingClientRect()
      return node.id === 'inspection-task-description' && node.matches(':focus-visible') &&
        document.elementFromPoint(x + width / 2, y + height / 2) === node
    })
    assert.equal(await editor('estimate').inputValue(), '')
    assert.ok(!await editor('reminder').isChecked())
    await editor('estimate').fill('-1')
    assert.ok(await editor('save').isDisabled())
    await editor('estimate').fill(amount === null ? '' : lang === 'ro' ? '0' : '12.50')
    if (wantsReminder) await activate(editor('reminder'), 'Space')
    await capture('options')
    if (lang === 'en') {
      server.traffic.beforeReply = (row, status) => {
        if (row.path === create && status === 201) {
          server.traffic.beforeReply = null
          throw new Error('Lose the first reply after commit')
        }
      }
      const lost = await submit(editor('save'), create, 'POST')
      assert.equal(lost.status(), 502)
      await page.locator('#inspection-error[role=alert]').waitFor()
      assert.equal(await editor('estimate').inputValue(), amount)
      assert.ok(await editor('reminder').isChecked())
    }
  }
  const created = await submit(editor('save'), create, 'POST')
  assert.equal(created.status(), 201)
  if (!previous && lang === 'en') assert.equal(await created.headerValue('Idempotent-Replay'), 'true')
  const { todo_id: id } = await created.json()
  const url = '/api/todos/' + id
  const link = item.locator('a[data-inspection-task="open"]')
  await link.waitFor()
  assert.equal((await read(api, '/api/todos?vehicle_id=1')).total, 1)
  assert.deepEqual(await read(api, ledger), initial)
  if (!previous) {
    checkOptions((await read(api, path)).items.find(r => r.item_id === key).task, amount, currency, wantsReminder)
    checkOptions(await read(api, url), amount, currency, wantsReminder)
    await verifyDisplay(item)
    await capture('linked-options')
  }
  await activate(link)
  await page.locator('#title').waitFor()
  await verifyForm(estimate, reminder, 'GBP')
  if (!previous) {
    assert.equal(await estimate.inputValue(), amount ?? '')
    assert.equal(await reminder.isChecked(), wantsReminder)
  }
  await date.fill('2030-02-15')
  assert.equal((await submit(save, url, 'PUT')).status(), 200)
  await page.waitForURL(server.origin + '/vehicles/1')
  const moved = await read(api, url)
  assert.equal(moved.due_date, '2030-02-15')
  if (previous) {
    await page.goto(add)
    await page.locator('#title').waitFor()
    await verifyForm(estimate, reminder, 'GBP')
    return
  }
  checkOptions(moved, amount, currency, wantsReminder)
  assert.deepEqual(await read(api, ledger), initial)

  // Check both the task list and historical finding under a different account currency.
  const change = await api.put('/api/auth/me', { headers, data: { currency: 'EUR' } })
  assert.equal(change.status(), 200)
  assert.equal((await change.json()).user.currency, 'EUR')
  const converted = await read(api, ledger)
  assert.equal(converted.display_currency, 'EUR')
  await page.goto('/vehicles/1/expenses?tab=todo')
  const row = page.locator('tbody tr').filter({ hasText: moved.title })
  await row.waitFor()
  await verifyDisplay(row)
  assert.equal((await api.post(url + '/complete', { headers })).status(), 200)
  await page.goto('/checklists')
  await page.locator('#inspection-vehicle').selectOption('1')
  await item.locator('a[data-inspection-task="completed"]').waitFor()
  await verifyDisplay(item, true)
  await activate(page.locator('#inspection-reset'))
  await activate(page.locator('#inspection-confirm'))
  await history.locator('a[data-inspection-task="completed"]').waitFor()
  await verifyDisplay(history, true)
  assert.equal((await api.post(url + '/incomplete', { headers })).status(), 200)
  await page.goto(add + '?edit=' + id)
  await page.locator('#title').waitFor()
  await verifyForm(estimate, reminder, currency ?? 'EUR')
  assert.equal(await estimate.inputValue(), amount ?? '')
  assert.equal(await reminder.isChecked(), wantsReminder)
  await date.fill('')
  assert.ok(await reminder.isDisabled() && !await reminder.isChecked())
  if (lang === 'en') {
    // A regular task edit uses the existing offline queue. A disconnected
    // cancellation must preserve both the opt-out and original currency.
    const start = server.traffic.rows.length
    server.traffic.offline = true
    await page.context().setOffline(true)
    await page.waitForFunction(() => !navigator.onLine)
    const queued = await submit(save, url, 'PUT')
    assert.equal(queued.status(), 202)
    assert.equal(await queued.headerValue('X-GearCargo-Queued'), '1')
    checkOptions(queued.request().postDataJSON(), amount, currency, false)
    await page.waitForURL(server.origin + '/vehicles/1')
    assert.ok(!server.traffic.rows.slice(start).some(row => row.method === 'PUT'))
    server.traffic.offline = false
    await page.context().setOffline(false)
    await page.waitForFunction(() => navigator.onLine)
    const replay = () => server.traffic.rows.slice(start).filter(row => row.method === 'PUT' && row.path === url)
    for (let i = 0; i < 100 && !replay()[0]?.status; i++) await page.waitForTimeout(100)
    assert.deepEqual(replay().map(row => row.status), [200])
  } else {
    assert.equal((await submit(save, url, 'PUT')).status(), 200)
    await page.waitForURL(server.origin + '/vehicles/1')
  }
  const cleared = await read(api, url)
  assert.equal(cleared.due_date, null)
  checkOptions(cleared, amount, currency, false)

  // A new recurring task uses the current currency. Its successor inherits
  // the estimate and its own date. Neither task contributes to spending.
  await page.goto(add)
  await page.locator('#title').fill('Recurring task')
  await verifyForm(estimate, reminder, 'EUR')
  assert.ok(await reminder.isDisabled() && !await reminder.isChecked())
  await estimate.fill('35.123')
  assert.ok(await save.isDisabled())
  await estimate.fill(lang === 'en' ? '35.95' : '35,95')
  await date.fill('2030-02-20')
  await activate(reminder, 'Space')
  await page.locator('#repeat').selectOption('monthly')
  const response = await submit(save, '/api/todos', 'POST')
  assert.equal(response.status(), 201)
  const { todo } = await response.json()
  checkOptions(todo, '35.95', 'EUR', true)
  await page.waitForURL(server.origin + '/vehicles/1')
  const completed = await api.post('/api/todos/' + todo.id + '/complete', { headers })
  assert.equal(completed.status(), 200)
  const { next_todo: next } = await completed.json()
  assert.equal(next.due_date, '2030-03-20')
  checkOptions(next, '35.95', 'EUR', true)
  assert.equal((await api.delete('/api/todos/' + next.id, { headers })).status(), 200)
  assert.equal((await read(api, '/api/todos?status=pending')).total, 1)
  assert.deepEqual(await read(api, ledger), converted)
}
