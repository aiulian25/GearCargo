// FIX-185: an expense restored from an older backup may have no currency. Its form used to start
// from the profile's currency and send it back with any save, so editing a note moved the amount
// into the known totals without anyone deciding what it was paid in.

export const UNKNOWN_CURRENCY_SYMBOL = '?'

// The currency an expense form works with. A record being edited keeps its own, also when it has none;
// a reviewed receipt that states a currency is a decision and fills the gap. Only a new record takes the profile's.
export function formCurrency(entry, prefill, profileCurrencyCode) {
  if (entry) return entry.currency || prefill?.currency || ''
  return prefill?.currency || profileCurrencyCode
}

// What a save says about the currency: nothing when the record has none.
export function withoutUnknownCurrency(payload) {
  if (payload.currency) return payload
  const { currency: _unknown, ...known } = payload
  return known
}
