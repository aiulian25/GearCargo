import { useTranslation } from '../../contexts/LanguageContext'
import { formatEnergy, formatFee } from '../../utils/chargingReport'
import { incompleteCostLabel } from '../../utils/currencyFormat'

// Only the owner's preview receives this breakdown. Shared reports have
// their own disclosure and contain category totals and counts only.
export default function ReportChargingSummary({ preview }) {
  const { t, language } = useTranslation()
  const data = preview?.charging_summary
  if (!data || !preview.entry_counts?.charging) return null

  const cost = preview.totals?.charging
  const partial = preview.unpriced_count > (preview.unpriced_fuel_count || 0) || preview.charging_converted === false
  const unknownCurrency = t('financial.unknownCurrency')
  const fees = data.fixed_fees || []
  const row = 'flex flex-wrap items-baseline justify-between gap-x-3'
  return (
    <section aria-label={t('chargingReport.title')} data-testid="report-charging-summary"
      className="pt-3 border-t border-(--color-border) space-y-2 text-sm wrap-anywhere">
      <h4 className="font-semibold">{t('chargingReport.title')}</h4>
      <dl className="space-y-1 tabular-nums">
        {['charger', 'supply', 'unknown'].map(point => data.metered_kwh?.[point] != null && (
          <div className={row} key={point}>
            <dt>{t('chargingComparison.' + point)}</dt>
            <dd>{formatEnergy(data.metered_kwh[point], language)}</dd>
          </div>
        ))}
        {data.estimated_kwh != null && <div className={row}>
          <dt>{t('financial.estimated')}</dt>
          <dd>{formatEnergy(data.estimated_kwh, language)}</dd>
        </div>}
        {data.unknown_energy_count > 0 && <div className={row}>
          <dt>{t('chargingReport.unknownCount')}</dt>
          <dd>{data.unknown_energy_count}</dd>
        </div>}
        {fees.length > 0 && <div className={row}>
          <dt>{t('chargingReport.fees')}</dt>
          <dd className="text-end">{fees.map(fee => (
            <div key={fee.currency || 'unknown'}>{formatFee(fee, language, unknownCurrency)}</div>
          ))}</dd>
        </div>}
        <div className={row + ' font-medium'}>
          <dt>{partial && cost !== 0 ? t('chargingChart.partial') : t('chargingReport.total')}</dt>
          <dd>{incompleteCostLabel(t, cost, preview, 'charging') ??
            formatFee({ amount: cost, currency: preview.currency }, language, unknownCurrency)}</dd>
        </div>
      </dl>
      <p className="text-xs text-(--color-text-secondary)">
        {t('chargingComparison.delivery')} {fees.length > 0 && t('chargingReport.feesHint')}
      </p>
    </section>
  )
}
