// FIX-147: the switch says On only when the browser and the server both hold this device's subscription.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { usePushNotifications } from '../hooks/usePushNotifications'
import { pushApi } from '../services/api'

vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../services/api', () => ({ pushApi: {
  getVapidKey: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), isRegistered: vi.fn(), test: vi.fn(),
} }))

const ENDPOINT = 'https://push.example.invalid/send/this-device'
const unavailable = () => Object.assign(new Error('Service unavailable'), { response: { status: 503 } })
const missing = () => Object.assign(new Error('Not found'), { response: { status: 404 } })
let browser, server

beforeEach(() => {
  // The browser's side: one subscription or none. The server's side: the endpoints it holds.
  browser = { subscription: null }
  server = new Set()
  const subscription = () => ({ endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT, keys: {} }),
    unsubscribe: vi.fn(async () => { browser.subscription = null; return true }) })
  const pushManager = {
    getSubscription: async () => browser.subscription,
    subscribe: async () => { browser.subscription ??= subscription(); return browser.subscription },
  }
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: async () => 'granted' })
  vi.stubGlobal('PushManager', class {})
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve({ pushManager }) } })
  pushApi.getVapidKey.mockResolvedValue({ data: { public_key: 'AAAA' } })
  pushApi.subscribe.mockImplementation(async ({ endpoint }) => { server.add(endpoint); return { data: {} } })
  pushApi.unsubscribe.mockImplementation(async endpoint => { if (!server.delete(endpoint)) throw missing(); return { data: {} } })
  pushApi.isRegistered.mockImplementation(async endpoint => ({ data: { registered: server.has(endpoint) } }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); delete navigator.serviceWorker })

async function mount() {
  const view = renderHook(() => usePushNotifications())
  await act(async () => {})
  return view
}
const shown = view => ({ on: view.result.current.isSubscribed, needsRegistration: view.result.current.needsRegistration,
  unknown: view.result.current.registrationUnknown })
const ON = { on: true, needsRegistration: false, unknown: false }
const OFF = { on: false, needsRegistration: false, unknown: false }
const NOT_REGISTERED = { on: false, needsRegistration: true, unknown: false }

it('agrees through enable, remount and disable', async () => {
  const view = await mount()
  expect(shown(view)).toEqual(OFF)

  await act(async () => { await view.result.current.subscribe() })
  expect(shown(view)).toEqual(ON)
  expect(shown(await mount())).toEqual(ON)

  await act(async () => { await view.result.current.unsubscribe() })
  expect(shown(view)).toEqual(OFF)
  expect(shown(await mount())).toEqual(OFF)
  expect(server.size).toBe(0)
})

it('shows a device the server did not store as not registered, now and after a remount, until a retry succeeds', async () => {
  pushApi.subscribe.mockRejectedValueOnce(unavailable())
  const view = await mount()

  await act(async () => { expect(await view.result.current.subscribe()).toBe(false) })
  expect(shown(view)).toEqual(NOT_REGISTERED)
  const reloaded = await mount()
  expect(shown(reloaded)).toEqual(NOT_REGISTERED)

  await act(async () => { expect(await reloaded.result.current.subscribe()).toBe(true) })
  expect(shown(reloaded)).toEqual(ON)
  expect(server.has(ENDPOINT)).toBe(true)
})

it('stays on when the server cannot be told to stop, and turns off on the retry', async () => {
  const view = await mount()
  await act(async () => { await view.result.current.subscribe() })
  pushApi.unsubscribe.mockRejectedValueOnce(unavailable())

  await act(async () => { expect(await view.result.current.unsubscribe()).toBe(false) })
  expect(shown(view)).toEqual(ON)
  expect(browser.subscription).not.toBeNull()
  expect(shown(await mount())).toEqual(ON)

  await act(async () => { expect(await view.result.current.unsubscribe()).toBe(true) })
  expect(shown(view)).toEqual(OFF)
  expect(server.size).toBe(0)
  expect(browser.subscription).toBeNull()
})

it('turns off a device whose registration the server no longer has', async () => {
  const view = await mount()
  await act(async () => { await view.result.current.subscribe() })
  server.clear()

  await act(async () => { expect(await view.result.current.unsubscribe()).toBe(true) })

  expect(shown(view)).toEqual(OFF)
  expect(browser.subscription).toBeNull()
})

it('does not take another device of the account for this one', async () => {
  server.add('https://push.example.invalid/send/another-device')
  await act(async () => { browser.subscription = await (await navigator.serviceWorker.ready).pushManager.subscribe() })

  expect(shown(await mount())).toEqual(NOT_REGISTERED)
})

it('says the registration is unknown when the server cannot be asked, and checks again on request', async () => {
  const first = await mount()
  await act(async () => { await first.result.current.subscribe() })
  pushApi.isRegistered.mockRejectedValueOnce(unavailable())

  const view = await mount()
  expect(shown(view)).toEqual({ on: false, needsRegistration: false, unknown: true })

  await act(async () => { view.result.current.recheckRegistration() })
  expect(shown(view)).toEqual(ON)
})

it('takes a server from before the check at its word', async () => {
  const first = await mount()
  await act(async () => { await first.result.current.subscribe() })
  pushApi.isRegistered.mockRejectedValue(missing())

  expect(shown(await mount())).toEqual(ON)
})

it('subscribes nothing when permission is denied', async () => {
  vi.stubGlobal('Notification', { permission: 'denied', requestPermission: async () => 'denied' })
  const view = await mount()

  await act(async () => { expect(await view.result.current.subscribe()).toBe(false) })

  expect(shown(view)).toEqual(OFF)
  expect(browser.subscription).toBeNull()
  expect(pushApi.subscribe).not.toHaveBeenCalled()
})
