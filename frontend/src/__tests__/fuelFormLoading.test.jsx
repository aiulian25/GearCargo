import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import toast from 'react-hot-toast'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import { fuelApi, vehicleApi } from '../services/api'
import { privateNavigationState } from '../utils/privateNavigation'

const user = { volume_unit: 'gallons_us', currency: 'GBP' }
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user }) }))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => key }),
  useCurrency: () => ({ currency: { code: 'GBP' }, symbolFor: code => code === 'EUR' ? '€' : '£' }),
}))
vi.mock('../services/api', () => ({
  vehicleApi: { getHeader: vi.fn() },
  fuelApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
}))
vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: () => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }),
}))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))

const header = { id: 1, revision: 12, name: 'Daily driver', distance_unit: 'miles', current_mileage: 4200 }
const entry = { id: 5, vehicle_id: 1, revision: 37, date: '2026-03-01', odometer: 4012, liters: 37.85,
  price_per_liter: 1.321, currency: 'EUR', total_price: 49.99, station: 'Station A', full_tank: false, notes: 'Saved' }

function pendingReads() {
  const vehicle = Promise.withResolvers()
  const fuel = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValueOnce(vehicle.promise)
  fuelApi.get.mockReturnValueOnce(fuel.promise)
  return { vehicle, fuel }
}

function open(path = '/vehicles/1/fuel/add?edit=5') {
  const router = createMemoryRouter([
    { path: '/vehicles/:id/fuel/add', element: <AddVehicleFuel /> },
    { path: '/vehicles', element: <p>Vehicle list</p> },
    { path: '/vehicles/:id', element: <p>Vehicle detail</p> },
  ], { initialEntries: [path] })
  render(<RouterProvider router={router} />)
  return router
}

const field = name => document.querySelector(`[name="${name}"]`)
const warnsOnLeave = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it.each(['vehicle', 'fuel'])('starts both fuel edit reads together and waits for both when %s finishes first', async first => {
  const reads = pendingReads()
  open()
  // Neither promise has settled when both calls are observed.
  await waitFor(() => expect(fuelApi.get).toHaveBeenCalledWith('5'))
  expect(vehicleApi.getHeader).toHaveBeenCalledWith('1')
  const results = { vehicle: { data: header }, fuel: { data: entry } }
  await act(async () => reads[first].resolve(results[first]))
  expect(field('notes')).toBeNull()
  const last = first === 'vehicle' ? 'fuel' : 'vehicle'
  await act(async () => reads[last].resolve(results[last]))
  expect(field('mileage').value).toBe('4012')
  expect(field('liters').value).toBe('10')
  expect(field('price_per_liter').value).toBe('5.001')
  expect(field('total_cost').value).toBe('49.99')
  expect(field('is_full_tank').checked).toBe(false)
  expect(field('station_name').value).toBe('Station A')
  expect(screen.getByText(/addFuel.odometer \(mi\)/)).toBeTruthy()
  expect(screen.getByText(/units.gallonsUs/)).toBeTruthy()
  expect(screen.getByText('addFuel.totalCost (€)')).toBeTruthy()
  expect(warnsOnLeave()).toBe(false)
  fireEvent.change(field('notes'), { target: { value: 'Adjusted' } })
  expect(warnsOnLeave()).toBe(true)
  fuelApi.update.mockResolvedValue({ data: {} })
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Vehicle detail')
  expect(fuelApi.update).toHaveBeenCalledWith('5', { vehicle_id: 1, notes: 'Adjusted' },
    expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"37"' }) }))
  expect(fuelApi.get).toHaveBeenCalledTimes(1)
  expect(vehicleApi.getHeader).toHaveBeenCalledTimes(1)
})

it.each(['vehicle', 'fuel'])('leaves the edit form if the %s request fails while the other is pending', async failure => {
  const reads = pendingReads()
  open()
  await waitFor(() => expect(fuelApi.get).toHaveBeenCalledWith('5'))
  await act(async () => reads[failure].reject(new Error('Read failed')))
  await screen.findByText('Vehicle list')
  await act(async () => {
    if (failure === 'vehicle') reads.fuel.resolve({ data: entry })
    else reads.vehicle.resolve({ data: header })
  })
  expect(screen.getByText('Vehicle list')).toBeTruthy()
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('common.failedToLoad')
  expect(field('notes')).toBeNull()
  expect(warnsOnLeave()).toBe(false)
})

it.each([
  ['a different vehicle', { vehicle_id: 2 }],
  ['a different record', { id: 6 }],
  ['a missing revision', { revision: undefined }],
])('does not open a fuel edit with %s', async (_, changes) => {
  vehicleApi.getHeader.mockResolvedValue({ data: header })
  fuelApi.get.mockResolvedValue({ data: { ...entry, ...changes } })
  open()
  await screen.findByText('Vehicle list')
  expect(toast.error).toHaveBeenCalledTimes(1)
  expect(field('notes')).toBeNull()
})

it.each(['success', 'failure'])('ignores late %s after switching fuel edit routes', async result => {
  const first = pendingReads()
  const router = open()
  await waitFor(() => expect(fuelApi.get).toHaveBeenCalledWith('5'))
  const next = pendingReads()
  await act(async () => router.navigate('/vehicles/2/fuel/add?edit=6'))
  await act(async () => {
    next.vehicle.resolve({ data: { ...header, id: 2, name: 'Second', distance_unit: 'km' } })
    next.fuel.resolve({ data: { ...entry, id: 6, vehicle_id: 2, notes: 'Second fill', revision: 53 } })
  })
  fireEvent.change(screen.getByDisplayValue('Second fill'), { target: { value: 'Keep my edit' } })
  await act(async () => {
    first.vehicle.resolve({ data: header })
    if (result === 'success') first.fuel.resolve({ data: entry })
    else first.fuel.reject(new Error('Previous edit unavailable'))
  })
  expect(field('notes').value).toBe('Keep my edit')
  expect(toast.error).not.toHaveBeenCalled()
  expect(screen.getByText(/addFuel.odometer \(km\)/)).toBeTruthy()
  expect(warnsOnLeave()).toBe(true)
  fuelApi.update.mockResolvedValue({ data: {} })
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Vehicle detail')
  expect(fuelApi.update).toHaveBeenCalledWith('6', { vehicle_id: 2, notes: 'Keep my edit' },
    expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"53"' }) }))
})

it('drops the old values and edit revision when returning to Add on the same vehicle', async () => {
  vehicleApi.getHeader.mockResolvedValue({ data: header })
  fuelApi.get.mockResolvedValue({ data: entry })
  fuelApi.create.mockResolvedValue({ data: {} })
  const router = open()
  await screen.findByDisplayValue('Saved')
  await act(async () => router.navigate('/vehicles/1/fuel/add'))
  await screen.findByDisplayValue('4200')
  expect(field('notes').value).toBe('')
  expect(field('liters').value).toBe('')
  expect(warnsOnLeave()).toBe(false)
  fireEvent.change(field('liters'), { target: { value: '4' } })
  fireEvent.change(field('price_per_liter'), { target: { value: '6' } })
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Vehicle detail')
  expect(fuelApi.get).toHaveBeenCalledTimes(1)
  expect(fuelApi.create).toHaveBeenCalledOnce()
  expect(fuelApi.create.mock.calls[0][1].headers).not.toHaveProperty('If-Match')
})

it('loads only the vehicle for a new fuel entry and preserves a statement prefill across its delayed response', async () => {
  const pending = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValueOnce(pending.promise)
  const prefill = { date: '2026-04-14', amount: 21.98, currency: 'EUR', vendor: 'Statement vendor' }
  open({ pathname: '/vehicles/1/fuel/add', state: privateNavigationState({ prefill }) })
  await act(async () => pending.resolve({ data: header }))
  expect(vehicleApi.getHeader).toHaveBeenCalledWith('1')
  expect(fuelApi.get).not.toHaveBeenCalled()
  expect(field('mileage').value).toBe('4200')
  expect(field('station_name').value).toBe(prefill.vendor)
  expect(field('date').value).toBe(prefill.date)
  expect(field('total_cost').value).toBe('21.98')
  expect(screen.getByText('addFuel.totalCost (€)')).toBeTruthy()
  expect(warnsOnLeave()).toBe(true)
})
