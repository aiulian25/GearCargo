import { formatReportTotal } from '../../utils/currencyFormat'
import FinancialTotalsStatus from '../ui/FinancialTotalsStatus'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'

const CATEGORIES = ['fuel', 'charging', 'service', 'repair', 'tax', 'parking', 'consumable', 'insurance']

export function ReportSharePrivacyNotice() {
  const { t } = useTranslation()
  return (
    <div className="text-xs text-(--color-text-secondary) space-y-1">
      <p>{t('reportShare.disclosure')}</p>
      <p>{t('reportShare.excluded')}</p>
      <p>{t('reportShare.freeText')}</p>
      <p>{t('reportShare.downloadWarning')}</p>
    </div>
  )
}

export default function ReportSharePreview({ preview, showStatus = true }) {
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()
  const hasCharging = preview?.entry_counts?.charging > 0
  const formatTotal = key => formatReportTotal(preview, key, t, formatCurrency)
  return (
    <section aria-label={t('reportShare.previewTitle')} className="rounded-lg bg-(--color-bg-tertiary) p-3 space-y-3">
      <h3 className="text-sm font-medium">{t('reportShare.previewTitle')}</h3>
      <ReportSharePrivacyNotice />
      {hasCharging && <p className="text-xs text-(--color-text-secondary)">{t('chargingReport.sharing')}</p>}
      {showStatus && preview && <FinancialTotalsStatus data={preview} />}
      {!preview ? <p className="text-xs text-(--color-text-muted)">{t('reportShare.previewRequired')}</p> : (
        <div className="space-y-2 text-sm">
          <p>{preview.period_label} · {preview.start_date} - {preview.end_date}</p>
          <ul className="space-y-1">
            {preview.vehicles?.map((vehicle, index) => (
              <li key={index}>{vehicle.name} · {[vehicle.make, vehicle.model].filter(Boolean).join(' ')}</li>
            ))}
          </ul>
          <dl className="space-y-1">
            {CATEGORIES.filter(category => category !== 'charging' || hasCharging).map(category => (
              <div key={category} className="flex justify-between gap-3">
                <dt>{t(['insurance', 'consumable', 'charging'].includes(category) ? `financial.${category}` : `charts.${category}`)} ({preview.entry_counts?.[category] || 0})</dt>
                <dd>{formatTotal(category)}</dd>
              </div>
            ))}
            <div className="flex justify-between gap-3 font-medium">
              <dt>{t('sharedReport.total')}</dt>
              <dd>{formatTotal('grand_total')}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  )
}
