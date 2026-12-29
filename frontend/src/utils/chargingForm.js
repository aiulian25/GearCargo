import { localDate } from './dateFormat'

// Quantities and tariffs stay decimal strings through editing and transport.
// Compute in billionths of a currency unit, then round half up once to cents.
const scales = {
  energy_kwh: [7, 3], tariff_per_kwh: [6, 6], fixed_fee: [8, 2], billed_total: [8, 2], end_charge_percent: [3, 2],
}
export const evidenceFields = ['end_charge_percent', 'session_order', 'history_complete', 'electric_odometer']

export function chargeFieldError(field) {
  if (field === 'end_charge_percent') return 'invalidPercent'
  if (field === 'session_order') return 'invalidOrder'
  if (field === 'electric_odometer') return 'invalidElectric'
  return 'invalid'
}

export function decimalField(field, value) {
  const [whole, fraction] = scales[field]
  const text = String(value ?? '').trim().replace(',', '.')
  if (!text) return null
  const match = /^(-?)(\d*)(?:\.(\d+))?$/.exec(text)
  if (!match || (!match[2] && !match[3]) || match[2].length > whole ||
    (match[3]?.length || 0) > fraction || (match[1] && field !== 'billed_total')) return undefined
  return match[1] + (match[2] || '0') + '.' + (match[3] || '').padEnd(fraction, '0')
}

const units = value => BigInt(value.replace('.', ''))

export function sessionValues(draft, { requireCurrency = true, requireOdometer = true } = {}) {
  const data = { ...draft }
  for (const field of Object.keys(scales)) {
    data[field] = decimalField(field, draft[field])
    if (data[field] === undefined) return { invalid: field }
  }
  data.fixed_fee ??= '0.00'
  if (data.energy_kwh === '0.000') return { invalid: 'energy_kwh' }
  if (!data.energy_kwh) data.energy_basis = 'unknown'
  if (data.energy_basis !== 'metered') data.measurement_point = 'unknown'
  if (Number(data.end_charge_percent) > 100) return { invalid: 'end_charge_percent' }
  for (const field of ['odometer', 'electric_odometer', 'session_order']) {
    const value = data[field] ?? ''
    if (value !== '' && (!/^\d{1,10}$/.test(value) || Number(value) > 2147483647)) return { invalid: field }
    data[field] = value === '' ? null : Number(value)
  }
  if (data.session_order === 0) return { invalid: 'session_order' }
  if (data.electric_odometer != null && (data.odometer == null ? requireOdometer : data.electric_odometer > data.odometer)) {
    return { invalid: 'electric_odometer' }
  }
  const coverage = data.history_complete ?? ''
  if (!['', true, false, 'true', 'false'].includes(coverage)) return { invalid: 'history_complete' }
  data.history_complete = coverage === '' ? null : coverage === true || coverage === 'true'
  if (requireCurrency && !/^[A-Z]{3}$/.test(data.currency)) return { invalid: 'currency' }
  data.site_name = data.site_name.trim() || null
  data.notes = data.notes || null
  let total = data.billed_total
  if (total === null && data.energy_kwh && data.tariff_per_kwh) {
    const product = units(data.energy_kwh) * units(data.tariff_per_kwh)
    const cents = (product + 5000000n) / 10000000n + units(data.fixed_fee)
    if (cents > 9999999999n) return { invalid: 'tariff_per_kwh' }
    total = String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0')
  }
  return { data, total }
}

export function initialCharge(entry, prefill, currency, defaults) {
  const code = entry ? entry.currency || '' : prefill?.currency || currency
  return {
    date: entry?.date || prefill?.date || localDate(),
    currency: code,
    location_type: entry?.location_type || 'home',
    site_name: entry?.site_name ?? prefill?.vendor ?? '',
    charger_type: entry?.charger_type || 'unknown',
    energy_kwh: entry?.energy_kwh ?? '',
    energy_basis: entry?.energy_kwh ? entry.energy_basis : 'metered',
    measurement_point: entry?.measurement_point || 'unknown',
    tariff_per_kwh: entry ? entry.tariff_per_kwh ?? '' : defaults.currency === code ? defaults.tariff_per_kwh ?? '' : '',
    fixed_fee: entry?.fixed_fee ?? '',
    billed_total: entry?.billed_total ?? prefill?.amount ?? '',
    odometer: entry?.odometer ?? '',
    end_charge_percent: entry?.end_charge_percent ?? '',
    session_order: entry?.session_order ?? '',
    history_complete: entry?.history_complete ?? '',
    electric_odometer: entry?.electric_odometer ?? '',
    notes: entry?.notes ?? '',
  }
}
