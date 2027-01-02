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
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({
  t: (key, params = {}) => (key.split('.').reduce((v, k) => v?.[k], translations.en) || key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? `{${name}}`),
}) }))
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

// FIX-044: an edit sends back the title the reminder has, whatever its category.
const TITLED_CATEGORIES = ['inspection', 'service', 'insurance', 'oil_change', 'tire_rotation', 'road_tax', 'custom', 'maintenance']
async function openTitledReminder(category, title = 'Winter check') {
  reminderApi.get.mockResolvedValue({ data: { ...record, title, reminder_type: category, notify_days_before: 3 } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  await waitFor(() => expect(view.container.querySelector('[name="reminder_type"]').value).toBe(category))
  return view
}
const savedReminder = async () => {
  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledTimes(1))
  return reminderApi.update.mock.calls[0][1]
}

it.each(TITLED_CATEGORIES)('keeps the title of a %s reminder when only the lead time changes', async category => {
  const view = await openTitledReminder(category)
  expect(view.container.querySelector('#title').value).toBe('Winter check')
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Days before the due date' }), { target: { value: '7' } })

  fireEvent.submit(view.container.querySelector('form'))

  expect(await savedReminder()).toMatchObject({ title: 'Winter check', reminder_type: category, notify_days_before: 7 })
})

it('saves a title that was changed on purpose', async () => {
  const view = await openTitledReminder('inspection')
  fireEvent.change(view.container.querySelector('#title'), { target: { value: 'Spring check' } })

  fireEvent.submit(view.container.querySelector('form'))

  expect(await savedReminder()).toMatchObject({ title: 'Spring check', reminder_type: 'inspection' })
})

it('keeps a typed title when the category is changed, and renames one that was the category name', async () => {
  const typed = await openTitledReminder('oil_change')
  fireEvent.change(typed.container.querySelector('[name="reminder_type"]'), { target: { value: 'insurance' } })
  fireEvent.submit(typed.container.querySelector('form'))
  expect(await savedReminder()).toMatchObject({ title: 'Winter check', reminder_type: 'insurance' })
  cleanup()
  reminderApi.update.mockClear()

  const named = await openTitledReminder('oil_change', 'Oil Change')
  fireEvent.change(named.container.querySelector('[name="reminder_type"]'), { target: { value: 'insurance' } })
  fireEvent.submit(named.container.querySelector('form'))
  expect(await savedReminder()).toMatchObject({ title: 'Insurance Renewal', reminder_type: 'insurance' })
})

it('keeps a title saved in another language', async () => {
  const view = await openTitledReminder('service', translations.ro.reminderTypes.service)

  fireEvent.submit(view.container.querySelector('form'))

  expect((await savedReminder()).title).toBe(translations.ro.reminderTypes.service)
})

it('still names a new reminder after its category', async () => {
  const view = mount('/vehicles/1/reminder/add', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  expect(view.container.querySelector('#title')).toBeNull()
  fireEvent.change(view.container.querySelector('[name="reminder_type"]'), { target: { value: 'road_tax' } })
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })

  fireEvent.submit(view.container.querySelector('form'))

  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Road Tax', reminder_type: 'road_tax' }), {}))
})

// FIX-045: a schedule the selector cannot express stays as it is unless it is changed on purpose.
async function openScheduled(schedule) {
  reminderApi.get.mockResolvedValue({ data: { ...record, repeat_mileage: null, due_mileage: null, notify_days_before: 3, ...schedule } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  return view
}
const changeLeadAndSave = async view => {
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Days before the due date' }), { target: { value: '7' } })
  fireEvent.submit(view.container.querySelector('form'))
  return savedReminder()
}
const selectedSchedule = view => view.container.querySelector('#repeat_interval').selectedOptions[0].textContent

it.each([
  [{ recurring: true, frequency: 'daily', frequency_value: 1, repeat_interval: '' }, 'Every day'],
  [{ recurring: true, frequency: 'weekly', frequency_value: 2, repeat_interval: '' }, 'Every 2 weeks'],
])('shows %j as its own choice and leaves it alone on a lead-time edit', async (schedule, label) => {
  const view = await openScheduled(schedule)
  expect(selectedSchedule(view)).toBe(label)

  const sent = await changeLeadAndSave(view)

  expect(sent).not.toHaveProperty('repeat_interval')
  expect(sent.notify_days_before).toBe(7)
})

it('sends the standard monthly schedule back as it is', async () => {
  const view = await openScheduled({ recurring: true, frequency: 'monthly', frequency_value: 1, repeat_interval: '1_month' })
  expect(view.container.querySelectorAll('#repeat_interval option')).toHaveLength(7)

  expect((await changeLeadAndSave(view)).repeat_interval).toBe('1_month')
})

it('stops a daily schedule only when "Does not repeat" is chosen', async () => {
  const view = await openScheduled({ recurring: true, frequency: 'daily', frequency_value: 1, repeat_interval: '' })
  fireEvent.change(view.container.querySelector('#repeat_interval'), { target: { value: '' } })

  expect((await changeLeadAndSave(view)).repeat_interval).toBe('')
})

it('offers no extra choice for a reminder that does not repeat, and keeps it off', async () => {
  const view = await openScheduled({ recurring: false, frequency: null, frequency_value: null, repeat_interval: '' })
  expect(view.container.querySelectorAll('#repeat_interval option')).toHaveLength(7)

  expect((await changeLeadAndSave(view)).repeat_interval).toBe('')
})

it('lets a daily reminder with a mileage interval be saved', async () => {
  const view = await openScheduled({ recurring: true, frequency: 'daily', frequency_value: 1, repeat_interval: '', due_mileage: 15000, repeat_mileage: 5000 })

  const sent = await changeLeadAndSave(view)

  expect(sent).toMatchObject({ due_mileage: 15000, repeat_mileage: 5000 })
  expect(sent).not.toHaveProperty('repeat_interval')
})

// FIX-207: the repeat distance is read whole in both forms.
async function standaloneWithRepeatDistance(typed) {
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  fireEvent.click(view.container.querySelector('input[name="type"][value="service"]'))
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '2028-02-29' } })
  fireEvent.change(view.container.querySelector('[name="due_mileage"]'), { target: { value: '15000' } })
  fireEvent.change(view.container.querySelector('[name="repeat_interval"]'), { target: { value: 'weekly' } })
  fireEvent.change(view.container.querySelector('[name="repeat_mileage"]'), { target: { value: typed } })
  fireEvent.submit(view.container.querySelector('form'))
}
async function editWithRepeatDistance(typed) {
  const view = await openScheduled({ recurring: true, frequency: 'weekly', frequency_value: 1, repeat_interval: '1_week', due_mileage: 15000 })
  fireEvent.change(view.container.querySelector('[name="repeat_mileage"]'), { target: { value: typed } })
  fireEvent.submit(view.container.querySelector('form'))
}

it.each([['5e3', 5000], ['5000', 5000], ['', null]])('the standalone form sends a repeat distance typed as "%s" as %s', async (typed, sent) => {
  await standaloneWithRepeatDistance(typed)

  await waitFor(() => expect(reminderApi.create).toHaveBeenCalledTimes(1))
  expect(reminderApi.create.mock.calls[0][0].repeat_mileage).toBe(sent)
})

it.each([['5e3', 5000], ['5000', 5000], ['', null]])('the vehicle form sends a repeat distance typed as "%s" as %s', async (typed, sent) => {
  await editWithRepeatDistance(typed)

  expect((await savedReminder()).repeat_mileage).toBe(sent)
})

it('both forms refuse a repeat distance with a fraction', async () => {
  await standaloneWithRepeatDistance('4999.5')
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.validation.wholeNumber)
  expect(reminderApi.create).not.toHaveBeenCalled()
  cleanup()

  await editWithRepeatDistance('4999.5')
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.validation.wholeNumber)
  expect(reminderApi.update).not.toHaveBeenCalled()
})

// FIX-208: an ordinary reminder needs a date, and both forms say so instead of saving something else.
it('the vehicle form refuses a new reminder without a date', async () => {
  const view = mount('/vehicles/1/reminder/add', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  fireEvent.change(view.container.querySelector('[name="reminder_type"]'), { target: { value: 'road_tax' } })
  fireEvent.change(view.container.querySelector('[name="due_mileage"]'), { target: { value: '15000' } })

  fireEvent.submit(view.container.querySelector('form'))

  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.addReminder.dueDateRequired)
  expect(reminderApi.create).not.toHaveBeenCalled()
  expect(screen.getByText(translations.en.addReminder.dueHintDated)).toBeTruthy()
})

it('the vehicle form refuses an edit that empties the date of an ordinary reminder', async () => {
  const view = await openScheduled({ recurring: false, frequency: null, repeat_interval: '', due_mileage: 15000 })
  fireEvent.change(view.container.querySelector('[name="due_date"]'), { target: { value: '' } })

  fireEvent.submit(view.container.querySelector('form'))

  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.addReminder.dueDateRequired)
  expect(reminderApi.update).not.toHaveBeenCalled()
})

it('a reminder kept for a maintenance item may still go by mileage alone', async () => {
  reminderApi.get.mockResolvedValue({ data: { ...record, reminder_type: 'maintenance', maintenance_component: 'oil_change',
    due_date: null, due_mileage: 25000, repeat_interval: '', repeat_mileage: null } })
  const view = mount('/vehicles/1/reminder/add?edit=5', AddVehicleReminder)
  await screen.findByRole('spinbutton', { name: 'Days before the due date' })
  expect(screen.getByText(translations.en.addReminder.dueHint)).toBeTruthy()

  fireEvent.submit(view.container.querySelector('form'))

  await waitFor(() => expect(reminderApi.update).toHaveBeenCalledWith('5', expect.objectContaining({ due_date: null, due_mileage: 25000 }), {}))
})

it('the standalone form refuses a reminder without a date', async () => {
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  fireEvent.click(view.container.querySelector('input[name="type"][value="service"]'))
  fireEvent.change(view.container.querySelector('[name="due_mileage"]'), { target: { value: '15000' } })

  fireEvent.submit(view.container.querySelector('form'))

  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.reminders.dueDateRequired)
  expect(reminderApi.create).not.toHaveBeenCalled()
})

// FIX-209: the standalone form names the unit of the vehicle that is selected.
const labels = view => [view.container.querySelector('label[for="due_mileage"]').textContent.trim(),
  view.container.querySelector('label[for="repeat_mileage"]').textContent.trim()]

it.each([['miles', 'mi'], ['mi', 'mi'], ['km', 'km']])('labels distances of a %s vehicle in %s', async (stored, shown) => {
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 1, name: 'Car', distance_unit: stored }, { id: 2, name: 'Other', distance_unit: 'km' }] } })
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="1"]')).toBeTruthy())

  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })

  await waitFor(() => expect(labels(view)).toEqual([`Due at Mileage (${shown})`, `Every X ${shown}`]))
})

it('follows a change of vehicle and names no unit when there is none to name', async () => {
  vehicleApi.getAll.mockResolvedValue({ data: { vehicles: [{ id: 1, name: 'Miles car', distance_unit: 'miles' },
    { id: 2, name: 'Kilometre car', distance_unit: 'km' }, { id: 3, name: 'No unit yet', distance_unit: null }] } })
  const view = mount('/reminders/add', AddReminder)
  await waitFor(() => expect(view.container.querySelector('[name="vehicle_id"] option[value="3"]')).toBeTruthy())
  expect(labels(view)).toEqual(['Due at Mileage', 'Every X (distance)'])

  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '1' } })
  await waitFor(() => expect(labels(view)[0]).toBe('Due at Mileage (mi)'))
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '2' } })
  await waitFor(() => expect(labels(view)).toEqual(['Due at Mileage (km)', 'Every X km']))
  fireEvent.change(view.container.querySelector('[name="vehicle_id"]'), { target: { value: '3' } })
  await waitFor(() => expect(labels(view)).toEqual(['Due at Mileage', 'Every X (distance)']))
})

it('has the unit-aware labels in every language', () => {
  for (const language of ['en', 'es', 'ro']) {
    const text = translations[language].reminders
    expect([text.dueAtMileage, text.everyXKm].every(value => value.includes('{unit}') && !value.includes('km'))).toBe(true)
    expect([text.dueAtMileagePlain, text.everyXDistance, text.dueDateRequired].every(Boolean)).toBe(true)
  }
})
