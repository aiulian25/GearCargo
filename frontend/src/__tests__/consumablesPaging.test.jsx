// FIX-083: the wear and replacement list reaches every record, a page at a time.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import VehicleConsumables from '../pages/vehicles/VehicleConsumables'
import { consumableApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

const en = translations.en
const translate = (key, params = {}) => Object.entries(params).reduce(
  (text, [name, value]) => text.replace(`{${name}}`, value),
  key.split('.').reduce((value, part) => value?.[part], en) || key)

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: translate, language: 'en' }),
  useCurrency: () => ({ formatCurrency: amount => `£${amount}` }),
}))
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value }) }))
vi.mock('../services/api', () => ({
  vehicleApi: { getHeader: vi.fn() },
  consumableApi: { getByVehicle: vi.fn(), delete: vi.fn() },
}))

const PAGE_SIZE = 50
const entry = id => ({ id, consumable_type: 'wipers', date: '2026-04-01', notes: `Record ${id}`, revision: 1, attachments: [] })
let stored = []

function serve(count) {
  stored = Array.from({ length: count }, (_, index) => count - index)
}

beforeEach(() => {
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 7, name: 'Car', distance_unit: 'km' } })
  consumableApi.getByVehicle.mockImplementation(async (_vehicle, page = 1) => {
    const rows = stored.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(entry)
    return { data: { entries: rows, total: stored.length, pages: Math.ceil(stored.length / PAGE_SIZE), current_page: page } }
  })
  consumableApi.delete.mockImplementation(async id => { stored = stored.filter(other => other !== id); return { data: {} } })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

const mount = () => render(
  <ConfirmProvider>
    <MemoryRouter initialEntries={['/vehicles/7/consumables']}>
      <Routes><Route path="/vehicles/:id/consumables" element={<VehicleConsumables />} /></Routes>
    </MemoryRouter>
  </ConfirmProvider>,
)
const rows = () => screen.queryAllByRole('button', { name: en.common.delete })
const pager = () => screen.queryByRole('navigation', { name: en.expensePages.pagination })

it.each([[0, 0], [50, 50]])('shows %i records without a pager', async (count, shown) => {
  serve(count)
  mount()
  await waitFor(() => expect(consumableApi.getByVehicle).toHaveBeenCalled())
  await waitFor(() => expect(rows()).toHaveLength(shown))
  expect(pager()).toBeNull()
})

it.each([[51, [50, 1]], [101, [50, 50, 1]]])('reaches every one of %i records once, page by page', async (count, pageSizes) => {
  serve(count)
  mount()
  for (const [index, size] of pageSizes.entries()) {
    if (index > 0) fireEvent.click(within(pager()).getByRole('button', { name: en.expensePages.next }))
    await waitFor(() => expect(rows()).toHaveLength(size))
  }
  expect(consumableApi.getByVehicle.mock.calls.map(([, page]) => page)).toEqual(pageSizes.map((_, index) => index + 1))
})

it('steps back to the new last page after deleting its only record', async () => {
  serve(51)
  mount()
  await waitFor(() => expect(rows()).toHaveLength(50))
  fireEvent.click(within(pager()).getByRole('button', { name: en.expensePages.next }))
  await waitFor(() => expect(rows()).toHaveLength(1))

  fireEvent.click(rows()[0])
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: en.common.delete }))

  await waitFor(() => expect(rows()).toHaveLength(50))
  expect(pager()).toBeNull()
  expect(consumableApi.delete).toHaveBeenCalledTimes(1)
})

// FIX-088: a vehicle stored with the legacy `mi` is labelled in miles, like one stored with `miles`.
it.each([['mi', 'mi'], ['miles', 'mi'], ['km', 'km']])('labels wear distances of a vehicle in %s', async (unit, label) => {
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 7, name: 'Car', distance_unit: unit } })
  stored = [1]
  consumableApi.getByVehicle.mockResolvedValue({ data: { entries: [{
    ...entry(1), expected_lifespan_km: 1200, wear: { status: 'ok', wear_percent: 10, remaining_km: 350 },
  }], total: 1, pages: 1, current_page: 1 } })
  const { container } = mount()
  await waitFor(() => expect(rows()).toHaveLength(1))
  const text = container.textContent
  expect(text).toMatch(new RegExp(`350\\s*${label}`))
  expect(label === 'km' || !/\d\s*km\b/.test(text)).toBe(true)
})
