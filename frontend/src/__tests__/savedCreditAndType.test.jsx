// FIX-050 and FIX-187: a note can be saved on an expense that is a credit, that is zero, or that
// has a type the form does not offer for new records, and the amount and type stay as they were.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import AddVehicleParking from '../pages/vehicles/AddVehicleParking'
import AddVehicleTax from '../pages/vehicles/AddVehicleTax'
import api, { consumableApi, insuranceApi, taxApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'
import { isCredit, lowestAmount } from '../utils/statedAmount'
import { withSavedOption } from '../utils/savedOption'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'EUR', volume_unit: 'liters' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'EUR', symbol: '€' }, symbolFor: () => '€', formatCurrency: String }) }
})
vi.mock('../services/api', () => {
  const resource = () => ({ get: vi.fn(), update: vi.fn(), create: vi.fn() })
  return { default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, attachmentApi: { upload: vi.fn() },
    vehicleApi: { getHeader: vi.fn() }, insuranceApi: { getAll: vi.fn() }, taxApi: resource(), consumableApi: resource() }
})
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })) }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const saved = { id: 5, revision: 1, vehicle_id: 1, date: '2026-03-01', currency: 'EUR', notes: 'Original note' }
const FORMS = {
  // The parking form talks to the shared client directly.
  parking: { page: AddVehicleParking, api: { get: api.get, update: api.put }, record: { parking_type: 'street', location: 'High Street' } },
  tax: { page: AddVehicleTax, api: taxApi, record: { tax_type: 'road_tax' } },
  consumable: { page: AddVehicleConsumable, api: consumableApi, record: { consumable_type: 'tire', quantity: 1 } },
}
let router

async function editNote(name, changes) {
  const { page: Page, api: resource, record } = FORMS[name]
  resource.get.mockResolvedValue({ data: { ...saved, ...record, ...changes } })
  resource.update.mockResolvedValue({ data: {} })
  router = createMemoryRouter([
    { path: `/vehicles/:id/${name}/add`, element: <ConfirmProvider><UnsavedChangesProvider><Page /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [`/vehicles/1/${name}/add?edit=5`] })
  const view = render(<RouterProvider router={router} />)
  const notes = await waitFor(() => {
    const input = view.container.querySelector('[name="notes"]')
    expect(input).toBeTruthy()
    return input
  })
  await act(async () => { fireEvent.change(notes, { target: { value: 'Edited note' } }) })
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })
  await waitFor(() => expect(resource.update).toHaveBeenCalledOnce(), { timeout: 2000 })
  return resource.update.mock.calls[0][1]
}

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Car', revision: 1, distance_unit: 'km', current_mileage: 100 } })
  insuranceApi.getAll.mockResolvedValue({ data: { policies: [] } })
})
afterEach(() => { cleanup(); router?.dispose() })

describe.each(Object.keys(FORMS))('a note saved on a %s expense', (name) => {
  it.each([-20, 0, 31])('keeps an amount of %s', async (amount) => {
    const sent = await editNote(name, { amount })

    expect([sent.amount, sent.notes]).toEqual([amount, 'Edited note'])
  })
})

describe('a note saved on an expense whose type is not offered for new records', () => {
  it.each(['hourly', 'daily', 'permit'])('keeps parking type %s', async (parkingType) => {
    expect((await editNote('parking', { amount: 31, parking_type: parkingType })).parking_type).toBe(parkingType)
  })

  it('keeps tax type insurance', async () => {
    expect((await editNote('tax', { amount: 31, tax_type: 'insurance' })).tax_type).toBe('insurance')
  })
})

describe('the rules behind it', () => {
  it('lets a credit stay a credit, a saved zero stay zero, and asks a payment of anything else', () => {
    expect([lowestAmount({ amount: -20 }, null), lowestAmount(null, { amount: '-5' }), lowestAmount({ amount: 0 }, null),
      lowestAmount({ amount: 31 }, null), lowestAmount(null, null), lowestAmount(null, { amount: '12' })])
      .toEqual([-99999999.99, -99999999.99, 0, 0.01, 0.01, 0.01])
    expect([isCredit({ amount: -1 }, null), isCredit({ amount: 0 }, null), isCredit(null, null)]).toEqual([true, false, false])
  })

  it('adds the saved value to the choices only when it is missing from them', () => {
    const offered = [{ value: 'street', label: 'Street' }]
    expect(withSavedOption(offered, 'hourly', 'Hourly')).toEqual([...offered, { value: 'hourly', label: 'Hourly' }])
    expect(withSavedOption(offered, 'imported_kind', undefined)[1]).toEqual({ value: 'imported_kind', label: 'imported_kind' })
    expect(withSavedOption(offered, 'street', 'x')).toBe(offered)
    expect(withSavedOption(offered, undefined, undefined)).toBe(offered)
  })
})
