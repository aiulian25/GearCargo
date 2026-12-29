import { useTranslation } from '../../contexts/LanguageContext'
import { formatEnergy, formatFee } from '../../utils/chargingReport'
import { incompleteCostLabel } from '../../utils/currencyFormat'
import { localeFor } from '../../utils/dateFormat'

const colors = {
  charger: 'bg-teal-600', supply: 'bg-blue-500', unknown: 'bg-slate-500', estimated: 'bg-amber-500',
}

// All bars use the same kWh scale. Different meters and estimates stay
// separate. Fees are informational and never added to the ledger total.
export default function ChargingChart({ summary, year }) {
  const { t, language } = useTranslation()
  const rows = summary.monthly.filter(row => row.charging_summary).map(row => {
    const data = row.charging_summary
    const readings = { ...data.metered_kwh, estimated: data.estimated_kwh }
    return { ...row, readings: Object.entries(readings).filter(([, amount]) => amount != null) }
  })
  if (!rows.length) return null

  const peak = Math.max(0, ...rows.flatMap(row => row.readings.map(([, amount]) => Number(amount))))
  const month = new Intl.DateTimeFormat(localeFor(language), { month: 'long', timeZone: 'UTC' })
  const money = fee => formatFee(fee, language, t('financial.unknownCurrency'))
  return (
    <section aria-label={t('chargingChart.title')} data-testid="charging-chart"
      className="bg-(--color-bg-secondary) rounded-2xl p-4 sm:p-6 text-sm wrap-anywhere">
      <h2 className="font-semibold">{t('chargingChart.title')} · {year}</h2>
      <p className="mt-1 text-xs text-(--color-text-secondary)">{t('chargingComparison.delivery')}</p>
      <ul className="divide-y divide-(--color-border) tabular-nums">
        {rows.map(row => {
          const { fixed_fees: fees, unknown_energy_count: unknown } = row.charging_summary
          const cost = row.breakdown.charging
          const partial = row.unpriced_count > row.unpriced_fuel_count || row.charging_converted === false
          return (
            <li key={row.month} className="py-3 space-y-2">
              <div className="flex flex-wrap justify-between gap-x-4 font-medium">
                <h3>{month.format(new Date(row.month + '-01T00:00:00Z'))}</h3>
                <span>{partial && cost !== 0 && t('chargingChart.partial') + ' '}
                  {incompleteCostLabel(t, cost, row, 'charging') ??
                    money({ amount: cost, currency: summary.display_currency })}</span>
              </div>
              {row.readings.map(([point, amount]) => (
                <div key={point} className="sm:grid sm:grid-cols-[minmax(8rem,1fr)_2fr_auto] sm:items-center sm:gap-4">
                  <div className="flex flex-wrap justify-between gap-x-2 text-xs sm:contents">
                    <span>{point === 'estimated' ? t('financial.estimated') : t('chargingComparison.' + point)}</span>
                    <span className="sm:col-start-3 sm:row-start-1 sm:text-end sm:min-w-28">{formatEnergy(amount, language)}</span>
                  </div>
                  <div aria-hidden="true" className="mt-1 h-2.5 rounded-full bg-(--color-bg-tertiary) sm:mt-0">
                    <div className={'h-full rounded-full ' + colors[point]}
                      style={{ width: (peak ? Number(amount) / peak * 100 : 0) + '%' }} />
                  </div>
                </div>
              ))}
              {unknown > 0 && <p className="text-xs">{t('chargingReport.unknownCount')} · {unknown}</p>}
              {fees.length > 0 && <p className="text-xs text-(--color-text-secondary)">
                {t('chargingReport.fees')} · {fees.map(money).join(' · ')}
              </p>}
            </li>
          )
        })}
      </ul>
      {rows.some(row => row.charging_summary.fixed_fees.length > 0) &&
        <p className="text-xs text-(--color-text-secondary)">{t('chargingReport.feesHint')}</p>}
    </section>
  )
}
