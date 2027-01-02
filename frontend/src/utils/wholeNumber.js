// FIX-161: parseInt reads the digits before the first character it does not know, so "1e3", which a
// number field accepts and reports as 1000, was saved as 1 and "2e3" as the year 2.

const isBlank = value => value === '' || value === null || value === undefined

// The whole number a field holds: null when it is blank, NaN when what it holds is not a whole number.
export function wholeNumber(value) {
  if (isBlank(value)) return null
  const number = Number(value)
  return Number.isInteger(number) ? number : NaN
}

// For react-hook-form: a field may be blank, or hold a whole number.
export function isWholeNumberOrBlank(value) {
  return !Number.isNaN(wholeNumber(value))
}

// A measurement that is stored without decimals: its full value with the fraction dropped, null when blank.
export function withoutFraction(value) {
  if (isBlank(value)) return null
  return Math.trunc(Number(value))
}

// An odometer reading: a whole number of zero or more, null when blank, NaN otherwise (FIX-085).
export function nonNegativeWholeNumber(value) {
  const number = wholeNumber(value)
  return number < 0 ? NaN : number
}
