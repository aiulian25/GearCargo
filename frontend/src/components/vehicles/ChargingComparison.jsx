import { useCurrency, useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { localeFor } from '../../utils/dateFormat'
import FinancialTotalsStatus from '../ui/FinancialTotalsStatus'

const caption = 'text-xs text-(--color-text-secondary)'
const value = 'font-semibold tabular-nums'
const cell = 'min-w-0 border-s-2 border-teal-600 ps-3'
const summary = 'min-h-11 cursor-pointer pt-3 font-medium focus-visible:outline-2'

export default function ChargingComparison({ data, currency }) {
  const { t, language } = useTranslation()
  const { formatCurrency } = useCurrency()
  const { monthNames } = useDateFormat()
  if (!data) return null
  const label = (key, params) => t('chargingComparison.' + key, params)
  const unavailable = t('financial.unavailable')
  const number = (amount, digits = 0) => Number(amount).toLocaleString(localeFor(language), {
    minimumFractionDigits: digits, maximumFractionDigits: digits || 3,
  })
  const money = (amount, unit) => amount == null ? unavailable : formatCurrency(amount, { currency, decimals: 4 }) + '/' + unit
  const unit = data.distance_unit === 'miles' ? 'mi' : 'km'
  const km = data.electric_only ? label('electricKm') : 'km'
  const mi = data.electric_only ? label('electricMi') : 'mi'
  const liquid = data.liquid
  return (
    <section aria-label={label('title')} data-testid="charging-comparison"
      className="mb-4 rounded-xl border border-(--color-border) bg-(--color-bg-secondary) p-4 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-semibold text-base">{label('title')}</h3>
        <span className={caption}>{label('period')}</span>
      </div>
      <p className="mt-1 text-(--color-text-secondary)">{label('delivery')}</p>
      {data.meters.length === 0 && <p className="mt-3">{label('efficiency')} · {unavailable}</p>}
      {data.meters.map(meter => (
        <div key={meter.measurement_point} className="mt-4">
          <h4 className="mb-2 font-medium">
            {label(meter.measurement_point)} · {number(meter.metered_kwh)} kWh
          </h4>
          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className={cell + ' col-span-2 min-[430px]:col-span-1'}>
              <dt className={caption}>{label('efficiency')}</dt>
              {meter.distance == null ? <dd className={value}>{unavailable}</dd> : <>
                <dd className={value}>{number(meter.kwh_per_100_km, 2)} kWh/100 {km}</dd>
                <dd>{number(meter.kwh_per_100_mi, 2)} kWh/100 {mi}</dd>
              </>}
            </div>
            <div className={cell + ' col-span-2 min-[430px]:col-span-1'}>
              <dt className={caption}>{label('distanceCost')}</dt>
              <dd className={value}>{money(meter.cost_per_km, km)}</dd>
              {meter.cost_per_mi != null && <dd>{money(meter.cost_per_mi, mi)}</dd>}
            </div>
            {['home', 'public'].map(location => (
              <div className={cell} key={location}>
                <dt className={caption}>{t('financial.' + location)}</dt>
                <dd className={value}>{money(meter[location].cost_per_kwh, 'kWh')}</dd>
                {meter[location].sessions > 0 && <dd className={caption}>{label('matched', meter[location])}</dd>}
              </div>
            ))}
          </dl>
          {meter.distance != null && <p className="mt-2 text-(--color-text-secondary)">
            {label('covered', { energy: number(meter.measured_kwh), distance: number(meter.distance),
              unit: unit === 'mi' ? mi : km, count: meter.intervals })}
          </p>}
        </div>
      ))}
      {(data.estimated_count > 0 || data.unknown_count > 0) && <p className="mt-3">
        {label('excluded', { estimated: data.estimated_count, unknown: data.unknown_count })}
        {data.estimated_kwh != null && <span> · {number(data.estimated_kwh)} kWh {t('financial.estimated')}</span>}
      </p>}
      {liquid && <div className="mt-4 border-s-2 border-amber-600 ps-3">
        <h4 className={caption}>{label('liquid')}</h4>
        <p className={value}>{liquid.distance == null ? unavailable
          : number(liquid.liters_per_100_km, 2) + ' L/100 km · ' + number(liquid.distance) + ' ' + unit}</p>
      </div>}
      <FinancialTotalsStatus data={data} />
      {liquid && data.monthly?.length > 0 && <details className="mt-3 border-t border-(--color-border)">
        <summary className={summary}>{label('quantities')}</summary>
        <table className="table-fixed w-full text-start text-xs tabular-nums">
          <thead><tr>
            <th scope="col" className="text-start">{label('month')}</th>
            <th scope="col" className="text-end">{t('chargingForm.liquid')} (L)</th>
            <th scope="col" className="text-end">{t('financial.metered')} (kWh)</th>
          </tr></thead>
          <tbody>{data.monthly.map(row => (
            <tr key={row.month} className="border-t border-(--color-border)">
              <th scope="row" className="text-start py-2">{monthNames[row.month - 1]}</th>
              <td className="text-end">{row.liters == null ? unavailable : number(row.liters, 2)}</td>
              <td className="text-end py-2">
                {Object.keys(row.metered_kwh).length === 0 ? unavailable :
                  Object.entries(row.metered_kwh).map(([point, energy]) => (
                    <div key={point}>{label(point)} · {number(energy)}</div>
                  ))}
              </td>
            </tr>
          ))}</tbody>
        </table>
      </details>}
      <details className="mt-3 border-t border-(--color-border)">
        <summary className={summary}>{label('how')}</summary>
        <p>{label('boundaries')} {data.electric_only && label('hybrid')}</p>
        <p className="mt-2">{label('costs')}</p>
      </details>
    </section>
  )
}
