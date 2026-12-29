import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import api from '../services/api'
import { calendarRecordId, recordPath } from '../utils/recordLinks'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

const en = translations.en
const PAGE = 50
const service = id => ({ id, type: 'service', date: '2026-06-15', description: `Service ${id}`, cost: 10, currency: 'GBP' })
// Newest first: 51 down to 2 on the first page, 1 on the second.
const SERVICES = Array.from({ length: 51 }, (_, index) => service(51 - index))

const scrolledTo = []
beforeEach(() => {
  scrolledTo.length = 0
  // jsdom has no layout: record which row the page asks to bring into view.
  Element.prototype.scrollIntoView = function scrollIntoView() { scrolledTo.push(this.id) }
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function open(search, { known = SERVICES } = {}) {
  localStorage.setItem('language', 'en')
  const requests = []
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles/7?view=header') return { data: { id: 7, name: 'Car 07', fuel_type: 'petrol' } }
    requests.push(path)
    const params = new URL(path, 'http://localhost').searchParams
    const page = Number(params.get('page'))
    const rows = params.get('type') === 'service' ? known : []
    const focus = params.get('focus')
    const linked = rows.find(row => String(row.id) === focus)
    return { data: {
      entries: rows.slice((page - 1) * PAGE, page * PAGE), total: rows.length, has_next: page * PAGE < rows.length,
      ...(focus && page === 1 ? { focus: { found: Boolean(linked), entry: linked || null } } : {}),
    } }
  })
  const view = render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/timeline' + search]}>
        <Link to="/vehicles/7/timeline?type=service&focus=30">Another record</Link>
        <Routes><Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return { requests, view }
}

const highlighted = view => [...view.container.querySelectorAll('[id^="tx-"]')]
  .filter(row => row.querySelector('.ring-2')).map(row => row.id)

it.each([
  [{ kind: 'service', id: 51, vehicleId: 7 }, '/vehicles/7/timeline?type=service&focus=51'],
  [{ kind: 'fuel', id: 31, vehicleId: 7 }, '/vehicles/7/timeline?type=fuel&focus=31'],
  [{ kind: 'insurance', id: 4, vehicleId: 7 }, '/vehicles/7/timeline?type=insurance&focus=4'],
  [{ kind: 'todo', id: 4, vehicleId: 7 }, '/vehicles/7/timeline?type=todo&focus=4'],
  [{ kind: 'reminder', id: 4, vehicleId: 7 }, '/reminders/4'],
  [{ kind: 'reminder', id: 4, vehicleId: null }, '/reminders/4'],
  [{ kind: 'appointment', id: 4, vehicleId: 7 }, '/vehicles/7/appointments'],
  [{ kind: 'todo', id: 4, vehicleId: null }, '/vehicles'],
  [{ kind: 'service', id: 'abc', vehicleId: 7 }, '/vehicles/7/timeline'],
  [{ kind: 'reminder', id: null, vehicleId: 7 }, '/reminders'],
])('a selected record leads to itself: %j (FIX-021)', (record, path) => {
  expect(recordPath(record)).toBe(path)
})

it.each([['fuel-31', 31], ['insurance-start-7', 7], ['insurance-end-7', 7], ['reminder-12', 12], ['nonsense', null], [undefined, null]])(
  'reads the record number of calendar event %s', (eventId, number) => {
    expect(calendarRecordId(eventId)).toBe(number)
  })

it('shows the 51st service although it is on the second page, then puts it in its place', async () => {
  const { view, requests } = open('?type=service&focus=1')
  await screen.findByText('Service 1')
  expect(requests).toEqual(['/vehicles/7/timeline?page=1&type=service&per_page=50&focus=1'])
  expect(screen.getByText(en.timeline.linkedRecord)).toBeTruthy()
  expect(view.container.querySelector('[id^="tx-"]').id).toBe('tx-1')
  await waitFor(() => expect(highlighted(view)).toEqual(['tx-1']))
  await waitFor(() => expect(scrolledTo).toEqual(['tx-1']))

  fireEvent.click(screen.getByRole('button', { name: en.timeline.loadMore }))
  await waitFor(() => expect(screen.queryByText(en.timeline.linkedRecord)).toBeNull())
  expect(requests.at(-1)).toBe('/vehicles/7/timeline?page=2&type=service&per_page=50')
  expect(view.container.querySelectorAll('#tx-1')).toHaveLength(1)
  expect(screen.getAllByText(/^Service \d+$/)).toHaveLength(51)
})

it('highlights a record that is on the first page in place, with no separate copy', async () => {
  const { view } = open('?type=service&focus=40')
  await screen.findByText('Service 40')
  await waitFor(() => expect(highlighted(view)).toEqual(['tx-40']))
  expect(screen.queryByText(en.timeline.linkedRecord)).toBeNull()
  expect(view.container.querySelectorAll('#tx-40')).toHaveLength(1)
})

it('follows a second link to the same vehicle', async () => {
  const { view, requests } = open('?type=service&focus=1')
  await screen.findByText(en.timeline.linkedRecord)
  fireEvent.click(screen.getByText('Another record'))
  await waitFor(() => expect(highlighted(view)).toEqual(['tx-30']))
  expect(requests.at(-1)).toBe('/vehicles/7/timeline?page=1&type=service&per_page=50&focus=30')
  expect(screen.queryByText(en.timeline.linkedRecord)).toBeNull()
})

it('says a removed record is unavailable and still shows the rest', async () => {
  const { view } = open('?type=service&focus=999')
  expect((await screen.findByRole('alert')).textContent).toBe(en.timeline.linkedUnavailable)
  expect(screen.getAllByText(/^Service \d+$/)).toHaveLength(50)
  expect(highlighted(view)).toEqual([])
})

it('says so too when nothing else is left to show', async () => {
  open('?type=service&focus=999', { known: [] })
  expect((await screen.findByRole('alert')).textContent).toBe(en.timeline.linkedUnavailable)
  expect(screen.queryByText(en.timeline.noEntries)).toBeNull()
})

it('drops the notice once the user chooses another filter', async () => {
  open('?type=service&focus=999')
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: en.common.filter }))
  fireEvent.click(await screen.findByRole('button', { name: en.timeline.fuel }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('has the two strings in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    expect(translations[language].timeline.linkedRecord).toBeTruthy()
    expect(translations[language].timeline.linkedUnavailable).toBeTruthy()
  }
})
