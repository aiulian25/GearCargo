import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import FuelEntries from '../pages/fuel/FuelEntries'
import Services from '../pages/services/Services'
import Repairs from '../pages/repairs/Repairs'
import Vehicles from '../pages/vehicles/Vehicles'
import { fuelApi, repairApi, serviceApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({
  fuelApi: { getAll: vi.fn(), getStats: vi.fn(), getStations: vi.fn() },
  serviceApi: { getAll: vi.fn() },
  repairApi: { getAll: vi.fn() },
  vehicleApi: { getAll: vi.fn() },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP', volume_unit: 'liters', distance_unit: 'km' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, values = {}) => Object.entries(values).reduce(
    (text, [name, value]) => text.replace(`{${name}}`, value),
    key.split('.').reduce((value, part) => value?.[part], translations.en) || key)
  return { useTranslation: () => ({ t }), useCurrency: () => ({
    formatCurrency: (value, { currency } = {}) => `${currency} ${Number(value).toFixed(2)}`,
  }) }
})
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value }) }))

const en = translations.en
const PAGE_SIZE = 20
const ROWS = 45
const VEHICLES = [{ id: 1, name: 'Golf', distance_unit: 'km' }, { id: 2, name: 'Mustang', distance_unit: 'miles' }]
const range = (from, count) => Array.from({ length: count }, (_, index) => from + index)

const PAGES = {
  fuel: { Page: FuelEntries, api: fuelApi, kind: 'fuel', title: en.fleetLog.fuelTitle, addPath: '/fuel/add',
    row: id => ({ id, vehicle_id: 1, date: '2026-06-15', odometer: 1000 + id, liters: 40, total_price: 60.5, currency: 'EUR' }) },
  services: { Page: Services, api: serviceApi, kind: 'service', title: en.fleetLog.serviceTitle, addPath: '/services/add',
    row: id => ({ id, vehicle_id: 1, date: '2026-06-15', odometer: 1000 + id, title: `Service ${id}`, service_types: [],
      amount: 80.25, cost: 80.25, currency: 'EUR', garage_name: 'Garage North' }) },
  repairs: { Page: Repairs, api: repairApi, kind: 'repair', title: en.fleetLog.repairTitle, addPath: '/repairs/add',
    row: id => ({ id, vehicle_id: 1, date: '2026-06-15', odometer: 1000 + id, description: `Repair ${id}`, repair_type: 'brakes',
      amount: 120, cost: 120, currency: 'USD', provider: 'Body shop' }) },
}

function serve(config, idsByVehicle) {
  config.api.getAll.mockImplementation(async (vehicleId, page = 1) => {
    const ids = idsByVehicle[vehicleId || 'all'] || []
    const rows = ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
      .map(id => ({ ...config.row(id), vehicle_id: vehicleId ? Number(vehicleId) : 1 }))
    return { data: { entries: rows, total: ids.length, pages: Math.ceil(ids.length / PAGE_SIZE), current_page: page } }
  })
}
const mount = (Page, path) => render(<MemoryRouter initialEntries={[path]}><Routes>
  <Route path={path.split('?')[0]} element={<Page />} />
</Routes></MemoryRouter>)
const rowLinks = view => [...view.container.querySelectorAll('a[href*="/timeline?"], a[href*="/electric-review"]')]
  .map(link => link.getAttribute('href'))
const press = name => fireEvent.click(screen.getByRole('button', { name }))
const rowFor = (view, id) => waitFor(() => {
  const row = view.container.querySelector(`a[href*="focus=${id}"]`)
  expect(row).toBeTruthy()
  return within(row)
})

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: VEHICLES } })
  fuelApi.getStats.mockResolvedValue({ data: { entry_count: 0 } })
  fuelApi.getStations.mockResolvedValue({ data: { stations: [] } })
})

it.each(Object.keys(PAGES))('/%s reaches every record, a page at a time, and each row opens its record (FIX-022)', async name => {
  const config = PAGES[name]
  const ids = range(1, ROWS)
  serve(config, { all: ids })
  const view = mount(config.Page, '/' + name)
  expect(await screen.findByRole('heading', { name: config.title })).toBeTruthy()
  await waitFor(() => expect(rowLinks(view)).toHaveLength(PAGE_SIZE))
  expect(rowLinks(view)[0]).toBe(`/vehicles/1/timeline?type=${config.kind}&focus=1`)
  expect(screen.getByText('Page 1 of 3')).toBeTruthy()
  expect(screen.getByRole('link', { name: new RegExp(en.common.add) }).getAttribute('href')).toBe(config.addPath)

  const seen = [...rowLinks(view)]
  for (const expected of [20, 5]) {
    press(en.common.next)
    await waitFor(() => expect(rowLinks(view)).toHaveLength(expected))
    await waitFor(() => expect(rowLinks(view)[0]).not.toBe(seen[seen.length - PAGE_SIZE]))
    seen.push(...rowLinks(view))
  }
  expect(seen).toEqual(ids.map(id => `/vehicles/1/timeline?type=${config.kind}&focus=${id}`))
  expect(screen.getByRole('button', { name: en.common.next }).disabled).toBe(true)
  press(en.common.previous)
  await waitFor(() => expect(config.api.getAll).toHaveBeenLastCalledWith(null, 2))
})

it.each(Object.keys(PAGES))('/%s starts another vehicle on its first page', async name => {
  const config = PAGES[name]
  serve(config, { all: range(1, ROWS), 2: range(500, 3) })
  const view = mount(config.Page, '/' + name)
  await waitFor(() => expect(rowLinks(view)).toHaveLength(PAGE_SIZE))
  press(en.common.next)
  await waitFor(() => expect(config.api.getAll).toHaveBeenLastCalledWith(null, 2))
  fireEvent.change(screen.getByRole('combobox', { name: en.common.vehicle }), { target: { value: '2' } })
  await waitFor(() => expect(rowLinks(view)).toEqual(range(500, 3).map(id => `/vehicles/2/timeline?type=${config.kind}&focus=${id}`)))
  expect(config.api.getAll).toHaveBeenLastCalledWith('2', 1)
  expect(screen.queryByRole('navigation', { name: en.fleetLog.pages })).toBeNull()
})

it('service and repair rows show the stored distance, workshop, vehicle and amount in the record currency', async () => {
  serve(PAGES.services, { all: [7] })
  const services = mount(Services, '/services')
  const service = await rowFor(services, 7)
  expect(service.getByText('Service 7')).toBeTruthy()
  expect(service.getByText('2026-06-15 • 1,007 km • Golf')).toBeTruthy()
  expect(service.getByText('EUR 80.25')).toBeTruthy()
  expect(service.getByText('Garage North')).toBeTruthy()
  cleanup()

  serve(PAGES.repairs, { all: [9] })
  const repairs = mount(Repairs, '/repairs')
  const repair = await rowFor(repairs, 9)
  expect(repair.getByText('Repair 9')).toBeTruthy()
  expect(repair.getByText('USD 120.00')).toBeTruthy()
  expect(repair.getByText('Body shop')).toBeTruthy()
  // There is no stored warranty end date for a repair: none is shown.
  expect(repairs.container.textContent).not.toMatch(/Warranty/)
})

it('a record with no amount says so instead of showing a blank', async () => {
  PAGES.services.api.getAll.mockResolvedValue({ data: { entries: [
    { ...PAGES.services.row(3), amount: null, cost: null, odometer: null }], total: 1, pages: 1 } })
  const view = mount(Services, '/services')
  const row = await rowFor(view, 3)
  expect(row.getByText(en.financial.costUnknown)).toBeTruthy()
  expect(row.getByText('2026-06-15 • Golf')).toBeTruthy()
})

it('the fuel log reads its totals separately and keeps the list when they fail', async () => {
  serve(PAGES.fuel, { all: [1, 2], 2: [9] })
  fuelApi.getStats.mockImplementation(async vehicleId => vehicleId
    ? Promise.reject(new Error('offline'))
    : { data: { entry_count: 2, total_liters: 80, total_cost: 121, avg_efficiency: 6.5, display_currency: 'GBP', converted: true } })
  const view = mount(FuelEntries, '/fuel')
  await waitFor(() => expect(rowLinks(view)).toHaveLength(2))
  expect(await screen.findByText('80')).toBeTruthy()
  expect(screen.getByText('121')).toBeTruthy()
  expect(screen.getByText('Total cost (GBP)')).toBeTruthy()
  expect(fuelApi.getStats).toHaveBeenLastCalledWith(null)
  expect(within(view.container.querySelector('a[href*="focus=1"]')).getByText('EUR 60.50')).toBeTruthy()

  fireEvent.change(screen.getByRole('combobox', { name: en.common.vehicle }), { target: { value: '2' } })
  await waitFor(() => expect(screen.getByText(en.fleetLog.totalsUnavailable)).toBeTruthy())
  await waitFor(() => expect(rowLinks(view)).toEqual(['/vehicles/2/timeline?type=fuel&focus=9']))
  expect(screen.queryByText('Total cost (GBP)')).toBeNull()
})

it('a list that cannot be loaded is an error with Retry, not an empty history', async () => {
  serviceApi.getAll.mockRejectedValueOnce(new Error('offline'))
  const view = mount(Services, '/services')
  expect((await screen.findByRole('alert')).textContent).toContain(en.expensePages.loadFailed)
  expect(screen.queryByText(en.empty.servicesTitle)).toBeNull()
  serve(PAGES.services, { all: [4] })
  press(en.expensePages.retry)
  await waitFor(() => expect(rowLinks(view)).toEqual(['/vehicles/1/timeline?type=service&focus=4']))
})

it('opens on the vehicle named in the address', async () => {
  serve(PAGES.repairs, { all: range(1, 3), 2: [77] })
  const view = mount(Repairs, '/repairs?vehicle=2')
  await waitFor(() => expect(rowLinks(view)).toEqual(['/vehicles/2/timeline?type=repair&focus=77']))
  expect(repairApi.getAll).toHaveBeenCalledWith('2', 1)
})

it('the vehicles page links to the three fleet histories', async () => {
  render(<MemoryRouter><Vehicles /></MemoryRouter>)
  const links = within(await screen.findByRole('navigation', { name: en.fleetLog.heading })).getAllByRole('link')
  expect(links.map(link => [link.textContent.replace(/^[a-z_]+/, ''), link.getAttribute('href')])).toEqual([
    [en.fleetLog.fuelTitle, '/fuel'], [en.fleetLog.serviceTitle, '/services'], [en.fleetLog.repairTitle, '/repairs']])
})

it('has the fleet history strings in every language', () => {
  for (const language of ['ro', 'es']) {
    expect(Object.keys(translations[language].fleetLog).sort()).toEqual(Object.keys(en.fleetLog).sort())
  }
})

// FIX-023: one station in two currencies is two rows, each naming its currency.
it('the station comparison names each currency and ranks only within it', async () => {
  const config = PAGES.fuel
  serve(config, { all: range(1, 2) })
  const station = (name, currency, avg_price) => ({ name, currency, avg_price, fills: 2, last_price: avg_price, last_date: '2026-06-01' })
  fuelApi.getStations.mockResolvedValue({ data: { stations: [
    station('Border Stop', 'GBP', 1.5), station('Border Stop', 'EUR', 2), station('Autogrill', 'EUR', 1.8),
    station('Old import', null, 0.9),
  ] } })
  mount(config.Page, '/fuel')
  const rows = (await screen.findAllByText(/\/L/)).map(price => price.closest('.flex'))
  const text = rows.map(row => row.textContent)
  expect(text.filter(line => line.includes('Border Stop'))).toHaveLength(2)
  expect(text.find(line => line.includes('1.50 GBP/L'))).toContain(en.stations.cheapest)
  expect(text.find(line => line.includes('1.80 EUR/L'))).toContain(en.stations.cheapest)
  expect(text.find(line => line.includes('2.00 EUR/L'))).not.toContain(en.stations.cheapest)
  // The lowest number on the card has no known currency, so it is not "best".
  expect(text.find(line => line.includes('Old import'))).toMatch(/0\.90\/L/)
  expect(text.find(line => line.includes('Old import'))).not.toContain(en.stations.cheapest)
})

// FIX-170: a row of an archived car keeps its name and unit, from the row itself.
it.each(Object.keys(PAGES))('/%s shows an archived car\'s row with its own name and miles', async name => {
  const config = PAGES[name]
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [VEHICLES[0]] } })
  config.api.getAll.mockResolvedValue({ data: { entries: [
    { ...config.row(7), vehicle_id: 9, odometer: 1000, vehicle_name: 'OldMiles', distance_unit: 'miles', vehicle_archived: true },
    { ...config.row(8), vehicle_id: 1, odometer: 2000, vehicle_name: 'Golf', distance_unit: 'km', vehicle_archived: false },
    { ...config.row(9), vehicle_id: 10, odometer: 3000 },
  ], total: 3, pages: 1, current_page: 1 } })
  const view = mount(config.Page, `/${name}`)

  const archived = await rowFor(view, 7)
  expect(archived.getByText(/1,000 miles/)).toBeTruthy()
  expect(archived.getByText(/OldMiles/)).toBeTruthy()
  const active = await rowFor(view, 8)
  expect(active.getByText(/2,000 km/)).toBeTruthy()
  expect(active.queryByText(/Golf/)).toBeNull()
  const unknown = await rowFor(view, 9)
  expect(unknown.getByText(/3,000/).textContent).not.toMatch(/3,000 (km|miles)/)
})

// FIX-172: a page left past the end by removed records goes to the last page instead of reading as empty.
it.each(Object.keys(PAGES))('/%s goes back to the last page when records were removed meanwhile', async name => {
  const config = PAGES[name]
  const twentyOne = range(1, 21)
  let removed = false
  config.api.getAll.mockImplementation(async (vehicleId, page = 1) => {
    const ids = removed ? twentyOne.slice(1) : twentyOne
    const pages = Math.ceil(ids.length / PAGE_SIZE)
    const rows = ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(config.row)
    return { data: { entries: rows, total: ids.length, pages, current_page: page } }
  })
  const view = mount(config.Page, `/${name}`)
  await rowFor(view, 1)

  removed = true
  press(en.common.next)

  await rowFor(view, 21)
  expect(screen.queryByText(new RegExp(en.fleetLog.empty ?? 'No .* records yet'))).toBeNull()
})

// FIX-073: the full-tank badge reads the field the API sends, and a pending electric purchase shows none.
it('marks full liquid fills, not partial fills or pending electric purchases', async () => {
  const config = PAGES.fuel
  config.api.getAll.mockResolvedValue({ data: { entries: [
    { ...config.row(1), full_tank: true },
    { ...config.row(2), full_tank: false },
    { ...config.row(3), full_tank: true, pending_electric: true, measurement_status: 'pending_electric' },
  ], total: 3, pages: 1, current_page: 1 } })
  const view = mount(config.Page, '/fuel')
  await rowFor(view, 1)

  expect(screen.getAllByText(en.fleetLog.fullTank)).toHaveLength(1)
  expect(screen.getByText(en.electricReview.review)).toBeTruthy()
})
