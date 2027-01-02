// FIX-041: an expense drafted from a statement row keeps the statement's amount, its sign included.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import AddVehicleRepair from '../pages/vehicles/AddVehicleRepair'
import AddVehicleService from '../pages/vehicles/AddVehicleService'
import { fuelApi, repairApi, serviceApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'
import { privateNavigationState } from '../utils/privateNavigation'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: () => '€', formatCurrency: String }) }
})
vi.mock('../services/api', () => {
  const resource = () => ({ get: vi.fn(), update: vi.fn(), create: vi.fn() })
  return { default: {}, attachmentApi: { upload: vi.fn() }, vehicleApi: { getHeader: vi.fn() },
    fuelApi: resource(), serviceApi: resource(), repairApi: resource() }
})
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })) }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const REFUND = -20
const DEBIT = 62.15
const FORMS = {
  fuel: { page: AddVehicleFuel, api: fuelApi, fill: { mileage: '5000', liters: '40', price_per_liter: '1.5' }, calculated: 60 },
  service: { page: AddVehicleService, api: serviceApi, fill: { parts_cost: '10' }, choose: 'Oil Change', calculated: 10 },
  repair: { page: AddVehicleRepair, api: repairApi, fill: { parts_cost: '10', description: 'Brake pads' }, choose: 'Brakes', calculated: 10 },
}

let router

async function draft(name, amount, { editTotal } = {}) {
  const { page: Page, api, fill, choose } = FORMS[name]
  api.create.mockResolvedValue({ data: {} })
  const state = amount === undefined ? null : privateNavigationState({
    prefill: { date: '2026-03-01', amount, currency: 'EUR', vendor: 'Garage' },
    reconciliationReturnTo: '/reconciliation?batch=1',
  })
  router = createMemoryRouter([
    { path: `/vehicles/:id/${name}/add`, element: <ConfirmProvider><UnsavedChangesProvider><Page /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [{ pathname: `/vehicles/1/${name}/add`, state }] })
  const view = render(<RouterProvider router={router} />)
  const input = fieldName => waitFor(() => {
    const element = view.container.querySelector(`[name="${fieldName}"]`)
    expect(element).toBeTruthy()
    return element
  })
  for (const [fieldName, value] of Object.entries(fill)) {
    const element = await input(fieldName)
    await act(async () => { fireEvent.change(element, { target: { value } }) })
  }
  if (choose) await act(async () => { fireEvent.click(screen.getByRole('button', { name: choose })) })
  if (editTotal !== undefined) {
    const total = await input('total_cost')
    await act(async () => { fireEvent.change(total, { target: { value: editTotal } }) })
  }
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce())
  return Number(api.create.mock.calls[0][0].total_cost)
}

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Car', revision: 1, distance_unit: 'km', current_mileage: 100 } })
})
afterEach(() => { cleanup(); router?.dispose() })

describe.each(Object.keys(FORMS))('a %s draft opened from a statement row', (name) => {
  it('saves a refund as the refund it is after the other fields are filled in', async () => {
    expect(await draft(name, REFUND)).toBe(REFUND)
  })

  it('saves a charge at the statement amount when quantity and price give another total', async () => {
    expect(await draft(name, DEBIT)).toBe(DEBIT)
  })

  it('saves the total the person typed over the statement amount', async () => {
    expect(await draft(name, REFUND, { editTotal: '-18.5' })).toBe(-18.5)
  })

  it('still calculates the total of an ordinary new expense', async () => {
    expect(await draft(name, undefined)).toBe(FORMS[name].calculated)
  })
})
