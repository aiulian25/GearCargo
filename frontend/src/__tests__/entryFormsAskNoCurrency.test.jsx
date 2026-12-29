import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { fuelApi, vehicleApi } from '../services/api'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import { privateNavigationState, readPrivateNavigationState } from '../utils/privateNavigation'

const { session, mutation } = vi.hoisted(() => ({
  session: {
    user: { currency: 'GBP', volume_unit: 'liters' },
    identity: { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) },
    symbols: { GBP: '£', EUR: '€' },
  },
  mutation: { capture: vi.fn(), options: () => ({}) },
}))
vi.mock('../services/api', () => ({ fuelApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() }, vehicleApi: { getHeader: vi.fn() } }))
vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: () => session.identity, requireCurrentIdentity: vi.fn(), workerMessage: vi.fn(),
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: session.user }) }))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => key }),
  useCurrency: () => ({
    currency: { code: session.user.currency, symbol: session.symbols[session.user.currency] },
    symbolFor: code => session.symbols[code || session.user.currency],
  }),
}))
vi.mock('../hooks/useMutationIntent', () => ({ useMutationIntent: () => mutation }))
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: () => () => true }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))

const ADD_FUEL_PATH = '/vehicles/1/fuel/add'
const VEHICLE = { id: 1, name: 'Daily', make: 'Fixture', model: 'Car', distance_unit: 'km', current_mileage: 84312 }
const STATEMENT_ROW = { date: '2026-10-01', amount: 60, currency: 'EUR', vendor: 'Station abroad' }
const LITERS = '40'
const PRICE_PER_LITER = '1.5'

function renderForm(navigationState = null, search = '') {
  return render(<MemoryRouter initialEntries={[{ pathname: ADD_FUEL_PATH, search, state: navigationState }]}>
    <Routes>
      <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
      <Route path="/vehicles/1/search" element={<p>Documents</p>} />
      <Route path="*" element={<p>Destination</p>} />
    </Routes>
  </MemoryRouter>)
}
async function fillAndSave(view) {
  const input = name => waitFor(() => {
    const element = view.container.querySelector(`[name="${name}"]`)
    expect(element).toBeTruthy()
    return element
  })
  fireEvent.change(await input('liters'), { target: { value: LITERS } })
  fireEvent.change(await input('price_per_liter'), { target: { value: PRICE_PER_LITER } })
  fireEvent.submit(view.container.querySelector('form'))
}
const savedCurrency = () => waitFor(() => {
  expect(fuelApi.create).toHaveBeenCalled()
  return fuelApi.create.mock.calls[0][0].currency
})

beforeEach(() => {
  vi.clearAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: VEHICLE })
  fuelApi.create.mockResolvedValue({ data: {} })
})
afterEach(cleanup)

it('asks for no currency and saves a new entry in the currency of the profile', async () => {
  const view = renderForm()
  await fillAndSave(view)

  expect(await savedCurrency()).toBe(session.user.currency)
  expect(view.container.querySelector('[name="currency"]')).toBeNull()
})

it('keeps the currency of the bank statement row an entry is drafted from', async () => {
  const view = renderForm(privateNavigationState({ prefill: STATEMENT_ROW }))
  await waitFor(() => expect(view.container.textContent).toContain(`addFuel.totalCost (${session.symbols[STATEMENT_ROW.currency]})`))
  await fillAndSave(view)

  expect(await savedCurrency()).toBe(STATEMENT_ROW.currency)
})

function reviewedReceipt(overrides = {}) {
  return privateNavigationState({ prefill: {
    ...STATEMENT_ROW, amount: '62.15',
    receipt: { vehicleId: 1, attachmentId: 17, revision: 9, unit: 'liters', fuelVolume: '40', unitPrice: '1.5', ...overrides },
  } })
}

it('consumes the review only once, retains the explicit foreign total and clears it at account change', async () => {
  const state = reviewedReceipt()
  const view = renderForm(state, '?receipt=17')
  await view.findByText('receiptReview.attached')
  expect(readPrivateNavigationState(state)).toBeNull()
  expect(view.container.textContent).toContain('addFuel.totalCost (€)')
  expect(view.container.querySelector('#station_name').value).toBe(STATEMENT_ROW.vendor)
  expect(view.container.querySelector('#date').value).toBe(STATEMENT_ROW.date)
  fireEvent.change(view.container.querySelector('#liters'), { target: { value: LITERS } })
  fireEvent.change(view.container.querySelector('#price_per_liter'), { target: { value: PRICE_PER_LITER } })
  expect(view.container.querySelector('#total_cost').value).toBe('62.15')
  const original = session.identity
  try {
    session.identity = { ...original, generation: 'f'.repeat(64) }
    act(() => window.dispatchEvent(new Event('offline-identity-changed')))
    await view.findByText('receiptReview.expired')
    expect(view.container.querySelector('form')).toBeNull()
    expect(fuelApi.create).not.toHaveBeenCalled()
  } finally {
    session.identity = original
  }
})

it.each(['reload', 'vehicle', 'attachment', 'archived', 'missing ID'])(
  'offers recovery without exposing the reviewed values after %s', async reason => {
    const state = reason === 'reload' ? null : reviewedReceipt(reason === 'vehicle' ? { vehicleId: 9 } : {})
    if (reason === 'archived') vehicleApi.getHeader.mockResolvedValue({ data: { ...VEHICLE, archived: true } })
    const view = renderForm(state, reason === 'missing ID' ? '' : reason === 'attachment' ? '?receipt=19' : '?receipt=17')
    await view.findByText('receiptReview.expired')
    expect(view.container.querySelector('form')).toBeNull()
    expect(readPrivateNavigationState(state)).toBeNull()
    fireEvent.click(view.getByText('shareTarget.viewDocuments'))
    expect(await view.findByText('Documents')).toBeTruthy()
    expect(fuelApi.create).not.toHaveBeenCalled()
  },
)
