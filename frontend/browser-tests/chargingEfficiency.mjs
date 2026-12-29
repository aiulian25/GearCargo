/* global window, document, innerWidth, URL */
import assert from 'node:assert/strict'
import { join } from 'node:path'

// Keep all readings independent of the long history and legacy review fixture.
async function seedVehicles(page) {
  return page.evaluate(async () => {
    const { api, mutationOptions } = window.gc020
    const post = async (path, body) => (await api.post(path, body, mutationOptions())).data
    const car = async (name, fuel_type, distance_unit = 'km') =>
      (await post('/vehicles', { name, fuel_type, distance_unit })).vehicle.id
    const charge = (id, values) => post('/vehicles/' + id + '/charging', {
      location_type: 'home', currency: 'GBP', energy_basis: 'metered', measurement_point: 'charger',
      history_complete: true, ...values,
    })
    const opening = { date: '2024-01-31', odometer: 1000, end_charge_percent: '80', energy_kwh: '7', billed_total: '3.10' }
    const ev = await car('Ordered top-ups', 'electric')
    await charge(ev, opening)
    await charge(ev, { date: '2024-02-01', session_order: 1, energy_kwh: '10', billed_total: '2.00' })

    const miles = await car('Mile readings', 'electric', 'miles')
    await charge(miles, opening)
    await charge(miles, { date: '2024-02-01', odometer: 1100, end_charge_percent: '80', energy_kwh: '20', billed_total: '5' })

    const hybrid = await car('Independent counters', 'plugin_hybrid')
    await charge(hybrid, { ...opening, electric_odometer: 100 })
    await charge(hybrid, { date: '2024-02-01', odometer: 1200, end_charge_percent: '80', energy_kwh: '12',
      billed_total: '3', site_name: 'Hybrid closing charge' })
    for (const [date, odometer] of [['2024-01-31', 1000], ['2024-02-01', 1200]]) {
      await post('/fuel', { vehicle_id: hybrid, date, odometer, full_tank: true, fuel_type: 'petrol',
        currency: 'GBP', liters: 6, total_price: 9 })
    }
    return { ev, miles, hybrid }
  })
}

export async function chargingEfficiency({ page, go, output, requests }) {
  const { ev, miles, hybrid } = await seedVehicles(page)
  const panel = page.getByTestId('charging-comparison')
  const field = name => page.locator('form [name="' + name + '"]')
  const summary = page.locator('form details#charge-evidence > summary')
  const expenses = id => go('/vehicles/' + id + '/expenses?year=2024&tab=charging')
  const save = async method => {
    const response = page.waitForResponse(r => r.request().method() === method && /\/charging(\/\d+)?$/.test(r.url()))
    await page.getByRole('button', { name: 'Save', exact: true }).press('Enter')
    const result = await response
    assert.equal(result.ok(), true, await result.text())
    return (await result.json()).entry
  }
  const check = async (...labels) => {
    const text = (await panel.innerText()).replace(/\s+/g, ' ')
    for (const label of labels) assert.ok(text.includes(label), 'Expected ' + label + ' in ' + text)
    return text
  }
  const unavailable = async () => assert.doesNotMatch(await check('Unavailable'), /\d\s*kWh\/100|£[\d.]+\/(electric )?(km|mi)\b/)

  await page.setViewportSize({ width: 1280, height: 900 })
  await expenses(ev)
  await page.getByRole('region', { name: 'Charging comparison' }).waitFor()
  await unavailable()
  await page.getByRole('link', { name: 'Add charge', exact: true }).press('Enter')
  await field('date').fill('2024-02-01')
  await field('location_type').selectOption('public')
  await field('energy_kwh').fill('20')
  await field('measurement_point').selectOption('charger')
  await field('odometer').fill('1200')
  await field('billed_total').fill('6.20')
  assert.equal(await field('end_charge_percent').isVisible(), false)
  await summary.press('Enter')
  await field('end_charge_percent').fill('80,00')
  await field('session_order').fill('2')
  await field('history_complete').selectOption('true')
  assert.equal(await field('electric_odometer').count(), 0)
  const closing = await save('POST')
  assert.equal(closing.end_charge_percent, '80.00')
  assert.equal(closing.session_order, 2)
  assert.equal(closing.history_complete, true)
  // Home price includes January's bill. Only February's £8.20 and 30 kWh
  // belong to the interval after the opening reading.
  await check('15.00 kWh/100 km', '24.14 kWh/100 mi', '200 km', '£0.0410/km', '£0.3000/kWh', '£0.3100/kWh')
  await panel.screenshot({ path: join(output, 'charging-efficiency-desktop.png') })

  await page.setViewportSize({ width: 360, height: 800 })
  const labels = new Set()
  for (const language of ['ro', 'es', 'en']) {
    await page.evaluate(lang => window.gc020.language(lang), language)
    await page.waitForFunction(lang => document.documentElement.lang === lang, language)
    const label = await panel.getAttribute('aria-label')
    assert.ok(label)
    labels.add(label)
    await check(language === 'en' ? '15.00 kWh/100 km' : '15,00 kWh/100 km')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await panel.screenshot({ path: join(output, 'charging-efficiency-' + language + '.png') })
  }
  assert.equal(labels.size, 3)

  // Selecting February drops the opening reading. Reuse the expense page's
  // filtered request, without fetching the whole charging history.
  const before = requests.length
  const records = page.waitForResponse(r => {
    const url = new URL(r.url())
    return url.pathname === '/api/vehicles/' + ev + '/expense-records' &&
      url.searchParams.get('category') === 'charging' && url.searchParams.get('month') === '2'
  })
  await page.getByRole('button', { name: /^February 2024: £/ }).press('Enter')
  const response = await records
  assert.ok((await response.json()).charging_comparison)
  await panel.filter({ hasText: '£0.2000/kWh' }).waitFor()
  await unavailable()
  await check('£0.2000/kWh', '£0.3100/kWh')
  assert.equal(requests.slice(before).filter(r => /\/(expense-records|charging)(\?|$)/.test(r.path)).length, 1)

  await expenses(miles)
  await panel.filter({ hasText: '20.00 kWh/100 mi' }).waitFor()
  await check('12.43 kWh/100 km', '20.00 kWh/100 mi')

  await expenses(hybrid)
  await panel.filter({ hasText: '3.00 L/100 km' }).waitFor()
  await unavailable()
  await page.getByRole('list', { name: 'Charging' }).getByRole('listitem')
    .filter({ hasText: 'Hybrid closing charge' }).getByRole('link', { name: 'Edit' }).press('Enter')
  await summary.waitFor()
  if (!(await field('electric_odometer').isVisible())) await summary.press('Enter')
  await field('electric_odometer').fill('180')
  assert.equal((await save('PUT')).electric_odometer, 180)
  await check('3.00 L/100 km', '15.00 kWh/100 electric km', '80 electric km', '£0.0375/electric km')
  await panel.getByText('Recorded fuel and metered electricity by month').press('Enter')
  const february = panel.getByRole('row', { name: /February/ })
  await february.getByRole('cell', { name: '6.00', exact: true }).waitFor()
  await february.getByRole('cell', { name: 'Charger output · 12' }).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await panel.screenshot({ path: join(output, 'charging-efficiency-hybrid.png') })
}
