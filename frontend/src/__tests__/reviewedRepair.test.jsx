import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleRepair from '../pages/vehicles/AddVehicleRepair'
import { repairApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getHeader: vi.fn() },
  repairApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => <div>New scan</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const button = name => screen.getByRole('button', { name })
const submit = () => fireEvent.submit(document.querySelector('form'))
const description = 'Brake pads 70.00\nLabour 30.00\nVAT 12.57'
let router

async function open(search = '?receipt=17', kind = 'repair', overrides = {}) {
  const state = search.startsWith('?receipt=') && privateNavigationState({ prefill: {
    date: '2026-05-20', vendor: 'Workshop', currency: 'EUR', amount: '112.57',
    repairDescription: description, ...overrides,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/repair/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleRepair /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4', element: <div>Vehicle details</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/repair/add', search, state }] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  await waitFor(() => expect(document.querySelector('form,[role=alert]')).toBeTruthy())
  if (kind === 'repair') expect(field('shop_name')).toBeTruthy()
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  vehicleApi.getHeader.mockResolvedValue({ data: {
    id: 4, name: 'Van', revision: 12, distance_unit: 'km', current_mileage: 83300,
  } })
  saveExpenseWithReceipt.mockResolvedValue({ receiptPending: true })
})
afterEach(() => {
  cleanup()
  router.dispose()
  localStorage.removeItem('language')
  expect(repairApi.create).not.toHaveBeenCalled()
  expect(repairApi.update).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

it('requires manual types and confirmation, then saves one repair at the invoice total with the existing file', async () => {
  await open()
  expect(field('date').value).toBe('2026-05-20')
  expect(field('shop_name').value).toBe('Workshop')
  expect(field('description').value).toBe(description)
  expect(field('total_cost').valueAsNumber).toBe(112.57)
  expect(screen.getByText(/112\.57 EUR/)).toBeTruthy()
  for (const id of ['root_cause', 'mileage', 'warranty_months', 'warranty_km',
    'parts_cost', 'labor_cost', 'labor_hours']) expect(field(id).value).toBe('')
  expect(document.querySelector('[name="warranty_covered"]').checked).toBe(false)
  expect(screen.queryByText(/New upload|New scan/)).toBeNull()
  expect(screen.queryByRole('button', { pressed: true })).toBeNull()
  expect(button('Save').disabled).toBe(true)
  confirm()
  fireEvent.click(button('Save'))
  expect((await screen.findByRole('alert')).textContent).toBe(english.addRepair.repairTypeRequired)
  fireEvent.click(button('Brakes'))
  expect(field('confirm_receipt').checked).toBe(false)
  fireEvent.click(button('Suspension'))
  confirm()
  change('parts_cost', '70')
  change('labor_cost', '30')
  expect(field('total_cost').valueAsNumber).toBe(112.57)
  expect(button('Save').disabled).toBe(true)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()

  confirm()
  const pending = Promise.withResolvers()
  saveExpenseWithReceipt.mockReturnValueOnce(pending.promise)
  await act(async () => { submit(); submit() })
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'repairs', attachmentId: 17, file: null,
    payload: {
      vehicle_id: 4, date: '2026-05-20', description, shop_name: 'Workshop', currency: 'EUR',
      parts_cost: 70, labor_cost: 30, total_cost: 112.57, repair_type: 'brakes',
      repair_types: ['brakes', 'suspension'], receipt_attachment_id: 17, receipt_revision: 9,
      mileage: null, root_cause: null, warranty_covered: false, warranty_months: null, warranty_km: null,
    },
  })
  expect(operation.payload).not.toHaveProperty('service_types')
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  await act(async () => { pending.resolve({ receiptPending: true }) })
  await screen.findByText('Vehicle details')
})

it('requires a description for a simple receipt, preserving edits and the same intent on retry', async () => {
  await open('?receipt=17', 'repair', { repairDescription: '', amount: '42' })
  fireEvent.click(button('Electrical'))
  change('description', '   ')
  confirm()
  fireEvent.click(button('Save'))
  expect((await screen.findByRole('alert')).textContent).toBe(english.addRepair.descRequired)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('description', 'Replaced fuse')
  change('root_cause', 'Loose wiring')
  change('shop_name', 'Second Garage')
  change('date', '2026-05-21')
  change('total_cost', '43.25')
  change('mileage', '84500')
  confirm()
  fireEvent.click(document.querySelector('[name="warranty_covered"]'))
  expect(button('Save').disabled).toBe(true)
  confirm()
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('RECEIPT_ALREADY_QUEUED'))
  fireEvent.click(button('Save'))
  await screen.findByText(english.receiptReview.pending)
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledTimes(2)
  const [[first], [retry]] = saveExpenseWithReceipt.mock.calls
  expect(retry).toEqual(first)
  expect(retry.payload).toMatchObject({
    repair_types: ['electrical'], description: 'Replaced fuse', root_cause: 'Loose wiring',
    shop_name: 'Second Garage', date: '2026-05-21', total_cost: 43.25, mileage: 84500,
    parts_cost: null, labor_cost: null, warranty_covered: true,
    receipt_attachment_id: 17, receipt_revision: 9,
  })
})

it('does not queue a missing date, invalid amount or truncated warranty', async () => {
  await open()
  fireEvent.click(button('Brakes'))
  change('date', '')
  change('total_cost', '0')
  change('warranty_months', '1.5')
  confirm()
  await act(async () => { submit() })
  expect(screen.getAllByRole('alert')).toHaveLength(3)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('cannot open a service invoice as a repair', async () => {
  await open('?receipt=17', 'service')
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.expired)
  expect(field('description')).toBeNull()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('rejects a save after an owner change', async () => {
  await open()
  fireEvent.click(button('Electrical'))
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it.each(['Cancel', 'Close'])('%s returns to the saved file after confirming discard', async label => {
  await open()
  fireEvent.click(button('Brakes'))
  fireEvent.click(button(label))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('keeps normal upload and automatic totals for a manual repair', async () => {
  await open('')
  expect(field('confirm_receipt')).toBeNull()
  expect(screen.getByText('New upload')).toBeTruthy()
  change('parts_cost', '30')
  change('labor_cost', '70')
  expect(field('total_cost').valueAsNumber).toBe(100)
})
