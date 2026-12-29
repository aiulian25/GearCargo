// F31 — component keys + km defaults, mirroring the backend wear table.
// Placeholders show the effective default in the vehicle's own unit.
export const MAINTENANCE_COMPONENTS = [
  ['oil_change', 10000], ['air_filter', 20000], ['cabin_filter', 25000],
  ['brake_pads', 50000], ['brake_fluid', 40000], ['transmission_fluid', 60000],
  ['coolant', 50000], ['spark_plugs', 40000], ['timing_belt', 100000],
  ['tires', 50000], ['battery', 50000],
]
// Keep the exact km per mile here so opening the editor doesn't fetch the
// fuel calculator. Browser checks compare every example with the server.
export const defaultIntervalFor = (km, unit) => unit === 'miles'
  ? Math.max(1, Math.round(km / 1.609344 / 500)) * 500
  : km

// Keep the explicit exclusion separate from the typed text. A blank field
// inherits the default, and typing "disabled" can never opt out of a check.
export function intervalFields(overrides) {
  return Object.fromEntries(MAINTENANCE_COMPONENTS.map(([key]) => {
    const value = overrides?.[key]
    const excluded = value === 'disabled'
    return [key, { excluded, amount: excluded ? '' : String(value ?? '') }]
  }))
}

export function intervalOverrides(fields) {
  const result = {}
  for (const [key, { excluded, amount }] of Object.entries(fields)) {
    if (excluded) result[key] = 'disabled'
    else if (amount !== '') result[key] = Number(amount)
  }
  return Object.keys(result).length ? result : null
}

export function hasDistances(fields) {
  return Boolean(fields && Object.values(fields).some(field => field.amount !== ''))
}
