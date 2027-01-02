import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import api from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

const en = translations.en
// The three kinds number their rows independently: all three are number 4 here.
const service = { id: 4, type: 'service', date: '2026-06-15', description: 'Oil service', cost: 80, currency: 'GBP' }
const reminder = { id: 4, type: 'reminder', date: '2026-07-01', title: 'Renew permit', description: 'Renew permit' }
const todo = { id: 4, type: 'todo', date: '2026-06-20', title: 'Wash the car', description: 'Wash the car' }
const byMileage = { id: 9, type: 'reminder', date: null, title: 'Oil by mileage', description: 'Oil by mileage' }
const someday = { id: 9, type: 'todo', date: null, title: 'Someday', description: 'Someday' }
const FEED = { all: [reminder, todo, service, byMileage, someday], reminder: [reminder, byMileage], todo: [todo, someday] }

Element.prototype.scrollIntoView = () => {}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function open(search = '') {
  localStorage.setItem('language', 'en')
  const requests = []
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles/7?view=header') return { data: { id: 7, name: 'Car 07', fuel_type: 'petrol' } }
    requests.push(path)
    const type = new URL(path, 'http://localhost').searchParams.get('type')
    const entries = FEED[type] || []
    return { data: { entries, total: entries.length, pages: 1, has_next: false } }
  })
  const view = render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/timeline' + search]}>
        <Routes><Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return { requests, view }
}

const rowIds = view => [...view.container.querySelectorAll('[id^="tx-"]')].map(row => row.id)
const editLinks = view => [...view.container.querySelectorAll('a[href*="/add?edit="]')].map(link => link.getAttribute('href'))

it('lists reminders and to-dos with the expenses, each as its own row with its own edit link (FIX-020)', async () => {
  const { view } = open()
  await screen.findByText('Renew permit')
  expect(rowIds(view)).toEqual(['tx-reminder-4', 'tx-todo-4', 'tx-4', 'tx-reminder-9', 'tx-todo-9'])
  expect(new Set(rowIds(view)).size).toBe(5)
  expect(editLinks(view)).toEqual([
    '/vehicles/7/reminder/add?edit=4', '/vehicles/7/todo/add?edit=4', '/vehicles/7/service/add?edit=4',
    '/vehicles/7/reminder/add?edit=9', '/vehicles/7/todo/add?edit=9',
  ])
  // Only the expense shows an amount.
  expect(view.container.textContent.match(/£/g)).toHaveLength(1)
})

it('puts undated tasks in their own group instead of failing on a missing date', async () => {
  const { view } = open()
  await screen.findByText('Oil by mileage')
  const headings = [...view.container.querySelectorAll('h2, h3')].map(node => node.textContent)
  expect(headings.filter(text => text === en.timeline.noDate)).toHaveLength(1)
  expect(screen.getByText('Someday')).toBeTruthy()
  // The group comes after every dated month.
  const text = view.container.textContent
  expect(text.indexOf('Oil service')).toBeLessThan(text.indexOf('Oil by mileage'))
})

it.each([['reminder', ['tx-reminder-4', 'tx-reminder-9']], ['todo', ['tx-todo-4', 'tx-todo-9']]])(
  'the %s filter asks the server for that type and shows its rows', async (type, expected) => {
    const { view, requests } = open()
    await screen.findByText('Renew permit')
    fireEvent.click(screen.getByRole('button', { name: en.common.filter }))
    fireEvent.click(await screen.findByRole('button', { name: en.timeline[type] }))
    await waitFor(() => expect(rowIds(view)).toEqual(expected))
    expect(requests.at(-1)).toContain(`type=${type}`)
  })

it('a ?focus= link still highlights the expense, not a task with the same number', async () => {
  const { view } = open('?focus=4')
  await screen.findByText('Oil service')
  await waitFor(() => expect(view.container.querySelector('.ring-2')).toBeTruthy())
  expect(view.container.querySelector('#tx-4 .ring-2')).toBeTruthy()
  expect(view.container.querySelector('#tx-reminder-4 .ring-2')).toBeNull()
  expect(view.container.querySelector('#tx-todo-4 .ring-2')).toBeNull()
})

it('has the undated label in every language', () => {
  for (const language of ['en', 'ro', 'es']) expect(translations[language].timeline.noDate).toBeTruthy()
})

// FIX-172: a change between pages rereads what is shown, so nothing repeats and nothing is skipped.
const services = ids => ids.map(id => ({ id, type: 'service', date: '2026-06-15', description: `Service ${id}`, cost: 1, currency: 'GBP' }))

function openPaged(pagesByCall) {
  localStorage.setItem('language', 'en')
  let call = 0
  const requests = []
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles/7?view=header') return { data: { id: 7, name: 'Car 07', fuel_type: 'petrol' } }
    requests.push(path)
    const answer = pagesByCall[Math.min(call, pagesByCall.length - 1)](new URL(path, 'http://localhost').searchParams.get('page'))
    call += 1
    return { data: answer }
  })
  const view = render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/timeline']}>
        <Routes><Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return { view, requests }
}

it.each([
  ['a record added', { total: 52, first: [52, ...Array.from({ length: 49 }, (_, i) => 51 - i)], second: [2, 1] }, 52],
  ['a record removed', { total: 50, first: Array.from({ length: 50 }, (_, i) => 50 - i), second: [] }, 50],
])('rereads the shown page when %s between pages', async (_name, after, expected) => {
  const firstPage = Array.from({ length: 50 }, (_, i) => 51 - i)
  const { view } = openPaged([
    () => ({ entries: services(firstPage), total: 51, has_next: true }),
    () => ({ entries: services(after.second), total: after.total, has_next: false }),
    () => ({ entries: services(after.first), total: after.total, has_next: after.total > 50 }),
  ])
  await screen.findByText('Service 51')

  fireEvent.click(screen.getByRole('button', { name: en.timeline.loadMore }))

  await waitFor(() => expect(new Set(rowIds(view)).size).toBe(expected))
  expect(rowIds(view)).toHaveLength(expected)
})

// FIX-180: a focused link highlights and scrolls to one typed row, also after a failed first read.
function openFocused(answers) {
  localStorage.setItem('language', 'en')
  let call = 0
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles/7?view=header') return { data: { id: 7, name: 'Car 07', fuel_type: 'petrol' } }
    const answer = answers[Math.min(call, answers.length - 1)]
    call += 1
    if (answer instanceof Error) throw answer
    return { data: answer }
  })
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function record() { scrolled.targets.push(this.id) })
  scrolled.targets = []
  const view = render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7/timeline?type=all&focus=1']}>
        <Routes><Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return { view, scrolled }
}
const serviceOne = { id: 1, type: 'service', date: '2026-01-10', description: 'Oil service', cost: 80, currency: 'GBP' }
const policyOne = { id: 1, type: 'insurance', date: '2026-06-01', title: 'Policy', description: 'Policy', cost: 30, currency: 'GBP' }
const feed = { entries: [serviceOne], insurance: [policyOne], total: 1, pages: 1, has_next: false }
const highlighted = view => [...view.container.querySelectorAll('[id^="tx-"]')]
  .filter(row => row.querySelector('.ring-2')).map(row => row.id)

it('gives a policy and a service with the same number their own rows, and focuses the service', async () => {
  const { view, scrolled } = openFocused([feed])
  await screen.findByText('Oil service')

  expect(rowIds(view)).toEqual(['tx-insurance-1', 'tx-1'])
  await waitFor(() => expect(scrolled.targets).toEqual(['tx-1']))
  expect(highlighted(view)).toEqual(['tx-1'])
})

it('keeps the focus link through a failed first read and uses it after Retry', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { view, scrolled } = openFocused([new Error('Server error'), feed])
  fireEvent.click(await screen.findByRole('button', { name: en.expensePages.retry }))

  await screen.findByText('Oil service')
  await waitFor(() => expect(scrolled.targets).toEqual(['tx-1']))
  expect(highlighted(view)).toEqual(['tx-1'])
})
