import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import ChargingForm from '../components/vehicles/ChargingForm'
import { translations } from '../i18n/translations'
import { initialCharge, sessionValues } from '../utils/chargingForm'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { attachmentApi } from '../services/api'
import { chargingApi } from '../services/chargingApi'
import { supportsChargingQueue } from '../utils/chargingQueue'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'

vi.mock('../utils/chargingQueue', () => ({ supportsChargingQueue: vi.fn() }))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))
vi.mock('../services/api', () => ({ default: {}, attachmentApi: { upload: vi.fn(), get: vi.fn(), getViewUrl: id => '/view/' + id } }))
vi.mock('../services/chargingApi', () => ({
  chargingApi: { getDefaults: vi.fn(), setDefaults: vi.fn(), create: vi.fn(), update: vi.fn() },
}))
const vehicle = { id: 5, name: 'Garage EV', distance_unit: 'miles', current_mileage: 500 }
const plugin = { ...vehicle, distance_unit: 'km', fuel_type: 'plugin_hybrid' }
const measured = {
  id: 12, revision: 3, date: '2025-01-12', location_type: 'home', currency: 'GBP',
  energy_kwh: '10.000', energy_basis: 'metered', measurement_point: 'supply', odometer: 300,
  end_charge_percent: '0.00', session_order: 2, history_complete: false, electric_odometer: 0,
}
const identity = { owner_id: 2, owner_key: 'b'.repeat(64), generation: 'a'.repeat(64) }
const defaults = { enabled: true, currency: 'GBP', tariff_per_kwh: '0.335000' }
const saved = { data: { entry: { id: 12, vehicle_id: 5, revision: 1 } } }
const onSaved = vi.fn()
const labels = translations.en.chargingForm
const field = name => document.getElementById(name)
const fill = (name, value) => fireEvent.change(field(name), { target: { value } })
const submit = () => fireEvent.submit(document.querySelector('form'))
function open(props = {}, language = 'en') {
  localStorage.setItem('language', language)
  return render(<LanguageProvider><AccountCurrencyScope currencyCode="GBP"><MemoryRouter>
    <ChargingForm vehicle={vehicle} vehicleId="5" onSaved={onSaved} {...props} />
  </MemoryRouter></AccountCurrencyScope></LanguageProvider>)
}
beforeEach(() => {
  vi.resetAllMocks()
  supportsChargingQueue.mockResolvedValue(false)
  getBoundIdentity.mockReturnValue(identity)
  chargingApi.getDefaults.mockResolvedValue({ data: defaults })
  chargingApi.create.mockResolvedValue(saved)
  chargingApi.update.mockResolvedValue(saved)
  chargingApi.setDefaults.mockImplementation(async data => ({ data: { enabled: true, ...data } }))
})
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

it.each(['en', 'ro', 'es'])('opens offline without a saved tariff and reports only a durable receipt save in %s', async lang => {
  const strings = translations[lang].chargingForm
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  supportsChargingQueue.mockResolvedValue(true)
  const pending = Promise.withResolvers()
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('quota')).mockReturnValueOnce(pending.promise)
  open({}, lang)
  await screen.findByLabelText(strings.bill)
  expect(screen.getByText(strings.offline).getAttribute('role')).toBe('status')
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
  expect(field('tariff_per_kwh').value).toBe('')
  expect(screen.getByText(strings.saveDefault).disabled).toBe(true)
  fill('billed_total', '4,99')
  fireEvent.click(screen.getByText(strings.evidence))
  fill('end_charge_percent', '80,5')
  fill('history_complete', 'false')
  const file = new File(['photo'], 'charger.jpg', { type: 'image/jpeg' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [file] } })
  submit()
  await screen.findByText(strings.storageFailed)
  expect(field('billed_total').value).toBe('4,99')
  expect(onSaved).not.toHaveBeenCalled()
  submit()
  submit()
  expect(saveExpenseWithReceipt).toHaveBeenCalledTimes(2)
  expect(onSaved).not.toHaveBeenCalled()
  expect(saveExpenseWithReceipt.mock.lastCall[0]).toMatchObject({
    resource: 'charging', payload: {
      vehicle_id: 5, currency: 'GBP', billed_total: '4.99', tariff_per_kwh: null,
      end_charge_percent: '80.50', history_complete: false,
    },
    file, config: { _receiptIdentity: identity },
  })
  pending.resolve({ receiptPending: true })
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(attachmentApi.upload).not.toHaveBeenCalled()
  expect(chargingApi.create).not.toHaveBeenCalled()
})

it('keeps the reviewed file reference and original operation on a lost worker reply', async () => {
  supportsChargingQueue.mockResolvedValue(true)
  saveExpenseWithReceipt.mockRejectedValueOnce(Object.assign(new Error(), { code: 'OFFLINE_ACK_TIMEOUT' }))
    .mockResolvedValueOnce({ receiptPending: true })
  open({ prefill: { amount: '0.00', receipt: { attachmentId: 33, revision: 4 } } })
  await screen.findByLabelText(labels.bill)
  submit()
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox'))
  submit()
  await screen.findByText(labels.storageFailed)
  expect(onSaved).not.toHaveBeenCalled()
  expect(field('billed_total').matches(':disabled')).toBe(true)
  fireEvent.click(screen.getByText(translations.en.common.retry))
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  const [first, second] = saveExpenseWithReceipt.mock.calls
  expect(first).toEqual(second)
  expect(first[0]).toMatchObject({ file: null, attachmentId: 33,
    payload: { receipt_attachment_id: 33, receipt_revision: 4, vehicle_id: 5, billed_total: '0.00' } })
  expect(attachmentApi.upload).not.toHaveBeenCalled()
})

it('preserves an entered rate across reconnection and accepts the plain queue acknowledgement', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  supportsChargingQueue.mockResolvedValue(true)
  open()
  await screen.findByLabelText(labels.energy)
  fill('energy_kwh', '6')
  fill('tariff_per_kwh', '0.45')
  online.mockReturnValue(true)
  fireEvent(window, new Event('online'))
  expect(field('tariff_per_kwh').value).toBe('0.45')
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
  chargingApi.create.mockRejectedValueOnce({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } })
  submit()
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(saveExpenseWithReceipt).not.toHaveBeenCalled()
})

it.each(['en', 'ro', 'es'])('labels measurements, announces errors and rounds once in %s', async language => {
  const dictionary = translations[language]
  const strings = dictionary.chargingForm
  expect(Object.keys(strings)).toEqual(Object.keys(labels))
  open({}, language)
  await screen.findByLabelText(strings.energy)
  for (const key of ['location', 'charger', 'site', 'tariff', 'fee', 'bill', 'basis', 'point']) {
    expect(screen.getByLabelText(strings[key])).toBeTruthy()
  }
  expect(screen.getByLabelText(dictionary.addFuel.odometer + ' (mi)')).toBeTruthy()
  submit()
  expect(screen.getByRole('alert').textContent).toBe(strings.required)
  expect(document.activeElement).toBe(field('energy_kwh'))
  fill('energy_kwh', '3,000')
  fill('measurement_point', 'charger')
  fill('energy_basis', 'estimated')
  expect(field('measurement_point')).toBeNull()
  expect(document.querySelector('output').textContent).toMatch(/1[.,]01/)
  fill('odometer', '0')
  submit()
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(chargingApi.create.mock.calls[0][1]).toMatchObject({
    currency: 'GBP', energy_kwh: '3.000', odometer: 0, tariff_per_kwh: '0.335000',
    fixed_fee: '0.00', billed_total: null, energy_basis: 'estimated', measurement_point: 'unknown',
  })
  for (const key of ['end_charge_percent', 'session_order', 'history_complete', 'electric_odometer']) {
    expect(chargingApi.create.mock.calls[0][1]).not.toHaveProperty(key)
  }
})

it.each(['en', 'ro', 'es'])('accepts measured end level, sequence, coverage and electric distance in %s', async language => {
  const strings = translations[language].chargingForm
  open({ vehicle: plugin }, language)
  await screen.findByLabelText(strings.energy)
  const section = field('charge-evidence')
  expect(section.open).toBe(false)
  fireEvent.click(screen.getByText(strings.evidence))
  for (const label of [strings.endPercent, strings.order, strings.coverage, strings.electricOdometer + ' (km)']) {
    expect(screen.getByLabelText(label).value).toBe('')
  }
  fill('energy_kwh', '12')
  fill('measurement_point', 'supply')
  fill('end_charge_percent', '90,25')
  fill('session_order', '1')
  fill('history_complete', 'true')
  fill('electric_odometer', '500')
  expect(section.open).toBe(true)
  fireEvent.click(screen.getByText(strings.evidence))
  submit()
  expect(section.open).toBe(true)
  expect(document.activeElement).toBe(field('electric_odometer'))
  expect(screen.getByRole('alert').textContent).toBe(strings.invalidElectric)
  fill('odometer', '499')
  submit()
  expect(chargingApi.create).not.toHaveBeenCalled()
  fill('odometer', '500')
  submit()
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(chargingApi.create.mock.lastCall[1]).toMatchObject({
    end_charge_percent: '90.25', session_order: 1, history_complete: true, odometer: 500, electric_odometer: 500,
  })
})

it.each([{}, { fuel_type: 'electric' }, { fuel_type: 'hybrid' }, { ...plugin, distance_unit: '?' }])(
  'requires plug-in hybrid and a known distance unit for an electric reading with %o', async overrides => {
    open({ vehicle: { ...vehicle, ...overrides } })
    fireEvent.click(await screen.findByText(labels.evidence))
    expect(field('electric_odometer')).toBeNull()
  })

it('preloads zero readings and a confirmed gap, sending null only when explicitly cleared', async () => {
  chargingApi.update.mockRejectedValueOnce({ response: { status: 422, data: { field: 'session_order' } } })
  open({ vehicle: plugin, entry: measured })
  await screen.findByLabelText(labels.energy)
  expect(field('charge-evidence').open).toBe(true)
  expect(field('end_charge_percent').value).toBe('0.00')
  expect(field('electric_odometer').value).toBe('0')
  expect(field('session_order').value).toBe('2')
  expect(field('history_complete').value).toBe('false')
  fill('notes', 'Updated')
  fireEvent.click(screen.getByText(labels.evidence))
  submit()
  await screen.findByRole('alert')
  expect(field('charge-evidence').open).toBe(true)
  const keys = ['end_charge_percent', 'electric_odometer', 'session_order', 'history_complete']
  for (const key of keys) {
    expect(chargingApi.update.mock.lastCall[2]).not.toHaveProperty(key)
    fill(key, '')
  }
  submit()
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(chargingApi.update.mock.lastCall[2]).toMatchObject({
    end_charge_percent: null, session_order: null, history_complete: null, electric_odometer: null,
  })
})

it('allows an old electric reading to be removed without entering another or assuming a unit', async () => {
  open({ vehicle: { ...vehicle, distance_unit: null }, entry: measured })
  await screen.findByLabelText(labels.energy)
  expect(field('odometer')).toBeNull()
  expect(field('electric_odometer').tagName).toBe('SELECT')
  expect(field('electric_odometer').selectedOptions[0].textContent).toBe('Keep saved reading (0)')
  fill('electric_odometer', '')
  submit()
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(chargingApi.update.mock.lastCall[2]).toMatchObject({ electric_odometer: null })
  expect(chargingApi.update.mock.lastCall[2]).not.toHaveProperty('odometer')
})

it('isolates home/public and per-currency drafts and only changes a default on explicit request', async () => {
  open()
  await screen.findByLabelText(labels.tariff)
  expect(field('tariff_per_kwh').value).toBe('0.335000')
  fill('currency', 'eur')
  expect(field('tariff_per_kwh').value).toBe('')
  fill('tariff_per_kwh', '0,251234')
  fill('location_type', 'public')
  expect(field('tariff_per_kwh').value).toBe('')
  expect(screen.queryByText(labels.saveDefault)).toBeNull()
  fill('tariff_per_kwh', '0.55')
  fill('location_type', 'home')
  expect(field('tariff_per_kwh').value).toBe('0,251234')
  expect(chargingApi.setDefaults).not.toHaveBeenCalled()
  chargingApi.setDefaults.mockRejectedValueOnce(new Error('Lost reply'))
  fireEvent.click(screen.getByText(labels.saveDefault))
  await screen.findByText(labels.defaultFailed)
  fireEvent.click(screen.getByText(labels.saveDefault))
  await screen.findByText(labels.defaultSaved)
  const [first, retry] = chargingApi.setDefaults.mock.calls
  expect(first).toEqual(retry)
  expect(first[0]).toEqual({ currency: 'EUR', tariff_per_kwh: '0.251234' })
  fireEvent.click(screen.getByText(labels.clearDefault))
  await screen.findByText(labels.defaultCleared)
  expect(chargingApi.setDefaults.mock.lastCall[0]).toEqual({ currency: null, tariff_per_kwh: null })
  expect(field('tariff_per_kwh').value).toBe('0,251234')
  expect(chargingApi.create).not.toHaveBeenCalled()
})

it('keeps unpriced and historical edits independent of the current tariff and rejects stale revisions', async () => {
  chargingApi.update.mockRejectedValueOnce({ response: { status: 409 } })
  open({ entry: { id: 12, date: '2025-01-12', currency: 'GBP', energy_basis: 'metered', energy_kwh: '7.000',
    revision: 6, location_type: 'unknown', odometer: 88, tariff_per_kwh: null, billed_total: null } })
  await screen.findByLabelText(labels.energy)
  expect(field('tariff_per_kwh').value).toBe('')
  expect(document.querySelector('output').textContent).toBe(translations.en.financial.costUnknown)
  fill('notes', 'Reviewed estimate')
  submit()
  await screen.findByText(labels.conflict)
  const [car, id, data, config] = chargingApi.update.mock.calls[0]
  expect([car, id, config.headers['If-Match']]).toEqual(['5', 12, '"6"'])
  expect(data).not.toHaveProperty('odometer')
  expect(data).not.toHaveProperty('location_type')
  expect(data.tariff_per_kwh).toBeNull()
  expect(field('notes').value).toBe('Reviewed estimate')
  expect(onSaved).not.toHaveBeenCalled()
})

it('reuses the uploaded document and request after a lost response', async () => {
  attachmentApi.upload.mockResolvedValue({ data: { attachment: { id: 33, revision: 4 } } })
  chargingApi.create.mockRejectedValueOnce(new Error('No acknowledgement'))
  open()
  await screen.findByLabelText(labels.bill)
  fill('billed_total', '0')
  const file = new File(['sample'], 'proof.pdf', { type: 'application/pdf' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [file] } })
  submit()
  submit()
  await screen.findByText(labels.failed)
  expect(onSaved).not.toHaveBeenCalled()
  expect(field('billed_total').matches(':disabled')).toBe(true)
  fireEvent.click(screen.getByText(translations.en.common.retry))
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
  expect(chargingApi.create).toHaveBeenCalledTimes(2)
  const [first, second] = chargingApi.create.mock.calls
  expect(first).toEqual(second)
  expect(first[1]).toMatchObject({ receipt_attachment_id: 33, receipt_revision: 4, billed_total: '0.00',
    energy_kwh: null, energy_basis: 'unknown' })
  expect(first[2]._receiptIdentity).toEqual(identity)
})

it('distinguishes an unavailable tariff from no default and prevents cross-account saves', async () => {
  chargingApi.getDefaults.mockRejectedValueOnce(new Error('Unavailable'))
  open()
  await screen.findByText(labels.loadFailed)
  expect(field('energy_kwh')).toBeNull()
  fireEvent.click(screen.getByText(translations.en.common.retry))
  await screen.findByLabelText(labels.bill)
  fill('billed_total', '-3.77')
  getBoundIdentity.mockReturnValue({ ...identity, owner_id: 7 })
  submit()
  await screen.findByText(translations.en.auth.sessionExpired)
  expect(chargingApi.create).not.toHaveBeenCalled()
  expect(onSaved).not.toHaveBeenCalled()
})

it.each([{ archived: true }, { charging_writes_enabled: false }])('prevents new charges for %o', state => {
  open({ vehicle: { ...vehicle, ...state } })
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(document.querySelector('form')).toBeNull()
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
})

it('distinguishes zero, unknown, credit, minimum quantities and large but representable bills', () => {
  const cost = values => sessionValues({ ...initialCharge(null, null, 'GBP', defaults), ...values })
  expect(cost({ energy_kwh: '1', tariff_per_kwh: '0', fixed_fee: '1.50' }).total).toBe('1.50')
  expect(cost({ energy_kwh: '1', tariff_per_kwh: '', fixed_fee: '1.50' }).total).toBeNull()
  expect(cost({ energy_kwh: '.001', tariff_per_kwh: '5' }).total).toBe('0.01')
  expect(cost({ energy_kwh: '9999999.999', tariff_per_kwh: '10' }).total).toBe('99999999.99')
  expect(cost({ energy_kwh: '9999999.999', tariff_per_kwh: '10', fixed_fee: '0.01' }).invalid).toBeTruthy()
  expect(cost({ energy_kwh: '9999999.999', tariff_per_kwh: '999999.999999', billed_total: '-0,99' }).total).toBe('-0.99')
})

it.each([['energy_kwh', '0'], ['energy_kwh', '1e5'], ['energy_kwh', '0.0001'], ['odometer', '2147483648'],
  ['end_charge_percent', '-1'], ['end_charge_percent', '100.01'], ['end_charge_percent', '0.001'],
  ['session_order', '0'], ['session_order', '3.5'], ['session_order', '2147483648'], ['history_complete', 'yes'],
  ['electric_odometer', '-1'], ['electric_odometer', '0'], ['electric_odometer', '2147483648'],
  ['tariff_per_kwh', '0.0000001'], ['fixed_fee', '-1'], ['billed_total', '1,2.2'], ['currency', '£']])(
  'refuses invalid %s values such as %s', (key, value) => {
    expect(sessionValues({ ...initialCharge(null, null, 'GBP', defaults), [key]: value }).invalid).toBe(key)
  })

it.each([false, true])('rechecks the same uploaded file on a receipt conflict, already linked = %s', async linked => {
  const doc = { id: 33, vehicle_id: 5, revision: 3, filename: 'stored.pdf', category: 'receipt' }
  attachmentApi.upload.mockResolvedValue({ data: { attachment: doc } })
  attachmentApi.get.mockResolvedValue({ data: { ...doc, revision: 4,
    expense_link: linked ? { kind: 'fuel', id: 1 } : null, entry_id: linked ? 1 : null } })
  chargingApi.create.mockRejectedValueOnce({ response: { status: 409, data: { code: 'RECEIPT_PARENT_MISMATCH' } } })
  open()
  await screen.findByLabelText(labels.bill)
  fill('billed_total', '12')
  const file = new File(['sample'], 'proof.pdf', { type: 'application/pdf' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [file] } })
  submit()
  await screen.findByText(labels.uploaded)
  expect(attachmentApi.get).not.toHaveBeenCalled()
  submit()
  if (linked) {
    await screen.findByText(translations.en.receiptReview.unavailable)
    expect(onSaved).not.toHaveBeenCalled()
    expect(chargingApi.create).toHaveBeenCalledOnce()
  } else {
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(chargingApi.create.mock.lastCall[1]).toMatchObject({ receipt_attachment_id: 33, receipt_revision: 4 })
    expect(chargingApi.create.mock.lastCall[2].headers['Idempotency-Key'])
      .not.toBe(chargingApi.create.mock.calls[0][2].headers['Idempotency-Key'])
  }
  expect(attachmentApi.upload).toHaveBeenCalledOnce()
})
