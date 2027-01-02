import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import VehicleExpenses from '../pages/vehicles/VehicleExpenses'
import VehicleTimeline from '../pages/vehicles/VehicleTimeline'
import { translations } from '../i18n/translations'
import api, { vehicleApi, fuelApi } from '../services/api'
import { chargingApi } from '../services/chargingApi'
import { supportsChargingQueue } from '../utils/chargingQueue'
import { ConfirmProvider } from '../components/ui/ConfirmDialog'
import useExpenseNavigation from '../hooks/useExpenseNavigation'

vi.mock('../services/api', () => {
  const list = () => ({ delete: vi.fn().mockResolvedValue({ data: {} }), getAll: vi.fn().mockResolvedValue({ data: { entries: [], policies: [], reminders: [], todos: [] } }), getByVehicle: vi.fn().mockResolvedValue({ data: { entries: [], policies: [], reminders: [], todos: [] } }) })
  return { default: { get: vi.fn() }, vehicleApi: { getHeader: vi.fn(), getTimeline: vi.fn(), getExpenseSummary: vi.fn(), getExpenseRecords: vi.fn() },
    fuelApi: list(), serviceApi: list(), repairApi: list(), taxApi: list(), reminderApi: list(), insuranceApi: list(), consumableApi: list(),
    parkingApi: { ...list(), getFines: vi.fn().mockResolvedValue({ data: { fines: [] } }) } }
})
vi.mock('../contexts/LanguageContext', async () => {
  const { createCurrencyFormatter } = await import('../utils/currencyFormat')
  const formatCurrency = createCurrencyFormatter({ language: 'en', currency: 'USD' })
  return { useTranslation: () => ({ t: key => key.split('.').reduce((v, k) => v?.[k], translations.en) || key }),
    useCurrency: () => ({ formatCurrency }) }
})
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { currency: 'GBP', volume_unit: 'liters' } }) }))
vi.mock('../components/ui/AttachmentViewer', () => ({ default: () => null }))
vi.mock('../components/vehicles/CurrencyReviewPrompt', () => ({ default: () => null }))
vi.mock('../services/chargingApi', () => ({ chargingApi: { delete: vi.fn(), getDefaults: vi.fn() } }))
vi.mock('../utils/chargingQueue', () => ({ supportsChargingQueue: vi.fn() }))
const year = new Date().getFullYear()
const summary = { display_currency: 'GBP', as_of: `${year}-12-31`, converted: true,
  totals: { fuel: 450, service: 0, repair: 0, tax: 0, parking: 0, consumable: 0, insurance: 0, grand_total: 450 },
  monthly: [{ month: `${year}-01`, total: 450, breakdown: { fuel: 450 } }], available_years: [year, 2020] }
const pageData = page => ({ category: 'fuel', records: Array.from({ length: page === 3 ? 5 : 20 }, (_, i) => ({
  id: (page - 1) * 20 + i + 1, revision: 1, date: `${year}-01-01`, total_price: 10, currency: 'GBP',
  station: `Station ${(page - 1) * 20 + i + 1}`, attachments: [],
})), current_page: page, pages: 3, total: 45, per_page: 20, display_currency: 'GBP', page_total: 200, converted: true })
function Location() {
  const location = useLocation(), navigate = useNavigate()
  return <><output data-testid="location">{location.pathname}{location.search}</output><button onClick={() => navigate(-1)}>Browser back</button></>
}
function Edit() {
  const navigate = useExpenseNavigation('1')
  return <button onClick={() => navigate('/vehicles/1')}>Save edit</button>
}
function renderPage(url = `/vehicles/1/expenses?year=${year}&tab=fuel`) {
  return render(<MemoryRouter initialEntries={[url]}><Location /><Routes>
    <Route path="/vehicles/:id/expenses" element={<ConfirmProvider><VehicleExpenses /></ConfirmProvider>} />
    <Route path="/vehicles/:id/fuel/add" element={<Edit />} />
    <Route path="/vehicles/:id/timeline" element={<VehicleTimeline />} />
    <Route path="/vehicles/:id/charging/:entryId/edit" element={<Edit />} />
    <Route path="/vehicles/:id" element={<p>Vehicle home</p>} />
  </Routes></MemoryRouter>)
}
afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, name: 'Long history', distance_unit: 'km' } })
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: summary })
  vehicleApi.getExpenseRecords.mockImplementation((_id, filters) => Promise.resolve({ data: pageData(filters.page || 1) }))
  api.get.mockImplementation(url => Promise.resolve({ data: url.includes('expenses-summary') ? summary : { entries: [], todos: [], fines: [] } }))
  fuelApi.getByVehicle.mockResolvedValue({ data: { ...pageData(1), entries: pageData(1).records } })
})
it('lets the owner reach records beyond the first page without refetching whole-history totals', async () => {
  renderPage()
  expect(await screen.findByText('Station 20')).toBeTruthy()
  const next = screen.getByRole('button', { name: 'Next page' })
  fireEvent.click(next)
  expect(await screen.findByText('Station 21')).toBeTruthy()
  expect(screen.queryByText('Station 1')).toBeNull()
  expect(vehicleApi.getExpenseRecords).toHaveBeenLastCalledWith('1', expect.objectContaining({ category: 'fuel', year, page: 2 }))
  expect(vehicleApi.getExpenseSummary).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('location').textContent).toContain('page=2')
  expect(screen.getByText(`${translations.en.expensePages.periodTotal}: £450.00`)).toBeTruthy()
  expect(vehicleApi.getHeader).toHaveBeenCalledTimes(1)
  expect(vehicleApi.getExpenseRecords).toHaveBeenCalledTimes(2)
  expect(fuelApi.getByVehicle).not.toHaveBeenCalled()
})

it('shows one rate label for matching totals and updates it when a page has missing conversions', async () => {
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: { ...summary, rate_status: 'fallback' } })
  vehicleApi.getExpenseRecords.mockResolvedValueOnce({ data: { ...pageData(1), rate_status: 'fallback' } })
    .mockResolvedValueOnce({ data: { ...pageData(2), rate_status: 'missing', converted: false } })
  renderPage()
  await screen.findByText('Station 20')
  expect(screen.getAllByText(translations.en.financial.fallbackRates)).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByText('Station 21')
  expect(screen.getByText(translations.en.financial.fallbackRates)).toBeTruthy()
  expect(screen.getByText(translations.en.financial.partial)).toBeTruthy()
})

it('keeps month, year and tab in navigation and restores the exact page after editing', async () => {
  const url = '/vehicles/1/expenses?year=2020&month=1&tab=fuel&page=2'
  renderPage(url)
  expect(await screen.findByText('Station 21')).toBeTruthy()
  expect(vehicleApi.getExpenseRecords).toHaveBeenLastCalledWith('1', expect.objectContaining({ year: 2020, month: 1, category: 'fuel', page: 2 }))
  fireEvent.click(screen.getAllByTitle('Edit')[0])
  fireEvent.click(await screen.findByRole('button', { name: 'Save edit' }))
  expect(await screen.findByText('Station 21')).toBeTruthy()
  expect(screen.getByTestId('location').textContent).toBe(url)
  fireEvent.click(screen.getByRole('button', { name: 'February 2020: £0.00' }))
  await waitFor(() => expect(vehicleApi.getExpenseRecords).toHaveBeenLastCalledWith('1', expect.objectContaining({ year: 2020, month: 2, page: 1 })))
  fireEvent.click(screen.getByRole('button', { name: 'Browser back' }))
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(url))
  expect(await screen.findByText('Station 21')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Service' }))
  await waitFor(() => expect(vehicleApi.getExpenseRecords).toHaveBeenLastCalledWith('1', expect.objectContaining({ year: 2020, month: 1, category: 'service', page: 1 })))
})

it('exposes older years even when the current detail category has no records', async () => {
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: { ...pageData(1), records: [], total: 0, pages: 0 } })
  renderPage()
  const option = await screen.findByRole('option', { name: '2020' })
  fireEvent.change(option.parentElement, { target: { value: '2020' } })
  await waitFor(() => expect(vehicleApi.getExpenseSummary).toHaveBeenLastCalledWith('1', { year: 2020 }))
  expect(vehicleApi.getExpenseRecords).toHaveBeenLastCalledWith('1', expect.objectContaining({ year: 2020, month: null, page: 1 }))
})

it('keeps totals visible when details fail, and offers a retry instead of a false empty result', async () => {
  vehicleApi.getExpenseRecords.mockRejectedValueOnce(new Error('offline'))
  renderPage()
  expect(await screen.findByText(translations.en.expensePages.loadFailed)).toBeTruthy()
  expect(screen.queryByText(translations.en.expenses.noEntries)).toBeNull()
  expect(screen.getAllByText('£450.00').length).toBeGreaterThan(0)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Station 20')).toBeTruthy()
})

it('ignores a late detail response after filters change', async () => {
  let finishOldPage
  vehicleApi.getExpenseRecords.mockImplementationOnce(() => new Promise(resolve => { finishOldPage = resolve }))
  renderPage()
  fireEvent.click(await screen.findByRole('button', { name: 'Service' }))
  await waitFor(() => expect(vehicleApi.getExpenseRecords).toHaveBeenCalledTimes(2))
  await act(async () => finishOldPage({ data: pageData(1) }))
  expect(screen.queryByText('Station 1')).toBeNull()
  expect(screen.getByTestId('location').textContent).toContain('tab=service')
})

it('recovers an out-of-range page without walking every prior page', async () => {
  vehicleApi.getExpenseRecords.mockImplementation((_id, filters) => Promise.resolve({ data: filters.page === 999
    ? { ...pageData(3), records: [] } : pageData(filters.page) }))
  renderPage(`/vehicles/1/expenses?year=${year}&page=999`)
  expect(await screen.findByText('Station 41')).toBeTruthy()
  expect(vehicleApi.getExpenseRecords).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('location').textContent).toContain('page=3')
})

it('reloads totals and recovers to the last remaining page after deleting its final row', async () => {
  vehicleApi.getExpenseRecords.mockImplementation((_id, filters) => Promise.resolve({ data: filters.page === 3
    ? { ...pageData(3), records: pageData(3).records.slice(0, 1), total: 41 } : pageData(filters.page) }))
  renderPage(`/vehicles/1/expenses?year=${year}&page=3`)
  await screen.findByText('Station 41')
  vehicleApi.getExpenseRecords.mockImplementation((_id, filters) => Promise.resolve({ data: {
    ...pageData(filters.page), records: filters.page > 2 ? [] : pageData(filters.page).records, total: 40, pages: 2,
  } }))
  fireEvent.click(screen.getAllByTitle('Delete')[0])
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  expect(await screen.findByText('Station 21')).toBeTruthy()
  expect(screen.getByTestId('location').textContent).toContain('page=2')
  expect(vehicleApi.getExpenseSummary).toHaveBeenCalledTimes(2)
})

it('fetches outstanding fines only on the parking tab and reports failures separately', async () => {
  renderPage()
  await screen.findByText('Station 20')
  expect(vehicleApi.getExpenseRecords).toHaveBeenCalledTimes(1)
  vehicleApi.getExpenseRecords.mockImplementation((_id, filters) => filters.scope === 'outstanding'
    ? Promise.reject(new Error('offline')) : Promise.resolve({ data: { ...pageData(1), records: [], total: 0, pages: 0 } }))
  fireEvent.click(screen.getByRole('button', { name: 'Parking' }))
  expect(await screen.findByText(translations.en.expensePages.finesFailed)).toBeTruthy()
  expect(vehicleApi.getExpenseRecords).toHaveBeenCalledTimes(3)
})

it('says next to the odometer why a fuel row has no consumption figure', async () => {
  const [measured, typo] = pageData(1).records
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: { ...pageData(1), records: [
    { ...measured, odometer: 51000, measurement_status: 'measured' },
    { ...typo, odometer: 5100, measurement_status: 'odometer_regression' },
  ] } })
  renderPage()
  const reason = await screen.findByText(translations.en.fuel.measurementStatus.odometer_regression)
  expect(reason.closest('td').textContent).toContain((5100).toLocaleString())
  expect(screen.getByText(`${(51000).toLocaleString()} km`).closest('td').textContent).toBe(`${(51000).toLocaleString()} km`)
})

it('rejects edit-return state pointing at another vehicle', async () => {
  renderPage({ pathname: '/vehicles/1/fuel/add', state: { expenseReturnTo: '/vehicles/2/expenses?year=2020' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save edit' }))
  expect(await screen.findByText('Vehicle home')).toBeTruthy()
})

it('provides the new pagination and error messages in every supported language', () => {
  for (const lang of ['ro', 'es']) expect(Object.keys(translations[lang].expensePages).sort()).toEqual(Object.keys(translations.en.expensePages).sort())
})

it('shows task estimates and due reminders independently from actual expenses', async () => {
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: { ...pageData(1), category: 'todo', total: 1, pages: 1,
    page_total: null, records: [{ id: 7, title: 'Check brakes', estimate_amount: '123.45', estimate_currency: 'EUR',
      priority: 'high', due_date: '2027-02-01', completed: false, reminder_enabled: true }] } })
  renderPage(`/vehicles/1/expenses?year=${year}&tab=todo`)
  const row = (await screen.findByText('Check brakes')).closest('tr')
  expect(row.querySelector('[data-task-estimate]').textContent).toContain('123.45 EUR')
  expect(row.querySelector('[data-task-reminder]').textContent).toBe(translations.en.taskOptions.reminderPending)
  expect(screen.getAllByText('£450.00').length).toBeGreaterThan(0)
  expect(screen.queryByText('£573.45')).toBeNull()
})

it('keeps paid, free, and unpriced charging distinct and returns from edit to a filtered page', async () => {
  const entry = { revision: 15, date: year + '-01-02', cost_basis: 'billed', currency: 'GBP', energy_kwh: '20.125',
    location_type: 'public', energy_basis: 'metered', site_name: 'Test charger' }
  const records = [
    { ...entry, id: 1, cost: '6.20', currency: 'EUR', period_amount: 4.96 },
    { ...entry, id: 2, cost: '0.00', period_amount: 0 },
    { ...entry, id: 3, cost: null, cost_basis: 'unknown', period_amount: null },
  ]
  vehicleApi.getExpenseSummary.mockResolvedValue({ data: { ...summary, entry_counts: { charging: 4 },
    totals: { charging: 24.96 }, unpriced_count: 1,
    monthly: [{ month: year + '-01', total: 14.96, breakdown: { charging: 14.96 }, unpriced_count: 1 }] } })
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: { ...pageData(1), category: 'charging',
    records, total: 4, page_total: 4.96, unpriced_count: 1 } })
  renderPage('/vehicles/1/expenses?tab=charging&month=1')
  const list = await screen.findByRole('list', { name: 'Charging' })
  expect(list.textContent).toContain('20.125 kWh Metered · Billed')
  for (const text of ['€6.20', '£4.96', '£0.00', 'Cost unknown']) expect(list.textContent).toContain(text)
  const edit = within(list).getAllByRole('link', { name: 'Edit' })
  expect(edit).toHaveLength(records.length)
  expect(edit[0].getAttribute('href')).toBe('/vehicles/1/charging/1/edit')
  expect(screen.getByText(translations.en.financial.unpricedCharges)).toBeTruthy()
  expect(screen.queryByText(translations.en.financial.partial)).toBeNull()
  expect(screen.getByText(/Selected category, all pages: £14.96/)).toBeTruthy()
  expect(vehicleApi.getExpenseRecords).toHaveBeenCalledWith('1', expect.objectContaining({ category: 'charging', month: 1 }))
  fireEvent.click(edit[0])
  fireEvent.click(await screen.findByRole('button', { name: 'Save edit' }))
  await screen.findByRole('list', { name: 'Charging' })
  expect(screen.getByTestId('location').textContent).toBe('/vehicles/1/expenses?tab=charging&month=1')
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
})

const charge = {
  id: 44, revision: 4321, date: year + '-01-02', cost_basis: 'billed', currency: 'GBP',
  cost: '4.75', energy_kwh: '12.5', energy_basis: 'metered', location_type: 'unknown',
  attachments: [{ id: 22, filename: 'invoice.jpg' }],
}
const chargePage = records => ({ data: { ...pageData(1), category: 'charging', records, total: records.length, pages: 1 } })

it.each(['electric', 'hybrid', 'plugin_hybrid'])('offers a first charge for a %s vehicle without prefetching a tariff', async fuel_type => {
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, fuel_type } })
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([]))
  renderPage()
  fireEvent.click(await screen.findByRole('button', { name: 'Charging' }))
  const add = await screen.findByRole('link', { name: translations.en.chargingForm.add })
  expect(add.getAttribute('href')).toBe('/vehicles/1/fuel/add?energy=charging')
  expect(chargingApi.getDefaults).not.toHaveBeenCalled()
  fireEvent.click(add)
  fireEvent.click(await screen.findByRole('button', { name: 'Save edit' }))
  expect(screen.getByTestId('location').textContent).toContain('tab=charging')
})

it.each([false, true])('keeps charging documents unless requested and retries the same deletion (remove %s)', async remove => {
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([charge]))
  chargingApi.delete.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ data: {} })
  renderPage('/vehicles/1/expenses?tab=charging')
  const list = await screen.findByRole('list', { name: 'Charging' })
  expect(list.textContent).toContain(translations.en.financial.unknown)
  expect(within(list).getByTitle('1 Attachment')).toBeTruthy()
  const open = async () => {
    fireEvent.click(within(list).getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    const choice = dialog.getByRole('checkbox', { name: translations.en.expenseDocuments.deleteOne })
    expect(choice.checked).toBe(false)
    if (remove) fireEvent.click(choice)
    return dialog
  }
  const cancel = (await open()).getByRole('button', { name: 'Cancel' })
  expect(document.activeElement).toBe(cancel)
  fireEvent.click(cancel)
  expect(chargingApi.delete).not.toHaveBeenCalled()
  fireEvent.click((await open()).getByRole('button', { name: 'Delete' }))
  expect((await within(list).findByRole('alert')).textContent).toContain(translations.en.common.deleteFailed)
  expect(vehicleApi.getExpenseSummary).toHaveBeenCalledTimes(1)
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([]))
  fireEvent.click((await open()).getByRole('button', { name: 'Delete' }))
  await screen.findByText(translations.en.expenses.noEntries)
  const [first, retry] = chargingApi.delete.mock.calls
  expect(first).toEqual(['1', charge.id, { headers: {
    'If-Match': '"4321"', 'Idempotency-Key': expect.any(String), 'X-GearCargo-Mutation-Version': '1',
  }, ...(remove ? { params: { documents: 'delete' } } : {}) }])
  expect(retry).toEqual(first)
  expect(vehicleApi.getExpenseSummary).toHaveBeenCalledTimes(2)
})

it('requires a fresh record after a revision conflict on charging deletion', async () => {
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([charge]))
  chargingApi.delete.mockRejectedValueOnce({ response: { status: 409 } })
  renderPage('/vehicles/1/expenses?tab=charging')
  const list = await screen.findByRole('list', { name: 'Charging' })
  fireEvent.click(within(list).getByRole('button', { name: 'Delete' }))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  expect((await within(list).findByRole('alert')).textContent).toContain(translations.en.chargingForm.conflict)
  expect(within(list).queryByRole('button', { name: 'Delete' })).toBeNull()
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([{ ...charge, revision: 4322, cost: '8.25' }]))
  fireEvent.click(within(list).getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('£8.25')).toBeTruthy()
  expect(chargingApi.delete).toHaveBeenCalledTimes(1)
})

it('keeps offline charging deletion disabled on older workers', async () => {
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([charge]))
  renderPage('/vehicles/1/expenses?tab=charging')
  const list = await screen.findByRole('list', { name: 'Charging' })
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
  try {
    fireEvent.click(within(list).getByRole('button', { name: 'Delete' }))
    expect((await within(list).findByRole('alert')).textContent).toContain(translations.en.chargingForm.online)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(chargingApi.delete).not.toHaveBeenCalled()
  } finally {
    online.mockRestore()
  }
})

it.each([true, false])('only queues a charging delete offline if files are retained (delete files %s)', async deleteFiles => {
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([charge]))
  renderPage('/vehicles/1/expenses?tab=charging')
  const list = await screen.findByRole('list', { name: 'Charging' })
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  supportsChargingQueue.mockResolvedValueOnce(true)
  try {
    fireEvent.click(within(list).getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    if (deleteFiles) fireEvent.click(dialog.getByRole('checkbox'))
    else chargingApi.delete.mockRejectedValueOnce({ code: 'OFFLINE_QUEUED', response: { data: { code: 'OFFLINE_QUEUED' } } })
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
    if (deleteFiles) {
      expect((await within(list).findByRole('alert')).textContent).toContain(translations.en.chargingForm.deleteFilesOnline)
      expect(chargingApi.delete).not.toHaveBeenCalled()
    } else {
      await within(list).findByText(translations.en.pwa.sync.savedOffline)
      expect(chargingApi.delete).toHaveBeenCalledOnce()
      expect(within(list).queryByRole('button', { name: 'Delete' })).toBeNull()
    }
  } finally {
    online.mockRestore()
  }
})

it.each([['charging', '&focus=44'], ['all', '']])('returns to the %s timeline after saving and focuses only unambiguous IDs', async (filter, focus) => {
  vehicleApi.getTimeline.mockResolvedValueOnce({ data: { entries: [{ ...charge, type: 'charging' }], total: 1 } })
    .mockResolvedValueOnce({ data: { entries: [], total: 0 } })
  renderPage('/vehicles/1/timeline?type=' + filter)
  fireEvent.click(await screen.findByRole('link', { name: 'Edit' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Save edit' }))
  expect(screen.getByTestId('location').textContent).toBe('/vehicles/1/timeline?type=' + filter + focus)
  await screen.findByText(translations.en.timeline.noEntries)
  // FIX-021: a link that names a record asks the server for that record too.
  if (focus) expect(vehicleApi.getTimeline).toHaveBeenLastCalledWith('1', 1, filter, undefined, '44')
  else expect(vehicleApi.getTimeline).toHaveBeenLastCalledWith('1', 1, filter)
})

it.each([{ archived: true }, { charging_writes_enabled: false }])('keeps charging history and documents read-only for %o', async restrictions => {
  vehicleApi.getHeader.mockResolvedValue({ data: { id: 1, ...restrictions } })
  vehicleApi.getExpenseRecords.mockResolvedValue(chargePage([charge]))
  renderPage('/vehicles/1/expenses?tab=charging')
  const list = await screen.findByRole('list', { name: 'Charging' })
  expect(within(list).getByTitle('1 Attachment')).toBeTruthy()
  expect(screen.queryByRole('link', { name: translations.en.chargingForm.add })).toBeNull()
  expect(within(list).queryByRole('link', { name: 'Edit' })).toBeNull()
  expect(within(list).queryByRole('button', { name: 'Delete' })).toBeNull()
  cleanup()
  vehicleApi.getTimeline.mockResolvedValue({ data: { entries: [{ ...charge, type: 'charging' }], total: 1 } })
  renderPage('/vehicles/1/timeline?type=charging')
  await screen.findByText(translations.en.financial.unknown)
  expect(screen.queryByRole('link', { name: translations.en.chargingForm.add })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull()
})

it('masks unverified quantities and links an old electric fill to review, including cached rows', async () => {
  const old = { id: 15, vehicle_id: 1, revision: 1, date: year + '-01-18', station: 'Unverified',
    fuel_type: ' Electric ', liters: 90.92, price_per_liter: 0.062, amount: 4.99, total_price: 5, currency: 'GBP' }
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: { ...pageData(1), records: [old], pages: 1, total: 1 } })
  renderPage()
  const record = (await screen.findByText(old.station)).closest('tr')
  expect(record.querySelector('a').getAttribute('href')).toBe('/vehicles/1/fuel/review?entry=15')
  expect(record.querySelector('button[title="Edit"]')).toBeNull()
  expect(record.textContent).toContain('£5.00')
  expect(record.textContent).not.toContain('90.92')
  expect(record.textContent).not.toContain('£0.06')
  expect(screen.getByRole('link', { name: translations.en.electricReview.title }).getAttribute('href')).toBe('/vehicles/1/fuel/review')
})

// FIX-087: the reminder and parking tabs read the fields the API sends.
const records = (category, rows) => ({ category, records: rows, current_page: 1, pages: 1, total: rows.length, per_page: 20,
  display_currency: 'GBP', page_total: 0, converted: true })

it('shows each reminder state from the answer, in order of precedence', async () => {
  const reminder = (id, fields) => ({ id, revision: 1, title: `Reminder ${id}`, due_date: `${year}-03-01`, attachments: [],
    completed: false, dismissed: false, is_overdue: false, ...fields })
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: records('reminder', [
    reminder(1, { completed: true, is_overdue: true }), reminder(2, { dismissed: true, is_overdue: true }),
    reminder(3, { is_overdue: true }), reminder(4, {}),
  ]) })
  renderPage(`/vehicles/1/expenses?year=${year}&tab=reminder`)
  await screen.findByText('Reminder 4')
  const shown = [1, 2, 3, 4].map(id => screen.getByText(`Reminder ${id}`).closest('tr').querySelector('span').textContent)
  expect(shown).toEqual([translations.en.reminderDetail.completed, translations.en.reminderDetail.dismissed,
    translations.en.reminders.overdue, translations.en.reminderDetail.pending])
})

it('shows parking durations in minutes, a zero included, and a dash only when missing', async () => {
  const parking = (id, minutes) => ({ id, revision: 1, date: `${year}-03-01`, amount: 5, currency: 'GBP', location: `Car park ${id}`,
    parking_type: 'paid', duration_minutes: minutes, attachments: [] })
  vehicleApi.getExpenseRecords.mockResolvedValue({ data: records('parking', [parking(1, 90), parking(2, 0), parking(3, null)]) })
  renderPage(`/vehicles/1/expenses?year=${year}&tab=parking`)
  await screen.findAllByText('Car park 3')
  const rowOf = id => screen.getAllByText(`Car park ${id}`).map(cell => cell.closest('tr')).find(Boolean)
  const durations = [1, 2, 3].map(id => rowOf(id).textContent)
  expect(durations[0]).toContain('90 min')
  expect(durations[1]).toContain('0 min')
  expect(durations[2]).not.toContain('min')
})
