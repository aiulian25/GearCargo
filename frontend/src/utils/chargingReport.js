import { localeFor } from './dateFormat'

// Preserve the API's decimal strings, including three decimal places for kWh and
// source currency. Reports already account for fees in the effective bill.
function fixed(value, language, digits) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return null
  return new Intl.NumberFormat(localeFor(language), {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(value)
}

export function formatEnergy(value, language) {
  const amount = fixed(value, language, 3)
  return amount == null ? '—' : amount + ' kWh'
}

export function formatFee({ amount, currency }, language, unknownCurrency) {
  const number = fixed(amount, language, 2)
  return number == null ? '—' : number + ' ' + (currency || unknownCurrency)
}
