import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import english from '../i18n/locale-en'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import AddVehicleTax from '../pages/vehicles/AddVehicleTax'
import { fuelApi, insuranceApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState, readPrivateNavigationState } from '../utils/privateNavigation'

vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, volume_unit: 'liters' } }) }))
vi.mock('../services/api', () => ({
  default: {}, fuelApi: { create: vi.fn() }, consumableApi: {}, taxApi: {},
  insuranceApi: { getAll: vi.fn() }, vehicleApi: { getHeader: vi.fn(), getAll: vi.fn() },
}))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))

const owner = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const van = { id: 4, name: 'Blue van', archived: false, current_mileage: 4200, distance_unit: 'miles' }
let router

function open(kind, snapshot) {
  const state = { dashboardEntry: true, ...(snapshot && privateNavigationState({ dashboardVehicle: snapshot })) }
  router = createMemoryRouter([
    { path: '/', element: <p>Dashboard return</p> },
    { path: '/vehicles', element: <p>Vehicle list</p> },
    { path: '/vehicles/:id', element: <p>Vehicle details</p> },
    { path: '/vehicles/:id/consumables', element: <p>Consumables</p> },
    { path: '/vehicles/:id/fuel/add', element: <AddVehicleFuel /> },
    { path: '/vehicles/:id/consumable/add', element: <AddVehicleConsumable /> },
    { path: '/vehicles/:id/tax/add', element: <AddVehicleTax /> },
  ], { initialEntries: ['/', { pathname: `/vehicles/4/${kind}/add`, state }] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  return state
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  getBoundIdentity.mockReturnValue(owner)
  vehicleApi.getHeader.mockResolvedValue({ data: van })
})
afterEach(() => {
  cleanup()
  router.dispose()
  localStorage.removeItem('language')
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it('shows the current vehicle on the consumable form and returns home on Close', async () => {
  const state = open('consumable', { ...van, name: 'Old name' })
  await screen.findByText(van.name)
  expect(vehicleApi.getHeader).toHaveBeenCalledExactlyOnceWith('4')
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
  expect(readPrivateNavigationState(state)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: english.common.close }))
  await screen.findByText('Dashboard return')
})

it('lets the driver check and remove an offline consumable attachment before saving', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  open('consumable', van)
  await screen.findByText(van.name)
  const file = new File(['receipt'], 'new-wipers.pdf', { type: 'application/pdf' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [file] } })
  expect(screen.getByText(file.name)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: english.receipt.remove }))
  expect(screen.queryByText(file.name)).toBeNull()
})

it('uses a one-time private snapshot offline without a previous vehicle visit and waits for durable save', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  fuelApi.create.mockRejectedValueOnce(new Error('Queue unavailable')).mockRejectedValueOnce({
    code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } },
  })
  const state = open('fuel', van)
  await screen.findByDisplayValue('4200')
  expect(screen.getAllByText(van.name).length).toBeGreaterThan(0)
  expect(readPrivateNavigationState(state)).toBeNull()
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  fireEvent.change(document.querySelector('[name="liters"]'), { target: { value: '4' } })
  fireEvent.change(document.querySelector('[name="price_per_liter"]'), { target: { value: '6' } })
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Queue unavailable')
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Dashboard return')
  const [failed, queued] = fuelApi.create.mock.calls
  expect(queued[0]).toMatchObject({ vehicle_id: 4, mileage: 4200 })
  expect(queued[1].headers['Idempotency-Key']).toBeTruthy()
  expect(queued).toEqual(failed)
})

it('uses the active vehicle list after an offline reload and tolerates an uncached optional tax policy list', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 5, name: 'Wrong car' }, van] } })
  insuranceApi.getAll.mockRejectedValue({ code: 'ERR_NETWORK' })
  open('tax')
  await screen.findByText(english.receiptReview.taxPoliciesOffline)
  expect(screen.getAllByText(van.name).length).toBeGreaterThan(0)
  expect(vehicleApi.getAll).toHaveBeenCalledOnce()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  expect(insuranceApi.getAll).toHaveBeenCalledExactlyOnceWith('4')
})

it('does not treat a policy server error as an offline cache miss', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  insuranceApi.getAll.mockRejectedValue({ code: 'ERR_NETWORK', response: { status: 403 } })
  const state = open('tax', van)
  expect((await screen.findByRole('alert')).textContent).toBe(english.common.failedToLoad)
  expect(readPrivateNavigationState(state)).toBeNull()
  expect(document.querySelector('form')).toBeNull()
})

it.each([
  ['archived', { ...van, archived: true }],
  ['mismatched', { ...van, id: 7 }],
  ['unnamed', { ...van, name: ' ' }],
])('refuses a stale shortcut if the fresh vehicle is %s', async (_, data) => {
  vehicleApi.getHeader.mockResolvedValue({ data })
  open('fuel')
  expect((await screen.findByRole('alert')).textContent).toBe(english.dashboardLayout.vehicleUnavailable)
  expect(document.querySelector('form')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: english.nav.home }))
  await screen.findByText('Dashboard return')
})

it.each([
  ['absent from the active list', null],
  ['archived in a private handoff', { ...van, archived: true }],
  ['not the one in the private handoff', { ...van, id: 5 }],
])('will not revive a stale header offline when the vehicle is %s', async (_, snapshot) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })
  const state = open('fuel', snapshot)
  expect((await screen.findByRole('alert')).textContent).toBe(english.dashboardLayout.vehicleUnavailable)
  expect(readPrivateNavigationState(state)).toBeNull()
  expect(document.querySelector('form')).toBeNull()
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
})

it.each(['loading', 'editing'])('discards a shortcut when the account changes while %s', async phase => {
  const read = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValue(read.promise)
  open('fuel')
  if (phase === 'editing') {
    read.resolve({ data: van })
    await screen.findByDisplayValue('4200')
  }
  await act(async () => {
    getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
    window.dispatchEvent(new Event('offline-identity-changed'))
    if (phase === 'loading') read.resolve({ data: van })
  })
  expect((await screen.findByRole('alert')).textContent).toBe(english.auth.sessionExpired)
  expect(document.querySelector('form')).toBeNull()
})
