import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleTax from '../pages/vehicles/AddVehicleTax'
import { taxApi, insuranceApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: {}, taxApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
  insuranceApi: { getAll: vi.fn() }, vehicleApi: { getHeader: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const button = name => screen.getByRole('button', { name })
const submit = () => fireEvent.submit(document.querySelector('form'))
let router

async function open(search = '?receipt=17', kind = 'tax', overrides = {}) {
  const state = search.startsWith('?receipt=') && privateNavigationState({ prefill: {
    date: '2026-05-20', taxDescription: 'Road licence', currency: 'EUR', amount: '12.57',
    ...overrides,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/tax/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleTax /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4', element: <div>Vehicle details</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/tax/add', search, state }] })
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
  insuranceApi.getAll.mockResolvedValue({ data: { policies: [
    { id: 8, provider: 'Insurer', policy_type: 'comprehensive', policy_number: 'P-11' },
  ] } })
  saveExpenseWithReceipt.mockResolvedValue({ receiptPending: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  router.dispose()
  localStorage.removeItem('language')
  expect(taxApi.create).not.toHaveBeenCalled()
  if (!taxApi.get.mock.calls.length) expect(taxApi.update).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

async function save() {
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'taxes', attachmentId: 17, file: null,
    payload: { vehicle_id: 4, currency: 'EUR', receipt_attachment_id: 17, receipt_revision: 9 },
  })
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  return operation.payload
}

function expectOneOff(payload) {
  expect(payload.recurring).toBe(false)
  for (const key of ['recurrence_type', 'reminder_days', 'next_due_date']) {
    expect(payload).not.toHaveProperty(key)
  }
}

it('lets an offline reviewer save without the optional policy list when it was never cached', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  insuranceApi.getAll.mockRejectedValue({ code: 'ERR_NETWORK' })
  await open()
  expect(screen.getByText(english.receiptReview.taxPoliciesOffline).getAttribute('role')).toBe('status')
  expect(field('insurance_policy_id')).toBeNull()
  change('tax_type', 'road_tax')
  const payload = await save()
  expect(payload.insurance_policy_id).toBeNull()
  expectOneOff(payload)
})

it.each(['session unavailable', 'invalid response', 'online network error', 'missing vehicle'])(
  'keeps the tax form closed on %s', async failure => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(failure === 'online network error')
    if (failure === 'session unavailable') insuranceApi.getAll.mockRejectedValue({ response: { status: 409 } })
    if (failure === 'invalid response') insuranceApi.getAll.mockResolvedValue({ data: {} })
    if (failure === 'online network error') insuranceApi.getAll.mockRejectedValue({ code: 'ERR_NETWORK' })
    if (failure === 'missing vehicle') vehicleApi.getHeader.mockRejectedValue({ code: 'ERR_NETWORK' })
    await open()
    expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.unavailable)
    expect(field('tax_type')).toBeNull()
    expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  })

it('records a paid tax once without treating the payment date as a renewal date', async () => {
  await open()
  expect(field('tax_type').value).toBe('')
  expect(field('description').value).toBe('Road licence')
  expect(field('notes').value).toBe('')
  expect(screen.getByLabelText(english.receiptReview.taxDescription)).toBe(field('description'))
  expect(screen.getByLabelText(english.receiptReview.taxValidity)).toBe(field('valid_until'))
  expect(screen.getByText(english.receiptReview.taxValidityHelp)).toBeTruthy()
  expect(screen.getByLabelText(english.receiptReview.confirmTax)).toBe(field('confirm_receipt'))
  expect(field('date').value).toBe('2026-05-20')
  expect(field('amount').valueAsNumber).toBe(12.57)
  expect(screen.getByText(/12\.57 EUR/)).toBeTruthy()
  expect(field('valid_until').value).toBe('')
  expect(field('recurring').checked).toBe(false)
  expect(field('recurrence_type')).toBeNull()
  expect(screen.queryByRole('option', { name: english.taxes.unpaid })).toBeNull()
  expect(screen.queryByText('New upload')).toBeNull()
  expect(button('Save').disabled).toBe(true)
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText(english.addTax.typeRequired)
  change('tax_type', 'road_tax')
  expect(field('confirm_receipt').checked).toBe(false)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  const payload = await save()
  expect(payload).toMatchObject({
    date: '2026-05-20', amount: 12.57, status: 'paid', description: 'Road licence', notes: '',
    tax_type: 'road_tax', valid_until: null, insurance_policy_id: null,
  })
  expectOneOff(payload)
})

it('keeps corrections, validity, notes and insurance separate from the payment date', async () => {
  await open()
  change('tax_type', 'registration')
  change('description', 'Vehicle registration')
  change('notes', 'Business use')
  change('reference_number', 'X987')
  change('insurance_policy_id', '8')
  change('amount', '95.64')
  change('date', '2026-05-21')
  confirm()
  change('valid_until', '2027-05-20')
  expect(button('Save').disabled).toBe(true)
  const payload = await save()
  expect(payload).toMatchObject({
    date: '2026-05-21', valid_until: '2027-05-20', amount: 95.64,
    description: 'Vehicle registration', notes: 'Business use', reference_number: 'X987',
    insurance_policy_id: 8, tax_type: 'registration', status: 'paid',
  })
  expectOneOff(payload)
})

it('requires both an explicit due date and a frequency to repeat a payment', async () => {
  await open()
  change('tax_type', 'road_tax')
  expect(screen.queryByText(english.receiptReview.taxRenewalHelp)).toBeNull()
  fireEvent.click(screen.getByLabelText(english.receiptReview.repeatTax))
  expect(screen.getByText(english.receiptReview.taxRenewalHelp)).toBeTruthy()
  expect(field('recurrence_type').value).toBe('')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByText(english.receiptReview.taxExpiryRequired)).toBeTruthy()
  expect(screen.getByText(english.receiptReview.frequencyRequired)).toBeTruthy()
  change('recurrence_type', 'semi_annual')
  change('valid_until', '2026-05-19')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.invalidTaxExpiry)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('valid_until', '2026-11-20')
  // FIX-014: the per-payment "Remind me" choice is gone; the account alert window applies.
  expect(document.querySelector('[name="reminder_days"]')).toBeNull()
  const payload = await save()
  expect(payload).toMatchObject({
    date: '2026-05-20', valid_until: '2026-11-20', recurring: true, recurrence_type: 'semi_annual',
    status: 'paid',
  })
  expect(payload).not.toHaveProperty('reminder_days')
  expect(payload).not.toHaveProperty('next_due_date')
})

it('disabling renewal drops frequency and reminder but leaves an explicitly entered due date', async () => {
  await open('?receipt=17', 'tax', { taxDescription: '' })
  change('tax_type', 'inspection')
  change('valid_until', '2026-05-20')
  fireEvent.click(field('recurring'))
  change('recurrence_type', 'annual')
  confirm()
  fireEvent.click(field('recurring'))
  expect(field('confirm_receipt').checked).toBe(false)
  fireEvent.click(field('recurring'))
  expect(field('recurrence_type').value).toBe('')
  fireEvent.click(field('recurring'))
  const payload = await save()
  expect(payload.valid_until).toBe('2026-05-20')
  expectOneOff(payload)
})

it('does not transfer consent to replace a payment schedule to a different tax type', async () => {
  await open()
  change('tax_type', 'registration')
  change('valid_until', '2027-05-20')
  fireEvent.click(field('recurring'))
  change('recurrence_type', 'annual')
  confirm()
  change('tax_type', 'emissions')
  expect(field('recurring').checked).toBe(false)
  expect(field('recurrence_type')).toBeNull()
  expect(field('confirm_receipt').checked).toBe(false)
  const payload = await save()
  expect(payload.tax_type).toBe('emissions')
  expectOneOff(payload)
})

it('blocks missing or implausible dates and invalid positive amounts', async () => {
  await open()
  change('tax_type', 'toll')
  for (const [date, amount] of [['', '-10'], ['1899-12-31', '0'], ['9999-01-01', '3.345'], ['', '100000000']]) {
    change('date', date)
    change('amount', amount)
    confirm()
    await act(async () => { submit() })
    expect(screen.getAllByRole('alert')).toHaveLength(2)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('validates an optional expiry against the UTC 50-year boundary on leap day', async () => {
  vi.setSystemTime(new Date('2028-02-29T23:59:00Z'))
  await open()
  change('tax_type', 'other')
  change('valid_until', '2078-03-01')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('valid_until', '2078-02-28')
  expect((await save()).valid_until).toBe('2078-02-28')
})

it('retries the same intent and attachment and ignores duplicate taps', async () => {
  await open()
  change('tax_type', 'toll')
  confirm()
  const pending = Promise.withResolvers()
  saveExpenseWithReceipt.mockReturnValueOnce(pending.promise)
  await act(async () => { submit(); submit() })
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  await act(async () => { pending.reject(new Error('RECEIPT_ALREADY_QUEUED')) })
  await screen.findByText(english.receiptReview.pending)
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  const [[first], [retry]] = saveExpenseWithReceipt.mock.calls
  expect(retry).toEqual(first)
  expectOneOff(retry.payload)
})

it('blocks owner changes before the identity event arrives', async () => {
  await open()
  change('tax_type', 'registration')
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('cancels back to the original document without scheduling a tax', async () => {
  await open()
  change('tax_type', 'road_tax')
  fireEvent.click(field('recurring'))
  fireEvent.click(button('Cancel'))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('preserves ordinary unpaid tax and annual renewal options', async () => {
  await open('')
  expect(field('confirm_receipt')).toBeNull()
  expect(screen.getByText('New upload')).toBeTruthy()
  change('status', 'pending')
  expect(field('status').value).toBe('pending')
  fireEvent.click(screen.getByRole('checkbox'))
  expect(field('recurrence_type').value).toBe('annual')
})

it('opens a saved tax with the actual description, notes, status, expiry and insurance', async () => {
  taxApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', tax_type: 'inspection', amount: 12, status: 'paid',
    due_date: '2027-05-20', description: 'MOT inspection', notes: 'Paid by card', insurance_policy_id: 8,
    recurring: true, recurrence_type: 'quarterly',
  } })
  await open('?edit=8')
  expect(field('confirm_receipt')).toBeNull()
  expect(field('description').value).toBe('MOT inspection')
  expect(field('notes').value).toBe('Paid by card')
  expect(field('valid_until').value).toBe('2027-05-20')
  expect(field('status').value).toBe('paid')
  expect(field('insurance_policy_id').value).toBe('8')
  expect(field('recurrence_type').value).toBe('quarterly')
  change('description', 'New inspection')
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(taxApi.update.mock.calls[0][1]).toMatchObject({
    description: 'New inspection', notes: 'Paid by card', valid_until: '2027-05-20', insurance_policy_id: 8,
    status: 'paid', recurring: true, recurrence_type: 'quarterly',
  })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('preserves an ambiguous title fallback without writing or clearing description on an edit', async () => {
  taxApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', tax_type: 'inspection', amount: 12,
    title: 'inspection', description: 'inspection', status: 'pending',
  } })
  await open('?edit=8')
  expect(field('description')).toBeNull()
  change('notes', 'Edited note')
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(taxApi.update.mock.calls[0][1]).not.toHaveProperty('description')
  expect(taxApi.update.mock.calls[0][1]).toMatchObject({ status: 'pending', notes: 'Edited note' })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})
