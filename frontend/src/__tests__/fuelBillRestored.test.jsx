// FIX-186: a fuel quantity or price typed away and back brings back the saved bill.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import { fuelApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

const session = vi.hoisted(() => ({ user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: session.user }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: () => '£', formatCurrency: String }) }
})
vi.mock('../services/api', () => ({ default: {}, attachmentApi: { upload: vi.fn() }, vehicleApi: { getHeader: vi.fn() },
  fuelApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() } }))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })) }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const FILL = { id: 5, revision: 1, vehicle_id: 1, date: '2026-03-01', odometer: 1000, liters: 40, price_per_liter: 1.5,
  total_price: 60, amount: 60, full_tank: true, currency: 'GBP', notes: 'Original note' }
let router, view

async function open(saved = {}) {
  fuelApi.get.mockResolvedValue({ data: { ...FILL, ...saved } })
  fuelApi.update.mockResolvedValue({ data: {} })
  router = createMemoryRouter([
    { path: '/vehicles/:id/fuel/add', element: <ConfirmProvider><UnsavedChangesProvider><AddVehicleFuel /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: ['/vehicles/1/fuel/add?edit=5'] })
  view = render(<RouterProvider router={router} />)
  await input('liters')
}
const input = name => waitFor(() => {
  const element = view.container.querySelector(`[name="${name}"]`)
  expect(element).toBeTruthy()
  return element
})
const type = async (name, value) => { const element = await input(name); await act(async () => { fireEvent.change(element, { target: { value } }) }) }
const total = async () => Number((await input('total_cost')).value)
async function save() {
  await type('notes', 'Edited note')
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })
  await waitFor(() => expect(fuelApi.update).toHaveBeenCalledOnce())
  return fuelApi.update.mock.calls[0][1]
}

beforeEach(() => {
  vi.resetAllMocks()
  session.user = { id: 1, currency: 'GBP', volume_unit: 'liters' }
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Car', revision: 1, distance_unit: 'km', current_mileage: 1000 } })
})
afterEach(() => { cleanup(); router?.dispose() })

it.each([
  ['the quantity', 'liters', '4', '40', 6],
  ['the unit price', 'price_per_liter', '1.6', '1.5', 64],
])('brings the saved bill back when %s is typed away and back', async (_field, name, away, back, intermediate) => {
  await open()

  await type(name, away)
  expect(await total()).toBe(intermediate)
  await type(name, back)

  expect(await total()).toBe(60)
  const sent = await save()
  expect('total_cost' in sent || 'liters' in sent || 'price_per_liter' in sent).toBe(false)
  expect(sent.notes).toBe('Edited note')
})

it.each([
  ['a discounted bill', 58],
  ['a free fill', 0],
  ['a credit', -5],
])('brings back %s, which is not quantity times price', async (_case, bill) => {
  await open({ total_price: bill, amount: bill })

  await type('liters', '4')
  await type('liters', '40')

  expect(await total()).toBe(bill)
})

it('keeps a total the person typed while the quantity was different', async () => {
  await open()

  await type('liters', '4')
  await type('total_cost', '7')
  await type('liters', '40')

  expect(await total()).toBe(7)
  expect((await save()).total_cost).toBe(7)
})

it('keeps the calculated total while the quantity is still different or missing', async () => {
  await open()

  await type('liters', '4')
  await type('liters', '')

  expect(await total()).toBe(6)
})

it('brings the saved bill back for a quantity shown in gallons', async () => {
  session.user = { id: 1, currency: 'GBP', volume_unit: 'gallons', country_preference: 'GB' }
  await open({ liters: 45.46, price_per_liter: 1.5, total_price: 68.19, amount: 68.19 })
  const shown = (await input('liters')).value

  await type('liters', '5')
  expect(await total()).not.toBe(68.19)
  await type('liters', shown)

  expect(await total()).toBe(68.19)
})
