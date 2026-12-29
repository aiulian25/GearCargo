import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import AddVehicleReminder from '../pages/vehicles/AddVehicleReminder'
import AddReminder from '../pages/reminders/AddReminder'
import Reminders from '../pages/reminders/Reminders'
import { reminderApi, vehicleApi } from '../services/api'
import { translations } from '../i18n/translations'

const state = vi.hoisted(() => ({ mutation: { capture: vi.fn(), options: () => ({}) } }))
vi.mock('../services/api', () => ({
  reminderApi: { get: vi.fn(), getAll: vi.fn(), getStats: vi.fn(), create: vi.fn(), update: vi.fn(), complete: vi.fn() },
  vehicleApi: { getHeader: vi.fn(), getAll: vi.fn() }, attachmentApi: { upload: vi.fn() },
}))
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key }) }))
vi.mock('../hooks/useMutationIntent', () => ({ useMutationIntent: () => state.mutation }))
vi.mock('../hooks/useUnsavedChanges', () => ({ useUnsavedChanges: () => () => true }))
vi.mock('../components/ReceiptUpload', () => ({ default: () => null }))

const record = { id: 5, revision: 1, title: 'Oil', reminder_type: 'custom', due_date: '2028-02-29',
  due_mileage: 0, repeat_interval: '1_month', repeat_mileage: 5000,
  notify_days_before: 0, notify_push: false, notify_email: false, vehicle_id: 1, vehicle_distance_unit: 'miles' }
function mount(path, Component) {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/vehicles/:id/reminder/add" element={<Component />} />
    <Route path="/reminders/add" element={<Component />} />
    <Route path="/reminders" element={<Component />} />
    <Route path="/vehicles/:id" element={<p>Saved reminder</p>} />
  </Routes></MemoryRouter>)
}
afterEach(() => { cleanup(); vi.restoreAllMocks() })
beforeEach(() => {
  vi.clearAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Miles car', distance_unit: 'miles' } })
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 1, name: 'Miles car', distance_unit: 'miles' }] } })
  reminderApi.get.mockResolvedValue({ data: record })
  reminderApi.update.mockResolvedValue({ data: { reminder: record } })
  reminderApi.create.mockResolvedValue({ data: { reminder: record } })
  reminderApi.getAll.mockResolvedValue({ data: { reminders: [record] } })
  reminderApi.getStats.mockResolvedValue({ data: { total: 1, upcoming: 1, overdue: 0, completed: 0 } })
})

it('loads and saves explicit zero lead, disabled channels and mileage recurrence without losing zero mileage', async () => {
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  const lead = await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  expect(lead.value).toBe('0')
  expect(screen.getByRole('checkbox', { name: 'Push notification' }).checked).toBe(false)
  expect(screen.getByRole('checkbox', { name: 'Email notification' }).checked).toBe(false)
  expect(view.container.querySelector('[name="repeat_mileage"]').value).toBe('5000')
  fireEvent.change(lead, { target: { value: '3' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Email notification' }))
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledWith('5', expect.objectContaining({
    due_mileage: 0, repeat_mileage: 5000, repeat_interval: '1_month', notify_days_before: 3, notify_push: false, notify_email: true,
  }), {}))
  expect(vehicleApi.getHeader).toHaveBeenCalledTimes(1)
})

it('explains the required calendar interval before accepting mileage recurrence', async () => {
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  fireEvent.change(view.container.querySelector('[name="repeat_interval"]'), { target: { value: '' } })
  fireEvent.change(view.container.querySelector('[name="repeat_mileage"]'), { target: { value: '5000' } })
  fireEvent.submit(view.container.querySelector('form'))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', translations.en.reminderDelivery.intervalRequired)
  expect(reminderApi.update).not.toHaveBeenCalled()
})

it('the standalone creation form sends its selected lead time and channels', async () => {
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  fireEvent.change(view.container.querySelector('[name="title"]'), { target: { value: 'Oil' } })
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Days before the due date' }), { target: { value: '14' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Push notification' }))
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledWith(expect.objectContaining({
    vehicle_id: 1, notify_days_before: 14, notify_push: false, notify_email: true,
  }), {}))
})

it('asks for an explicit next threshold when completing a legacy mileage reminder', async () => {
  reminderApi.complete.mockRejectedValueOnce({ response: { data: { code: 'MILEAGE_RECURRENCE_REQUIRED', minimum_next_mileage: 12001 } } })
    .mockResolvedValueOnce({ data: { reminder: { ...record, completed: true } } })
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue('17000')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mount('/reminders', Reminders)
  fireEvent.click(await screen.findByTitle(translations.en.reminders.markComplete))
  await waitFor(() => expect(reminderApi.complete).toHaveBeenCalledTimes(2))
  expect(prompt).toHaveBeenCalledWith(expect.stringContaining('(miles), at least 12001'))
  expect(reminderApi.complete).toHaveBeenLastCalledWith(5, { next_due_mileage: 17000 }, expect.any(Object))
})

it('keeps notification and recurrence explanations available in every supported language', () => {
  for (const lang of ['ro', 'es']) expect(Object.keys(translations[lang].reminderDelivery).sort()).toEqual(Object.keys(translations.en.reminderDelivery).sort())
})

it('sends an explicit next threshold at the top level while retaining the old mileage argument contract', async () => {
  const { default: api, reminderApi: transport } = await vi.importActual('../services/api')
  const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} })
  const options = { headers: { 'If-Match': '1' } }
  await transport.complete(5, { next_due_mileage: 17000 }, options)
  expect(post).toHaveBeenLastCalledWith('/reminders/5/complete', { next_due_mileage: 17000 }, options)
  await transport.complete(5, 12000, options)
  expect(post).toHaveBeenLastCalledWith('/reminders/5/complete', { mileage: 12000 }, options)
})

it('lists mileage-only reminders with no invented date', async () => {
  reminderApi.getAll.mockResolvedValue({ data: { reminders: [{ ...record, due_date: null, due_mileage: 45000 }] } })
  mount('/reminders', Reminders)
  const row = await screen.findByRole('link', { name: /Oil/ })
  expect(row.textContent).toContain('45,000 miles')
  expect(row.textContent).not.toContain('Invalid')
})

it('preserves the title, mileage-only trigger and channels on a maintenance reminder edit', async () => {
  reminderApi.get.mockResolvedValue({ data: { ...record, reminder_type: 'maintenance',
    maintenance_component: 'oil_change', due_date: null, due_mileage: 25000, repeat_interval: '', repeat_mileage: null } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  expect(view.container.querySelector('#title')?.value).toBe('Oil')
  fireEvent.change(view.container.querySelector('#title'), { target: { value: 'Special oil' } })
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledWith('5', expect.objectContaining({
    title: 'Special oil', reminder_type: 'maintenance', due_date: null, due_mileage: 25000,
    notify_days_before: 0, notify_push: false, notify_email: false,
  }), {}))
})

// FIX-009: the category chosen in the main form is what gets stored, shown and offered on edit.
const CATEGORIES = [
  ['service', 'build', 'Scheduled Service'], ['oil_change', 'oil_barrel', 'Oil Change'], ['insurance', 'shield', 'Insurance Renewal'],
  ['road_tax', 'receipt_long', 'Road Tax'], ['inspection', 'fact_check', 'Vehicle Inspection'],
  ['tire_rotation', 'tire_repair', 'Tire Rotation'], ['custom', 'notifications', 'Reminder'],
]

it.each(CATEGORIES)('the standalone form saves %s as the category, apart from the title', async (category, _icon, offeredTitle) => {
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  fireEvent.click(view.container.querySelector(`input[name="type"][value="${category}"]`))
  // A custom reminder has no offered title: the form asks for one.
  if (category === 'custom') fireEvent.change(view.container.querySelector('[name="title"]'), { target: { value: offeredTitle } })
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledTimes(1))
  const payload = reminderApi.create.mock.calls[0][0]
  expect(payload.reminder_type).toBe(category)
  expect(payload).not.toHaveProperty('type')
  expect(payload.title).toBe(offeredTitle)
})

it('keeps the chosen category when the title is typed by hand', async () => {
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  fireEvent.change(view.container.querySelector('[name="title"]'), { target: { value: 'Winter check' } })
  fireEvent.click(view.container.querySelector('input[name="type"][value="inspection"]'))
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Winter check', reminder_type: 'inspection' }), {}))
})

it.each(CATEGORIES)('the list shows the %s icon from the stored category, whatever the title says', async (category, icon) => {
  reminderApi.getAll.mockResolvedValue({ data: { reminders: [{ ...record, title: 'Unrelated title', reminder_type: category }] } })
  const view = mount('/reminders', Reminders)
  await screen.findByText('Unrelated title')
  expect([...view.container.querySelectorAll('.material-icons-outlined')].map(node => node.textContent)).toContain(icon)
})

it.each(CATEGORIES.filter(([category]) => category !== 'custom'))('the vehicle edit form opens a %s reminder on that category and saves it back', async category => {
  reminderApi.get.mockResolvedValue({ data: { ...record, reminder_type: category } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  await waitFor(() => expect(view.container.querySelector('[name="reminder_type"]').value).toBe(category))
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledWith('5', expect.objectContaining({ reminder_type: category }), {}))
})

it('does not offer inspection in the vehicle form for a reminder that never had it', async () => {
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  expect(view.container.querySelector('[name="reminder_type"] option[value="inspection"]')).toBeNull()
})

// FIX-016: the calendar subscription choice is made on the reminder.
it('the standalone form leaves a reminder out of the calendar subscription unless it is ticked', async () => {
  const fill = async () => {
    const view = mount('/reminders/add', AddReminder)
    await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
    fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
    fireEvent.change(view.container.querySelector('[name="title"]'), { target: { value: 'Oil' } })
    fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })
    return view
  }
  let view = await fill()
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledWith(expect.objectContaining({ calendar_sync: false }), {}))
  cleanup()
  reminderApi.create.mockClear()
  view = await fill()
  fireEvent.click(screen.getByRole('checkbox', { name: translations.en.reminderDelivery.calendar }))
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledWith(expect.objectContaining({ calendar_sync: true }), {}))
})

it('the vehicle form shows the stored subscription choice and saves a change to it', async () => {
  reminderApi.get.mockResolvedValue({ data: { ...record, calendar_sync: true } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  const choice = screen.getByRole('checkbox', { name: translations.en.reminderDelivery.calendar })
  await waitFor(() => expect(choice.checked).toBe(true))
  fireEvent.click(choice)
  fireEvent.submit(view.container.querySelector('form'))
  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledWith('5', expect.objectContaining({ calendar_sync: false }), {}))
})
