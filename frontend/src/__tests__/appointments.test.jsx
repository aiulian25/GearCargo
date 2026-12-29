import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import VehicleAppointments from '../pages/vehicles/VehicleAppointments'
import { translations } from '../i18n/translations'
import { appointmentTime } from '../utils/appointmentTime'
import { isOfflineWrite } from '../utils/offlinePolicy'
import { mutationTarget } from '../utils/mutationProtocol'
import { vehicleApi, serviceApi, repairApi } from '../services/api'
const api = vi.hoisted(() => ({ list: vi.fn(), work: vi.fn(), create: vi.fn(), update: vi.fn(), action: vi.fn(), task: vi.fn() }))
const confirm = vi.hoisted(() => vi.fn(async () => true))
const vehicle = { id: 1, name: 'Visit car', archived: false }
const expense = { id: 9, vehicle_id: 1, title: 'Brake invoice', date: '2026-11-01', amount: 200, currency: 'GBP', type: 'service' }
vi.mock('../services/api', () => ({ appointmentApi: api, vehicleApi: { getHeader: vi.fn(async () => ({ data: vehicle })) }, serviceApi: { getByVehicle: vi.fn(async () => ({ data: { entries: [expense], pages: 1 } })) }, repairApi: { getByVehicle: vi.fn(async () => ({ data: { entries: [], pages: 0 } })) } }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { timezone: 'Europe/London' } }) }))
vi.mock('../contexts/LanguageContext', async () => {
  const { createCurrencyFormatter } = await import('../utils/currencyFormat')
  const formatCurrency = createCurrencyFormatter({ language: 'en', currency: 'USD' })
  return { useCurrency: () => ({ formatCurrency }), useTranslation: () => ({ language: 'en', t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key }) }
})
vi.mock('../components/ui/ConfirmDialog', () => ({ useConfirm: () => confirm }))
const sample = { id: 2, revision: 1, title: 'Annual check', status: 'requested', time_zone: 'Europe/London', start_at: '2027-06-15T08:30:00Z', end_at: '2027-06-15T16:00:00Z', start_local: '2027-06-15T09:30', end_local: '2027-06-15T17:00', prepare_minutes: 1440, tasks: [], expenses: [] }
function Query() { return <span data-testid="query">{useLocation().search}</span> }
function mount(search = '') { return render(<MemoryRouter initialEntries={['/vehicles/1/appointments' + search]}><Query /><Routes><Route path="/vehicles/:id/appointments" element={<VehicleAppointments />} /></Routes></MemoryRouter>) }
beforeEach(() => { vi.clearAllMocks(); api.list.mockResolvedValue({ data: { appointments: [sample] } }); api.work.mockResolvedValue({ data: { work: [{ title: 'Oil due', reminder_id: 7 }] } }) })
afterEach(cleanup)
it('closes the previous visit form and keeps an archived vehicle read-only on navigation', async () => {
  render(<MemoryRouter initialEntries={['/vehicles/1/appointments']}>
    <Link to="/vehicles/2/appointments">Switch vehicle</Link>
    <Routes><Route path="/vehicles/:id/appointments" element={<VehicleAppointments />} /></Routes>
  </MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Plan workshop visit' }))
  expect(screen.getByLabelText('Visit title')).toBeTruthy()
  vehicleApi.getHeader.mockResolvedValueOnce({ data: { id: 2, name: 'Archived car', archived: true } })
  fireEvent.click(screen.getByText('Switch vehicle'))
  await screen.findByText('Archived car')
  expect(vehicleApi.getHeader.mock.calls).toEqual([['1'], ['2']])
  expect(screen.queryByLabelText('Visit title')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Plan workshop visit' })).toBeNull()
})
it('creates a requested draft with a named timezone and selected due work', async () => {
  api.create.mockResolvedValue({ data: sample }); mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Plan workshop visit' }))
  for (const [label,value] of [['Visit title','Annual check'],['Proposed drop-off','2027-06-15T09:30'],['Proposed pick-up','2027-06-15T17:00']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: 'Oil due' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(api.create).toHaveBeenCalled())
  const [payload, options] = api.create.mock.calls[0]
  expect(payload).toMatchObject({ time_zone: 'Europe/London', start_local: '2027-06-15T09:30', start_fold: null, tasks: [{ title: 'Oil due', reminder_id: 7 }] })
  expect(payload.status).toBeUndefined(); expect(options.headers['Idempotency-Key']).toBeTruthy()
})
it('asks for explicit owner confirmation and sends the displayed revision', async () => {
  api.action.mockResolvedValue({ data: { ...sample, status: 'confirmed', revision: 2 } }); mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Mark confirmed' }))
  await waitFor(() => expect(api.action).toHaveBeenCalled())
  expect(confirm.mock.calls[0][0].message).toContain('does not contact the workshop')
  expect(api.action.mock.calls[0]).toMatchObject([2, 'confirm', { arranged_externally: true }, { headers: { 'If-Match': '"1"' } }])
})
it('completes only selected expenses and linked work', async () => {
  const record = { ...sample, status: 'confirmed', dropoff_at: '2026-11-01T09:00:00Z', tasks: [{ id: 3, title: 'Oil due', reminder_id: 7, done: false }, { id: 4, title: 'Later work', done: false }] }
  api.list.mockResolvedValue({ data: { appointments: [record] } }); api.action.mockResolvedValue({ data: { ...record, status: 'completed', expenses: [expense] } }); mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Complete visit' }))
  fireEvent.click(await screen.findByLabelText('Brake invoice · 2026-11-01 · £200.00'))
  fireEvent.click(screen.getByLabelText('Oil due'))
  fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }))
  await waitFor(() => expect(api.action).toHaveBeenCalled())
  expect(api.action.mock.calls[0][2]).toEqual({ entry_ids: [9], resolved_task_ids: [3], no_cost: false })
})
it('keeps user input when the server flags an ambiguous hour', async () => {
  api.update.mockRejectedValue({ response: { status: 400, data: { message_key: 'appointments.ambiguousTime' } } }); mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Proposed drop-off'), { target: { value: '2027-10-31T01:30' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  expect((await screen.findByRole('alert')).textContent).toContain('occurs twice')
  expect(screen.getByLabelText('Proposed drop-off').value).toBe('2027-10-31T01:30')
})
it('queues new drafts only and closes only after offline acknowledgment', async () => {
  api.create.mockRejectedValue({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } }); mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Plan workshop visit' }))
  for (const [label,value] of [['Visit title','Offline request'],['Proposed drop-off','2027-06-15T09:30'],['Proposed pick-up','2027-06-15T17:00']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(api.create).toHaveBeenCalled()); await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
  const origin = 'https://test.invalid'
  expect(isOfflineWrite(new URL('/api/appointments', origin), 'POST', origin)).toBe(true)
  expect(isOfflineWrite(new URL('/api/appointments/2/confirm', origin), 'POST', origin)).toBe(false)
  expect(mutationTarget(new URL('/api/appointments/2/complete', origin), 'POST', origin)).toEqual({ resource: 'appointments', id: '2' })
})
it('renders the appointment timezone independently of device timezone, with complete translations', () => {
  expect(appointmentTime('2027-06-15T08:30:00Z','Europe/London','en-GB')).toContain('09:30')
  expect(appointmentTime('2027-06-15T08:30:00Z','America/New_York','en-GB')).toContain('04:30')
  for (const lang of ['ro','es']) expect(Object.keys(translations[lang].appointments).sort()).toEqual(Object.keys(translations.en.appointments).sort())
})

it('distinguishes both occurrences of a repeated local hour in the visit display', () => {
  const earlier = appointmentTime('2027-10-31T00:30:00Z','Europe/London','en-GB')
  const later = appointmentTime('2027-10-31T01:30:00Z','Europe/London','en-GB')
  expect(earlier).toContain('01:30'); expect(later).toContain('01:30'); expect(earlier).not.toBe(later)
})

const task = { id: 6, vehicle_id: 1, revision: 441, workshop_version: 1, title: 'Align wheels', completed: false }
const dropped = { ...sample, status: 'confirmed', dropoff_at: '2026-11-01T09:00:00Z', tasks: [{ id: 3, todo_id: task.id, title: task.title, done: false }] }

it('plans one current open task outside the due feed and consumes the link once', async () => {
  api.task.mockResolvedValueOnce({ data: { ...task, due_date: null, estimate_amount: '55.00', description: 'Private note' } })
  api.create.mockResolvedValueOnce({ data: { ...sample, id: 3, title: task.title } })
  mount('?todo=6')
  const title = await screen.findByLabelText('Visit title')
  expect(document.activeElement).toBe(title)
  expect(title.value).toBe(task.title)
  expect(screen.getByLabelText('Task 1').value).toBe(task.title)
  expect(screen.getByLabelText('Prepared: Align wheels').disabled).toBe(true)
  expect(screen.queryByLabelText('Task 2')).toBeNull()
  expect(api.create).not.toHaveBeenCalled()
  expect(api.action).not.toHaveBeenCalled()
  expect(serviceApi.getByVehicle).not.toHaveBeenCalled()
  expect(repairApi.getByVehicle).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByTestId('query').textContent).toBe(''))
  for (const [label,value] of [['Proposed drop-off','2027-06-15T09:30'],['Proposed pick-up','2027-06-15T17:00']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByRole('heading', { name: task.title })
  expect(api.create.mock.calls[0][0].vehicle_id).toBe(1)
  expect(api.create.mock.calls[0][0].tasks).toEqual([{ todo_id: task.id, todo_revision: task.revision, title: task.title, done: false }])
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText(sample.title)
  expect(api.task).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('form')).toBeNull()
})
it('does not add an already linked task twice, even if also available in due work', async () => {
  api.task.mockResolvedValueOnce({ data: task })
  api.work.mockResolvedValueOnce({ data: { work: [{ todo_id: task.id, title: task.title }] } })
  mount('?todo=6')
  await screen.findByLabelText('Task 1')
  expect(screen.queryByRole('button', { name: task.title })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: task.title }))
  expect(screen.queryByRole('button', { name: task.title })).toBeNull()
  expect(screen.queryByLabelText('Task 2')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }))
  await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Plan workshop visit' }))
  expect(screen.getByLabelText('Visit title').value).toBe('')
})
it.each([{ vehicle_id: 3 }, { id: 9 }, { completed: true }, { workshop_version: undefined }, { revision: null }])(
  'rejects a stale, foreign or unsupported preselection %o', async patch => {
    api.task.mockResolvedValueOnce({ data: { ...task, ...patch } })
    mount('?todo=6')
    expect((await screen.findByRole('alert')).textContent).toBe(translations.en.appointments.taskUnavailable)
    expect(screen.queryByRole('form')).toBeNull()
    expect(api.create).not.toHaveBeenCalled()
  }
)
it.each(['?todo=6&todo=4', '?todo=1.5', '?todo=6&visit=2', '?todo=0', '?todo='])('ignores ambiguous or invalid task IDs %s', async query => {
  mount(query)
  await screen.findByRole('alert')
  expect(api.task).not.toHaveBeenCalled()
  expect(screen.queryByRole('form')).toBeNull()
})
it('leaves archive read-only when following a planning link', async () => {
  api.task.mockResolvedValueOnce({ data: task })
  vehicleApi.getHeader.mockResolvedValueOnce({ data: { ...vehicle, archived: true } })
  mount('?todo=6')
  await screen.findByText(translations.en.appointments.archived)
  expect(screen.queryByRole('form')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Plan workshop visit' })).toBeNull()
})
it('retries a failed task read without creating a blank draft', async () => {
  api.task.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ data: task })
  mount('?todo=6')
  await screen.findByRole('alert')
  expect(screen.queryByRole('form')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect((await screen.findByLabelText('Task 1')).value).toBe(task.title)
})
it('focuses the specific existing visit without opening a draft', async () => {
  api.list.mockResolvedValueOnce({ data: { appointments: [sample, { ...sample, id: 8, vehicle_id: 1, title: 'Inspection follow-up' }] } })
  mount('?visit=8')
  expect((await screen.findByText('Inspection follow-up')).closest('article')).toBe(document.activeElement)
  expect(screen.queryByRole('form')).toBeNull()
  expect(api.task).not.toHaveBeenCalled()
})
it('announces a missing visit instead of selecting another visit', async () => {
  mount('?visit=7')
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.appointments.visitUnavailable)
  expect(screen.queryByRole('form')).toBeNull()
})
it('loads expense pages only for completion, allows retry, and omits records linked to earlier visits', async () => {
  api.list.mockResolvedValueOnce({ data: { appointments: [dropped, { ...sample, id: 3, status: 'completed', expenses: [{ ...expense, entry_id: expense.id }] }] } })
  serviceApi.getByVehicle.mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ data: { pages: 2, entries: [expense] } })
    .mockResolvedValueOnce({ data: { pages: 2, entries: [{ ...expense, id: 11, title: 'Second invoice' }] } })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Complete visit' }))
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.appointments.expenseError)
  expect(screen.queryByLabelText('No expense to link for this visit')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  const item = await screen.findByLabelText(/Second invoice/)
  expect(screen.queryByLabelText(/Brake invoice/)).toBeNull()
  fireEvent.click(item)
  expect(screen.getByLabelText('No expense to link for this visit').disabled).toBe(true)
  fireEvent.click(item)
  fireEvent.click(screen.getByLabelText('No expense to link for this visit'))
  expect(item.disabled).toBe(true)
})
it('requires an explicit no-expense choice, resolving just the single task checked', async () => {
  api.list.mockResolvedValueOnce({ data: { appointments: [dropped] } })
  api.action.mockResolvedValueOnce({ data: { ...dropped, status: 'completed' } })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Complete visit' }))
  const work = await screen.findByLabelText(task.title)
  expect(work.checked).toBe(false)
  fireEvent.click(work)
  const submit = screen.getByRole('button', { name: 'Complete visit' })
  expect(submit.disabled).toBe(true)
  fireEvent.click(screen.getByLabelText('No expense to link for this visit'))
  fireEvent.click(submit)
  await waitFor(() => expect(api.action).toHaveBeenCalledTimes(1))
  expect(api.action.mock.calls[0][2]).toEqual({ entry_ids: [], resolved_task_ids: [3], no_cost: true })
})
it('keeps the selected revision on offline handoff and waits for the queue acknowledgement', async () => {
  let rejectCreate
  api.task.mockResolvedValueOnce({ data: task })
  api.create.mockImplementationOnce(() => new Promise((_, reject) => { rejectCreate = reject }))
  mount('?todo=6')
  await screen.findByLabelText('Task 1')
  for (const [label,value] of [['Proposed drop-off','2027-06-15T09:30'],['Proposed pick-up','2027-06-15T17:00']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
  const [payload, options] = api.create.mock.calls[0]
  expect(payload.tasks).toEqual([{ todo_id: 6, todo_revision: 441, title: task.title, done: false }])
  expect(options.headers['Idempotency-Key']).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true)
  rejectCreate({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } })
  await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
  expect(api.action).not.toHaveBeenCalled()
})
it('ignores a late task read after navigating to another task on the same vehicle', async () => {
  let resolveFirst
  api.task.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    .mockResolvedValueOnce({ data: { ...task, id: 7, title: 'New selection' } })
  render(<MemoryRouter initialEntries={['/vehicles/1/appointments?todo=6']}>
    <Link to="/vehicles/1/appointments?todo=7">Another task</Link>
    <Routes><Route path="/vehicles/:id/appointments" element={<VehicleAppointments />} /></Routes>
  </MemoryRouter>)
  fireEvent.click(screen.getByText('Another task'))
  expect((await screen.findByLabelText('Task 1')).value).toBe('New selection')
  resolveFirst({ data: task })
  await waitFor(() => expect(screen.getByLabelText('Visit title').value).toBe('New selection'))
  expect(api.task.mock.calls).toEqual([[6], [7]])
})
it('keeps unselected work available for a later visit while removing completed work from the picker', async () => {
  const tasks = [...dropped.tasks, { id: 4, todo_id: 7, title: 'Later work', done: false }]
  api.work.mockResolvedValueOnce({ data: { work: tasks.map(({ todo_id, title }) => ({ todo_id, title })) } })
  api.list.mockResolvedValueOnce({ data: { appointments: [{ ...dropped, tasks }] } })
  api.action.mockResolvedValueOnce({ data: { ...dropped, status: 'completed', tasks: [{ ...tasks[0], done: true }, tasks[1]] } })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Complete visit' }))
  fireEvent.click(await screen.findByLabelText('No expense to link for this visit'))
  fireEvent.click(screen.getByLabelText(task.title))
  fireEvent.click(screen.getByRole('button', { name: 'Complete visit' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Plan workshop visit' }))
  expect(api.action.mock.calls[0][2].resolved_task_ids).toEqual([3])
  expect(screen.getByRole('button', { name: 'Later work' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: task.title })).toBeNull()
})

it('shows a missing task explicitly without opening the request form', async () => {
  api.task.mockRejectedValueOnce({ response: { status: 404 } })
  mount('?todo=6')
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.appointments.taskUnavailable)
  expect(screen.queryByRole('form')).toBeNull()
})

it('keeps a failed expense read distinct from a valid zero amount', async () => {
  api.list.mockResolvedValueOnce({ data: { appointments: [dropped] } })
  serviceApi.getByVehicle.mockResolvedValueOnce({ data: { pages: 1, entries: [{ ...expense, amount: null }] } })
    .mockResolvedValueOnce({ data: { pages: 1, entries: [{ ...expense, amount: 0 }] } })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Complete visit' }))
  expect((await screen.findByRole('alert')).textContent).toBe(translations.en.appointments.expenseError)
  expect(screen.queryByRole('form')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect((await screen.findByLabelText(/Brake invoice.*£0.00/)).checked).toBe(false)
})
