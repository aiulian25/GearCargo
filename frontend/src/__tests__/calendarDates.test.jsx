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
vi.mock('../contexts/LanguageContext', async () => {
  const { createCurrencyFormatter } = await import('../utils/currencyFormat')
  const formatCurrency = createCurrencyFormatter({ language: 'en', currency: 'GBP' })
  const t = key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key
  return { useTranslation: () => ({ t }), useCurrency: () => ({ formatCurrency }) }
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

// FIX-065: the calendar shows only what was read for the selected vehicle and months.
const twoCars = { data: { vehicles: [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Bravo' }] } }
const entriesOf = vehicle => ({ data: { entries: [{ id: `service-${vehicle}`, date: vehicle === 1 ? '2026-12-12' : '2026-12-13',
  type: 'service', title: `Service ${vehicle}`, vehicle_id: vehicle, vehicle_name: vehicle === 1 ? 'Alpha' : 'Bravo', amount: 50 }] } })
const monthCount = () => screen.getByText(translations.en.calendar.entriesThisMonth).nextElementSibling.textContent.trim()

async function openCalendar() {
  vi.setSystemTime(new Date(2026, 11, 20, 12))
  vehicleApi.getAll.mockResolvedValue(twoCars)
  render(<DateFormatProvider language="en"><MemoryRouter><Calendar /></MemoryRouter></DateFormatProvider>)
  await screen.findByRole('option', { name: 'Bravo' })
}
const choose = vehicle => fireEvent.change(screen.getByRole('combobox'), { target: { value: String(vehicle) } })

it('drops the previous vehicle when the next one fails, and Retry reads the current one', async () => {
  calendarApi.getEntries.mockImplementation(async (start, end, vehicle) => vehicle === '2' ? Promise.reject(new Error('503')) : entriesOf(Number(vehicle) || 1))
  await openCalendar()
  choose(1)
  await waitFor(() => expect(monthCount()).toBe('1'))

  choose(2)

  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.queryByText('Service 1')).toBeNull()
  calendarApi.getEntries.mockImplementation(async (start, end, vehicle) => entriesOf(Number(vehicle)))
  fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry }))
  await waitFor(() => expect(monthCount()).toBe('1'))
  expect(calendarApi.getEntries).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), '2')
})

it('ignores an answer for a vehicle that is no longer selected', async () => {
  const held = Promise.withResolvers()
  calendarApi.getEntries.mockImplementation((start, end, vehicle) => vehicle === '1' ? held.promise : Promise.resolve(vehicle === '2' ? entriesOf(2) : { data: { entries: [] } }))
  await openCalendar()

  choose(1)
  choose(2)
  await waitFor(() => expect(monthCount()).toBe('1'))
  held.resolve({ data: { entries: [...entriesOf(1).data.entries, ...entriesOf(1).data.entries, ...entriesOf(1).data.entries] } })
  await Promise.resolve()

  await waitFor(() => expect(monthCount()).toBe('1'))
  const dayWithEntry = screen.getAllByRole('button', { name: '12', exact: true }).find(button => button.classList.contains('bg-transparent'))
  expect(dayWithEntry.querySelector('.bg-amber-500, .bg-blue-500, .bg-green-500, .bg-purple-500')).toBeNull()
})


// FIX-259: the day view shows credits with their sign and each amount in its own currency.
it('shows a credit, a free entry and amounts in two currencies, and no price for an unknown one', async () => {
  vi.setSystemTime(new Date(2026, 11, 20, 12))
  calendarApi.getEntries.mockResolvedValue({ data: { entries: [
    { id: 'service-1', date: '2026-12-12', type: 'service', title: 'Pounds', cost: 50, currency: 'GBP' },
    { id: 'service-2', date: '2026-12-12', type: 'service', title: 'Refund', cost: -35, currency: 'GBP' },
    { id: 'service-3', date: '2026-12-12', type: 'service', title: 'Dollars', cost: 50, currency: 'USD' },
    { id: 'charging-4', date: '2026-12-12', type: 'charging', title: 'Free charge', cost: 0, currency: 'GBP' },
    { id: 'charging-5', date: '2026-12-12', type: 'charging', title: 'Unknown charge', cost: null, currency: 'GBP' },
  ] } })
  render(<DateFormatProvider language="en"><MemoryRouter><Calendar /></MemoryRouter></DateFormatProvider>)
  const day = (await screen.findAllByRole('button', { name: '12', exact: true })).find(button => button.classList.contains('bg-transparent'))
  fireEvent.click(day)

  const amountOf = title => screen.getByText(title).closest('div').parentElement.textContent
  expect(amountOf('Pounds')).toContain('£50.00')
  expect(amountOf('Refund')).toMatch(/-£35\.00|−£35\.00/)
  expect(amountOf('Dollars')).toMatch(/US\$50\.00|\$50\.00/)
  expect(amountOf('Dollars')).not.toContain('£')
  expect(amountOf('Free charge')).toContain('£0.00')
  expect(amountOf('Unknown charge')).not.toMatch(/\d+\.\d{2}/)
})
