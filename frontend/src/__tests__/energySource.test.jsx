import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { AccountCurrencyScope, LanguageProvider } from '../contexts/LanguageContext'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import { vehicleApi, fuelApi } from '../services/api'
import { chargingApi } from '../services/chargingApi'
import { privateNavigationState } from '../utils/privateNavigation'
import english from '../i18n/locale-en'
import AddFuel from '../pages/fuel/AddFuel'
import AddVehicleFuel from '../pages/vehicles/AddVehicleFuel'

const { owner, user } = vi.hoisted(() => ({
  owner: { owner_id: 1, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) },
  user: { id: 1, currency: 'GBP', country_preference: 'GB', volume_unit: 'gallons_uk' },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user }) }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: () => owner }))
vi.mock('../services/api', () => ({
  default: {}, vehicleApi: { getAll: vi.fn(), getHeader: vi.fn() },
  fuelApi: { get: vi.fn(), create: vi.fn(), update: vi.fn() }, attachmentApi: { getViewUrl: id => '/api/attachments/' + id + '/view' },
}))
vi.mock('../services/chargingApi', () => ({
  chargingApi: { getDefaults: vi.fn(), create: vi.fn() },
}))
vi.mock('../components/ui/ScanReceiptBanner', () => ({ default: () => null }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const labels = english.chargingForm
const hybrid = { id: 4, name: 'Plug-in car', fuel_type: 'plugin_hybrid', distance_unit: 'miles' }
const electric = { ...hybrid, id: 7, name: 'Electric car', fuel_type: 'electric' }
const vehiclePath = '/vehicles/4/fuel/add'
const shortcut = '/fuel/add?vehicle=4'
const byName = name => document.querySelector('[name="' + name + '"]')
const set = (field, value) => fireEvent.change(byName(field), { target: { value } })
const choose = label => fireEvent.click(screen.getByRole('radio', { name: label }))

function open(path) {
  render(<LanguageProvider><AccountCurrencyScope currencyCode="GBP"><ConfirmProvider>
    <MemoryRouter initialEntries={['/start', path]} initialIndex={1}>
      <Routes>
        <Route path="/fuel/add" element={<AddFuel />} />
        <Route path="/vehicles/:id/fuel/add" element={<AddVehicleFuel />} />
        <Route path="/start" element={<p>Back to shortcut</p>} />
        <Route path="/vehicles/:id" element={<p>Back to vehicle</p>} />
      </Routes>
    </MemoryRouter>
  </ConfirmProvider></AccountCurrencyScope></LanguageProvider>)
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  vehicleApi.getHeader.mockResolvedValue({ data: hybrid })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [hybrid, electric] } })
  chargingApi.getDefaults.mockResolvedValue({ data: { enabled: true, tariff_per_kwh: null, currency: null } })
  chargingApi.create.mockResolvedValue({ data: { entry: { id: 50, vehicle_id: 4, revision: 1 } } })
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  localStorage.clear()
})

it.each([shortcut, vehiclePath])('preserves a declined fuel draft and starts a blank charge at %s', async path => {
  open(path)
  const fuel = await screen.findByRole('radio', { name: labels.liquid })
  expect(fuel.checked).toBe(true)
  expect(!!byName('vehicle_id')).toBe(path === shortcut)
  expect(byName('fuel_type').querySelector('[value="electric"]')).toBeNull()
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
  set('liters', '20')
  choose(labels.electricity)
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain(labels.switchHint)
  fireEvent.click(within(dialog).getByText(english.unsavedChanges.stay))
  expect(byName('liters').value).toBe('20')
  expect(fuel.checked).toBe(true)
  choose(labels.electricity)
  fireEvent.click(await screen.findByText(english.unsavedChanges.discard))
  await screen.findByRole('heading', { name: labels.add })
  expect(document.activeElement).toBe(screen.getByRole('radio', { name: labels.electricity }))
  expect(byName('energy_kwh').value).toBe('')
  expect(byName('liters')).toBeNull()
  expect(byName('fuel_type')).toBeNull()
  expect(byName('is_full_tank')).toBeNull()
  expect(document.body.textContent).not.toContain(english.units.gallonsUk)
  expect(fuelApi.create).not.toHaveBeenCalled()
  expect(chargingApi.create).not.toHaveBeenCalled()
})

it.each(['/fuel/add', '/vehicles/7/fuel/add'])('only offers charging on an electric vehicle at %s', async path => {
  vehicleApi.getHeader.mockResolvedValue({ data: electric })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [electric] } })
  open(path)
  await screen.findByRole('heading', { name: labels.add })
  expect(screen.queryByRole('radio', { name: labels.liquid })).toBeNull()
  expect(byName('liters')).toBeNull()
  expect(byName('price_per_liter')).toBeNull()
  expect(byName('is_full_tank')).toBeNull()
  if (path === '/fuel/add') expect(byName('vehicle_id').value).toBe('7')
})

it('starts in charging from the expense link and protects an unsaved hybrid charge', async () => {
  vehicleApi.getHeader.mockResolvedValue({ data: { ...hybrid, fuel_type: 'hybrid' } })
  open(vehiclePath + '?energy=charging')
  await screen.findByRole('heading', { name: labels.add })
  expect(screen.getByRole('radio', { name: labels.electricity }).checked).toBe(true)
  set('energy_kwh', '12.345')
  choose(labels.liquid)
  fireEvent.click(await screen.findByText(english.unsavedChanges.stay))
  expect(byName('energy_kwh').value).toBe('12.345')
  choose(labels.liquid)
  fireEvent.click(await screen.findByText(english.unsavedChanges.discard))
  await waitFor(() => expect(byName('liters')?.value).toBe(''))
  expect(byName('energy_kwh')).toBeNull()
})

it('requires a vehicle choice, protects a charge on switch and never crosses vehicles', async () => {
  open('/fuel/add')
  await screen.findByRole('option', { name: electric.name })
  expect(document.querySelector('form')).toBeNull()
  set('vehicle_id', '7')
  await screen.findByRole('heading', { name: labels.add })
  set('energy_kwh', '3.5')
  set('vehicle_id', '4')
  expect((await screen.findByRole('dialog')).textContent).toContain(labels.switchVehicleHint)
  fireEvent.click(screen.getByText(english.unsavedChanges.stay))
  expect(byName('vehicle_id').value).toBe('7')
  expect(byName('energy_kwh').value).toBe('3.5')
  set('vehicle_id', '4')
  fireEvent.click(await screen.findByText(english.unsavedChanges.discard))
  await waitFor(() => expect(byName('liters')?.value).toBe(''))
  expect(byName('vehicle_id').value).toBe('4')
  expect(byName('energy_kwh')).toBeNull()
  expect(document.activeElement).toBe(byName('vehicle_id'))
})

it('resets the source to fuel when switching from a plug-in charge to a petrol vehicle', async () => {
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [hybrid, { id: 5, name: 'Car', fuel_type: 'petrol' }] } })
  open(shortcut)
  fireEvent.click(await screen.findByRole('radio', { name: labels.electricity }))
  await screen.findByRole('heading', { name: labels.add })
  set('vehicle_id', '5')
  expect(screen.getByRole('radio', { name: labels.liquid }).checked).toBe(true)
  expect(byName('liters').value).toBe('')
  expect(byName('energy_kwh')).toBeNull()
})

it('reuses a reviewed document and its bill without interpreting receipt volume as kWh', async () => {
  const state = privateNavigationState({ prefill: {
    date: '2026-05-20', vendor: 'Station', amount: '6.00', currency: 'EUR',
    receipt: { vehicleId: 4, attachmentId: 17, revision: 9, unit: 'liters', fuelVolume: '4', unitPrice: '1.500' },
  } })
  open({ pathname: vehiclePath, search: '?receipt=17', state })
  fireEvent.click(await screen.findByRole('radio', { name: labels.electricity }))
  const confirm = await screen.findByRole('checkbox', { name: labels.confirm })
  expect(byName('date').value).toBe('2026-05-20')
  expect(byName('billed_total').value).toBe('6.00')
  expect(byName('energy_kwh').value).toBe('')
  expect(byName('tariff_per_kwh').value).toBe('')
  fireEvent.submit(document.querySelector('form'))
  expect(chargingApi.create).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  set('site_name', 'Revised station')
  expect(confirm.checked).toBe(false)
  set('site_name', 'Station')
  fireEvent.click(confirm)
  fireEvent.submit(document.querySelector('form'))
  await screen.findByText('Back to vehicle')
  expect(chargingApi.create.mock.calls[0][1]).toMatchObject({
    site_name: 'Station', billed_total: '6.00', currency: 'EUR', energy_kwh: null, tariff_per_kwh: null,
    receipt_attachment_id: 17, receipt_revision: 9,
  })
})

it('distinguishes a failed garage load from an empty garage or archived shortcut', async () => {
  vehicleApi.getAll.mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ data: { vehicles: [hybrid, { ...electric, archived: true }] } })
  open('/fuel/add?vehicle=7')
  expect((await screen.findByRole('alert')).textContent).toBe(english.common.failedToLoad)
  fireEvent.click(screen.getByText(english.common.retry))
  await screen.findByText(english.dashboardLayout.vehicleUnavailable)
  expect(screen.queryByRole('option', { name: electric.name })).toBeNull()
  expect(document.querySelector('form')).toBeNull()
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
})

it('keeps a liquid edit independent of the current vehicle fuel type and the add link', async () => {
  vehicleApi.getHeader.mockResolvedValue({ data: electric })
  fuelApi.get.mockResolvedValue({ data: {
    id: 10, vehicle_id: 7, revision: 5, date: '2025-04-30', liters: 5, fuel_type: 'petrol_95',
    total_price: 7, currency: 'GBP', full_tank: true,
  } })
  open('/vehicles/7/fuel/add?edit=10&energy=charging')
  await waitFor(() => expect(byName('fuel_type')?.value).toBe('petrol_95'))
  expect(screen.queryByRole('radio', { name: labels.electricity })).toBeNull()
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
})

it.each([shortcut, vehiclePath])('saves the same billed kWh on both create paths without liquid fields at %s', async path => {
  const result = Promise.withResolvers()
  chargingApi.create.mockReturnValue(result.promise)
  open(path)
  await screen.findByRole('radio', { name: labels.electricity })
  choose(labels.electricity)
  await screen.findByRole('heading', { name: labels.add })
  set('energy_kwh', '17,125')
  set('billed_total', '0')
  fireEvent.submit(document.querySelector('form'))
  await waitFor(() => expect(chargingApi.create).toHaveBeenCalledOnce())
  expect(screen.getByRole('radio', { name: labels.liquid }).matches(':disabled')).toBe(true)
  const [vehicleId, payload, config] = chargingApi.create.mock.calls[0]
  expect(vehicleId).toBe('4')
  expect(payload).toMatchObject({ energy_kwh: '17.125', billed_total: '0.00', currency: 'GBP' })
  for (const field of ['liters', 'price_per_liter', 'full_tank', 'fuel_type']) expect(payload).not.toHaveProperty(field)
  expect(config.headers['Idempotency-Key']).toBeTruthy()
  expect(fuelApi.create).not.toHaveBeenCalled()
  result.resolve({ data: { entry: { ...payload, vehicle_id: 4, id: 50, revision: 1 } } })
  expect(await screen.findByText(path === shortcut ? 'Back to shortcut' : 'Back to vehicle')).toBeTruthy()
})
