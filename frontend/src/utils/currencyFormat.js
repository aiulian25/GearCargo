import { localeFor } from './dateFormat'

/** Prices per litre and per distance keep cents even in zero-decimal currencies. */
export const UNIT_PRICE_FRACTION_DIGITS = 2
const FALLBACK_FRACTION_DIGITS = 2
// ISO 4217 gives HUF two minor units, but fillér coins were withdrawn in 1999 and everyday prices are whole forints.
const WHOLE_UNIT_CURRENCIES = new Set(['HUF'])
const WHOLE_UNIT_FRACTION_DIGITS = 0

function fixedFractionDigits(currency, decimals) {
  if (decimals != null) return decimals
  if (WHOLE_UNIT_CURRENCIES.has(currency)) return WHOLE_UNIT_FRACTION_DIGITS
  return null
}

/** The short sign written beside an amount ("£", "€", "lei"), or the code when it has none. */
export function currencySymbol(currency, language) {
  try {
    return new Intl.NumberFormat(localeFor(language), { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
      .formatToParts(0).find(part => part.type === 'currency').value
  } catch {
    return currency || ''
  }
}

/**
 * An omitted `currency` uses the bound default. A present key is authoritative: undefined, null,
 * '' or a malformed code prints the number with that code or the unknown label, never another
 * currency. A non-object second argument throws.
 */
export function createCurrencyFormatter({ language, currency: defaultCurrency, unknownCurrencyLabel = '' } = {}) {
  const locale = localeFor(language)
  // ponytail: one Intl.NumberFormat per call; cache by locale, currency and digits if a long list profiles slow.
  return (amount, options = {}) => {
    const currency = 'currency' in options ? options.currency : defaultCurrency
    const digits = fixedFractionDigits(currency, options.decimals)
    const fractionDigitRange = digits == null ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }
    const value = Number(amount ?? 0)
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency, ...fractionDigitRange }).format(value)
    } catch {
      const number = new Intl.NumberFormat(locale, {
        minimumFractionDigits: FALLBACK_FRACTION_DIGITS, maximumFractionDigits: FALLBACK_FRACTION_DIGITS, ...fractionDigitRange,
      }).format(value)
      return `${number} ${currency || unknownCurrencyLabel}`
    }
  }
}

/** A zero subtotal with excluded charges is not evidence of free charging.
 * A missing rate for fuel, for example, does not affect a charging-only subtotal.
 */
export function incompleteCostLabel(t, value, coverage, category) {
  if (value !== 0 || !coverage) return null
  const fuel = coverage.unpriced_fuel_count ?? 0
  if (category === 'fuel') return fuel > 0 ? t('financial.costUnknown') : null
  const chargingOnly = category === 'charging'
  if (coverage.unpriced_count > (chargingOnly ? fuel : 0)) return t('financial.costUnknown')
  const complete = chargingOnly ? coverage.charging_converted : coverage.cost_complete
  return complete === false ? t('financial.unavailable') : null
}

export function formatReportTotal(report, key, t, formatCurrency, defaultDecimals) {
  const value = report.totals?.[key] ?? 0
  const coverage = ['fuel', 'charging', 'grand_total'].includes(key) ? report : null
  return incompleteCostLabel(t, value, coverage, key)
    ?? formatCurrency(value, { currency: report.currency, decimals: report.entry_counts?.charging ? 2 : defaultDecimals })
}
