import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { LanguageProvider, AccountCurrencyScope } from '../contexts/LanguageContext'
import { useAuth } from '../contexts/AuthContext'
import { translations } from '../i18n/translations'
import Dashboard from '../pages/Dashboard'
import api from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: vi.fn() }))

const { forecast, financial, common } = translations.en
const path = '/forecast?months=12'
const total = () => document.querySelector('[data-forecast-total]')?.textContent
const row = month => document.querySelector(`[data-forecast-month="${month}"]`)
const chart = () => screen.getByRole('img', { name: forecast.fleetTitle })

// Same active fleet as backend/tests/test_forecast.py. Start in December
// to exercise the year boundary and use a different account display default.
function fleet() {
  const costs = [62, 50, 50, 62, 50, 50, 52, 40, 40, 52, 40, 40]
  return {
    display_currency: 'GBP', monthly_budget: 50, converted: true, rate_status: 'fresh', months: 12,
    buckets: costs.map((projected, i) => ({
      month: new Date(Date.UTC(2026, 11 + i)).toISOString().slice(0, 7), projected,
      breakdown: { tax: 40, parking: i % 3 === 0 ? 12 : 0, insurance: i < 6 ? 10 : 0 },
      over_budget: projected > 50,
    })),
  }
}

function account(id) {
  return { id, dashboard_layout: {
    version: 1, pinned_actions: [], favourite_vehicle_id: null,
    widgets: ['fleet_forecast', 'fuel_prices', 'garage', 'due_soon', 'recent_transactions'].map(key => ({
      id: key, visible: key === 'fleet_forecast',
    })),
  } }
}

async function open(response) {
  vi.spyOn(api, 'get').mockResolvedValue(response)
  const page = id => {
    useAuth.mockReturnValue({ user: account(id) })
    return (
      <StrictMode>
        <LanguageProvider>
          <AccountCurrencyScope currencyCode="USD">
            <DateFormatProvider language="en" timezone="America/Los_Angeles">
              <MemoryRouter><Dashboard /></MemoryRouter>
            </DateFormatProvider>
          </AccountCurrencyScope>
        </LanguageProvider>
      </StrictMode>
    )
  }
  const view = render(page(7))
  await screen.findByRole('heading', { name: forecast.fleetTitle })
  expect(api.get).toHaveBeenCalledExactlyOnceWith(path, { signal: expect.any(AbortSignal) })
  return id => act(async () => { view.rerender(page(id)) })
}

beforeEach(() => localStorage.setItem('language', 'en'))
afterEach(() => {
  cleanup()
  localStorage.removeItem('language')
  vi.restoreAllMocks()
})

it('shows all 12 projections in server currency and compares the correct months with the budget', async () => {
  await open({ data: fleet() })
  expect(total()).toBe('£588.00')
  expect(screen.getByText('December 2026 – November 2027')).toBeTruthy()
  expect(screen.getByText(forecast.overBudget + ' · 4 / 12')).toBeTruthy()
  expect(screen.getByText(financial.freshRates)).toBeTruthy()
  expect(chart().querySelectorAll('rect')).toHaveLength(12)
  fireEvent.click(screen.getByText(forecast.breakdown))
  for (const b of fleet().buckets) {
    const month = row(b.month)
    expect(month.textContent.includes(forecast.overBudget)).toBe(b.over_budget)
    for (const [key, value] of Object.entries({ ...b.breakdown, projected: b.projected })) {
      expect(month.querySelector(`[data-forecast-value="${key}"]`).textContent).toBe('£' + value.toFixed(2))
    }
  }
  expect(api.get).toHaveBeenCalledOnce()
})

it('keeps a known component visible when a rate is missing without comparing any month', async () => {
  const data = { ...fleet(), converted: false, rate_status: 'missing', unconverted: { JPY: 5000 } }
  data.buckets[0].breakdown.tax = null
  data.buckets[0].projected = null
  data.buckets[0].over_budget = null
  await open({ data })
  expect(total()).toBe(financial.unavailable)
  expect(screen.getByText(financial.partial)).toBeTruthy()
  expect(screen.getByText(forecast.incomplete)).toBeTruthy()
  expect(row('2026-12').querySelector('[data-forecast-value="parking"]').textContent).toBe('£12.00')
  expect(row('2026-12').querySelector('[data-forecast-value="tax"]').textContent).toBe(financial.unavailable)
  expect(row('2027-01').textContent).toContain('£50.00')
  expect(document.body.textContent).not.toContain(forecast.overBudget)
  expect(document.body.textContent).not.toContain(forecast.budgetLine)
  expect(chart().querySelector('line,rect[fill="#ef4444"]')).toBeNull()
  expect(chart().querySelectorAll('rect')).toHaveLength(11)
})

it('shows estimates without a budget even if stale flags remain', async () => {
  await open({ data: { ...fleet(), monthly_budget: null } })
  expect(total()).toBe('£588.00')
  expect(screen.getByText(forecast.noBudget)).toBeTruthy()
  expect(document.body.textContent).not.toContain(forecast.overBudget)
  expect(chart().querySelector('line')).toBeNull()
})

it('distinguishes 12 known zeroes from a failed read or missing conversions', async () => {
  const data = fleet()
  data.buckets = data.buckets.map(({ month }) => ({
    month, projected: 0, over_budget: false, breakdown: { tax: 0, parking: 0, insurance: 0 },
  }))
  await open({ data })
  expect(screen.getByText(forecast.empty)).toBeTruthy()
  expect(total()).toBeUndefined()
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([
  ['short year', data => data.buckets.pop()],
  ['duplicate month', data => { data.buckets[0].month = data.buckets[1].month }],
  ['invalid month', data => { data.buckets[6].month = '2027-13' }],
  ['missing currency', data => { delete data.display_currency }],
  ['malformed amount', data => { data.buckets[8].projected = '1' }],
  ['missing category', data => { delete data.buckets[0].breakdown.insurance }],
])('offers retry for a %s without showing a zero or partial forecast', async (_, change) => {
  const data = fleet()
  change(data)
  await open({ data })
  expect(screen.getByRole('alert').textContent).toBe(forecast.failed)
  expect(total()).toBeUndefined()
  expect(screen.queryByText(forecast.empty)).toBeNull()
  api.get.mockResolvedValueOnce({ data: fleet() })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: common.retry })) })
  expect(total()).toBe('£588.00')
  expect(api.get).toHaveBeenCalledTimes(2)
})

it('marks a private cache fallback and removes it when switching accounts', async () => {
  const switchTo = await open({ data: fleet(), headers: { 'x-gearcargo-cached': '1' } })
  expect(screen.getByText(forecast.offline)).toBeTruthy()
  const held = Promise.withResolvers()
  api.get.mockReturnValueOnce(held.promise)
  await switchTo(8)
  expect(total()).toBeUndefined()
  expect(screen.queryByText(forecast.offline)).toBeNull()
  expect(screen.getByText(common.loading)).toBeTruthy()
  await act(async () => held.reject(new Error('offline without saved data')))
  expect(screen.getByText(forecast.failed)).toBeTruthy()
  expect(screen.queryByText(forecast.empty)).toBeNull()
})

it('draws a refund below zero and does not mistake offsetting projections for an empty year', async () => {
  const data = fleet()
  data.buckets = data.buckets.map(({ month }, i) => ({
    month, projected: i % 2 ? -2 : 2, over_budget: false,
    breakdown: { tax: i % 2 ? -2 : 2, parking: 0, insurance: 0 },
  }))
  await open({ data })
  const [debit, credit] = chart().querySelectorAll('rect')
  expect(total()).toBe('£0.00')
  expect(credit.getAttribute('height')).toBe(debit.getAttribute('height'))
  expect(Number(credit.getAttribute('y'))).toBeGreaterThan(Number(debit.getAttribute('y')))
})
