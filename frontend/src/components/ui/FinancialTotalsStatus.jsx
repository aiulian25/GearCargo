import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'

function rateMessages(data) {
  if (!data) return []
  const messages = []
  if (data.unpriced_count > 0) messages.push('financial.unpricedCharges')
  if (data.converted === false || data.rate_status === 'missing') messages.push('financial.partial')
  if (data.rate_status === 'fresh') messages.push('financial.freshRates')
  if (data.rate_status === 'stale') messages.push('financial.staleRates')
  if (data.rate_status === 'fallback') messages.push('financial.fallbackRates')
  if (data.rate_status === 'missing' && data.fx_applied) messages.push('financial.conversionEstimates')
  return messages
}

/** Nearby totals can share a rate notice, even when loaded independently. */
export default function FinancialTotalsStatus({ data, error = false, alreadyShown = [] }) {
  const { t } = useTranslation()
  const { formatDateTime } = useDateFormat()
  const hasSnapshot = data?.rate_status === 'fresh' || data?.rate_status === 'stale'
  const shown = alreadyShown.filter(other => !hasSnapshot || other?.rates_as_of === data.rates_as_of).flatMap(rateMessages)
  const keys = error ? ['financial.loadFailed'] : !data ? ['common.loading']
    : rateMessages(data).filter(key => !shown.includes(key))
  if (!keys.length) return null
  const messages = keys.map(key => t(key))
  if (!error && hasSnapshot && data.rates_as_of) {
    const fetched = formatDateTime(data.rates_as_of)
    if (fetched !== '-') messages.push(t('financial.ratesFetched').replace('{time}', fetched))
  }
  return <p className="text-xs text-(--color-text-secondary) my-3" role="status">{messages.join(' ')}</p>
}
