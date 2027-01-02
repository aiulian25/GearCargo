import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import VehicleTires from '../pages/vehicles/VehicleTires'
import { translations } from '../i18n/translations'
import { isOfflineWrite } from '../utils/offlinePolicy'
import { mutationTarget, validMutation } from '../utils/mutationProtocol'
import { vehicleApi } from '../services/api'
const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), event: vi.fn(), reading: vi.fn(), correctEvent: vi.fn(), deleteReading: vi.fn(), delete: vi.fn(), undoEvent: vi.fn() }))
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
const vehicle = { id: 1, name: 'Winter car', distance_unit: 'miles', current_mileage: 5000 }
vi.mock('../services/api', () => ({ tireApi: api, vehicleApi: { getHeader: vi.fn(async () => ({ data: vehicle })) }, consumableApi: { getByVehicle: async () => ({ data: { entries: [], pages: 1 } }) } }))
vi.mock('react-hot-toast', () => ({ default: toast }))
vi.mock('../contexts/LanguageContext', async () => {
  const { createCurrencyFormatter } = await import('../utils/currencyFormat')
  const formatCurrency = createCurrencyFormatter({ language: 'en', currency: 'USD' })
  return { useCurrency: () => ({ formatCurrency }), useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key }) }
})
vi.mock('../hooks/useDateFormat', () => ({ useDateFormat: () => ({ formatDate: value => value }) }))
vi.mock('../components/ui/ConfirmDialog', () => ({ useConfirm: () => async () => true }))
const sample = { id: 2, revision: 1, name: 'Summer', season: 'summer', storage_location: 'Garage', distance_unit: 'miles', known_distance: 1000, unknown_intervals: 0,
  installed: false, positions: { FL: 'A', FR: 'B', RL: 'C', RR: 'D' }, tires: ['A','B','C','D'].map((identifier, index) => ({ id: index + 1, identifier })),
  events: [], readings: [], alerts: [], tread_unit: 'mm', rotation_remaining: null }
function mount() { return render(<MemoryRouter initialEntries={['/vehicles/1/tires']}><Routes><Route path="/vehicles/:id/tires" element={<VehicleTires />} /></Routes></MemoryRouter>) }
beforeEach(() => { vi.clearAllMocks(); api.list.mockResolvedValue({ data: { sets: [sample] } }) })
afterEach(cleanup)
it('ignores a late active vehicle header after switching to an archived car', async () => {
  const first = Promise.withResolvers()
  vehicleApi.getHeader.mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: { id: 2, name: 'Archived car', archived: true } })
  render(<MemoryRouter initialEntries={['/vehicles/1/tires']}>
    <Link to="/vehicles/2/tires">Switch vehicle</Link>
    <Routes><Route path="/vehicles/:id/tires" element={<VehicleTires />} /></Routes>
  </MemoryRouter>)
  fireEvent.click(screen.getByText('Switch vehicle'))
  await screen.findByText('Archived car')
  await act(async () => first.resolve({ data: vehicle }))
  expect(vehicleApi.getHeader.mock.calls).toEqual([['1'], ['2']])
  expect(screen.getByText('Archived car')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Add set' })).toBeNull()
})
it('creates four identities and links purchases without posting a new expense', async () => {
  api.list.mockResolvedValue({ data: { sets: [] } }); api.create.mockResolvedValue({ data: sample })
  mount(); fireEvent.click(await screen.findByRole('button', { name: 'Add set' }))
  fireEvent.change(screen.getByLabelText('Set name'), { target: { value: 'Summer' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(api.create).toHaveBeenCalled())
  expect(api.create.mock.calls[0][0]).toMatchObject({ vehicle_id: 1, name: 'Summer', tires: ['A','B','C','D'], purchase_entry_id: null })
  expect(api.create.mock.calls[0][1].headers['Idempotency-Key']).toBeTruthy()
})
it('previews rotation positions and blocks duplicate tire placement', async () => {
  api.list.mockResolvedValue({ data: { sets: [{ ...sample, installed: true }] } })
  api.event.mockResolvedValue({ data: { ...sample, installed: true } })
  mount(); fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))
  fireEvent.change(screen.getByLabelText('Front left'), { target: { value: 'C' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await screen.findByRole('alert'); expect(api.event).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Rear left'), { target: { value: 'A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(api.event).toHaveBeenCalled())
  expect(api.event.mock.calls[0][1].positions).toEqual({ FL: 'C', FR: 'B', RL: 'A', RR: 'D' })
  expect(api.event.mock.calls[0][2].headers['If-Match']).toBe('"1"')
})
it('retains reading identity and selected units when acknowledged by the offline queue', async () => {
  api.reading.mockRejectedValue({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } })
  mount(); fireEvent.click(await screen.findByRole('button', { name: 'Add tread reading' }))
  fireEvent.change(screen.getByLabelText('Tire identifier'), { target: { value: '3' } })
  fireEvent.change(screen.getByLabelText('Measured tread depth'), { target: { value: '6' } })
  fireEvent.change(screen.getByLabelText('Measurement unit'), { target: { value: '32nds' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(api.reading).toHaveBeenCalled())
  expect(api.reading.mock.calls[0][1]).toMatchObject({ tire_id: 3, depth: '6', unit: '32nds' })
  await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
  expect(toast.success).toHaveBeenCalled()
})
it('distinguishes unknown distance, uses stored state, and provides a reminder link', async () => {
  api.list.mockResolvedValue({ data: { sets: [{ ...sample, unknown_intervals: 1 }] } })
  mount(); await screen.findByText('Additional distance unknown', { exact: false })
  expect(screen.getByRole('button', { name: 'Install' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Create maintenance reminder' }).getAttribute('href')).toContain('type=tire_rotation')
})
it('restricts offline queueing to revision-checked tread observations', () => {
  const origin = 'https://garage.example'
  const readings = new URL('/api/tire-sets/2/readings', origin)
  expect(isOfflineWrite(readings, 'POST', origin)).toBe(true)
  expect(isOfflineWrite(new URL('/api/tire-sets/2/events', origin), 'POST', origin)).toBe(false)
  expect(isOfflineWrite(new URL('/api/tire-sets', origin), 'POST', origin)).toBe(false)
  expect(mutationTarget(readings, 'POST', origin)).toEqual({ resource: 'tire-sets', id: '2' })
  const headers = new Headers({ 'X-GearCargo-Mutation-Version': '1', 'Idempotency-Key': 'a'.repeat(32) })
  expect(validMutation({ url: readings.href, headers })).toBe(false)
  headers.set('If-Match', '"1"'); expect(validMutation({ url: readings.href, headers })).toBe(true)
})
it('has complete matching English, Romanian and Spanish feature messages', () => {
  for (const language of ['ro','es']) expect(Object.keys(translations[language].tires).sort()).toEqual(Object.keys(translations.en.tires).sort())
  for (const language of ['en','ro','es']) expect(translations[language].due.kind.tire_tread).toBeTruthy()
})


// FIX-205: a date correction keeps the reading the event has, also when it has none.
const CORRECTED_DATE = '2026-01-02'
it.each([
  ['an unknown reading', null, ''],
  ['a reading of zero', 0, '0'],
  ['a recorded reading', 1000, '1000'],
])('sends %s unchanged when only the date of an installation is corrected', async (_case, odometer, sent) => {
  const installed = { ...sample, installed: true,
    events: [{ id: 7, kind: 'install', date: '2026-01-01', odometer, positions: sample.positions }] }
  api.list.mockResolvedValue({ data: { sets: [installed] } })
  api.correctEvent.mockResolvedValue({ data: installed })
  mount()

  fireEvent.click(await screen.findByRole('button', { name: translations.en.tires.correct }))
  expect(document.getElementById('tire-odometer').value).toBe(sent)
  fireEvent.change(document.getElementById('tire-date'), { target: { value: CORRECTED_DATE } })
  fireEvent.submit(document.getElementById('tire-date').closest('form'))

  await waitFor(() => expect(api.correctEvent).toHaveBeenCalledOnce())
  const [setId, eventId, body] = api.correctEvent.mock.calls[0]
  expect([setId, eventId]).toEqual([2, 7])
  expect(body).toEqual({ date: CORRECTED_DATE, odometer: odometer === null ? '' : odometer })
})

it('still starts a new event from the current mileage of the vehicle', async () => {
  mount()

  fireEvent.click(await screen.findByRole('button', { name: translations.en.tires.install }))

  expect(document.getElementById('tire-odometer').value).toBe(String(vehicle.current_mileage))
})
