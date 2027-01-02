import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import VehicleCharts from '../pages/vehicles/VehicleCharts'
import VehicleHealth from '../pages/vehicles/VehicleHealth'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import ForecastChart from '../components/charts/ForecastChart'
import { forecastSummary } from '../utils/forecast'
import FinancialTotalsStatus from '../components/ui/FinancialTotalsStatus'
import { translations } from '../i18n/translations'
import { vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({
  default: { get: vi.fn() },
  vehicleApi: { getHeader: vi.fn(), getCostAnalytics: vi.fn(), getForecast: vi.fn(), getExpenseSummary: vi.fn(),
    getHealth: vi.fn(), getWarranties: vi.fn() },
}))
const state = vi.hoisted(() => ({ language: 'en' }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'USD' } }) }))
vi.mock('../contexts/LanguageContext', async () => {
  const { createCurrencyFormatter } = await import('../utils/currencyFormat')
  // A browser language/location currency must not relabel GBP server totals.
  const formatCurrency = createCurrencyFormatter({ language: 'en', currency: 'USD' })
  return {
    useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations[state.language]) || key }),
    useCurrency: () => ({ language: 'en', formatCurrency }),
  }
})
const year = new Date().getFullYear()
const summary = {
  display_currency: 'GBP', as_of: `${year}-03-31`, converted: true,
  totals: { fuel: 0, service: 0, repair: 0, tax: 0, parking: 0, consumable: 80, insurance: 20, grand_total: 100 },
  monthly: [{ month: `${year}-03`, total: 100 }], available_years: [year],
}
afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  state.language = 'en'
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Only consumables and insurance' } })
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: null })
  vehicleApi.getForecast.mockResolvedValue({ data: null })
})
function renderCharts() {
  return render(<MemoryRouter initialEntries={['/vehicles/1/charts']}><Routes>
    <Route path="/vehicles/:id/charts" element={<VehicleCharts />} />
  </Routes></MemoryRouter>)
}
it('keeps the new chart open when the previous vehicle header fails late', async () => {
  const first = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: { id: 2, make: 'Honda', model: 'Civic' } })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  render(<MemoryRouter initialEntries={['/vehicles/1/charts']}>
    <Link to="/vehicles/2/charts">Switch vehicle</Link>
    <Routes>
      <Route path="/vehicles/:id/charts" element={<VehicleCharts />} />
      <Route path="/vehicles" element={<p>Garage</p>} />
    </Routes>
  </MemoryRouter>)
  fireEvent.click(screen.getByText('Switch vehicle'))
  await screen.findByText('Honda Civic')
  await act(async () => first.reject(new Error('Previous vehicle unavailable')))
  expect(vehicleApi.getHeader.mock.calls).toEqual([['1'], ['2']])
  expect(screen.getByText('Honda Civic')).toBeTruthy()
})
it('renders all categories from server totals even without timeline detail rows', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  renderCharts()
  await waitFor(() => expect(vehicleApi.getExpenseSummary).toHaveBeenCalledWith('1', { year, charging_summary: 1 }))
  expect(await screen.findByText('Consumables')).toBeTruthy()
  expect(screen.getByText('Insurance (estimate)')).toBeTruthy()
  expect(screen.queryByText(translations.en.financial.charging)).toBeNull()
  expect(screen.getAllByText('£100.00').length).toBeGreaterThan(0)
  expect(screen.queryByText('US$100.00')).toBeNull()
})
function chargingSummary(charging, fuel = 0, unpriced = 0) {
  const total = fuel + charging
  const status = { cost_complete: !unpriced, unpriced_count: unpriced }
  return {
    ...summary, ...status, entry_counts: { charging: 1 },
    totals: { ...summary.totals, consumable: 0, insurance: 0, charging, fuel, grand_total: total },
    monthly: [{ month: `${year}-03`, total, ...status }],
  }
}
it.each(['en', 'ro', 'es'])('shows charging separately from fuel in the chart in %s', async language => {
  state.language = language
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: chargingSummary(6.2, 3.8) })
  const { container } = renderCharts()
  expect(await screen.findByText(translations[language].financial.charging)).toBeTruthy()
  expect(screen.getByText('£6.20')).toBeTruthy()
  expect(screen.getByText('(62.0%)')).toBeTruthy()
  expect(container.querySelector('circle[stroke="#14b8a6"]')).toBeTruthy()
})
it('keeps a free charging session visible in a zero-cost year', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: chargingSummary(0) })
  renderCharts()
  expect(await screen.findByText(translations.en.financial.charging)).toBeTruthy()
  expect(screen.getAllByText('£0.00').length).toBeGreaterThan(0)
  expect(screen.queryByText(translations.en.financial.costUnknown)).toBeNull()
})
it('shows a signed credit without net-based pie percentages', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: chargingSummary(-1.5, 6.5) })
  const { container } = renderCharts()
  expect(await screen.findByText('-£1.50')).toBeTruthy()
  expect(screen.getAllByText('£5.00').length).toBeGreaterThan(0)
  expect(container.querySelector('circle[stroke-dasharray]')).toBeNull()
  expect(screen.queryByText('(130.0%)')).toBeNull()
})
it('distinguishes unpriced sessions from free ones and withholds incomplete analytics', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: chargingSummary(0, 0, 1) })
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: {
    display_currency: 'GBP', converted: true, cost_complete: false, unpriced_count: 1,
    series: [{ month: `${year}-03`, cost: 0, cost_complete: false }],
    cost_per_distance_lifetime: 22,
    ownership: { purchase_price: 100, purchase_currency: 'GBP', total_with_purchase: 220 },
  } })
  renderCharts()
  expect(await screen.findByText(translations.en.financial.charging)).toBeTruthy()
  expect(screen.getAllByText(translations.en.financial.costUnknown)).toHaveLength(3)
  expect(screen.getAllByText(translations.en.financial.unpricedCharges)).toHaveLength(1)
  expect(screen.getAllByText(translations.en.financial.unavailable)).toHaveLength(2)
  expect(screen.queryByText('£220.00')).toBeNull()
  expect(screen.queryByText(/£22\.00/)).toBeNull()
})
it('shows an error rather than a zero-cost result when totals cannot load', async () => {
  vehicleApi.getExpenseSummary.mockRejectedValue(new Error('offline'))
  renderCharts()
  expect(await screen.findByText(translations.en.financial.loadFailed)).toBeTruthy()
  expect(screen.queryByText('£0.00')).toBeNull()
})
it('clearly labels partial FX totals and localizes the financial contract', () => {
  render(<FinancialTotalsStatus data={{ ...summary, converted: false, fx_applied: true }} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.financial.partial)
  for (const language of ['ro', 'es']) {
    expect(Object.keys(translations[language].financial).sort()).toEqual(Object.keys(translations.en.financial).sort())
  }
})
it('keeps same-currency totals quiet and makes no rate claims for older responses', () => {
  const { container, rerender } = render(<FinancialTotalsStatus data={{ ...summary, fx_applied: true, end_date: `${year}-12-31` }} />)
  expect(container.textContent).toBe('')
  rerender(<FinancialTotalsStatus data={{ ...summary, fx_applied: false, rate_status: 'not_needed' }} />)
  expect(container.textContent).toBe('')
})
it.each(['en', 'ro', 'es'])('distinguishes rate sources, exclusions and recovery in %s', language => {
  state.language = language
  const text = translations[language].financial
  const status = rate => <FinancialTotalsStatus data={{ rate_status: rate, converted: rate !== 'missing', fx_applied: true }} />
  const { rerender } = render(status('missing'))
  expect(screen.getByRole('status').textContent).toBe(`${text.partial} ${text.conversionEstimates}`)
  rerender(<FinancialTotalsStatus data={{ rate_status: 'missing', converted: false, fx_applied: false }} />)
  expect(screen.getByRole('status').textContent).toBe(text.partial)
  for (const rate of ['fallback', 'stale', 'fresh']) {
    rerender(status(rate))
    expect(screen.getByRole('status').textContent).toBe(text[`${rate}Rates`])
  }
  expect(new Set([text.freshRates, text.staleRates, text.fallbackRates]).size).toBe(3)
})
it('uses the saved snapshot retrieval time in the preferred zone only for saved rates', () => {
  const saved = { rate_status: 'stale', rates_as_of: '2026-01-05T23:30:00Z' }
  const view = data => <DateFormatProvider language="en" dateFormat="YYYY-MM-DD" timezone="Europe/Bucharest">
    <FinancialTotalsStatus data={data} alreadyShown={[{ ...saved, rates_as_of: '2026-01-04T23:30:00Z' }]} />
  </DateFormatProvider>
  const { rerender } = render(view(saved))
  expect(screen.getByRole('status').textContent).toContain('Rates retrieved on 2026-01-06, 01:30:00.')
  rerender(view({ ...saved, rate_status: 'fallback' }))
  expect(screen.getByRole('status').textContent).toBe(translations.en.financial.fallbackRates)
  rerender(view({ ...saved, rate_status: 'fresh', rates_as_of: 'invalid' }))
  expect(screen.getByRole('status').textContent).toBe(translations.en.financial.freshRates)
})
it('shares rate notices between charts but distinguishes missing forecast months from zero', async () => {
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: {
    rate_status: 'not_needed', display_currency: 'GBP', series: [{ month: '2026-01', cost: 50 }],
    ownership: { rate_status: 'fallback', purchase_price: 70, purchase_currency: 'USD', total_with_purchase: 100 },
  } })
  vehicleApi.getForecast.mockResolvedValue({ data: {
    rate_status: 'missing', converted: false, display_currency: 'GBP',
    buckets: [{ month: '2026-01', projected: null }, { month: '2026-02', projected: 25 }],
  } })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: { ...summary, rate_status: 'fallback' } })
  renderCharts()
  expect(await screen.findByText('Consumables')).toBeTruthy()
  expect(screen.getAllByText(translations.en.financial.fallbackRates)).toHaveLength(1)
  expect(screen.getByText(translations.en.financial.partial)).toBeTruthy()
  expect(screen.getByText(translations.en.financial.unavailable)).toBeTruthy()
  expect(screen.getByText('Jan — Unavailable')).toBeTruthy()
  expect(screen.queryByText('£25.00')).toBeNull()
})
const forecastMonths = Array.from({ length: 12 }, (_, i) => ({
  month: `2026-${String(i + 1).padStart(2, '0')}`,
  projected: 25, over_budget: true, breakdown: { tax: 20, parking: 3, insurance: 2 },
}))

async function vehicleForecast(changes) {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  vehicleApi.getForecast.mockResolvedValue({ data: {
    display_currency: 'GBP', converted: true, monthly_budget: 10, buckets: forecastMonths, ...changes,
  } })
  renderCharts()
  return screen.findByRole('img', { name: translations.en.forecast.title })
}

it('keeps the vehicle forecast, including a zero budget, in the returned currency', async () => {
  const chart = await vehicleForecast({ monthly_budget: 0 })
  expect(screen.getByText('£300.00')).toBeTruthy()
  expect(chart.querySelector('line')).toBeTruthy()
  expect(chart.querySelectorAll('rect[fill="#ef4444"]')).toHaveLength(12)
  expect(chart.querySelector('title').textContent).toBe('Jan: £25.00 — Over budget')
  expect(screen.getByText('Over budget · 12')).toBeTruthy()
})

it.each([
  ['missing exchange rate', { rate_status: 'missing' }],
  ['failed conversion', { converted: false }],
  ['unconverted amount', { unconverted: { EUR: 6 } }],
  ['incomplete month', { buckets: [{ ...forecastMonths[0], projected: null }, ...forecastMonths.slice(1)] }],
])('suppresses all vehicle budget comparisons for %s', async (_, changes) => {
  const chart = await vehicleForecast(changes)
  expect(chart.querySelector('line')).toBeNull()
  expect(chart.querySelector('rect[fill="#ef4444"]')).toBeNull()
  expect(screen.queryByText(/Over budget/)).toBeNull()
  expect(screen.queryByText(/Monthly budget/)).toBeNull()
  expect(screen.getByText(translations.en.financial.unavailable)).toBeTruthy()
})

it('keeps the other months visible and unflagged when one cost component is missing', () => {
  const first = { ...forecastMonths[0], breakdown: { tax: null, parking: 3, insurance: 2 } }
  const result = forecastSummary({ monthly_budget: 10, buckets: [first, ...forecastMonths.slice(1)] })
  expect(result).toMatchObject({ complete: false, total: null, budget: null, overCount: 0 })
  expect(result.buckets[0].projected).toBeNull()
  expect(result.buckets[1]).toMatchObject({ projected: 25, over_budget: false })
  expect(forecastMonths[1].over_budget).toBe(true)
})

it('draws all twelve bars without over-budget hints when no budget is set', () => {
  const data = forecastMonths.map(b => ({ ...b, projected: 0.1, breakdown: { tax: 0.1, parking: 0, insurance: 0 } }))
  const { buckets, total, budget, overCount } = forecastSummary({ monthly_budget: null, buckets: data })
  expect(total).toBe(1.2)
  expect(overCount).toBe(0)
  const label = 'Fleet estimates'
  render(<ForecastChart ariaLabel={label} buckets={buckets} budget={budget}
    monthShort={month => month} formatCurrency={price => price.toFixed(2)} t={key => key} />)
  const chart = screen.getByRole('img', { name: label })
  expect(chart.querySelector('line')).toBeNull()
  expect(chart.querySelectorAll('rect')).toHaveLength(12)
  expect(Array.from(chart.querySelectorAll('title'), el => el.textContent))
    .toEqual(data.map(b => `${b.month}: 0.10`))
})

it('does not present a fully excluded year as a year with no entries', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: {
    ...summary, rate_status: 'missing', converted: false, totals: { grand_total: 0 }, monthly: [],
  } })
  renderCharts()
  expect(await screen.findByText(translations.en.financial.partial)).toBeTruthy()
  expect(screen.getByText(/Total Expenses.*Unavailable/i)).toBeTruthy()
  expect(screen.queryByText(translations.en.charts.noDataForYearDesc)).toBeNull()
})
it('labels the health cost summary with the server currency and rate freshness', async () => {
  vehicleApi.getWarranties.mockResolvedValue({ data: { items: [] } })
  vehicleApi.getHealth.mockResolvedValue({ data: { cost_efficiency: {
    display_currency: 'GBP', rate_status: 'stale', total_costs: 140, cost_per_distance: 0.25,
  } } })
  render(<MemoryRouter initialEntries={['/vehicles/1/health']}><Routes>
    <Route path="/vehicles/:id/health" element={<VehicleHealth />} />
  </Routes></MemoryRouter>)
  expect(await screen.findByText(translations.en.financial.staleRates)).toBeTruthy()
  expect(screen.getByText('£0.25')).toBeTruthy()
  fireEvent.click(screen.getByText(translations.en.vehicleHealth.costEfficiency))
  expect(screen.getByText('£140.00')).toBeTruthy()
})
it('says that totals are loading until they arrive', () => {
  render(<FinancialTotalsStatus data={null} />)
  expect(screen.getByRole('status').textContent).toBe(translations.en.common.loading)
})

it('keeps free charging visible when only another category is missing a rate', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: { ...chargingSummary(0, 10), converted: false,
    cost_complete: false, charging_converted: true } })
  renderCharts()
  const label = await screen.findByText(translations.en.financial.charging)
  expect(label.parentElement.parentElement.textContent).toContain('£0.00')
  expect(screen.getByText(translations.en.financial.partial)).toBeTruthy()
})

// FIX-061: the vehicle forecast's monthly figure is the average of the months it projects.
it('averages the projected months, not the past ones', async () => {
  const { projectedMonthlyAverage } = await import('../utils/forecast')
  const months = count => Array.from({ length: count }, () => ({}))
  expect(projectedMonthlyAverage({ avg_monthly: 20, projected_next_12_total: 0, monthly: months(12) })).toBe(0)
  expect(projectedMonthlyAverage({ avg_monthly: 20, projected_next_12_total: 1260, monthly: months(12) })).toBe(105)
  expect(projectedMonthlyAverage({ avg_monthly: 20 })).toBe(20)
})

// FIX-074: emptiness follows the records counted, and Quick Stats never print an unknown cost as zero.
const zeroYear = (counts, totals = {}, coverage = {}) => ({
  ...summary, cost_complete: true, unpriced_count: 0, unpriced_fuel_count: 0, ...coverage,
  entry_counts: counts,
  totals: { fuel: 0, service: 0, repair: 0, tax: 0, parking: 0, consumable: 0, insurance: 0, grand_total: 0, ...totals },
  monthly: [],
})
const noExpensesText = () => translations.en.charts.noDataForYear.replace('{year}', String(year))

it.each([
  ['a credit cancelling a repair', { repair: 2, total: 2 }],
  ['one free fuel purchase', { fuel: 1, total: 1 }],
])('does not call a year with %s empty', async (_name, counts) => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: zeroYear(counts) })
  renderCharts()
  expect(await screen.findByText(translations.en.charts.quickStats)).toBeTruthy()
  expect(screen.queryByText(noExpensesText())).toBeNull()
})

it('calls a year with no records empty', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: zeroYear({ total: 0 }) })
  renderCharts()
  expect(await screen.findByText(noExpensesText())).toBeTruthy()
})

it('shows an unknown fuel cost as unknown in Quick Stats', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: zeroYear({ fuel: 1, total: 1 }, {},
    { cost_complete: false, unpriced_count: 1, unpriced_fuel_count: 1 }) })
  renderCharts()
  const fuelCard = (await screen.findByText(translations.en.charts.fuelCost)).closest('div').parentElement
  expect(fuelCard.querySelector('p').textContent).toBe(translations.en.financial.costUnknown)
})

// FIX-286: a projection made only of refunds is shown like any other; an all-zero one is not.
const refundMonths = forecastMonths.map(month => ({ ...month, projected: -90, over_budget: false, breakdown: { tax: -90, parking: 0, insurance: 0 } }))

it.each([
  ['refunds only', refundMonths, '-£1,080.00'],
  ['refunds and costs', [...refundMonths.slice(0, 6), ...forecastMonths.slice(6)], '-£390.00'],
])('shows a vehicle forecast of %s', async (_name, buckets, total) => {
  const chart = await vehicleForecast({ monthly_budget: null, buckets })
  expect(chart).toBeTruthy()
  expect(screen.getByText(total)).toBeTruthy()
})

it('shows no vehicle forecast when every month is zero', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  vehicleApi.getForecast.mockResolvedValue({ data: {
    display_currency: 'GBP', converted: true, monthly_budget: null,
    buckets: forecastMonths.map(month => ({ ...month, projected: 0, over_budget: false, breakdown: { tax: 0, parking: 0, insurance: 0 } })),
  } })
  renderCharts()
  await screen.findByText('Consumables')
  expect(screen.queryByRole('img', { name: translations.en.forecast.title })).toBeNull()
})

// FIX-287: one known month shows as a dated value, two make a chart, and the headline says it is lifetime.
const costPerDistance = (series, unit = 'km') => ({
  display_currency: 'GBP', converted: true, cost_complete: true, distance_unit: unit,
  cost_per_distance_lifetime: 0.75, series,
})
const chartsText = translations.en.charts

it.each([['km', 'km'], ['miles', 'miles']])('shows the only known month as a value and labels the lifetime figure (%s)', async (unit, short) => {
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: costPerDistance([
    { month: '2026-10', cost: 10, cost_per_distance: null }, { month: '2026-11', cost: 20, cost_per_distance: 0.5 },
  ], unit) })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  const { container } = renderCharts()
  const single = chartsText.costPerDistanceOneMonth.replace('{month}', 'Nov').replace('{value}', '£0.50').replace('{unit}', short)
  const shown = await screen.findByText(text => text.startsWith('Only Nov'))
  expect(shown.textContent).toBe(single)
  expect(screen.getByText(`/${short} ${chartsText.costPerDistanceLifetime}`)).toBeTruthy()
  expect(container.querySelector('svg[aria-label^="Cost per"]')).toBeNull()
})

it('draws a chart for two known months and says when there are none', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  vehicleApi.getCostAnalytics.mockResolvedValueOnce({ data: costPerDistance([
    { month: '2026-10', cost: 10, cost_per_distance: 0.4 }, { month: '2026-11', cost: 20, cost_per_distance: 0.5 },
  ]) })
  const first = renderCharts()
  await waitFor(() => expect(first.container.querySelector('svg[aria-label^="Cost per"]')).toBeTruthy())
  first.unmount()

  vehicleApi.getCostAnalytics.mockResolvedValueOnce({ data: costPerDistance([{ month: '2026-11', cost: 20, cost_per_distance: null }]) })
  renderCharts()
  expect(await screen.findByText(chartsText.costPerDistanceNoOdo)).toBeTruthy()
})

// FIX-199: the ownership panel follows the purchase, with or without running costs.
const ownershipOnly = (ownership, series = []) => ({
  display_currency: 'GBP', converted: true, cost_complete: true, distance_unit: 'km', series,
  ownership: ownership && { purchase_currency: 'GBP', purchase_date: '2026-11-01', months_owned: 1, ...ownership },
})

it.each([
  ['a priced purchase', { purchase_price: 100, total_with_purchase: 100, avg_monthly_ownership: 100 }, '£100.00'],
  ['a free purchase', { purchase_price: 0, total_with_purchase: 0 }, '£0.00'],
])('shows ownership for %s before any running cost', async (_name, ownership, amount) => {
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: ownershipOnly(ownership) })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  renderCharts()
  expect(await screen.findByText(translations.en.ownership.title)).toBeTruthy()
  expect(screen.getAllByText(amount).length).toBeGreaterThan(0)
})

it('shows an unconverted purchase as unavailable, and no panel without a purchase or costs', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  vehicleApi.getCostAnalytics.mockResolvedValueOnce({ data: { ...ownershipOnly({ purchase_price: 100, purchase_currency: 'JPY', total_with_purchase: null }), converted: false } })
  const first = renderCharts()
  expect(await screen.findByText(translations.en.ownership.title)).toBeTruthy()
  expect(screen.getAllByText(translations.en.financial.unavailable).length).toBeGreaterThan(0)
  first.unmount()

  vehicleApi.getCostAnalytics.mockResolvedValueOnce({ data: ownershipOnly(null) })
  renderCharts()
  await screen.findByText('Consumables')
  expect(screen.queryByText(translations.en.ownership.title)).toBeNull()
})

// FIX-088: the legacy `mi` spelling is labelled in miles on the charts too.
it('labels cost per distance in miles for a vehicle stored as mi', async () => {
  vehicleApi.getCostAnalytics.mockResolvedValue({ data: costPerDistance([
    { month: '2026-10', cost: 10, cost_per_distance: null }, { month: '2026-11', cost: 20, cost_per_distance: 0.5 },
  ], 'mi') })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  renderCharts()
  expect(await screen.findByText(`/miles ${chartsText.costPerDistanceLifetime}`)).toBeTruthy()
  expect(screen.queryByText(`/km ${chartsText.costPerDistanceLifetime}`)).toBeNull()
})
