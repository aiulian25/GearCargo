import { FUEL_PRICE_CACHE_MAX_AGE_MS, FUEL_PRICE_CACHE_STORAGE_KEY } from '../config/fuelPrices'
import { requireCurrentIdentity } from './offlineIdentity'
import { sameIdentity } from './offlinePolicy'

/**
 * This device's copy of the last fuel-price answer: { settingsKey, prices, history, fetchedAt }.
 * It belongs to one account and one set of location settings; any other reader gets null.
 */
export function readFuelPriceCopy(identity, settingsKey) {
  try {
    const { identity: owner, ...copy } = JSON.parse(localStorage.getItem(FUEL_PRICE_CACHE_STORAGE_KEY)) ?? {}
    const complete = copy.prices && Number.isFinite(copy.fetchedAt)
    const usable = complete && sameIdentity(owner, identity) && copy.settingsKey === settingsKey
    return usable ? copy : null
  } catch {
    localStorage.removeItem(FUEL_PRICE_CACHE_STORAGE_KEY)
    return null
  }
}

export async function saveFuelPriceCopy(identity, copy) {
  try {
    await requireCurrentIdentity(identity)
    localStorage.setItem(FUEL_PRICE_CACHE_STORAGE_KEY, JSON.stringify({ ...copy, identity }))
  } catch {
    // Signed out or switched account while the answer was on its way, or storage is full:
    // nothing is kept, and the next landing asks the server again.
  }
}

/**
 * When the server gave this answer, by this device's clock. The older of the two stamps: an answer
 * the service worker replays offline keeps its real age, and a device clock that runs behind the
 * server's cannot date an answer in the future.
 */
export function answeredAt(prices, now = Date.now()) {
  const serverTime = Date.parse(prices.fetched_at)
  return Number.isNaN(serverTime) ? now : Math.min(serverTime, now)
}

/** Milliseconds until the server should be asked again; zero or less means now. */
export function fuelPriceCopyFreshFor(copy, now = Date.now()) {
  if (!copy) return 0
  // A device clock set back since the answer cannot stretch the day.
  const age = Math.max(now - copy.fetchedAt, 0)
  return FUEL_PRICE_CACHE_MAX_AGE_MS - age
}
