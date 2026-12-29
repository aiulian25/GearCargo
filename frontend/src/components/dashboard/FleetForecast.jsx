import { useCurrency, useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { parseCalendarDate } from '../../utils/dateFormat'
import { forecastSummary } from '../../utils/forecast'
import ForecastChart from '../charts/ForecastChart'
import FinancialTotalsStatus from '../ui/FinancialTotalsStatus'

const categories = ['tax', 'parking', 'insurance']
const optionalAmount = value => value === null || Number.isFinite(value)

// A truncated response must never look like a cheaper year or an empty fleet.
// Null means the server could not convert that cost. Keep its known neighbours.
function validForecast(data) {
  if (data?.months !== 12 || !Array.isArray(data.buckets) || data.buckets.length !== 12 ||
      typeof data.display_currency !== 'string' || !/^[A-Z]{3}$/.test(data.display_currency) ||
      !optionalAmount(data.monthly_budget) || data.monthly_budget < 0 ||
      typeof data.converted !== 'boolean') return false
  let previous
  return data.buckets.every(bucket => {
    if (typeof bucket?.month !== 'string') return false
    const date = parseCalendarDate(`${bucket.month}-01`)
    if (!date) return false
    const index = date.year * 12 + date.month
    if (previous && index !== previous + 1) return false
    previous = index
    return optionalAmount(bucket.projected) &&
      categories.every(key => optionalAmount(bucket.breakdown?.[key]))
  })
}

function MonthlyBreakdown({ buckets, format }) {
  const { t } = useTranslation()
  const { formatMonthYear } = useDateFormat()
  return (
    <details className="mt-3 border-t border-(--color-border)">
      <summary className="min-h-11 cursor-pointer scroll-my-24 rounded-lg pt-3 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-(--color-accent)">
        {t('forecast.breakdown')}
      </summary>
      <ul className="divide-y divide-(--color-border) text-sm tabular-nums">
        {buckets.map(({ month, breakdown, projected, over_budget }) => (
          <li key={month} data-forecast-month={month} className="grid grid-cols-2 items-center gap-2 py-3 md:grid-cols-5">
            <h3 className="font-medium">{formatMonthYear(month + '-01')}</h3>
            <div className="text-right md:col-start-5">
              <span className="sr-only">{t('common.total')} </span>
              <strong data-forecast-value="projected">{format(projected)}</strong>
              {over_budget && <span className="block text-xs text-red-700 dark:text-red-300">{t('forecast.overBudget')}</span>}
            </div>
            <dl className="col-span-2 grid grid-cols-3 gap-2 md:col-span-3 md:col-start-2 md:row-start-1 md:text-right">
              {categories.map(key => (
                <div key={key}>
                  <dt className="text-xs text-(--color-text-secondary)">{t(`expenses.${key}`)}</dt>
                  <dd data-forecast-value={key}>{format(breakdown[key])}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </details>
  )
}

function Projection({ forecast }) {
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()
  const { formatMonthYear, monthNamesShort } = useDateFormat()
  const { buckets, total, budget, overCount, complete } = forecastSummary(forecast)
  const format = value => value === null ? t('financial.unavailable')
    : formatCurrency(value, { currency: forecast.display_currency })
  const monthShort = month => monthNamesShort[Number(month.slice(5)) - 1]

  if (total === 0 && buckets.every(b => categories.every(key => b.breakdown[key] === 0))) {
    return <p role="status" className="mt-4 text-sm">{t('forecast.empty')}</p>
  }
  return (
    <>
      <div className="grid items-center gap-3 pt-4 md:grid-cols-2 md:gap-6">
        <div className="space-y-2">
          <p className="text-sm font-medium">{t('forecast.period')}</p>
          <p className="text-2xl font-bold tabular-nums sm:text-3xl" data-forecast-total="" aria-live="polite">{format(total)}</p>
          <p className="text-sm text-(--color-text-secondary)">
            {formatMonthYear(buckets[0].month + '-01')} – {formatMonthYear(buckets[11].month + '-01')}
          </p>
          {complete ? budget === null ? (
            <p className="text-sm">{t('forecast.noBudget')}</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span>{t('forecast.budgetLine')} · {format(budget)}</span>
                {overCount > 0 && (
                  <span className="font-medium text-red-700 dark:text-red-300">
                    {t('forecast.overBudget')} · {overCount} / 12
                  </span>
                )}
              </div>
              <p className="text-xs text-(--color-text-secondary)">{t('forecast.budgetHint')}</p>
            </>
          ) : <p role="status" className="text-sm font-medium">{t('forecast.incomplete')}</p>}
          <FinancialTotalsStatus data={forecast} />
        </div>
        <div className="mx-auto w-full max-w-lg">
          <ForecastChart buckets={buckets} budget={budget} formatCurrency={format} monthShort={monthShort}
            t={t} ariaLabel={t('forecast.fleetTitle')} />
        </div>
      </div>
      <MonthlyBreakdown buckets={buckets} format={format} />
    </>
  )
}

export default function FleetForecast({ state }) {
  const { t } = useTranslation()
  const { data, error, loading, retry } = state
  const failed = error || !validForecast(data?.forecast)
  return (
    <section className="card wrap-anywhere sm:p-5" aria-labelledby="fleet-forecast-title" aria-busy={loading}>
      <h2 id="fleet-forecast-title" className="text-lg font-bold">{t('forecast.fleetTitle')}</h2>
      <p className="mt-1 text-sm text-(--color-text-secondary)">{t('forecast.scope')} {t('forecast.excludes')}</p>
      {loading ? (
        <div role="status" className="skeleton mt-4 h-36 rounded-lg"><span className="sr-only">{t('common.loading')}</span></div>
      ) : (
        <>
          {(failed || data.saved) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
              <p role={failed ? 'alert' : 'status'}>{t(failed ? 'forecast.failed' : 'forecast.offline')}</p>
              <button type="button" onClick={retry} className="btn btn-secondary min-h-11 scroll-my-24 focus-visible:ring-(--color-accent)">
                {t('common.retry')}
              </button>
            </div>
          )}
          {!failed && <Projection forecast={data.forecast} />}
        </>
      )}
    </section>
  )
}
