/* eslint-disable no-undef */
// GC-020: Chromium + real pages/forms + disposable browser_expense_fixture API.
import assert from 'node:assert/strict'
import { chargingForms } from './chargingForms.mjs'
import { chargingEfficiency } from './chargingEfficiency.mjs'
import { chargingExports } from './chargingExports.mjs'
import http from 'node:http'
import { readFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
const root = resolve(process.env.GC_FRONTEND || '.')
const output = resolve(process.env.GC_BROWSER_OUTPUT || '/tmp/gearcargo-gc020/browser')
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const require = createRequire(join(root, 'package.json'))
await mkdir(output, { recursive: true })
await require('esbuild').build({ entryPoints: [join(root, 'browser-tests/expenseHarness.jsx')], bundle: true,
  outfile: join(output, 'harness.js'), format: 'esm', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}', 'import.meta.env.DEV': 'false' } })
const css = (await readdir(join(root, 'dist/assets'))).find(name => name.endsWith('.css'))
const requests = [], errors = [], results = []
let failDetails = false
const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/')) {
      requests.push({ method: req.method, path: req.url })
      if (failDetails && req.url.includes('/expense-records')) {
        res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"Fixture failure"}'); return
      }
      const proxy = http.request({ socketPath: process.env.GC_BACKEND_SOCKET, method: req.method,
        path: req.url, headers: req.headers }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res) })
      proxy.on('error', () => { res.statusCode = 502; res.end('Fixture unavailable') })
      req.pipe(proxy); return
    }
    res.setHeader('Cache-Control', 'no-store')
    if (req.url === '/harness.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(await readFile(join(output, 'harness.js'))); return }
    if (req.url === '/style.css') { res.setHeader('Content-Type', 'text/css'); res.end(await readFile(join(root, 'dist/assets', css))); return }
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>')
  } catch { res.statusCode = 404; res.end('Not found') }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ headless: true, executablePath: process.env.GC_CHROMIUM || undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/login')
  await page.waitForFunction(() => window.gc020 && !window.gc020.auth.isLoading)
  await page.evaluate(() => window.gc020.auth.login('queue-a@example.invalid', 'BrowserFixture123!'))
  await page.waitForFunction(() => window.gc020.auth.isAuthenticated)
  const go = async path => { await page.evaluate(path => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')) }, path) }
  const before = requests.length
  await go('/vehicles/1/expenses?year=2024')
  await page.getByText('Station 121', { exact: true }).waitFor()
  await page.getByText('Selected category, all pages: £1,210.00', { exact: true }).waitFor()
  assert.equal(requests.slice(before).filter(r => r.path.includes('/expense-records')).length, 1)
  assert.equal(requests.slice(before).filter(r => r.path.includes('/expenses-summary')).length, 1)
  await page.getByRole('button', { name: 'Next page', exact: true }).click()
  await page.getByText('Station 101', { exact: true }).waitFor()
  assert.match(page.url(), /page=2/)
  assert.equal(requests.slice(before).filter(r => r.path.includes('/expenses-summary')).length, 1)
  results.push('121 records: bounded requests, next page, unchanged complete totals')

  await page.getByRole('button', { name: /^January 2024: £/ }).click()
  await page.getByText('Station 121', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Next page', exact: true }).click()
  await page.getByText('Station 101', { exact: true }).waitFor()
  const returnUrl = page.url()
  const beforeEdit = requests.length
  await page.getByTitle('Edit', { exact: true }).first().click()
  await page.locator('textarea[name="notes"]').fill('GC-020 edit return')
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && /\/api\/fuel\/\d+$/.test(r.url())),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  assert.equal(saved.status(), 200)
  await page.getByText('Station 101', { exact: true }).waitFor()
  assert.equal(page.url(), returnUrl)
  assert.equal(requests.slice(beforeEdit).filter(r => r.method === 'GET' && /^\/api\/fuel\/\d+$/.test(r.path)).length, 1)
  await page.reload()
  await page.getByText('Station 101', { exact: true }).waitFor()
  assert.equal(page.url(), returnUrl)
  results.push('Actual fuel edit/save and reload preserve year/month/page filters')

  await go('/vehicles/1/charts?year=2024')
  await page.getByText('£1,386.00', { exact: true }).first().waitFor()
  const report = await page.evaluate(async () => (await window.gc020.api.post('/reports/preview',
    { vehicle_ids: [1], period: 'year', year: 2024 })).data)
  assert.equal(report.totals.grand_total, 1386)
  assert.equal(report.display_currency, 'GBP')
  assert.equal(report.rate_status, 'fresh')
  const rateNotice = page.getByRole('status').filter({ hasText: 'Converted amounts use recently saved exchange rates.' })
  assert.equal(await rateNotice.count(), 1)
  await page.getByRole('link', { name: 'View records' }).click()
  await page.getByText('Station 121', { exact: true }).waitFor()
  assert.match(page.url(), /year=2024/)
  await page.getByRole('button', { name: 'Insurance', exact: true }).click()
  await page.getByText('Estimate for selected period: £96.00', { exact: true }).waitFor()
  await page.getByText('€10.00', { exact: false }).first().waitFor()
  assert.equal(await rateNotice.count(), 1)
  results.push('Charts, paginated table and report reconcile with a single rate notice for EUR insurance')

  await go('/vehicles/2/expenses?year=2024')
  await page.getByRole('option', { name: '2020', exact: true }).waitFor({ state: 'attached' })
  await page.getByRole('combobox').selectOption('2020')
  await page.getByRole('button', { name: 'Insurance', exact: true }).click()
  await page.getByText('Estimate for selected period: £20.00', { exact: true }).waitFor()
  results.push('Insurance-only history exposes older years and converted totals')

  failDetails = true
  await go('/vehicles/1/expenses?year=2024&tab=consumable')
  await page.getByText('Records could not be loaded. They are not shown as an empty list.', { exact: false }).waitFor()
  assert.equal(await page.getByText('No entries found', { exact: true }).count(), 0)
  failDetails = false
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await page.getByText('Tyres', { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await rateNotice.waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.screenshot({ path: join(output, 'expenses-mobile.png'), fullPage: true })
  results.push('Failed detail request is visible and retry restores records on mobile')
  const billedId = await page.evaluate(async () => {
    const { api, mutationOptions } = window.gc020
    const create = async overrides => (await api.post('/vehicles/1/charging', {
      date: '2024-02-29', energy_kwh: '20', energy_basis: 'metered', location_type: 'public',
      currency: 'GBP', tariff_per_kwh: '0.25', fixed_fee: '1.50', ...overrides,
    }, mutationOptions())).data.entry.id
    await create({ site_name: 'City charger' })
    await create({ location_type: 'home', billed_total: '0' })
    await create({ tariff_per_kwh: null, site_name: 'Unknown cost' })
    return create({ billed_total: '6.20', site_name: 'Billed session' })
  })
  // The fixture wrote through the API outside the open page. Reopen for a fresh annual summary.
  await page.goto(origin + '/vehicles/1/expenses?year=2024')
  await page.getByRole('button', { name: 'Charging', exact: true }).press('Enter')
  const charges = page.getByRole('list', { name: 'Charging' })
  await charges.getByText('£6.20').waitFor()
  for (const label of ['£6.50', '£0.00', 'Cost unknown', '20 kWh Metered · Calculated']) {
    await charges.getByText(label, { exact: true }).waitFor()
  }
  await page.getByText('Selected category, all pages: £12.70').waitFor()
  const editPath = `/vehicles/1/charging/${billedId}/edit`
  assert.equal(await charges.getByRole('link', { name: 'Edit', exact: true }).count(), 4)
  assert.equal(await charges.getByRole('button', { name: 'Delete', exact: true }).count(), 4)
  const billed = charges.getByRole('listitem').filter({ hasText: '£6.20' })
  assert.equal(await billed.getByRole('link', { name: 'Edit' }).getAttribute('href'), editPath)
  assert.equal(await page.getByRole('link', { name: 'Add charge', exact: true }).getAttribute('href'),
    '/vehicles/1/fuel/add?energy=charging')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.screenshot({ path: join(output, 'charging-mobile.png'), fullPage: true })
  await go('/vehicles/1/timeline?type=charging&focus=' + billedId)
  await page.locator('#tx-' + billedId).getByText('£6.20').waitFor()
  await page.getByText('Cost unknown', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: 'Edit', exact: true }).count(), 4)
  assert.equal(await page.locator('#tx-' + billedId).getByRole('link', { name: 'Edit' }).getAttribute('href'), editPath)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: 'Filter' }).click()
  const filter = page.getByRole('button', { name: 'Charging', exact: true })
  assert.equal(await filter.getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'All', exact: true }).press('Enter')
  await page.getByText('£10.00').first().waitFor()
  await filter.press('Enter')
  await page.locator('#tx-' + billedId).getByText('£6.20').waitFor()
  assert.equal(await page.getByText('£10.00').count(), 0)
  await page.screenshot({ path: join(output, 'charging-timeline.png') })
  await go('/vehicles/1/charts?year=2024')
  await page.getByText('£1,398.70', { exact: true }).first().waitFor()
  await page.getByText('£12.70', { exact: true }).first().waitFor()
  const mixed = await page.evaluate(async () => (await window.gc020.api.post('/reports/preview',
    { vehicle_ids: [1], period: 'year', year: 2024 })).data)
  assert.equal(mixed.totals.grand_total, 1398.70)
  assert.equal(mixed.totals.charging, 12.70)
  assert.equal(mixed.unpriced_count, 1)
  results.push('Charging costs, keyboard filters, history actions and partial report agree across phone and desktop')
  // New fuel entries reject electricity in litres. Import an old record for review.
  const imported = await page.evaluate(async () => {
    const csv = 'vehicle_id,date,amount,currency,liters,price_per_liter,total_price,fuel_type,station,full_tank\n'
      + '1,2024-03-31,5.60,GBP,90.92,0.062,5.60,electric,Legacy station,true\n'
    const form = new FormData()
    form.append('type', 'fuel')
    form.append('file', new File([csv], 'legacy.csv', { type: 'text/csv' }))
    return (await window.gc020.backupApi.importCsv(form)).data
  })
  assert.equal(imported.error_count, 0)
  assert.equal(imported.created, 1)
  const reportTotal = () => page.evaluate(async () => (await window.gc020.api.post('/reports/preview',
    { vehicle_ids: [1], period: 'year', year: 2024 })).data.totals)
  const initial = await reportTotal()
  assert.equal(initial.grand_total, 1404.30)
  await go('/vehicles/1/expenses?year=2024&tab=fuel')
  await page.getByRole('link', { name: 'Review fuel type', exact: true }).press('Enter')
  const record = page.getByRole('article').filter({ hasText: 'Legacy station' })
  await record.getByText('90.92 L', { exact: true }).waitFor()
  await record.getByText('0.062 GBP/L', { exact: true }).waitFor()
  const act = async name => record.getByRole('button', { name, exact: true }).press('Enter')
  await act('Confirm electricity')
  assert.equal(await record.getByRole('spinbutton').inputValue(), '')
  await act('Cancel')
  assert.equal(requests.filter(r => r.path.includes('/electric-review/') && r.method === 'PUT').length, 0)
  assert.equal(await record.getByRole('button', { name: 'Confirm electricity' }).evaluate(el => el === document.activeElement), true)
  await page.setViewportSize({ width: 390, height: 844 })
  await act('Confirm electricity')
  await record.getByRole('spinbutton').fill('20')
  await record.locator('[name=energy_basis]').selectOption('metered')
  await record.locator('[name=location_type]').selectOption('unknown')
  await record.getByRole('checkbox').check()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.screenshot({ path: join(output, 'legacy-mobile.png'), fullPage: true })
  await act('Save review')
  await record.getByText('Confirmed as charging', { exact: true }).waitFor()
  const afterCharge = await reportTotal()
  assert.equal(afterCharge.grand_total, initial.grand_total)
  assert.equal(afterCharge.charging, 18.30)
  await page.reload()
  await act('Undo review')
  await act('Confirm')
  await record.getByText('Awaiting review', { exact: true }).waitFor()
  assert.deepEqual(await reportTotal(), initial)
  await page.setViewportSize({ width: 1280, height: 1100 })
  await act('Correct fuel type')
  await record.getByRole('spinbutton').fill('20')
  await record.locator('[name=volume_unit]').selectOption('us_gallons')
  await record.locator('[name=fuel_type]').selectOption('diesel')
  await record.locator('[name=full_tank]').selectOption('no')
  await record.getByRole('checkbox').check()
  await act('Save review')
  await record.getByText('Corrected fuel type', { exact: true }).waitFor()
  await record.locator('summary').click()
  await record.getByText(/20 US gal/).waitFor()
  await page.screenshot({ path: join(output, 'legacy-desktop.png'), fullPage: true })
  assert.deepEqual(await reportTotal(), initial)
  await page.getByRole('link', { name: 'All electric fuel records' }).click()
  await record.getByText('Corrected fuel type', { exact: true }).waitFor()
  results.push('Electric review keeps the bill through keyboard cancellation, kWh confirmation, undo and explicit US gallon correction')

  await chargingForms({ page, go, output })
  assert.deepEqual(await reportTotal(), initial)
  results.push('Phone charging create, tariff changes, public zero bill, attachment, offline guard, edits and deletions')

  await chargingEfficiency({ page, go, output, requests })
  assert.deepEqual(await reportTotal(), initial)
  results.push('Charging efficiency, period boundaries, prices and independent hybrid readings on desktop and phone')
  await chargingExports({ page, go, output, requests })
  results.push('Charging chart, single-month report and CSV export and reimport preview')
  assert.deepEqual(errors, [])
  await writeFile(join(output, 'results.json'), JSON.stringify({ results, errors, requests }, null, 2))
  console.log(results.join('\n'))
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
