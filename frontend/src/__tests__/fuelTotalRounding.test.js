// FIX-188: a fuel total worked out for the person is the one the server would work out.
import { describe, expect, it } from 'vitest'
import { displayPriceToPerLiter, displayVolumeToLiters, editedFuelTotal, inferredFuelTotal } from '../utils/fuelEconomy'

const LITRES = { volume_unit: 'liters' }
const US_GALLONS = { volume_unit: 'gallons_us', country_preference: 'US', currency: 'USD' }
const IMPERIAL_GALLONS = { volume_unit: 'gallons_uk', country_preference: 'GB', currency: 'GBP' }

describe('a total inferred from quantity and unit price', () => {
  it.each([
    [1, 1.005, '1.01'],        // a half cent goes up, as on the server
    [1, 1.004, '1.00'],
    [40, 1.5, '60.00'],
    [33.33, 1.999, '66.63'],   // 66.62667 rounds up
    [-1, 1.005, '-1.01'],      // a refund rounds away from zero too
    [0.01, 0.005, '0.00'],
    [1000, 2.345, '2345.00'],
  ])('%s L at %s is %s', (liters, price, total) => {
    expect(inferredFuelTotal(liters, price)).toBe(total)
  })

  it('uses the stored precision of gallons converted to litres, as the server does', () => {
    const usLitres = displayVolumeToLiters(10, US_GALLONS)
    const usPrice = displayPriceToPerLiter(4.199, US_GALLONS)
    expect([usLitres.toFixed(2), usPrice.toFixed(3)]).toEqual(['37.85', '1.109'])
    expect(inferredFuelTotal(usLitres, usPrice)).toBe('41.98')

    const imperialLitres = displayVolumeToLiters(10, IMPERIAL_GALLONS)
    const imperialPrice = displayPriceToPerLiter(6.5, IMPERIAL_GALLONS)
    expect(inferredFuelTotal(imperialLitres, imperialPrice)).toBe(
      inferredFuelTotal(Number(imperialLitres.toFixed(2)), Number(imperialPrice.toFixed(3))))
  })

  it('gives the vehicle form the same total for the same input', () => {
    expect(editedFuelTotal({ liters: '1', price_per_liter: '1.005' }, LITRES, null, null)).toBe('1.01')
    expect(editedFuelTotal({ liters: '10', price_per_liter: '4.199' }, US_GALLONS, null, null)).toBe('41.98')
  })
})
