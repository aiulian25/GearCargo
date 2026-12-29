import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import EditVehicle from '../pages/vehicles/EditVehicle'
import { vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({ vehicleApi: { getById: vi.fn(), update: vi.fn() } }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((obj, part) => obj?.[part], translations.en) ?? key
  return { useLanguage: () => ({ t }), useCurrency: () => ({ symbolFor: () => '£' }) }
})

const { maintenance, common } = translations.en
const vehicle = {
  id: 1, revision: 17, name: 'My car', make: 'Fixture', model: 'Car', year: 2025,
  fuel_type: 'electric', distance_unit: 'km', maintenance_template_version: 1,
}
const button = name => screen.getByRole('button', { name })
const field = key => document.getElementById('mi_' + key)
const toggle = key => field(key + '_disabled')
const change = (key, value) => fireEvent.change(field(key), { target: { value } })
const dirty = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

beforeEach(() => {
  vi.clearAllMocks()
  vehicleApi.update.mockResolvedValue({ data: { vehicle: { ...vehicle, revision: 18 } } })
})
afterEach(cleanup)

async function edit(properties = {}) {
  vehicleApi.getById.mockResolvedValue({ data: { ...vehicle, ...properties } })
  render(<MemoryRouter initialEntries={['/vehicles/1/edit']}>
    <Routes>
      <Route path="/vehicles/:id/edit" element={<EditVehicle />} />
      <Route path="/vehicles/:id" element={<p>Saved</p>} />
    </Routes>
  </MemoryRouter>)
  await screen.findByDisplayValue(vehicle.name)
  if (!properties.maintenance_intervals) fireEvent.click(button(maintenance.intervalsTitle))
}

async function save() {
  fireEvent.click(button(common.save))
  await screen.findByText('Saved')
  expect(vehicleApi.update).toHaveBeenCalledOnce()
  const [id, data, options] = vehicleApi.update.mock.calls[0]
  expect(id).toBe('1')
  expect(options.headers['If-Match']).toBe('"17"')
  expect(Object.keys(data).filter(key => key.startsWith('mi_') || key === 'intervals')).toEqual([])
  return data
}

it.each([['km', '10000', '100000'], ['miles', '6000', '62000'], ['mi', '6000', '62000']])(
  'keeps the existing examples for %s until explicitly edited', async (distance_unit, oil, belt) => {
    await edit({ distance_unit })
    expect(field('oil_change').placeholder).toBe(oil)
    expect(field('timing_belt').placeholder).toBe(belt)
    expect(screen.getByText(maintenance.examplesHint)).toBeTruthy()
    expect(screen.getAllByRole('checkbox')).toHaveLength(11)
    expect(toggle('oil_change').checked).toBe(false)
    fireEvent.click(toggle('oil_change'))
    expect(dirty()).toBe(true)
    expect(field('oil_change').disabled).toBe(true)
    fireEvent.click(toggle('spark_plugs'))
    change('brake_pads', '21000')
    fireEvent.click(button(maintenance.intervalsTitle))
    expect((await save()).maintenance_intervals).toEqual({
      oil_change: 'disabled', spark_plugs: 'disabled', brake_pads: 21000,
    })
  })

it('skips the map entirely on unrelated edits with previously disabled and numeric components', async () => {
  await edit({ maintenance_intervals: { oil_change: 'disabled', brake_pads: 23123 } })
  expect(toggle('oil_change').checked).toBe(true)
  expect(field('brake_pads').value).toBe('23123')
  fireEvent.change(screen.getByDisplayValue(vehicle.name), { target: { value: 'Renamed' } })
  expect(await save()).not.toHaveProperty('maintenance_intervals')
})

it('re-enables individual components without discarding other overrides', async () => {
  await edit({ maintenance_intervals: { oil_change: 'disabled', brake_pads: 23123, spark_plugs: 'disabled', battery: 30003 } })
  fireEvent.click(toggle('oil_change'))
  expect(field('oil_change').disabled).toBe(false)
  expect(field('oil_change').value).toBe('')
  expect(field('oil_change').placeholder).toBe('10000')
  change('brake_pads', '')
  expect((await save()).maintenance_intervals).toEqual({ spark_plugs: 'disabled', battery: 30003 })
})

it('stages a deliberate reset before saving, including exclusions', async () => {
  await edit({ maintenance_intervals: { oil_change: 'disabled', brake_pads: 23123 } })
  fireEvent.click(button(maintenance.resetIntervals))
  expect(await screen.findByText(maintenance.resetPending)).toBeTruthy()
  expect(dirty()).toBe(true)
  expect(field('brake_pads').value).toBe('')
  expect(toggle('oil_change').checked).toBe(false)
  expect(vehicleApi.update).not.toHaveBeenCalled()
  expect((await save()).maintenance_intervals).toBeNull()
})

it.each(['0', '-1', '500001', '1.5', '1e2', 'disabled'])('rejects %s even in a collapsed panel', async value => {
  await edit()
  change('brake_fluid', value)
  fireEvent.click(button(maintenance.intervalsTitle))
  fireEvent.click(button(common.save))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', maintenance.invalidInterval)
  expect(vehicleApi.update).not.toHaveBeenCalled()
  change('brake_fluid', '500000')
  expect((await save()).maintenance_intervals).toEqual({ brake_fluid: 500000 })
})

it('keeps valid legacy overrides editable on older servers without offering exclusions', async () => {
  await edit({ maintenance_template_version: undefined, maintenance_intervals: { oil_change: 20000 } })
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: maintenance.resetIntervals })).toBeNull()
  change('brake_pads', '1')
  expect((await save()).maintenance_intervals).toEqual({ oil_change: 20000, brake_pads: 1 })
})

it.each(['mile', 'unknown', null])('never assumes a distance unit for %s, but permits a reset', async distance_unit => {
  await edit({ distance_unit, distance_unit_locked: true, maintenance_intervals: { oil_change: 4000 } })
  expect(screen.getByText(maintenance.unknownUnit)).toBeTruthy()
  expect(field('oil_change')).toBeNull()
  fireEvent.click(button(maintenance.resetIntervals))
  const data = await save()
  expect(data).not.toHaveProperty('distance_unit')
  expect(data.maintenance_intervals).toBeNull()
})

it('makes an archived vehicle’s intervals read-only', async () => {
  await edit({ archived: true, maintenance_intervals: { oil_change: 'disabled' } })
  expect(toggle('oil_change').disabled).toBe(true)
  expect(field('brake_pads').disabled).toBe(true)
  expect(button(maintenance.resetIntervals).disabled).toBe(true)
})

it('allows a unit choice with only exclusions, but never relabels draft amounts', async () => {
  await edit({ distance_unit: null, distance_unit_locked: false, maintenance_intervals: { oil_change: 'disabled' } })
  expect(field('brake_pads')).toBeNull()
  fireEvent.click(button(translations.en.vehicles.miles))
  expect(toggle('oil_change').checked).toBe(true)
  expect(field('brake_pads').placeholder).toBe('31000')
  change('brake_pads', '9000')
  expect(button(translations.en.vehicles.kilometres).disabled).toBe(true)
  change('brake_pads', '')
  fireEvent.click(button(translations.en.vehicles.kilometres))
  expect(field('brake_pads').placeholder).toBe('50000')
  const data = await save()
  expect(data.distance_unit).toBe('km')
  expect(data).not.toHaveProperty('maintenance_intervals')
})

it('does not relabel unknown units or change existing overrides on unrelated saves', async () => {
  await edit({ distance_unit: 'mileage', distance_unit_locked: true, maintenance_intervals: { oil_change: 1200 } })
  expect(button(translations.en.vehicles.miles).disabled).toBe(true)
  fireEvent.change(screen.getByDisplayValue(vehicle.name), { target: { value: 'Edited' } })
  const data = await save()
  expect(data).not.toHaveProperty('maintenance_intervals')
  expect(data).not.toHaveProperty('distance_unit')
})
