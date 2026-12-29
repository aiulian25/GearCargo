import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import english from '../i18n/locale-en'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import { fuelApi, vehicleApi } from '../services/api'
import { privateNavigationState } from '../utils/privateNavigation'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

const { owner, user } = vi.hoisted(() => ({
  owner: { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) },
  user: { currency: 'GBP', country_preference: 'GB', volume_unit: 'liters' },
}))

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user }) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: () => owner }))
vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getHeader: vi.fn() },
  fuelApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => <div>New upload</div> }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => <div>New scan</div> }))

const field = id => document.getElementById(id)
const change = (id, value) => fireEvent.change(field(id), { target: { value } })
const confirm = () => fireEvent.click(field('confirm_receipt'))
const saveButton = () => screen.getByRole('button', { name: 'Save' })
const submit = () => fireEvent.submit(document.querySelector('form'))
const discrepancy = () => field('receipt_discrepancy')?.textContent || ''

async function open({ display = 'liters', unit = 'liters', fuelVolume = '41.24', unitPrice = '1.699', amount = '70.07' } = {}) {
  user.volume_unit = display
  const state = privateNavigationState({ prefill: {
    date: '2026-05-20', vendor: 'Estación Norte', currency: 'EUR', amount,
    receipt: { vehicleId: 4, attachmentId: 17, revision: 9, unit, fuelVolume, unitPrice },
  } })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode={user.currency}>
    <MemoryRouter initialEntries={[{ pathname: '/vehicles/4/fuel/add', search: '?receipt=17', state }]}>
      <Routes>
        <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
        <Route path="/vehicles/4" element={<div>Vehicle details</div>} />
      </Routes>
    </MemoryRouter>
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  await screen.findByDisplayValue('Estación Norte')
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
  localStorage.removeItem('language')
  expect(fuelApi.create).not.toHaveBeenCalled()
  expect(fuelApi.update).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

async function save() {
  confirm()
  submit()
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
  const [operation] = saveExpenseWithReceipt.mock.calls[0]
  expect(operation).toMatchObject({
    resource: 'fuel', attachmentId: 17,
    payload: { vehicle_id: 4, currency: 'EUR', receipt_attachment_id: 17, receipt_revision: 9 },
  })
  expect(operation.file ?? null).toBeNull()
  expect(operation.config.headers['Idempotency-Key']).toBeTruthy()
  return operation.payload
}

// Independent fixtures. One US gallon is 3.785411784 L and one Imperial
// gallon is 4.54609 L. Rounded display inputs must not become the source.
const receipts = [
  { unit: 'liters', fuelVolume: '41.24', unitPrice: '1.699', amount: '70.07', stored: [41.24, 1.699],
    liters: [41.24, 1.699], gallons_us: [10.89, 6.431], gallons_uk: [9.07, 7.724] },
  { unit: 'gallons_us', fuelVolume: '10.75', unitPrice: '3.979', amount: '42.77', stored: [40.69, 1.051],
    liters: [40.69, 1.051], gallons_us: [10.75, 3.979], gallons_uk: [8.95, 4.779] },
  { unit: 'gallons_uk', fuelVolume: '10.75', unitPrice: '6.199', amount: '66.64', stored: [48.87, 1.364],
    liters: [48.87, 1.364], gallons_us: [12.91, 5.162], gallons_uk: [10.75, 6.199] },
]

for (const receipt of receipts) {
  it.each(['liters', 'gallons_us', 'gallons_uk'])(`shows ${receipt.unit} in %s and saves the original quantities once`, async display => {
    await open({ ...receipt, display })
    const [volume, price] = receipt[display]
    expect(field('liters').valueAsNumber).toBeCloseTo(volume, 2)
    expect(field('price_per_liter').valueAsNumber).toBeCloseTo(price, 3)
    expect(field('date').value).toBe('2026-05-20')
    expect(field('mileage').value).toBe('')
    expect(field('total_cost').valueAsNumber).toBe(Number(receipt.amount))
    expect(discrepancy()).toBe('')
    expect(screen.queryByText(/New upload|New scan/)).toBeNull()
    const payload = await save()
    expect(payload).toMatchObject({
      date: '2026-05-20', station_name: 'Estación Norte', total_cost: Number(receipt.amount),
    })
    expect(payload.mileage ?? null).toBeNull()
    expect(payload.liters).toBeCloseTo(receipt.stored[0], 2)
    expect(payload.price_per_liter).toBeCloseTo(receipt.stored[1], 3)
  })
}

it('requires explicit confirmation for a matching receipt even on form submission from the keyboard', async () => {
  await open()
  expect(field('confirm_receipt').checked).toBe(false)
  expect(field('confirm_receipt').labels.length).toBeGreaterThan(0)
  expect(saveButton().disabled).toBe(true)
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  await save()
})

it('shows a one-cent difference, clears it after correction, and preserves the chosen total after quantity edits', async () => {
  await open({ amount: '70.06' })
  expect(discrepancy()).toContain('70.07')
  confirm()
  change('total_cost', '70.07')
  expect(field('confirm_receipt').checked).toBe(false)
  expect(discrepancy()).toBe('')
  confirm()
  change('liters', '42')
  expect(field('confirm_receipt').checked).toBe(false)
  expect(discrepancy()).toContain('71.36')
  expect(field('total_cost').value).toBe('70.07')
  await act(async () => { submit() })
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  expect(await save()).toMatchObject({ total_cost: 70.07, liters: 42 })
})

it('rounds a half-cent product in decimal before comparing to the receipt total', async () => {
  // 15 × 1.699 = 25.485. Binary toFixed alone would report 25.48.
  await open({ fuelVolume: '15', unitPrice: '1.699', amount: '25.49' })
  expect(discrepancy()).toBe('')
  change('total_cost', '25.48')
  expect(discrepancy()).toContain('25.49')
})

it('keeps the third printed decimal for comparison and rounds only once for litre storage', async () => {
  await open({ fuelVolume: '15.005', unitPrice: '2', amount: '30.01' })
  expect(field('liters').valueAsNumber).toBe(15.01)
  expect(discrepancy()).toBe('')
  expect(await save()).toMatchObject({ liters: 15.01, total_cost: 30.01 })
})

it('does not present a positive, storable small fill as zero gallons', async () => {
  await open({ display: 'gallons_uk', fuelVolume: '0.01', unitPrice: '2', amount: '0.02' })
  expect(field('liters').valueAsNumber).toBe(0.002)
  expect(discrepancy()).toBe('')
  expect(await save()).toMatchObject({ liters: 0.01, total_cost: 0.02 })
})

it('uses the displayed unit for a manually entered quantity with an existing foreign unit price', async () => {
  await open({ display: 'gallons_us', fuelVolume: '', unitPrice: '1.699', amount: '64.31' })
  change('liters', '10')
  expect(discrepancy()).toBe('')
  expect(await save()).toMatchObject({ liters: 37.85, price_per_liter: 1.699, total_cost: 64.31 })
})

it('explains a pending duplicate without leaving the form', async () => {
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('RECEIPT_ALREADY_QUEUED'))
  await open()
  confirm()
  submit()
  expect((await screen.findByRole('alert')).textContent).toBe(english.receiptReview.pending)
  expect(field('station_name').value).toBe('Estación Norte')
})

it('allows missing scan measurements to be entered manually without inventing a price or odometer', async () => {
  await open({ unit: '', fuelVolume: '', unitPrice: '', amount: '30.15' })
  expect(field('liters').value).toBe('')
  expect(field('price_per_liter').value).toBe('')
  expect(field('mileage').value).toBe('')
  expect(discrepancy()).toBe('')
  change('liters', '20.1')
  change('price_per_liter', '1.5')
  change('date', '2026-05-19')
  change('mileage', '83307')
  change('station_name', 'Edited merchant')
  expect(await save()).toMatchObject({
    liters: 20.1, price_per_liter: 1.5, total_cost: 30.15,
    date: '2026-05-19', mileage: 83307, station_name: 'Edited merchant',
  })
})

it('saves a reviewed total without inventing an absent unit price', async () => {
  await open({ unitPrice: '' })
  expect(field('price_per_liter').value).toBe('')
  expect(discrepancy()).toBe('')
  const payload = await save()
  expect(payload.price_per_liter ?? null).toBeNull()
  expect(payload.total_cost).toBe(70.07)
})

it.each([
  ['liters', '', 'litersRequired'],
  ['liters', '0'], ['liters', '-1'], ['liters', '1000000'],
  ['price_per_liter', '0'], ['price_per_liter', '-2'], ['price_per_liter', '1000'],
  ['total_cost', ''], ['total_cost', '0'], ['total_cost', '-1'],
  ['total_cost', '25.485'], ['total_cost', '100000000'],
  ['mileage', '1.5', 'invalidMileage'], ['mileage', '-1', 'invalidMileage'],
])('keeps an invalid reviewed %s value (%s) out of the queue even after confirmation', async (id, value, message = 'invalidAmount') => {
  await open()
  change(id, value)
  confirm()
  submit()
  await screen.findByText(english.addFuel[message])
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  expect(field('station_name').value).toBe('Estación Norte')
})

it('converts edited US gallons but preserves the unedited per-litre price and explicit total', async () => {
  await open({ display: 'gallons_us' })
  change('liters', '10')
  const payload = await save()
  expect(payload.liters).toBeCloseTo(37.85, 2)
  expect(payload.price_per_liter).toBeCloseTo(1.699, 3)
  expect(payload.total_cost).toBe(70.07)
})

it('converts an edited per-gallon price but preserves the unedited original litres', async () => {
  await open({ display: 'gallons_uk' })
  change('price_per_liter', '8')
  const payload = await save()
  expect(payload.liters).toBeCloseTo(41.24, 2)
  expect(payload.price_per_liter).toBeCloseTo(1.76, 3)
  expect(payload.total_cost).toBe(70.07)
})

it('coalesces two submissions in the same turn and waits for local receipt storage before leaving', async () => {
  const pending = Promise.withResolvers()
  saveExpenseWithReceipt.mockReturnValueOnce(pending.promise)
  await open()
  confirm()
  const button = saveButton()
  expect(button.disabled).toBe(false)
  await act(async () => {
    fireEvent.click(button)
    fireEvent.click(button)
    submit()
  })
  await waitFor(() => expect(saveExpenseWithReceipt).toHaveBeenCalledOnce())
  expect(screen.queryByText('Vehicle details')).toBeNull()
  await act(async () => pending.resolve({ receiptPending: true }))
  await screen.findByText('Vehicle details')
  expect(saveExpenseWithReceipt).toHaveBeenCalledOnce()
})

it('retains a failed local handoff and retries the same attachment with the same operation key', async () => {
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('Storage did not respond'))
  await open()
  confirm()
  submit()
  await screen.findByRole('alert')
  expect(field('total_cost').valueAsNumber).toBe(70.07)
  if (!field('confirm_receipt').checked) confirm()
  submit()
  await screen.findByText('Vehicle details')
  const calls = saveExpenseWithReceipt.mock.calls
  expect(calls).toHaveLength(2)
  expect(calls[1][0]).toEqual(calls[0][0])
})
