// FIX-041: a draft opened from a bank statement arrives with the statement's amount, and a refund
// is negative. The forms recalculate their total from quantity and price, or from parts and labour,
// so filling in those fields turned a refund of 20 into a purchase of 60 or 10 without the total
// being touched. An amount that came with the draft stands until the person edits the total itself.
export function hasStatedAmount(prefill) {
  return prefill?.amount != null && prefill.amount !== ''
}

const LARGEST_CREDIT = -99999999.99
const SMALLEST_PAYMENT = 0.01

// FIX-050: a refund is a negative amount. The forms let a negative through only for a draft that
// arrived with one, so a saved credit could not be opened and saved again, not even to change a note.
export function isCredit(entry, prefill) {
  return Number(prefill?.amount) < 0 || Number(entry?.amount) < 0
}

// The lowest amount a tax or parking form accepts: a credit stays a credit, a saved zero may be
// saved again as it is, and anything else is a payment.
export function lowestAmount(entry, prefill) {
  if (isCredit(entry, prefill)) return LARGEST_CREDIT
  const savedIsZero = entry != null && Number(entry.amount) === 0
  return savedIsZero ? 0 : SMALLEST_PAYMENT
}
