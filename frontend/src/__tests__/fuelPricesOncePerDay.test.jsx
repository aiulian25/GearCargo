import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { translations } from '../i18n/translations'
import Dashboard from '../pages/Dashboard'
import { externalApi } from '../services/api'
import { clearPrivatePageStorage } from '../utils/privateStorage'
import { FUEL_PRICE_CACHE_MAX_AGE_MS, FUEL_PRICE_CACHE_STORAGE_KEY } from '../config/fuelPrices'
import { LOCATION_CACHE_STORAGE_KEY, LOCATION_CONSENT_GRANTED, LOCATION_CONSENT_STORAGE_KEY } from '../config/location'

// The dashboard used to read the position and ask the server for prices and their history on every
// landing, every 30 minutes and on every return to the tab, for prices that are published weekly.

// Stable across renders, like the real contexts: the Dashboard's effects depend on them.
const { session, locale, auth, currency } = vi.hoisted(() => ({
  session: { identity: null },
  locale: { language: 'en' },
  auth: { user: null },
  currency: { formatCurrency: String },
}))

vi.mock('../contexts/LanguageContext', () => {
  const t = key => {
    const value = key.split('.').reduce((object, part) => object?.[part], translations[locale.language])
    if (typeof value !== 'string') throw new Error(`Missing translation: ${key}`)
    return value
  }
  return { useTranslation: () => ({ language: locale.language, t }), useCurrency: () => currency }
})
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../services/api', () => {
  const answer = data => () => Promise.resolve({ data })
  return {
    vehicleApi: { getAll: answer({ vehicles: [] }), getRecentTransactions: answer({ transactions: [] }) },
    externalApi: { getFuelPrices: vi.fn(), history: vi.fn() },
    insuranceApi: { getBadges: answer({ badges: [] }) },
    dueApi: { get: answer({ items: [] }) },
  }
})
vi.mock('../utils/offlineIdentity', () => ({
  getBoundIdentity: () => session.identity,
  requireCurrentIdentity: async expected => {
    if (expected !== session.identity) throw new Error('Sign-in changed.')
    return expected
  },
}))

const ACCOUNT = { owner_id: 7, owner_key: 'a'.repeat(64), generation: 'b'.repeat(64) }
const OTHER_ACCOUNT = { owner_id: 8, owner_key: 'c'.repeat(64), generation: 'd'.repeat(64) }
// Auto-detect off and no saved coordinates: a request needs no position.
const UK_USER = { location_auto_detect: false, country_preference: 'UK' }
const DEVICE_POSITION_USER = { location_auto_detect: true, country_preference: 'UK' }
const DEVICE_COORDINATES = { latitude: 51.51, longitude: -0.13 }
const KEPT_PRICE = 1.459
const NEW_PRICE = 1.502
// Weekly points with their dates, as the history answer gives them.
const WEEK_DATES = ['2026-12-03', '2026-12-10', '2026-12-17', '2026-12-24', '2026-12-31']
const RISING_WEEKS = [1.4, 1.41, 1.42, 1.43, 1.459].map((diesel, week) => ({ price_date: WEEK_DATES[week], diesel }))
const ONE_MINUTE_MS = 60 * 1000
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS
const HOURS_SHOWN = 5
const getCurrentPosition = vi.fn()

const priceText = price => `${price}/L`
const pricesAnswer = (diesel, fields = {}) => ({
  data: {
    location: 'United Kingdom', country: 'UK', currency_code: 'GBP',
    prices: { diesel, petrol: null, lpg: null }, fetched_at: new Date().toISOString(), ...fields,
  },
})
const answerWith = (diesel, fields) => externalApi.getFuelPrices.mockImplementation(async () => pricesAnswer(diesel, fields))
const keptCopy = () => JSON.parse(localStorage.getItem(FUEL_PRICE_CACHE_STORAGE_KEY))
const makeCopyOlderBy = milliseconds => {
  const copy = keptCopy()
  localStorage.setItem(FUEL_PRICE_CACHE_STORAGE_KEY, JSON.stringify({ ...copy, fetchedAt: copy.fetchedAt - milliseconds }))
}

function waitingAnswer() {
  let arrive
  const answer = new Promise(resolve => { arrive = resolve })
  externalApi.getFuelPrices.mockImplementation(() => answer)
  return diesel => act(async () => arrive(pricesAnswer(diesel)))
}

async function land() {
  let view
  await act(async () => { view = render(<MemoryRouter><Dashboard /></MemoryRouter>) })
  return view
}

/** A first landing that kept its answer on this device; the page is then left and the request counts reset. */
async function landOnceAndLeave() {
  const view = await land()
  await screen.findByText(priceText(KEPT_PRICE))
  await waitFor(() => expect(keptCopy()?.history).toBeTruthy())
  view.unmount()
  vi.clearAllMocks()
}

beforeEach(() => {
  session.identity = ACCOUNT
  auth.user = UK_USER
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true })
  getCurrentPosition.mockImplementation(succeed => succeed({ coords: DEVICE_COORDINATES }))
  answerWith(KEPT_PRICE)
  externalApi.history.mockImplementation(async () => ({ data: { country: 'UK', points: RISING_WEEKS } }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  localStorage.clear()
  locale.language = 'en'
})

it('asks once on a first landing and keeps the answer for this account', async () => {
  await land()
  await screen.findByText(priceText(KEPT_PRICE))
  await waitFor(() => expect(keptCopy()?.history).toBeTruthy())

  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.history).toHaveBeenCalledTimes(1)
  expect(keptCopy()).toMatchObject({ identity: ACCOUNT, prices: { country: 'UK', prices: { diesel: KEPT_PRICE } } })
})

it('a landing within a day shows the kept prices and history without a request or a position read', async () => {
  auth.user = DEVICE_POSITION_USER
  localStorage.setItem(LOCATION_CONSENT_STORAGE_KEY, LOCATION_CONSENT_GRANTED)
  const view = await land()
  await screen.findByText(priceText(KEPT_PRICE))
  await waitFor(() => expect(keptCopy()?.history).toBeTruthy())
  expect(externalApi.getFuelPrices).toHaveBeenCalledWith(
    'UK', 'United Kingdom', DEVICE_COORDINATES.latitude, DEVICE_COORDINATES.longitude, false, expect.any(AbortSignal))
  view.unmount()
  vi.clearAllMocks()
  // The saved position lasts ten minutes; without it a request would have to read the device again.
  localStorage.removeItem(LOCATION_CACHE_STORAGE_KEY)

  await land()

  expect(await screen.findByText(priceText(KEPT_PRICE))).toBeTruthy()
  expect(screen.getByText(new RegExp(translations.en.fuelPrices.trendVsMonth))).toBeTruthy()
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()     // was: one request on every landing
  expect(externalApi.history).not.toHaveBeenCalled()           // was: one request on every landing
  expect(getCurrentPosition).not.toHaveBeenCalled()            // was: read when the saved position was ten minutes old
})

it('a copy a day old stays on screen while one request replaces it', async () => {
  await landOnceAndLeave()
  makeCopyOlderBy(FUEL_PRICE_CACHE_MAX_AGE_MS)
  const arriveWith = waitingAnswer()

  await land()

  expect(await screen.findByText(priceText(KEPT_PRICE))).toBeTruthy()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  await arriveWith(NEW_PRICE)
  expect(await screen.findByText(priceText(NEW_PRICE))).toBeTruthy()
  await waitFor(() => expect(keptCopy().prices.prices.diesel).toBe(NEW_PRICE))
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
})

it('a page left open asks again when its copy turns a day old, not every 30 minutes or on return to the tab', async () => {
  vi.useFakeTimers()
  const pass = milliseconds => act(async () => { await vi.advanceTimersByTimeAsync(milliseconds) })
  await land()
  await pass(ONE_MINUTE_MS)
  expect(screen.getByText(priceText(KEPT_PRICE))).toBeTruthy()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)

  await pass(FUEL_PRICE_CACHE_MAX_AGE_MS - 2 * ONE_MINUTE_MS)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)   // was: 48 requests by now, and one more for the tab

  await pass(2 * ONE_MINUTE_MS)
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(2)
})

it('never shows one account\'s copy to another account', async () => {
  await landOnceAndLeave()
  session.identity = OTHER_ACCOUNT
  const arriveWith = waitingAnswer()

  await land()

  await screen.findByRole('heading', { name: translations.en.fuelPrices.title })
  expect(screen.queryByText(priceText(KEPT_PRICE))).toBeNull()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  await arriveWith(NEW_PRICE)
  await waitFor(() => expect(keptCopy()).toMatchObject({ identity: OTHER_ACCOUNT, prices: { prices: { diesel: NEW_PRICE } } }))
})

it('does not keep an answer that arrives after the account signed out', async () => {
  const arriveWith = waitingAnswer()
  await land()
  await waitFor(() => expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1))
  session.identity = null

  await arriveWith(NEW_PRICE)
  await screen.findByText(new RegExp(translations.en.fuelPrices.trendVsMonth))
  await act(async () => { await new Promise(resolve => setTimeout(resolve)) })

  expect(keptCopy()).toBeNull()
})

it('sign-out removes the kept copy', async () => {
  await landOnceAndLeave()
  expect(keptCopy()).not.toBeNull()

  clearPrivatePageStorage()

  expect(keptCopy()).toBeNull()
})

it.each([
  ['country', { ...UK_USER, country_preference: 'RO' }, ['RO', 'Romania', null, null, false]],
  ['saved location', { ...UK_USER, location_lat: 44.43, location_lon: 26.1 }, ['UK', 'United Kingdom', 44.43, 26.1, false]],
])('a changed %s setting asks again instead of showing the kept answer', async (_setting, changedUser, request) => {
  await landOnceAndLeave()
  auth.user = changedUser
  waitingAnswer()

  await land()

  await screen.findByRole('heading', { name: translations.en.fuelPrices.title })
  expect(screen.queryByText(priceText(KEPT_PRICE))).toBeNull()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.getFuelPrices).toHaveBeenCalledWith(...request, expect.any(AbortSignal))
})

it('the refresh button asks the server to download again and shows its answer', async () => {
  await landOnceAndLeave()
  await land()
  await screen.findByText(priceText(KEPT_PRICE))
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()
  answerWith(NEW_PRICE)

  fireEvent.click(screen.getByTitle(translations.en.fuelPrices.refresh))

  expect(await screen.findByText(priceText(NEW_PRICE))).toBeTruthy()
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  expect(externalApi.getFuelPrices).toHaveBeenCalledWith('UK', 'United Kingdom', null, null, true, expect.any(AbortSignal))
})

it('an answer replayed from the offline cache is shown once but does not count as fresh', async () => {
  const twoDaysAgo = new Date(Date.now() - 2 * FUEL_PRICE_CACHE_MAX_AGE_MS).toISOString()
  answerWith(KEPT_PRICE, { fetched_at: twoDaysAgo })
  const view = await land()
  await screen.findByText(priceText(KEPT_PRICE))
  await waitFor(() => expect(keptCopy()?.history).toBeTruthy())
  expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1)
  view.unmount()
  vi.clearAllMocks()

  await land()

  await screen.findByText(priceText(KEPT_PRICE))
  await waitFor(() => expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1))
})

it('a device clock behind the server\'s still keeps the answer for the day', async () => {
  const anHourAhead = new Date(Date.now() + ONE_HOUR_MS).toISOString()
  answerWith(KEPT_PRICE, { fetched_at: anHourAhead })
  await landOnceAndLeave()

  await land()

  await screen.findByText(priceText(KEPT_PRICE))
  expect(externalApi.getFuelPrices).not.toHaveBeenCalled()
})

it('keeps showing an old copy when the server cannot be reached, and asks again on the next landing', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await landOnceAndLeave()
  makeCopyOlderBy(FUEL_PRICE_CACHE_MAX_AGE_MS)
  externalApi.getFuelPrices.mockRejectedValue(new Error('offline'))

  const view = await land()
  expect(await screen.findByText(priceText(KEPT_PRICE))).toBeTruthy()
  await waitFor(() => expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(1))
  expect(screen.queryByText(translations.en.serviceError.fuelTitle)).toBeNull()
  view.unmount()

  await land()
  await waitFor(() => expect(externalApi.getFuelPrices).toHaveBeenCalledTimes(2))
})

it.each(['en', 'ro', 'es'])('says how many hours ago the kept prices arrived (%s)', async language => {
  locale.language = language
  await landOnceAndLeave()
  makeCopyOlderBy(HOURS_SHOWN * ONE_HOUR_MS + ONE_MINUTE_MS)

  await land()

  const label = translations[language].fuelPrices.updatedHoursAgo.replace('{n}', HOURS_SHOWN)
  expect(await screen.findByText(label)).toBeTruthy()
})
