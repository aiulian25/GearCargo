import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import Dashboard from '../pages/Dashboard'
import api from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 7 } }) }))
// Optional location and external prices are independent of the four core reads.
vi.mock('../hooks/useFuelPrices', () => ({ useFuelPrices: () => ({}) }))

const badgesPath = '/insurance/badges'
const core = ['/due', badgesPath, '/vehicles', '/vehicles/recent-transactions?limit=5']
const garage = [1, 2, 3, 4].map(id => ({ id, name: `Car ${id}` }))
const active = { vehicle_id: 1, active: true, expires_on: null }
const expiring = { ...active, expires_on: '2026-07-15' }
const due = { kind: 'insurance', ref_id: 1, title: 'Renew policy', link: '/vehicles/1', days_left: 5 }
const recent = { type: 'fuel', id: 1, vehicle_id: 1, vehicle_name: 'Car 1', description: 'Friday refill' }

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function openDashboard({ badges, vehicles = () => garage, language = 'en' }) {
  localStorage.setItem('language', language)
  // Use the real API wrappers so duplicate and legacy policy downloads count.
  const requests = []
  vi.spyOn(api, 'get').mockImplementation(async path => {
    requests.push(path)
    if (path === '/vehicles') return { data: { vehicles: await vehicles() } }
    if (path === badgesPath) return { data: { badges: await badges() } }
    if (path === '/due') return { data: { items: [due] } }
    if (path === '/vehicles/recent-transactions?limit=5') return { data: { transactions: [recent] } }
    throw new Error(`Unexpected dashboard read: ${path}`)
  })
  render(
    <LanguageProvider>
      <DateFormatProvider language={language} dateFormat="DD.MM.YYYY" timezone="America/Los_Angeles">
        <MemoryRouter>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/vehicles/:id" element={<Link to="/">Back to garage</Link>} />
          </Routes>
        </MemoryRouter>
      </DateFormatProvider>
    </LanguageProvider>,
  )
  return requests
}

it.each([1, 10])('loads all dashboard cards and feeds in four core reads for a garage of %i', async size => {
  const cars = Array.from({ length: size }, (_, i) => ({ id: i + 1, name: `Car ${i + 1}` }))
  const requests = openDashboard({
    vehicles: () => cars,
    badges: () => cars.map(car => ({ ...active, vehicle_id: car.id })),
  })
  await screen.findByText(due.title)
  await screen.findByText(recent.description)
  expect(await screen.findAllByTitle(translations.en.dashboard.insuranceActive)).toHaveLength(size)
  expect([...requests].sort()).toEqual(core)
})

it.each(['en', 'ro', 'es'])('uses four reads and gives dated warnings precedence in %s', async language => {
  const labels = translations[language].dashboard
  const requests = openDashboard({ language, badges: () => [
    { ...active, vehicle_id: 3 },
    expiring,
    { vehicle_id: 2, active: false, expires_on: '2026-06-16' },
  ] })
  await screen.findByText(due.title)
  expect(screen.getByText(recent.description)).toBeTruthy()
  expect([...requests].sort()).toEqual(core)
  const card = id => within(screen.getByRole('heading', { name: `Car ${id}` }).closest('a'))
  const warning = await card(1).findByTitle(`${labels.insuranceExpiring}: 15.07.2026`)
  const date = within(warning).getByText('15.07.2026')
  expect(date.getAttribute('datetime')).toBe('2026-07-15')
  expect(card(1).queryByTitle(labels.insuranceActive)).toBeNull()
  expect(card(2).getByTitle(`${labels.insuranceExpiring}: 16.06.2026`)).toBeTruthy()
  expect(card(3).getByTitle(labels.insuranceActive)).toBeTruthy()
  expect(card(4).queryByText(labels.insured)).toBeNull()
  expect(card(4).queryByText(labels.expiringSoon)).toBeNull()
})

it('keeps the garage available on failure and retries only the badge read', async () => {
  const labels = translations.en.dashboard
  const retry = Promise.withResolvers()
  const badges = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockReturnValueOnce(retry.promise)
  const requests = openDashboard({ badges })
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(labels.insuranceUnavailable)
  expect(screen.getByRole('heading', { name: 'Car 1' }).closest('a').getAttribute('href')).toBe('/vehicles/1')
  expect(screen.queryByText(/uninsured|no insurance/i)).toBeNull()
  expect(screen.queryByText(labels.noVehicles)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /retry/i }))
  expect(screen.getByText(labels.insuranceLoading).closest('[role="status"]')).toBeTruthy()
  await act(async () => retry.resolve([active]))
  expect(screen.getByTitle(labels.insuranceActive)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect([...requests].sort()).toEqual([...core, badgesPath].sort())
})

it.each([
  ['a missing array', undefined],
  ['an invalid calendar date', [active, { ...expiring, vehicle_id: 2, expires_on: '2026-02-29' }]],
])('distinguishes %s from a successful empty list', async (_, result) => {
  const badges = vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce([])
  openDashboard({ badges })
  await screen.findByRole('alert')
  expect(screen.queryByTitle(translations.en.dashboard.insuranceActive)).toBeNull()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /retry/i })))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText(translations.en.dashboard.insuranceLoading)).toBeNull()
  expect(screen.queryByTitle(translations.en.dashboard.insuranceActive)).toBeNull()
})

it('lets the user open a car while badges load and fetches fresh coverage on return', async () => {
  const old = Promise.withResolvers()
  const badges = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce([expiring])
  openDashboard({ badges })
  fireEvent.click(await screen.findByRole('heading', { name: 'Car 1' }))
  fireEvent.click(await screen.findByText('Back to garage'))
  const warning = 'Insurance expiring: 15.07.2026'
  await screen.findByTitle(warning)
  await act(async () => old.resolve([active]))
  expect(badges).toHaveBeenCalledTimes(2)
  expect(screen.getByTitle(warning)).toBeTruthy()
  expect(screen.queryByTitle(translations.en.dashboard.insuranceActive)).toBeNull()
})

it('shows onboarding only after an empty garage response and hides irrelevant badge errors', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const labels = translations.en.dashboard
  const vehicles = vi.fn().mockRejectedValueOnce(new Error('Starting up')).mockResolvedValueOnce([])
  const badges = vi.fn().mockRejectedValue(new Error('Unavailable'))
  openDashboard({ badges, vehicles })
  await screen.findByText(labels.startingUpTitle)
  expect(screen.queryByText(labels.noVehicles)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: labels.startingUpRetry }))
  await screen.findByText(labels.noVehicles)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText(labels.startingUpTitle)).toBeNull()
  expect(vehicles).toHaveBeenCalledTimes(2)
  expect(badges).toHaveBeenCalledTimes(1)
})

it('prioritises the first available dashboard preview and preserves it during reordering', async () => {
  const vehicles = garage.map((car, i) => i === 0 ? car : {
    ...car, photo_url: '/original.jpg', photo_thumbnails: { 128: '/small.webp', 640: '/card.webp' },
  })
  openDashboard({ badges: () => [], vehicles: () => vehicles })
  await screen.findByText('Car 2')
  const check = () => {
    const photos = screen.getAllByRole('img')
    expect(photos.map(photo => photo.getAttribute('src'))).toEqual(Array(3).fill('/card.webp'))
    expect(photos.map(photo => photo.getAttribute('loading'))).toEqual(['eager', 'lazy', 'lazy'])
    expect(photos.map(photo => photo.getAttribute('fetchpriority'))).toEqual(['high', 'auto', 'auto'])
    expect(photos.every(photo => !photo.draggable)).toBe(true)
  }
  check()
  fireEvent.click(screen.getByTitle(translations.en.dashboard.reorderVehicles))
  check()
})
