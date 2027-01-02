// FIX-260: the change "vs last month" compares dated prices about four weeks apart.
import { expect, it } from 'vitest'
import { fuelTrend } from '../utils/fuelTrend'

const history = rows => ({ points: rows.map(([price_date, petrol]) => ({ price_date, petrol })) })
const rounded = trend => trend.deltaPct == null ? null : Math.round(trend.deltaPct * 100) / 100

it('compares the latest price with the one four weeks earlier, not the oldest of the last five', () => {
  const trend = fuelTrend(history([['2026-10-22', 1.0], ['2026-11-12', 1.1], ['2026-12-03', 1.4], ['2026-12-24', 1.5], ['2026-12-31', 1.35]]), 'petrol')

  expect(rounded(trend)).toBe(-3.57)
  expect(trend.values).toEqual([1.0, 1.1, 1.4, 1.5, 1.35])
})

it('shows no change when no price lies near four weeks earlier, but keeps the sparkline', () => {
  const trend = fuelTrend(history([['2026-12-24', 1.5], ['2026-12-31', 1.35]]), 'petrol')

  expect(trend.deltaPct).toBeNull()
  expect(trend.values).toEqual([1.5, 1.35])
})

it('reads five weekly points the same as before', () => {
  const trend = fuelTrend(history([['2026-12-03', 1.4], ['2026-12-10', 1.39], ['2026-12-17', 1.38], ['2026-12-24', 1.37], ['2026-12-31', 1.35]]), 'petrol')

  expect(rounded(trend)).toBe(-3.57)
})

it('leaves out weeks without the grade and orders the points by date', () => {
  const trend = fuelTrend({ points: [
    { price_date: '2026-12-31', petrol: 1.35 }, { price_date: '2026-12-17', petrol: null }, { price_date: '2026-12-02', petrol: 1.5 },
  ] }, 'petrol')

  expect(trend.values).toEqual([1.5, 1.35])
  expect(rounded(trend)).toBe(-10)
})

it('has no trend with fewer than two prices', () => {
  expect(fuelTrend(history([['2026-12-31', 1.35]]), 'petrol')).toBeNull()
  expect(fuelTrend(null, 'petrol')).toBeNull()
})
