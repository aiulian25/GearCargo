import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import ChargingChart from '../components/charts/ChargingChart'

const month = {
  month: '2025-02', unpriced_count: 0, unpriced_fuel_count: 0, charging_converted: true,
  breakdown: { charging: 6.2 },
  charging_summary: {
    metered_kwh: { charger: '20.000', supply: '10.000', unknown: '1.002' },
    estimated_kwh: '4.003', unknown_energy_count: 1, fixed_fees: [{ amount: '1.50', currency: 'EUR' }],
  },
}
function show(monthly, lang = 'en') {
  localStorage.setItem('language', lang)
  return render(<LanguageProvider><ChargingChart year={2025} summary={{ display_currency: 'GBP', monthly }} /></LanguageProvider>)
}

afterEach(() => {
  cleanup()
  localStorage.removeItem('language')
})

it.each(['en', 'ro', 'es'])('separates kWh by evidence and keeps original fees apart from costs in %s', async lang => {
  show([month], lang)
  const t = translations[lang]
  const chart = await screen.findByRole('region', { name: t.chargingChart.title })
  for (const label of ['charger', 'supply', 'unknown']) expect(chart.textContent).toContain(t.chargingComparison[label])
  expect(chart.textContent).toContain(t.financial.estimated)
  expect(chart.textContent).toContain(t.chargingReport.unknownCount + ' · 1')
  for (const amount of ['20.000 kWh', '10.000 kWh', '1.002 kWh', '4.003 kWh', '1.50 EUR', '6.20 GBP']) {
    expect(chart.textContent).toContain(lang === 'en' ? amount : amount.replace('.', ','))
  }
})

it('uses one scale across months and hides the chart without charging data', () => {
  const { unmount } = show([{ month: '2025-01', breakdown: { charging: 12 } }])
  expect(screen.queryByTestId('charging-chart')).toBeNull()
  unmount()
  show([month, { ...month, month: '2025-03', charging_summary: {
    metered_kwh: { charger: '40' }, fixed_fees: [], unknown_energy_count: 0,
  } }])
  const widths = Array.from(screen.getByTestId('charging-chart').querySelectorAll('[aria-hidden] > div'), bar => bar.style.width)
  expect(widths.slice(0, 2)).toEqual(['50%', '25%'])
  expect(widths.at(-1)).toBe('100%')
})

it.each([
  [{ unpriced_count: 1 }, 0, 'Cost unknown'],
  [{ charging_converted: false }, 0, 'Unavailable'],
  [{ unpriced_count: 1, unpriced_fuel_count: 1 }, 0, '0.00 GBP'],
  [{ charging_converted: false }, 4, 'Known costs 4.00 GBP'],
])('distinguishes incomplete coverage %j from free sessions', (coverage, charging, expected) => {
  show([{ ...month, ...coverage, breakdown: { charging } }])
  expect(screen.getByText(expected)).toBeTruthy()
  if (expected !== '0.00 GBP') expect(screen.queryByText('0.00 GBP')).toBeNull()
})
