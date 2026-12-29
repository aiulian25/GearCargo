import { displayVolumeToLiters } from './fuelEconomy'

// Keep receipt decimals exact up to the one rounding step at each boundary.
// Nanolitres represent both gallon definitions exactly. Quantities and prices
// have up to three decimal places on the source receipt.
const litre = 1000000000n
const factor = user => BigInt(Math.round(displayVolumeToLiters(1, user) * Number(litre)))
const round = (n, d) => (n + d / 2n) / d

function decimal(value, places) {
  const [whole, fraction = ''] = String(value).split('.')
  if (!/^\d{0,10}(?:\.\d{1,3})?$/.test(value) || !value || fraction.length > places) return null
  return BigInt(whole + fraction.padEnd(places, '0'))
}

export function reviewedFuel(receipt, user) {
  const source = factor({ volume_unit: receipt.unit })
  const display = factor(user)
  const quantity = decimal(receipt.fuelVolume, 3)
  const price = decimal(receipt.unitPrice, 3)
  // A hundredth of a litre is smaller than half a hundredth of a gallon.
  // Show an extra place for small fills instead of pre-filling zero.
  const volumeInput = quantity
    ? Number(round(quantity * source, display * 10n)) / 100 || Number(round(quantity * source, display)) / 1000
    : ''
  const priceInput = price ? Number(round(price * display, source)) / 1000 : ''

  function read({ liters, price_per_liter, total_cost }) {
    // Rounding the display and converting it back can change a receipt by
    // several cents. Resolve each edited field independently in its own unit.
    const keepVolume = liters !== '' && quantity && Number(liters) === volumeInput
    const keepPrice = price_per_liter !== '' && price && Number(price_per_liter) === priceInput
    const v = keepVolume ? quantity : decimal(liters, 3)
    const p = keepPrice ? price : decimal(price_per_liter, 3)
    const volumeUnit = keepVolume ? source : display
    const priceUnit = keepPrice ? source : display
    const total = decimal(total_cost, 2)
    const storedVolume = v ? Number(round(v * volumeUnit, 10n * litre)) / 100 : null
    const storedPrice = p ? Number(round(p * litre, priceUnit)) / 1000 : null
    // Thousandths × thousandths → cents, with half-cent ties rounded up.
    const calculated = v && p ? round(v * p * volumeUnit, 10000n * priceUnit) : null
    return {
      liters: storedVolume,
      price_per_liter: storedPrice,
      validVolume: Number(liters) > 0 && storedVolume > 0 && storedVolume < 1e6,
      validPrice: price_per_liter === '' || (storedPrice > 0 && storedPrice < 1000),
      validTotal: total > 0n && total < 10000000000n,
      difference: total > 0n && calculated !== null && calculated !== total
        ? { calculated: Number(calculated) / 100, delta: Math.abs(Number(calculated - total)) / 100 }
        : null,
    }
  }
  const displayUnit = { volume_unit: user?.volume_unit, country_preference: user?.country_preference, currency: user?.currency }
  return { volumeInput, priceInput, displayUnit, read }
}
