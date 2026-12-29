import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import VehicleAlerts from '../pages/vehicles/VehicleAlerts'
import Calendar from '../pages/calendar/Calendar'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { useDateFormat } from '../hooks/useDateFormat'
import { translations } from '../i18n/translations'
import { calendarApi, vehicleApi } from '../services/api'

vi.mock('../services/api', () => ({ calendarApi: { getEntries: vi.fn() }, vehicleApi: { getAll: vi.fn(), getById: vi.fn(), getStats: vi.fn() } }))
vi.mock('../contexts/LanguageContext', () => {
  const t = key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key
  return { useTranslation: () => ({ t }) }
})
afterEach(() => { cleanup(); vi.useRealTimers() })
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [] } })
})

it.each([[2026, 6, 1, '2026-07-01', '2026-06-01', '2026-08-31'],
  [2026, 0, 1, '2026-01-01', '2025-12-01', '2026-02-28'],
  [2024, 1, 29, '2024-02-29', '2024-01-01', '2024-03-31'],
  [2026, 10, 30, '2026-11-30', '2026-10-01', '2026-12-31']])(
  'keeps grid, selected entry, month count and request bounds calendar-safe (%s-%s-%s)', async (year, month, day, date, start, end) => {
    vi.setSystemTime(new Date(year, month, day, 0, 5))
    calendarApi.getEntries.mockResolvedValue({ data: { entries: [{ id: 'fuel-1', date, type: 'fuel', title: 'Boundary fuel', vehicle_name: 'Test vehicle', amount: 5 }] } })
    const { container } = render(<DateFormatProvider language="ro"><MemoryRouter><Calendar /></MemoryRouter></DateFormatProvider>)
    await waitFor(() => expect(calendarApi.getEntries).toHaveBeenCalledWith(start, end, null))
    const cells = await screen.findAllByRole('button', { name: String(day), exact: true })
    const cell = cells.find(button => button.classList.contains('bg-transparent'))
    expect(cell.querySelector('.bg-amber-500')).toBeTruthy()
    expect(cell.querySelector('span').textContent).toBe(String(day))
    expect(screen.getByText(translations.en.calendar.entriesThisMonth).nextElementSibling.textContent.trim()).toBe('1')
    fireEvent.click(cell)
    expect(screen.getByText('Boundary fuel')).toBeTruthy()
    expect(container.querySelector('h2').textContent).toContain(String(day))
    expect(container.querySelector('h2').textContent).toContain(String(year))
  })

function Preview() {
  const { formatDate, formatDateTime, monthNames } = useDateFormat()
  return <output>{formatDate('2026-01-02')}|{formatDateTime('2026-01-01T00:30:00')}|{monthNames[0]}</output>
}
it('updates presentation immediately when preferences change and resets after logout', () => {
  const { rerender } = render(<DateFormatProvider language="en" dateFormat="DD/MM/YYYY" timezone="UTC"><Preview /></DateFormatProvider>)
  expect(screen.getByRole('status').textContent).toBe('02/01/2026|01/01/2026, 00:30:00|January')
  rerender(<DateFormatProvider language="ro" dateFormat="YYYY-MM-DD" timezone="America/Los_Angeles"><Preview /></DateFormatProvider>)
  expect(screen.getByRole('status').textContent).toBe('2026-01-02|2025-12-31, 16:30:00|ianuarie')
  rerender(<DateFormatProvider language="es"><Preview /></DateFormatProvider>)
  expect(screen.getByRole('status').textContent).toMatch(/^02\/01\/2026\|.*\|enero$/)
})

it('keeps loaded alert dates as calendar days and applies changed preferences without refetching', async () => {
  vi.setSystemTime(new Date(2026, 2, 28, 23, 55))
  vehicleApi.getById.mockResolvedValue({ data: { id: 1, name: 'DST fixture', tax_due_date: '2026-03-30', insurance_expiry: '2026-03-29' } })
  vehicleApi.getStats.mockResolvedValue({ data: {} })
  const view = dateFormat => <MemoryRouter initialEntries={['/vehicles/1/alerts']}><DateFormatProvider
    language="en" dateFormat={dateFormat} timezone="America/Los_Angeles"><Routes>
    <Route path="/vehicles/:id/alerts" element={<VehicleAlerts />} />
  </Routes></DateFormatProvider></MemoryRouter>
  const { rerender } = render(view('DD/MM/YYYY'))
  expect(await screen.findByText('30/03/2026')).toBeTruthy()
  expect(screen.getByText('29/03/2026')).toBeTruthy()
  expect(screen.getByText('2 days remaining')).toBeTruthy()
  rerender(view('YYYY-MM-DD'))
  expect(screen.getByText('2026-03-30')).toBeTruthy()
  expect(screen.getByText('2026-03-29')).toBeTruthy()
  expect(vehicleApi.getById).toHaveBeenCalledTimes(1)
})

// FIX-021: a calendar entry opens that record, not a list that may be on another year or page.
function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

it.each([
  ['fuel-31', 'fuel', '/vehicles/7/timeline?type=fuel&focus=31'],
  ['insurance-start-4', 'insurance', '/vehicles/7/timeline?type=insurance&focus=4'],
  ['insurance-end-4', 'insurance', '/vehicles/7/timeline?type=insurance&focus=4'],
  ['todo-9', 'todo', '/vehicles/7/timeline?type=todo&focus=9'],
  ['reminder-12', 'reminder', '/reminders/12'],
])('opens the record behind calendar entry %s', async (id, type, destination) => {
  vi.setSystemTime(new Date(2026, 6, 1, 0, 5))
  calendarApi.getEntries.mockResolvedValue({ data: { entries: [
    { id, date: '2026-07-01', type, title: 'Chosen entry', vehicle_id: 7, vehicle_name: 'Test vehicle', amount: 5 }] } })
  render(<DateFormatProvider language="en"><MemoryRouter initialEntries={['/calendar']}><Routes>
    <Route path="/calendar" element={<Calendar />} />
    <Route path="*" element={<Where />} />
  </Routes></MemoryRouter></DateFormatProvider>)
  const cells = await screen.findAllByRole('button', { name: '1', exact: true })
  fireEvent.click(cells.find(button => button.classList.contains('bg-transparent')))
  fireEvent.click(screen.getByText('Chosen entry'))
  expect((await screen.findByTestId('where')).textContent).toBe(destination)
})

// FIX-019: charging sessions and consumable purchases are calendar entries of their own kind.
it('shows charging and consumable entries with their own label, filter and destination', async () => {
  vi.setSystemTime(new Date(2026, 6, 1, 0, 5))
  const base = { date: '2026-07-01', vehicle_id: 7, vehicle_name: 'Test vehicle' }
  calendarApi.getEntries.mockResolvedValue({ data: { entries: [
    { ...base, id: 'charging-5', type: 'charging', title: 'Ionity A1', cost: 6.2 },
    { ...base, id: 'charging-6', type: 'charging', title: 'Home charge', cost: null },
    { ...base, id: 'consumable-8', type: 'consumable', title: 'Winter tyres', cost: 320 },
    { ...base, id: 'fuel-31', type: 'fuel', title: 'Fuel stop', cost: 50 },
  ] } })
  const en = translations.en.calendar
  render(<DateFormatProvider language="en"><MemoryRouter initialEntries={['/calendar']}><Routes>
    <Route path="/calendar" element={<Calendar />} />
    <Route path="*" element={<Where />} />
  </Routes></MemoryRouter></DateFormatProvider>)
  const cells = await screen.findAllByRole('button', { name: '1', exact: true })
  const cell = cells.find(button => button.classList.contains('bg-transparent'))
  // One dot per kind on the day, each in its own colour.
  expect(cell.querySelector('.bg-lime-500')).toBeTruthy()
  expect(cell.querySelector('.bg-cyan-500')).toBeTruthy()
  fireEvent.click(cell)

  const card = title => screen.getByText(title).closest('.rounded-xl')
  expect(card('Ionity A1').textContent).toContain(`${en.types.charging} • Test vehicle`)
  expect(card('Ionity A1').textContent).toContain('6.20')
  // A charge whose cost is not known shows no amount.
  expect(card('Home charge').textContent).not.toMatch(/\d\.\d\d/)
  expect(card('Winter tyres').textContent).toContain(`${en.types.consumable} • Test vehicle`)
  expect(card('Ionity A1').className).toContain('lime')
  expect(card('Winter tyres').className).toContain('cyan')

  fireEvent.click(screen.getAllByRole('button', { name: en.filter.charging }).at(-1))
  expect(screen.queryByText('Winter tyres')).toBeNull()
  expect(screen.queryByText('Fuel stop')).toBeNull()
  expect(screen.getByText('Home charge')).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: en.filter.consumable }).at(-1))
  expect(screen.queryByText('Ionity A1')).toBeNull()
  fireEvent.click(screen.getByText('Winter tyres'))
  expect((await screen.findByTestId('where')).textContent).toBe('/vehicles/7/timeline?type=consumable&focus=8')
})

it('names both kinds in every language', () => {
  for (const language of ['en', 'ro', 'es']) {
    for (const group of ['filter', 'types']) {
      expect(translations[language].calendar[group].charging).toBeTruthy()
      expect(translations[language].calendar[group].consumable).toBeTruthy()
    }
  }
})
