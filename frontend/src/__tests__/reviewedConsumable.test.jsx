import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import { consumableApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: {}, consumableApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
  vehicleApi: { getHeader: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const button = name => screen.getByRole('button', { name })
const submit = () => fireEvent.submit(document.querySelector('form'))
let router
let reviewing

async function open(search = '?receipt=17', kind = 'consumable', overrides = {}) {
  reviewing = search.startsWith('?receipt=')
  const prefill = reviewing ? {
    consumableDescription: 'Wiper set', date: '2026-05-20', currency: 'EUR', amount: '22.57',
    ...overrides,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } : overrides
  const state = Object.keys(prefill).length ? privateNavigationState({ prefill }) : null
  router = createMemoryRouter([
    { path: '/vehicles/:id/consumable/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleConsumable /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4/consumables', element: <div>Vehicle parts</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/consumable/add', search, state }] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  await waitFor(() => expect(document.querySelector('form,[role=alert]')).toBeTruthy())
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
  vi.useRealTimers()
  vi.restoreAllMocks()
  router.dispose()
  localStorage.removeItem('language')
  if (reviewing) {
    expect(consumableApi.create).not.toHaveBeenCalled()
    expect(consumableApi.update).not.toHaveBeenCalled()
  }
  vi.resetAllMocks()
})

async function save() {
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle parts')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'consumables', attachmentId: 17, file: null,
    payload: { vehicle_id: 4, currency: 'EUR', receipt_attachment_id: 17, receipt_revision: 9 },
  })
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  return operation.payload
}

it('only adopts the reviewed item, date, amount and currency, leaving wear and warranty unset', async () => {
  const item = '4 premium tyres 60,000 km 24 months warranty'
  await open('?receipt=17', 'consumable', {
    consumableDescription: '  ' + item + '  ', consumable_type: 'tire', vendor: 'Tyre Centre', brand: 'Unverified',
    quantity: 4, odometer: 1, expected_lifespan_km: 60000, expected_lifespan_months: 12, warranty_months: 24,
  })
  expect(field('description').value).toBe(item)
  expect(screen.getByText(english.receiptReview.consumableHelp)).toBeTruthy()
  expect(screen.getByLabelText(english.receiptReview.confirmConsumable)).toBe(field('confirm_receipt'))
  expect(field('consumable_type').selectedOptions[0].textContent).toBe(english.receiptReview.chooseConsumableType)
  expect(field('date').value).toBe('2026-05-20')
  expect(field('amount').valueAsNumber).toBe(22.57)
  expect(field('amount').labels[0].textContent).toContain('€')
  expect(field('quantity').valueAsNumber).toBe(1)
  expect(screen.queryByText('New upload')).toBeNull()
  for (const name of ['consumable_type', 'brand', 'notes', 'odometer', 'expected_lifespan_km',
    'expected_lifespan_months', 'warranty_months']) expect(field(name).value).toBe('')
  expect(button('Save').disabled).toBe(true)
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.consumableTypeRequired)
  change('consumable_type', 'tire')
  expect(field('confirm_receipt').checked).toBe(false)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  const payload = await save()
  expect(payload).toMatchObject({
    date: '2026-05-20', install_date: '2026-05-20', description: item, amount: 22.57, quantity: 1, consumable_type: 'tire',
    brand: null, notes: null, odometer: null, install_odometer: null,
    expected_lifespan_km: null, expected_lifespan_months: null, warranty_months: null,
  })
})

it('keeps the amount for the chosen items once when entering quantity and optional wear fields', async () => {
  await open()
  change('consumable_type', 'wipers')
  change('description', '  Left and right wipers  ')
  change('date', '2026-05-19')
  change('brand', 'Blades')
  change('notes', 'Paid by card')
  change('amount', '16.42')
  change('quantity', '2')
  change('odometer', '83308')
  change('expected_lifespan_km', '30000')
  change('expected_lifespan_months', '15')
  confirm()
  change('warranty_months', '24')
  expect(button('Save').disabled).toBe(true)
  expect(field('amount').valueAsNumber).toBe(16.42)
  const payload = await save()
  expect(payload).toMatchObject({
    description: 'Left and right wipers', amount: 16.42, quantity: 2, brand: 'Blades', notes: 'Paid by card',
    date: '2026-05-19', install_date: '2026-05-19', odometer: 83308, install_odometer: 83308, expected_lifespan_km: 30000,
    expected_lifespan_months: 15, warranty_months: 24,
  })
})

it('rejects empty descriptions, implausible dates, tiny and invalid totals before queueing', async () => {
  await open()
  change('consumable_type', 'battery')
  change('description', '   ')
  for (const [date, amount] of [['', '-1'], ['1899-12-31', '0'], ['9999-01-01', '3.333'], ['', '100000000']]) {
    change('date', date)
    change('amount', amount)
    confirm()
    await act(async () => { submit() })
    expect(screen.getAllByRole('alert')).toHaveLength(3)
    expect(screen.getByText(english.receiptReview.descriptionRequired)).toBeTruthy()
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('uses the UTC calendar to check a purchase exactly 50 years after a leap day', async () => {
  vi.setSystemTime(new Date('2028-02-29T23:59:00Z'))
  await open()
  change('consumable_type', 'other')
  change('date', '2078-03-01')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert').textContent).toBe(english.validation.invalidDate)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('date', '2078-02-28')
  expect((await save()).date).toBe('2078-02-28')
})

it('rejects a saved document intended for another expense type', async () => {
  await open('?receipt=17', 'service')
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.expired)
  expect(field('description')).toBeNull()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('rejects nonpositive quantity or wear limits and does not truncate readings or warranty', async () => {
  await open()
  change('consumable_type', 'battery')
  change('quantity', '0')
  change('expected_lifespan_km', '0')
  change('expected_lifespan_months', '12.5')
  change('odometer', '1e2')
  change('warranty_months', '2147483648')
  confirm()
  await act(async () => { submit() })
  expect(screen.getAllByRole('alert')).toHaveLength(5)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('coalesces duplicate taps and retains the same receipt and save intent on retry', async () => {
  await open()
  change('consumable_type', 'wipers')
  confirm()
  const pending = Promise.withResolvers()
  saveExpenseWithReceipt.mockReturnValueOnce(pending.promise)
  await act(async () => { submit(); submit() })
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  await act(async () => { pending.reject(new Error('RECEIPT_ALREADY_QUEUED')) })
  await screen.findByText(english.receiptReview.pending)
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle parts')
  const [[first], [retry]] = saveExpenseWithReceipt.mock.calls
  expect(retry).toEqual(first)
})

it('rejects a save if the owner changes before receiving the notification', async () => {
  await open()
  change('consumable_type', 'wipers')
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it.each(['Cancel', 'Close'])('%s returns to the saved document without creating an expense', async label => {
  await open()
  fireEvent.click(button(label))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('keeps the existing manual defaults and file upload', async () => {
  await open('')
  expect(field('confirm_receipt')).toBeNull()
  expect(field('consumable_type').value).toBe('tire')
  expect(field('odometer').valueAsNumber).toBe(83300)
  expect(screen.getByText('New upload')).toBeTruthy()
})

it('preserves explicit replacement part defaults', async () => {
  await open('', 'consumable', {
    consumable_type: 'battery', brand: 'Battery Co', quantity: 2, expected_lifespan_km: 36000, expected_lifespan_months: 36,
  })
  expect(field('consumable_type').value).toBe('battery')
  expect(field('brand').value).toBe('Battery Co')
  expect(field('quantity').valueAsNumber).toBe(2)
  expect(field('expected_lifespan_km').valueAsNumber).toBe(36000)
  expect(field('expected_lifespan_months').valueAsNumber).toBe(36)
  expect(field('confirm_receipt')).toBeNull()
})

it('continues to allow a signed bank statement prefill', async () => {
  await open('', 'consumable', { amount: -9.75, currency: 'EUR', date: '2026-05-14' })
  expect(field('amount').valueAsNumber).toBe(-9.75)
  expect(field('amount').labels[0].textContent).toContain('€')
  fireEvent.click(button(english.addConsumable.submit))
  await screen.findByText('Vehicle parts')
  expect(consumableApi.create.mock.calls[0][0]).toMatchObject({ amount: -9.75, currency: 'EUR', date: '2026-05-14' })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('displays and updates a saved item description separately from notes and brand', async () => {
  consumableApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', consumable_type: 'wipers', amount: 24.7,
    description: 'Front wipers', brand: 'Blades', notes: 'Paid by card', currency: 'EUR',
  } })
  await open('?edit=8')
  expect(field('confirm_receipt')).toBeNull()
  expect(field('description').value).toBe('Front wipers')
  change('description', 'Rear wiper')
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle parts')
  expect(consumableApi.update.mock.calls[0][1]).toMatchObject({
    description: 'Rear wiper', brand: 'Blades', notes: 'Paid by card', currency: 'EUR',
  })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('does not turn a title fallback into an item description on an unrelated edit', async () => {
  consumableApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', consumable_type: 'battery', amount: 42,
    title: 'Battery', description: 'Battery', brand: 'Example', currency: 'GBP',
  } })
  await open('?edit=8')
  expect(field('description')).toBeNull()
  change('notes', 'Changed notes')
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle parts')
  expect(consumableApi.update.mock.calls[0][1]).not.toHaveProperty('description')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})
