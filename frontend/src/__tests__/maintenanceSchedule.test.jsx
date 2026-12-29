import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import MaintenancePreview from '../components/vehicles/MaintenancePreview'
import { vehicleApi, reminderApi } from '../services/api'
import { translations } from '../i18n/translations'
import { isOfflineWrite } from '../utils/offlinePolicy'

vi.mock('../services/api', () => ({
  vehicleApi: { getMaintenancePreview: vi.fn() }, reminderApi: { saveMaintenance: vi.fn() },
}))
const session = vi.hoisted(() => ({ identity: { owner_id: 11, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) } }))
vi.mock('../utils/offlineIdentity', async importOriginal => ({
  ...(await importOriginal()), getBoundIdentity: () => session.identity,
}))
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: key => {
    const text = key.split('.').reduce((value, part) => value?.[part], translations.en)
    if (typeof text !== 'string') throw new Error('Missing translation ' + key)
    return text
  }, language: 'en' }),
}))

const oil = { key: 'oil_change', interval: 6500, closed: false, scheduled: null,
  last_service: { id: 77, revision: 8, title: 'Garage log', date: '2024-02-29', odometer: 12000 } }
const battery = { key: 'battery', interval: null, last_service: null, scheduled: null, closed: false }
const original = {
  maintenance_version: 1, vehicle_id: 7, revision: 13, today: '2024-08-31', distance_unit: 'miles',
  current_mileage: 16000, components: [oil, battery], work: [], work_truncated: false,
}
const scheduled = {
  id: 888, revision: 14, title: 'Oil Change', service_id: 77, manual: false,
  basis: { date: '2024-02-29', odometer: 12000, months: 12, distance: 6500, manual: false },
  due_date: '2025-02-28', due_mileage: 18500, notify_email: false, notify_push: true, notify_days_before: 0,
}
const reminder = { ...scheduled, maintenance_component: oil.key, vehicle_id: 7 }
const refreshed = { ...original, components: [{ ...oil, scheduled }, battery], work: [
  { ...scheduled, kind: 'reminder', source_service_id: null, components: [oil.key] },
] }
const field = key => document.getElementById('preview-' + key)
const change = (key, value) => fireEvent.change(field(key), { target: { value } })
const save = () => fireEvent.click(field('save'))
const request = reminderApi.saveMaintenance
const get = vehicleApi.getMaintenancePreview
const waitForField = fieldName => waitFor(() => expect(field(fieldName)).toBeTruthy())
const mount = async (snapshot = original, headers) => {
  get.mockResolvedValueOnce({ data: snapshot, headers })
  render(<MemoryRouter><MaintenancePreview vehicleId="7" /></MemoryRouter>)
  await waitForField('component')
}

beforeEach(() => {
  vi.resetAllMocks()
  get.mockResolvedValue({ data: refreshed })
  request.mockResolvedValue({ data: { outcome: 'created', reminder } })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('saves just the selected item and displayed revisions, refreshes work, and keeps an unrelated draft', async () => {
  await mount()
  change('component', 'battery')
  change('months', '20')
  change('component', 'oil_change')
  change('months', '12')
  fireEvent.click(field('email'))
  change('days', '0')
  expect(request).not.toHaveBeenCalled()
  save()
  await waitForField('success')
  expect(request).toHaveBeenCalledTimes(1)
  const [body, options] = request.mock.calls[0]
  expect(body).toEqual({
    vehicle_id: 7, vehicle_revision: 13, component: 'oil_change', service_id: 77, service_revision: 8,
    date: '2024-02-29', odometer: 12000, months: 12, distance: 6500, title: 'Oil Change',
    notify_email: false, notify_push: true, notify_days_before: 0, reminder_id: null, reminder_revision: null,
  })
  expect(options.headers['Idempotency-Key']).toMatch(/^[a-z0-9-]{36}$/)
  expect(options.headers['X-GearCargo-Mutation-Version']).toBe('1')
  expect(options._offlineIdentity).toBe(session.identity)
  expect(get).toHaveBeenCalledTimes(2)
  expect(field('reminder-link').getAttribute('href')).toBe('/reminders/888')
  expect(field('work').querySelectorAll('li')).toHaveLength(1)
  change('days', '2')
  expect(field('success')).toBeNull()
  change('component', 'battery')
  expect(field('success')).toBeNull()
  expect(field('months').value).toBe('20')
})

it('retains an active reminder’s channels and months while explicitly updating a changed confirmed interval', async () => {
  await mount({ ...original, components: [{ ...oil, scheduled, interval: 7000 }] })
  expect(field('save').textContent).toBe(translations.en.maintenancePreview.update)
  expect(field('months').value).toBe('12')
  expect(field('distance').value).toBe('7000')
  expect(field('interval-change').textContent).toBe(translations.en.maintenancePreview.intervalChange)
  expect(field('days').value).toBe('0')
  expect(field('email').checked).toBe(false)
  expect(field('push').checked).toBe(true)
  expect(request).not.toHaveBeenCalled()
  save()
  expect(request.mock.calls[0][0]).toMatchObject({
    reminder_id: 888, reminder_revision: 14, months: 12, distance: 7000, notify_email: false, notify_days_before: 0,
  })
  await waitForField('success')
})

it('can schedule a hand-entered zero reading without a date and does not infer mileage from the vehicle', async () => {
  await mount()
  change('component', 'battery')
  change('distance', '10')
  expect(field('save').disabled).toBe(true)
  change('odometer', '0')
  expect(field('days')).toBeNull()
  request.mockResolvedValueOnce({ data: { outcome: 'created', reminder: { ...reminder, maintenance_component: 'battery' } } })
  save()
  expect(request.mock.calls[0][0]).toMatchObject({
    service_id: null, service_revision: null, date: null, months: null, odometer: 0, distance: 10,
  })
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
})

it('allows a date-only start and carries preferences into a new service without repeating the old source', async () => {
  const preferences = { months: 3, distance: 8000, notify_email: false, notify_push: false, notify_days_before: 5 }
  await mount({ ...original, components: [{ ...oil, preferences }] })
  expect(field('distance').value).toBe('6500')
  expect(field('months').value).toBe('3')
  expect(field('days').value).toBe('5')
  change('distance', '')
  const dateOnly = { ...scheduled, due_mileage: null, basis: { ...scheduled.basis, distance: null, months: 3 } }
  get.mockResolvedValueOnce({ data: { ...original, components: [{ ...oil, scheduled: dateOnly }] } })
  save()
  expect(request.mock.calls[0][0]).toMatchObject({
    service_id: 77, months: 3, distance: null, reminder_id: null, notify_email: false, notify_push: false,
  })
  await waitForField('success')
  expect(field('distance').value).toBe('')
  expect(field('due-mileage')).toBeNull()
})

it('reopens a date-only selection without silently adding the vehicle’s mileage interval', async () => {
  const dateOnly = { ...scheduled, due_mileage: null, basis: { ...scheduled.basis, distance: null } }
  await mount({ ...original, components: [{ ...oil, scheduled: dateOnly }] })
  expect(field('interval-change')).toBeTruthy()
  expect(field('distance').value).toBe('')
  expect(field('due-mileage')).toBeNull()
  expect(field('due-date').getAttribute('datetime')).toBe(scheduled.due_date)
  fireEvent.click(field('push'))
  save()
  expect(request.mock.calls[0][0]).toMatchObject({ distance: null, months: 12, notify_push: false })
  await waitForField('success')
})

it.each([['date', '2024-09-01'], ['distance', '0'], ['days', '-1'], ['days', '366'], ['days', ''], ['days', '2.5']])(
  'blocks saving with invalid %s=%s even if another trigger could work', async (key, value) => {
    await mount()
    change('months', '2')
    change(key, value)
    expect(field('save').disabled).toBe(true)
    save()
    expect(request).not.toHaveBeenCalled()
  })

it.each([
  ['older server', { ...original, maintenance_version: undefined }],
  ['incomplete reminder', { ...original, components: [{ ...oil, scheduled: { id: 44 } }] }],
  ['incomplete basis', { ...original, components: [{ ...oil, scheduled: { ...scheduled, basis: {} } }] }],
  ['missing service revision', { ...original, components: [{ ...oil, last_service: { ...oil.last_service, revision: undefined } }] }],
  ['completed service occurrence', { ...original, components: [{ ...oil, closed: true }] }],
  ['offline copy', original, { 'x-gearcargo-cached': '1' }],
])('leaves a read-only preview on %s', async (_, data, headers) => {
  await mount(data, headers)
  expect(field('save')).toBeNull()
  expect(field('due-mileage').dataset.value).toBe('18500')
  expect(request).not.toHaveBeenCalled()
})

it('links manual edits to the existing reminder and never offers an automatic overwrite', async () => {
  await mount({ ...original, components: [{ ...oil, scheduled: {
    ...scheduled, manual: true, basis: { ...scheduled.basis, manual: true },
  } }] })
  change('months', '13')
  expect(field('reminder-link').getAttribute('href')).toBe('/reminders/888')
  expect(field('save')).toBeNull()
})

it('keeps the original identity on the form until the preview is closed', async () => {
  await mount()
  const owner = session.identity
  try {
    session.identity = { ...owner, owner_id: 12 }
    save()
    expect(request.mock.calls[0][1]._offlineIdentity).toBe(owner)
    await waitForField('success')
  } finally {
    session.identity = owner
  }
})

it('blocks a live proposal offline and never hands the dedicated request to the offline queue', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  await mount()
  online.mockReturnValue(false)
  fireEvent(window, new Event('offline'))
  expect(field('save')?.disabled ?? true).toBe(true)
  expect(request).not.toHaveBeenCalled()
  const { default: api, reminderApi: transport } = await vi.importActual('../services/api')
  const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} })
  const options = { headers: { 'Idempotency-Key': '0123456789abcdef' } }
  await transport.saveMaintenance({ vehicle_id: 7 }, options)
  const [path, body, config] = post.mock.calls[0]
  expect(path).toBe('/reminders/maintenance')
  expect(body).toEqual({ vehicle_id: 7 })
  expect(config.headers).toEqual(options.headers)
  const url = new URL('/api' + path, location.origin)
  expect(isOfflineWrite(url, 'POST', location.origin)).toBe(false)
})

it('prevents duplicate clicks and retries the same operation after an ambiguous response', async () => {
  let reject
  request.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  await mount()
  save()
  expect(field('save').disabled).toBe(true)
  save()
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => reject({ response: { status: 502 } }))
  expect(field('failure').getAttribute('role')).toBe('alert')
  save()
  await waitForField('success')
  expect(request.mock.calls[1][1].headers).toEqual(request.mock.calls[0][1].headers)
})

it('starts a fresh intent after an edit and distinguishes a saved reminder from failure to refresh', async () => {
  request.mockRejectedValueOnce(new Error('timeout'))
  await mount()
  save()
  await waitForField('failure')
  change('months', '12')
  get.mockRejectedValueOnce(new Error('failed refresh'))
  save()
  await waitForField('success')
  expect(request.mock.calls[1][1].headers['Idempotency-Key']).not.toBe(request.mock.calls[0][1].headers['Idempotency-Key'])
  expect(field('save')?.disabled ?? true).toBe(true)
  expect(field('reminder-link').getAttribute('href')).toBe('/reminders/888')
  change('component', 'battery')
  expect(field('save')).toBeNull()
  change('component', 'oil_change')
  expect(field('save')).toBeNull()
  expect(field('reminder-link').getAttribute('href')).toBe('/reminders/888')
})

it('locks all proposals when the vehicle was archived while the preview was open', async () => {
  request.mockRejectedValueOnce({ response: { status: 409, data: { code: 'VEHICLE_ARCHIVED' } } })
  await mount()
  save()
  await waitForField('failure')
  expect(field('failure').textContent).toBe(translations.en.maintenancePreview.archived)
  expect(field('save')).toBeNull()
  change('component', 'battery')
  expect(field('save')).toBeNull()
})

it('aborts pending work when the user closes the preview and never issues a follow-up read', async () => {
  let complete
  request.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  await mount()
  save()
  const { signal } = request.mock.calls[0][1]
  cleanup()
  expect(signal.aborted).toBe(true)
  await act(async () => complete({ data: { reminder, outcome: 'created' } }))
  expect(get).toHaveBeenCalledTimes(1)
})

it.each(['MAINTENANCE_MANUAL', 'MAINTENANCE_CLOSED', 'MAINTENANCE_MATCH', 'REVISION_CONFLICT', 'VEHICLE_ARCHIVED'])(
  'leaves the selected draft visible and requests review after %s', async code => {
    request.mockRejectedValueOnce({ response: { status: 409, data: { code } } })
    await mount()
    change('months', '12')
    save()
    await waitForField('failure')
    expect(field('failure').textContent).toBeTruthy()
    expect(field('months').value).toBe('12')
    expect(field('success')).toBeNull()
    expect(get).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(1)
  })
