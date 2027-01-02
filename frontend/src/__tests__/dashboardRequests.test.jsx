import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import toast from 'react-hot-toast'
import { useAuth } from '../contexts/AuthContext'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { LanguageProvider } from '../contexts/LanguageContext'
import { translations } from '../i18n/translations'
import Dashboard from '../pages/Dashboard'
import api, { externalApi, vehicleApi } from '../services/api'
import { getBoundIdentity } from '../utils/offlineIdentity'

vi.mock('../contexts/AuthContext', () => ({ useAuth: vi.fn() }))
vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn(), requireCurrentIdentity: async id => id }))

const { common, dashboard, dashboardLayout: labels, due } = translations.en
const identity = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const widgets = ['fuel_prices', 'garage', 'due_soon', 'recent_transactions']
const forecast = '/forecast'
const prices = ['/external/fuel-prices', '/external/fuel-prices/history']
const vehicles = '/vehicles', badges = '/insurance/badges', alerts = '/due', recent = '/vehicles/recent-transactions'
const reminder = { kind: 'insurance', ref_id: 1, title: 'Renew policy', link: '/vehicles/1', days_left: 5 }
const data = {
  [forecast]: {
    months: 12, display_currency: 'GBP', converted: true, monthly_budget: null,
    buckets: Array.from({ length: 12 }, (_, i) => ({
      month: `2027-${String(i + 1).padStart(2, '0')}`, projected: 10, over_budget: false,
      breakdown: { tax: 10, insurance: 0, parking: 0 },
    })),
  },
  [vehicles]: { vehicles: [{ id: 1, name: 'Small car' }] },
  [badges]: { badges: [] },
  [alerts]: { items: [reminder] },
  [recent]: { transactions: [] },
  [prices[0]]: { country: 'UK', currency_code: 'GBP', prices: { diesel: 1.5 } },
  [prices[1]]: { points: [] },
}

beforeEach(() => {
  localStorage.setItem('language', 'en')
  getBoundIdentity.mockReturnValue(identity)
  vi.spyOn(api, 'get').mockImplementation(async url => ({ data: data[url.split('?')[0]] }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.clear()
  delete navigator.serviceWorker
})

function profile(visible) {
  return {
    id: identity.owner_id,
    location_auto_detect: false,
    dashboard_layout: {
      version: 1, widgets: [...widgets, 'fleet_forecast'].map(id => ({ id, visible: visible.includes(id) })),
      pinned_actions: [], favourite_vehicle_id: null,
    },
  }
}

// Change the confirmed profile without remounting the dashboard.
async function open(visible, confirmation) {
  let view
  const auth = {
    isLoading: visible === null,
    user: visible === null ? { id: identity.owner_id } : profile(visible),
    updateUser: async ({ dashboard_layout }) => {
      await confirmation
      return show({ ...auth.user, dashboard_layout })
    },
  }
  useAuth.mockReturnValue(auth)
  const page = () => (
    <LanguageProvider>
      <DateFormatProvider language="en" dateFormat="DD.MM.YYYY" timezone="UTC">
        <MemoryRouter><Dashboard /></MemoryRouter>
      </DateFormatProvider>
    </LanguageProvider>
  )
  function show(user) {
    auth.isLoading = false
    auth.user = user
    view.rerender(page())
    return user
  }
  await act(async () => { view = render(page()) })
  return (...ids) => act(async () => { show(profile(ids)) })
}

// Check the entire multiset, independent of which parallel request started first.
function expectReads(...paths) {
  expect(api.get.mock.calls.map(([url]) => url.split('?')[0]).sort()).toEqual(paths.sort())
  api.get.mockClear()
}

it.each([
  ['forecast alone', ['fleet_forecast'], [forecast]],
  ['forecast and feeds', ['fleet_forecast', 'recent_transactions', 'due_soon'], [forecast, recent, alerts, vehicles]],
  ['all', [...widgets, 'fleet_forecast'], [forecast, ...prices, vehicles, badges, alerts, recent]],
  ['default', widgets, [...prices, vehicles, badges, alerts, recent]],
  ['garage only', ['garage'], [vehicles, badges]],
  ['hidden prices', ['garage', 'due_soon', 'recent_transactions'], [vehicles, badges, alerts, recent]],
  ['hidden due', ['garage', 'fuel_prices', 'recent_transactions'], [...prices, vehicles, badges, recent]],
  ['feeds only', ['due_soon', 'recent_transactions'], [vehicles, alerts, recent]],
  ['prices only', ['fuel_prices'], prices],
  ['all hidden', [], []],
])('loads each required resource once for %s', async (_, visible, paths) => {
  await open(visible)
  expectReads(...paths)
})

it('waits for the account layout and reuses the garage across changes of consumer', async () => {
  const show = await open(null)
  expectReads()
  await show('due_soon')
  expectReads(vehicles, alerts)
  await show('due_soon', 'recent_transactions', 'garage')
  expectReads(badges, recent)
  await show('recent_transactions', 'garage')
  expectReads()
  await show('recent_transactions', 'garage', 'due_soon')
  expectReads(alerts)
})

it('starts reads only after saving a draft, even when previewing the four default widgets', async () => {
  const confirmation = Promise.withResolvers()
  await open([], confirmation.promise)
  const press = name => fireEvent.click(screen.getByRole('button', { name }))
  press(labels.customise)
  press(common.reset)
  await act(async () => { press(labels.preview) })
  expectReads()
  await act(async () => { press(common.save) })
  expectReads()
  await act(async () => confirmation.resolve())
  expectReads(...prices, vehicles, badges, alerts, recent)
})

it('cancels in-flight reads per widget but keeps the shared vehicle request until the last feed is hidden', async () => {
  const pending = Promise.withResolvers()
  api.get.mockReturnValue(pending.promise)
  const show = await open(['garage', 'recent_transactions', 'due_soon'])
  const signals = new Map(api.get.mock.calls.map(([url, config]) => [url.split('?')[0], config?.signal]))
  await show('due_soon')
  expect(signals.get(recent)?.aborted).toBe(true)
  expect(signals.get(badges)?.aborted).toBe(true)
  expect(signals.get(vehicles)?.aborted).toBe(false)
  expect(signals.get(alerts)?.aborted).toBe(false)
  await show()
  expect(signals.get(vehicles)?.aborted).toBe(true)
  expect(signals.get(alerts)?.aborted).toBe(true)
  expectReads(vehicles, badges, alerts, recent)
  await act(async () => pending.resolve({ data: {} }))
  expect(screen.getByText(labels.empty)).toBeTruthy()
})

it('cancels backoff when the last garage consumer disappears and retries for an active feed', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const read = vi.spyOn(vehicleApi, 'getAll').mockRejectedValueOnce(new Error('starting'))
    .mockRejectedValueOnce(new Error('starting')).mockResolvedValue({ data: data[vehicles] })
  const show = await open(['due_soon'])
  expect(screen.getByText(dashboard.startingUpTitle)).toBeTruthy()
  await show()
  await act(async () => vi.advanceTimersByTimeAsync(60000))
  expect(read).toHaveBeenCalledOnce()
  await show('due_soon')
  expect(screen.getByText(dashboard.startingUpTitle)).toBeTruthy()
  await act(async () => vi.advanceTimersByTimeAsync(2000))
  expect(read).toHaveBeenCalledTimes(3)
  expect(screen.getByText(reminder.title)).toBeTruthy()
})

it('ignores a late garage failure after hiding and showing it again', async () => {
  vi.useFakeTimers()
  const delayed = Promise.withResolvers()
  const read = vi.spyOn(vehicleApi, 'getAll').mockReturnValueOnce(delayed.promise)
    .mockResolvedValue({ data: data[vehicles] })
  const show = await open(['garage'])
  await show()
  await show('garage')
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Small car')).toBeTruthy()
  await act(async () => delayed.reject(new Error('obsolete')))
  await act(async () => vi.advanceTimersByTimeAsync(2000))
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(dashboard.startingUpTitle)).toBeNull()
})

it('avoids a recovery read when a dismissal fails after the due panel was hidden', async () => {
  const pending = Promise.withResolvers()
  vi.spyOn(api, 'post').mockReturnValueOnce(pending.promise)
  const show = await open(['due_soon'])
  fireEvent.click(screen.getByRole('button', { name: due.dismissItem.replace('{title}', reminder.title) }))
  expect(api.post).toHaveBeenCalledOnce()
  api.get.mockClear()
  await show()
  await act(async () => pending.reject(new Error('failed')))
  expectReads()
})

function replayReceipts() {
  vi.useFakeTimers()
  Object.defineProperty(navigator, 'serviceWorker', { value: new EventTarget(), configurable: true })
  return resource => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: {
    type: 'RECEIPT_PROGRESS', id: `${identity.owner_key}:saved`, stage: 'parent', identity, resource, vehicleId: 1, parentId: 2,
  } }))
}

it('refreshes only visible receipt consumers and clears scheduled refreshes on hide', async () => {
  const emit = replayReceipts()
  const show = await open(['due_soon'])
  api.get.mockClear()
  emit('insurance')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads(alerts)
  // A newly enabled feed has already loaded the confirmed receipt. The pending
  // refresh for the other feed must neither disappear nor fetch the new one twice.
  emit('fuel')
  await show('due_soon', 'recent_transactions')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads(recent, alerts)
  emit('insurance')
  await show()
  emit('fuel')
  emit('insurance')
  expect(vi.getTimerCount()).toBe(0)
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads()
})

it.each([
  ['before receipt replay', false],
  ['during the replay debounce', true],
])('refreshes mileage once when showing the garage hidden %s while a feed stayed visible', async (_, initiallyVisible) => {
  const emit = replayReceipts()
  const show = await open(initiallyVisible ? ['garage', 'due_soon'] : ['due_soon'])
  api.get.mockClear()
  const updated = { vehicles: [{ id: 1, name: 'Small car', current_mileage: 456 }] }
  api.get.mockImplementation(async url => ({ data: url === vehicles ? updated : data[url] }))
  emit('fuel')
  emit('repairs')
  if (initiallyVisible) await show('due_soon')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads(alerts)
  await show('garage', 'due_soon')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads(vehicles, badges)
  expect(screen.getByText('456 km')).toBeTruthy()
  await show('due_soon')
  await show('garage', 'due_soon')
  expectReads(badges)
})

it('cancels mileage retries when hiding the garage while the due feed keeps its vehicle list', async () => {
  const emit = replayReceipts()
  const show = await open(['garage', 'due_soon'])
  api.get.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const read = vi.spyOn(vehicleApi, 'getAll').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ data: data[vehicles] })
  emit('fuel')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expect(read).toHaveBeenCalledOnce()
  await show('due_soon')
  await act(async () => vi.advanceTimersByTimeAsync(60000))
  expect(read).toHaveBeenCalledOnce()
  expect(screen.getByText(reminder.title)).toBeTruthy()
  await show('garage', 'due_soon')
  expect(read).toHaveBeenCalledTimes(2)
  expectReads(alerts, badges)
})

it('fetches the year only after confirming an opt-in, and preserves it across previews and reordering', async () => {
  const confirmation = Promise.withResolvers()
  await open([], confirmation.promise)
  const press = name => fireEvent.click(screen.getByRole('button', { name }))
  const title = translations.en.forecast.fleetTitle
  press(labels.customise)
  const box = screen.getByRole('checkbox', { name: title })
  expect(box.checked).toBe(false)
  fireEvent.click(box)
  press(labels.preview)
  expect(screen.getByText(labels.afterSave)).toBeTruthy()
  press(common.back)
  press(labels.moveUp.replace('{name}', title))
  await act(async () => { press(common.save) })
  expectReads()
  await act(async () => confirmation.resolve())
  expect(api.get).toHaveBeenCalledExactlyOnceWith('/forecast?months=12', { signal: expect.any(AbortSignal) })
  expectReads(forecast)
  await screen.findByText('£120.00')
  press(labels.customise)
  press(labels.moveUp.replace('{name}', title))
  press(labels.preview)
  expect(screen.getByText('£120.00').closest('[inert]')).toBeTruthy()
  await act(async () => { press(common.save) })
  expectReads()
  press(labels.customise)
  press(common.reset)
  expect(screen.getByRole('checkbox', { name: title }).checked).toBe(false)
  await act(async () => { press(common.save) })
  expectReads(...prices, vehicles, badges, alerts, recent)
})

it('keeps prices and the garage heading mounted while the vehicle list loads', async () => {
  const held = Promise.withResolvers()
  vi.spyOn(vehicleApi, 'getAll').mockReturnValueOnce(held.promise)
  await open(widgets)
  const refresh = screen.getByTitle(translations.en.fuelPrices.refresh)
  const heading = screen.getByRole('heading', { name: dashboard.yourGarage })
  expect(heading.closest('[data-dashboard-widget]').getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByText(dashboard.noVehicles)).toBeNull()
  expect(document.querySelector('[data-vehicle-id]')).toBeNull()
  expect(document.querySelector('[data-dashboard-widget="due_soon"]')).toBeNull()
  expectReads(...prices, badges, alerts, recent)
  refresh.focus()
  await act(async () => held.resolve({ data: data[vehicles] }))
  expect(document.activeElement).toBe(refresh)
  expect(screen.getByRole('heading', { name: dashboard.yourGarage })).toBe(heading)
  expect(heading.closest('[data-dashboard-widget]').getAttribute('aria-busy')).not.toBe('true')
  expect(screen.getByText('Small car')).toBeTruthy()
  expect(screen.getByText(reminder.title)).toBeTruthy()
  expectReads()
})

it('keeps the first vehicle usable through delayed prices, an outage and retry', async () => {
  const held = Promise.withResolvers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(externalApi, 'getFuelPrices').mockReturnValueOnce(held.promise)
  await open(widgets)
  const link = screen.getByText('Small car').closest('a')
  expect(link.getAttribute('href')).toBe('/vehicles/1')
  link.focus()
  await act(async () => held.reject(new Error('price outage')))
  expect(screen.getByText(translations.en.serviceError.fuelTitle)).toBeTruthy()
  expect(document.activeElement).toBe(link)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: translations.en.serviceError.retry })))
  expect(screen.queryByText(translations.en.serviceError.fuelTitle)).toBeNull()
  expect(screen.getByTitle(translations.en.fuelPrices.refresh)).toBeTruthy()
  expect(screen.getByText('Small car').closest('a')).toBe(link)
  expectReads(vehicles, badges, alerts, recent, ...prices)
})

it('keeps a feeds-only dashboard busy until the vehicle list is known', async () => {
  const held = Promise.withResolvers()
  vi.spyOn(vehicleApi, 'getAll').mockReturnValueOnce(held.promise)
  // An account without vehicles has no vehicle-bound work to list.
  answerWith({ [alerts]: { items: [] } })
  await open(['due_soon', 'recent_transactions'])
  expect(screen.getByText(common.loading)).toBeTruthy()
  expect(screen.queryByText(labels.noContent)).toBeNull()
  expect(screen.queryByText(dashboard.yourGarage)).toBeNull()
  await act(async () => held.resolve({ data: { vehicles: [] } }))
  expect(screen.getByText(labels.noContent)).toBeTruthy()
  expectReads(alerts, recent)
})

it('renders a fleet estimate even while the garage is waiting for its vehicle list', async () => {
  const held = Promise.withResolvers()
  vi.spyOn(vehicleApi, 'getAll').mockReturnValueOnce(held.promise)
  await open(['fleet_forecast', 'garage'])
  await screen.findByText('£120.00')
  expectReads(forecast, badges)
  await act(async () => held.resolve({ data: data[vehicles] }))
  expect(screen.getByText('Small car')).toBeTruthy()
  expect(screen.getByText('£120.00')).toBeTruthy()
  expectReads()
})

it('cancels a hidden forecast and ignores a late response after re-enabling', async () => {
  const pending = Promise.withResolvers()
  api.get.mockReturnValueOnce(pending.promise)
  const show = await open(['fleet_forecast'])
  const signal = api.get.mock.calls[0][1].signal
  expectReads(forecast)
  await show()
  expect(signal.aborted).toBe(true)
  expectReads()
  await show('fleet_forecast')
  expectReads(forecast)
  await act(async () => pending.reject(new Error('old forecast')))
  expect(await screen.findByText('£120.00')).toBeTruthy()
  expect(screen.queryByText(translations.en.forecast.failed)).toBeNull()
})

it('combines relevant receipt sync updates and cancels a pending forecast refresh on hide', async () => {
  const emit = replayReceipts()
  const show = await open(['fleet_forecast'])
  expectReads(forecast)
  emit('fuel')
  emit('services')
  emit('repairs')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads()
  emit('insurance')
  emit('parking')
  emit('taxes')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads(forecast)
  emit('taxes')
  await show()
  emit('insurance')
  await act(async () => vi.advanceTimersByTimeAsync(200))
  expectReads()
})

it('links a charging transaction to its timeline and distinguishes unknown cost from free', async () => {
  const entry = { type: 'charging', currency: 'GBP', vehicle_id: 1, vehicle_name: 'Small car', date: '2025-03-01' }
  const transactions = [{ ...entry, id: 5, cost: null }, { ...entry, id: 6, cost: '0.00' }]
  api.get.mockImplementation(async url => ({ data: url.startsWith(recent) ? { transactions } : data[url.split('?')[0]] }))
  await open(['recent_transactions'])
  const link = await screen.findByRole('link', { name: /Charging · Small car · Cost unknown/ })
  expect(link.getAttribute('href')).toBe('/vehicles/1/timeline?type=charging&focus=5')
  expect(screen.getByRole('link', { name: /Charging · Small car · £0.00/ })).toBeTruthy()
})

// FIX-175: a dismissal names the occurrence that was shown, and the list is read again afterwards.
const dueReads = () => api.get.mock.calls.filter(([url]) => String(url).startsWith(alerts)).length
const dismissShown = () => fireEvent.click(screen.getByRole('button', { name: due.dismissItem.replace('{title}', reminder.title) }))

it('sends the occurrence it showed with a dismissal and reads the list again', async () => {
  vi.spyOn(api, 'post').mockResolvedValue({ data: { message: 'Dismissed' } })
  await open(['due_soon'])
  const readsBefore = dueReads()

  dismissShown()
  await act(async () => {})

  expect(api.post).toHaveBeenCalledWith('/due/dismiss', { kind: reminder.kind, ref_id: reminder.ref_id, due_date: null })
  expect(dueReads()).toBe(readsBefore + 1)
})

it('reads the list again and says so when the item changed before the dismissal arrived', async () => {
  vi.spyOn(api, 'post').mockRejectedValue({ response: { status: 409, data: { code: 'DUE_ITEM_CHANGED' } } })
  const said = vi.spyOn(toast, 'error')
  await open(['due_soon'])
  const readsBefore = dueReads()

  dismissShown()
  await act(async () => {})

  expect(said).toHaveBeenCalledWith(due.changed)
  expect(dueReads()).toBe(readsBefore + 1)
})

// FIX-176: reminders and tasks that belong to no vehicle are due with an empty garage too.
function answerWith(overrides) {
  api.get.mockImplementation(async url => ({ data: { ...data, ...overrides }[url.split('?')[0]] }))
}
const standaloneTask = { kind: 'todo', ref_id: 9, title: 'Renew licence', vehicle_id: null, link: '/vehicles', days_left: 2 }

it('shows due work that belongs to no vehicle when the garage is empty', async () => {
  answerWith({ [vehicles]: { vehicles: [] }, [alerts]: { items: [standaloneTask] } })

  await open(['due_soon'])

  expect(await screen.findByText(standaloneTask.title)).toBeTruthy()
  expect(screen.queryByText(labels.noContent)).toBeNull()
})

it('shows no due panel for an empty garage with nothing due', async () => {
  answerWith({ [vehicles]: { vehicles: [] }, [alerts]: { items: [] } })

  await open(['due_soon'])
  await act(async () => {})

  expect(screen.getByText(labels.noContent)).toBeTruthy()
  expect(screen.queryByText(standaloneTask.title)).toBeNull()
})

// FIX-064: a grade the source did not publish is shown as an estimate, without a trend.
it('labels an estimated grade and gives it no trend', async () => {
  answerWith({
    [prices[0]]: { country: 'UK', currency_code: 'GBP', prices: { diesel: 1.45, petrol: 1.35, lpg: 0.65 }, estimated: ['lpg', 'premium'] },
    [prices[1]]: { points: [{ price_date: '2026-11-01', diesel: 1.4, petrol: 1.3, lpg: 0.65 }, { price_date: '2026-12-01', diesel: 1.45, petrol: 1.35, lpg: 0.65 }] },
  })

  await open(['fuel_prices'])
  await act(async () => {})

  expect(screen.getAllByText(translations.en.fuelPrices.estimate)).toHaveLength(1)
  expect(screen.getAllByText(new RegExp(translations.en.fuelPrices.trendVsMonth))).toHaveLength(2)
})

// FIX-173: removing a car permanently takes its rows out of the feeds and reads them again.
it('drops the removed car from the due and recent feeds and reads both again', async () => {
  const twoCars = { vehicles: [{ id: 1, name: 'Small car' }, { id: 2, name: 'Second car' }] }
  const removedCarItem = { ...reminder, ref_id: 9, title: 'Removed car task', vehicle_id: 1 }
  const otherCarItem = { ...reminder, ref_id: 10, title: 'Other car task', vehicle_id: 2 }
  const removedCarRow = { id: 5, type: 'fuel', vehicle_id: 1, vehicle_name: 'Small car', description: 'Removed car fill', date: '2026-12-01', cost: 10, currency: 'GBP' }
  answerWith({ [vehicles]: twoCars, [alerts]: { items: [removedCarItem, otherCarItem] }, [recent]: { transactions: [removedCarRow] } })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const remove = vi.spyOn(vehicleApi, 'hardDelete').mockResolvedValue({ data: {} })
  await open(['garage', 'due_soon', 'recent_transactions'])
  expect(await screen.findByText('Removed car task')).toBeTruthy()
  api.get.mockClear()
  answerWith({ [vehicles]: { vehicles: [twoCars.vehicles[1]] }, [alerts]: { items: [otherCarItem] }, [recent]: { transactions: [] } })

  await act(async () => { fireEvent.click(screen.getAllByTitle(translations.en.common.delete)[0]) })

  expect(remove).toHaveBeenCalledWith(1)
  expect(screen.queryByText('Removed car task')).toBeNull()
  expect(screen.getByText('Other car task')).toBeTruthy()
  expect(api.get.mock.calls.map(([url]) => url.split('?')[0]).sort()).toEqual([alerts, recent].sort())
})

// FIX-174: a failed recent feed says so and offers Retry, which reads it again.
it('offers Retry when the recent transactions cannot be read', async () => {
  api.get.mockImplementation(async url => {
    if (url.split('?')[0] === recent) throw new Error('Server error')
    return { data: data[url.split('?')[0]] }
  })
  await open(['recent_transactions'])
  expect(await screen.findByText(translations.en.recentTransactions.error)).toBeTruthy()
  expect(screen.queryByText(translations.en.recentTransactions.empty)).toBeNull()
  answerWith({ [recent]: { transactions: [] } })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: translations.en.common.retry })) })

  expect(await screen.findByText(translations.en.recentTransactions.empty)).toBeTruthy()
})
