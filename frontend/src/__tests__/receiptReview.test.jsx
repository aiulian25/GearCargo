import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import ReceiptReview from '../pages/vehicles/ReceiptReview'
import { attachmentApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { readPrivateNavigationState } from '../utils/privateNavigation'

const write = vi.hoisted(() => vi.fn())
vi.mock('../services/api', () => ({
  default: { post: write, put: write, delete: write },
  attachmentApi: {
    get: vi.fn(), getOcr: vi.fn(), getViewUrl: id => `/api/attachments/${id}/view`,
    upload: write, update: write, delete: write, retryOcr: write, link: write,
  },
  vehicleApi: { getHeader: vi.fn() },
  fuelApi: { create: write, update: write },
  serviceApi: { create: write, update: write },
  repairApi: { create: write, update: write },
}))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(), workerMessage: write }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, currency: 'GBP' } }) }))

const owner = { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const vehicle = { id: 4, name: 'Van', archived: false }
const file = {
  id: 17, vehicle_id: 4, revision: 1, fuel_receipt_revision: 1, category: 'receipt', entry_id: null, expense_link: null,
  filename: 'station.jpg', file_type: 'image/jpeg', is_image: true,
}
const path = '/vehicles/4/receipts/17/review'
const ready = (text = 'Merchant: Estación Norte\nFecha: 2026-05-20\nGasolina 20,00 L x 1,569 €/L\nTOTAL 31,38 €') =>
  ({ data: { ocr_state: 'done', ocr_processed: true, has_text: !!text, ocr_text: text } })
const field = name => document.querySelector(`[name="${name}"]`)
const change = (name, value) => fireEvent.change(field(name), { target: { value } })
const button = name => screen.getByRole('button', { name })

function open(location = path) {
  const router = createMemoryRouter([
    { path: '/vehicles/:id/receipts/:attachmentId/review', element: <ReceiptReview /> },
    { path: '/vehicles/:id/search', element: <p>Documents</p> },
    { path: '/vehicles/:id/:kind/add', element: <p>Expense form</p> },
    { path: '*', element: <p>Other destination</p> },
  ], { initialEntries: [location] })
  render(<StrictMode><LanguageProvider><AccountCurrencyScope currencyCode="GBP">
    <RouterProvider router={router} />
  </AccountCurrencyScope></LanguageProvider></StrictMode>)
  return router
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  getBoundIdentity.mockReturnValue(owner)
  vehicleApi.getHeader.mockResolvedValue({ data: vehicle })
  attachmentApi.get.mockResolvedValue({ data: file })
  attachmentApi.getOcr.mockResolvedValue(ready())
})

afterEach(() => {
  cleanup()
  getBoundIdentity.mockReturnValue(null)
  window.dispatchEvent(new Event('offline-identity-changed'))
  localStorage.removeItem('language')
  expect(write).not.toHaveBeenCalled()
  vi.resetAllMocks()
})

const invoice = { ...file, category: 'invoice', service_receipt_revision: 1 }
const invoiceScan = ready([
  'Service invoice', 'Workshop: North End', 'Invoice date: 2026-04-24', 'Service description: Oil change',
  'Parts 37.50', 'Labour 62.50', 'Subtotal 100.00', 'VAT 20.00', 'Invoice total EUR 120.00',
  'Paid EUR 120.00', 'Next service: 2027-04-24',
].join('\n'))

const repairFile = { ...invoice, repair_receipt_revision: 1 }
const repairText = 'Workshop: East End\nRepair date: 2026-04-20\nRepair description: Front pads\nTotal EUR 42.75'

it('requires an explicit choice when the invoice mentions both service and repair', async () => {
  attachmentApi.get.mockResolvedValue({ data: repairFile })
  attachmentApi.getOcr.mockResolvedValue(ready('Service invoice\n' + repairText))
  const router = open()
  await screen.findByText(/both service and repair/)
  expect(field('category').value).toBe('')
  expect(field('category').checkValidity()).toBe(false)
  expect(field('fuelVolume')).toBeNull()
  fireEvent.click(button('Continue'))
  expect(router.state.location.pathname).toBe(path)
  change('category', 'service')
  expect(field('serviceDescription').value).toBe('')
  change('serviceDescription', 'Unrelated service notes')
  change('category', 'repair')
  expect(field('repairDescription').value).toBe('Front pads')
  expect(field('serviceDescription')).toBeNull()
  change('merchant', 'Edited workshop')
  change('repairDescription', 'Replaced front pads\nChecked wear')
  change('totalPaid', '47,25')
  change('currency', 'USD')
  change('purchaseDate', '2026-04-21')
  attachmentApi.get.mockResolvedValue({ data: { ...repairFile, revision: 2, repair_receipt_revision: 2 } })
  fireEvent.click(button('Continue to repair form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/repair/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/East End|workshop|pads|47\.25|USD|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    date: '2026-04-21', vendor: 'Edited workshop', amount: '47.25', currency: 'USD',
    repairDescription: 'Replaced front pads\nChecked wear',
    receipt: { kind: 'repair', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('preserves a user-selected category and cleared repair text through late recognition', async () => {
  const late = Promise.withResolvers()
  attachmentApi.get.mockResolvedValue({ data: repairFile })
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('category')).toBeTruthy())
  change('category', 'repair')
  change('repairDescription', 'Edited')
  change('repairDescription', '')
  await act(async () => late.resolve(ready('Service invoice\n' + repairText)))
  await screen.findByDisplayValue('East End')
  expect(field('category').value).toBe('repair')
  expect(field('repairDescription').value).toBe('')
  expect(field('totalPaid').value).toBe('42.75')
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
})

it('offers no repair option with older or stale attachment details', async () => {
  attachmentApi.get.mockResolvedValue({ data: { ...invoice, repair_receipt_revision: 2 } })
  attachmentApi.getOcr.mockResolvedValue(ready(repairText))
  open()
  await screen.findByDisplayValue('East End')
  expect(field('category').value).toBe('')
  expect(field('category').querySelector('option[value="repair"]')).toBeNull()
})

it.each(['older server', 'linked as service'])('rechecks a simple repair receipt before continuing (%s)', async reason => {
  attachmentApi.get.mockResolvedValue({ data: { ...repairFile, category: 'receipt' } })
  attachmentApi.getOcr.mockResolvedValue(ready(repairText))
  const router = open()
  await screen.findByDisplayValue('Front pads')
  expect(field('category').value).toBe('repair')
  const linked = reason === 'linked as service'
  attachmentApi.get.mockResolvedValue({ data: linked ? { ...invoice, expense_link: { kind: 'service', id: 23 } } : invoice })
  fireEvent.click(button('Continue to repair form'))
  if (linked) {
    await screen.findByText('Expense form')
    expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/service/add', search: '?edit=23', state: null })
  } else {
    await screen.findByRole('alert')
    expect(router.state.location.pathname).toBe(path)
    expect(field('repairDescription').value).toBe('Front pads')
  }
})

it('passes one editable invoice total and the latest document reference only to the service form', async () => {
  attachmentApi.get.mockResolvedValue({ data: invoice })
  attachmentApi.getOcr.mockResolvedValue(invoiceScan)
  const router = open()
  await screen.findByDisplayValue('North End')
  expect(field('category').value).toBe('service')
  expect(field('serviceDescription').value).toBe('Oil change')
  expect(field('totalPaid').value).toBe('120')
  change('serviceDescription', 'Oil change\nFilter replaced')
  change('merchant', 'North End Garage')
  change('category', 'fuel')
  change('fuelVolume', '3')
  change('category', 'service')
  expect(field('fuelVolume')).toBeNull()
  attachmentApi.get.mockResolvedValue({ data: { ...invoice, revision: 2, service_receipt_revision: 2 } })
  fireEvent.click(button('Continue to service form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/service/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/North End|Oil change|Filter replaced|EUR|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    vendor: 'North End Garage', date: '2026-04-24', amount: '120', currency: 'EUR',
    serviceDescription: 'Oil change\nFilter replaced',
    receipt: { kind: 'service', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('retains manual and cleared service fields through a delayed scan, then cancels without a write', async () => {
  const late = Promise.withResolvers()
  attachmentApi.get.mockResolvedValue({ data: invoice })
  attachmentApi.getOcr.mockReturnValue(late.promise)
  const router = open()
  await waitFor(() => expect(field('category')).toBeTruthy())
  change('category', 'service')
  change('merchant', 'Edited workshop')
  change('serviceDescription', 'Manual entry')
  change('serviceDescription', '')
  await act(async () => late.resolve(invoiceScan))
  await screen.findByDisplayValue('2026-04-24')
  expect(field('serviceDescription').value).toBe('')
  expect(field('merchant').value).toBe('Edited workshop')
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
  expect(router.state.location).toMatchObject({ search: '?open=17', state: null })
})

it('keeps the invoice in review when the server cannot confirm service linking', async () => {
  attachmentApi.get.mockResolvedValue({ data: invoice })
  attachmentApi.getOcr.mockResolvedValue(invoiceScan)
  const router = open()
  await screen.findByDisplayValue('North End')
  attachmentApi.get.mockResolvedValue({ data: file })
  fireEvent.click(button('Continue to service form'))
  await screen.findByRole('alert')
  expect(router.state.location.pathname).toBe(path)
  expect(field('serviceDescription').value).toBe('Oil change')
})

it('does not offer service creation from an older document response or classify its invoice as fuel', async () => {
  attachmentApi.getOcr.mockResolvedValue(invoiceScan)
  open()
  await screen.findByDisplayValue('North End')
  expect(field('category').value).toBe('')
  expect(field('category').querySelector('option[value="service"]')).toBeNull()
})

it('passes only a private reference to the fuel form, keeping source currency and edits in account memory', async () => {
  const router = open()
  await screen.findByDisplayValue('Estación Norte')
  expect(screen.getByText(/Van/)).toBeTruthy()
  expect(document.querySelector('img').getAttribute('src')).toBe('/api/attachments/17/view')
  expect(field('currency').value).toBe('EUR')
  expect(field('purchaseDate').value).toBe('2026-05-20')
  expect(field('category').value).toBe('fuel')
  expect(field('totalPaid').value).toBe('31.38')
  expect(field('fuelVolume').value).toBe('20')
  expect(field('unitPrice').value).toBe('1.569')
  expect(field('unit').value).toBe('liters')
  change('merchant', 'Corrected station')
  change('totalPaid', '32.98')
  attachmentApi.get.mockResolvedValue({ data: { ...file, revision: 2, fuel_receipt_revision: 2 } })
  fireEvent.click(button('Continue to fuel form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/fuel/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/Estación|Corrected|32\.98|31\.38|1\.569|Gasolina|station\.jpg/)
  const handoff = readPrivateNavigationState(destination.state)
  expect(handoff.prefill).toMatchObject({
    vendor: 'Corrected station', date: '2026-05-20', amount: '32.98', currency: 'EUR',
    receipt: { vehicleId: 4, attachmentId: 17, revision: 2, fuelVolume: '20', unitPrice: '1.569', unit: 'liters' },
  })
  expect(JSON.stringify(handoff)).not.toContain('Gasolina')
  getBoundIdentity.mockReturnValue({ ...owner, generation: 'c'.repeat(64) })
  window.dispatchEvent(new Event('offline-identity-changed'))
  getBoundIdentity.mockReturnValue(owner)
  expect(readPrivateNavigationState(destination.state)).toBeNull()
})

it.each([{ fuel_receipt_revision: undefined }, { revision: 2 }, { filename: 'replacement.jpg' }])(
  'blocks handoff for an incompatible server or changed document %j', async change => {
    const router = open()
    await screen.findByDisplayValue('Estación Norte')
    attachmentApi.get.mockResolvedValue({ data: { ...file, ...change } })
    fireEvent.click(button('Continue to fuel form'))
    await screen.findByText(/unavailable for expense review/)
    expect(router.state.location.pathname).toBe(path)
  },
)

it('fills untouched fields on late recognition without replacing a correction or an explicitly cleared field', async () => {
  const late = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('merchant')).toBeTruthy())
  change('merchant', 'Typed first')
  change('totalPaid', '10.25')
  change('totalPaid', '')
  change('currency', 'RON')
  await act(async () => late.resolve(ready()))
  await screen.findByDisplayValue('2026-05-20')
  expect(field('merchant').value).toBe('Typed first')
  expect(field('totalPaid').value).toBe('')
  expect(field('currency').value).toBe('RON')
  expect(field('unitPrice').value).toBe('1.569')
})

it.each(['failed', 'no text', 'read error', 'ambiguous'])('supports a manual review when recognition returns %s', async reason => {
  if (reason === 'failed') attachmentApi.getOcr.mockResolvedValue({ data: { ocr_state: 'failed' } })
  if (reason === 'no text') attachmentApi.getOcr.mockResolvedValue(ready(''))
  if (reason === 'read error') attachmentApi.getOcr.mockRejectedValue(new Error('Offline'))
  if (reason === 'ambiguous') attachmentApi.getOcr.mockResolvedValue(ready('Date 06/07/2026\nTotal $10.00\nTotal $10.01'))
  const router = open()
  await waitFor(() => expect(field('merchant')).toBeTruthy())
  for (const name of ['purchaseDate', 'currency', 'totalPaid']) expect(field(name).value, name).toBe('')
  change('category', 'fuel')
  change('merchant', 'Manual station')
  change('purchaseDate', '2026-06-17')
  change('currency', 'USD')
  change('totalPaid', '10.05')
  fireEvent.click(button('Continue to fuel form'))
  await screen.findByText('Expense form')
  expect(readPrivateNavigationState(router.state.location.state).prefill).toMatchObject({
    date: '2026-06-17', currency: 'USD', amount: '10.05', vendor: 'Manual station',
  })
})

it('cancels a review without changing the file and can reopen the exact document after reload', async () => {
  const router = open()
  await screen.findByDisplayValue('Estación Norte')
  change('merchant', 'Unsaved correction')
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
  cleanup()
  const reopened = open(path)
  await screen.findByDisplayValue('Estación Norte')
  expect(screen.queryByDisplayValue('Unsaved correction')).toBeNull()
  fireEvent.click(button('View documents'))
  await screen.findByText('Documents')
  expect(reopened.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
})

it('discards private edits and old OCR results when navigating between vehicles', async () => {
  const late = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValue(late.promise)
  const router = open()
  await waitFor(() => expect(field('merchant')).toBeTruthy())
  change('merchant', 'Vehicle one')
  vehicleApi.getHeader.mockResolvedValue({ data: { ...vehicle, id: 5, name: 'Vehicle two' } })
  attachmentApi.get.mockResolvedValue({ data: { ...file, id: 18, vehicle_id: 5 } })
  attachmentApi.getOcr.mockResolvedValue(ready('Merchant: Second Station\nTotal GBP 9.99'))
  await act(async () => router.navigate('/vehicles/5/receipts/18/review'))
  await screen.findByDisplayValue('Second Station')
  await act(async () => late.resolve(ready()))
  expect(field('merchant').value).toBe('Second Station')
  expect(field('totalPaid').value).toBe('9.99')
  expect(document.body.textContent).not.toContain('Estación Norte')
  expect(screen.queryByDisplayValue('Vehicle one')).toBeNull()
})

it('removes the draft on account change, including edits made before OCR finished', async () => {
  const late = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('merchant')).toBeTruthy())
  change('merchant', 'Previous owner')
  getBoundIdentity.mockReturnValue({ owner_id: 2, owner_key: 'c'.repeat(64), generation: 'd'.repeat(64) })
  act(() => window.dispatchEvent(new Event('offline-identity-changed')))
  await act(async () => late.resolve(ready()))
  expect(screen.queryByDisplayValue('Previous owner')).toBeNull()
  expect(document.body.textContent).not.toContain('Estación Norte')
  expect(screen.queryByRole('button', { name: 'Continue to fuel form' })).toBeNull()
})

it.each(['fuel', 'parking', 'insurance'])('opens the existing %s record instead of starting another draft', async kind => {
  attachmentApi.get.mockResolvedValue({ data: { ...file, entry_id: kind === 'insurance' ? null : 40, expense_link: { kind, id: 40 } } })
  const router = open()
  await screen.findByText('Expense form')
  expect(router.state.location).toMatchObject({ pathname: `/vehicles/4/${kind}/add`, search: '?edit=40' })
  expect(attachmentApi.getOcr).not.toHaveBeenCalled()
})

it.each(['archived', 'other vehicle', 'other attachment', 'other header', 'unresolved link', 'legacy cache', 'read failed'])(
  'does not offer an expense draft for %s', async reason => {
    if (reason === 'archived') vehicleApi.getHeader.mockResolvedValue({ data: { ...vehicle, archived: true } })
    if (reason === 'other vehicle') attachmentApi.get.mockResolvedValue({ data: { ...file, vehicle_id: 5 } })
    if (reason === 'other attachment') attachmentApi.get.mockResolvedValue({ data: { ...file, id: 18 } })
    if (reason === 'other header') vehicleApi.getHeader.mockResolvedValue({ data: { ...vehicle, id: 5 } })
    if (reason === 'unresolved link') attachmentApi.get.mockResolvedValue({ data: { ...file, expense_link: { kind: 'unavailable' } } })
    if (reason === 'legacy cache') attachmentApi.get.mockResolvedValue({ data: { ...file, expense_link: undefined } })
    if (reason === 'read failed') attachmentApi.get.mockRejectedValue(new Error('Private server details'))
    open()
    await screen.findByRole('alert')
    expect(field('merchant')).toBeNull()
    expect(document.body.textContent).not.toContain('Private server details')
    expect(attachmentApi.getOcr).not.toHaveBeenCalled()
  })

it('resolves a new link on Continue before passing anything to the fuel form', async () => {
  const router = open()
  await screen.findByDisplayValue('Estación Norte')
  attachmentApi.get.mockResolvedValue({ data: { ...file, expense_link: { kind: 'service', id: 73 } } })
  fireEvent.click(button('Continue to fuel form'))
  await screen.findByText('Expense form')
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/service/add', search: '?edit=73', state: null })
})

it('keeps edits after a failed recheck and lets Cancel win over an outstanding response', async () => {
  const router = open()
  await screen.findByDisplayValue('Estación Norte')
  change('merchant', 'My correction')
  attachmentApi.get.mockRejectedValueOnce(new Error('Server error'))
  fireEvent.click(button('Continue to fuel form'))
  await screen.findByRole('alert')
  expect(field('merchant').value).toBe('My correction')
  const pending = Promise.withResolvers()
  attachmentApi.get.mockReturnValueOnce(pending.promise)
  fireEvent.click(button('Continue to fuel form'))
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
  await act(async () => pending.resolve({ data: file }))
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
})

const taxFile = { ...repairFile, tax_receipt_revision: 1 }
const taxText = [
  'Road tax receipt', 'Merchant: Town Office', 'Tax description: Vehicle licence', 'Payment date: 2026-04-24',
  'Amount paid EUR 12.50', 'Renewal date: 2027-04-24', 'Frequency: annual',
].join('\n')

it('hands off only checked tax fields in private state and rechecks the saved document', async () => {
  attachmentApi.get.mockResolvedValue({ data: taxFile })
  attachmentApi.getOcr.mockResolvedValue(ready(taxText))
  const router = open()
  await screen.findByDisplayValue('Vehicle licence')
  expect(field('category').value).toBe('tax')
  expect(field('purchaseDate').value).toBe('2026-04-24')
  expect(field('totalPaid').value).toBe('12.5')
  expect(field('currency').value).toBe('EUR')
  for (const name of ['merchant', 'tax_type', 'valid_until', 'recurring', 'recurrence_type']) {
    expect(field(name)).toBeNull()
  }
  change('taxDescription', ' Registration fee ')
  change('purchaseDate', '2026-04-25')
  change('totalPaid', '13,75')
  change('currency', 'USD')
  change('category', 'repair')
  expect(field('taxDescription')).toBeNull()
  change('repairDescription', 'Other work')
  change('category', 'tax')
  attachmentApi.get.mockResolvedValue({ data: { ...taxFile, revision: 2, tax_receipt_revision: 2 } })
  fireEvent.click(button('Continue to tax form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/tax/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/Registration|Office|13\.75|USD|licence|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    taxDescription: 'Registration fee', date: '2026-04-25', amount: '13.75', currency: 'USD',
    receipt: { kind: 'tax', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('requires a payment date when only the renewal date was printed, and allows cancellation', async () => {
  attachmentApi.get.mockResolvedValue({ data: taxFile })
  attachmentApi.getOcr.mockResolvedValue(ready('Road tax receipt\nRenewal date: 2027-01-15\nTotal GBP 18'))
  const router = open()
  await screen.findByDisplayValue('18')
  expect(field('purchaseDate').value).toBe('')
  expect(field('purchaseDate').checkValidity()).toBe(false)
  expect(field('taxDescription').checkValidity()).toBe(true)
  fireEvent.click(button('Continue to tax form'))
  expect(router.state.location.pathname).toBe(path)
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
})

it('does not let late recognition replace a manual payment date or cleared tax description', async () => {
  const late = Promise.withResolvers()
  attachmentApi.get.mockResolvedValue({ data: taxFile })
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('category')).toBeTruthy())
  change('category', 'tax')
  change('taxDescription', 'Old description')
  change('taxDescription', '')
  change('purchaseDate', '2026-05-01')
  await act(async () => late.resolve(ready(taxText)))
  await screen.findByDisplayValue('12.5')
  expect(field('taxDescription').value).toBe('')
  expect(field('purchaseDate').value).toBe('2026-05-01')
})

it('offers no tax option until the server supports a linked tax save', async () => {
  attachmentApi.getOcr.mockResolvedValue(ready(taxText))
  open()
  await screen.findByText(/looks like a tax receipt/i)
  expect(field('category').value).toBe('')
  expect(field('category').querySelector('option[value="tax"]')).toBeNull()
})

it.each(['stale', 'linked'])('rechecks the tax document on Continue (%s)', async state => {
  attachmentApi.get.mockResolvedValue({ data: taxFile })
  attachmentApi.getOcr.mockResolvedValue(ready(taxText))
  const router = open()
  await screen.findByDisplayValue('Vehicle licence')
  change('taxDescription', 'Correction')
  attachmentApi.get.mockResolvedValue({ data: state === 'stale'
    ? { ...taxFile, revision: 2 }
    : { ...file, expense_link: { kind: 'tax', id: 35 } } })
  fireEvent.click(button('Continue to tax form'))
  if (state === 'linked') {
    await screen.findByText('Expense form')
    expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/tax/add', search: '?edit=35', state: null })
  } else {
    await screen.findByRole('alert')
    expect(router.state.location.pathname).toBe(path)
    expect(field('taxDescription').value).toBe('Correction')
  }
})

const consumableFile = { ...invoice, consumable_receipt_revision: 1 }
const purchaseText = [
  'Consumables receipt', 'Item: Cabin filter', 'Purchase date: 2026-04-24', 'Total EUR 12.50',
  'Lifespan: 3 months', 'Replace at 10,000 km', 'Warranty: 12 months', 'Quantity: 4', 'Merchant: Parts Outlet',
].join('\n')
const basket = 'Consumables receipt\nltem: Oil filter EUR 20.00\nItem: Wiper blades EUR 12.50\nPurchase date: 2026-04-24\nTotal EUR 32.50'

it('passes only the approved item and payment details to the private consumable form', async () => {
  attachmentApi.get.mockResolvedValue({ data: consumableFile })
  attachmentApi.getOcr.mockResolvedValue(ready(purchaseText))
  const router = open()
  await screen.findByDisplayValue('Cabin filter')
  expect(field('category').value).toBe('consumable')
  expect(field('purchaseDate').value).toBe('2026-04-24')
  expect(field('totalPaid').value).toBe('12.5')
  expect(field('currency').value).toBe('EUR')
  for (const key of ['merchant', 'brand', 'quantity', 'expected_lifespan_km', 'expected_lifespan_months', 'warranty_months']) {
    expect(field(key)).toBeNull()
  }
  change('consumableDescription', '  Cabin pollen filter  ')
  change('purchaseDate', '2026-04-23')
  change('totalPaid', '13,75')
  change('currency', 'USD')
  attachmentApi.get.mockResolvedValue({ data: { ...consumableFile, revision: 2, consumable_receipt_revision: 2 } })
  fireEvent.click(button('Continue to consumable form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/consumable/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/Cabin|filter|13\.75|2026|USD|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    consumableDescription: 'Cabin pollen filter', date: '2026-04-23', amount: '13.75', currency: 'USD',
    receipt: { kind: 'consumable', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('requires a separate item amount for a basket and preserves the whole invoice for other categories', async () => {
  attachmentApi.get.mockResolvedValue({ data: consumableFile })
  attachmentApi.getOcr.mockResolvedValue(ready(basket))
  const router = open()
  await screen.findByText(/receipt lists several items/i)
  expect(field('totalPaid').getAttribute('aria-describedby')).toContain('item-help')
  expect(field('consumableDescription').value).toBe('')
  expect(field('totalPaid').value).toBe('')
  expect(field('totalPaid').checkValidity()).toBe(false)
  change('category', 'service')
  expect(screen.queryByText(/receipt lists several items/i)).toBeNull()
  expect(field('totalPaid').value).toBe('32.5')
  change('totalPaid', '35.00')
  change('category', 'consumable')
  expect(field('totalPaid').value).toBe('')
  change('consumableDescription', 'Wiper blades')
  fireEvent.click(button('Continue to consumable form'))
  expect(router.state.location.pathname).toBe(path)
  change('totalPaid', '12,50')
  change('category', 'service')
  expect(field('totalPaid').value).toBe('35.00')
  change('category', 'consumable')
  fireEvent.click(button('Continue to consumable form'))
  await screen.findByText('Expense form')
  expect(readPrivateNavigationState(router.state.location.state).prefill).toMatchObject({
    consumableDescription: 'Wiper blades', amount: '12.50', date: '2026-04-24', currency: 'EUR',
  })
})

it('preserves a manual allocation and a cleared description when item recognition finishes late', async () => {
  const late = Promise.withResolvers()
  attachmentApi.get.mockResolvedValue({ data: consumableFile })
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('category')).toBeTruthy())
  change('category', 'consumable')
  change('consumableDescription', 'Old item')
  change('consumableDescription', '')
  change('totalPaid', '20')
  await act(async () => late.resolve(ready(basket)))
  await screen.findByText(/receipt lists several items/i)
  expect(field('totalPaid').value).toBe('20')
  expect(field('consumableDescription').value).toBe('')
  change('consumableDescription', '   ')
  fireEvent.click(button('Continue to consumable form'))
  await screen.findByText('Enter the item description.')
})

it('keeps consumable review unavailable until the server can save the linked purchase', async () => {
  attachmentApi.getOcr.mockResolvedValue(ready(purchaseText))
  open()
  await screen.findByText(/looks like a consumable purchase/i)
  expect(field('category').querySelector('option[value="consumable"]')).toBeNull()
})

it.each(['stale', 'linked'])('rechecks the consumable receipt on Continue (%s)', async state => {
  attachmentApi.get.mockResolvedValue({ data: consumableFile })
  attachmentApi.getOcr.mockResolvedValue(ready(purchaseText))
  const router = open()
  await screen.findByDisplayValue('Cabin filter')
  change('consumableDescription', 'Corrected filter')
  attachmentApi.get.mockResolvedValue({ data: state === 'stale'
    ? { ...consumableFile, revision: 2 }
    : { ...file, entry_id: 35, expense_link: { kind: 'consumable', id: 35 } } })
  fireEvent.click(button('Continue to consumable form'))
  if (state === 'linked') {
    await screen.findByText('Expense form')
    expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/consumable/add', search: '?edit=35', state: null })
  } else {
    await screen.findByRole('alert')
    expect(router.state.location.pathname).toBe(path)
    expect(field('consumableDescription').value).toBe('Corrected filter')
  }
})

const insuranceFile = { ...invoice, insurance_receipt_revision: 1 }
const insuranceText = [
  'Insurance policy', 'Provider: Finch Cover', 'Monthly premium: EUR 12.50', 'Auto-renew: yes',
  'Coverage start: 2026-04-24', 'Coverage end: 2027-04-23', 'Total EUR 150.00', 'Payment date: 2026-04-25',
].join('\n')

it('passes only the reviewed provider, per-payment premium and currency to the private policy form', async () => {
  attachmentApi.get.mockResolvedValue({ data: insuranceFile })
  attachmentApi.getOcr.mockResolvedValue(ready(insuranceText))
  const router = open()
  await screen.findByDisplayValue('Finch Cover')
  expect(field('category').value).toBe('insurance')
  expect(field('insurancePremium').value).toBe('12.5')
  expect(field('currency').value).toBe('EUR')
  for (const key of ['merchant', 'purchaseDate', 'totalPaid', 'payment_frequency', 'start_date', 'end_date', 'auto_renew']) {
    expect(field(key)).toBeNull()
  }
  change('insuranceProvider', '  Blue Cover  ')
  change('insurancePremium', '14,75')
  change('currency', 'USD')
  change('category', 'service')
  expect(field('insurancePremium')).toBeNull()
  expect(field('totalPaid').value).toBe('150')
  change('merchant', 'Workshop')
  change('category', 'insurance')
  attachmentApi.get.mockResolvedValue({ data: { ...insuranceFile, revision: 2, insurance_receipt_revision: 2 } })
  fireEvent.click(button('Continue to insurance form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/insurance/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/Finch|Blue|14\.75|USD|2026|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    provider: 'Blue Cover', premium: '14.75', currency: 'USD',
    receipt: { kind: 'insurance', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('leaves competing premiums blank and keeps the original lines visible for review', async () => {
  attachmentApi.get.mockResolvedValue({ data: insuranceFile })
  attachmentApi.getOcr.mockResolvedValue(ready(insuranceText + '\nAnnual premium: EUR 150'))
  open()
  await screen.findByDisplayValue('Finch Cover')
  expect(field('insurancePremium').value).toBe('')
  expect(field('insurancePremium').checkValidity()).toBe(false)
  expect(document.getElementById('insurancePremium-evidence').textContent).toMatch(/Monthly.+Annual/)
  change('insurancePremium', '150')
  change('insuranceProvider', '  ')
  fireEvent.click(button('Continue to insurance form'))
  await screen.findByRole('alert')
  expect(field('insurancePremium').value).toBe('150')
})

it.each(['insurance', 'insurance_document'])('limits %s files to policy review even without a scan', async category => {
  attachmentApi.get.mockResolvedValue({ data: { ...insuranceFile, category } })
  attachmentApi.getOcr.mockResolvedValue(ready(''))
  open()
  await screen.findByRole('button', { name: 'Continue to insurance form' })
  expect([...field('category').options].map(o => o.value)).toEqual(['', 'insurance'])
  expect(field('insuranceProvider').checkValidity()).toBe(false)
  expect(field('insurancePremium').checkValidity()).toBe(false)
  expect(field('fuelVolume')).toBeNull()
})

it('keeps policy creation unavailable until the server supports the atomic save', async () => {
  attachmentApi.getOcr.mockResolvedValue(ready(insuranceText))
  open()
  await screen.findByText(/looks like an insurance document/i)
  expect(field('category').querySelector('option[value="insurance"]')).toBeNull()
  expect(field('insuranceProvider')).toBeNull()
})

it.each(['stale', 'linked'])('rechecks the insurance document before continuing (%s)', async state => {
  attachmentApi.get.mockResolvedValue({ data: insuranceFile })
  attachmentApi.getOcr.mockResolvedValue(ready(insuranceText))
  const router = open()
  await screen.findByDisplayValue('Finch Cover')
  change('insuranceProvider', 'Corrected')
  attachmentApi.get.mockResolvedValue({ data: state === 'stale'
    ? { ...insuranceFile, revision: 2 }
    : { ...file, expense_link: { kind: 'insurance', id: 35 } } })
  fireEvent.click(button('Continue to insurance form'))
  if (state === 'linked') {
    await screen.findByText('Expense form')
    expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/insurance/add', search: '?edit=35', state: null })
  } else {
    await screen.findByRole('alert')
    expect(router.state.location.pathname).toBe(path)
    expect(field('insuranceProvider').value).toBe('Corrected')
  }
})

const ticket = { ...file, parking_receipt_revision: 1 }
const parkingText = [
  'Parking ticket', 'Merchant: Payment Operator', 'Location: Finch Quay', 'Payment date: 2026-04-24',
  'Amount paid EUR 12.50', 'Permit number: AUTO-987', 'Expiry date: 2027-03-31', 'Renewal: monthly',
].join('\n')

it('passes only the checked parking fields and latest document reference, even with printed renewal terms', async () => {
  attachmentApi.get.mockResolvedValue({ data: ticket })
  attachmentApi.getOcr.mockResolvedValue(ready(parkingText))
  const router = open()
  await screen.findByDisplayValue('Finch Quay')
  expect(field('category').value).toBe('parking')
  expect(field('purchaseDate').value).toBe('2026-04-24')
  expect(field('totalPaid').value).toBe('12.5')
  expect(field('currency').value).toBe('EUR')
  expect(field('merchant')).toBeNull()
  expect(field('permit_expires')).toBeNull()
  expect(field('recurring')).toBeNull()
  change('parkingLocation', ' West Quay ')
  change('purchaseDate', '2026-04-25')
  change('totalPaid', '11,50')
  change('currency', 'GBP')
  change('category', 'fuel')
  change('fuelVolume', '22')
  change('unit', 'liters')
  change('category', 'parking')
  attachmentApi.get.mockResolvedValue({ data: { ...ticket, revision: 2, parking_receipt_revision: 2 } })
  fireEvent.click(button('Continue to parking form'))
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/parking/add', search: '?receipt=17', hash: '' })
  expect(Object.keys(destination.state)).toEqual(['privateRef'])
  expect(JSON.stringify(destination)).not.toMatch(/Quay|Operator|11\.50|GBP|AUTO-987|station\.jpg/)
  expect(readPrivateNavigationState(destination.state).prefill).toEqual({
    vendor: 'West Quay', date: '2026-04-25', amount: '11.50', currency: 'GBP',
    receipt: { kind: 'parking', vehicleId: 4, attachmentId: 17, revision: 2 },
  })
})

it('allows an unreadable location to stay blank even with a readable operator, then cancels to the original', async () => {
  attachmentApi.get.mockResolvedValue({ data: ticket })
  attachmentApi.getOcr.mockResolvedValue(ready(parkingText.replace('Finch Quay', '???')))
  const router = open()
  await screen.findByText('Location: ???', { selector: '#parkingLocation-evidence' })
  expect(field('parkingLocation').getAttribute('aria-describedby')).toBe('parkingLocation-evidence')
  expect(field('parkingLocation').value).toBe('')
  expect(field('parkingLocation').checkValidity()).toBe(true)
  fireEvent.click(button('Cancel'))
  await screen.findByText('Documents')
  expect(router.state.location).toMatchObject({ pathname: '/vehicles/4/search', search: '?open=17' })
})

it('preserves a manually cleared location through late recognition', async () => {
  const late = Promise.withResolvers()
  attachmentApi.get.mockResolvedValue({ data: ticket })
  attachmentApi.getOcr.mockReturnValue(late.promise)
  open()
  await waitFor(() => expect(field('category')).toBeTruthy())
  change('category', 'parking')
  change('parkingLocation', 'My street')
  change('parkingLocation', '')
  await act(async () => late.resolve(ready(parkingText)))
  await screen.findByDisplayValue('12.5')
  expect(field('parkingLocation').value).toBe('')
})

it('uses the merchant when it is the only place on a ticket and rechecks support before continuing', async () => {
  attachmentApi.get.mockResolvedValue({ data: ticket })
  attachmentApi.getOcr.mockResolvedValue(ready('Merchant: Finch Quay\nParking ticket\nDate 18/04/2026\nAmount paid: £12.00'))
  const router = open()
  await waitFor(() => expect(field('parkingLocation')?.value).toBe('Finch Quay'))
  change('parkingLocation', 'Station Road')
  attachmentApi.get.mockResolvedValue({ data: { ...ticket, revision: 2 } })
  fireEvent.click(button('Continue to parking form'))
  await screen.findByRole('alert')
  expect(router.state.location.pathname).toBe(path)
  expect(field('parkingLocation').value).toBe('Station Road')
})

it('does not silently call a parking receipt fuel or send it to an unsupported form', async () => {
  attachmentApi.getOcr.mockResolvedValue(ready('Parking\nDate: 2026-01-02\nTotal paid GBP 3.00'))
  open()
  await screen.findByText(/parking receipt/i)
  expect(field('category').value).toBe('')
  expect(field('category').checkValidity()).toBe(false)
  expect(field('totalPaid').value).toBe('3')
})

it('leaves the user in control of units and refuses to relabel a late per-litre price as gallons', async () => {
  const late = Promise.withResolvers()
  attachmentApi.getOcr.mockReturnValue(late.promise)
  const router = open()
  await waitFor(() => expect(field('merchant')).toBeTruthy())
  change('fuelVolume', '5,25')
  await act(async () => late.resolve(ready()))
  await screen.findByDisplayValue('Estación Norte')
  expect(field('unit').value).toBe('')
  expect(field('unitPrice').value).toBe('')
  change('unit', 'gallons_us')
  expect(field('unitPrice').value).toBe('')
  change('totalPaid', '32,15')
  fireEvent.click(button('Continue to fuel form'))
  await screen.findByText('Expense form')
  expect(readPrivateNavigationState(router.state.location.state).prefill).toMatchObject({
    amount: '32.15', receipt: { unit: 'gallons_us', fuelVolume: '5.25', unitPrice: '' },
  })
})

it('keeps the preview and manual entry available when a large scan exceeds the parser limit', async () => {
  attachmentApi.getOcr.mockResolvedValue(ready('Merchant: Unconfirmed\n' + 'x'.repeat(10_000)))
  open()
  await screen.findByText('Scan complete')
  expect(field('merchant').value).toBe('')
  expect(field('totalPaid').value).toBe('')
  expect(document.querySelector('img')).toBeTruthy()
  change('merchant', 'Manual')
  expect(field('merchant').value).toBe('Manual')
})

it('does not load a noncanonical vehicle or document identifier', async () => {
  open('/vehicles/4/receipts/17x/review')
  await screen.findByRole('alert')
  expect(vehicleApi.getHeader).not.toHaveBeenCalled()
  expect(attachmentApi.get).not.toHaveBeenCalled()
})

// FIX-228: a fuel receipt can be an electricity bill, and a genuine zero bill passes review only as one.
const electricityBill = ready('Merchant: Home Energy\nFecha: 2026-05-20\nTOTAL 0,00 €')

it.each([
  ['zero', '0', 'electricity', true],
  ['zero', '0', 'liquid', false],
  ['blank', '', 'electricity', false],
  ['paid', '12.50', 'electricity', true],
])('takes a %s amount as %s only when allowed', async (_name, amount, energy, passes) => {
  attachmentApi.getOcr.mockResolvedValue(electricityBill)
  const router = open()
  await screen.findByDisplayValue('Home Energy')
  change('category', 'fuel')
  if (energy === 'electricity') fireEvent.click(screen.getByRole('radio', { name: 'Electricity' }))
  change('totalPaid', amount)

  fireEvent.click(button('Continue to fuel form'))

  if (!passes) {
    await waitFor(() => expect(screen.queryByText('Expense form')).toBeNull())
    expect(router.state.location.pathname).toBe(path)
    return
  }
  await screen.findByText('Expense form')
  const destination = router.state.location
  expect(destination).toMatchObject({ pathname: '/vehicles/4/fuel/add', search: '?receipt=17&energy=charging' })
  const handoff = readPrivateNavigationState(destination.state)
  expect(handoff.prefill).toMatchObject({ amount, receipt: { vehicleId: 4, attachmentId: 17 } })
  expect(handoff.prefill.receipt).not.toHaveProperty('fuelVolume')
})

it('hides the liquid fuel measurements while electricity is chosen', async () => {
  open()
  await screen.findByDisplayValue('Estación Norte')
  expect(field('fuelVolume')).toBeTruthy()

  fireEvent.click(screen.getByRole('radio', { name: 'Electricity' }))

  expect(field('fuelVolume')).toBeNull()
})
