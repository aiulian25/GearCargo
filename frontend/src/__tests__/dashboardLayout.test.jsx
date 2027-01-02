import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { DateFormatProvider } from '../contexts/DateFormatContext'
import { LanguageProvider } from '../contexts/LanguageContext'
import { useAuth } from '../contexts/AuthContext'
import { translations } from '../i18n/translations'
import toast from 'react-hot-toast'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { sameLayout } from '../utils/dashboardLayout'
import Dashboard from '../pages/Dashboard'
import api from '../services/api'

vi.mock('../utils/offlineIdentity', () => ({ getBoundIdentity: vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: vi.fn() }))
vi.mock('../hooks/useFuelPrices', () => ({ useFuelPrices: () => ({}) }))

const { common, dashboard, due, fuelPrices, recentTransactions, dashboardLayout: labels } = translations.en
const titles = {
  fuel_prices: fuelPrices.title, garage: dashboard.yourGarage,
  due_soon: due.title, recent_transactions: recentTransactions.title,
}
const ids = Object.keys(titles)
const garage = [{ id: 1, name: 'Small car' }, { id: 2, name: 'Van' }]
const reminder = { kind: 'insurance', ref_id: 1, title: 'Renew policy', link: '/vehicles/1', days_left: 5 }
const refill = { type: 'fuel', id: 1, vehicle_id: 1, vehicle_name: 'Small car', description: 'Friday refill' }

function layout(order = ids, hidden = []) {
  return {
    version: 1,
    widgets: order.map(id => ({ id, visible: !hidden.includes(id) })),
    pinned_actions: ['scan_receipt', 'add_fuel'],
    favourite_vehicle_id: 2,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  getBoundIdentity.mockReset()
  localStorage.removeItem('language')
})

function Route() {
  const { pathname, state } = useLocation()
  return <output data-testid="route">{JSON.stringify({ pathname, state })}</output>
}

// Model the owner's confirmed profile changing only when the server accepts a write.
async function openDashboard({ user = { id: 7, dashboard_layout: layout() }, vehicles = () => garage, dueItems = [reminder] } = {}) {
  localStorage.setItem('language', 'en')
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/vehicles') return { data: { vehicles: await vehicles() } }
    if (path === '/insurance/badges') return { data: { badges: [] } }
    if (path === '/due') return { data: { items: dueItems } }
    if (path === '/vehicles/recent-transactions?limit=5') return { data: { transactions: [refill] } }
    throw new Error('Unexpected dashboard read ' + path)
  })
  vi.spyOn(api, 'post').mockResolvedValue({ data: {} })
  const page = () => (
    <LanguageProvider>
      <DateFormatProvider language="en" dateFormat="DD.MM.YYYY" timezone="UTC">
        <MemoryRouter><Dashboard /><Route /></MemoryRouter>
      </DateFormatProvider>
    </LanguageProvider>
  )
  const auth = {
    user,
    updateUser: vi.fn(async ({ dashboard_layout }) => setProfile({ ...auth.user, dashboard_layout })),
    refreshUser: vi.fn(),
  }
  useAuth.mockReturnValue(auth)
  let view
  function setProfile(profile) {
    auth.user = profile
    view.rerender(page())
    return profile
  }
  async function reopen() {
    view?.unmount()
    await act(async () => { view = render(page()) })
  }
  await reopen()
  return { auth, setProfile, reopen }
}

const button = name => screen.getByRole('button', { name })
const edit = () => fireEvent.click(button(labels.customise))
const save = () => act(async () => { fireEvent.click(button(common.save)) })
const toggle = id => fireEvent.click(screen.getByRole('checkbox', { name: titles[id] }))
const rows = () => Array.from(document.querySelectorAll('[data-widget-id]'), el => el.dataset.widgetId)

// Check actual DOM order and content, including absence of hidden widgets.
function expectPanels(order) {
  const headings = screen.queryAllByRole('heading').map(el => el.textContent)
  expect(headings.filter(name => Object.values(titles).includes(name))).toEqual(order.map(id => titles[id]))
}

it.each([
  ['legacy', undefined],
  ['newer', { ...layout(), version: 2 }],
  ['unknown shortcut', { ...layout(), pinned_actions: ['add_other'] }],
  ['duplicate shortcut', { ...layout(), pinned_actions: ['add_fuel', 'add_fuel'] }],
  ['invalid favourite', { ...layout(), favourite_vehicle_id: '2' }],
  ['unknown widget', layout(['garage', 'unknown', 'fuel_prices', 'due_soon'])],
  ['duplicate widget', layout(['garage', 'garage', 'fuel_prices', 'due_soon'])],
])('renders the default panel order for a %s profile without offering unsupported edits', async (_, saved) => {
  await openDashboard({ user: { id: 7, dashboard_layout: saved } })
  expectPanels(ids)
  expect(screen.queryByRole('button', { name: labels.customise })).toBeNull()
})

it('renders the saved DOM order and keeps the due and recent feeds without a garage panel', async () => {
  const order = ['recent_transactions', 'garage', 'due_soon', 'fuel_prices']
  await openDashboard({ user: { id: 7, dashboard_layout: layout(order, ['garage', 'fuel_prices']) } })
  expectPanels(['recent_transactions', 'due_soon'])
  expect(screen.getByText(reminder.title)).toBeTruthy()
  expect(screen.getByText(refill.description)).toBeTruthy()
  expect(screen.queryByText('Van')).toBeNull()
  edit()
  expect(rows()).toEqual(order)
})

it('distinguishes widgets without content from an all-hidden layout', async () => {
  const saved = layout(ids, ['fuel_prices', 'garage'])
  // An account without vehicles has no vehicle-bound work to list.
  await openDashboard({ user: { id: 7, dashboard_layout: saved }, vehicles: () => [], dueItems: [] })
  expectPanels([])
  expect(screen.getByText(labels.noContent)).toBeTruthy()
  expect(screen.queryByText(labels.empty)).toBeNull()
  edit()
  expect(screen.getByRole('checkbox', { name: titles.due_soon }).checked).toBe(true)
})

it('previews a hidden garage on an unpinned dashboard without requesting it or claiming it is empty', async () => {
  const vehicles = vi.fn(() => garage)
  const saved = { ...layout(ids, ids), pinned_actions: [], favourite_vehicle_id: null }
  await openDashboard({ user: { id: 7, dashboard_layout: saved }, vehicles })
  expect(screen.getByText(labels.empty)).toBeTruthy()
  edit()
  toggle('garage')
  fireEvent.click(button(labels.preview))
  expectPanels(['garage'])
  expect(screen.getByText(labels.afterSave)).toBeTruthy()
  expect(screen.queryByText(dashboard.noVehicles)).toBeNull()
  expect(vehicles).not.toHaveBeenCalled()
  fireEvent.click(button(common.cancel))
  expect(document.activeElement).toBe(button(labels.customise))
  expect(vehicles).not.toHaveBeenCalled()
})

it('keeps the editor available while a saved garage loads', async () => {
  const pending = Promise.withResolvers()
  await openDashboard({ user: { id: 7, dashboard_layout: layout(ids, ids.filter(id => id !== 'garage')) }, vehicles: () => pending.promise })
  edit()
  fireEvent.click(button(labels.preview))
  expect(screen.getByText(common.loading)).toBeTruthy()
  expect(screen.queryByText(dashboard.noVehicles)).toBeNull()
  await act(async () => pending.resolve(garage))
  expectPanels(['garage'])
  fireEvent.click(button(common.cancel))
  expect(document.activeElement).toBe(button(labels.customise))
})

it('previews the reordered draft, goes back to edit and cancels without changing the profile', async () => {
  const { auth } = await openDashboard()
  expectPanels(ids)
  edit()
  toggle('recent_transactions')
  fireEvent.click(button(labels.moveUp.replace('{name}', titles.garage)))
  expect(rows()).toEqual(['garage', 'fuel_prices', 'due_soon', 'recent_transactions'])
  fireEvent.click(button(labels.preview))
  expectPanels(['garage', 'fuel_prices', 'due_soon'])
  expect(screen.getByText('Van').closest('[inert]')).toBeTruthy()
  fireEvent.click(button(common.back))
  expect(screen.getByRole('checkbox', { name: titles.recent_transactions }).checked).toBe(false)
  fireEvent.click(button(common.cancel))
  expectPanels(ids)
  expect(auth.updateUser).not.toHaveBeenCalled()
})

it('moves with arrow keys and buttons, persisting only the layout and retaining pins and favourite', async () => {
  const { auth } = await openDashboard()
  edit()
  const handle = document.querySelector('[data-widget-id="garage"] [data-widget-handle]')
  handle.focus()
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  expect(rows()[0]).toBe('garage')
  expect(document.activeElement).toBe(handle)
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  expect(rows()[0]).toBe('garage')
  fireEvent.keyDown(handle, { key: 'ArrowDown' })
  expect(rows()).toEqual(ids)
  fireEvent.click(button(labels.moveDown.replace('{name}', titles.garage)))
  toggle('fuel_prices')
  await save()
  const order = ['fuel_prices', 'due_soon', 'garage', 'recent_transactions']
  expect(auth.updateUser.mock.calls).toEqual([[{
    dashboard_layout: layout(order, ['fuel_prices']), expected_dashboard_layout: layout(),
  }]])
  expectPanels(order.slice(1))
  expect(api.post).not.toHaveBeenCalled()
})

it('commits a touch drag only on release and ignores cancellation or another pointer', async () => {
  const { auth } = await openDashboard()
  edit()
  const handle = document.querySelector('[data-widget-id="garage"] [data-widget-handle]')
  // jsdom has no pointer capture or layout. Deliver captured events on the handle.
  handle.setPointerCapture = vi.fn()
  document.querySelectorAll('[data-widget-id]').forEach((row, index) => {
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ bottom: (index + 1) * 64 })
  })
  const touch = (type, clientY, pointerId = 1) => fireEvent(handle, Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientY }), { pointerType: 'touch', pointerId },
  ))
  touch('pointerdown', 90)
  expect(handle.setPointerCapture).toHaveBeenCalledWith(1)
  touch('pointermove', 210)
  touch('pointercancel', 210)
  expect(rows()).toEqual(ids)
  touch('pointerdown', 90)
  touch('pointermove', 210)
  touch('pointermove', 20, 2)
  touch('pointerup', 20, 2)
  expect(rows()).toEqual(ids)
  touch('pointerup', 210)
  expect(rows()).toEqual(['fuel_prices', 'due_soon', 'recent_transactions', 'garage'])
  expect(auth.updateUser).not.toHaveBeenCalled()
  expect(api.post).not.toHaveBeenCalled()
})

it('can hide every widget, reopen the editor, and restore all panels without losing shortcuts', async () => {
  const order = [...ids].reverse()
  const { auth, reopen } = await openDashboard({ user: { id: 7, dashboard_layout: layout(order) } })
  edit()
  ids.forEach(toggle)
  await save()
  expect(auth.updateUser).toHaveBeenCalledWith({
    dashboard_layout: layout(order, ids), expected_dashboard_layout: layout(order),
  })
  expectPanels([])
  await reopen()
  expectPanels([])
  expect(screen.getByText(labels.empty)).toBeTruthy()
  edit()
  fireEvent.click(button(common.reset))
  expect(auth.updateUser).toHaveBeenCalledTimes(1)
  expect(screen.getAllByRole('checkbox').map(el => el.checked)).toEqual([true, true, true, true])
  await save()
  expect(auth.updateUser).toHaveBeenLastCalledWith({
    dashboard_layout: layout(), expected_dashboard_layout: layout(order, ids),
  })
  expectPanels(ids)
})

it('keeps the draft after a failed save and retries the same change exactly once', async () => {
  const { auth } = await openDashboard()
  const pending = Promise.withResolvers()
  auth.updateUser.mockReturnValueOnce(pending.promise)
  edit()
  toggle('due_soon')
  const submit = button(common.save)
  fireEvent.click(submit)
  fireEvent.click(submit)
  expect(auth.updateUser).toHaveBeenCalledTimes(1)
  await act(async () => pending.reject({ response: { status: 503 } }))
  expect(screen.getByRole('alert').textContent).toContain(labels.failed)
  expect(screen.getByRole('checkbox', { name: titles.due_soon }).checked).toBe(false)
  expect(auth.user.dashboard_layout).toEqual(layout())
  await save()
  expect(auth.updateUser).toHaveBeenCalledTimes(2)
  expect(auth.updateUser.mock.calls[1]).toEqual(auth.updateUser.mock.calls[0])
  expectPanels(['fuel_prices', 'garage', 'recent_transactions'])
})

it('explains a conflict and reloads the other confirmed layout without resubmitting', async () => {
  const { auth, setProfile } = await openDashboard()
  auth.updateUser.mockRejectedValueOnce({ response: { status: 409, data: { code: 'DASHBOARD_LAYOUT_CONFLICT' } } })
  auth.refreshUser.mockResolvedValueOnce(null)
    .mockImplementationOnce(async () => setProfile({ ...auth.user, dashboard_layout: layout(ids, ['garage']) }))
  edit()
  toggle('due_soon')
  await save()
  expect(screen.getByRole('alert').textContent).toContain(labels.conflict)
  expect(screen.getByRole('checkbox', { name: titles.due_soon }).checked).toBe(false)
  await act(async () => { fireEvent.click(button(labels.reload)) })
  expect(screen.getByRole('alert').textContent).toContain(labels.reloadFailed)
  expect(screen.getByRole('checkbox', { name: titles.due_soon }).checked).toBe(false)
  await act(async () => { fireEvent.click(button(labels.reload)) })
  expect(auth.refreshUser).toHaveBeenCalledTimes(2)
  expect(auth.updateUser).toHaveBeenCalledTimes(1)
  expectPanels(['fuel_prices', 'due_soon', 'recent_transactions'])
})

it('uses the last confirmed layout offline, allows preview, and waits for a connection to write', async () => {
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  const { auth } = await openDashboard({ user: { id: 7, dashboard_layout: layout(ids, ['due_soon']) } })
  expectPanels(['fuel_prices', 'garage', 'recent_transactions'])
  edit()
  toggle('due_soon')
  fireEvent.click(button(labels.preview))
  expectPanels(ids)
  expect(button(common.save).disabled).toBe(true)
  expect(screen.getByText(labels.offline)).toBeTruthy()
  fireEvent.click(button(common.save))
  expect(auth.updateUser).not.toHaveBeenCalled()
  connection.mockReturnValue(true)
  fireEvent(window, new Event('online'))
  expect(button(common.save).disabled).toBe(false)
  connection.mockReturnValue(false)
  fireEvent(window, new Event('offline'))
  expect(button(common.save).disabled).toBe(true)
  fireEvent.click(button(common.cancel))
  expectPanels(['fuel_prices', 'garage', 'recent_transactions'])
  expect(auth.updateUser).not.toHaveBeenCalled()
})

it('drops the previous account draft when switching profiles without unmounting the page', async () => {
  const { auth, setProfile } = await openDashboard()
  const original = auth.user
  edit()
  toggle('garage')
  fireEvent.click(button(labels.preview))
  await act(async () => { setProfile({ id: 8, dashboard_layout: layout(ids, ['due_soon', 'recent_transactions']) }) })
  expectPanels(['fuel_prices', 'garage'])
  edit()
  expect(screen.getByRole('checkbox', { name: titles.garage }).checked).toBe(true)
  await act(async () => { setProfile(original) })
  expectPanels(ids)
  expect(auth.updateUser).not.toHaveBeenCalled()
})

it('retries a failed garage in its saved position without changing the layout', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const vehicles = vi.fn().mockRejectedValueOnce(new Error('Starting up')).mockResolvedValueOnce(garage)
  const order = ['due_soon', 'garage', 'fuel_prices', 'recent_transactions']
  const { auth } = await openDashboard({ vehicles, user: { id: 7, dashboard_layout: layout(order, ['fuel_prices']) } })
  expect(screen.getByText(dashboard.startingUpTitle)).toBeTruthy()
  expect(screen.queryByText(dashboard.noVehicles)).toBeNull()
  await act(async () => { fireEvent.click(button(dashboard.startingUpRetry)) })
  expect(vehicles).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Van')).toBeTruthy()
  expectPanels(['due_soon', 'garage', 'recent_transactions'])
  expect(auth.updateUser).not.toHaveBeenCalled()
})

it('keeps vehicle drag and save independent of widget order and editor gestures', async () => {
  const order = ['due_soon', 'garage', 'fuel_prices', 'recent_transactions']
  const { auth } = await openDashboard({ user: { id: 7, dashboard_layout: layout(order) } })
  fireEvent.click(screen.getByTitle(dashboard.reorderVehicles))
  expect(button(labels.customise).disabled).toBe(true)
  expect(button(fuel).disabled).toBe(true)
  const [first, last] = garage.map(car => screen.getByRole('heading', { name: car.name }).closest('[draggable="true"]'))
  const dataTransfer = {}
  fireEvent.dragStart(first, { dataTransfer })
  fireEvent.dragOver(last, { dataTransfer })
  fireEvent.drop(last, { dataTransfer })
  fireEvent.dragEnd(first, { dataTransfer })
  await save()
  expect(api.post.mock.calls).toEqual([['/vehicles/reorder', { order: [2, 1] }]])
  expectPanels(order)
  expect(auth.updateUser).not.toHaveBeenCalled()
  edit()
  expect(rows()).toEqual(order)
  expect(screen.queryByTitle(dashboard.reorderVehicles)).toBeNull()
  fireEvent.click(button(labels.moveUp.replace('{name}', titles.garage)))
  await save()
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(screen.getAllByRole('heading', { name: /Van|Small car/ }).map(el => el.textContent)).toEqual(['Van', 'Small car'])
})

const route = () => JSON.parse(screen.getByTestId('route').textContent)
const actionOrder = () => Array.from(document.querySelectorAll('[data-quick-action]'), el => el.dataset.quickAction)
const fuel = translations.en.vehicleDetail.addFuel

async function expandActions() {
  fireEvent.click(screen.getByText(labels.quickActions, { selector: 'summary' }))
  return screen.findByRole('combobox', { name: labels.favourite })
}

it('edits ordered pins and favourite as one draft, previews without navigation and confirms only on save', async () => {
  const saved = { ...layout(ids, ids), pinned_actions: [], favourite_vehicle_id: null }
  const vehicles = vi.fn(() => garage)
  const { auth, reopen } = await openDashboard({ user: { id: 7, dashboard_layout: saved }, vehicles })
  edit()
  expect(vehicles).not.toHaveBeenCalled()
  const favourite = await expandActions()
  await screen.findByRole('option', { name: 'Van' })
  fireEvent.change(favourite, { target: { value: '2' } })
  const pin = name => fireEvent.click(screen.getByRole('checkbox', { name }))
  pin(fuel)
  pin(labels.scanReceipt)
  pin(fuel)
  pin(fuel)
  fireEvent.click(screen.getByText(labels.quickActions, { selector: 'summary' }))
  await waitFor(() => expect(screen.queryByLabelText(labels.favourite)).toBeNull())
  fireEvent.click(button(labels.preview))
  expect(actionOrder()).toEqual(['scan_receipt', 'add_fuel'])
  expect(button(fuel).closest('[inert]')).toBeTruthy()
  fireEvent.click(button(fuel))
  expect(route().pathname).toBe('/')
  expect(screen.getByText('For Van')).toBeTruthy()
  fireEvent.click(button(common.back))
  expect((await expandActions()).value).toBe('2')
  expect(auth.updateUser).not.toHaveBeenCalled()
  auth.updateUser.mockRejectedValueOnce(new Error('Save failed'))
  await save()
  expect(screen.getByRole('alert').textContent).toBe(labels.failed)
  expect(screen.getByLabelText(labels.favourite).value).toBe('2')
  await save()
  expect(auth.updateUser).toHaveBeenLastCalledWith({
    dashboard_layout: layout(ids, ids), expected_dashboard_layout: saved,
  })
  expect(vehicles).toHaveBeenCalledOnce()
  await reopen()
  expect(actionOrder()).toEqual(['scan_receipt', 'add_fuel'])
  expect(screen.getByText('For Van')).toBeTruthy()
})

it('discards shortcut edits on cancel and saves clearing the favourite independently', async () => {
  const { auth } = await openDashboard()
  edit()
  await expandActions()
  fireEvent.click(screen.getByRole('checkbox', { name: fuel }))
  fireEvent.click(button(common.cancel))
  expect(actionOrder()).toEqual(layout().pinned_actions)
  expect(auth.updateUser).not.toHaveBeenCalled()
  edit()
  fireEvent.change(await expandActions(), { target: { value: '' } })
  await save()
  expect(auth.user.dashboard_layout).toEqual({ ...layout(), favourite_vehicle_id: null })
  fireEvent.click(button(fuel))
  expect(button('Small car')).toBeTruthy()
  expect(button('Van')).toBeTruthy()
  fireEvent.click(button(common.cancel))
  expect(document.activeElement).toBe(button(fuel))
})

it.each(['fuel', 'service', 'repair', 'parking', 'tax', 'insurance', 'consumable'])(
  'opens the favourite %s form in one activation with no vehicle details in browser history',
  async kind => {
    const saved = { ...layout(ids, ids), pinned_actions: ['add_' + kind] }
    await openDashboard({ user: { id: 7, dashboard_layout: saved } })
    expect(api.get.mock.calls.map(([path]) => path)).toEqual(['/vehicles'])
    const key = 'add' + kind[0].toUpperCase() + kind.slice(1)
    fireEvent.click(button(translations.en.vehicleDetail[key]))
    expect(route()).toEqual({ pathname: '/vehicles/2/' + kind + '/add', state: { dashboardEntry: true } })
  },
)

it.each([null, 2, 500])('asks even for one active car when the favourite is absent or unavailable (%s)', async favourite => {
  const saved = { ...layout(ids, ids), favourite_vehicle_id: favourite }
  await openDashboard({ user: { id: 7, dashboard_layout: saved },
    vehicles: () => [garage[0], { ...garage[1], archived: true }] })
  fireEvent.click(button(fuel))
  expect(route().pathname).toBe('/')
  expect(screen.queryByText('Van')).toBeNull()
  fireEvent.click(button('Small car'))
  expect(route().pathname).toBe('/vehicles/1/fuel/add')
})

it('keeps failed shortcut reads distinct from an empty garage, then offers vehicle creation', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const vehicles = vi.fn().mockRejectedValueOnce(new Error('Temporary failure')).mockResolvedValueOnce([])
  await openDashboard({ user: { id: 7, dashboard_layout: layout(ids, ids) }, vehicles })
  expect(button(fuel).disabled).toBe(true)
  expect(screen.getByRole('alert').textContent).toBe(common.failedToLoad)
  expect(screen.queryByText(dashboard.noVehicles)).toBeNull()
  await act(async () => fireEvent.click(button(common.tryAgain)))
  fireEvent.click(button(fuel))
  expect(screen.getByRole('link', { name: dashboard.addVehicle }).getAttribute('href')).toBe('/vehicles/add')
  expect(screen.getByText(dashboard.noVehicles)).toBeTruthy()
  expect(vehicles).toHaveBeenCalledTimes(2)
})

it('keeps a large picker in garage order and distinguishes names by plate', async () => {
  const cars = Array.from({ length: 120 }, (_, index) => ({ name: 'Van', id: index + 1, license_plate: 'PL' + index }))
  const saved = { ...layout(ids, ids), favourite_vehicle_id: null }
  await openDashboard({ user: { id: 7, dashboard_layout: saved }, vehicles: () => cars })
  fireEvent.click(button(fuel))
  const choices = document.querySelectorAll('[data-pick-vehicle]')
  expect(choices).toHaveLength(120)
  expect(choices[119].textContent).toContain('PL119')
  fireEvent.click(choices[119])
  expect(route().pathname).toBe('/vehicles/120/fuel/add')
})

it('picks the vehicle for a scan before file selection and clears the selection on cancel', async () => {
  getBoundIdentity.mockReturnValue({ owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) })
  const saved = { ...layout(ids, ids), favourite_vehicle_id: null }
  await openDashboard({ user: { id: 7, dashboard_layout: saved } })
  fireEvent.click(button(labels.scanReceipt))
  expect(document.querySelector('input[type=file]')).toBeNull()
  fireEvent.click(button('Small car'))
  await screen.findByRole('button', { name: translations.en.receipt.camera })
  expect(screen.getByText('Small car')).toBeTruthy()
  expect(route().pathname).toBe('/')
  fireEvent.click(button(common.cancel))
  expect(document.activeElement).toBe(button(labels.scanReceipt))
  fireEvent.click(button(labels.scanReceipt))
  expect(button('Van')).toBeTruthy()
  expect(api.post).not.toHaveBeenCalled()
})

it('does not confirm a response that lost the favourite or reordered the shortcuts', () => {
  const saved = layout()
  expect(sameLayout(saved, layout())).toBe(true)
  expect(sameLayout(saved, { ...saved, favourite_vehicle_id: null })).toBe(false)
  expect(sameLayout(saved, { ...saved, pinned_actions: [...saved.pinned_actions].reverse() })).toBe(false)
  expect(sameLayout(saved, { ...saved, pinned_actions: [] })).toBe(false)
})

it('keeps the four-widget editor on older profiles until the server advertises the opt-in', async () => {
  const { auth, setProfile } = await openDashboard({ user: { id: 7, dashboard_layout: layout(ids, ['garage']) } })
  edit()
  fireEvent.click(button(common.reset))
  expect(rows()).toEqual(ids)
  await save()
  expect(auth.user.dashboard_layout).toEqual(layout())
  const upgraded = layout()
  upgraded.widgets.push({ id: 'fleet_forecast', visible: false })
  await act(async () => { setProfile({ ...auth.user, dashboard_layout: upgraded }) })
  expect(actionOrder()).toEqual(layout().pinned_actions)
  edit()
  expect(rows()).toEqual([...ids, 'fleet_forecast'])
  expect(document.getElementById('show-fleet_forecast').checked).toBe(false)
  expect(button(common.save).disabled).toBe(true)
})

// FIX-164: an order the server refuses because the garage changed shows the saved garage to arrange again.
it('shows the current garage, still in reorder mode, when the order was made from an older garage', async () => {
  const added = { id: 3, name: 'Trailer' }
  let current = garage
  await openDashboard({ vehicles: () => current })
  fireEvent.click(screen.getByTitle(dashboard.reorderVehicles))
  current = [...garage, added]
  api.post.mockRejectedValueOnce({ response: { status: 409, data: { code: 'VEHICLE_ORDER_CHANGED', order: [1, 2, 3] } } })

  const shown = vi.spyOn(toast, 'error')
  await save()

  expect(await screen.findByRole('heading', { name: 'Trailer' })).toBeTruthy()
  expect(shown).toHaveBeenCalledWith(dashboard.reorderChanged)
  expect(screen.queryByTitle(dashboard.reorderVehicles)).toBeNull()
})

// FIX-178: the card's actions are their own controls after the card link, not buttons inside it.
it('places each garage card action after the card link, outside it', async () => {
  await openDashboard()
  for (const name of [common.edit, common.details, common.delete]) {
    const controls = screen.getAllByTitle(name)
    expect(controls.every(control => control.closest('a') === null)).toBe(true)
  }
  const card = screen.getByRole('heading', { name: 'Van' }).closest('a')
  const order = [...card.parentElement.querySelectorAll('a, button')].map(element => element.title || 'link')
  expect(order).toEqual(['link', common.edit, common.details, common.delete])
})
