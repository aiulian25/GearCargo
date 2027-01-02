import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { LanguageProvider, useLanguage } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import Checklists from '../pages/checklists/Checklists'
import api, { checklistApi, vehicleApi } from '../services/api'
import toast from 'react-hot-toast'

const user = vi.hoisted(() => ({ id: 7 }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user }) }))

const car = {
  id: 1, name: 'Family car', distance_unit: 'km',
  next_service: null, next_service_title: null, next_service_days: null,
  avg_consumption: null, fuel_economy_unit: 'L/100km', insurance_expiry: null, tax_due_date: null,
}
const service = {
  ...car, next_service: '2026-06-18', next_service_title: 'Oil change', next_service_days: 3,
  next_service_ref: 'reminder:7',
}
const grouped = vehicles => ({ data: { as_of: '2026-06-15', vehicles } })
const winter = {
  id: 'winter', is_seasonal: true, is_in_season: false,
  items: [{ id: 'winter_tires', completed: false }], completed_count: 0, total_count: 1,
}

beforeEach(() => {
  user.country_preference = 'GB'
  vi.spyOn(checklistApi, 'getChecklists').mockResolvedValue({ data: { checklists: [winter] } })
  vi.spyOn(checklistApi, 'getRecommendations').mockResolvedValue(grouped([service]))
  vi.spyOn(vehicleApi, 'getAll').mockResolvedValue({ data: { vehicles: [] } })
  vi.spyOn(vehicleApi, 'getStats').mockResolvedValue({ data: {} })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function LocalizedChecklists() {
  return useLanguage().isLoaded ? <Checklists /> : null
}

async function openPage(language = 'en') {
  localStorage.setItem('language', language)
  render(<LanguageProvider><MemoryRouter><LocalizedChecklists /></MemoryRouter></LanguageProvider>)
  const alerts = await screen.findByRole('region', { name: translations[language].checklistsPage.vehicleAlerts })
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(1)
  return within(alerts)
}

it('lets the user complete and add items before the garage responds and preserves the open card through retry', async () => {
  const initial = Promise.withResolvers()
  const retry = Promise.withResolvers()
  checklistApi.getRecommendations.mockReturnValueOnce(initial.promise).mockReturnValueOnce(retry.promise)
  vi.spyOn(checklistApi, 'toggleChecklistItem').mockResolvedValue({})
  vi.spyOn(checklistApi, 'addChecklistItem').mockResolvedValue({})
  const labels = translations.en.seasonalChecklists
  const alerts = await openPage()
  expect(alerts.getByRole('status')).toBeTruthy()
  expect(alerts.queryByText(translations.en.checklistsPage.allGood)).toBeNull()
  fireEvent.click(await screen.findByText(labels.winter.title))
  fireEvent.click(screen.getByRole('button', { name: labels.items.winter_tires, pressed: false }))
  await screen.findByText('100%')
  expect(checklistApi.toggleChecklistItem).toHaveBeenCalledWith('winter', 'winter_tires', true)

  // Adding a custom item refreshes the seasonal list to obtain its server ID.
  const custom = { id: 'custom_1', label: 'Pack chains', custom: true, completed: false }
  checklistApi.getChecklists.mockResolvedValue({ data: { checklists: [{
    ...winter, items: [{ id: 'winter_tires', completed: true }, custom],
    completed_count: 1, total_count: 2, progress_percent: 50,
  }] } })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: custom.label } })
  fireEvent.click(screen.getByRole('button', { name: labels.addItem }))
  await screen.findByText('50%')
  expect(checklistApi.addChecklistItem).toHaveBeenCalledWith('winter', custom.label)
  if (!screen.queryByRole('textbox')) fireEvent.click(screen.getByText(labels.winter.title))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Pack shovel' } })
  function checkSeasonalState() {
    expect(screen.getByText(`1/2 ${labels.itemsCompleted}`)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Winter Preparation/, expanded: true })).toBeTruthy()
    expect(screen.getByRole('button', { name: labels.items.winter_tires, pressed: true })).toBeTruthy()
    expect(screen.getByRole('button', { name: custom.label, pressed: false })).toBeTruthy()
    expect(screen.getByRole('textbox').value).toBe('Pack shovel')
    expect(checklistApi.getChecklists).toHaveBeenCalledTimes(2)
  }

  await act(async () => initial.reject(new Error('Unavailable')))
  expect(alerts.getByRole('alert').textContent).toContain(translations.en.checklistsPage.alertsUnavailable)
  expect(alerts.queryByText(translations.en.checklistsPage.allGood)).toBeNull()
  checkSeasonalState()
  fireEvent.click(alerts.getByRole('button', {
    name: translations.en.common.retry, description: translations.en.checklistsPage.alertsUnavailable,
  }))
  expect(document.activeElement).toBe(alerts.getByRole('heading', { name: translations.en.checklistsPage.vehicleAlerts }))
  expect(alerts.getByRole('status')).toBeTruthy()
  checkSeasonalState()
  await act(async () => retry.resolve(grouped([service])))
  expect(alerts.getByRole('link').getAttribute('href')).toBe('/vehicles/1')
  expect(alerts.getByText(service.next_service_title)).toBeTruthy()
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
  expect(vehicleApi.getStats).not.toHaveBeenCalled()
  expect(alerts.queryByRole('alert')).toBeNull()
  expect(alerts.queryByRole('status')).toBeNull()
  checkSeasonalState()
})

it.each(['en', 'ro', 'es'])('distinguishes a failed grouped read from a successful empty result in %s', async language => {
  const request = Promise.withResolvers()
  checklistApi.getRecommendations.mockReturnValueOnce(request.promise).mockResolvedValueOnce(grouped([car]))
  const labels = translations[language].checklistsPage
  const alerts = await openPage(language)
  await screen.findByText(translations[language].seasonalChecklists.winter.title)
  expect(alerts.getByRole('status').textContent).toContain(labels.loadingAlerts)
  await act(async () => request.reject(new Error('Unavailable')))
  expect(alerts.getByRole('alert').textContent).toContain(labels.alertsUnavailable)
  expect(alerts.queryByText(labels.allGood)).toBeNull()
  fireEvent.click(alerts.getByRole('button', { name: translations[language].common.retry }))
  await alerts.findByText(labels.allGood)
  expect(alerts.queryByRole('alert')).toBeNull()
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
})

it.each([
  ['response', { data: {} }],
  ['row', grouped([{ id: 1, name: car.name }])],
  ['service date', grouped([{ ...service, next_service: 'invalid' }])],
  ['insurance date', grouped([{ ...car, insurance_expiry: '2026-02-31' }])],
  ['day reference', { data: { as_of: 'invalid', vehicles: [] } }],
])('avoids an all-clear on a malformed %s', async (_, response) => {
  checklistApi.getRecommendations.mockResolvedValue(response)
  const alerts = await openPage()
  await alerts.findByRole('alert')
  expect(alerts.queryByText(translations.en.checklistsPage.allGood)).toBeNull()
  expect(screen.getByText(translations.en.seasonalChecklists.winter.title)).toBeTruthy()
})

const garage = size => Array.from({ length: size }, (_, i) => ({ ...service, id: i + 1, name: `Car ${i + 1}` }))

it.each([1, 10])('loads both sections in two requests for a garage of %i', async size => {
  const vehicles = garage(size)
  // Keep the spies but run the real wrappers so extra GETs inside them count too.
  checklistApi.getChecklists.mockReset()
  checklistApi.getRecommendations.mockReset()
  vehicleApi.getAll.mockReset()
  vehicleApi.getStats.mockReset()
  const reads = vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/checklists') return { data: { checklists: [winter] } }
    if (path === '/checklists/recommendations') return grouped(vehicles)
    throw new Error(`Unexpected checklist read: ${path}`)
  })
  const alerts = await openPage()
  await screen.findByText(translations.en.seasonalChecklists.winter.title)
  await alerts.findByText(`Car ${size}`)
  expect(alerts.getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(vehicles.map(v => `/vehicles/${v.id}`))
  expect(reads.mock.calls.map(([path]) => path).sort()).toEqual(['/checklists', '/checklists/recommendations'])
})

it('keeps alerts on either side of a malformed row and recovers without duplicates', async () => {
  const vehicles = garage(10)
  checklistApi.getRecommendations.mockResolvedValueOnce(grouped(vehicles.map(v => v.id === 5 ? null : v)))
    .mockResolvedValueOnce(grouped(vehicles))
  const alerts = await openPage()
  expect((await alerts.findByRole('alert')).textContent).toContain(translations.en.checklistsPage.alertsIncomplete)
  const links = () => alerts.getAllByRole('link').map(a => a.getAttribute('href')).sort()
  const expected = vehicles.map(v => `/vehicles/${v.id}`).sort()
  expect(links()).toEqual(expected.filter(path => path !== '/vehicles/5'))
  fireEvent.click(alerts.getByRole('button', { name: translations.en.common.retry }))
  await alerts.findByText('Car 5')
  expect(alerts.queryByRole('alert')).toBeNull()
  expect(links()).toEqual(expected)
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(2)
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
  expect(vehicleApi.getStats).not.toHaveBeenCalled()
})

it('shows an empty garage without fetching stats and lets seasonal retries run independently', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  checklistApi.getChecklists.mockRejectedValueOnce(new Error('Unavailable'))
  checklistApi.getRecommendations.mockResolvedValue(grouped([]))
  const alerts = await openPage()
  await screen.findByText(translations.en.seasonalChecklists.loadError)
  expect(alerts.getByText(translations.en.checklistsPage.allGood)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.tryAgain }))
  await screen.findByText(translations.en.seasonalChecklists.winter.title)
  expect(alerts.getByText(translations.en.checklistsPage.allGood)).toBeTruthy()
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(1)
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
  expect(vehicleApi.getStats).not.toHaveBeenCalled()
})

it('ignores a late garage response after leaving and reopening Checklists', async () => {
  const first = Promise.withResolvers()
  checklistApi.getRecommendations.mockReturnValueOnce(first.promise).mockResolvedValueOnce(grouped([]))
  await openPage()
  await screen.findByText(translations.en.seasonalChecklists.winter.title)
  cleanup()
  vi.clearAllMocks()
  const alerts = await openPage()
  await alerts.findByText(translations.en.checklistsPage.allGood)
  await act(async () => first.resolve(grouped(garage(10))))
  expect(alerts.getByText(translations.en.checklistsPage.allGood)).toBeTruthy()
  expect(alerts.queryByRole('link')).toBeNull()
  expect(vehicleApi.getStats).not.toHaveBeenCalled()
})

it.each(['en', 'ro', 'es'])('sorts by urgency then day, keeping today before future alerts in %s', async language => {
  const { checklistsPage: labels, common } = translations[language]
  // Use the response's calendar day even if the device clock differs. Include a
  // negative offset to exercise the overdue display independently of API filters.
  checklistApi.getRecommendations.mockResolvedValue(grouped([
    { ...service, insurance_expiry: '2026-06-29', tax_due_date: '2026-08-14', avg_consumption: 14 },
    { ...car, id: 2, name: 'Van', next_service: '2026-06-15', next_service_days: 0 },
    { ...car, id: 3, name: 'Truck', next_service: '2026-06-23', next_service_days: 8, next_service_title: 'Brakes' },
    { ...car, id: 4, name: 'Coupe', next_service: '2026-06-14', next_service_days: -1, next_service_title: 'Filters' },
  ]))
  const alerts = await openPage(language)
  await alerts.findByText(labels.highFuelConsumption)
  const remaining = days => `${days} ${common.days} ${labels.remaining}`
  const expected = [
    [4, 'Filters', labels.urgent, labels.overdue],
    [2, labels.serviceDue, labels.urgent, common.today],
    [1, 'Oil change', labels.urgent, remaining(3)],
    [1, labels.insuranceExpiry, labels.urgent, remaining(14)],
    [3, 'Brakes', labels.soon, remaining(8)],
    [1, labels.taxDue, labels.info, remaining(60)],
    [1, labels.highFuelConsumption, labels.info, '14.0 L/100km'],
  ]
  const links = alerts.getAllByRole('link')
  expect(links).toHaveLength(expected.length)
  expected.forEach(([id, title, priority, detail], i) => {
    expect(links[i].getAttribute('href')).toBe(`/vehicles/${id}`)
    for (const text of [title, priority, detail]) expect(within(links[i]).getByText(text)).toBeTruthy()
  })
})

it.each([
  ['GB', '20.2', 'mpgUk'],
  ['US', '16.8', 'mpgUs'],
])('applies the consumption threshold before converting to %s gallons', async (country, mpg, label) => {
  user.country_preference = country
  checklistApi.getRecommendations.mockResolvedValue(grouped([
    { ...car, distance_unit: 'miles', avg_consumption: 14 },
    { ...car, id: 2, name: 'Van', distance_unit: 'miles', avg_consumption: 12 },
  ]))
  const alerts = await openPage('ro')
  await alerts.findByText(`${mpg} ${translations.ro.units[label]}`)
  expect(alerts.getByRole('link').getAttribute('href')).toBe('/vehicles/1')
})

const health = translations.en.vehicleHealth
const markDone = { name: `${health.markDone}: Oil change` }

it('logs one service, refreshes only alerts and retries a failed refresh without replaying the write', async () => {
  const current = { ...service, insurance_expiry: '2026-06-17' }
  const van = { ...car, id: 2, name: 'Van', avg_consumption: 14 }
  const refresh = Promise.withResolvers()
  checklistApi.getRecommendations.mockResolvedValueOnce(grouped([current, van]))
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce(grouped([current, { ...van, tax_due_date: '2026-07-02' }]))
  const save = Promise.withResolvers()
  vi.spyOn(vehicleApi, 'completeHealthAction').mockReturnValueOnce(save.promise)
  const alerts = await openPage()
  fireEvent.click(await screen.findByText(translations.en.seasonalChecklists.winter.title))
  const draft = screen.getByRole('textbox')
  fireEvent.change(draft, { target: { value: 'Pack chains' } })
  fireEvent.click(alerts.getByRole('button', markDone))
  const dialog = within(screen.getByRole('dialog', { name: health.markDoneTitle }))
  const mileage = dialog.getByRole('spinbutton')
  expect(document.activeElement).toBe(mileage)
  fireEvent.change(mileage, { target: { value: '12345' } })
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: '  Changed filter  ' } })
  const confirm = dialog.getByRole('button', { name: health.markDoneConfirm })
  fireEvent.click(confirm)
  fireEvent.click(confirm)
  expect(vehicleApi.completeHealthAction).toHaveBeenCalledWith(1,
    { component: 'general_service', mileage: 12345, notes: 'Changed filter' }, expect.anything())
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(1)
  await act(async () => save.resolve({ data: { success: true, service_entry_id: 7 } }))
  expect(dialog.getByRole('status').textContent).toContain(health.markDoneSuccess)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(2)
  fireEvent.keyDown(dialog.getByRole('spinbutton'), { key: 'Escape' })
  expect(document.activeElement.id).toBe('vehicle-alerts-title')
  expect(alerts.queryByRole('button', markDone)).toBeNull()
  expect(alerts.getByText(translations.en.checklistsPage.insuranceExpiry)).toBeTruthy()
  await act(async () => refresh.reject(new Error('Unavailable')))
  expect(alerts.getByRole('alert').textContent).toContain(translations.en.checklistsPage.alertsUnavailable)
  expect(alerts.getByText('Van')).toBeTruthy()
  fireEvent.click(alerts.getByRole('button', { name: translations.en.common.retry }))
  await alerts.findByText(translations.en.checklistsPage.taxDue)
  expect(alerts.queryByRole('button', markDone)).toBeNull()
  expect(alerts.getAllByRole('link')).toHaveLength(3)
  expect(screen.getByRole('textbox').value).toBe('Pack chains')
  expect(vehicleApi.completeHealthAction).toHaveBeenCalledTimes(1)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(3)
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
  expect(vehicleApi.getStats).not.toHaveBeenCalled()
  expect(vehicleApi.getAll).not.toHaveBeenCalled()
})

it.each([
  ['the new log', { ...service, next_service_title: 'Service', next_service: '2026-06-15',
    next_service_days: 0, next_service_ref: 'service:9' }, false],
  ['the same reminder', service, false],
  ['another reminder with the same title and day', { ...service, next_service_ref: 'reminder:9' }, true],
  ['the next occurrence', { ...service, next_service: '2026-06-25', next_service_days: 10 }, true],
])('handles %s after Mark Done', async (_, updated, visible) => {
  checklistApi.getRecommendations.mockResolvedValueOnce(grouped([service])).mockResolvedValueOnce(grouped([updated]))
  vi.spyOn(vehicleApi, 'completeHealthAction').mockResolvedValue({ data: { success: true, service_entry_id: 9 } })
  const alerts = await openPage()
  fireEvent.click(await alerts.findByRole('button', markDone))
  fireEvent.click(screen.getByRole('button', { name: health.markDoneConfirm }))
  await screen.findByText(health.markDoneSuccess)
  expect(vehicleApi.completeHealthAction).toHaveBeenCalledWith(1, { component: 'general_service' }, expect.anything())
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(2)
  expect(Boolean(alerts.queryByRole('link'))).toBe(visible)
  expect(Boolean(alerts.queryByText(translations.en.checklistsPage.allGood))).toBe(!visible)
})

it('keeps a failed Mark Done editable without refreshing either section', async () => {
  vi.spyOn(vehicleApi, 'completeHealthAction').mockRejectedValue({ response: { data: { error: 'Try later' } } })
  const alerts = await openPage()
  const button = await alerts.findByRole('button', markDone)
  fireEvent.click(button)
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Changed filter' } })
  fireEvent.click(dialog.getByRole('button', { name: health.markDoneConfirm }))
  expect((await dialog.findByRole('alert')).textContent).toBe('Try later')
  expect(dialog.getByRole('textbox').value).toBe('Changed filter')
  fireEvent.click(dialog.getByRole('button', { name: health.markDoneCancel }))
  expect(document.activeElement).toBe(button)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(1)
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
})


// FIX-169: a completion that is tried again carries the same operation key; a different one does not.
it('sends one operation key for a retried Mark Done and a new one after the note changes or it succeeds', async () => {
  const complete = vi.spyOn(vehicleApi, 'completeHealthAction')
    .mockRejectedValueOnce({ response: { data: { error: 'Try later' } } })
    .mockRejectedValueOnce({ response: { data: { error: 'Try later' } } })
    .mockResolvedValue({ data: { success: true, service_entry_id: 9 } })
  const alerts = await openPage()
  fireEvent.click(await alerts.findByRole('button', markDone))
  const dialog = within(screen.getByRole('dialog'))
  const confirm = () => fireEvent.click(dialog.getByRole('button', { name: health.markDoneConfirm }))
  const keyOf = call => complete.mock.calls[call][2].headers['Idempotency-Key']

  confirm()
  await dialog.findByRole('alert')
  confirm()
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(2))
  expect(keyOf(1)).toBe(keyOf(0))

  await dialog.findByRole('alert')
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Changed filter' } })
  confirm()
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(3))
  expect(keyOf(2)).not.toBe(keyOf(0))
  expect(complete.mock.calls[2][2].headers['X-GearCargo-Mutation-Version']).toBe('1')
})

// FIX-085: the odometer is sent as typed when it is a whole number of zero or more, and refused otherwise.
it.each([
  ['', undefined, false],
  ['0', 0, false],
  ['1', 1, false],
  ['9999999', 9999999, false],
  ['1e3', 1000, false],
  ['4.99', undefined, true],
  ['-1', undefined, true],
])('sends the odometer %j from Mark Done as %j', async (typed, sent, refused) => {
  checklistApi.getRecommendations.mockResolvedValue(grouped([service]))
  vi.spyOn(vehicleApi, 'completeHealthAction').mockResolvedValue({ data: { success: true, service_entry_id: 9 } })
  const alerts = await openPage()
  fireEvent.click(await alerts.findByRole('button', markDone))
  const dialog = within(screen.getByRole('dialog', { name: health.markDoneTitle }))
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: typed } })
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: health.markDoneConfirm })) })

  if (refused) {
    expect(vehicleApi.completeHealthAction).not.toHaveBeenCalled()
    expect(dialog.getByText(translations.en.validation.wholeNumber)).toBeTruthy()
    return
  }
  const expected = sent === undefined ? { component: 'general_service' } : { component: 'general_service', mileage: sent }
  expect(vehicleApi.completeHealthAction).toHaveBeenCalledWith(1, expected, expect.anything())
})

// FIX-084: only an accepted item clears the box, and only the text that was sent.
describe('adding a custom checklist item', () => {
  const labels = translations.en.seasonalChecklists
  async function openWinter() {
    await openPage()
    fireEvent.click(await screen.findByText(labels.winter.title))
    return screen.getByRole('textbox', { name: labels.addItem })
  }
  const add = async (box, label) => {
    fireEvent.change(box, { target: { value: label } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: labels.addItem })) })
  }

  it.each([
    ['refused', { response: { status: 400, data: { error: 'Too many custom items (max 20)' } } }, labels.addItemRefused],
    ['unreachable', new Error('Network Error'), labels.addItemFailed],
  ])('keeps the text and says so when the item is %s, and a retry adds it', async (_name, failure, message) => {
    const toastError = vi.spyOn(toast, 'error')
    vi.spyOn(checklistApi, 'addChecklistItem').mockRejectedValueOnce(failure).mockResolvedValueOnce({})
    const box = await openWinter()
    await add(box, 'Pack chains')
    expect(box.value).toBe('Pack chains')
    expect(toastError).toHaveBeenCalledWith(message)

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: labels.addItem })) })
    expect(checklistApi.addChecklistItem).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('textbox', { name: labels.addItem }).value).toBe('')
  })

  it('keeps what was typed while a slow addition was saved, and the box after a failed refresh', async () => {
    const saved = Promise.withResolvers()
    vi.spyOn(checklistApi, 'addChecklistItem').mockReturnValueOnce(saved.promise)
    const toastError = vi.spyOn(toast, 'error')
    const box = await openWinter()
    await add(box, 'Pack chains')
    fireEvent.change(box, { target: { value: 'New draft' } })
    checklistApi.getChecklists.mockRejectedValueOnce(new Error('offline'))

    await act(async () => { saved.resolve({}) })

    expect(screen.getByRole('textbox', { name: labels.addItem }).value).toBe('New draft')
    expect(toastError).toHaveBeenCalledWith(labels.addItemRefreshFailed)
  })
})
