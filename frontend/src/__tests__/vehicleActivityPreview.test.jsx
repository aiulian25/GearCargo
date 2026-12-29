import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleDetail from '../pages/vehicles/VehicleDetail'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import api from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function openVehicle(count, language = 'en') {
  localStorage.setItem('language', language)
  const entries = Array.from({ length: count }, (_, i) => ({
    id: count - i, date: '2026-06-15', type: i % 2 ? 'fuel' : 'service',
    description: `Expense ${count - i}`, cost: i, currency: i % 2 ? 'GBP' : 'EUR',
  }))
  const requests = []
  // Keep the real vehicleApi URL builder, including its defaults for full history.
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles/7') return { data: { id: 7, name: 'Car 07' } }
    if (path === '/vehicles/7/stats') return { data: { display_currency: 'GBP', ytd_spent: 0 } }
    requests.push(path)
    if (path === '/vehicles/7?view=header') return { data: { id: 7, name: 'Car 07' } }
    if (path === preview) return { data: { entries: entries.slice(0, 10) } }
    const params = new URL(path, 'http://localhost').searchParams
    const end = Number(params.get('page')) * Number(params.get('per_page'))
    return { data: { entries: entries.slice(end - Number(params.get('per_page')), end),
      total: count, has_next: end < count } }
  })
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7']}>
        <Routes>
          <Route path="/vehicles/:id" element={<VehicleDetail />} />
          <Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} />
        </Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return { requests, entries }
}

const preview = '/vehicles/7/recent-activity'

it.each([0, 1, 10, 51])('requests just the preview and preserves the first rows of a %i-entry history', async count => {
  const { requests, entries } = openVehicle(count)
  await screen.findByText(translations.en.vehicleDetail.recentActivity)
  expect(requests).toEqual([preview])
  if (count === 0) {
    expect(await screen.findByText(translations.en.vehicleDetail.noActivity)).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  } else {
    const rows = (await screen.findByRole('table')).tBodies[0].rows
    expect(Array.from(rows, row => Array.from(row.cells, cell => cell.textContent)))
      .toEqual(entries.slice(0, 10).map(entry => [
        '15/06/2026', entry.type === 'fuel' ? 'Fuel' : 'Service', entry.description,
        (entry.currency === 'GBP' ? '£' : '€') + entry.cost.toFixed(2),
      ]))
  }
})

it.each(['en', 'ro', 'es'])('keeps 50-row history pages after opening the preview in %s', async language => {
  const { requests } = openVehicle(51, language)
  const labels = translations[language]
  const rows = (await screen.findByRole('table')).tBodies[0].rows
  expect(rows[1].cells[1].textContent).toBe(labels.vehicleDetail.typeFuel)
  fireEvent.click(await screen.findByRole('link', { name: labels.vehicleDetail.timeline }))
  const more = await screen.findByRole('button', { name: labels.timeline.loadMore })
  expect(screen.getAllByText(/^Expense \d+$/)).toHaveLength(50)
  expect(screen.queryByText('Expense 1')).toBeNull()
  fireEvent.click(more)
  await screen.findByText('Expense 1')
  expect(screen.getAllByText(/^Expense \d+$/)).toHaveLength(51)
  fireEvent.click(screen.getByRole('button', { name: labels.common.filter }))
  fireEvent.click(screen.getByRole('button', { name: labels.timeline.fuel }))
  await screen.findByText('Expense 51')
  expect(requests).toEqual([preview,
    '/vehicles/7/timeline?page=1&type=all&per_page=50',
    '/vehicles/7?view=header',
    '/vehicles/7/timeline?page=2&type=all&per_page=50',
    '/vehicles/7/timeline?page=1&type=fuel&per_page=50',
  ])
})
