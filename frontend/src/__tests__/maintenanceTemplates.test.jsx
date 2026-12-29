import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import AddVehicle from '../pages/vehicles/AddVehicle'
import EditVehicle from '../pages/vehicles/EditVehicle'
import { vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({
  vehicleApi: { getById: vi.fn(), getMaintenanceTemplates: vi.fn(), create: vi.fn(), update: vi.fn(), uploadPhoto: vi.fn() },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, args) => {
    const text = key.split('.').reduce((value, part) => value?.[part], translations.en)
    if (typeof text !== 'string') throw new Error(`Missing translation: ${key}`)
    return text.replace(/\{(\w+)\}/g, (match, arg) => args?.[arg] ?? match)
  }
  return { useLanguage: () => ({ t }), useCurrency: () => ({ currency: { symbol: '£' }, symbolFor: () => '£' }) }
})

const { maintenance, common, vehicles } = translations.en
const vehicle = {
  id: 1, name: 'Daily', make: 'Brand', model: 'City', year: 2025, revision: 17,
  distance_unit: 'km', fuel_type: 'petrol', maintenance_template_version: 1,
}

function catalogue(unit) {
  const petrol = unit === 'km'
    ? { oil_change: 10000, air_filter: 20000, cabin_filter: 25000, brake_pads: 50000, brake_fluid: 40000,
      transmission_fluid: 60000, coolant: 50000, spark_plugs: 40000, timing_belt: 100000, tires: 50000, battery: 50000 }
    : { oil_change: 6000, air_filter: 12500, cabin_filter: 15500, brake_pads: 31000, brake_fluid: 25000,
      transmission_fluid: 37500, coolant: 31000, spark_plugs: 25000, timing_belt: 62000, tires: 31000, battery: 31000 }
  const diesel = { ...petrol, spark_plugs: 'disabled' }
  const electric = { ...diesel, oil_change: 'disabled', air_filter: 'disabled', timing_belt: 'disabled', transmission_fluid: 'disabled' }
  return { version: 1, distance_unit: unit, templates: { petrol, diesel, electric, hybrid: { ...petrol } } }
}

// jsdom lacks native modal methods. Real keyboard and focus behaviour is tested in Chromium.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
    this.dispatchEvent(new Event('close'))
  }
})
afterAll(() => {
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
})
beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getMaintenanceTemplates.mockImplementation(async unit => ({ data: catalogue(unit) }))
  vehicleApi.create.mockResolvedValue({ data: { vehicle } })
  vehicleApi.update.mockResolvedValue({ data: { vehicle: { ...vehicle, revision: 18 } } })
})
afterEach(cleanup)

const id = name => document.getElementById(name)
const click = element => fireEvent.click(element)
const change = (name, value) => fireEvent.change(id(name), { target: { value } })
const button = name => screen.getByRole('button', { name })
const action = key => document.querySelector(`[data-component="${key}"]`).dataset.action
const dirty = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

async function openForm(overrides = {}) {
  const adding = overrides === null
  vehicleApi.getById.mockResolvedValue({ data: { ...vehicle, ...overrides } })
  render(<MemoryRouter initialEntries={[adding ? '/vehicles/add' : '/vehicles/1/edit']}>
    <Routes>
      <Route path="/vehicles/add" element={<AddVehicle />} />
      <Route path="/vehicles/:id/edit" element={<EditVehicle />} />
      <Route path="/vehicles/:id" element={<p>Vehicle saved</p>} />
      <Route path="/vehicles/:id/health" element={<p>Refresh health</p>} />
    </Routes>
  </MemoryRouter>)
  if (adding) {
    for (const key of ['name', 'make', 'model']) change(key, vehicle[key])
    click(document.querySelector('details summary'))
  } else {
    await screen.findByDisplayValue(vehicle.name)
  }
  const toggle = button(maintenance.intervalsTitle)
  if (toggle.getAttribute('aria-expanded') !== 'true') click(toggle)
  expect(vehicleApi.getMaintenanceTemplates).not.toHaveBeenCalled()
}

async function preview(type) {
  click(id('maintenance-choose'))
  await waitFor(() => expect(id('maintenance-template')?.disabled).toBe(false))
  change('maintenance-template', type)
  expect(document.querySelectorAll('[data-component]')).toHaveLength(11)
}

async function saveEdit(destination = 'Refresh health') {
  click(button(common.save))
  await screen.findByText(destination)
  expect(vehicleApi.update).toHaveBeenCalledOnce()
  const [vehicleId, data, options] = vehicleApi.update.mock.calls[0]
  expect(vehicleId).toBe('1')
  expect(options.headers['If-Match']).toBe('"17"')
  expect(data).not.toHaveProperty('intervals')
  return data
}

it('cancels a preview without changing stored or unsaved values or dirtying a clean editor', async () => {
  await openForm({ maintenance_intervals: { brake_pads: 31001, battery: 'disabled' } })
  await preview('electric')
  click(id('template-keep'))
  click(id('template-cancel'))
  expect(dirty()).toBe(false)
  expect(id('mi_brake_pads').value).toBe('31001')
  expect(id('mi_battery_disabled').checked).toBe(true)
  expect(id('mi_oil_change_disabled').checked).toBe(false)
  change('mi_brake_pads', '22222')
  await preview('diesel')
  click(id('template-cancel'))
  expect(id('mi_brake_pads').value).toBe('22222')
  expect(vehicleApi.update).not.toHaveBeenCalled()
  expect((await saveEdit('Vehicle saved')).maintenance_intervals).toEqual({ brake_pads: 22222, battery: 'disabled' })
})

it('previews every action and stages only selected changes in one revision-checked save', async () => {
  await openForm({ maintenance_intervals: { brake_pads: 31001, battery: 'disabled', oil_change: 7000 } })
  await preview('electric')
  expect(id('template-keep').checked).toBe(true)
  expect(action('spark_plugs')).toBe('disable')
  expect(action('brake_fluid')).toBe('add')
  expect(action('battery')).toBe('preserve')
  expect(action('oil_change')).toBe('preserve')
  expect(id('template-brake_pads').checked).toBe(false)
  click(id('template-brake_pads'))
  expect(action('brake_pads')).toBe('replace')
  click(id('template-coolant'))
  expect(action('coolant')).toBe('preserve')
  click(id('template-apply'))
  expect(id('mi_oil_change').value).toBe('7000')
  expect(id('mi_brake_pads').value).toBe('50000')
  expect(id('mi_coolant').value).toBe('')
  expect(dirty()).toBe(true)
  expect(vehicleApi.update).not.toHaveBeenCalled()
  const expected = { ...catalogue('km').templates.electric, oil_change: 7000, battery: 'disabled' }
  delete expected.coolant
  expect(await saveEdit()).toMatchObject({ fuel_type: 'petrol', maintenance_intervals: expected })
})

it('preserves new edits on reapplication and only overwrites them after explicit opt-in', async () => {
  await openForm({ distance_unit: 'mi', maintenance_intervals: catalogue('miles').templates.diesel })
  change('mi_brake_pads', '28001')
  click(id('mi_battery_disabled'))
  await preview('diesel')
  expect(action('brake_pads')).toBe('preserve')
  expect(action('battery')).toBe('preserve')
  expect(id('template-apply').disabled).toBe(true)
  click(id('template-keep'))
  expect(action('battery')).toBe('replace')
  expect(id('template-apply').disabled).toBe(false)
  click(id('template-apply'))
  expect(id('mi_brake_pads').value).toBe('31000')
  expect(id('mi_battery_disabled').checked).toBe(false)
  change('mi_brake_pads', '27599')
  await preview('diesel')
  expect(id('template-keep').checked).toBe(true)
  expect(id('template-apply').disabled).toBe(true)
  click(id('template-cancel'))
  expect(vehicleApi.getMaintenanceTemplates).toHaveBeenCalledOnce()
  expect((await saveEdit()).maintenance_intervals).toEqual({ ...catalogue('miles').templates.diesel, brake_pads: 27599 })
})

it('keeps a stale edit staged without retrying on the newer revision', async () => {
  vehicleApi.update.mockRejectedValueOnce({ response: {
    status: 409, data: { code: 'REVISION_CONFLICT', error: 'Conflict', current_revision: 18 },
  } })
  await openForm()
  await preview('electric')
  click(id('template-apply'))
  click(button(common.save))
  await screen.findByText(maintenance.conflict)
  expect(vehicleApi.update).toHaveBeenCalledOnce()
  expect(vehicleApi.update.mock.calls[0][2].headers['If-Match']).toBe('"17"')
  expect(id('mi_oil_change_disabled').checked).toBe(true)
  expect(dirty()).toBe(true)
})

it.each([{ archived: true }, { distance_unit: 'unknown' }, { maintenance_template_version: undefined }])(
  'omits the picker on incompatible vehicles %o', async overrides => {
    await openForm(overrides)
    expect(id('maintenance-choose')).toBeNull()
  })

it.each(['network', 'wrong unit', 'wrong version', 'missing component', 'out of range'])(
  'offers a safe retry for a failed catalogue read (%s)', async reason => {
    const data = catalogue('km')
    if (reason === 'wrong unit') data.distance_unit = 'miles'
    if (reason === 'wrong version') data.version = 2
    if (reason === 'missing component') delete data.templates.electric.cabin_filter
    if (reason === 'out of range') data.templates.petrol.coolant = 500001
    if (reason === 'network') vehicleApi.getMaintenanceTemplates.mockRejectedValueOnce(new Error('offline'))
    else vehicleApi.getMaintenanceTemplates.mockResolvedValueOnce({ data })
    await openForm({ maintenance_intervals: { brake_pads: 23000 } })
    click(id('maintenance-choose'))
    await screen.findByRole('alert')
    expect(id('template-apply')?.disabled ?? true).toBe(true)
    expect(id('mi_brake_pads').value).toBe('23000')
    click(button(common.retry))
    await waitFor(() => expect(id('maintenance-template')?.disabled).toBe(false))
    expect(vehicleApi.getMaintenanceTemplates).toHaveBeenCalledTimes(2)
    expect(vehicleApi.update).not.toHaveBeenCalled()
    expect(dirty()).toBe(false)
  })

it('cancels a pending read and ignores a late result', async () => {
  let resolve
  vehicleApi.getMaintenanceTemplates.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  await openForm()
  click(id('maintenance-choose'))
  await waitFor(() => expect(vehicleApi.getMaintenanceTemplates).toHaveBeenCalledOnce())
  const [, signal] = vehicleApi.getMaintenanceTemplates.mock.calls[0]
  click(id('template-cancel'))
  expect(signal.aborted).toBe(true)
  await act(async () => resolve({ data: catalogue('km') }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(dirty()).toBe(false)
})

it('resets the staged template, unlocks the unit and creates once with fresh, editable mile examples', async () => {
  await openForm(null)
  await preview('hybrid')
  click(id('template-apply'))
  expect(id('mi_oil_change').value).toBe('10000')
  expect(button(vehicles.miles).disabled).toBe(true)
  click(id('maintenance-reset'))
  expect(button(vehicles.miles).disabled).toBe(false)
  click(button(vehicles.miles))
  await preview('electric')
  expect(vehicleApi.getMaintenanceTemplates.mock.calls.map(([unit]) => unit)).toEqual(['km', 'miles'])
  click(id('template-apply'))
  expect(id('mi_oil_change_disabled').checked).toBe(true)
  expect(id('mi_brake_pads').value).toBe('31000')
  change('mi_brake_pads', '29501')
  expect(vehicleApi.create).not.toHaveBeenCalled()
  click(button(common.save))
  await screen.findByText('Refresh health')
  expect(vehicleApi.create).toHaveBeenCalledOnce()
  const [data, options] = vehicleApi.create.mock.calls[0]
  expect(data.distance_unit).toBe('miles')
  expect(data.maintenance_intervals).toEqual({ ...catalogue('miles').templates.electric, brake_pads: 29501 })
  expect(data).not.toHaveProperty('intervals')
  expect(options.headers['Idempotency-Key']).toBeTruthy()
  expect(vehicleApi.update).not.toHaveBeenCalled()
})

it('reopens hidden new-vehicle errors and lets a reset discard the draft before creation', async () => {
  await openForm(null)
  await preview('petrol')
  click(id('template-apply'))
  change('mi_brake_pads', '0')
  click(button(maintenance.intervalsTitle))
  click(document.querySelector('details summary'))
  click(button(common.save))
  await screen.findByText(maintenance.invalidInterval)
  expect(document.querySelector('details').open).toBe(true)
  expect(button(maintenance.intervalsTitle).getAttribute('aria-expanded')).toBe('true')
  await waitFor(() => expect(document.activeElement).toBe(id('mi_brake_pads')))
  expect(vehicleApi.create).not.toHaveBeenCalled()
  click(id('maintenance-reset'))
  click(button(common.save))
  await screen.findByText('Vehicle saved')
  expect(vehicleApi.create.mock.calls[0][0]).not.toHaveProperty('maintenance_intervals')
})

it.each(['add', 'edit'])('resets the already-saved template after a photo failure in %s', async mode => {
  const adding = mode === 'add'
  const intervals = catalogue('km').templates.electric
  const saved = { ...vehicle, revision: 18, maintenance_intervals: intervals }
  const write = adding ? vehicleApi.create : vehicleApi.update
  write.mockResolvedValueOnce({ data: { vehicle: saved } })
  vehicleApi.uploadPhoto.mockRejectedValueOnce({ response: { data: { error: 'Photo failed' } } })
    .mockResolvedValueOnce({ data: {} })
  await openForm(adding ? null : {})
  await preview('electric')
  click(id('template-apply'))
  const photo = new File(['photo'], 'vehicle.jpg', { type: 'image/jpeg' })
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [photo] } })
  click(button(common.save))
  await screen.findByText('Photo failed')
  expect(write.mock.calls[0][adding ? 0 : 1].maintenance_intervals).toEqual(intervals)
  click(id('maintenance-reset'))
  click(button(common.save))
  await waitFor(() => expect(vehicleApi.uploadPhoto).toHaveBeenCalledTimes(2))
  expect(vehicleApi.create).toHaveBeenCalledTimes(adding ? 1 : 0)
  expect(vehicleApi.update).toHaveBeenCalledTimes(adding ? 1 : 2)
  const [, data, options] = vehicleApi.update.mock.lastCall
  expect(options.headers['If-Match']).toBe('"18"')
  expect(data.maintenance_intervals).toBeNull()
})
