// FIX-023: station prices are ranked only within one recorded currency.
import { describe, it, expect } from 'vitest'
import { bestValueKeys, stationKey } from '../utils/stationComparison'

const station = (name, currency, avg_price, fills = 2) => ({ name, currency, avg_price, fills })

describe('bestValueKeys', () => {
  it('keeps the single-currency ranking: lowest average among stations with two fills', () => {
    const stations = [station('Shell', 'GBP', 1.55), station('Costco', 'GBP', 1.35), station('Once', 'GBP', 1.1, 1)]
    expect([...bestValueKeys(stations)]).toEqual(['Costco|GBP'])
  })

  it('never ranks a price in one currency against another', () => {
    const stations = [station('Shell', 'GBP', 1.55), station('Repsol', 'EUR', 1.4), station('Cepsa', 'EUR', 1.7)]
    // 1.40 EUR is not "cheaper" than 1.55 GBP: each currency has its own best.
    expect(bestValueKeys(stations)).toEqual(new Set(['Shell|GBP', 'Repsol|EUR']))
  })

  it('leaves a price with no recorded currency unranked', () => {
    const stations = [station('Old import', null, 0.9), station('Shell', 'GBP', 1.55)]
    expect([...bestValueKeys(stations)]).toEqual(['Shell|GBP'])
  })

  it('tells one station in two currencies apart', () => {
    expect(stationKey(station('Border', 'GBP', 1))).not.toBe(stationKey(station('Border', 'EUR', 2)))
  })
})
