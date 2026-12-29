import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import VehicleHealth from '../pages/vehicles/VehicleHealth'
import { vehicleApi, reminderApi, serviceApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({
  vehicleApi: { getHealth: vi.fn(), getWarranties: vi.fn(), getMaintenancePreview: vi.fn(),
    completeHealthAction: vi.fn(), update: vi.fn() },
  reminderApi: { create: vi.fn(), update: vi.fn() },
  serviceApi: { create: vi.fn(), update: vi.fn() },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { distance_unit: 'km' } }) }))
vi.mock('../db/mutationQueue', () => ({ getQueueState: async () => ({ revision: 'signed-in' }) }))
vi.mock('../contexts/LanguageContext', () => {
  const t = (key, args) => {
    const text = key.split('.').reduce((value, part) => value?.[part], translations.en)
    if (typeof text !== 'string') throw new Error(`Missing translation: ${key}`)
    return text.replace(/\{(\w+)\}/g, (match, arg) => args?.[arg] ?? match)
  }
  return { useTranslation: () => ({ t, language: 'en' }), useCurrency: () => ({ formatCurrency: String }) }
})

const { maintenancePreview, common, vehicleHealth } = translations.en
const service = { id: 77, title: 'Garage log', date: '2024-02-29', odometer: 12000 }
const oil = { key: 'oil_change', interval: 6500, last_service: service }
const brakes = { key: 'brake_fluid', interval: null, last_service: null }
const data = {
  vehicle_id: 7, revision: 13, today: '2024-08-31', distance_unit: 'miles', current_mileage: 16000,
  components: [oil, brakes], work: [], work_truncated: false,
}

const panel = () => document.getElementById('maintenance-preview')
const field = key => document.getElementById('preview-' + key)
const change = (key, value) => fireEvent.change(field(key), { target: { value } })
const dueDate = () => field('due-date')?.getAttribute('datetime')
const dueMileage = () => field('due-mileage')?.dataset.value
const work = () => Array.from(field('work').querySelectorAll('li[data-kind]'), el => el.dataset.kind + '-' + el.dataset.id)
const ready = () => waitFor(() => expect(field('component')).toBeTruthy())

beforeEach(() => {
  vi.resetAllMocks()
  vehicleApi.getHealth.mockImplementation(async id => ({ data: {
    vehicle_id: Number(id), vehicle_name: 'Car ' + id, vehicle_info: { distance_unit: 'miles' },
    components: { oil_change: { interval: 6000, last_service_mileage: 9000 } }, scores: { components: 75 },
  } }))
  vehicleApi.getWarranties.mockResolvedValue({ data: { items: [] } })
  vehicleApi.getMaintenancePreview.mockResolvedValue({ data })
})

afterEach(() => {
  cleanup()
  for (const write of [vehicleApi.completeHealthAction, vehicleApi.update,
    reminderApi.create, reminderApi.update, serviceApi.create, serviceApi.update]) {
    expect(write).not.toHaveBeenCalled()
  }
})

async function open() {
  render(<MemoryRouter initialEntries={['/vehicles/7/health']}>
    <Link to="/vehicles/8/health">Other car</Link>
    <Routes><Route path="/vehicles/:id/health" element={<VehicleHealth />} /></Routes>
  </MemoryRouter>)
  await screen.findByRole('button', { name: vehicleHealth.componentStatus })
  expect(vehicleApi.getMaintenancePreview).not.toHaveBeenCalled()
  const toggle = screen.getByRole('button', { name: maintenancePreview.title })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  return toggle
}

it('requests only the vehicle preview with a cancellable GET and no draft values', async () => {
  const { default: api, vehicleApi: transport } = await vi.importActual('../services/api')
  const previous = api.defaults.adapter
  const controller = new AbortController()
  const requests = []
  api.defaults.adapter = async config => {
    requests.push({ method: config.method, url: api.getUri(config), body: config.data, signal: config.signal })
    return { config, status: 200, data: JSON.stringify(data) }
  }
  try {
    const response = await transport.getMaintenancePreview('7', controller.signal)
    expect(response.data).toEqual(data)
    expect(requests).toEqual([{ method: 'get', url: '/api/vehicles/7/maintenance-preview',
      body: undefined, signal: controller.signal }])
    expect(requests[0].signal).toBe(controller.signal)
  } finally {
    api.defaults.adapter = previous
  }
})

it('uses the confirmed miles and latest service, recalculates locally and restores the original basis', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, components: [brakes, oil] } })
  await open()
  await ready()
  expect(field('component').value).toBe(oil.key)
  expect([...field('component').options].map(option => option.value).sort()).toEqual([brakes.key, oil.key])
  expect(field('distance').value).toBe('6500')
  expect(field('odometer').value).toBe('12000')
  expect(field('date').value).toBe('2024-02-29')
  expect(field('months').value).toBe('')
  expect(panel().textContent).toContain(service.title)
  expect(panel().textContent).toContain('12,000 miles + 6,500 miles')
  expect(dueMileage()).toBe('18500')
  expect(dueDate()).toBeUndefined()
  change('months', '12')
  expect(dueDate()).toBe('2025-02-28')
  expect(panel().textContent).toContain('29/02/2024 + 12 months')
  expect(panel().textContent).toContain(maintenancePreview.earliest)
  change('distance', '7005')
  expect(dueMileage()).toBe('19005')
  expect(field('due-mileage').textContent).toContain(common.miles)
  change('distance', '')
  expect(dueMileage()).toBeUndefined()
  expect(dueDate()).toBe('2025-02-28')
  fireEvent.click(field('reset'))
  expect(dueMileage()).toBe('18500')
  expect(dueDate()).toBeUndefined()
  expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledOnce()
  expect(String(vehicleApi.getMaintenancePreview.mock.calls[0][0])).toBe('7')
})

it('asks for missing service readings and a confirmed interval, never substituting the example or current mileage', async () => {
  const toggle = await open()
  await ready()
  change('component', brakes.key)
  expect(field('missing-history')?.textContent).toBeTruthy()
  for (const key of ['date', 'months', 'distance', 'odometer']) expect(field(key).value).toBe('')
  change('months', '1')
  change('distance', '15000')
  expect(dueDate()).toBeUndefined()
  expect(dueMileage()).toBeUndefined()
  expect(field('date-error').textContent).toBe(maintenancePreview.needDate)
  expect(field('odometer-error').textContent).toBe(maintenancePreview.needOdometer)
  change('date', '2024-01-31')
  change('odometer', '0')
  expect(dueDate()).toBe('2024-02-29')
  expect(dueMileage()).toBe('15000')
  expect(panel().textContent).toContain(maintenancePreview.dateReached)
  expect(panel().textContent).toContain(maintenancePreview.distanceReached)
  change('component', oil.key)
  expect(dueMileage()).toBe('18500')
  change('component', brakes.key)
  expect(dueMileage()).toBe('15000')
  expect(dueDate()).toBe('2024-02-29')
  fireEvent.click(toggle)
  expect(panel()).toBeNull()
  fireEvent.click(toggle)
  await ready()
  change('component', brakes.key)
  expect(field('date').value).toBe('')
  expect(field('odometer').value).toBe('')
  expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledTimes(2)
})

it('keeps date-only results available when a service has no odometer and no current reading exists', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: {
    ...data, current_mileage: null, components: [{ ...oil, last_service: { ...service, odometer: null } }],
  } })
  await open()
  await ready()
  expect(field('odometer').value).toBe('')
  expect(dueMileage()).toBeUndefined()
  change('months', '6')
  expect(dueDate()).toBe('2024-08-29')
  change('odometer', '721')
  expect(dueMileage()).toBe('7221')
  change('odometer', '')
  expect(dueMileage()).toBeUndefined()
  expect(dueDate()).toBe('2024-08-29')
})

it('never invents a distance unit, while a manual date can still produce a proposal', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: {
    ...data, current_mileage: null, distance_unit: null, components: [brakes],
  } })
  await open()
  await ready()
  expect(field('distance')?.disabled ?? true).toBe(true)
  expect(field('odometer')?.disabled ?? true).toBe(true)
  change('date', '2023-01-31')
  change('months', '1')
  expect(dueDate()).toBe('2023-02-28')
  expect(dueMileage()).toBeUndefined()
})

it('removes obsolete results as soon as the proposal contains an invalid or future value', async () => {
  await open()
  await ready()
  change('months', '4')
  expect(dueDate()).toBe('2024-06-29')
  change('date', '2024-09-01')
  expect(dueDate()).toBeUndefined()
  change('date', '2024-06-30')
  change('months', '1.5')
  expect(dueDate()).toBeUndefined()
  change('distance', '500001')
  expect(dueMileage()).toBeUndefined()
  change('distance', '1500')
  change('odometer', '-1')
  expect(dueMileage()).toBeUndefined()
  change('odometer', '100')
  expect(dueMileage()).toBe('1600')
})

it('shows a live component obligation once and updates possible manual matches without extra reads', async () => {
  const reminder = { kind: 'reminder', id: 5, source_service_id: 77, components: [oil.key],
    title: 'Current service', due_date: '2025-02-28', due_mileage: 18500 }
  const other = { ...reminder, id: 8, source_service_id: null, components: [], title: 'Garage appointment',
    due_date: '2025-03-29', due_mileage: 19000 }
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, work: [reminder, other] } })
  await open()
  await ready()
  change('months', '12')
  expect(work()).toEqual(['reminder-5'])
  for (const reason of ['samePart', 'sameDate', 'sameMileage']) {
    expect(field('work').textContent).toContain(maintenancePreview[reason])
  }
  change('months', '13')
  expect(work().sort()).toEqual(['reminder-5', 'reminder-8'])
  change('distance', '7000')
  expect(work().sort()).toEqual(['reminder-5', 'reminder-8'])
  change('months', '14')
  expect(work().sort()).toEqual(['reminder-5', 'reminder-8'])
  change('distance', '7001')
  expect(work()).toEqual(['reminder-5'])
  expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledOnce()
})

it('warns when results come from the private cache', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data, headers: { 'x-gearcargo-cached': '1' } })
  await open()
  await ready()
  expect(field('cached')?.textContent).toBeTruthy()
})

it('shows that matching work may be incomplete, including when the returned rows contain no match', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, work_truncated: true } })
  await open()
  await ready()
  expect(field('truncated')?.textContent).toBeTruthy()
  expect(field('work').textContent).not.toContain(maintenancePreview.none)
  expect(dueMileage()).toBe('18500')
})

it('offers no suggestion when all components are disabled', async () => {
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, components: [] } })
  await open()
  await waitFor(() => expect(field('empty')?.textContent).toBeTruthy())
  expect(field('component')).toBeNull()
  expect(field('due-date')).toBeNull()
  expect(field('due-mileage')).toBeNull()
})

it.each([
  ['a network failure', new Error('offline')],
  ['a different vehicle', { data: { ...data, vehicle_id: 8 } }],
  ['an incomplete work list', { data: { ...data, work: null } }],
  ['an invalid interval', { data: { ...data, components: [{ ...oil, interval: -50 }] } }],
])('keeps the health page usable after %s and retries only the preview', async (_, failure) => {
  if (failure instanceof Error) vehicleApi.getMaintenancePreview.mockRejectedValueOnce(failure)
  else vehicleApi.getMaintenancePreview.mockResolvedValueOnce(failure)
  await open()
  const retry = await screen.findByRole('button', { name: common.retry })
  expect(within(panel()).getByRole('alert')).toBeTruthy()
  expect(field('component')).toBeNull()
  fireEvent.click(retry)
  await ready()
  expect(dueMileage()).toBe('18500')
  expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getHealth).toHaveBeenCalledOnce()
})

it('keeps archived vehicles read-only without offering a proposal', async () => {
  vehicleApi.getMaintenancePreview.mockRejectedValueOnce({ response: { status: 409, data: { code: 'VEHICLE_ARCHIVED' } } })
  await open()
  await waitFor(() => expect(field('archived')?.textContent).toBeTruthy())
  expect(field('component')).toBeNull()
  expect(field('due-date')).toBeNull()
  expect(field('due-mileage')).toBeNull()
})

it('cancels a pending read on close and ignores its late response after reopening', async () => {
  let finish
  vehicleApi.getMaintenancePreview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const toggle = await open()
  await waitFor(() => expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledOnce())
  const [, signal] = vehicleApi.getMaintenancePreview.mock.calls[0]
  fireEvent.click(toggle)
  expect(signal.aborted).toBe(true)
  fireEvent.click(toggle)
  await ready()
  await act(async () => finish({ data: { ...data, components: [brakes] } }))
  expect(dueMileage()).toBe('18500')
})

it('prevents a late preview response crossing into a different vehicle', async () => {
  let finish
  vehicleApi.getMaintenancePreview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await open()
  await waitFor(() => expect(vehicleApi.getMaintenancePreview).toHaveBeenCalledOnce())
  const [, signal] = vehicleApi.getMaintenancePreview.mock.lastCall
  fireEvent.click(screen.getByRole('link', { name: 'Other car' }))
  await screen.findByText('Car 8')
  expect(signal.aborted).toBe(true)
  expect(panel()).toBeNull()
  const otherToggle = screen.getByRole('button', { name: maintenancePreview.title })
  expect(otherToggle.getAttribute('aria-expanded')).toBe('false')
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, vehicle_id: 8, components: [brakes] } })
  fireEvent.click(otherToggle)
  await ready()
  await act(async () => finish({ data }))
  expect(field('component').value).toBe(brakes.key)
  expect(field('months').value).toBe('')
  expect(dueMileage()).toBeUndefined()
  expect(String(vehicleApi.getMaintenancePreview.mock.lastCall[0])).toBe('8')
})

it('localizes service type lists without replacing a manually named reminder', async () => {
  const title = 'oil_change, tire_rotation'
  const record = { ...oil, last_service: { ...service, title } }
  const manual = { kind: 'reminder', id: 10, source_service_id: null, components: [oil.key],
    title, due_date: '2025-01-01', due_mileage: null }
  vehicleApi.getMaintenancePreview.mockResolvedValueOnce({ data: { ...data, components: [record], work: [manual] } })
  await open()
  await ready()
  expect(panel().textContent).toContain('Oil Change, Tire Rotation')
  expect(field('work').textContent).toContain(title)
  change('months', '1')
  expect(panel().textContent).toContain('29/02/2024 + 1 month')
})
