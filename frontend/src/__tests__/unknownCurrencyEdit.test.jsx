// FIX-185: saving a note on an expense that has no currency must not give it the profile's currency.
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import AddVehicleParking from '../pages/vehicles/AddVehicleParking'
import AddVehicleRepair from '../pages/vehicles/AddVehicleRepair'
import AddVehicleService from '../pages/vehicles/AddVehicleService'
import AddVehicleTax from '../pages/vehicles/AddVehicleTax'
import api, { consumableApi, insuranceApi, repairApi, serviceApi, taxApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'
import { UNKNOWN_CURRENCY_SYMBOL, formCurrency, withoutUnknownCurrency } from '../utils/entryCurrency'

const PROFILE_CURRENCY = 'GBP'
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: code => (code === 'EUR' ? '€' : '£'), formatCurrency: String }) }
})
vi.mock('../services/api', () => {
  const resource = () => ({ get: vi.fn(), update: vi.fn(), create: vi.fn() })
  return { default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, attachmentApi: { upload: vi.fn() },
    vehicleApi: { getHeader: vi.fn() }, insuranceApi: { getAll: vi.fn() },
    serviceApi: resource(), repairApi: resource(), taxApi: resource(), consumableApi: resource() }
})
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })) }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const saved = { id: 5, revision: 1, vehicle_id: 1, date: '2026-03-01', amount: 31, notes: 'Original note', description: 'Imported expense' }
const FORMS = {
  service: { page: AddVehicleService, api: serviceApi, record: { service_types: ['oil_change'], service_type: 'oil_change' } },
  repair: { page: AddVehicleRepair, api: repairApi, record: { repair_types: ['brakes'], repair_type: 'brakes' } },
  // The parking form talks to the shared client directly.
  parking: { page: AddVehicleParking, api: { get: api.get, update: api.put }, record: { parking_type: 'street', location: 'High Street' } },
  tax: { page: AddVehicleTax, api: taxApi, record: { tax_type: 'road_tax' } },
  consumable: { page: AddVehicleConsumable, api: consumableApi, record: { consumable_type: 'tire', quantity: 1 } },
}
let router

async function editAndSave(name, currency) {
  const { page: Page, api, record } = FORMS[name]
  api.get.mockResolvedValue({ data: { ...saved, ...record, currency } })
  api.update.mockResolvedValue({ data: {} })
  router = createMemoryRouter([
    { path: `/vehicles/:id/${name}/add`, element: <ConfirmProvider><UnsavedChangesProvider><Page /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [`/vehicles/1/${name}/add?edit=5`] })
  const view = render(<StrictMode><RouterProvider router={router} /></StrictMode>)
  const notes = await waitFor(() => {
    const input = view.container.querySelector('[name="notes"]')
    expect(input).toBeTruthy()
    return input
  })
  await act(async () => { fireEvent.change(notes, { target: { value: 'Edited note' } }) })
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })
  await waitFor(() => expect(api.update).toHaveBeenCalledOnce())
  return { payload: api.update.mock.calls[0][1], text: view.container.textContent }
}

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Car', revision: 1, distance_unit: 'km', current_mileage: 100 } })
  insuranceApi.getAll.mockResolvedValue({ data: { policies: [] } })
})
afterEach(() => { cleanup(); router?.dispose() })

describe.each(Object.keys(FORMS))('editing the notes of a %s expense', (name) => {
  it('sends no currency when the expense has none', async () => {
    const { payload } = await editAndSave(name, null)

    expect(payload.notes).toBe('Edited note')
    expect('currency' in payload).toBe(false)
  })

  it('keeps a foreign currency the expense was recorded in', async () => {
    const { payload } = await editAndSave(name, 'EUR')

    expect(payload.currency).toBe('EUR')
  })

  it('keeps the profile currency of an expense recorded in it', async () => {
    const { payload } = await editAndSave(name, PROFILE_CURRENCY)

    expect(payload.currency).toBe(PROFILE_CURRENCY)
  })
})

describe('the currency a form works with', () => {
  it('is the profile currency only for a new expense', () => {
    expect(formCurrency(null, null, 'GBP')).toBe('GBP')
    expect(formCurrency(null, { currency: 'EUR' }, 'GBP')).toBe('EUR')
    expect(formCurrency({ currency: null }, null, 'GBP')).toBe('')
    expect(formCurrency({ currency: 'RON' }, { currency: 'EUR' }, 'GBP')).toBe('RON')
    expect(formCurrency({ currency: null }, { currency: 'EUR' }, 'GBP')).toBe('EUR')
  })

  it('is left out of a save when unknown and has its own symbol', () => {
    expect(withoutUnknownCurrency({ notes: 'x', currency: '' })).toEqual({ notes: 'x' })
    expect(withoutUnknownCurrency({ notes: 'x', currency: 'EUR' })).toEqual({ notes: 'x', currency: 'EUR' })
    expect(UNKNOWN_CURRENCY_SYMBOL).not.toBe('£')
  })
})
