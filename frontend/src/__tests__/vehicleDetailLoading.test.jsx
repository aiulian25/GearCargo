import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleDetail from '../pages/vehicles/VehicleDetail'
import { vehicleApi } from '../services/api'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

const car = { id: 7, name: 'First car', current_mileage: 2345 }
const stats = { display_currency: 'GBP', ytd_spent: 45.67 }
const activity = { entries: [
  { id: 1, date: '2026-06-15', type: 'service', description: 'Oil filter', cost: 9.23, currency: 'EUR' },
] }

function openVehicle(language = 'en') {
  localStorage.setItem('language', language)
  const requests = { vehicle: [], stats: [], activity: [] }
  for (const [panel, method] of Object.entries({ vehicle: 'getById', stats: 'getStats', activity: 'getRecentActivity' })) {
    vi.spyOn(vehicleApi, method).mockImplementation(id => {
      const request = Promise.withResolvers()
      requests[panel].push({ id, ...request })
      return request.promise
    })
  }
  render(
    <LanguageProvider>
      <MemoryRouter initialEntries={['/vehicles/7']}>
        <Link to="/vehicles/8">Switch vehicle</Link>
        <Routes>
          <Route path="/vehicles" element={<p>Garage</p>} />
          <Route path="/vehicles/:id" element={<VehicleDetail />} />
          <Route path="/vehicles/7/fuel/add" element={<p>Fuel form</p>} />
        </Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
  return requests
}

it('starts all three reads together and lets the user open the fuel form with both panels pending', async () => {
  const requests = openVehicle()
  for (const reads of Object.values(requests)) expect(reads.map(read => read.id)).toEqual(['7'])
  await act(async () => requests.vehicle[0].resolve({ data: car }))
  expect(screen.getByRole('heading', { name: car.name })).toBeTruthy()
  expect(screen.getAllByRole('status').map(node => node.textContent)).toEqual(expect.arrayContaining([
    translations.en.vehicleDetail.statsLoading, translations.en.vehicleDetail.activityLoading,
  ]))
  fireEvent.click(screen.getByRole('link', { name: 'Add Fuel' }))
  expect(await screen.findByText('Fuel form')).toBeTruthy()
})

it.each(['en', 'ro', 'es'])('keeps archived vehicles read-only while panels load in %s', async language => {
  const requests = openVehicle(language)
  await act(async () => requests.vehicle[0].resolve({ data: { ...car, archived: true } }))
  expect(screen.getByText(translations[language].archive.viewingArchived)).toBeTruthy()
  expect(screen.queryByRole('link', { name: translations[language].vehicleDetail.addFuel })).toBeNull()
})

for (const panel of ['stats', 'activity']) {
  it.each(['en', 'ro', 'es'])(`isolates ${panel} delays, failures and retries in %s`, async language => {
    const requests = openVehicle(language)
    const labels = translations[language].vehicleDetail
    const other = panel === 'stats' ? 'activity' : 'stats'
    const data = { stats, activity }
    await act(async () => {
      requests.vehicle[0].resolve({ data: car })
      requests[other][0].resolve({ data: data[other] })
    })
    function checkAvailableContent() {
      expect(screen.getByRole('link', { name: labels.addFuel }).getAttribute('href')).toBe('/vehicles/7/fuel/add')
      expect(screen.getByText(other === 'activity' ? 'Oil filter' : /45[.,]67/)).toBeTruthy()
      if (panel === 'stats') expect(screen.queryAllByText(/0[.,]00/)).toHaveLength(0)
      else expect(screen.queryByText(labels.noActivity)).toBeNull()
    }
    expect(screen.getByRole('status').textContent).toContain(labels[`${panel}Loading`])
    checkAvailableContent()
    await act(async () => requests[panel][0].reject({ response: { status: 503 } }))
    expect(screen.getByRole('alert').textContent).toContain(labels[`${panel}Error`])
    checkAvailableContent()
    fireEvent.click(screen.getByRole('button', { name: translations[language].common.retry }))
    expect(screen.getByRole('status').textContent).toContain(labels[`${panel}Loading`])
    checkAvailableContent()
    expect(requests[panel].map(read => read.id)).toEqual(['7', '7'])
    await act(async () => requests[panel][1].resolve({ data: data[panel] }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('Oil filter')).toBeTruthy()
    expect(screen.getByText(/45[.,]67/)).toBeTruthy()
    expect(requests.vehicle).toHaveLength(1)
    expect(requests[other]).toHaveLength(1)
  })
}

it('distinguishes malformed successful responses from real zero spending and empty activity on separate retries', async () => {
  const requests = openVehicle()
  const labels = translations.en.vehicleDetail
  await act(async () => {
    requests.vehicle[0].resolve({ data: car })
    requests.stats[0].resolve({ status: 200, data: { display_currency: 'GBP' } })
    requests.activity[0].resolve({ status: 200, data: { entries: {} } })
  })
  expect(screen.getAllByRole('alert')).toHaveLength(2)
  expect(screen.queryByText('£0.00')).toBeNull()
  expect(screen.queryByText(labels.noActivity)).toBeNull()
  expect(screen.getByRole('link', { name: labels.addFuel })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Retry', description: labels.statsError }))
  expect(requests.activity).toHaveLength(1)
  await act(async () => requests.stats[1].resolve({ data: { display_currency: 'GBP', total_costs: 0 } }))
  expect(screen.getByText('£0.00')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toBe(labels.activityError)
  fireEvent.click(screen.getByRole('button', { name: 'Retry', description: labels.activityError }))
  await act(async () => requests.activity[1].resolve({ data: { entries: [] } }))
  expect(screen.getByText(labels.noActivity)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(requests.stats).toHaveLength(2)
  expect(requests.vehicle).toHaveLength(1)
})

it('returns to the garage for a missing vehicle without waiting for its panels', async () => {
  const requests = openVehicle()
  await act(async () => requests.vehicle[0].reject({ response: { status: 404 } }))
  expect(await screen.findByText('Garage')).toBeTruthy()
})

it.each([
  ['not_needed', ''],
  ['fallback', translations.en.financial.fallbackRates],
  ['missing', translations.en.financial.partial + ' ' + translations.en.financial.conversionEstimates],
])('labels the year-to-date cards by their own rates (%s), independently of older expenses', async (rate, message) => {
  const requests = openVehicle()
  await act(async () => {
    requests.vehicle[0].resolve({ data: car })
    requests.activity[0].resolve({ data: activity })
    requests.stats[0].resolve({ data: {
      ...stats, converted: false, rate_status: 'missing', ytd_rate_status: rate, ytd_fx_applied: rate !== 'not_needed',
    } })
  })
  expect(screen.getByText('£45.67')).toBeTruthy()
  expect(screen.queryByRole('status')?.textContent ?? '').toBe(message)
})

it('keeps the partial-conversion warning when activity arrives after the totals', async () => {
  const requests = openVehicle()
  await act(async () => {
    requests.stats[0].resolve({ data: { ...stats, converted: false } })
    requests.vehicle[0].resolve({ data: car })
  })
  expect(screen.getByText(translations.en.financial.partial)).toBeTruthy()
  expect(screen.getByText('£45.67')).toBeTruthy()
  await act(async () => requests.activity[0].resolve({ data: { entries: [] } }))
  expect(screen.getByRole('status').textContent).toBe(translations.en.financial.partial)
  expect(screen.getByText(translations.en.vehicleDetail.noActivity)).toBeTruthy()
})

it.each(['success', 'missing'])('ignores a late vehicle %s after switching routes', async outcome => {
  const requests = openVehicle()
  fireEvent.click(screen.getByText('Switch vehicle'))
  await act(async () => {
    requests.vehicle[1].resolve({ data: { id: 8, name: 'Second car' } })
    requests.stats[1].resolve({ data: { ...stats, ytd_spent: 76.54 } })
    requests.activity[1].resolve({ data: { entries: [] } })
  })
  await act(async () => {
    if (outcome === 'missing') requests.vehicle[0].reject({ response: { status: 404 } })
    else requests.vehicle[0].resolve({ data: car })
    requests.stats[0].resolve({ data: stats })
    requests.activity[0].resolve({ data: activity })
  })
  expect(screen.getByRole('heading', { name: 'Second car' })).toBeTruthy()
  expect(screen.getByText('£76.54')).toBeTruthy()
  expect(screen.getByText(translations.en.vehicleDetail.noActivity)).toBeTruthy()
  expect(screen.queryByText('Oil filter')).toBeNull()
})

it('clears previous content immediately and ignores a late retry when switching vehicles', async () => {
  const requests = openVehicle()
  await act(async () => {
    requests.vehicle[0].resolve({ data: car })
    requests.stats[0].reject(new Error('offline'))
    requests.activity[0].resolve({ data: activity })
  })
  fireEvent.click(screen.getByRole('button', { name: /Retry/ }))
  fireEvent.click(screen.getByText('Switch vehicle'))
  expect(screen.queryByText(car.name)).toBeNull()
  expect(screen.queryByText('Oil filter')).toBeNull()
  await act(async () => requests.vehicle[1].resolve({ data: { id: 8, name: 'Second car' } }))
  await act(async () => requests.stats[1].resolve({ data: stats }))
  expect(screen.getByRole('link', { name: 'Add Fuel' }).getAttribute('href')).toBe('/vehicles/8/fuel/add')
  expect(screen.queryByText('£45.67')).toBeNull()
  expect(screen.queryByText('Oil filter')).toBeNull()
  expect(screen.getAllByRole('status')).toHaveLength(2)
})

it.each(['en', 'ro', 'es'])('loads the original only on request and announces a failed full view in %s', async language => {
  const requests = openVehicle(language)
  const vehicle = { ...car, photo_url: '/original.jpg', photo_thumbnails: { 640: '/card.webp' } }
  await act(async () => requests.vehicle[0].resolve({ data: vehicle }))
  const labels = translations[language]
  const preview = screen.getByRole('img', { name: car.name })
  expect(preview.getAttribute('src')).toBe('/card.webp')
  expect(preview.getAttribute('fetchpriority')).toBe('high')
  expect(document.querySelector('img[src="/original.jpg"]')).toBeNull()
  // jsdom lacks native modal controls. Browser coverage checks focus and Escape.
  const dialog = document.querySelector('dialog')
  dialog.showModal = () => dialog.setAttribute('open', '')
  dialog.close = () => {
    dialog.removeAttribute('open')
    fireEvent(dialog, new Event('close'))
  }
  fireEvent.click(screen.getByRole('button', { name: labels.vehicleDetail.viewPhoto }))
  expect(dialog.querySelector('[role=status]').textContent).toBe(labels.common.loading)
  fireEvent.error(dialog.querySelector('img[src="/original.jpg"]'))
  expect(screen.getByRole('alert').textContent).toBe(labels.vehicleDetail.photoUnavailable)
  expect(preview.getAttribute('src')).toBe('/card.webp')
  fireEvent.click(screen.getByRole('button', { name: labels.common.close }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: labels.vehicleDetail.viewPhoto }))
  fireEvent.load(dialog.querySelector('img'))
  expect(dialog.querySelector('img').hidden).toBe(false)
  expect(dialog.querySelector('[role=status]')).toBeNull()
})

it.each(['en', 'ro', 'es'])('shows a charging card and unpriced notice separately from exchange rates in %s', async language => {
  const requests = openVehicle(language)
  const labels = translations[language].financial
  await act(async () => {
    requests.vehicle[0].resolve({ data: car })
    requests.stats[0].resolve({ data: { ...stats, charging_count: 2, ytd_charging_costs: 6.2,
      ytd_unpriced_count: 1, ytd_rate_status: 'native', ytd_converted: true } })
    requests.activity[0].resolve({ data: { entries: [{ ...activity.entries[0], type: 'charging', cost: null }] } })
  })
  expect(screen.getByText(labels.ytdCharging).closest('a').getAttribute('href')).toBe('/vehicles/7/expenses?tab=charging')
  expect(screen.getByText(labels.charging)).toBeTruthy()
  expect(screen.getByText(labels.costUnknown)).toBeTruthy()
  expect(screen.getByText(labels.unpricedCharges)).toBeTruthy()
  expect(screen.queryByText(labels.partial)).toBeNull()
})
