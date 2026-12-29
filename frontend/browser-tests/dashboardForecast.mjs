/* global console, document, navigator */
// F02_FORECAST_ONLY=1 scripts/benchmark-browser.sh (add F02_SCREENSHOTS=1 for visual review)
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { env } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { URL } from 'node:url'
import { translations } from '../src/i18n/translations.js'
import { serve } from './performanceServer.mjs'

const { chromium } = await import(env.PLAYWRIGHT_MODULE || 'playwright')
assert.equal(env.F02_FORECAST_ONLY, '1')
const profile = env.GC_GARAGE_PROFILE
assert.ok(['small', 'large'].includes(profile))
const route = '/api/forecast'
const months = route + '?months=12'
const id = 'fleet_forecast'
const layout = visible => ({
  version: 1, pinned_actions: [], favourite_vehicle_id: null,
  widgets: ['fuel_prices', 'garage', 'due_soon', 'recent_transactions', id]
    .map(key => ({ id: key, visible: key === id && visible })),
})

// Real entries against the deterministic B03 clock and EUR-based rates.
// The original car also has £100/year of cover ending in June 2026.
async function seed(api, lang, scenario) {
  const reset = await api.post('/__b03/reset', { headers: { 'X-B03-Fixture': 'disposable-browser-only' } })
  assert.equal((await reset.json()).profile, profile)
  const login = await api.post('/api/auth/login', { data: { email: 'garage@example.invalid', password: 'BrowserFixture123!' } })
  assert.equal(login.status(), 200)
  const csrf = await api.get('/api/auth/csrf-token')
  const headers = { 'X-CSRF-Token': (await csrf.json()).csrf_token }
  const initial = layout(scenario !== 'toggle')
  const saved = await api.put('/api/auth/me', { headers, data: { language: lang, dashboard_layout: initial } })
  assert.equal(saved.status(), 200)
  assert.deepEqual((await saved.json()).user.dashboard_layout, initial)
  if (profile === 'large') return // Use the ten existing policies and 10,000 one-off expenses.
  const add = async (path, data) => {
    const result = await api.post('/api/' + path, { headers, data })
    assert.equal(result.status(), 201, path)
    return result.json()
  }
  const recurring = { date: '2026-05-01', next_due_date: '2026-06-01', recurring: true, recurrence_type: 'monthly' }
  await add('taxes', { ...recurring, vehicle_id: 1, tax_type: 'road_tax', amount: 50, currency: 'EUR' })
  if (scenario === 'empty') {
    // No active cars remain, even though the archive still contains a recurring cost.
    assert.equal((await api.post('/api/vehicles/1/archive', { headers, data: {} })).status(), 200)
    return
  }
  const { vehicle } = await add('vehicles', { name: 'Van', monthly_budget: scenario === 'no-budget' ? null : 55 })
  await add('parking', { ...recurring, recurrence_type: 'quarterly', vehicle_id: vehicle.id,
    parking_type: 'permit', amount: 25, currency: 'USD' })
  await add('insurance', { vehicle_id: vehicle.id, provider: 'Fixture', payment_frequency: 'annual',
    start_date: '2026-06-01', end_date: '2027-05-31', premium: 120, currency: 'GBP' })
  if (scenario === 'partial') {
    await add('taxes', { ...recurring, recurrence_type: 'annual', next_due_date: '2026-09-01',
      vehicle_id: vehicle.id, tax_type: 'road_tax', amount: 100, currency: 'JPY' })
  }
}

const browser = await chromium.launch({
  executablePath: env.GC_CHROMIUM || chromium.executablePath(),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage'],
})

async function visit(scenario, mobile, lang) {
  const tag = [scenario, mobile ? 'phone' : 'keyboard', lang].join('-')
  const { common, dashboardLayout: labels, forecast, financial } = translations[lang]
  const locale = { en: 'en-GB', ro: 'ro-RO', es: 'es-ES' }[lang]
  const pounds = new Intl.NumberFormat(locale, { style: 'currency', currency: 'GBP' })
  const monthYear = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' })
  const formatted = value => value === null ? financial.unavailable : pounds.format(value)
  const server = await serve(env.GC_BUILD, env.GC_BACKEND_SOCKET, {})
  const errors = [], requests = []
  let context, page
  const capture = async name => {
    if (env.F02_SCREENSHOTS === '1' && env.GC_BROWSER_OUTPUT) {
      await page?.screenshot({ path: join(env.GC_BROWSER_OUTPUT, tag + '-' + name + '.png'), fullPage: true, scale: 'css' })
    }
  }
  try {
    context = await browser.newContext({ baseURL: server.origin, timezoneId: 'America/Los_Angeles', locale,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 })
    await seed(context.request, lang, scenario)
    const network = server.traffic.rows
    network.length = 0
    if (scenario === 'retry') {
      server.traffic.beforeReply = row => {
        if (row.path === route) {
          server.traffic.beforeReply = null
          throw new Error('One failed read')
        }
      }
    }
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', err => errors.push(err.name))
    page.on('request', req => {
      const { pathname, search } = new URL(req.url())
      if (pathname === route) requests.push(req.method() + ' ' + pathname + search)
    })
    const main = page.locator('main')
    const widget = main.locator('[data-dashboard-widget="' + id + '"]')
    const button = name => main.getByRole('button', { name, exact: true })
    const activate = async (el, key = 'Enter') => {
      await el.scrollIntoViewIfNeeded()
      if (mobile) return el.tap()
      await el.focus()
      assert.ok(await el.evaluate(node => document.activeElement === node))
      await el.press(key)
    }
    const toggle = async () => {
      await activate(button(labels.customise))
      const box = main.locator('[data-widget-id="' + id + '"]').getByRole('checkbox', { name: forecast.fleetTitle, exact: true })
      await activate(box, 'Space')
      await activate(button(labels.preview))
    }
    const check = async (count, outbound = count) => {
      await sleep(200)
      assert.deepEqual(errors, [])
      assert.deepEqual(requests, Array(count).fill('GET ' + months))
      assert.equal(network.filter(row => row.path === route).length, outbound)
      const unrelated = network.filter(row => /^\/(uploads|media)\/|^\/api\/(?!forecast$|app-version$|auth\/)/.test(row.path))
      assert.deepEqual(unrelated.map(row => row.path), [])
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
    }
    const total = widget.locator('[data-forecast-total]')
    const rows = widget.locator('[data-forecast-month]')
    const hasBudget = !['partial', 'no-budget', 'large'].includes(scenario)
    const partial = scenario === 'partial'

    await page.goto('/')
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    await button(labels.customise).waitFor()
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 })
    if (scenario === 'toggle') {
      await main.getByRole('heading', { name: labels.empty, exact: true }).waitFor()
      await check(0)
      await toggle()
      await widget.getByText(labels.afterSave, { exact: true }).waitFor()
      await check(0)
      await activate(button(common.save))
      await button(labels.customise).waitFor()
    }
    await widget.getByRole('heading', { name: forecast.fleetTitle, exact: true }).waitFor()
    if (scenario === 'empty') {
      await widget.getByText(forecast.empty, { exact: true }).waitFor()
      assert.equal(await total.count(), 0)
      assert.equal(await rows.count(), 0)
      await check(1)
      await capture('empty')
    } else {
      if (scenario === 'retry') {
        await widget.getByText(forecast.failed, { exact: true }).waitFor()
        assert.equal(await widget.getByText(forecast.empty).count(), 0)
        assert.equal(await total.count(), 0)
        await check(1)
        await activate(widget.getByRole('button', { name: common.retry }))
      }
      const reads = scenario === 'retry' ? 2 : 1
      await total.waitFor()
      const year = scenario === 'large' ? 208.25 : 648.33
      assert.equal(await total.textContent(), formatted(partial ? null : year))
      await check(reads)
      await capture('chart')
      await activate(widget.locator('summary'))
      await rows.first().waitFor()
      const table = await rows.evaluateAll(nodes => nodes.map(node => ({
        month: node.dataset.forecastMonth, label: node.querySelector('h3').textContent,
        ...Object.fromEntries(Array.from(node.querySelectorAll('[data-forecast-value]'),
          cell => [cell.dataset.forecastValue, cell.textContent])),
      })))
      const expected = Array.from({ length: 12 }, (_, i) => {
        const first = new Date(Date.UTC(2026, i + 5, 1))
        const month = first.toISOString().slice(0, 7)
        if (scenario === 'large') {
          // B01 expiry dates cover 25 policy-months, at £8.33 each.
          const policies = [10, 7, 3, 2, 1, 1, 1, 0, 0, 0, 0, 0][i]
          const cost = formatted(policies * 8.33)
          return { month, label: monthYear.format(first), tax: formatted(0), parking: formatted(0),
            insurance: cost, projected: cost }
        }
        const missing = partial && month === '2026-09'
        const parking = i % 3 === 0 ? 10 : 0
        const insurance = i === 0 ? 18.33 : 10
        return { month, label: monthYear.format(first), tax: formatted(missing ? null : 40), parking: formatted(parking),
          insurance: formatted(insurance), projected: formatted(missing ? null : 40 + parking + insurance) }
      })
      assert.deepEqual(table, expected)
      const text = await widget.textContent()
      assert.ok(text.includes(forecast.scope) && text.includes(forecast.excludes))
      assert.equal(text.includes(forecast.noBudget), scenario === 'no-budget' || scenario === 'large')
      assert.equal(text.includes(forecast.overBudget), hasBudget)
      // June, September, December and March exceed the £55 budget. A
      // single missing conversion must remove *all* chart comparisons.
      const chart = widget.locator('svg[role=img]')
      assert.equal(await chart.locator('rect title').filter({ hasText: forecast.overBudget }).count(), hasBudget ? 4 : 0)
      assert.equal(await chart.locator('line').count(), Number(hasBudget))
      if (hasBudget) {
        assert.ok((await chart.textContent()).includes(formatted(55)))
        assert.ok(text.includes(forecast.overBudget + ' · 4 / 12'))
      }
      assert.equal(text.includes(forecast.budgetLine), hasBudget)
      assert.equal(text.includes(financial.partial), partial)
      await check(reads)
      await capture('months')
      if (scenario === 'toggle') {
        await toggle()
        await widget.waitFor({ state: 'detached' })
        await check(reads)
        await activate(button(common.save))
        await button(labels.customise).waitFor()
        await main.getByRole('heading', { name: labels.empty, exact: true }).waitFor()
        await check(reads)
        await page.reload()
        await main.getByRole('heading', { name: labels.empty, exact: true }).waitFor()
        await check(reads)
        await toggle()
        await widget.getByText(labels.afterSave, { exact: true }).waitFor()
        await check(reads)
        await activate(button(common.save))
        await button(labels.customise).waitFor()
        await total.waitFor()
        await check(reads + 1)
        // The real service worker now has a private copy for this account.
        server.traffic.offline = true
        await context.setOffline(true)
        await page.reload({ waitUntil: 'commit' })
        const connection = await context.newCDPSession(page)
        await connection.send('Network.overrideNetworkState', {
          offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
        })
        await page.waitForFunction(() => !navigator.onLine)
        await widget.getByText(forecast.offline, { exact: true }).waitFor()
        assert.equal(await total.textContent(), formatted(648.33))
        await check(reads + 2, reads + 1)
        await capture('offline')
        await connection.detach()
        server.traffic.offline = false
        await context.setOffline(false)
        await page.waitForFunction(() => navigator.onLine)
        await activate(widget.getByRole('button', { name: common.retry }))
        await widget.getByText(forecast.offline, { exact: true }).waitFor({ state: 'detached' })
        await total.waitFor()
        assert.equal(await total.textContent(), formatted(648.33))
        await check(reads + 3, reads + 2)
      }
    }
    console.log('PASS', tag, 'fleet reads', requests.length, 'proxy', network.filter(r => r.path === route).length)
  } catch (error) {
    console.error('FAILED', tag, errors)
    await capture('failed')
    throw error
  } finally {
    try { await context?.close() } finally { await server.close() }
  }
}

try {
  for (const mobile of [false, true]) {
    if (profile === 'large') {
      await visit('large', mobile, 'en')
      continue
    }
    await visit('toggle', mobile, 'en')
    await visit('partial', mobile, 'ro')
    await visit('no-budget', mobile, 'es')
    await visit('empty', mobile, 'en')
    await visit('retry', mobile, 'en')
  }
} finally { await browser.close() }
