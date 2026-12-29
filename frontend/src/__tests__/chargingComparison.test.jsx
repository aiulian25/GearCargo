import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { LanguageProvider } from '../contexts/LanguageContext'
import ChargingComparison from '../components/vehicles/ChargingComparison'
import { translations } from '../i18n/translations'

const meter = {
  measurement_point: 'charger', metered_kwh: '37.000', measured_kwh: '30.000',
  distance: 200, intervals: 1, kwh_per_100_km: '15.00', kwh_per_100_mi: '24.14',
  cost_per_km: '0.0000', cost_per_mi: '0.0000',
  home: { sessions: 2, matched: 1, cost_per_kwh: '0.2500' },
  public: { sessions: 1, matched: 0, cost_per_kwh: null },
}

function show(data, language = 'en') {
  localStorage.setItem('language', language)
  render(<LanguageProvider><ChargingComparison data={data} currency="GBP" /></LanguageProvider>)
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

it('leaves older server responses unchanged', () => {
  show(undefined)
  expect(screen.queryByRole('region')).toBeNull()
})

it.each(['en', 'ro', 'es'])('shows energy and prices with matched coverage in %s', async language => {
  const { chargingComparison: labels, financial } = translations[language]
  show({ distance_unit: 'km', meters: [meter] }, language)
  const region = await screen.findByRole('region', { name: labels.title })
  const decimal = language === 'en' ? '.' : ','
  expect(region.textContent).toContain(labels.delivery)
  expect(region.textContent).toContain('15' + decimal + '00 kWh/100 km')
  expect(region.textContent).toContain('24' + decimal + '14 kWh/100 mi')
  expect(region.textContent).toContain('0' + decimal + '0000')
  expect(region.textContent).toContain('0' + decimal + '2500')
  expect(region.textContent).toContain(labels.matched.replace('{matched}', 1).replace('{sessions}', 2))
  expect(screen.getAllByText(financial.unavailable)).toHaveLength(1)
  expect(region.textContent).not.toMatch(/NaN|undefined|chargingComparison\.|\{/)
})

it('keeps missing costs unavailable and distinguishes estimated from metered energy', () => {
  show({ distance_unit: 'km', rate_status: 'missing', estimated_count: 1, unknown_count: 1,
    estimated_kwh: '12.345', meters: [{ ...meter, cost_per_km: null, cost_per_mi: null }] })
  const text = screen.getByRole('region').textContent
  expect(text).toContain('15.00 kWh/100 km')
  expect(text).toContain('12.345 kWh')
  expect(text).toContain(translations.en.financial.partial)
  expect(text).not.toContain('£0.0000')
})

it('does not label mixed distance as electric and separates monthly meters from litres', () => {
  show({ distance_unit: 'miles', electric_only: true, liquid: { distance: 100, liters_per_100_km: '3.00' },
    meters: [{ ...meter, distance: null, cost_per_km: null, cost_per_mi: null }],
    monthly: [{ month: 1, liters: '4.00', metered_kwh: { supply: '7.100', charger: '3.000' } },
      { month: 2, liters: null, metered_kwh: {} }] })
  const region = screen.getByRole('region')
  expect(region.textContent).toContain('3.00 L/100 km · 100 mi')
  expect(region.textContent).not.toMatch(/100 electric mi|kWh\/100/)
  const rows = within(region).getAllByRole('row', { hidden: true })
  expect(rows[1].textContent).toContain('4.00')
  expect(rows[1].textContent).toContain('Supply meter · 7.1')
  expect(rows[1].textContent).toContain('Charger output · 3')
  expect(within(rows[2]).getAllByText('Unavailable')).toHaveLength(2)
})
