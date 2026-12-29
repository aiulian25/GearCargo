import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import OfflineDraftReview from '../components/PWA/OfflineDraftReview'
import ReceiptDraftReview from '../components/PWA/ReceiptDraftReview'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'

const values = {
  vehicle_id: 7, currency: 'GBP', date: '2024-02-29', location_type: 'public', site_name: 'Main station',
  energy_kwh: '20.750', energy_basis: 'metered', measurement_point: 'charger', charger_type: 'dc',
  fixed_fee: '1.00', tariff_per_kwh: '0.157800', billed_total: '12.00', odometer: 1010, notes: 'My draft',
  receipt_attachment_id: 45, receipt_revision: 7,
}
const current = { ...values, notes: 'Saved earlier', billed_total: '11.05', id: 15, type: 'charging', revision: 6 }
const conflict = {
  id: 'pending', version: 'v2', timestamp: Date.now(), current, recoverable: true,
  path: '/api/vehicles/7/charging/15', method: 'PUT', reason: 'mutation_conflict',
  error: { code: 'REVISION_CONFLICT', httpStatus: 409 }, body: JSON.stringify(values),
}
const labels = translations.en.pwa.sync.recovery
const apply = () => fireEvent.click(screen.getByRole('button', { name: labels.apply }))
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const open = async (overrides = {}, language = 'en') => {
  localStorage.setItem('language', language)
  const review = vi.fn().mockResolvedValueOnce({ entries: [{ ...conflict, ...overrides }] })
    .mockResolvedValue({ entries: [] })
  render(<LanguageProvider><OfflineDraftReview reviewPaused={review} /></LanguageProvider>)
  const local = translations[language].pwa.sync.recovery
  fireEvent.click(await screen.findByRole('button', { name: local.reviewDraft }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  return review
}
afterEach(() => { cleanup(); localStorage.clear() })

it.each(['en', 'ro', 'es'])('compares a charge, edits typed data and preserves receipt identity in %s', async language => {
  const messages = translations[language]
  const review = await open({}, language)
  expect(screen.getByRole('link').getAttribute('href')).toBe('/vehicles/7/charging/15/edit')
  expect(screen.getByRole('cell', { name: 'Saved earlier' })).toBeTruthy()
  expect(screen.getByRole('cell', { name: '12.00' })).toBeTruthy()
  expect(screen.getByRole('cell', { name: '11.05' })).toBeTruthy()
  for (const key of ['vehicle_id', 'receipt_revision', 'receipt_attachment_id']) {
    expect(document.querySelector('[name="' + key + '"]')).toBeNull()
  }
  change(messages.chargingForm.energy, '3,125')
  change(messages.chargingForm.tariff, '0,335')
  change(messages.chargingForm.bill, '0')
  change(messages.addFuel.odometer, '0')
  change(messages.addFuel.notes, 'Checked both')
  fireEvent.click(screen.getByRole('button', { name: messages.pwa.sync.recovery.apply }))
  await waitFor(() => expect(review).toHaveBeenCalledWith({
    type: 'repair', id: 'pending', version: 'v2', currentRevision: 6,
    body: { ...values, energy_kwh: '3.125', tariff_per_kwh: '0.335000', billed_total: '0.00', odometer: 0, notes: 'Checked both' },
  }))
})

it('keeps invalid dates, precision and missing bill or energy local until corrected', async () => {
  const review = await open({ path: '/api/vehicles/7/charging', method: 'POST', reason: 'validation_failed', current: null })
  change(translations.en.addFuel.date, '')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.validation.invalidDate)
  change(translations.en.addFuel.date, '2025-03-01')
  change(translations.en.chargingForm.energy, '0.0001')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.chargingForm.invalid)
  change(translations.en.chargingForm.energy, '')
  change(translations.en.chargingForm.bill, '')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.chargingForm.required)
  expect(review).toHaveBeenCalledOnce()
  change(translations.en.chargingForm.bill, '-1,25')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    body: { ...values, date: '2025-03-01', energy_kwh: null, billed_total: '-1.25',
      energy_basis: 'unknown', measurement_point: 'unknown' },
  })))
})

it('repairs a sparse charge without sending the full server record', async () => {
  const review = await open({ body: JSON.stringify({ notes: 'My draft' }) })
  change(translations.en.addFuel.notes, 'Compared')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    currentRevision: current.revision, body: { notes: 'Compared' },
  })))
})

it('repairs sparse evidence against the saved total and keeps typed values and explicit clears', async () => {
  const form = translations.en.chargingForm
  const draft = { end_charge_percent: '80.25', session_order: 1, history_complete: false, electric_odometer: 0 }
  const review = await open({ body: JSON.stringify(draft), current: { ...current, history_complete: true } })
  expect(screen.getByRole('cell', { name: form.complete })).toBeTruthy()
  expect(screen.getByRole('cell', { name: form.gap })).toBeTruthy()
  expect(screen.getByRole('cell', { name: '1010' })).toBeTruthy()
  expect(screen.queryByLabelText(translations.en.addFuel.odometer)).toBeNull()
  expect(screen.getByLabelText(form.coverage).value).toBe('false')
  change(form.endPercent, '100,01')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(form.invalidPercent)
  change(form.endPercent, '100')
  change(form.order, '0')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(form.invalidOrder)
  change(form.order, '2147483647')
  change(form.electricOdometer, '1011')
  apply()
  expect(screen.getByRole('alert').textContent).toBe(form.invalidElectric)
  expect(review).toHaveBeenCalledOnce()
  change(form.electricOdometer, '1000')
  change(form.coverage, '')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    body: { end_charge_percent: '100.00', session_order: 2147483647, history_complete: null, electric_odometer: 1000 },
  })))
})

it('compares a revised total with a saved electric reading without overwriting the latter', async () => {
  const review = await open({ body: JSON.stringify({ odometer: 10 }), current: { ...current, electric_odometer: 200 } })
  expect(screen.getByRole('cell', { name: '200' })).toBeTruthy()
  expect(screen.queryByLabelText(translations.en.chargingForm.electricOdometer)).toBeNull()
  apply()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.chargingForm.invalidElectric)
  expect(screen.getByLabelText(translations.en.addFuel.odometer).getAttribute('aria-invalid')).toBe('true')
  change(translations.en.addFuel.odometer, '300')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({ body: { odometer: 300 } })))
})

it('keeps zero and a confirmed gap during offline repair and requires the total for a new reading', async () => {
  const draft = { ...values, odometer: null, electric_odometer: 0, history_complete: true }
  const review = await open({ path: '/api/vehicles/7/charging', method: 'POST', reason: 'validation_failed',
    current: null, body: JSON.stringify(draft) })
  apply()
  expect(screen.getByRole('alert').textContent).toBe(translations.en.chargingForm.invalidElectric)
  change(translations.en.addFuel.odometer, '0')
  change(translations.en.chargingForm.coverage, 'false')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    body: { ...draft, odometer: 0, history_complete: false },
  })))
})

it('repairs a sparse validation failure without assuming a currency or discarding metered evidence', async () => {
  const data = { billed_total: '12.345', energy_basis: 'metered', measurement_point: 'charger' }
  const review = await open({ body: JSON.stringify(data), reason: 'validation_failed', current: null })
  change(translations.en.chargingForm.bill, '12,35')
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    body: { ...data, billed_total: '12.35' },
  })))
})

it('shows the server charge and uses only its revision when approving a delete', async () => {
  const review = await open({ method: 'DELETE', body: null })
  expect(screen.getByRole('cell', { name: current.notes })).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  apply()
  await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({
    currentRevision: current.revision, body: null,
  })))
})

it.each([{ vehicle_id: 8 }, { id: 3 }, { type: 'fuel' }, { revision: 0 }])(
  'keeps an unrelated or unverified record out of repair for %o', async fields => {
    await open({ current: { ...current, ...fields } })
    expect(screen.queryByRole('button', { name: labels.apply })).toBeNull()
    expect(screen.getByRole('button', { name: labels.discard })).toBeTruthy()
  })

it('links the paused charging receipt to its own session and the uploaded file', async () => {
  const review = vi.fn().mockResolvedValue({ entries: [{ id: 'upload', resource: 'charging', vehicleId: 7,
    parentId: 15, name: 'receipt.pdf', attachmentId: 45, status: 'parent_conflict' }] })
  render(<LanguageProvider><ReceiptDraftReview count={1} online reviewReceipts={review} /></LanguageProvider>)
  expect((await screen.findByRole('link', { name: labels.viewCharge })).getAttribute('href'))
    .toBe('/vehicles/7/charging/15/edit')
  expect(screen.getByRole('link', { name: translations.en.pwa.sync.receipts.uploadedFile }).getAttribute('href'))
    .toBe('/vehicles/7/search?open=45')
  expect(screen.getByText(translations.en.pwa.sync.receipts.chargeChanged)).toBeTruthy()
  expect(screen.getByRole('button', { name: translations.en.pwa.sync.receipts.retry }).disabled).toBe(true)
})
