const MINIMUM_FILLS_TO_RANK = 2

export const stationKey = station => `${station.name}|${station.currency || ''}`

// Best value = lowest average price among stations visited at least twice,
// ranked only against prices recorded in the same currency.
export function bestValueKeys(stations) {
  const bestByCurrency = new Map()
  for (const station of stations) {
    const rankable = station.currency && station.fills >= MINIMUM_FILLS_TO_RANK && station.avg_price != null
    if (!rankable) continue
    const best = bestByCurrency.get(station.currency)
    if (!best || station.avg_price < best.avg_price) bestByCurrency.set(station.currency, station)
  }
  return new Set([...bestByCurrency.values()].map(stationKey))
}
