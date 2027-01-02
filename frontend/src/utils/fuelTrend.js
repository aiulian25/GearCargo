// The dashboard's fuel price change "vs last month": the latest observed price against the one
// observed about four weeks before it. The fifth-last value was used whatever its date, so gaps in
// the history compared 70 or 7 days and could reverse the direction (FIX-260).
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
export const COMPARISON_DAYS = 28
// How far from four weeks a comparison point may be. Outside it the change is not shown.
export const COMPARISON_TOLERANCE_DAYS = 7

const dayNumber = isoDate => Date.UTC(...isoDate.split('-').map((part, index) => Number(part) - (index === 1 ? 1 : 0))) / DAY_MILLISECONDS

/** { values, deltaPct } for one grade: the sparkline's values, and the change or null when no point fits. */
export function fuelTrend(history, grade) {
  const observed = (history?.points || [])
    .filter(point => point[grade] != null && point.price_date)
    .sort((first, second) => first.price_date.localeCompare(second.price_date))
  const values = observed.map(point => point[grade])
  if (values.length < 2) return null
  const latest = observed[observed.length - 1]
  const target = dayNumber(latest.price_date) - COMPARISON_DAYS
  const candidates = observed.slice(0, -1)
    .map(point => ({ point, distance: Math.abs(dayNumber(point.price_date) - target) }))
    .filter(({ distance }) => distance <= COMPARISON_TOLERANCE_DAYS)
    .sort((first, second) => first.distance - second.distance)
  const prior = candidates[0]?.point[grade]
  const deltaPct = prior ? ((latest[grade] - prior) / prior) * 100 : null
  return { values, deltaPct }
}
