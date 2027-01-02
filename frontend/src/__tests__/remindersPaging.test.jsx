import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import toast from 'react-hot-toast'
import Reminders from '../pages/reminders/Reminders'
import { reminderApi } from '../services/api'
import { translations } from '../i18n/translations'

vi.mock('../services/api', () => ({
  reminderApi: { getAll: vi.fn(), getStats: vi.fn(), complete: vi.fn(), snooze: vi.fn() },
}))
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: (key, values) => Object.entries(values || {}).reduce(
    (text, [name, value]) => text.replace(`{${name}}`, value),
    key.split('.').reduce((value, part) => value?.[part], translations.en) || key),
}) }))

const en = translations.en
const PAGE_SIZE = 20
const row = (id, tab = 'upcoming') => ({ id, revision: 1, title: `${tab} ${id}`, reminder_type: 'custom',
  due_date: '2099-01-01', vehicle_id: 1, vehicle_name: 'Car' })

// The server's answer for a tab holding these IDs, 20 to a page, like the real route.
function serve(idsByTab) {
  reminderApi.getAll.mockImplementation(async ({ status, page = 1 }) => {
    const ids = idsByTab[status] || []
    const rows = ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(id => row(id, status))
    return { data: { reminders: rows, total: ids.length, pages: Math.ceil(ids.length / PAGE_SIZE), current_page: page } }
  })
}
const range = (from, count) => Array.from({ length: count }, (_, index) => from + index)
const shownIds = () => screen.queryAllByRole('link').map(link => link.getAttribute('href'))
  .filter(href => /^\/reminders\/\d+$/.test(href)).map(href => Number(href.split('/').pop()))
const mount = () => render(<MemoryRouter><Reminders /></MemoryRouter>)
const press = name => fireEvent.click(screen.getByRole('button', { name }))
const lastCall = () => reminderApi.getAll.mock.calls.at(-1)[0]

afterEach(() => { cleanup(); vi.restoreAllMocks() })
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  reminderApi.getStats.mockResolvedValue({ data: { total: 0, pending: 0, overdue: 0, completed: 0 } })
  reminderApi.complete.mockResolvedValue({ data: {} })
  reminderApi.snooze.mockResolvedValue({ data: {} })
})

it.each(['upcoming', 'overdue', 'completed'])('reaches every %s reminder once and returns to page one (FIX-015)', async tab => {
  const ids = range(1, 45)
  serve({ upcoming: [], [tab]: ids })
  mount()
  if (tab !== 'upcoming') press(en.reminders[tab])
  await waitFor(() => expect(shownIds()).toEqual(ids.slice(0, 20)))
  expect(screen.getByText('Page 1 of 3')).toBeTruthy()
  expect(screen.getByRole('button', { name: en.common.previous }).disabled).toBe(true)

  const seen = [...shownIds()]
  for (const expected of [ids.slice(20, 40), ids.slice(40)]) {
    press(en.common.next)
    await waitFor(() => expect(shownIds()).toEqual(expected))
    seen.push(...shownIds())
  }
  expect(seen).toEqual(ids)
  expect(screen.getByRole('button', { name: en.common.next }).disabled).toBe(true)

  press(en.common.previous)
  await waitFor(() => expect(shownIds()).toEqual(ids.slice(20, 40)))
  press(en.common.previous)
  await waitFor(() => expect(shownIds()).toEqual(ids.slice(0, 20)))
  // Page one is asked for exactly as before, the form the offline cache knows.
  expect(lastCall()).toEqual({ status: tab, page: 1 })
})

it('shows no page controls for a single page', async () => {
  serve({ upcoming: range(1, 3) })
  mount()
  await waitFor(() => expect(shownIds()).toEqual([1, 2, 3]))
  expect(screen.queryByRole('navigation', { name: en.reminders.pages })).toBeNull()
})

it('starts another tab on its first page', async () => {
  serve({ upcoming: range(1, 25), overdue: range(100, 25) })
  mount()
  await waitFor(() => expect(shownIds()).toHaveLength(20))
  press(en.common.next)
  await waitFor(() => expect(shownIds()).toEqual(range(21, 5)))
  press(en.reminders.overdue)
  await waitFor(() => expect(shownIds()).toEqual(range(100, 20)))
  expect(lastCall()).toEqual({ status: 'overdue', page: 1 })
})

it('steps back when completing the last row empties the last page', async () => {
  const ids = range(1, 21)
  serve({ upcoming: ids })
  mount()
  await waitFor(() => expect(shownIds()).toHaveLength(20))
  press(en.common.next)
  await waitFor(() => expect(shownIds()).toEqual([21]))
  reminderApi.complete.mockImplementation(async () => { serve({ upcoming: ids.slice(0, 20) }); return { data: {} } })
  fireEvent.click(screen.getByTitle(en.reminders.markComplete))
  await waitFor(() => expect(shownIds()).toEqual(ids.slice(0, 20)))
  expect(reminderApi.complete).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('navigation', { name: en.reminders.pages })).toBeNull()
  expect(toast.error).not.toHaveBeenCalled()
})

it('reloads the same page after a snooze', async () => {
  serve({ upcoming: range(1, 25) })
  mount()
  await waitFor(() => expect(shownIds()).toHaveLength(20))
  press(en.common.next)
  await waitFor(() => expect(shownIds()).toEqual(range(21, 5)))
  fireEvent.click(screen.getAllByTitle(en.reminders.snooze7Days)[0])
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(lastCall()).toEqual({ status: 'upcoming', page: 2 }))
  expect(shownIds()).toEqual(range(21, 5))
})

it('keeps a saved completion apart from a refresh that then fails, and retries by reading only', async () => {
  serve({ upcoming: range(1, 3) })
  mount()
  await waitFor(() => expect(shownIds()).toEqual([1, 2, 3]))
  reminderApi.complete.mockImplementation(async () => {
    reminderApi.getAll.mockRejectedValue(new Error('offline'))
    return { data: {} }
  })
  fireEvent.click(screen.getAllByTitle(en.reminders.markComplete)[0])

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(en.reminders.listLoadFailed)
  expect(toast.error).not.toHaveBeenCalled()
  expect(shownIds()).toEqual([])
  expect(screen.queryByText(en.reminders.noReminders)).toBeNull()

  serve({ upcoming: [2, 3] })
  press(en.common.retry)
  await waitFor(() => expect(shownIds()).toEqual([2, 3]))
  expect(reminderApi.complete).toHaveBeenCalledTimes(1)
})

it('says a failed save failed and leaves the list as it was', async () => {
  serve({ upcoming: range(1, 3) })
  mount()
  await waitFor(() => expect(shownIds()).toEqual([1, 2, 3]))
  const reads = reminderApi.getAll.mock.calls.length
  reminderApi.complete.mockRejectedValue({ response: { data: { error: 'Refused' } } })
  fireEvent.click(screen.getAllByTitle(en.reminders.markComplete)[0])
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Refused'))
  expect(shownIds()).toEqual([1, 2, 3])
  expect(reminderApi.getAll.mock.calls.length).toBe(reads)
})

it('a failed first load is an error with Retry, not an empty list', async () => {
  reminderApi.getAll.mockRejectedValue(new Error('offline'))
  mount()
  expect((await screen.findByRole('alert')).textContent).toContain(en.reminders.listLoadFailed)
  expect(screen.queryByText(en.reminders.noReminders)).toBeNull()
})

it('ignores the answer of a tab the user has already left', async () => {
  let releaseUpcoming
  reminderApi.getAll.mockImplementation(({ status }) => status === 'upcoming'
    ? new Promise(resolve => { releaseUpcoming = () => resolve({ data: { reminders: [row(1)], total: 1, pages: 1 } }) })
    : Promise.resolve({ data: { reminders: [row(50, 'overdue')], total: 1, pages: 1 } }))
  mount()
  press(en.reminders.overdue)
  await waitFor(() => expect(shownIds()).toEqual([50]))
  releaseUpcoming()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(shownIds()).toEqual([50])
})

// FIX-082: a save that finishes after the tab changed refreshes the tab that is selected then.
it.each([
  ['completion', () => reminderApi.complete, () => screen.getAllByTitle(en.reminders.markComplete)[0]],
  ['snooze', () => reminderApi.snooze, () => screen.getAllByTitle(en.reminders.snooze7Days)[0]],
])('refreshes the selected tab after a delayed %s', async (_name, action, control) => {
  serve({ upcoming: [1, 2], completed: [30] })
  mount()
  await waitFor(() => expect(shownIds()).toEqual([1, 2]))
  const held = Promise.withResolvers()
  action().mockReturnValueOnce(held.promise)
  fireEvent.click(control())
  press(en.reminders.completed)
  await waitFor(() => expect(shownIds()).toEqual([30]))

  serve({ upcoming: [2], completed: [30, 1] })
  held.resolve({ data: {} })

  await waitFor(() => expect(shownIds()).toEqual([30, 1]))
  expect(lastCall()).toMatchObject({ status: 'completed', page: 1 })
  expect(action()).toHaveBeenCalledTimes(1)
})

it('settles on the selected tab when the old tab lost its last page during a delayed completion', async () => {
  const ids = range(1, 21)
  serve({ upcoming: ids, completed: [30] })
  mount()
  await waitFor(() => expect(shownIds()).toHaveLength(20))
  press(en.common.next)
  await waitFor(() => expect(shownIds()).toEqual([21]))
  const held = Promise.withResolvers()
  reminderApi.complete.mockReturnValueOnce(held.promise)
  fireEvent.click(screen.getByTitle(en.reminders.markComplete))
  press(en.reminders.completed)
  await waitFor(() => expect(shownIds()).toEqual([30]))

  serve({ upcoming: ids.slice(0, 20), completed: [30, 21] })
  held.resolve({ data: {} })

  await waitFor(() => expect(shownIds()).toEqual([30, 21]))
  expect(screen.queryByRole('navigation', { name: en.reminders.pages })).toBeNull()
})
