import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleParking from '../pages/vehicles/AddVehicleParking'
import api, { vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, vehicleApi: { getHeader: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const button = name => screen.getByRole('button', { name })
const submit = () => fireEvent.submit(document.querySelector('form'))
let router

async function open(search = '?receipt=17', kind = 'parking', overrides = {}) {
  const state = search.startsWith('?receipt=') && privateNavigationState({ prefill: {
    date: '2026-05-20', vendor: 'North Quay', currency: 'EUR', amount: '12.57',
    ...overrides,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/parking/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleParking /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4', element: <div>Vehicle details</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/parking/add', search, state }] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  await waitFor(() => expect(document.querySelector('form,[role=alert]')).toBeTruthy())
  if (kind === 'parking') expect(field('location')).toBeTruthy()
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
  router.dispose()
  localStorage.removeItem('language')
  expect(api.post).not.toHaveBeenCalled()
  expect(api.put).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

async function save() {
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'parking', attachmentId: 17, file: null,
    payload: { vehicle_id: 4, currency: 'EUR', receipt_attachment_id: 17, receipt_revision: 9 },
  })
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  return operation.payload
}

function expectOneOff(payload) {
  expect(payload.recurring).toBe(false)
  for (const key of ['permit_number', 'permit_expires', 'recurrence_type', 'reminder_days', 'next_due_date']) {
    expect(payload).not.toHaveProperty(key)
  }
}

it('requires a manual type and fresh confirmation for an ordinary parking payment', async () => {
  await open()
  expect(field('location').value).toBe('North Quay')
  expect(field('location').maxLength).toBe(255)
  expect(field('date').value).toBe('2026-05-20')
  expect(field('amount').valueAsNumber).toBe(12.57)
  expect(screen.getByText(/12\.57 EUR/)).toBeTruthy()
  expect(screen.getByText(english.receiptReview.parkingHelp)).toBeTruthy()
  expect(screen.getByLabelText(english.receiptReview.confirmParking)).toBe(field('confirm_receipt'))
  expect(field('parking_type').value).toBe('')
  expect(screen.queryByText('New upload')).toBeNull()
  expect(button('Save').disabled).toBe(true)
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText(english.addParking.typeRequired)
  change('parking_type', 'garage')
  expect(field('confirm_receipt').checked).toBe(false)
  expect(field('recurring')).toBeNull()
  expect(field('permit_number')).toBeNull()
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  const payload = await save()
  expect(payload).toMatchObject({ parking_type: 'garage', date: '2026-05-20', amount: 12.57, location: 'North Quay' })
  expectOneOff(payload)
})

it('saves an unreadable location blank, including after editing other reviewed fields', async () => {
  await open('?receipt=17', 'parking', { vendor: '' })
  change('parking_type', 'street')
  change('date', '2026-05-18')
  change('amount', '14.60')
  const payload = await save()
  expect(payload).toMatchObject({ location: '', date: '2026-05-18', amount: 14.6 })
  expectOneOff(payload)
})

it('does not require an expiry or create a schedule just because the user chooses Monthly Permit', async () => {
  await open()
  change('parking_type', 'monthly')
  change('location', 'New location')
  const payload = await save()
  expect(payload).toMatchObject({
    parking_type: 'monthly', location: 'New location', permit_expires: null,
    permit_number: null, recurring: false,
  })
  expect(payload).not.toHaveProperty('recurrence_type')
  expect(payload).not.toHaveProperty('reminder_days')
})

it('coalesces duplicate taps and keeps the same operation for retry', async () => {
  await open()
  change('parking_type', 'street')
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

it('keeps a permit expiry without enrolling it for renewal', async () => {
  await open()
  change('parking_type', 'monthly')
  expect(field('recurring').checked).toBe(false)
  expect(field('permit_expires').value).toBe('')
  change('permit_number', 'A5')
  change('permit_expires', '2026-06-20')
  fireEvent.click(field('recurring'))
  change('recurrence_type', 'quarterly')
  fireEvent.click(field('recurring'))
  expect(field('recurrence_type')).toBeNull()
  const payload = await save()
  expect(payload).toMatchObject({ parking_type: 'monthly', recurring: false, permit_number: 'A5', permit_expires: '2026-06-20' })
  expect(payload).not.toHaveProperty('recurrence_type')
  expect(payload).not.toHaveProperty('reminder_days')
})

it('requires an explicit renewal frequency and valid expiry before a permit can recur', async () => {
  await open()
  change('parking_type', 'monthly')
  fireEvent.click(screen.getByLabelText(english.receiptReview.repeatParking))
  expect(field('recurrence_type').value).toBe('')
  expect(field('recurrence_type').selectedOptions[0].textContent).toBe(english.receiptReview.chooseFrequency)
  confirm()
  await act(async () => { submit() })
  expect(screen.getByText(english.receiptReview.expiryRequired)).toBeTruthy()
  expect(screen.getByText(english.receiptReview.frequencyRequired)).toBeTruthy()
  change('recurrence_type', 'quarterly')
  for (const date of ['2026-05-19', '9999-01-01']) {
    change('permit_expires', date)
    confirm()
    await act(async () => { submit() })
    expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.invalidExpiry)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('permit_expires', '2026-06-20')
  // FIX-014: the per-permit "Remind me" choice is gone; the account alert window applies.
  expect(document.querySelector('[name="reminder_days"]')).toBeNull()
  const payload = await save()
  expect(payload).toMatchObject({ recurring: true, recurrence_type: 'quarterly', permit_expires: '2026-06-20' })
  expect(payload).not.toHaveProperty('reminder_days')
})

it('checks expiry against the server’s 50-year UTC calendar limit, including leap years', async () => {
  vi.setSystemTime(new Date('2028-02-29T23:59:00Z'))
  await open()
  change('parking_type', 'monthly')
  change('permit_expires', '2078-03-01')
  confirm()
  await act(async () => { submit() })
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('permit_expires', '2078-02-28')
  expect((await save()).permit_expires).toBe('2078-02-28')
})

it.each(['fine', 'lot', 'valet'])('clears previous permit data when changing to %s', async type => {
  await open()
  change('parking_type', 'monthly')
  change('permit_number', 'A5')
  change('permit_expires', '2026-06-20')
  fireEvent.click(field('recurring'))
  change('recurrence_type', 'weekly')
  confirm()
  change('parking_type', type)
  expect(field('confirm_receipt').checked).toBe(false)
  expect(field('permit_expires')).toBeNull()
  change('parking_type', 'monthly')
  expect(field('permit_number').value).toBe('')
  expect(field('permit_expires').value).toBe('')
  expect(field('recurring').checked).toBe(false)
  fireEvent.click(field('recurring'))
  expect(field('recurrence_type').value).toBe('')
  change('parking_type', type)
  const payload = await save()
  expectOneOff(payload)
  expect(payload.parking_type).toBe(type)
  expect(payload.fine_status).toBe(type === 'fine' ? 'pending' : null)
})

it('rejects payment dates beyond the server bounds before queueing a one-off', async () => {
  vi.setSystemTime(new Date('2028-02-29T23:59:00Z'))
  await open()
  change('parking_type', 'street')
  for (const day of ['1899-12-31', '2078-03-01']) {
    change('date', day)
    confirm()
    await act(async () => { submit() })
    expect(screen.getByRole('alert').textContent).toBe(english.validation.invalidDate)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('date', '2078-02-28')
  expect((await save()).date).toBe('2078-02-28')
})

it('rejects invalid date and nonpositive or overprecision amounts before queueing', async () => {
  await open()
  change('parking_type', 'lot')
  change('date', '')
  for (const amount of ['0', '-3', '3.333', '100000000']) {
    change('amount', amount)
    confirm()
    await act(async () => { submit() })
    expect(screen.getAllByRole('alert')).toHaveLength(2)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('blocks a changed owner from saving', async () => {
  await open()
  change('parking_type', 'street')
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('cancels back to the saved document without saving a permit', async () => {
  await open()
  change('parking_type', 'monthly')
  fireEvent.click(field('recurring'))
  fireEvent.click(button('Cancel'))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('keeps existing manual uploads and recurrence defaults', async () => {
  await open('')
  expect(screen.getByText('New upload')).toBeTruthy()
  expect(field('confirm_receipt')).toBeNull()
  fireEvent.click(screen.getByRole('checkbox'))
  expect(field('recurrence_type').value).toBe('monthly')
})

it('keeps an existing parking permit editable without another review', async () => {
  api.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, date: '2026-05-20', parking_type: 'monthly',
    location: 'Pier', amount: 12, recurring: true, permit_number: 'A5',
    permit_expires: '2026-06-20', recurrence_type: 'quarterly',
  } })
  await open('?edit=8')
  expect(field('confirm_receipt')).toBeNull()
  expect(field('location').value).toBe('Pier')
  expect(field('permit_number').value).toBe('A5')
  expect(field('permit_expires').value).toBe('2026-06-20')
  expect(field('recurrence_type').value).toBe('quarterly')
})
