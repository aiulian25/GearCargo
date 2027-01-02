import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import { attachmentApi, consumableApi, dueApi, insuranceApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import VehicleDetail from '../pages/vehicles/VehicleDetail'
import VehicleExpenses from '../pages/vehicles/VehicleExpenses'
import VehicleConsumables from '../pages/vehicles/VehicleConsumables'
import VehicleDocuments from '../pages/vehicles/VehicleDocuments'
import Dashboard from '../pages/Dashboard'
import VehicleCharts from '../pages/vehicles/VehicleCharts'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 7, currency: 'GBP' } }) }))
vi.mock('../hooks/useFuelPrices', () => ({ useFuelPrices: () => ({}) }))
vi.mock('../components/vehicles/CurrencyReviewPrompt', () => ({ default: () => null }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))

const owner = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const car = { id: 7, revision: 1, name: 'Car 7', current_mileage: 100 }
const stats = { display_currency: 'GBP', ytd_spent: 10 }
const entry = { id: 8, vehicle_id: 7, type: 'fuel', date: '2026-04-01', description: 'Confirmed fill',
  currency: 'GBP', total_price: 28, odometer: 200 }

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.setItem('language', 'en')
  getBoundIdentity.mockReturnValue(owner)
  Object.defineProperty(navigator, 'serviceWorker', { value: new EventTarget(), configurable: true })
  vi.spyOn(vehicleApi, 'getHeader').mockResolvedValue({ data: car })
  vi.spyOn(vehicleApi, 'getById').mockResolvedValue({ data: car })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.removeItem('language')
  delete navigator.serviceWorker
})

function open(url, page) {
  return act(async () => {
    render(<LanguageProvider><MemoryRouter initialEntries={[url]}>
      <Routes><Route path="/vehicles/:id/*" element={page} /></Routes>
    </MemoryRouter></LanguageProvider>)
  })
}

function emit(stage, resource = 'fuel', vehicleId = 7, identity = owner) {
  navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: {
    type: 'RECEIPT_PROGRESS', id: `${identity.owner_key}:operation`, identity, stage, vehicleId, resource, parentId: 8,
  } }))
}

const flush = () => act(async () => vi.advanceTimersByTimeAsync(200))

it('refreshes only matching vehicle panels after a parent commit and ignores slower initial reads', async () => {
  const old = Promise.withResolvers()
  vehicleApi.getById.mockResolvedValueOnce({ data: car })
    .mockResolvedValue({ data: { ...car, current_mileage: 200, revision: 2 } })
  vi.spyOn(vehicleApi, 'getStats').mockReturnValueOnce(old.promise).mockResolvedValue({ data: stats })
  vi.spyOn(vehicleApi, 'getRecentActivity').mockResolvedValueOnce({ data: { entries: [] } })
    .mockResolvedValue({ data: { entries: [entry] } })
  await open('/vehicles/7', <VehicleDetail />)
  const link = screen.getByRole('link', { name: 'Add Fuel' })
  emit('saved')
  emit('syncing')
  emit('parent', 'fuel', 9)
  emit('parent', 'fuel', 7, { ...owner, owner_id: 42, owner_key: 'c'.repeat(64) })
  emit('parent', 'fuel', 7, { ...owner, generation: 'd'.repeat(64) })
  emit('linked')
  await flush()
  expect(vehicleApi.getStats).toHaveBeenCalledOnce()
  emit('parent')
  emit('parent', 'services')
  await flush()
  await act(async () => old.resolve({ data: { ...stats, ytd_spent: 81 } }))
  expect(screen.getByRole('link', { name: 'Add Fuel' })).toBe(link)
  expect(screen.getByText('Confirmed fill')).toBeTruthy()
  expect(screen.getByText('£10.00')).toBeTruthy()
  expect(screen.getByText('200')).toBeTruthy()
  emit('parent', 'insurance')
  await flush()
  expect(vehicleApi.getById).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getStats).toHaveBeenCalledTimes(3)
  expect(vehicleApi.getRecentActivity).toHaveBeenCalledTimes(2)
  emit('parent')
  window.dispatchEvent(new Event('offline-identity-changed'))
  await flush()
  expect(vehicleApi.getStats).toHaveBeenCalledTimes(3)
})

it('refreshes the returned consumables list and its document data without replacing the vehicle', async () => {
  const old = Promise.withResolvers()
  const list = vi.spyOn(consumableApi, 'getByVehicle').mockReturnValueOnce(old.promise)
    .mockResolvedValue({ data: { entries: [{ ...entry, consumable_type: 'battery', amount: 17, brand: 'New battery', description: 'Starter battery 70 Ah' }] } })
  await open('/vehicles/7/consumables', <VehicleConsumables />)
  emit('parent', 'consumables')
  await flush()
  await act(async () => old.resolve({ data: { entries: [] } }))
  expect(screen.getByText(/New battery/)).toBeTruthy()
  expect(screen.getByText('Starter battery 70 Ah')).toBeTruthy()
  emit('linked', 'consumables')
  await flush()
  emit('linked', 'services')
  await flush()
  expect(list).toHaveBeenCalledTimes(3)
  expect(vehicleApi.getHeader).toHaveBeenCalledOnce()
})

it('announces a failed replay refresh instead of claiming the consumables list is empty', async () => {
  vi.spyOn(consumableApi, 'getByVehicle').mockResolvedValueOnce({ data: { entries: [] } })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { entries: [{ ...entry, consumable_type: 'wipers', amount: 14, brand: 'New wipers' }] } })
  await open('/vehicles/7/consumables', <VehicleConsumables />)
  emit('parent', 'consumables')
  await flush()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.consumables.loadError)
  expect(screen.queryByText(translations.en.consumables.emptyTitle)).toBeNull()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry })))
  expect(screen.getByText(/New wipers/)).toBeTruthy()
})

it.each([
  ['service', 'services'], ['repair', 'repairs'], ['tax', 'taxes'], ['charging', 'charging'],
  ['parking', 'parking'], ['insurance', 'insurance'], ['consumable', 'consumables'],
])('coalesces a confirmed %s and its link on the matching expense tab', async (tab, resource) => {
  const records = vi.spyOn(vehicleApi, 'getExpenseRecords')
    .mockResolvedValue({ data: { records: [], pages: 1, total: 0 } })
  const totals = vi.spyOn(vehicleApi, 'getExpenseSummary')
    .mockResolvedValue({ data: { display_currency: 'GBP', totals: {}, monthly: [] } })
  await open('/vehicles/7/expenses?tab=' + tab, <VehicleExpenses />)
  records.mockClear()
  emit('parent', resource)
  emit('linked', resource)
  await flush()
  expect(records).toHaveBeenCalledTimes(tab === 'parking' ? 2 : 1)
  expect(records).toHaveBeenCalledWith('7', expect.objectContaining({ category: tab }))
  expect(totals).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getHeader).toHaveBeenCalledOnce()
})

it('refreshes a filtered expense page twice for a delayed link but its totals only on the parent commit', async () => {
  const records = vi.spyOn(vehicleApi, 'getExpenseRecords')
    .mockResolvedValue({ data: { records: [{ ...entry, station: 'Station' }], pages: 3, total: 55 } })
  const totals = vi.spyOn(vehicleApi, 'getExpenseSummary')
    .mockResolvedValue({ data: { display_currency: 'GBP', totals: { fuel: 28 }, monthly: [] } })
  await open('/vehicles/7/expenses?year=2026&month=4&tab=fuel&page=2', <VehicleExpenses />)
  emit('parent')
  await flush()
  records.mockResolvedValue({ data: { records: [{ ...entry, station: 'Station', attachments: [{ id: 9 }] }], pages: 3, total: 55 } })
  emit('linked')
  await flush()
  emit('linked', 'repairs')
  await flush()
  expect(screen.getByText('(1)')).toBeTruthy()
  expect(records).toHaveBeenCalledTimes(3)
  expect(records).toHaveBeenLastCalledWith('7', expect.objectContaining({ category: 'fuel', page: 2, year: 2026, month: 4 }))
  expect(totals).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getHeader).toHaveBeenCalledOnce()
})

it('refreshes the new charging mileage on parent save without refreshing on the receipt link', async () => {
  vi.spyOn(vehicleApi, 'getStats').mockResolvedValue({ data: stats })
  vi.spyOn(vehicleApi, 'getRecentActivity').mockResolvedValue({ data: { entries: [] } })
  await open('/vehicles/7', <VehicleDetail />)
  emit('parent', 'charging', 8)
  emit('linked', 'charging')
  await flush()
  expect(vehicleApi.getById).toHaveBeenCalledOnce()
  emit('parent', 'charging')
  await flush()
  expect(vehicleApi.getById).toHaveBeenCalledTimes(2)
})

it('refreshes the active charging page once for plain replays bound to this vehicle and owner', async () => {
  const records = vi.spyOn(vehicleApi, 'getExpenseRecords').mockResolvedValue({ data: { records: [], pages: 1, total: 0 } })
  const totals = vi.spyOn(vehicleApi, 'getExpenseSummary').mockResolvedValue({ data: { display_currency: 'GBP', totals: {}, monthly: [] } })
  await open('/vehicles/7/expenses?tab=charging', <VehicleExpenses />)
  emit('charge', 'charging', 99)
  emit('charge', 'fuel')
  getBoundIdentity.mockReturnValue(null)
  emit('charge', 'charging')
  await flush()
  expect(records).toHaveBeenCalledOnce()
  getBoundIdentity.mockReturnValue(owner)
  emit('charge', 'charging')
  emit('charge', 'charging')
  await flush()
  expect(records).toHaveBeenCalledTimes(2)
  expect(records).toHaveBeenLastCalledWith('7', expect.objectContaining({ category: 'charging' }))
  expect(totals).toHaveBeenCalledTimes(2)
})

it('refreshes vehicle documents after linking and ignores an obsolete response', async () => {
  const old = Promise.withResolvers()
  const documents = vi.spyOn(attachmentApi, 'getAll').mockReturnValueOnce(old.promise)
    .mockResolvedValue({ data: { attachments: [{ id: 9, filename: 'receipt.pdf' }], total: 1, pages: 1 } })
  await open('/vehicles/7/documents', <VehicleDocuments />)
  emit('parent')
  await flush()
  expect(documents).toHaveBeenCalledOnce()
  emit('linked')
  await flush()
  await act(async () => old.resolve({ data: { attachments: [], total: 0, pages: 0 } }))
  expect(screen.getByText('receipt.pdf')).toBeTruthy()
  expect(documents).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getHeader).toHaveBeenCalledOnce()
})

it('refreshes dashboard feeds on a replayed expense, and policy badges only for insurance', async () => {
  const vehicles = vi.spyOn(vehicleApi, 'getAll').mockResolvedValue({ data: { vehicles: [car] } })
  const recent = vi.spyOn(vehicleApi, 'getRecentTransactions').mockResolvedValueOnce({ data: { transactions: [] } })
    .mockResolvedValue({ data: { transactions: [entry] } })
  const due = vi.spyOn(dueApi, 'get').mockResolvedValue({ data: { items: [] } })
  const badges = vi.spyOn(insuranceApi, 'getBadges').mockResolvedValue({ data: { badges: [] } })
  await open('/vehicles/7', <Dashboard />)
  emit('parent')
  await flush()
  expect(screen.getByText(entry.description)).toBeTruthy()
  expect(badges).toHaveBeenCalledOnce()
  emit('parent', 'insurance')
  await flush()
  emit('linked', 'insurance')
  await flush()
  expect(vehicles).toHaveBeenCalledTimes(2)
  expect(recent).toHaveBeenCalledTimes(3)
  expect(due).toHaveBeenCalledTimes(3)
  expect(badges).toHaveBeenCalledTimes(2)
})


// FIX-194: the charts page reads its summary, analytics and forecast again on one accepted burst.
it('refreshes every charts read once per burst for this vehicle, and none for another', async () => {
  const reads = { summary: 0, analytics: 0, forecast: 0 }
  vi.spyOn(vehicleApi, 'getExpenseSummary').mockImplementation(async () => { reads.summary++; return { data: { totals: { grand_total: 0 }, monthly: [] } } })
  vi.spyOn(vehicleApi, 'getCostAnalytics').mockImplementation(async () => { reads.analytics++; return { data: { series: [] } } })
  vi.spyOn(vehicleApi, 'getForecast').mockImplementation(async () => { reads.forecast++; return { data: {} } })
  await open('/vehicles/7/charts', <VehicleCharts />)
  await flush()
  expect(reads).toEqual({ summary: 1, analytics: 1, forecast: 1 })

  emit('parent', 'fuel', 9)
  emit('linked')
  await flush()
  expect(reads).toEqual({ summary: 1, analytics: 1, forecast: 1 })

  emit('parent', 'services')
  emit('parent', 'services')
  await flush()
  expect(reads).toEqual({ summary: 2, analytics: 2, forecast: 2 })
})
