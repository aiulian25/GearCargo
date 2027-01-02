// A missing conversion can affect just one category in one month. Keep the
// other months visible, but compare against a budget only for a complete year.
export function forecastSummary(forecast) {
  const months = forecast.buckets.map(bucket => {
    const components = bucket.breakdown
    // Older vehicle responses can omit the breakdown entirely.
    const known = Number.isFinite(bucket.projected) && (components === undefined ||
      ['tax', 'parking', 'insurance'].every(key => Number.isFinite(components?.[key])))
    return known ? bucket : { ...bucket, projected: null }
  })
  const complete = months.length === 12 && forecast.converted !== false &&
    forecast.rate_status !== 'missing' && !Object.keys(forecast.unconverted ?? {}).length &&
    months.every(bucket => bucket.projected !== null)
  const budget = complete && Number.isFinite(forecast.monthly_budget) && forecast.monthly_budget >= 0
    ? forecast.monthly_budget : null
  const buckets = months.map(bucket => ({
    ...bucket,
    over_budget: budget !== null && bucket.over_budget === true && bucket.projected > budget,
  }))
  // The API rounds each converted cost to cents before aggregating by month.
  const total = complete ? buckets.reduce((sum, b) => sum + Math.round(b.projected * 100), 0) / 100 : null
  const overCount = buckets.filter(bucket => bucket.over_budget).length
  return { buckets, budget, total, overCount, complete }
}

// The "~/month" beside a vehicle's 12-month projection is that projection's own average. The past
// months' mean was shown there, so a falling cost projected at zero still read as about £20 a month (FIX-061).
export function projectedMonthlyAverage(forecast) {
  return forecast.monthly?.length ? forecast.projected_next_12_total / forecast.monthly.length : forecast.avg_monthly
}
