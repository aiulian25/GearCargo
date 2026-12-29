import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleDocuments from '../pages/vehicles/VehicleDocuments'
import VehicleExpenses from '../pages/vehicles/VehicleExpenses'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import api, { attachmentApi, vehicleApi } from '../services/api'

vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'signed-in' }) }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

const header = {
  id: 7, revision: 23, name: 'Family car', full_name: '2018 Honda Civic',
  year: 2018, make: 'Honda', model: 'Civic', license_plate: 'TEST',
  archived: false, archived_at: null, current_mileage: 850, distance_unit: 'miles',
}
const full = {
  ...header, fuel_type: 'petrol', purchase_price: 7500, distance_unit_locked: true,
  stats: { fuel_entries_count: 1, service_entries_count: 0, active_reminders_count: 0 },
}
const adapter = api.defaults.adapter

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  api.defaults.adapter = adapter
  localStorage.removeItem('language')
})

it('opts into a distinct header URL and keeps both full reads unchanged', async () => {
  const requests = []
  const archived = { ...header, archived: true, archived_at: '2025-06-20T00:00:00Z', distance_unit: null }
  const editable = { ...full, ...archived }
  api.defaults.adapter = async config => {
    const uri = api.getUri(config)
    requests.push([config.method, uri])
    return { config, status: 200, data: JSON.stringify(uri.endsWith('?view=header') ? archived : editable) }
  }
  expect((await vehicleApi.getHeader(7)).data).toEqual(archived)
  expect((await vehicleApi.getById(7)).data).toEqual(editable)
  expect((await vehicleApi.get(7)).data).toEqual(editable)
  expect(requests).toEqual([
    ['get', '/api/vehicles/7?view=header'],
    ['get', '/api/vehicles/7'],
    ['get', '/api/vehicles/7'],
  ])
})

function mockPageReads(vehicle) {
  const requests = []
  const data = {
    '/vehicles/7/timeline': { entries: [], total: 0, has_next: false },
    '/attachments': { attachments: [], total: 0, pages: 0 },
    '/vehicles/currency-review': { groups: [] },
    '/vehicles/7/expenses-summary': {
      display_currency: 'GBP', converted: true, totals: { fuel: 10, grand_total: 10 },
      monthly: [{ month: '2025-01', total: 10, breakdown: { fuel: 10 } }], available_years: [2025],
    },
    '/vehicles/7/expense-records': {
      category: 'fuel', total: 1, pages: 1, current_page: 1, display_currency: 'GBP', page_total: 10, converted: true,
      records: [{ id: 1, date: '2025-01-01', odometer: 850, total_price: 10, currency: 'GBP', attachments: [] }],
    },
  }
  api.defaults.adapter = async config => {
    const path = config.url.split('?')[0]
    if (/^\/vehicles\/\d+$/.test(path)) {
      requests.push([config.method, api.getUri(config)])
      return { config, status: 200, data: vehicle }
    }
    return { config, status: 200, data: data[path.replace('/vehicles/8/', '/vehicles/7/')] }
  }
  return requests
}

// A previous server may still return the full shape for a header request.
async function checkVehiclePage(path, Page, vehicle, title, subtitle, language) {
  const requests = mockPageReads(vehicle)
  localStorage.setItem('language', language)
  const view = render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/' + path + '?year=2025']}>
        <Routes><Route path={'/vehicles/:id/' + path} element={<Page />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  await screen.findByRole('heading', { level: 1, name: title })
  await screen.findByText(subtitle)
  if (path === 'expenses') {
    await screen.findByText('2018 Honda')
    await screen.findByRole('cell', { name: '850 miles' })
  }
  expect(requests).toEqual([['get', '/api/vehicles/7?view=header']])
  view.unmount()
}

it.each([
  ['timeline', VehicleTimeline, /Ford Focus/],
  ['expenses', VehicleExpenses, 'Ford Focus'],
  ['search', VehicleDocuments, 'Second car'],
])('ignores a delayed header failure after switching vehicles on %s', async (path, Page, subtitle) => {
  mockPageReads()
  const first = Promise.withResolvers()
  const read = vi.spyOn(vehicleApi, 'getHeader')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: { ...header, id: 8, name: 'Second car', make: 'Ford', model: 'Focus' } })
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/' + path]}>
        <Link to={'/vehicles/8/' + path}>Switch vehicle</Link>
        <Routes><Route path={'/vehicles/:id/' + path} element={<Page />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  await waitFor(() => expect(read).toHaveBeenCalledWith('7'))
  fireEvent.click(screen.getByText('Switch vehicle'))
  await screen.findByText(subtitle)
  await act(async () => { first.reject(new Error('Previous vehicle unavailable')) })
  expect(screen.getByText(subtitle)).toBeTruthy()
  expect(read.mock.calls).toEqual([['7'], ['8']])
})

it('opens only the latest document linked from search on the same vehicle page', async () => {
  localStorage.setItem('language', 'en')
  const headers = mockPageReads(header)
  const first = Promise.withResolvers()
  const read = vi.spyOn(attachmentApi, 'get')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: { id: 2, vehicle_id: 7, filename: 'latest.png', file_type: 'image/png' } })
    .mockResolvedValueOnce({ data: { id: 3, vehicle_id: 8, filename: 'other.png', file_type: 'image/png' } })
  function SearchLinks() {
    const { search } = useLocation()
    return <>
      <output>{search}</output>
      {[1, 2, 3].map(id => <Link key={id} to={'?keep=' + id + '&open=' + id}>Result {id}</Link>)}
    </>
  }
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/search']}>
        <SearchLinks />
        <Routes><Route path="/vehicles/:id/search" element={<VehicleDocuments />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  await screen.findByText('Family car')
  fireEvent.click(screen.getByText('Result 1'))
  expect(read).toHaveBeenCalledWith(1)
  fireEvent.click(screen.getByText('Result 2'))
  await screen.findByText('?keep=2')
  await act(async () => first.resolve({ data: { id: 1, vehicle_id: 7, filename: 'old.png', file_type: 'image/png' } }))
  expect(screen.getByRole('dialog', { name: 'latest.png' })).toBeTruthy()
  fireEvent.keyDown(window, { key: 'Escape' })
  fireEvent.click(screen.getByText('Result 3'))
  await screen.findByText('?keep=3')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(read.mock.calls).toEqual([[1], [2], [3]])
  expect(headers).toHaveLength(1)
})

for (const [language, t] of Object.entries(translations)) {
  it.each([
    ['timeline', VehicleTimeline, t.timeline.title, 'Honda Civic • 0 ' + t.timeline.entries],
    ['expenses', VehicleExpenses, t.expenses.expensesManager, 'Honda Civic'],
    ['search', VehicleDocuments, t.vehicleDocuments.title, 'Family car'],
  ])('renders the same %s header with either vehicle response in ' + language, async (path, Page, title, subtitle) => {
    for (const vehicle of [full, header]) {
      await checkVehiclePage(path, Page, vehicle, title, subtitle, language)
    }
  })
}
