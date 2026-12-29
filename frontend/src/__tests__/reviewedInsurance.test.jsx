import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import english from '../i18n/locale-en'
import AddVehicleInsurance from '../pages/vehicles/AddVehicleInsurance'
import { insuranceApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const owner = vi.hoisted(() => ({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(() => owner) }))
vi.mock('../services/api', () => ({
  default: {}, insuranceApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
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

async function open(search = '?receipt=17', kind = 'insurance', overrides = {}) {
  const state = search.startsWith('?receipt=') && privateNavigationState({ prefill: {
    provider: 'Coastal Insurance', premium: '112.57', currency: 'EUR',
    ...overrides,
    receipt: { kind, vehicleId: 4, attachmentId: 17, revision: 9 },
  } })
  router = createMemoryRouter([
    { path: '/vehicles/:id/insurance/add', element:
      <ConfirmProvider><UnsavedChangesProvider><AddVehicleInsurance /></UnsavedChangesProvider></ConfirmProvider> },
    { path: '/vehicles/4', element: <div>Vehicle details</div> },
    { path: '/vehicles/4/search', element: <div>Documents</div> },
  ], { initialEntries: [{ pathname: '/vehicles/4/insurance/add', search, state }] })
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
  expect(insuranceApi.create).not.toHaveBeenCalled()
  if (!insuranceApi.get.mock.calls.length) expect(insuranceApi.update).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

async function save() {
  confirm()
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'insurance', attachmentId: 17, file: null,
    payload: { vehicle_id: 4, currency: 'EUR', receipt_attachment_id: 17, receipt_revision: 9 },
  })
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  return operation.payload
}

const autoRenew = () => screen.getByRole('checkbox', { name: english.addInsurance.autoRenew })
const cost = () => screen.queryByText(/Annual Cost/)?.parentElement.textContent

function chooseCoverage(frequency = 'monthly') {
  change('policy_type', 'third_party')
  change('payment_frequency', frequency)
  change('start_date', '2026-06-25')
  change('end_date', '2027-06-24')
}

it('never assumes the policy type, payment frequency, coverage dates or automatic renewal', async () => {
  await open()
  expect(field('provider').value).toBe('Coastal Insurance')
  expect(field('provider').maxLength).toBe(255)
  expect(field('premium').valueAsNumber).toBe(112.57)
  expect(screen.getByText(/112\.57 EUR/)).toBeTruthy()
  expect(screen.getByText(english.receiptReview.insuranceHelp)).toBeTruthy()
  expect(screen.getByLabelText(english.receiptReview.confirmInsurance)).toBe(field('confirm_receipt'))
  expect(field('payment_frequency').selectedOptions[0].textContent).toBe(english.receiptReview.chooseFrequency)
  expect(field('policy_type').selectedOptions[0].textContent).toBe(english.receiptReview.choosePolicyType)
  expect(screen.queryByText('New upload')).toBeNull()
  for (const name of ['policy_type', 'payment_frequency', 'start_date', 'end_date',
    'policy_number', 'coverage_amount', 'deductible']) expect(field(name).value).toBe('')
  expect(autoRenew().checked).toBe(false)
  expect(cost()).toBeUndefined()
  expect(button('Save').disabled).toBe(true)
  confirm()
  await act(async () => { submit() })
  expect(screen.getByText(english.receiptReview.policyTypeRequired)).toBeTruthy()
  expect(screen.getByText(english.receiptReview.frequencyRequired)).toBeTruthy()
  expect(screen.getAllByText(english.receiptReview.coverageDateRequired)).toHaveLength(2)
  chooseCoverage()
  expect(field('confirm_receipt').checked).toBe(false)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it.each([
  ['monthly', '€1,350.84', '€112.57/month × 12'],
  ['quarterly', '€450.28', '€112.57/quarter × 4'],
  ['semi_annual', '€225.14', '€112.57/6 months × 2'],
  ['annual', '€112.57', ''],
])('shows the %s breakdown in the document currency and stores only the per-payment premium', async (frequency, annual, detail) => {
  await open()
  chooseCoverage(frequency)
  expect(cost()).toContain(annual)
  if (detail) expect(cost()).toContain(detail)
  else expect(cost()).not.toContain('×')
  expect(cost()).not.toContain('£')
  expect(document.querySelector('label[for="premium"]').textContent).toContain('€')
  const payload = await save()
  expect(payload).toMatchObject({
    provider: 'Coastal Insurance', policy_type: 'third_party', payment_frequency: frequency,
    premium: 112.57, start_date: '2026-06-25', end_date: '2027-06-24',
    auto_renew: false, deductible: null, coverage_amount: null,
  })
  expect(payload).not.toHaveProperty('amount')
  expect(payload).not.toHaveProperty('entry_id')
})

it('requires fresh confirmation after edits and preserves explicit choices on a single payment', async () => {
  await open()
  chooseCoverage('one_time')
  expect(cost()).toBeUndefined()
  change('provider', '  New Cover  ')
  change('premium', '120.02')
  change('coverage_amount', '3000000000')
  change('deductible', '100')
  change('end_date', '2026-06-25')
  change('policy_number', 'P-25')
  confirm()
  fireEvent.click(autoRenew())
  expect(button('Save').disabled).toBe(true)
  const payload = await save()
  expect(payload).toMatchObject({
    provider: 'New Cover', policy_number: 'P-25', payment_frequency: 'one_time',
    premium: 120.02, coverage_amount: 3000000000, deductible: 100, auto_renew: true,
    start_date: '2026-06-25', end_date: '2026-06-25',
  })
})

it('rejects blank or overlong providers and invalid per-payment premiums before queuing', async () => {
  await open()
  chooseCoverage()
  for (const [provider, amount] of [['   ', '-10'], ['X'.repeat(256), '0'], ['', '1.001'], ['   ', '100000000']]) {
    change('provider', provider)
    change('premium', amount)
    confirm()
    await act(async () => { submit() })
    expect(screen.getAllByRole('alert')).toHaveLength(2)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('checks coverage and deductible against their distinct storage limits', async () => {
  await open()
  chooseCoverage()
  change('coverage_amount', '10000000000')
  change('deductible', '100000000')
  confirm()
  await act(async () => { submit() })
  expect(screen.getAllByRole('alert')).toHaveLength(2)
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('coverage_amount', '9999999999.99')
  change('deductible', '99999999.99')
  expect(await save()).toMatchObject({ coverage_amount: 9999999999.99, deductible: 99999999.99 })
})

it('cannot change the target of a tax document to an insurance policy', async () => {
  await open('?receipt=17', 'tax')
  expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.expired)
  expect(field('provider')).toBeNull()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('checks date ordering and the 50-year UTC ceiling on leap day', async () => {
  vi.setSystemTime(new Date('2028-02-29T23:59:00Z'))
  await open()
  chooseCoverage()
  for (const [start, end] of [['1899-12-31', '2026-01-01'], ['2027-01-01', '2026-12-31'], ['2028-02-29', '2078-03-01']]) {
    change('start_date', start)
    change('end_date', end)
    confirm()
    await act(async () => { submit() })
    expect(screen.getByRole('alert').textContent).toBe(english.receiptReview.invalidCoverage)
  }
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  change('end_date', '2078-02-28')
  expect((await save()).end_date).toBe('2078-02-28')
})

it('coalesces duplicate taps and retains the policy intent and attachment on retry', async () => {
  await open()
  chooseCoverage()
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
  expect(retry.resource).toBe('insurance')
})

it('blocks a changed owner before the identity event arrives', async () => {
  await open()
  chooseCoverage()
  confirm()
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('returns to the original document without creating a policy on cancellation', async () => {
  await open()
  fireEvent.click(button('Cancel'))
  await screen.findByRole('dialog')
  fireEvent.click(button(english.unsavedChanges.discard))
  await screen.findByText('Documents')
  expect(router.state.location.search).toBe('?open=17')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it('keeps normal insurance defaults and upload controls', async () => {
  await open('')
  expect(field('confirm_receipt')).toBeNull()
  expect(screen.getByText('New upload')).toBeTruthy()
  expect(field('policy_type').value).toBe('comprehensive')
  expect(field('payment_frequency').value).toBe('annual')
  expect(field('start_date').value).toBeTruthy()
  expect(field('end_date').value).toBeTruthy()
  change('premium', '99')
  expect(cost()).toContain('£99.00')
})

it('preserves existing policy fields on edit without another review', async () => {
  insuranceApi.get.mockResolvedValueOnce({ data: {
    id: 8, vehicle_id: 4, revision: 5, start_date: '2026-06-25', end_date: '2027-06-24', premium: 120,
    policy_type: 'collision', provider: 'Current Cover', payment_frequency: 'monthly', auto_renew: true, currency: 'EUR',
  } })
  await open('?edit=8')
  expect(field('confirm_receipt')).toBeNull()
  expect(field('start_date').value).toBe('2026-06-25')
  expect(field('end_date').value).toBe('2027-06-24')
  expect(field('provider').value).toBe('Current Cover')
  expect(field('payment_frequency').value).toBe('monthly')
  expect(autoRenew().checked).toBe(true)
  expect(cost()).toContain('€1,440.00')
  change('notes', 'New note')
  fireEvent.click(button('Save'))
  await screen.findByText('Vehicle details')
  expect(insuranceApi.update).toHaveBeenCalledOnce()
  expect(insuranceApi.update.mock.calls[0][1]).toMatchObject({
    notes: 'New note', premium: 120, provider: 'Current Cover', auto_renew: true,
  })
  expect(insuranceApi.update.mock.calls[0][1]).not.toHaveProperty('currency')
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})
