import { useCallback, useEffect, useState } from 'react'
import { externalApi } from '../services/api'
import { FALLBACK_COUNTRY } from '../config/location'
import { countryName } from '../utils/countryName'
import { answeredAt, fuelPriceCopyFreshFor, readFuelPriceCopy, saveFuelPriceCopy } from '../utils/fuelPriceCache'
import { getBoundIdentity } from '../utils/offlineIdentity'
import { useUserLocation } from './useUserLocation'

// Why the server is being asked: on its own, after a failure, or by the refresh button,
// which also asks the server to download from the source again.
const ROUTINE = 'routine'
const RETRY = 'retry'
const FORCED = 'forced'

// An answer is for one country preference, language (the place name is translated) and position
// source. Under any other settings it is not this device's answer.
function settingsKeyOf(user, country, language, positionSource) {
  return JSON.stringify([country, language, positionSource, user?.location_lat ?? null, user?.location_lon ?? null])
}

async function weeklyHistory(country, signal) {
  try {
    return (await externalApi.history(country, undefined, signal)).data
  } catch {
    // The widget shows prices without their sparklines.
    return null
  }
}

/**
 * Dashboard fuel prices. This device keeps the server's last answer for a day and shows it on
 * landing. The position is read and the server asked only when that copy is missing or a day old,
 * when the account's location settings change, or when refresh is pressed.
 */
export function useFuelPrices(user, language, enabled = true) {
  // The server uses these when there are no coordinates or its lookup is skipped, as VehicleDetail does,
  // so the label always names the country whose prices are shown.
  const country = user?.country_preference || FALLBACK_COUNTRY
  const countryLabel = countryName(country, language)
  const [pending, setPending] = useState(null)
  const { userLocation, positionSource, ...locationPrompt } = useUserLocation(user, enabled && pending !== null)
  const settingsKey = settingsKeyOf(user, country, language, positionSource)
  const [shown, setShown] = useState(null)
  const [error, setError] = useState(false)
  const askRoutinely = useCallback(() => setPending(current => current ?? ROUTINE), [])

  // Showing prices again is a new landing. Restore only a matching copy, and
  // check its real age in case it expired while the widget was hidden.
  useEffect(() => {
    const copy = enabled ? readFuelPriceCopy(getBoundIdentity(), settingsKey) : null
    setShown(copy)
    setError(false)
    if (enabled && fuelPriceCopyFreshFor(copy) <= 0) askRoutinely()
    else setPending(null)
  }, [enabled, settingsKey, askRoutinely])

  // The page stayed open until the copy on screen became a day old. A copy that arrives already
  // that old (replayed offline) sets no timer, so it cannot start a loop of requests.
  useEffect(() => {
    const freshFor = enabled && shown?.settingsKey === settingsKey ? fuelPriceCopyFreshFor(shown) : 0
    if (freshFor <= 0) return
    const timer = setTimeout(askRoutinely, freshFor)
    return () => clearTimeout(timer)
  }, [enabled, shown, settingsKey, askRoutinely])

  const positionKnown = userLocation !== null
  const { lat = null, lon = null } = userLocation ?? {}
  // The server turns coordinates into a country and place name, so the browser never calls a geocoder.
  useEffect(() => {
    if (!enabled || !pending || !positionKnown) return
    const identity = getBoundIdentity()
    const controller = new AbortController()
    const { signal } = controller
    const askServer = async () => {
      try {
        const { data: prices } = await externalApi.getFuelPrices(country, countryLabel, lat, lon, pending === FORCED, signal)
        if (signal.aborted) return
        const answered = { settingsKey, prices, fetchedAt: answeredAt(prices) }
        // Prices first: the history on screen stays until its own answer arrives, if it is for the same country.
        setShown(current => ({ ...answered, history: current?.prices.country === prices.country ? current.history : null }))
        setError(false)
        const copy = { ...answered, history: await weeklyHistory(prices.country, signal) }
        if (signal.aborted) return
        setShown(copy)
        saveFuelPriceCopy(identity, copy)
      } catch (failure) {
        if (signal.aborted) return
        console.error('Fuel price fetch failed:', failure)
        setError(true)
      } finally {
        if (!signal.aborted) setPending(null)
      }
    }
    askServer()
    return () => controller.abort()
  }, [enabled, pending, positionKnown, lat, lon, country, countryLabel, settingsKey])

  const refresh = useCallback(() => { if (enabled) setPending(FORCED) }, [enabled])
  const retry = useCallback(() => { if (enabled) setPending(current => current ?? RETRY) }, [enabled])

  return {
    prices: shown?.prices ?? null,
    history: shown?.history ?? null,
    fetchedAt: shown?.fetchedAt ?? null,
    error,
    refreshing: pending === FORCED,
    retrying: pending === RETRY,
    refresh,
    retry,
    ...locationPrompt,
    consentPending: enabled && locationPrompt.consentPending,
  }
}
