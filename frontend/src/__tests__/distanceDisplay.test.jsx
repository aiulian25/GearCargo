// FIX-024: range per tank and timeline odometers are shown in the vehicle's distance unit.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import VehicleDetail from '../pages/vehicles/VehicleDetail'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import api from '../services/api'
import { tankRange } from '../utils/fuelEconomy'

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP' } }) }))

const en = translations.en
Element.prototype.scrollIntoView = () => {}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.removeItem('language')
})

function open(path, element, { vehicle = {}, stats = {}, entries = [] } = {}) {
  localStorage.setItem('language', 'en')
  const car = { id: 7, name: 'Car 07', fuel_type: 'petrol', ...vehicle }
  vi.spyOn(api, 'get').mockImplementation(async url => {
    if (url === '/vehicles/7' || url === '/vehicles/7?view=header') return { data: car }
    if (url === '/vehicles/7/stats') return { data: { display_currency: 'GBP', ytd_spent: 0, ...stats } }
    if (url.startsWith('/vehicles/7/timeline')) return { data: { entries, total: entries.length, pages: 1, has_next: false } }
    return { data: { entries: [] } }
  })
  return render(
    <LanguageProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/vehicles/:id/*" element={element} /></Routes>
      </MemoryRouter>
    </LanguageProvider>,
  )
}

describe('tankRange', () => {
  it.each([
    ['km', 500], [undefined, 500], ['mi', 310.685596], ['miles', 310.685596],
  ])('50 L at 10 L/100 km in %s', (unit, expected) => {
    expect(tankRange(50, 10, unit)).toBeCloseTo(expected, 4)
  })

  it.each([[null, 10], [0, 10], [50, null], [50, 0], [50, undefined]])(
    'is not known for a %s L tank at %s L/100 km', (capacity, consumption) => {
      expect(tankRange(capacity, consumption, 'km')).toBeNull()
    })
})

describe('vehicle detail: estimated range per tank', () => {
  const rangeCard = async () => (await screen.findByText(en.tank.estimatedRange)).parentElement.textContent

  it.each([['km', '500 km'], ['mi', '311 mi'], ['miles', '311 miles']])('a %s vehicle', async (unit, shown) => {
    open('/vehicles/7', <VehicleDetail />, {
      vehicle: { tank_capacity: 50, distance_unit: unit }, stats: { avg_consumption: 10 } })
    expect(await rangeCard()).toContain(shown)
  })

  it('shows no range when consumption is not available', async () => {
    open('/vehicles/7', <VehicleDetail />, { vehicle: { tank_capacity: 50, distance_unit: 'mi' }, stats: { avg_consumption: null } })
    await screen.findAllByText('Car 07')
    expect(screen.queryByText(en.tank.estimatedRange)).toBeNull()
  })
})

describe('vehicle timeline: odometer', () => {
  const row = (id, odometer) => ({ id, type: 'service', date: '2026-06-15', description: `Service ${id}`, cost: 80, currency: 'GBP', odometer })
  const cardText = async title => (await screen.findByText(title)).closest('[id^="tx-"]').textContent

  it.each([['km', '4,500 km'], ['mi', '4,500 mi'], ['miles', '4,500 miles']])('a saved reading on a %s vehicle', async (unit, shown) => {
    open('/vehicles/7/timeline', <VehicleTimeline />, { vehicle: { distance_unit: unit }, entries: [row(1, 4500)] })
    expect(await cardText('Service 1')).toContain(`${en.timeline.mileage}: ${shown}`)
  })

  it('shows a reading of zero and nothing for a record without one', async () => {
    open('/vehicles/7/timeline', <VehicleTimeline />, { vehicle: { distance_unit: 'mi' }, entries: [row(1, 0), row(2, null)] })
    expect(await cardText('Service 1')).toContain(`${en.timeline.mileage}: 0 mi`)
    expect(await cardText('Service 2')).not.toContain(en.timeline.mileage)
  })

  it('does not repeat the reading a charging row already shows', async () => {
    const charge = { id: 3, type: 'charging', date: '2026-06-15', cost: 6, currency: 'GBP', odometer: 4500, energy_kwh: 20 }
    const view = open('/vehicles/7/timeline', <VehicleTimeline />, { vehicle: { distance_unit: 'km' }, entries: [charge] })
    await screen.findByText(/4,500 km/)
    expect(view.container.textContent.match(/4,500 km/g)).toHaveLength(1)
    expect(view.container.textContent).not.toContain(`${en.timeline.mileage}:`)
  })
})
