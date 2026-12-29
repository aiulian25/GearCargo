import { useTranslation } from '../../contexts/LanguageContext'
import { localeFor } from '../../utils/dateFormat'

export function ChargingIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 2 4 14h7l-1 8 10-12h-8z" />
    </svg>
  )
}

// Read-only detail for history and expenses. Prices come from the ledger.
export default function ChargingSummary({ entry, distanceUnit }) {
  const { t, language } = useTranslation()
  const energy = entry.energy_kwh == null ? t('financial.energyUnknown')
    : [Number(entry.energy_kwh).toLocaleString(localeFor(language), { maximumFractionDigits: 3 }),
      'kWh', t('financial.' + entry.energy_basis)].join(' ')
  const details = [energy, entry.cost_basis && entry.cost_basis !== 'unknown' && t('financial.' + entry.cost_basis)]
  if (entry.odometer != null && distanceUnit) details.push(entry.odometer.toLocaleString(localeFor(language)) + ' ' + distanceUnit)
  return (
    <div className="min-w-0 wrap-anywhere">
      <p className="font-medium">{[t('financial.' + entry.location_type), entry.site_name].filter(Boolean).join(' · ')}</p>
      <p className="text-sm text-(--color-text-secondary)">{details.filter(Boolean).join(' · ')}</p>
      {entry.description && <p className="text-sm">{entry.description}</p>}
    </div>
  )
}
