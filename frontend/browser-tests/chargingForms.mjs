/* eslint-disable no-undef */
import assert from 'node:assert/strict'
import { join } from 'node:path'

// Called with the authenticated disposable expense fixture after legacy review.
export async function chargingForms({ page, go, output }) {
  await page.setViewportSize({ width: 390, height: 844 })
  page.setDefaultTimeout(6000)
  const field = name => page.locator('form [name="' + name + '"]')
  const button = name => page.getByRole('button', { name, exact: true })
  const row = site => page.getByRole('list', { name: 'Charging' }).getByRole('listitem').filter({ hasText: site })
  const list = '/vehicles/1/expenses?year=2024&tab=charging'
  const save = async method => {
    const response = page.waitForResponse(r => r.request().method() === method && /\/vehicles\/1\/charging(\/\d+)?$/.test(r.url()))
    await button('Save').click()
    const result = await response
    assert.equal(result.ok(), true, await result.text())
    return (await result.json()).entry
  }
  const check = async name => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.doesNotMatch(await page.locator('form').innerText(), /gallon|litre|full tank|tank capacity/i)
    assert.equal(await field('energy_kwh').getAttribute('inputmode'), 'decimal')
    await page.screenshot({ path: join(output, name + '.png'), fullPage: true })
  }
  await page.evaluate(async () => {
    const { api, mutationOptions } = window.gc020
    const car = (await api.get('/vehicles/1?view=header')).data
    await api.put('/vehicles/1', { fuel_type: 'plugin_hybrid' }, mutationOptions(car))
  })
  await go(list)
  await page.getByRole('link', { name: 'Add charge', exact: true }).click()
  await field('site_name').fill('Garage wallbox')
  await field('date').fill('2024-02-20')
  await field('currency').fill('GBP')
  await field('energy_kwh').fill('20,000')
  await field('tariff_per_kwh').fill('0,25')
  await field('fixed_fee').fill('1.50')
  await field('charger_type').selectOption('ac')
  await field('odometer').fill('12500')
  await button('Save as home tariff').click()
  await page.getByText('Home tariff saved.').waitFor()
  assert.equal(await page.locator('output').innerText(), '£6.50')
  await check('charge-home')
  const home = await save('POST')
  assert.equal(home.amount, '6.50')
  assert.equal(home.odometer, 12500)
  assert.equal(home.charger_type, 'ac')
  await row('Garage wallbox').getByText('£6.50').waitFor()
  await go('/fuel/add?vehicle=1')
  await page.getByRole('radio', { name: 'Electricity' }).check()
  assert.equal(await field('tariff_per_kwh').inputValue(), '0.250000')
  await field('tariff_per_kwh').fill('0.45')
  await button('Save as home tariff').click()
  await page.getByText('Home tariff saved.').waitFor()
  await field('location_type').selectOption('public')
  assert.equal(await field('tariff_per_kwh').inputValue(), '')
  await field('site_name').fill('Free public charger')
  await field('date').fill('2024-02-21')
  await field('charger_type').selectOption('dc')
  await field('energy_kwh').fill('14.125')
  await field('billed_total').fill('0')
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'proof.png', mimeType: 'image/png', buffer: await page.locator('output').screenshot(),
  })
  await check('charge-public')
  await page.context().setOffline(true)
  await page.getByText(/Reconnect to save/).waitFor()
  assert.equal(await button('Save').isDisabled(), true)
  await page.context().setOffline(false)
  const free = await save('POST')
  assert.equal(free.attachments.length, 1)
  assert.equal(free.amount, '0.00')
  assert.equal(free.energy_kwh, '14.125')
  assert.equal(free.charger_type, 'dc')

  for (const [site, location] of [['Garage wallbox', 'home'], ['Free public charger', 'public']]) {
    await row(site).getByRole('link', { name: 'Edit' }).click()
    assert.equal(await field('location_type').inputValue(), location)
    if (location === 'home') {
      assert.equal(await field('tariff_per_kwh').inputValue(), '0.250000')
      await field('fixed_fee').fill('2,50')
    } else {
      await page.getByRole('link', { name: 'proof.png' }).waitFor()
      await field('energy_kwh').fill('15')
    }
    await field('site_name').fill(site + ' edited')
    await check('edit-' + location)
    const changed = await save('PUT')
    assert.equal(changed.amount, location === 'home' ? '7.50' : '0.00')
    await row(site + ' edited').getByRole('button', { name: 'Delete' }).click()
    const dialog = page.getByRole('dialog')
    if (location === 'public') assert.equal(await dialog.getByRole('checkbox').isChecked(), false)
    const deletion = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().endsWith('/charging/' + changed.id))
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    assert.equal((await deletion).ok(), true)
    await row(site).waitFor({ state: 'detached' })
  }
  const document = await page.evaluate(async id => (await window.gc020.api.get('/attachments/' + id)).data, free.attachments[0].id)
  assert.equal(document.entry_id, null)

  // Open the EV shortcut using just the keyboard, then check the same
  // compact controls in both translated layouts.
  const electric = await page.evaluate(async () => {
    const { api, mutationOptions } = window.gc020
    return (await api.post('/vehicles', { name: 'Battery EV', fuel_type: 'electric' }, mutationOptions())).data.vehicle.id
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await go('/fuel/add')
  await page.locator('#vehicle_id').selectOption(String(electric))
  await field('date').waitFor()
  assert.equal(await page.getByRole('radio').count(), 0)
  assert.equal(await field('tariff_per_kwh').inputValue(), '0.450000')
  await field('site_name').focus()
  await page.keyboard.press('Tab')
  assert.equal(await field('charger_type').evaluate(el => el.matches(':focus-visible')), true)
  await check('charge-ev-desktop')
  await page.setViewportSize({ width: 360, height: 800 })
  for (const language of ['ro', 'es', 'en']) {
    await page.evaluate(lang => window.gc020.language(lang), language)
    await page.waitForFunction(lang => document.documentElement.lang === lang, language)
    assert.equal(await field('currency').inputValue(), 'GBP')
    await check('charge-ev-' + language)
  }
}
