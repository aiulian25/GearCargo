import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useFuelPrices } from '../hooks/useFuelPrices'
import { externalApi } from '../services/api'
import { FUEL_PRICE_CACHE_MAX_AGE_MS, FUEL_PRICE_CACHE_STORAGE_KEY } from '../config/fuelPrices'
import {
  LOCATION_CACHE_STORAGE_KEY, LOCATION_CONSENT_DEFERRED_AT_STORAGE_KEY,
  LOCATION_CONSENT_GRANTED, LOCATION_CONSENT_STORAGE_KEY,
} from '../config/location'

vi.mock('../services/api', () => ({ externalApi: { getFuelPrices: vi.fn(), history: vi.fn() } }))
vi.mock('../utils/offlineIdentity', () => {
  const owner = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
  return { getBoundIdentity: () => owner, requireCurrentIdentity: async () => owner }
})

const device = { location_auto_detect: true }
const saved = { location_auto_detect: false }
const getCurrentPosition = vi.fn()
const answer = { data: { country: 'UK', prices: { diesel: 1.47 } } }
const trend = { data: { points: [{ diesel: 1.46 }] } }
const position = { coords: { latitude: 51.51, longitude: -0.13 } }

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true })
  externalApi.getFuelPrices.mockResolvedValue(answer)
  externalApi.history.mockResolvedValue(trend)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.useRealTimers()
})

function prices(user = saved) {
  const { result, rerender } = renderHook(
    props => useFuelPrices(props.account, 'en', props.enabled),
    { initialProps: { enabled: false, account: user } },
  )
  const display = (enabled, account = user) => act(async () => rerender({ enabled, account }))
  return { result, display }
}

it('waits for the widget to be enabled before offering location consent', async () => {
  const { result, display } = prices(device)
  expect(result.current.consentPending).toBe(false)
  await display(true)
  expect(result.current.consentPending).toBe(true)
  expect(getCurrentPosition).not.toHaveBeenCalled()
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()
  await act(async () => result.current.deferLocation())
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.history).toHaveBeenCalledTimes(1)
})

it('reads the device once per lookup, ignoring a late position after hiding prices', async () => {
  localStorage.setItem(LOCATION_CONSENT_STORAGE_KEY, LOCATION_CONSENT_GRANTED)
  const { display } = prices(device)
  expect(getCurrentPosition).not.toHaveBeenCalled()
  await display(true)
  await display(true, { ...device, dashboard_layout: {} })
  expect(getCurrentPosition).toHaveBeenCalledTimes(1)
  await display(false)
  await act(async () => getCurrentPosition.mock.calls[0][0](position))
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()
  expect(localStorage.getItem(LOCATION_CACHE_STORAGE_KEY)).toBeNull()
  await display(true)
  await act(async () => getCurrentPosition.mock.calls[1][0](position))
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.history).toHaveBeenCalledTimes(1)
})

it('honours a deferral made in another tab while the widget was hidden', async () => {
  localStorage.setItem(LOCATION_CONSENT_STORAGE_KEY, LOCATION_CONSENT_GRANTED)
  const { result, display } = prices(device)
  localStorage.removeItem(LOCATION_CONSENT_STORAGE_KEY)
  localStorage.setItem(LOCATION_CONSENT_DEFERRED_AT_STORAGE_KEY, String(Date.now()))
  await display(true)
  expect(result.current.consentPending).toBe(false)
  expect(getCurrentPosition).not.toHaveBeenCalled()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.getFuelPrices).toHaveBeenCalledWith('UK', 'United Kingdom', null, null, false, expect.any(AbortSignal))
})

it('stops the daily timer while hidden, reuses a fresh copy and refreshes an expired one once', async () => {
  const { result, display } = prices()
  await act(async () => { result.current.retry(); result.current.refresh() })
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const cancel = vi.spyOn(globalThis, 'clearTimeout')
  await display(true)
  const daily = schedule.mock.calls.findIndex(([, ms]) => ms === FUEL_PRICE_CACHE_MAX_AGE_MS)
  expect(daily).toBeGreaterThanOrEqual(0)
  await display(false)
  expect(cancel).toHaveBeenCalledWith(schedule.mock.results[daily].value)
  await display(true)
  expect(result.current.prices).toEqual(answer.data)
  expect(result.current.history).toEqual(trend.data)
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  await display(false)
  await act(async () => vi.advanceTimersByTimeAsync(FUEL_PRICE_CACHE_MAX_AGE_MS))
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  await display(true)
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(2)
  expect(externalApi.history).toHaveBeenCalledTimes(2)
})

it.each(['prices', 'history'])('aborts pending %s on hide and ignores a late answer', async stage => {
  const waiting = stage === 'prices' ? externalApi.getFuelPrices : externalApi.history
  let finish
  waiting.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { result, display } = prices()
  await display(true)
  const signal = waiting.mock.calls[0].at(-1)
  expect(signal.aborted).toBe(false)
  await display(false)
  expect(signal.aborted).toBe(true)
  await act(async () => finish(stage === 'prices' ? answer : trend))
  expect(result.current.prices).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  expect(externalApi.history).toHaveBeenCalledTimes(stage === 'prices' ? 0 : 1)
  expect(localStorage.getItem(FUEL_PRICE_CACHE_STORAGE_KEY)).toBeNull()
  await display(true)
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(2)
  expect(result.current.history).toEqual(trend.data)
})
