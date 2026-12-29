import { useState } from 'react'
import { useCurrency } from '../contexts/LanguageContext'

// Keep monetary input decimal throughout. An empty field explicitly clears
// both values, whereas zero is an estimate in its own right.
function estimate(text) {
  const value = text.trim().replace(',', '.')
  if (!value) return null
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return undefined
  const [units, fraction = ''] = value.split('.')
  return units.replace(/^0+(?=\d)/, '') + '.' + fraction.padEnd(2, '0')
}

export function validTaskOptions(task) {
  const { estimate_amount: amount, estimate_currency: code, reminder_enabled: enabled } = task
  return typeof enabled === 'boolean' && (!enabled || !!task.due_date)
    && (amount === null ? code === null : typeof amount === 'string' && estimate(amount) === amount
      && typeof code === 'string' && /^[A-Z]{3}$/.test(code))
}

export function useTaskOptions(supported, task) {
  const { currency } = useCurrency()
  // Keep the displayed denomination fixed for this draft and any retry.
  const [code] = useState(task?.estimate_currency ?? currency.code)
  const [amount, setAmount] = useState(task?.estimate_amount ?? '')
  const [reminder, setReminder] = useState(task?.reminder_enabled ?? false)
  const normalized = estimate(amount)
  return {
    supported, code, amount, setAmount, reminder, setReminder,
    invalid: supported && normalized === undefined,
    dirty: supported && (amount !== (task?.estimate_amount ?? '') || reminder !== (task?.reminder_enabled ?? false)),
    payload: supported ? {
      estimate_amount: normalized, estimate_currency: normalized === null ? null : code, reminder_enabled: reminder,
    } : {},
  }
}
