import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider, Routes, Route, Link } from 'react-router-dom'
import UnsavedChangesProvider from '../components/UnsavedChangesProvider'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import useUnsavedExit from '../hooks/useUnsavedExit'
import EditVehicle from '../pages/vehicles/EditVehicle'
import AddVehicle from '../pages/vehicles/AddVehicle'
import AddVehicleTodo from '../pages/vehicles/AddVehicleTodo'
import AddVehicleReminder from '../pages/vehicles/AddVehicleReminder'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'
import AddVehicleService from '../pages/vehicles/AddVehicleService'
import AddVehicleRepair from '../pages/vehicles/AddVehicleRepair'
import AddVehicleInsurance from '../pages/vehicles/AddVehicleInsurance'
import AddVehicleConsumable from '../pages/vehicles/AddVehicleConsumable'
import AddVehicleParking from '../pages/vehicles/AddVehicleParking'
import AddVehicleTax from '../pages/vehicles/AddVehicleTax'
import api, { vehicleApi, fuelApi, serviceApi, repairApi, consumableApi, reminderApi, attachmentApi, taxApi, insuranceApi } from '../services/api'
import { saveExpenseWithReceipt } from '../utils/receiptExpense'
import * as offlineIdentity from '../utils/offlineIdentity'
import { privateNavigationState } from '../utils/privateNavigation'
import { translations } from '../i18n/translations'

const state = vi.hoisted(() => ({ language: 'en', user: { id: 1, currency: 'GBP', volume_unit: 'liters' } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((v, k) => v?.[k], translations[state.language]) || key
  return { useTranslation: () => ({ t, language: state.language }), useLanguage: () => ({ t, language: state.language }),
    useCurrency: () => ({ currency: { code: 'GBP', symbol: '£' }, symbolFor: code => code === 'EUR' ? '€' : '£', formatCurrency: String }) }
})
vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
  attachmentApi: { upload: vi.fn() },
  reminderApi: { create: vi.fn(), update: vi.fn(), get: vi.fn() },
  vehicleApi: { getHeader: vi.fn(), getById: vi.fn(), create: vi.fn(), update: vi.fn(), uploadPhoto: vi.fn(), deletePhoto: vi.fn() },
  fuelApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
  serviceApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
  repairApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
  consumableApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
  taxApi: { get: vi.fn(), update: vi.fn(), create: vi.fn() },
  insuranceApi: { getAll: vi.fn(), get: vi.fn() },
}))
vi.mock('../utils/receiptExpense', () => ({ saveExpenseWithReceipt: vi.fn() }))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: ({ onFileSelect, onFileChange }) => <input aria-label="Receipt file" type="file"
  onChange={event => (onFileSelect || onFileChange)(event.target.files[0])} /> }))
const vehicle = { id: 1, name: 'Original vehicle', revision: 1, distance_unit: 'km', make: 'Fixture', model: 'Car', year: 2026 }
const entry = { id: 5, revision: 1, date: '2026-01-01', liters: 10, price_per_liter: 2, total_price: 20, odometer: 100,
  full_tank: true, currency: 'GBP', notes: 'Original note' }
const offlineQueued = () => ({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } })
const routers = []
beforeEach(() => {
  vi.resetAllMocks(); state.language = 'en'
  vehicleApi.getHeader.mockResolvedValue({ data: vehicle })
  vehicleApi.getById.mockResolvedValue({ data: vehicle }); vehicleApi.update.mockResolvedValue({ data: { vehicle: { ...vehicle, revision: 2 } } }); vehicleApi.create.mockResolvedValue({ data: { vehicle } })
  vehicleApi.uploadPhoto.mockResolvedValue({ data: {} }); vehicleApi.deletePhoto.mockResolvedValue({ data: {} })
  fuelApi.get.mockResolvedValue({ data: entry }); fuelApi.update.mockResolvedValue({ data: {} })
  serviceApi.get.mockResolvedValue({ data: { ...entry, service_types: ['oil_change'] } })
  api.post.mockResolvedValue({ data: { todo: { id: 7, revision: 1 } } }); api.put.mockResolvedValue({ data: { todo: { id: 7, revision: 2 } } })
  reminderApi.create.mockResolvedValue({ data: { reminder: { id: 7, revision: 1 } } }); reminderApi.update.mockResolvedValue({ data: { reminder: { id: 7, revision: 2 } } })
  attachmentApi.upload.mockResolvedValue({ data: { id: 8 } })
  insuranceApi.getAll.mockResolvedValue({ data: { policies: [] } })
  saveExpenseWithReceipt.mockResolvedValue({ receiptPending: true })
})
afterEach(() => { cleanup(); for (const router of routers.splice(0)) router.dispose(); vi.restoreAllMocks() })
function ExitButton({ onLogout }) {
  const confirmExit = useUnsavedExit()
  return <button onClick={async () => { if (await confirmExit()) onLogout() }}>Sign out</button>
}
function Shell() {
  const [account, setAccount] = useState(1)
  if (account === 0) return <p>Signed out</p>
  return <><button onClick={() => setAccount(x => x + 1)}>Change account</button>
    <UnsavedChangesProvider key={account}>
      <Link to="/sidebar">Sidebar</Link><ExitButton onLogout={() => setAccount(0)} />
      <Routes>
        <Route path="/vehicles/:id/todo/add" element={<AddVehicleTodo />} />
        <Route path="/vehicles/:id/reminder/add" element={<AddVehicleReminder />} />
        <Route path="/vehicles/add" element={<AddVehicle />} />
        <Route path="/vehicles/:id/edit" element={<EditVehicle />} />
        <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
        <Route path="/vehicles/:id/service/add" element={<AddVehicleService />} />
        <Route path="/vehicles/:id/repair/add" element={<AddVehicleRepair />} />
        <Route path="/vehicles/:id/insurance/add" element={<AddVehicleInsurance />} />
        <Route path="/vehicles/:id/consumable/add" element={<AddVehicleConsumable />} />
        <Route path="/vehicles/:id/parking/add" element={<AddVehicleParking />} />
        <Route path="/vehicles/:id/tax/add" element={<AddVehicleTax />} />
        <Route path="*" element={<p>Destination</p>} />
      </Routes>
    </UnsavedChangesProvider>
  </>
}
function mount(path = '/vehicles/1/edit', options = {}) {
  const [pathname, query = ''] = path.split('?')
  const router = createMemoryRouter([{ path: '*', element: <ConfirmProvider><Shell /></ConfirmProvider> }], {
    initialEntries: ['/vehicles/1/expenses?year=2025&month=2&category=fuel&page=3', options.state ? { pathname, search: query, state: options.state } : path],
  })
  routers.push(router)
  const view = render(<StrictMode><RouterProvider router={router} /></StrictMode>)
  return { ...view, router }
}
async function field(view, name, value) {
  const el = await waitFor(() => { const input = view.container.querySelector(`[name="${name}"]`); expect(input).toBeTruthy(); return input })
  if (value !== undefined) await act(async () => { fireEvent.change(el, { target: { value } }) })
  return el
}
async function choose(label) { await act(async () => { fireEvent.click(screen.getByRole('button', { name: label, exact: true })) }) }
const stay = () => choose(translations[state.language].unsavedChanges.stay)
const discard = () => choose(translations[state.language].unsavedChanges.discard)
const dialog = () => screen.findByRole('dialog', { name: translations[state.language].unsavedChanges.title })

const editReads = {
  fuel: fuelApi.get, service: serviceApi.get, repair: repairApi.get, reminder: reminderApi.get,
  consumable: consumableApi.get, insurance: insuranceApi.get, parking: api.get, tax: taxApi.get, todo: api.get,
}
it.each(Object.keys(editReads))(
  'opens the %s form with a compact header and no edit request', async resource => {
    vehicleApi.getHeader.mockResolvedValue({ data: {
      ...vehicle, distance_unit: 'miles', current_mileage: 850, license_plate: 'TEST',
    } })
    const view = mount(`/vehicles/1/${resource}/add`)
    if (resource === 'consumable') {
      expect((await field(view, 'odometer')).value).toBe('850')
    } else {
      const detail = ['fuel', 'service', 'repair', 'reminder'].includes(resource) ? '850 miles' : 'TEST'
      await screen.findByText(`Fixture Car • ${detail}`)
    }
    expect(vehicleApi.getHeader).toHaveBeenCalledWith('1')
    expect(vehicleApi.getHeader).toHaveBeenCalledTimes(1)
    expect(vehicleApi.getById).not.toHaveBeenCalled()
    expect(editReads[resource]).not.toHaveBeenCalled()
    if (resource === 'tax') expect(insuranceApi.getAll).toHaveBeenCalledWith('1')
  })

it.each([
  ['service', { work_order_number: 'WO-12' }, 'work_order_number', 'WO-12'],
  ['repair', { root_cause: 'Flat tire' }, 'root_cause', 'Flat tire'],
  ['reminder', { reminder_type: 'custom', title: 'Check tire pressure' }, 'title', 'Check tire pressure'],
  ['consumable', { install_odometer: 55 }, 'odometer', '55'],
  ['insurance', { provider: 'Saved insurer' }, 'provider', 'Saved insurer'],
  ['parking', { location: 'North car park' }, 'location', 'North car park'],
  ['todo', { title: 'Replace tire' }, 'title', 'Replace tire'],
])('starts the %s edit with the header and waits for both before exposing saved fields', async (resource, saved, name, value) => {
  const header = Promise.withResolvers()
  const record = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValue(header.promise)
  editReads[resource].mockReturnValue(record.promise)
  const view = mount(`/vehicles/1/${resource}/add?edit=5`)
  expect(vehicleApi.getHeader).toHaveBeenCalledWith('1')
  expect(editReads[resource]).toHaveBeenCalledWith(({ parking: '/parking/5', todo: '/todos/5' })[resource] || '5')
  await act(async () => { record.resolve({ data: { ...entry, vehicle_id: 1, ...saved } }) })
  expect(view.container.querySelector('form')).toBeNull()
  await act(async () => { header.resolve({ data: { ...vehicle, current_mileage: 850 } }) })
  expect((await field(view, name)).value).toBe(value)
  expect(vehicleApi.getHeader).toHaveBeenCalledTimes(1)
  expect(editReads[resource]).toHaveBeenCalledTimes(1)
  await act(async () => { await view.router.navigate('/sidebar') })
  expect(view.router.state.location.pathname).toBe('/sidebar')
})

it.each(['service', 'repair'])('keeps the saved %s total until a component cost changes', async resource => {
  editReads[resource].mockResolvedValue({ data: { ...entry, parts_cost: 20, labor_cost: 10, amount: 25, odometer: 0 } })
  const view = mount(`/vehicles/1/${resource}/add?edit=5`)
  const total = await field(view, 'total_cost')
  expect(total.value).toBe('25')
  expect((await field(view, 'mileage')).value).toBe('0')
  await field(view, 'labor_cost', '15')
  expect(Number(total.value)).toBe(35)
  expect(editReads[resource]).toHaveBeenCalledTimes(1)
})

it.each(['en', 'ro', 'es'])('announces fuel loading in %s without exposing a partial edit', async language => {
  state.language = language
  const pending = Promise.withResolvers()
  fuelApi.get.mockReturnValue(pending.promise)
  const view = mount('/vehicles/1/fuel/add?edit=5')
  const progress = await screen.findByRole('status', { name: translations[language].common.loading })
  expect(view.container.querySelector('form')).toBeNull()
  await act(async () => { pending.resolve({ data: entry }) })
  expect((await field(view, 'notes')).value).toBe(entry.notes)
  expect(progress.isConnected).toBe(false)
})

function openTaxEdit() {
  const pending = { header: Promise.withResolvers(), policies: Promise.withResolvers(), record: Promise.withResolvers() }
  vehicleApi.getHeader.mockReturnValue(pending.header.promise)
  insuranceApi.getAll.mockReturnValue(pending.policies.promise)
  taxApi.get.mockReturnValue(pending.record.promise)
  const view = mount('/vehicles/1/tax/add?edit=5')
  expect(vehicleApi.getHeader).toHaveBeenCalledWith('1')
  expect(insuranceApi.getAll).toHaveBeenCalledWith('1')
  expect(taxApi.get).toHaveBeenCalledWith('5')
  return { view, pending }
}
const taxResponses = {
  header: vehicle,
  policies: { policies: [{ id: 3, provider: 'Saved insurer', policy_type: 'comprehensive' }] },
  record: { ...entry, vehicle_id: 1, revision: 8, amount: 120, tax_type: 'road_tax', insurance_policy_id: 3, due_date: '2026-10-01' },
}
it('waits for the policy list and saves the linked tax entry with its own revision', async () => {
  const { view, pending } = openTaxEdit()
  await act(async () => {
    pending.header.resolve({ data: taxResponses.header })
    pending.record.resolve({ data: taxResponses.record })
  })
  expect(view.container.querySelector('form')).toBeNull()
  await act(async () => { pending.policies.resolve({ data: taxResponses.policies }) })
  expect((await field(view, 'insurance_policy_id')).value).toBe('3')
  expect((await field(view, 'valid_until')).value).toBe('2026-10-01')
  await field(view, 'notes', 'Edited note')
  for (const read of [vehicleApi.getHeader, taxApi.get, insuranceApi.getAll]) expect(read).toHaveBeenCalledTimes(1)
  await choose('Save')
  await screen.findByText('Destination')
  expect(taxApi.update).toHaveBeenCalledWith('5', expect.objectContaining({ insurance_policy_id: 3, notes: 'Edited note' }),
    expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"8"' }) }))
})

it.each(['header', 'policies', 'record'])('leaves the tax edit on %s failure even when the other reads finish late', async failed => {
  const { view, pending } = openTaxEdit()
  await act(async () => { pending[failed].reject(new Error('Unavailable')) })
  expect(view.router.state.location.pathname).toBe('/vehicles')
  await act(async () => { await view.router.navigate('/sidebar') })
  await act(async () => {
    for (const key of Object.keys(pending)) {
      if (key !== failed) pending[key].resolve({ data: taxResponses[key] })
    }
  })
  expect(view.router.state.location.pathname).toBe('/sidebar')
  expect(taxApi.update).not.toHaveBeenCalled()
})

it('does not present missing policy data as an empty policy list on a tax edit', async () => {
  const { view, pending } = openTaxEdit()
  await act(async () => {
    pending.header.resolve({ data: vehicle })
    pending.record.resolve({ data: taxResponses.record })
    pending.policies.resolve({ data: {} })
  })
  expect(view.router.state.location.pathname).toBe('/vehicles')
  expect(view.container.querySelector('form')).toBeNull()
})

it('ignores a failed service read after leaving the loading form', async () => {
  const record = Promise.withResolvers()
  serviceApi.get.mockReturnValue(record.promise)
  const view = mount('/vehicles/1/service/add?edit=5')
  await waitFor(() => expect(serviceApi.get).toHaveBeenCalledWith('5'))
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) })
  expect(view.router.state.location.pathname).toBe('/sidebar')
  await act(async () => { record.reject(new Error('Previous record unavailable')) })
  expect(view.router.state.location.pathname).toBe('/sidebar')
})

it.each([
  ['service', 'total_cost', 'shop_name'],
  ['repair', 'total_cost', 'shop_name'],
  ['parking', 'amount', 'location'],
  ['tax', 'amount', null],
])('keeps the statement prefill and dirty guard after a delayed %s header', async (resource, amount, vendor) => {
  vi.spyOn(offlineIdentity, 'getBoundIdentity').mockReturnValue({ owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })
  const prefill = { date: '2026-01-03', amount: 42.5, vendor: 'Statement vendor', currency: 'EUR' }
  const header = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValue(header.promise)
  const view = mount(`/vehicles/1/${resource}/add`, { state: privateNavigationState({ prefill }) })
  await act(async () => { header.resolve({ data: vehicle }) })
  expect((await field(view, 'date')).value).toBe(prefill.date)
  const amountInput = await field(view, amount)
  expect(amountInput.value).toBe('42.5')
  expect(amountInput.labels[0].textContent).toContain('€')
  if (vendor) expect((await field(view, vendor)).value).toBe(prefill.vendor)
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) })
  await dialog()
  await stay()
  expect((await field(view, amount)).value).toBe('42.5')
})

it.each(['close', 'sidebar', 'history', 'query'])('preserves typed values on %s, then proceeds only after discard', async exit => {
  const view = mount(); const name = await field(view, 'name', 'Keep this vehicle')
  const leave = async () => {
    if (exit === 'close') await choose('Close')
    if (exit === 'sidebar') await act(async () => { fireEvent.click(screen.getByText('Sidebar')) })
    if (exit === 'history') await act(async () => { await view.router.navigate(-1) })
    if (exit === 'query') await act(async () => { await view.router.navigate('/vehicles/1/edit?tab=other') })
  }
  await leave(); await dialog()
  expect(document.activeElement.textContent).toBe('Keep editing')
  await stay(); expect(name.value).toBe('Keep this vehicle'); expect(view.router.state.location.pathname).toBe('/vehicles/1/edit')
  await leave(); await dialog(); await discard()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(view.router.state.location.pathname + view.router.state.location.search).toBe(exit === 'sidebar' ? '/sidebar' : exit === 'query' ? '/vehicles/1/edit?tab=other' : '/vehicles/1/expenses?year=2025&month=2&category=fuel&page=3')
})

it('leaves a clean loaded form without confirmation and restores focus after Escape on a dirty one', async () => {
  const view = mount(); await field(view, 'name'); await choose('Close')
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => { await view.router.navigate('/vehicles/1/edit') })
  await field(view, 'name', 'Edited')
  const close = screen.getByRole('button', { name: 'Close' }); close.focus(); await choose('Close'); await dialog()
  await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
  expect(document.activeElement).toBe(close); expect((await field(view, 'name')).value).toBe('Edited')
})

it.each(['en', 'ro', 'es'])('localizes the discard confirmation (%s)', async language => {
  state.language = language; const view = mount(); await field(view, 'name', 'Changed')
  await choose(translations[language].common.close); await dialog(); await stay()
  expect((await field(view, 'name')).value).toBe('Changed')
})

it('protects a photo-only edit and preserves it after an upload failure', async () => {
  const view = mount(); await field(view, 'name')
  vehicleApi.uploadPhoto.mockRejectedValueOnce(new Error('Photo rejected'))
  const file = new File(['receipt'], 'photo.png', { type: 'image/png' })
  await act(async () => { fireEvent.change(view.container.querySelector('input[type="file"]'), { target: { files: [file] } }) })
  await choose('Close'); await dialog(); await stay()
  await choose('Save'); await waitFor(() => expect(vehicleApi.uploadPhoto).toHaveBeenCalled())
  expect(view.router.state.location.pathname).toBe('/vehicles/1/edit')
  await choose('Close'); await dialog(); await stay()
  await field(view, 'name', 'Edited after partial save')
  await choose('Save'); await screen.findByText('Destination'); expect(vehicleApi.uploadPhoto).toHaveBeenLastCalledWith('1', file)
  expect(vehicleApi.update).toHaveBeenLastCalledWith('1', expect.objectContaining({ name: 'Edited after partial save' }), expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"2"' }) }))
})

it.each([['name', 'Renamed', false], ['purchase_price', '12000', true]])(
  'resends a stored purchase currency only with a purchase price edit (%s)', async (name, value, sent) => {
    vehicleApi.getById.mockResolvedValue({ data: { ...vehicle, purchase_currency: 'KWD', purchase_price: 10000 } })
    const view = mount(); await field(view, name, value)
    expect(view.container.querySelector('[name="purchase_currency"]')).toBeNull()
    await choose('Save'); await screen.findByText('Destination')
    const payload = vehicleApi.update.mock.lastCall[1]
    expect('purchase_currency' in payload).toBe(sent)
    expect(payload.purchase_currency).toBe(sent ? 'KWD' : undefined)
  })

it.each([
  ['tax', 'tax_type', 'road_tax', taxApi.create],
  ['parking', 'parking_type', 'street', api.post],
])('shows the localized reason when the server refuses a %s entry', async (resource, typeField, typeValue, create) => {
  create.mockRejectedValueOnce({ response: { data: { error: 'Server English', message_key: 'validation.unsupportedCurrencyPrecision' } } })
  const view = mount(`/vehicles/1/${resource}/add`)
  await field(view, typeField, typeValue); await field(view, 'amount', '4.25')
  await choose('Save'); await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
  expect(await screen.findByText(translations.en.validation.unsupportedCurrencyPrecision)).toBeTruthy()
  expect(screen.queryByText('Server English')).toBeNull()
})

it('keeps failed updates dirty and releases both route and unload guards only after success', async () => {
  const view = mount(); await field(view, 'name', 'Changed')
  const unload = () => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented }
  expect(unload()).toBe(true)
  vehicleApi.update.mockRejectedValueOnce({ response: { data: { error: 'Save rejected' } } })
  await choose('Save'); await screen.findByText('Save rejected'); expect(unload()).toBe(true)
  await choose('Close'); await dialog(); await stay()
  await choose('Save'); await screen.findByText('Destination'); expect(unload()).toBe(false)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each(['online', 'queued'])('returns to exact expense filters after a durable %s save', async mode => {
  if (mode === 'queued') fuelApi.update.mockRejectedValueOnce(offlineQueued())
  const target = '/vehicles/1/expenses?year=2025&month=2&category=fuel&page=3'
  const view = mount('/vehicles/1/fuel/add?edit=5', { state: { expenseReturnTo: target } })
  await field(view, 'notes', 'Saved note'); await choose('Save'); await screen.findByText('Destination')
  expect(view.router.state.location.pathname + view.router.state.location.search).toBe(target)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('does not treat network errors as queued success', async () => {
  fuelApi.update.mockRejectedValueOnce(new Error('Network unavailable'))
  const view = mount('/vehicles/1/fuel/add?edit=5'); await field(view, 'notes', 'Still here')
  await choose('Save'); await screen.findByText('Network unavailable')
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await stay()
  expect((await field(view, 'notes')).value).toBe('Still here')
})

it('retains a receipt-only edit until the receipt store acknowledges its save', async () => {
  let complete
  saveExpenseWithReceipt.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const view = mount('/vehicles/1/fuel/add?edit=5'); await field(view, 'notes')
  const file = new File(['original bytes'], 'receipt.pdf', { type: 'application/pdf' })
  await act(async () => { fireEvent.change(screen.getByLabelText('Receipt file'), { target: { files: [file] } }) })
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await stay()
  await choose('Save'); await waitFor(() => expect(complete).toBeTypeOf('function'))
  expect(view.router.state.location.pathname).toBe('/vehicles/1/fuel/add')
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog()
  await act(async () => { complete({ receiptPending: true }) }); await screen.findByText('Destination')
  expect(screen.queryByRole('dialog')).toBeNull(); expect(view.router.state.location.pathname).toBe('/vehicles/1')
  expect(saveExpenseWithReceipt).toHaveBeenCalledWith(expect.objectContaining({ file }))
})

it('retains receipt bytes after storage refusal', async () => {
  saveExpenseWithReceipt.mockRejectedValueOnce(new Error('Storage full'))
  const view = mount('/vehicles/1/fuel/add?edit=5'); await field(view, 'notes')
  const file = new File(['bytes'], 'receipt.pdf')
  await act(async () => { fireEvent.change(screen.getByLabelText('Receipt file'), { target: { files: [file] } }) })
  await choose('Save'); await screen.findByText('Storage full')
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await stay()
  await choose('Save'); await screen.findByText('Destination')
  expect(saveExpenseWithReceipt).toHaveBeenLastCalledWith(expect.objectContaining({ file }))
})

it('guards custom service-type selections and consumable inputs', async () => {
  const view = mount('/vehicles/1/service/add?edit=5'); await field(view, 'notes')
  await choose('Tire Rotation')
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await discard()
  await act(async () => { await view.router.navigate('/vehicles/1/consumable/add') })
  await field(view, 'brand', 'Keep brand')
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await stay()
  expect((await field(view, 'brand')).value).toBe('Keep brand')
})

it('dismisses an old-account dialog and remounts without its private input', async () => {
  const view = mount(); await field(view, 'name', 'Private account A')
  await choose('Close'); await dialog(); await choose('Change account')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect((await field(view, 'name')).value).toBe('Original vehicle')
  await choose('Close'); await screen.findByText('Destination')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('asks before explicit sign-out and keeps edits if canceled', async () => {
  const view = mount(); await field(view, 'name', 'Stay signed in')
  await choose('Sign out'); await dialog(); await stay()
  expect((await field(view, 'name')).value).toBe('Stay signed in')
  await choose('Sign out'); await dialog(); await discard()
  await screen.findByText('Signed out'); expect(screen.queryByRole('dialog')).toBeNull()
})

it('ignores a late save redirect after account change unmounts the old form', async () => {
  let finish
  vehicleApi.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = mount(); await field(view, 'name', 'Old account save'); await choose('Save')
  await waitFor(() => expect(finish).toBeTypeOf('function')); await choose('Change account')
  await field(view, 'name')
  await act(async () => { finish({ data: { vehicle } }) })
  expect(view.router.state.location.pathname).toBe('/vehicles/1/edit')
  expect((await field(view, 'name')).value).toBe('Original vehicle')
})

it('does not discard a pending photo when only the parent update was queued', async () => {
  vehicleApi.update.mockRejectedValueOnce(offlineQueued())
  const view = mount(); await field(view, 'name')
  const file = new File(['photo'], 'photo.png', { type: 'image/png' })
  await act(async () => { fireEvent.change(view.container.querySelector('input[type="file"]'), { target: { files: [file] } }) })
  await choose('Save'); await screen.findByText(translations.en.unsavedChanges.fileNotSaved)
  expect(vehicleApi.uploadPhoto).not.toHaveBeenCalled()
  await choose('Close'); await dialog(); await stay()
  await choose('Save'); await screen.findByText('Destination')
  expect(vehicleApi.uploadPhoto).toHaveBeenCalledWith('1', file)
})

it('retries a new vehicle photo against the created record, including subsequent edits', async () => {
  vehicleApi.uploadPhoto.mockRejectedValueOnce(new Error('Photo upload failed'))
  const view = mount('/vehicles/add'); await field(view, 'name', 'First name'); await field(view, 'make', 'Make'); await field(view, 'model', 'Model')
  const file = new File(['photo'], 'photo.png', { type: 'image/png' })
  await act(async () => { fireEvent.change(view.container.querySelector('input[type="file"]'), { target: { files: [file] } }) })
  await choose('Save'); await waitFor(() => expect(vehicleApi.uploadPhoto).toHaveBeenCalledTimes(1))
  await field(view, 'name', 'Revised name'); await choose('Save'); await screen.findByText('Destination')
  expect(vehicleApi.create).toHaveBeenCalledTimes(1)
  expect(vehicleApi.update).toHaveBeenCalledWith(1, expect.objectContaining({ name: 'Revised name' }), expect.anything())
  expect(vehicleApi.uploadPhoto).toHaveBeenLastCalledWith(1, file)
})

it.each(['todo', 'reminder'])('retains a failed %s document and retries the same saved parent', async resource => {
  attachmentApi.upload.mockRejectedValueOnce(new Error('Document upload failed'))
  const view = mount(`/vehicles/1/${resource}/add`)
  if (resource === 'reminder') { await field(view, 'reminder_type', 'custom'); await field(view, 'due_date', '2026-12-31') }
  await field(view, 'title', 'First title')
  const file = new File(['original document'], 'document.pdf')
  await act(async () => { fireEvent.change(screen.getByLabelText('Receipt file'), { target: { files: [file] } }) })
  await choose('Save'); await waitFor(() => expect(attachmentApi.upload).toHaveBeenCalledTimes(1))
  await act(async () => { fireEvent.click(screen.getByText('Sidebar')) }); await dialog(); await stay()
  await field(view, 'title', 'Revised title'); await choose('Save'); await screen.findByText('Destination')
  const create = resource === 'todo' ? api.post : reminderApi.create
  const update = resource === 'todo' ? api.put : reminderApi.update
  expect(create).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledWith(resource === 'todo' ? '/todos/7' : 7, expect.objectContaining({ title: 'Revised title' }), expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"1"' }) }))
  const upload = attachmentApi.upload.mock.lastCall
  expect(upload[0]).toBe(file)
  expect(upload[1]).toMatchObject({ [`${resource}Id`]: 7, category: 'document' })
  expect(upload[1]).not.toHaveProperty('entryId')
})

const taskOptions = { task_options_version: 1, reminder_enabled: true, estimate_amount: '0.00', estimate_currency: 'RON' }
it('keeps the stored currency and repeat interval when editing a task, even after the account changes currency', async () => {
  api.get.mockResolvedValue({ data: { ...taskOptions, id: 5, revision: 12, vehicle_id: 1, title: 'Check oil',
    recurring: true, frequency: 'monthly', frequency_value: 3, due_date: '2027-04-01' } })
  const view = mount('/vehicles/1/todo/add?edit=5')
  const estimate = await field(view, 'estimate_amount')
  expect(estimate.value).toBe('0.00')
  expect(estimate.labels[0].textContent).toContain('RON')
  const reminder = await field(view, 'reminder_enabled')
  expect(reminder.checked).toBe(true)
  await field(view, 'estimate_amount', '18,5')
  await field(view, 'due_date', '2027-04-02')
  expect(reminder.checked).toBe(true)
  await choose('Close'); await dialog(); await stay()
  await choose('Save'); await screen.findByText('Destination')
  expect(api.put).toHaveBeenCalledWith('/todos/5', expect.objectContaining({
    estimate_amount: '18.50', estimate_currency: 'RON', frequency_value: 3,
    reminder_enabled: true, due_date: '2027-04-02',
  }), expect.objectContaining({ headers: expect.objectContaining({ 'If-Match': '"12"' }) }))
})

it('clears the currency with the estimate, disables reminders without a date and preserves all other task settings', async () => {
  api.get.mockResolvedValue({ data: { ...taskOptions, id: 5, revision: 1, vehicle_id: 1, title: 'Oil',
    due_date: '2027-04-01' } })
  const view = mount('/vehicles/1/todo/add?edit=5')
  await field(view, 'estimate_amount', '')
  await field(view, 'due_date', '')
  const reminder = await field(view, 'reminder_enabled')
  expect(reminder.disabled).toBe(true)
  expect(reminder.checked).toBe(false)
  await choose('Save'); await screen.findByText('Destination')
  expect(api.put.mock.calls[0][1]).toMatchObject({
    estimate_amount: null, estimate_currency: null, reminder_enabled: false, title: 'Oil',
  })
})

it('adds a zero estimate to an ordinary task and queues its stored currency with the original intent offline', async () => {
  vehicleApi.getHeader.mockResolvedValue({ data: { ...vehicle, task_options_version: 1 } })
  api.post.mockRejectedValueOnce(offlineQueued())
  const view = mount('/vehicles/1/todo/add')
  await field(view, 'title', 'Check oil')
  const estimate = await field(view, 'estimate_amount', '0')
  expect(estimate.labels[0].textContent).toContain('GBP')
  const reminder = await field(view, 'reminder_enabled')
  expect(reminder.disabled).toBe(true)
  await field(view, 'due_date', '2027-04-02')
  fireEvent.click(reminder)
  await choose('Save'); await screen.findByText('Destination')
  expect(api.post.mock.calls[0][1]).toMatchObject({ estimate_amount: '0.00', estimate_currency: 'GBP', reminder_enabled: true })
  expect(api.post.mock.calls[0][2].headers['Idempotency-Key']).toBeTruthy()
})

it('uses the old task request contract if the header lacks the options version', async () => {
  const view = mount('/vehicles/1/todo/add')
  await field(view, 'title', 'Check oil')
  expect(document.getElementById('todo-estimate')).toBeNull()
  expect(document.getElementById('todo-reminder')).toBeNull()
  await choose('Save'); await screen.findByText('Destination')
  for (const key of Object.keys(taskOptions)) expect(api.post.mock.calls[0][1]).not.toHaveProperty(key)
})

it('keeps a reminder-only edit dirty, retains a daily recurrence and reuses the intent on retry', async () => {
  api.get.mockResolvedValue({ data: { ...taskOptions, id: 5, revision: 1, vehicle_id: 1, title: 'Oil',
    recurring: true, frequency: 'daily', frequency_value: 2, due_date: '2027-04-01' } })
  api.put.mockRejectedValueOnce({ response: { data: { error: 'Try again' } } })
  const view = mount('/vehicles/1/todo/add?edit=5')
  fireEvent.click(await field(view, 'reminder_enabled'))
  await choose('Close'); await dialog(); await stay()
  await choose('Save')
  expect((await screen.findByRole('alert')).textContent).toBe('Try again')
  expect((await field(view, 'reminder_enabled')).checked).toBe(false)
  await choose('Save'); await screen.findByText('Destination')
  const [first, second] = api.put.mock.calls
  expect(first[1]).toMatchObject({ reminder_enabled: false, estimate_amount: '0.00', estimate_currency: 'RON',
    recurring: true, frequency: 'daily', frequency_value: 2 })
  expect(second).toEqual(first)
})

it('rejects an incomplete versioned task instead of silently changing its estimate currency', async () => {
  api.get.mockResolvedValue({ data: { ...taskOptions, id: 5, revision: 1, vehicle_id: 1, title: 'Oil',
    due_date: '2027-04-01', estimate_currency: null } })
  const view = mount('/vehicles/1/todo/add?edit=5')
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/vehicles'))
  expect(view.container.querySelector('form')).toBeNull()
  expect(api.put).not.toHaveBeenCalled()
})

it('offers the saved task to the workshop planner and guards unsaved edits on the way out', async () => {
  api.get.mockResolvedValue({ data: { ...entry, vehicle_id: 1, title: 'Brakes', completed: false, workshop_version: 1 } })
  const view = mount('/vehicles/1/todo/add?edit=5')
  await field(view, 'title', 'Check brakes')
  const plan = screen.getByRole('link', { name: /Plan workshop visit/ })
  expect(plan.getAttribute('href')).toBe('/vehicles/1/appointments?todo=5')
  fireEvent.click(plan)
  await dialog(); await stay()
  expect((await field(view, 'title')).value).toBe('Check brakes')
  expect(api.put).not.toHaveBeenCalled()
})
