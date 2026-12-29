import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleService from '../pages/vehicles/AddVehicleService'
import { serviceApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getHeader: vi.fn() },
  serviceApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => <div>New scan</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const button = name => screen.getByRole('button', { name })
const submit = () => fireEvent.submit(document.querySelector('form'))
const description = 'Oil change 70.00\nAir filter 30.00\nVAT 12.57'
let router

async function open(search = '?receipt=17', kind = 'service') {
  const state = search.startsWith('?receipt=') && privateNavigationState({ prefill: {
    date: '2026-05-20', vendor: 'Workshop', currency: 'EUR', amount: '112.57',
    serviceDescription: description,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/service/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleService /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4', element: <div>Vehicle details</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/service/add', search, state }] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  await waitFor(() => expect(document.querySelector('form,[role=alert]')).toBeTruthy())
  if (kind === 'service') expect(field('shop_name')).toBeTruthy()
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
  expect(serviceApi.create).not.toHaveBeenCalled()
  expect(serviceApi.update).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

it('uses the final invoice total once, with the existing document and only manually selected service types', async () => {
  await open()
  expect(field('date').value).toBe('2026-05-20')
  expect(field('description').value).toBe(description)
  expect(field('shop_name').value).toBe('Workshop')
  expect(field('total_cost').valueAsNumber).toBe(112.57)
  expect(screen.getByText(/112\.57 EUR/)).toBeTruthy()
  for (const id of ['mileage', 'next_due_date', 'parts_cost', 'labor_cost', 'work_order_number',
    'labor_hours', 'warranty_months', 'warranty_km', 'warranty_expires']) expect(field(id).value).toBe('')
  expect(screen.queryByText(/New upload|New scan/)).toBeNull()
  expect(screen.queryByRole('button', { pressed: true })).toBeNull()
  expect(button('Save').disabled).toBe(true)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  confirm()
  fireEvent.click(button('Save'))
  expect((await screen.findByRole('alert')).textContent).toBe(english.addService.typeRequired)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  fireEvent.click(button('Oil Change'))
  expect(field('confirm_receipt').checked).toBe(false)
  fireEvent.click(button('Air Filter'))
  expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(2)
  confirm()
  change('parts_cost', '30')
  change('labor_cost', '70')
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
    resource: 'services', attachmentId: 17, file: null,
    payload: {
      vehicle_id: 4, date: '2026-05-20', description, shop_name: 'Workshop', currency: 'EUR',
      parts_cost: 30, labor_cost: 70, total_cost: 112.57, service_type: 'oil_change',
      service_types: ['oil_change', 'air_filter'], receipt_attachment_id: 17, receipt_revision: 9,
      mileage: null, next_due_date: null, warranty_months: null, warranty_km: null, warranty_expires: null,
    },
  })
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  await act(async () => { pending.resolve({ receiptPending: true }) })
  await screen.findByText('Vehicle details')
})

it('keeps edits, the original attachment and the same save intent across retries', async () => {
  await open()
  fireEvent.click(button('Inspection'))
  change('date', '2026-05-21')
  change('shop_name', 'Local Garage')
  change('description', 'Inspection')
  change('total_cost', '125.20')
  change('labor_cost', '100')
  change('mileage', '83304')
  change('next_due_date', '2027-05-20')
  change('warranty_months', '12')
  change('warranty_km', '15000')
  change('warranty_expires', '2027-05-21')
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('RECEIPT_ALREADY_QUEUED'))
  confirm()
  fireEvent.click(button('Save'))
  expect((await screen.findByRole('alert')).textContent).toBe(english.receiptReview.pending)
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  const [[first], [retry]] = saveExpenseWithReceipt.mock.calls
  expect(retry).toEqual(first)
  expect(retry.payload).toMatchObject({
    date: '2026-05-21', description: 'Inspection', shop_name: 'Local Garage', total_cost: 125.2,
    service_types: ['inspection'], receipt_attachment_id: 17, receipt_revision: 9,
    mileage: 83304, next_due_date: '2027-05-20', warranty_months: 12,
    warranty_km: 15000, warranty_expires: '2027-05-21',
  })
})

it('rejects missing dates and totals outside positive two-decimal invoice amounts before queueing', async () => {
  await open()
  fireEvent.click(button('Inspection'))
  for (const value of ['', '0', '-1', '3.555', '100000000']) {
    change('total_cost', value)
    confirm()
    await act(async () => { submit() })
    expect(screen.getByRole('alert').textContent).toBe(english.addFuel.invalidAmount)
  }
  change('total_cost', '50.00')
  change('date', '')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert').textContent).toBe(english.addService.dateRequired)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('does not truncate manually entered readings, warranty or cost fields', async () => {
  await open()
  fireEvent.click(button('Inspection'))
  change('mileage', '250.1')
  change('parts_cost', '12.345')
  change('labor_cost', '100000000')
  change('labor_hours', '1000')
  change('warranty_months', '1.5')
  change('warranty_km', '1e4')
  confirm()
  await act(async () => { submit() })
  expect(screen.getAllByRole('alert')).toHaveLength(6)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('blocks a save on an owner change even before the identity notification arrives', async () => {
  await open()
  fireEvent.click(button('Inspection'))
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  await act(async () => { window.dispatchEvent(new Event('offline-identity-changed')) })
  expect(field('description')).toBeNull()
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.expired)
})

it('cannot turn a reviewed fuel receipt into a service by changing the destination route', async () => {
  await open('?receipt=17', 'fuel')
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.expired)
  expect(field('shop_name')).toBeNull()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it.each(['Cancel', 'Close'])('%s honours the unsaved changes prompt and returns to the saved invoice', async label => {
  await open()
  fireEvent.click(button('Oil Change'))
  change('next_due_date', '2027-05-20')
  fireEvent.click(button(label))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.stay))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(field('next_due_date').value).toBe('2027-05-20')
  fireEvent.click(button(label))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('keeps normal upload and parts plus labour calculation for a manual service', async () => {
  await open('')
  expect(field('confirm_receipt')).toBeNull()
  expect(screen.getByText('New upload')).toBeTruthy()
  change('parts_cost', '30')
  change('labor_cost', '70')
  expect(field('total_cost').valueAsNumber).toBe(100)
})

it('keeps a saved total and service selection when opening an existing service', async () => {
  serviceApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', service_types: ['inspection'],
    garage_name: 'Main garage', description: 'Stored description', parts_cost: 60, labor_cost: 40, amount: 118,
  } })
  await open('?edit=8')
  expect(field('confirm_receipt')).toBeNull()
  expect(button('Inspection').getAttribute('aria-pressed')).toBe('true')
  expect(field('shop_name').value).toBe('Main garage')
  expect(field('description').value).toBe('Stored description')
  expect(field('total_cost').valueAsNumber).toBe(118)
})
