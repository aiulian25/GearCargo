/** Dashboard fuel prices: this device's copy of the server's last answer. */

// Identity-scoped and cleared at sign-out by utils/privateStorage.js;
// browser-tests/privateStorageLifecycle.mjs checks this literal.
export const FUEL_PRICE_CACHE_STORAGE_KEY = 'gearcargo_fuel_prices'

// GOV.UK and the EU bulletin publish weekly, so a landing within a day shows the copy and sends nothing.
export const FUEL_PRICE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
