import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { LanguageProvider, useLanguage } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import { localDate } from '../utils/dateFormat'
import Checklists from '../pages/checklists/Checklists'
import api, { checklistApi, vehicleApi } from '../services/api'

const session = vi.hoisted(() => ({
  user: { id: 7 },
  identity: { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) },
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => session }))
vi.mock('../utils/offlineIdentity', async original => ({ ...(await original()), getBoundIdentity: () => session.identity }))

const labels = translations.en
const car = { id: 1, name: 'Car', next_service_days: null, next_service: null,
  insurance_expiry: null, tax_due_date: null, avg_consumption: null }
const custom = { id: 'custom_abcdef012345', custom: true, label: 'Roof rack', completed: false }
const winter = { id: 'winter', items: [{ id: 'winter_tires', completed: true }, custom], completed_count: 1, total_count: 2 }
const summer = { id: 'summer', items: [{ id: 'ac_check' }], dismissed: true }
const original = {
  inspection_version: 1, vehicle_id: 1, vehicle_revision: 33, checklist_id: 'winter', season_year: 2026, occurrence: 1,
  items: winter.items.map(item => ({ item_id: item.id, custom_label: item.label ?? null, id: null,
    revision: null, status: 'unchecked', note: null, updated_at: null })),
  can_reset: false, history: [], history_next: null,
}
const failed = { ...original.items[0], id: 11, revision: 2, status: 'failed', note: 'Low tread', updated_at: '2027-01-03T14:12:00Z' }
const saved = { ...original, can_reset: true, items: [failed, original.items[1]] }
const prior = { ...failed, season_year: 2026, occurrence: 1, reset_at: '2027-01-05T08:30:00Z' }
const reset = { ...original, occurrence: 2, history: [prior] }
const receipt = { inspection_version: 1, vehicle_id: 1, checklist_id: 'winter', season_year: 2026, occurrence: 1,
  action: 'save', result_id: 11 }
const path = '/checklists/winter/inspections/1'
const field = key => document.getElementById('inspection-' + key)
const row = (item = 'winter_tires') => document.querySelector(`[data-inspection-item="${item}"] > button`)
const change = (key, value) => fireEvent.change(field(key), { target: { value } })
const click = key => fireEvent.click(field(key))
const until = key => waitFor(() => expect(field(key)).toBeTruthy())
function Page() {
  return useLanguage().isLoaded ? <Checklists /> : null
}
async function open(language = 'en') {
  localStorage.setItem('language', language)
  render(<LanguageProvider><MemoryRouter><Page /></MemoryRouter></LanguageProvider>)
  await screen.findByText(translations[language].seasonalChecklists.winter.title)
  expect(checklistApi.getChecklists).toHaveBeenCalledTimes(1)
  expect(checklistApi.getRecommendations).toHaveBeenCalledTimes(1)
  expect(api.get).not.toHaveBeenCalled()
}
async function inspect(language = 'en') {
  await open(language)
  change('vehicle', '1')
  await until('history')
}
function flag() {
  fireEvent.click(row())
  change('status', 'failed')
  change('note', '  Low tread  ')
  click('save')
}

beforeEach(() => {
  vi.spyOn(checklistApi, 'getChecklists').mockResolvedValue({ data: { inspection_version: 1, checklists: [winter, summer] } })
  vi.spyOn(checklistApi, 'getRecommendations').mockResolvedValue({ data: { vehicles: [car, { ...car, id: 2, name: 'Van' }] } })
  vi.spyOn(checklistApi, 'toggleChecklistItem')
  vi.spyOn(vehicleApi, 'completeHealthAction')
  vi.spyOn(api, 'get').mockResolvedValue({ data: original })
  vi.spyOn(api, 'post').mockResolvedValue({ data: receipt })
})
afterEach(() => {
  cleanup()
  localStorage.removeItem('language')
  vi.restoreAllMocks()
})

it.each(['en', 'ro', 'es'])('keeps account checks, explicit inspection results and recommendation actions separate in %s', async lang => {
  await inspect(lang)
  api.get.mockResolvedValue({ data: saved })
  const t = translations[lang].inspections
  expect(api.get.mock.calls[0][0]).toBe(path)
  expect(row().textContent).toContain(t.unchecked)
  expect(row(custom.id).textContent).toContain(custom.label)
  expect(api.post).not.toHaveBeenCalled()
  fireEvent.click(row())
  expect(document.activeElement).toBe(field('status'))
  expect([...field('status').options].map(o => o.text)).toEqual([t.unchecked, t.passed, t.failed])
  expect(field('save').disabled).toBe(true)
  change('status', 'failed')
  expect(field('note').maxLength).toBe(500)
  change('note', '  Low tread  ')
  click('save')
  await until('success')
  expect(field('success').getAttribute('role')).toBe('status')
  expect(row().textContent).toContain('Low tread')
  expect(row().dataset.status).toBe('failed')
  expect(document.activeElement).toBe(row())
  expect(api.post.mock.calls[0]).toMatchObject([path, {
    vehicle_revision: 33, season_year: 2026, occurrence: 1, item_id: 'winter_tires',
    result_revision: null, status: 'failed', note: 'Low tread',
  }, { _offlineIdentity: session.identity, headers: { 'X-GearCargo-Mutation-Version': '1' } }])
  expect(api.post.mock.calls[0][2].headers['Idempotency-Key']).toBeTruthy()
  expect(api.get).toHaveBeenCalledTimes(2)
  change('vehicle', '')
  fireEvent.click(screen.getByText(translations[lang].seasonalChecklists.winter.title))
  expect(screen.getByRole('button', { name: translations[lang].seasonalChecklists.items.winter_tires, pressed: true })).toBeTruthy()
  expect(checklistApi.toggleChecklistItem).not.toHaveBeenCalled()
  expect(vehicleApi.completeHealthAction).not.toHaveBeenCalled()
})

it('lets only a saved result be cleared and sends the displayed revision with each correction', async () => {
  api.get.mockResolvedValue({ data: saved })
  await inspect()
  for (const [index, status] of ['passed', 'unchecked'].entries()) {
    const updated = { ...failed, revision: 3 + index, status, note: null }
    api.get.mockResolvedValueOnce({ data: { ...saved, items: [updated, original.items[1]] } })
    fireEvent.click(row())
    change('status', status)
    expect(field('note')).toBeNull()
    click('save')
    await until('success')
    expect(row().dataset.status).toBe(status)
    expect(row().textContent).not.toContain(failed.note)
    expect(api.post.mock.calls[index][1]).toMatchObject({ result_revision: 2 + index, status, note: null })
  }
})

it('resets just one vehicle checklist after confirmation and keeps prior and removed custom rows accessible', async () => {
  const removed = { ...prior, item_id: 'custom_aaaaaaaabbbb', custom_label: 'Old roof box', id: 7 }
  api.get.mockResolvedValueOnce({ data: saved })
    .mockResolvedValueOnce({ data: { ...reset, history_next: 11 } })
    .mockResolvedValueOnce({ data: { ...reset, history: [removed] } })
  api.post.mockResolvedValueOnce({ data: { ...receipt, action: 'reset', result_id: null } })
    .mockResolvedValueOnce({ data: { ...receipt, occurrence: 2, result_id: 12 } })
  await inspect()
  click('reset')
  expect(api.post).not.toHaveBeenCalled()
  click('confirm')
  await until('success')
  expect(row().dataset.status).toBe('unchecked')
  expect(field('history').textContent).toContain(failed.note)
  expect(field('reset').disabled).toBe(true)
  expect(api.post.mock.calls[0].slice(0, 2)).toEqual([path + '/reset', {
    vehicle_revision: 33, season_year: 2026, occurrence: 1, results: [{ id: 11, revision: 2 }],
  }])
  click('older')
  await screen.findByText(removed.custom_label)
  expect(field('history').textContent).toContain('2026')
  expect(field('older')).toBeNull()
  api.get.mockResolvedValueOnce({ data: { ...reset, can_reset: true, items: [original.items[0], { ...failed,
    item_id: custom.id, custom_label: custom.label, note: null, id: 12 }] } })
  fireEvent.click(row(custom.id))
  change('status', 'failed')
  click('save')
  await until('success')
  expect(api.post.mock.calls[1][1]).toMatchObject({ item_id: custom.id, occurrence: 2, result_revision: null, note: null })
})

it('discards drafts and ignores late reads from a different car or list', async () => {
  const late = Promise.withResolvers()
  api.get.mockResolvedValueOnce({ data: original }).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ data: { ...original, checklist_id: 'summer', vehicle_id: 2,
      items: [{ ...original.items[0], item_id: 'ac_check' }] } })
  await inspect()
  fireEvent.click(row())
  change('status', 'failed')
  change('note', 'Private')
  change('vehicle', '2')
  expect(field('note')).toBeNull()
  expect(row()).toBeNull()
  change('checklist', 'summer')
  await until('history')
  expect(api.get.mock.calls.map(([url]) => url)).toEqual([path, '/checklists/winter/inspections/2', '/checklists/summer/inspections/2'])
  await act(async () => late.resolve({ data: { ...saved, vehicle_id: 2 } }))
  expect(row('ac_check').dataset.status).toBe('unchecked')
  expect(row()).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it('retains the original intent across a lost reply, rejects double submissions and refreshes replayed data', async () => {
  const first = Promise.withResolvers()
  api.get.mockResolvedValueOnce({ data: original }).mockResolvedValueOnce({ data: saved })
  api.post.mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: receipt, headers: { 'idempotent-replay': 'true' } })
  await inspect()
  flag()
  click('save')
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(field('vehicle').disabled).toBe(true)
  expect(field('checklist').disabled).toBe(true)
  change('vehicle', '2')
  change('checklist', 'summer')
  expect(field('vehicle').value).toBe('1')
  expect(field('checklist').value).toBe('winter')
  await act(async () => first.reject(new Error('network')))
  expect(field('error').getAttribute('role')).toBe('alert')
  expect(field('note').value).toContain('Low tread')
  click('save')
  await until('success')
  expect(api.get).toHaveBeenCalledTimes(2)
  const sent = api.post.mock.calls
  expect(sent[0][1]).toEqual(sent[1][1])
  expect(sent[0][2].headers).toEqual(sent[1][2].headers)
})

it('leaves account progress usable on an older server', async () => {
  checklistApi.getChecklists.mockResolvedValueOnce({ data: { checklists: [winter] } })
  await open()
  expect(field('vehicle')).toBeNull()
  fireEvent.click(screen.getByText(labels.seasonalChecklists.winter.title))
  expect(screen.getByRole('button', { name: labels.seasonalChecklists.items.winter_tires, pressed: true })).toBeTruthy()
})

it.each([{ inspection_version: 2 }, { vehicle_id: 2 }, { checklist_id: 'summer' }, { items: [] },
  { items: [{ ...original.items[0], status: 'unknown' }] }, { history: [{}] }])('requires a valid inspection read before showing results (%j)', async invalid => {
  api.get.mockResolvedValueOnce({ data: { ...original, ...invalid } })
  await open()
  change('vehicle', '1')
  await until('error')
  expect(row()).toBeNull()
  expect(field('history')).toBeNull()
  click('retry')
  await until('history')
  expect(row()).toBeTruthy()
})

it('requires a fresh read after a stale edit and keeps archived vehicles locked', async () => {
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'INSPECTION_CHANGED' } } })
  api.get.mockResolvedValueOnce({ data: original }).mockRejectedValueOnce({ response: { status: 409, data: { code: 'VEHICLE_ARCHIVED' } } })
  await inspect()
  flag()
  await until('error')
  expect(field('save').disabled).toBe(true)
  click('retry')
  await screen.findByText(labels.inspections.archived)
  expect(row()).toBeNull()
  expect(api.post).toHaveBeenCalledTimes(1)
})

it('never queues an offline inspection or reset', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  await inspect()
  online.mockReturnValue(false)
  act(() => window.dispatchEvent(new Event('offline')))
  flag()
  expect(field('save').disabled).toBe(true)
  expect(api.post).not.toHaveBeenCalled()
  online.mockReturnValue(true)
  act(() => window.dispatchEvent(new Event('online')))
  expect(field('save').disabled).toBe(false)
  change('vehicle', '2')
  await until('error')
  expect(row()).toBeNull()
})

it('confirms a saved result even if the following read fails, and retries only the read', async () => {
  await inspect()
  api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: saved })
  flag()
  await until('success')
  expect(field('success').textContent).toBe(labels.inspections.saved)
  expect(field('error').textContent).toBe(labels.inspections.loadFailed)
  expect(row()).toBeNull()
  click('retry')
  await until('history')
  expect(row().dataset.status).toBe('failed')
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.get).toHaveBeenCalledTimes(3)
})

it('keeps a draft after a mismatched receipt and generates a new key only after changing it', async () => {
  await inspect()
  api.post.mockResolvedValueOnce({ data: { ...receipt, vehicle_id: 2 } })
  flag()
  await until('error')
  expect(field('success')).toBeNull()
  expect(field('note').value).toContain('Low tread')
  change('note', 'Check tread')
  api.get.mockResolvedValueOnce({ data: { ...saved, items: [{ ...failed, note: 'Check tread' }] } })
  click('save')
  await until('success')
  expect(row().textContent).toContain('Check tread')
  expect(api.post.mock.calls[0][2].headers['Idempotency-Key']).not.toBe(api.post.mock.calls[1][2].headers['Idempotency-Key'])
})

it('preserves the current results when a page of history fails and retries the same cursor', async () => {
  api.get.mockResolvedValueOnce({ data: { ...reset, history_next: 11 } })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { ...reset, history: [{ ...prior, id: 10, note: 'Older result' }] } })
  await inspect()
  click('older')
  await screen.findByText(labels.inspections.historyFailed)
  expect(field('history').textContent).toContain('Low tread')
  expect(row().dataset.status).toBe('unchecked')
  click('older')
  await screen.findByText('Older result')
  expect(field('older')).toBeNull()
  expect(api.get.mock.calls.slice(1).map(([, options]) => options.params)).toEqual([{ before: 11 }, { before: 11 }])
})

it('keeps the open account card and its draft when the garage loads later', async () => {
  const garage = Promise.withResolvers()
  checklistApi.getRecommendations.mockReturnValueOnce(garage.promise)
  await open()
  expect(field('vehicle')).toBeNull()
  fireEvent.click(screen.getByText(labels.seasonalChecklists.winter.title))
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'Pack chains' } })
  await act(async () => garage.resolve({ data: { vehicles: [car] } }))
  await until('vehicle')
  expect(screen.getByRole('textbox')).toBe(input)
  expect(input.value).toBe('Pack chains')
  change('vehicle', '1')
  await until('history')
  change('vehicle', '')
  expect(screen.getByRole('textbox').value).toBe('Pack chains')
})

it('retires the active inspection and draft immediately when the sign-in changes', async () => {
  api.get.mockResolvedValueOnce({ data: saved })
  await inspect()
  fireEvent.click(row())
  change('note', 'Private')
  const owner = session.identity
  try {
    session.identity = { ...owner, generation: 'c'.repeat(64) }
    act(() => window.dispatchEvent(new Event('offline-identity-changed')))
    expect(field('vehicle')).toBeNull()
    expect(field('note')).toBeNull()
    expect(screen.queryByText('Low tread')).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  } finally {
    session.identity = owner
  }
})

it('rejects a cached read until a fresh inspection is available', async () => {
  api.get.mockResolvedValueOnce({ data: saved, headers: { 'x-gearcargo-cached': '1' } })
  await open()
  change('vehicle', '1')
  await until('error')
  expect(row()).toBeNull()
  click('retry')
  await until('history')
  expect(document.activeElement).toBe(field('heading'))
  expect(row().dataset.status).toBe('unchecked')
})

it('distinguishes same-name cars and can close an inspection with only removed custom results', async () => {
  checklistApi.getRecommendations.mockResolvedValueOnce({ data: { vehicles: [car, { ...car, id: 2 }] } })
  const removed = { ...failed, item_id: 'custom_aaaaaaaabbbb', custom_label: 'Old rack', season_year: 2026,
    occurrence: 1, reset_at: null }
  api.get.mockResolvedValueOnce({ data: { ...original, history: [removed], can_reset: true } })
    .mockResolvedValueOnce({ data: { ...reset, history: [{ ...removed, reset_at: prior.reset_at }] } })
  api.post.mockResolvedValueOnce({ data: { ...receipt, action: 'reset', result_id: null } })
  await inspect()
  expect([...field('vehicle').options].slice(1).map(o => o.text)).toEqual(['Car · #1', 'Car · #2'])
  click('reset')
  click('confirm')
  await until('success')
  expect(api.post.mock.calls[0][1].results).toEqual([])
  expect(field('reset').disabled).toBe(true)
  expect(field('history').textContent).toContain('Old rack')
})

// F04-B. Saving a finding and creating a task are separate decisions.
const task = { id: 73, title: 'Replace tyres', state: 'open', due_date: '2027-01-17', priority: 'high' }
const deleted = { id: null, title: null, state: 'deleted', due_date: null, priority: null }
const taskReady = { ...saved, task_version: 1, items: saved.items.map(item => ({ ...item, task: null })) }
const linked = { ...taskReady, items: [{ ...failed, revision: 3, task }, taskReady.items[1]] }
const taskReceipt = { ...receipt, action: 'task', todo_id: task.id, created: true }
const offer = () => document.querySelector('button[data-inspection-task="create"]')
const taskPath = '/vehicles/1/todo/add?edit=73'

async function plan(snapshot = taskReady) {
  api.get.mockResolvedValueOnce({ data: snapshot })
  await inspect()
  fireEvent.click(offer())
}

it.each(['en', 'ro', 'es'])('prefills an optional task and keeps the finding after declining in %s', async lang => {
  api.get.mockResolvedValueOnce({ data: taskReady })
  await inspect(lang)
  const t = translations[lang]
  expect(offer().textContent).toBe(t.inspections.taskOffer)
  expect(document.querySelectorAll('[data-inspection-task]')).toHaveLength(1)
  fireEvent.click(offer())
  expect(document.activeElement).toBe(field('task-title'))
  expect(field('task-title').value).toBe(t.seasonalChecklists.items.winter_tires)
  expect(field('task-description').value).toBe(failed.note)
  expect(field('task-date').value).toBe(localDate())
  expect(field('task-priority').value).toBe('medium')
  expect(field('task-save').form.textContent).toContain(car.name)
  expect(field('task-save').textContent).toBe(t.inspections.taskCreate)
  expect(field('task-cancel').textContent).toBe(t.inspections.taskDecline)
  change('task-title', ' ')
  expect(field('task-save').disabled).toBe(true)
  change('task-title', 'Revise')
  change('task-date', '')
  expect(field('task-save').disabled).toBe(true)
  click('task-cancel')
  expect(document.activeElement).toBe(offer())
  expect(field('task-save')).toBeNull()
  expect(row().textContent).toContain(failed.note)
  expect(row().dataset.status).toBe('failed')
  expect(api.post).not.toHaveBeenCalled()
  expect(api.get).toHaveBeenCalledTimes(1)
})

it('reuses the inspection task intent after a lost reply and opens only the refreshed link', async () => {
  const first = Promise.withResolvers()
  api.post.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: taskReceipt, headers: { 'idempotent-replay': 'true' } })
  await plan()
  change('task-title', '  Replace tyres  ')
  change('task-description', '  Left front only  ')
  change('task-priority', 'high')
  change('task-date', task.due_date)
  click('task-save')
  click('task-save')
  expect(field('vehicle').disabled).toBe(true)
  expect(field('reset').disabled).toBe(true)
  expect(api.post).toHaveBeenCalledTimes(1)
  await act(async () => first.reject(new Error('lost reply')))
  expect(field('error').getAttribute('role')).toBe('alert')
  expect(field('task-description').value.trim()).toBe('Left front only')
  api.get.mockResolvedValueOnce({ data: linked })
  click('task-save')
  await until('success')
  const [one, two] = api.post.mock.calls
  expect(one[0]).toBe(path + '/task')
  expect(one[1]).toEqual({
    vehicle_revision: 33, season_year: 2026, occurrence: 1, item_id: 'winter_tires', result_id: 11, result_revision: 2,
    title: task.title, description: 'Left front only', priority: task.priority, due_date: task.due_date,
  })
  expect(one[2]._offlineIdentity).toEqual(session.identity)
  expect(one[2].headers['Idempotency-Key']).toBeTruthy()
  expect(one[2].headers).toEqual(two[2].headers)
  expect(one[1]).toEqual(two[1])
  expect(offer()).toBeNull()
  expect(row().textContent).toContain(failed.note)
  const link = document.querySelector('a[data-inspection-task="open"]')
  expect(link.getAttribute('href')).toBe(taskPath)
  expect(document.activeElement).toBe(link)
  expect(api.get).toHaveBeenCalledTimes(2)
})

it('offers work on a custom item in a later inspection and shows live, completed and deleted history', async () => {
  const previous = { ...prior, task: { ...task, state: 'completed', priority: null, due_date: null } }
  await plan({ ...taskReady, occurrence: 3, items: [
    { ...taskReady.items[0], status: 'passed', task, note: null },
    { ...taskReady.items[1], id: 12, status: 'failed', revision: 9, updated_at: failed.updated_at },
  ], history: [previous, { ...prior, id: 8, occurrence: 2, task: deleted }] })
  expect(field('task-title').value).toBe(custom.label)
  expect(field('task-description').value).toBe('')
  fireEvent.keyDown(field('task-title'), { key: 'Escape' })
  expect(field('task-save')).toBeNull()
  expect(document.querySelector('a[data-inspection-task="open"]')).toBeTruthy()
  expect(field('history').querySelector('a[data-inspection-task="completed"]').getAttribute('href')).toBe(taskPath)
  expect(field('history').querySelector('[data-inspection-task="deleted"]').textContent).toContain(labels.inspections.taskDeleted)
  expect(field('history').querySelectorAll('a')).toHaveLength(1)
  expect(field('history').querySelector('button')).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it('refreshes the task another tab created and retries only the read after acknowledgement', async () => {
  await plan()
  api.post.mockResolvedValueOnce({ data: { ...taskReceipt, created: false } })
  api.get.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ data: linked })
  click('task-save')
  await until('retry')
  expect(field('success').textContent).toBe(labels.inspections.taskExisting)
  expect(offer()).toBeNull()
  click('retry')
  await until('history')
  expect(document.querySelector('a[data-inspection-task="open"]').getAttribute('href')).toBe(taskPath)
  expect(api.post).toHaveBeenCalledTimes(1)
})

it('never recreates a deleted task, including after replay of an older success', async () => {
  await plan()
  api.post.mockResolvedValueOnce({ data: taskReceipt })
  api.get.mockResolvedValueOnce({ data: { ...linked, items: [{ ...failed, task: deleted }] } })
  click('task-save')
  await until('success')
  expect(offer()).toBeNull()
  expect(document.querySelector('a[data-inspection-task]')).toBeNull()
  expect(await screen.findByText(labels.inspections.taskDeleted)).toBeTruthy()
})

it('keeps an older server usable and never assumes a missing task field means unlinked', async () => {
  api.get.mockResolvedValueOnce({ data: saved }).mockResolvedValueOnce({ data: { ...saved, vehicle_id: 2, task_version: 1 } })
  await inspect()
  expect(offer()).toBeNull()
  expect(row().textContent).toContain(failed.note)
  change('vehicle', '2')
  await until('error')
  expect(offer()).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it('locks a task draft when offline or stale, and discards it on switching cars', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  await plan()
  online.mockReturnValue(false)
  act(() => window.dispatchEvent(new Event('offline')))
  expect(field('task-save').disabled).toBe(true)
  click('task-save')
  expect(api.post).not.toHaveBeenCalled()
  online.mockReturnValue(true)
  act(() => window.dispatchEvent(new Event('online')))
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'INSPECTION_CHANGED' } } })
  click('task-save')
  await until('error')
  expect(field('task-save').disabled).toBe(true)
  api.get.mockResolvedValueOnce({ data: { ...original, vehicle_id: 2 } })
  change('vehicle', '2')
  await until('history')
  expect(field('task-save')).toBeNull()
  expect(row().textContent).not.toContain(failed.note)
})

it('rejects a receipt for a different result and requires the confirmed link in the fresh read', async () => {
  await plan()
  api.post.mockResolvedValueOnce({ data: { ...taskReceipt, result_id: 72 } })
    .mockResolvedValueOnce({ data: taskReceipt })
  click('task-save')
  await until('error')
  expect(field('success')).toBeNull()
  expect(field('task-description').value).toBe(failed.note)
  api.get.mockResolvedValueOnce({ data: taskReady }).mockResolvedValueOnce({ data: linked })
  click('task-save')
  await until('retry')
  expect(offer()).toBeNull()
  click('retry')
  await until('history')
  expect(document.querySelector('a[data-inspection-task="open"]').getAttribute('href')).toBe(taskPath)
  expect(api.post).toHaveBeenCalledTimes(2)
})

it('keeps invalid input editable and assigns a new operation to a corrected task', async () => {
  await plan()
  api.post.mockRejectedValueOnce({ response: { status: 400 } }).mockResolvedValueOnce({ data: taskReceipt })
  click('task-save')
  await until('error')
  expect(field('error').textContent).toBe(labels.inspections.taskInvalid)
  change('task-title', task.title)
  api.get.mockResolvedValueOnce({ data: linked })
  click('task-save')
  await until('success')
  const [first, second] = api.post.mock.calls
  expect(first[2].headers['Idempotency-Key']).not.toBe(second[2].headers['Idempotency-Key'])
})

it('clears private task edits on a change of sign-in', async () => {
  await plan()
  change('task-description', 'Private task')
  const owner = session.identity
  try {
    session.identity = { ...owner, generation: 'd'.repeat(64) }
    act(() => window.dispatchEvent(new Event('offline-identity-changed')))
    expect(field('task-description')).toBeNull()
    expect(screen.queryByText('Low tread')).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  } finally {
    session.identity = owner
  }
})

// F04-C. No field is silently added to a request against an older server.
const planning = { ...taskReady, task_options_version: 1 }
it.each([['en', 'GBP', '0', '0.00'], ['ro', 'RON', '38,20', '38.20'], ['es', 'EUR', '', null]])(
  'offers an optional estimate and a date reminder in %s and retries the same choices', async (lang, code, input, amount) => {
    api.get.mockResolvedValueOnce({ data: planning })
    await inspect(lang)
    fireEvent.click(offer())
    const t = translations[lang].taskOptions
    const estimate = field('task-estimate')
    expect(estimate.labels[0].textContent).toContain(t.estimate)
    expect(estimate.labels[0].textContent).toContain(code)
    expect(estimate.value).toBe('')
    expect(field('task-reminder').checked).toBe(false)
    expect(field('task-reminder').labels[0].textContent).toBe(t.reminder)
    change('task-estimate', input)
    click('task-reminder')
    const choices = { estimate_amount: amount, estimate_currency: amount === null ? null : code, reminder_enabled: true }
    api.post.mockRejectedValueOnce(new Error('Lost reply')).mockResolvedValueOnce({ data: taskReceipt })
    api.get.mockResolvedValueOnce({ data: { ...planning, items: [{ ...failed, task: { ...task, ...choices } }] } })
    click('task-save')
    await until('error')
    expect(field('task-estimate').value).toBe(input)
    expect(field('task-reminder').checked).toBe(true)
    click('task-save')
    await until('success')
    const [one, two] = api.post.mock.calls
    expect(one[1]).toMatchObject(choices)
    expect(one[1]).not.toHaveProperty('amount')
    expect(two[1]).toEqual(one[1])
    expect(two[2].headers).toEqual(one[2].headers)
    expect(document.querySelector('[data-task-reminder]').textContent).toBe(t.reminderPending)
    const display = document.querySelector('[data-task-estimate]')
    if (amount === null) expect(display).toBeNull()
    else expect(display.textContent).toContain((lang === 'ro' ? input : amount) + ' ' + code)
  },
)

it('disables submission on invalid estimates and removes opt-in when the date clears', async () => {
  await plan(planning)
  for (const invalid of ['-1', '1.234', '1,2.3', '2e1', '10000000000.00', 'NaN']) {
    change('task-estimate', invalid)
    expect(field('task-estimate').getAttribute('aria-invalid')).toBe('true')
    expect(field('task-save').disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe(labels.taskOptions.invalid)
  }
  change('task-estimate', '9999999999.99')
  expect(field('task-save').disabled).toBe(false)
  click('task-reminder')
  change('task-date', '')
  expect(field('task-reminder').disabled).toBe(true)
  change('task-date', task.due_date)
  expect(field('task-reminder').checked).toBe(false)
  click('task-cancel')
  expect(api.post).not.toHaveBeenCalled()
})

it('shows completed history in the saved currency and with the notification paused', async () => {
  const completed = { ...task, state: 'completed', estimate_amount: '122.05', estimate_currency: 'RON', reminder_enabled: true }
  api.get.mockResolvedValueOnce({ data: { ...planning, occurrence: 2, history: [{ ...prior, task: completed }] } })
  await inspect()
  expect(field('history').querySelector('[data-task-estimate]').textContent).toContain('122.05 RON')
  expect(field('history').querySelector('[data-task-reminder]').textContent).toBe(labels.taskOptions.reminderPaused)
})

it('does not interpret malformed task options as an empty estimate or an inactive reminder', async () => {
  api.get.mockResolvedValueOnce({ data: { ...planning, items: [{ ...failed, task: {
    ...task, estimate_amount: '19.00', estimate_currency: null, reminder_enabled: false,
  } }] } })
  await open()
  change('vehicle', '1')
  await until('error')
  expect(offer()).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

const workshop = { ...linked, workshop_version: 1 }
const visit = {
  id: 49, title: 'Tyre check', start_at: '2027-06-15T08:30:00Z', time_zone: 'Europe/London',
  status: 'completed', task_done: true, expenses: [
    { entry_id: 3, type: 'service', title: 'inspection, oil_change', date: '2027-06-15', amount: 0, currency: 'GBP', receipts: [] },
    { entry_id: 7, type: 'repair', title: 'New tyres', date: '2027-06-15', amount: 130.7, currency: 'EUR',
      receipts: [{ id: 8, original_filename: 'tyre invoice.pdf' }, { id: 9, original_filename: 'tyre receipt.jpg' }] },
  ],
}
const visits = { vehicle_id: 1, todo_id: task.id, visits: [visit], next_before: null }
const visitControl = name => document.querySelector(`[data-workshop="${name}"]`)
const workshopUrl = '/appointments/by-task?vehicle_id=1&todo_id=73'

it.each(['en', 'ro', 'es'])('links saved work to one vehicle and reads visit records and receipts only on request in %s', async language => {
  api.get.mockResolvedValueOnce({ data: workshop }).mockResolvedValueOnce({ data: visits })
  await inspect(language)
  const labels = translations[language]
  expect(visitControl('plan')?.getAttribute('href')).toBe('/vehicles/1/appointments?todo=73')
  expect(visitControl('plan').textContent).toContain(labels.appointments.plan)
  expect(visitControl('history').getAttribute('aria-expanded')).toBe('false')
  expect(api.get).toHaveBeenCalledTimes(1)
  fireEvent.click(visitControl('history'))
  await screen.findByText('Tyre check')
  expect(api.get.mock.calls[1][0]).toBe(workshopUrl)
  expect(api.get).toHaveBeenCalledTimes(2)
  expect(visitControl('history').getAttribute('aria-expanded')).toBe('true')
  const details = document.querySelector('[data-workshop-visit="49"]')
  expect(details.textContent).toContain(labels.taskWorkshop.resolved)
  expect(details.textContent).toContain(labels.taskWorkshop.expenses)
  expect([...details.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
    '/vehicles/1/appointments?visit=49', '/vehicles/1/service/add?edit=3', '/vehicles/1/repair/add?edit=7',
    '/vehicles/1/search?open=8', '/vehicles/1/search?open=9',
  ])
  expect(details.textContent).toContain(labels.serviceTypes.inspection + ', ' + labels.serviceTypes.oilChange)
  expect(details.textContent).toContain('New tyres')
  expect(details.textContent).toContain('tyre invoice.pdf')
  expect(details.textContent).toContain('tyre receipt.jpg')
  expect(details.textContent).toMatch(/130[.,]70/)
  expect(details.textContent).toMatch(/0[.,]00/)
  expect(details.textContent).toMatch(/€|EUR/)
  fireEvent.click(visitControl('history'))
  expect(screen.queryByText('Tyre check')).toBeNull()
  api.get.mockResolvedValueOnce({ data: { ...visits, visits: [] } })
  fireEvent.click(visitControl('history'))
  await screen.findByText(labels.taskWorkshop.empty)
  expect(api.post).not.toHaveBeenCalled()
})

it('distinguishes an unselected task from completed work and keeps earlier results on a failed page', async () => {
  api.get.mockResolvedValueOnce({ data: { ...workshop, items: taskReady.items,
    history: [{ ...prior, task: { ...task, state: 'completed' } }] } })
    .mockResolvedValueOnce({ data: { ...visits, visits: [{ ...visit, expenses: [] }], next_before: 49 } })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: { ...visits, visits: [
      { ...visit, id: 45, title: 'Cancelled trip', status: 'cancelled', task_done: false, expenses: [] },
      { ...visit, id: 40, title: 'Earlier check', task_done: false },
    ] } })
  await inspect()
  expect(visitControl('plan')).toBeNull()
  fireEvent.click(visitControl('history'))
  await screen.findByText(labels.taskWorkshop.noExpenses)
  fireEvent.click(visitControl('older'))
  await screen.findByRole('alert')
  expect(screen.getByText('Tyre check')).toBeTruthy()
  fireEvent.click(visitControl('retry'))
  await screen.findByText('Earlier check')
  expect(screen.getByText(labels.taskWorkshop.unresolved)).toBeTruthy()
  expect(document.querySelector('[data-workshop-visit="45"]').textContent).toContain(labels.appointments.cancelled)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(visitControl('older')).toBeNull()
  expect(api.get.mock.calls.slice(2).map(row => row[0])).toEqual(Array(2).fill(workshopUrl + '&before=49'))
})

it.each([{ todo_id: 1 }, { vehicle_id: 2 }, { visits: null }, { visits: [{ ...visit, expenses: null }] },
  { visits: [{ ...visit, expenses: [{ ...visit.expenses[0], amount: undefined }] }] },
  { visits: [{ ...visit, time_zone: 'Invalid' }] }, { next_before: 0 }])(
  'reports incomplete or mismatched workshop reads without claiming empty work %#', async change => {
    api.get.mockResolvedValueOnce({ data: workshop }).mockResolvedValueOnce({ data: { ...visits, ...change } })
    await inspect()
    fireEvent.click(visitControl('history'))
    await screen.findByRole('alert')
    expect(screen.queryByText('Tyre check')).toBeNull()
    expect(visitControl('empty')).toBeNull()
  })

it('drops pending workshop reads on a vehicle switch, hides links on older servers and never reuses the first result', async () => {
  let resolve
  api.get.mockResolvedValueOnce({ data: workshop })
    .mockImplementationOnce(() => new Promise(done => { resolve = done }))
    .mockResolvedValueOnce({ data: { ...linked, vehicle_id: 2 } })
  await inspect()
  fireEvent.click(visitControl('history'))
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
  expect(screen.getByRole('status')).toBeTruthy()
  change('vehicle', '2')
  await until('history')
  expect(api.get.mock.calls[1][1].signal.aborted).toBe(true)
  await act(async () => resolve({ data: visits }))
  expect(screen.queryByText('Tyre check')).toBeNull()
  expect(visitControl('history')).toBeNull()
  expect(visitControl('plan')).toBeNull()
})
