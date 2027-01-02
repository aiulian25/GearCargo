// FIX-079: an edit of a consumable changes only the purchase or installation fact that was edited.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import { consumableApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((value, part) => value?.[part], translations.en) || key
  return { useTranslation: () => ({ t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: () => '£', formatCurrency: String }) }
})
vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, attachmentApi: { upload: vi.fn() },
  vehicleApi: { getHeader: vi.fn() }, consumableApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() } }))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })) }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const FACT_FIELDS = ['date', 'install_date', 'odometer', 'install_odometer']
const distinct = { date: '2026-03-01', install_date: '2026-03-05', odometer: 1000, install_odometer: 1200 }
const together = { date: '2026-03-01', install_date: '2026-03-01', odometer: 1000, install_odometer: 1000 }
const notInstalled = { date: '2026-03-01', install_date: null, odometer: 1000, install_odometer: null }
let router

async function open(path, facts) {
  consumableApi.get.mockResolvedValue({ data: { id: 5, revision: 1, vehicle_id: 1, consumable_type: 'tire', quantity: 1,
    amount: 31, currency: 'GBP', notes: 'Original note', ...facts } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/consumable/add', element: <ConfirmProvider><UnsavedChangesProvider><AddVehicleConsumable /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [path] })
  const view = render(<RouterProvider router={router} />)
  await waitFor(() => expect(view.container.querySelector('[name="notes"]')).toBeTruthy())
  return view
}
const type = (view, name, value) => act(async () => { fireEvent.change(view.container.querySelector(`[name="${name}"]`), { target: { value } }) })
async function saveEdit(view) {
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })
  await waitFor(() => expect(consumableApi.update).toHaveBeenCalledOnce())
  const payload = consumableApi.update.mock.calls[0][1]
  return Object.fromEntries(FACT_FIELDS.filter(field => field in payload).map(field => [field, payload[field]]))
}

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Car', revision: 1, distance_unit: 'km', current_mileage: 1850 } })
  consumableApi.update.mockResolvedValue({ data: {} })
  consumableApi.create.mockResolvedValue({ data: {} })
})
afterEach(() => { cleanup(); router?.dispose() })

it.each([['four different facts', distinct], ['no installation facts', notInstalled], ['shared facts', together]])(
  'a notes edit sends no date and no reading for an item with %s', async (_name, facts) => {
    const view = await open('/vehicles/1/consumable/add?edit=5', facts)
    await type(view, 'notes', 'Edited note')

    expect(await saveEdit(view)).toEqual({})
    expect(consumableApi.update.mock.calls[0][1].notes).toBe('Edited note')
  })

it('a changed date moves the purchase only when the installation has its own date', async () => {
  const view = await open('/vehicles/1/consumable/add?edit=5', distinct)
  await type(view, 'date', '2026-03-02')

  expect(await saveEdit(view)).toEqual({ date: '2026-03-02' })
})

it('a changed reading moves the installation only when the purchase has its own reading', async () => {
  const view = await open('/vehicles/1/consumable/add?edit=5', distinct)
  expect(view.container.querySelector('[name="odometer"]').value).toBe('1200')
  await type(view, 'odometer', '1300')

  expect(await saveEdit(view)).toEqual({ install_odometer: 1300 })
})

it('changes both facts where they were the same', async () => {
  const view = await open('/vehicles/1/consumable/add?edit=5', together)
  await type(view, 'date', '2026-03-02')
  await type(view, 'odometer', '1100')

  expect(await saveEdit(view)).toEqual({ date: '2026-03-02', install_date: '2026-03-02', odometer: 1100, install_odometer: 1100 })
})

it('does not give an item installation facts it never had', async () => {
  const view = await open('/vehicles/1/consumable/add?edit=5', notInstalled)
  await type(view, 'date', '2026-03-02')
  await type(view, 'odometer', '1100')

  expect(await saveEdit(view)).toEqual({ date: '2026-03-02', odometer: 1100 })
})

it('sends nothing for a value that was changed and put back', async () => {
  const view = await open('/vehicles/1/consumable/add?edit=5', distinct)
  await type(view, 'date', '2026-03-02')
  await type(view, 'date', '2026-03-01')
  await type(view, 'notes', 'Edited note')

  expect(await saveEdit(view)).toEqual({})
})

it('a new item still takes both facts from the one date and reading', async () => {
  const view = await open('/vehicles/1/consumable/add', {})
  await type(view, 'date', '2026-04-01')
  await type(view, 'odometer', '1900')
  await act(async () => { fireEvent.submit(view.container.querySelector('form')) })

  await waitFor(() => expect(consumableApi.create).toHaveBeenCalledOnce())
  expect(consumableApi.create.mock.calls[0][0]).toMatchObject({ date: '2026-04-01', install_date: '2026-04-01', odometer: 1900, install_odometer: 1900 })
})
