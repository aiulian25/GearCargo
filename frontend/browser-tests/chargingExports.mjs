/* global window, document, innerWidth */
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function chargingExports({ page, go, output, requests }) {
  const id = await page.evaluate(async () => {
    const { api, mutationOptions } = window.gc020
    const post = async (path, body) => (await api.post(path, body, mutationOptions())).data
    const id = (await post('/vehicles', { name: 'April EV', fuel_type: 'electric', distance_unit: 'km' })).vehicle.id
    for (const [date, energy_kwh, billed_total] of [['2025-04-30', '20', '6.20'], ['2024-03-12', '9', '0']]) {
      await post('/vehicles/' + id + '/charging', {
        date, energy_kwh, billed_total, currency: 'GBP', location_type: 'public', energy_basis: 'metered',
        measurement_point: 'charger', fixed_fee: '1.50', tariff_per_kwh: '0.25',
      })
    }
    return id
  })
  const checkWidth = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const start = requests.length
  await go('/vehicles/' + id + '/charts?year=2025')
  const chart = page.getByTestId('charging-chart')
  await chart.filter({ hasText: '20.000 kWh' }).waitFor()
  assert.equal(requests.slice(start).filter(r => r.path.includes('expenses-summary')).length, 1)
  for (const lang of ['ro', 'es', 'en']) {
    await page.evaluate(lang => window.gc020.language(lang), lang)
    await page.waitForFunction(lang => document.documentElement.lang === lang, lang)
    const decimal = lang === 'en' ? '.' : ','
    for (const value of ['20.000 kWh', '6.20 GBP', '1.50 GBP']) {
      await chart.filter({ hasText: value.replace('.', decimal) }).waitFor()
    }
    await checkWidth()
  }
  await chart.screenshot({ path: join(output, 'charging-chart-phone.png') })
  await page.getByLabel('Select Year').selectOption('2024')
  await chart.filter({ hasText: '9.000 kWh' }).waitFor()
  assert.match(await chart.innerText(), /0\.00 GBP/)
  assert.doesNotMatch(await chart.innerText(), /20\.000 kWh/)
  await page.setViewportSize({ width: 1280, height: 900 })
  await chart.screenshot({ path: join(output, 'charging-chart-desktop.png') })

  const button = name => page.getByRole('button', { name })
  const download = async (name, path) => {
    const [file] = await Promise.all([page.waitForEvent('download'), button(name).press('Enter')])
    await file.saveAs(path)
  }
  await go('/settings')
  await button(/^PDF Reports/).press('Enter')
  for (const [field, value] of [['vehicle', String(id)], ['period', 'custom'], ['year', '2025'], ['month', '4']]) {
    await page.locator('#report-' + field).selectOption(value)
  }
  await button('Preview Report Info').press('Enter')
  const summary = page.getByTestId('report-charging-summary')
  await summary.filter({ hasText: '20.000 kWh' }).waitFor()
  assert.match(await summary.innerText(), /6\.20 GBP/)
  assert.match(await summary.innerText(), /1\.50 GBP/)
  await download('Download PDF Report', join(output, 'charge.pdf'))
  await page.setViewportSize({ width: 360, height: 800 })
  await summary.screenshot({ path: join(output, 'charging-report-phone.png') })
  await checkWidth()
  await page.locator('#report-month').selectOption('3')
  await summary.waitFor({ state: 'detached' })

  await button(/^Data & Backup/).press('Enter')
  await page.getByRole('group', { name: 'Data type' }).getByRole('button', { name: 'Charging', exact: true }).press('Enter')
  const path = join(output, 'charging.csv')
  await download('Export CSV', path)
  const csv = await readFile(path, 'utf8')
  for (const value of ['energy_kwh', 'billed_total', '20.000', '1.50', '6.20', 'GBP']) assert.ok(csv.includes(value))
  const preview = page.waitForResponse(r => r.url().includes('/api/backup/import/csv'))
  await page.locator('input[accept=".csv"]').setInputFiles(path)
  const data = (await (await preview).json()).preview
  assert.equal(data.new_records, 0)
  assert.equal(data.error_count, 0)
  assert.equal(data.conflicts, 0)
  await page.getByText('CSV · Charging', { exact: true }).waitFor()
  const review = page.locator('[aria-labelledby="import-review-title"]')
  await review.getByRole('button', { name: 'Cancel' }).press('Enter')
  await page.locator('input[accept=".csv"]').setInputFiles({
    name: 'ambiguous.csv', mimeType: 'text/csv',
    buffer: Buffer.from('vehicle_id,date,liters,energy_kwh\n' + id + ',2025-04-30,3,20\n'),
  })
  await review.getByText(/Check the receipt and use separate files/).waitFor()
  await checkWidth()
  await review.getByRole('button', { name: 'Cancel' }).press('Enter')
}
