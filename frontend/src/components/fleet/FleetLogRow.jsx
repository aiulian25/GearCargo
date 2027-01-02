import { useCurrency, useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'

// The when, how far and which car line shared by the three fleet lists. The row names its own
// vehicle and unit, so an archived car keeps its name and miles (FIX-170); a reading whose unit is
// not known is shown without one rather than as kilometres.
export function RecordContext({ entry, vehicle, showVehicle }) {
  const { formatDate } = useDateFormat()
  const unit = entry.distance_unit || vehicle?.distance_unit
  const distance = entry.odometer == null ? null : [entry.odometer.toLocaleString(), unit].filter(Boolean).join(' ')
  const name = entry.vehicle_name || vehicle?.name
  // An archived car's row is named even when only one car is active, as nothing else says whose it is.
  const parts = [formatDate(entry.date), distance, showVehicle || entry.vehicle_archived ? name : null].filter(Boolean)
  return <p className="text-2xs text-(--color-text-muted)">{parts.join(' • ')}</p>
}

// The amount in the record's own currency, or that it is not known.
export function RecordAmount({ entry, amount = entry.amount ?? entry.cost }) {
  const { formatCurrency } = useCurrency()
  const { t } = useTranslation()
  return (
    <p className="text-sm font-semibold">
      {amount == null ? t('financial.costUnknown') : formatCurrency(amount, { currency: entry.currency })}
    </p>
  )
}

// A service or repair row: what was done, where and for how much.
export function WorkshopRow({ entry, vehicle, showVehicle, icon, tone, title }) {
  const workshop = entry.garage_name || entry.provider
  return (
    <>
      <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${tone.background}`}>
        <span className={`material-icons-outlined icon-sm ${tone.text}`} aria-hidden="true">{icon}</span>
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{title}</p>
        <RecordContext entry={entry} vehicle={vehicle} showVehicle={showVehicle} />
      </div>
      <div className="text-right shrink-0">
        <RecordAmount entry={entry} />
        {workshop && <p className="text-2xs text-(--color-text-muted) truncate max-w-[80px]">{workshop}</p>}
      </div>
    </>
  )
}
