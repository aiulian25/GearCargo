import { bestValueKeys, stationKey } from '../../utils/stationComparison'
import { useState, useEffect } from 'react'
import { fuelApi } from '../../services/api'
import { useAuth } from '../../contexts/AuthContext'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { formatFuelEconomy, getFuelEconomyUnit, resolveFuelSystem, litersToDisplayVolume, volumeUnitLabel } from '../../utils/fuelEconomy'
import { electricReviewPath, measurementReason, pendingElectric } from '../../utils/fuelMeasurement'
import { incompleteCostLabel } from '../../utils/currencyFormat'
import FinancialTotalsStatus from '../../components/ui/FinancialTotalsStatus'
import FleetLog from '../../components/fleet/FleetLog'
import { RecordAmount, RecordContext } from '../../components/fleet/FleetLogRow'

const DEFAULT_DISTANCE_UNIT = 'km'
const NO_VALUE = '--'

const loadPage = (vehicleId, page) => fuelApi.getAll(vehicleId, page)
const reviewPath = entry => (pendingElectric(entry) ? electricReviewPath(entry.vehicle_id, entry.id) : null)

function useFuelEconomyFormat() {
  const { t } = useTranslation()
  const { user } = useAuth()
  // F16: MPG gallon system (US vs Imperial) follows the user's region.
  const system = resolveFuelSystem({ country: user?.country_preference, currency: user?.currency, volumeUnit: user?.volume_unit })
  const mpgLabel = t(system === 'us' ? 'units.mpgUs' : 'units.mpgUk') || 'MPG'
  const unitLabel = unit => (getFuelEconomyUnit(unit) === 'MPG' ? mpgLabel : getFuelEconomyUnit(unit))
  return { options: { system, mpgLabel }, unitLabel }
}

// Totals and the station comparison for the chosen vehicle, or for all of them.
// Each is read on its own: a failure here never hides the records below.
function FuelSummary({ selectedVehicle, vehicles }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { formatDate } = useDateFormat()
  const economy = useFuelEconomyFormat()
  const [stats, setStats] = useState(null)
  const [statsFailed, setStatsFailed] = useState(false)
  // F26 — per-station insights (collapsible card above the entries list).
  const [stations, setStations] = useState([])
  const [showStations, setShowStations] = useState(true)

  useEffect(() => {
    let cancelled = false
    fuelApi.getStats(selectedVehicle)
      .then(res => { if (!cancelled) { setStats(res.data); setStatsFailed(false) } })
      .catch(() => { if (!cancelled) { setStats(null); setStatsFailed(true) } })
    return () => { cancelled = true }
  }, [selectedVehicle])

  // F26 — station aggregation; silent failure just hides the card.
  useEffect(() => {
    let cancelled = false
    fuelApi.getStations(selectedVehicle)
      .then(res => { if (!cancelled) setStations(res.data.stations || []) })
      .catch(() => { if (!cancelled) setStations([]) })
    return () => { cancelled = true }
  }, [selectedVehicle])

  const bestValue = bestValueKeys(stations)

  const distanceUnit = selectedVehicle
    ? vehicles.find(v => String(v.id) === String(selectedVehicle))?.distance_unit || DEFAULT_DISTANCE_UNIT
    : user?.distance_unit || DEFAULT_DISTANCE_UNIT
  const averageEconomy = stats?.avg_consumption ?? stats?.avg_efficiency ?? null
  const hasFills = stats?.entry_count > 0

  return (
    <>
      {statsFailed && <p role="status" className="text-sm text-(--color-text-muted) mb-4">{t('fleetLog.totalsUnavailable')}</p>}
      {hasFills && (
        <div className="grid grid-cols-3 gap-2 mb-4">
          <div className="card text-center py-3">
            <p className="text-lg font-bold text-(--color-accent)">
              {averageEconomy == null ? NO_VALUE : formatFuelEconomy(averageEconomy, distanceUnit, 1, economy.options).split(' ')[0]}
            </p>
            <p className="text-2xs text-(--color-text-muted)">{economy.unitLabel(distanceUnit)}</p>
          </div>
          <div className="card text-center py-3">
            <p className="text-lg font-bold">
              {stats.total_liters != null ? litersToDisplayVolume(stats.total_liters, user).toFixed(0) : NO_VALUE}
            </p>
            <p className="text-2xs text-(--color-text-muted)">{volumeUnitLabel(user, t)}</p>
          </div>
          <div className="card text-center py-3">
            <p className="text-lg font-bold">
              {incompleteCostLabel(t, stats.total_cost, stats, 'fuel') ?? stats.total_cost?.toFixed(0) ?? NO_VALUE}
            </p>
            <p className="text-2xs text-(--color-text-muted)">
              {t('fleetLog.totalCost')}{stats.display_currency ? ` (${stats.display_currency})` : ''}
            </p>
          </div>
        </div>
      )}
      {hasFills && <FinancialTotalsStatus data={stats} />}

      {/* Stations (F26) — the user's own per-station price picture */}
      {stations.length > 0 && (
        <div className="card mb-4">
          <button
            type="button"
            onClick={() => setShowStations(!showStations)}
            className="w-full flex items-center justify-between py-1"
            aria-expanded={showStations}
          >
            <h3 className="text-sm font-medium text-(--color-text-secondary)">
              {t('stations.title') || 'Your stations'}
            </h3>
            <span className={`material-icons-outlined icon-sm text-(--color-text-muted) transition-transform ${showStations ? 'rotate-180' : ''}`}>
              expand_more
            </span>
          </button>

          {showStations && (
            <div className="mt-2 divide-y divide-(--color-border)">
              {stations.map(s => (
                <div key={stationKey(s)} className="flex items-center gap-3 py-2.5">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">
                      {s.name}
                      {bestValue.has(stationKey(s)) && (
                        <span className="ml-1.5 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-sm text-2xs font-semibold bg-green-500/15 text-green-600 dark:text-green-400 align-middle">
                          ★ {t('stations.cheapest') || 'Best value'}
                        </span>
                      )}
                    </p>
                    <p className="text-2xs text-(--color-text-muted)">
                      {s.fills} {t('stations.fills') || 'fills'}
                      {s.last_date && ` • ${formatDate(s.last_date)}`}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-semibold tabular-nums whitespace-nowrap">
                      {s.avg_price != null ? s.avg_price.toFixed(2) : '--'}{s.currency ? ` ${s.currency}` : ''}/L
                      <span className="ml-1 text-2xs font-normal text-(--color-text-muted)">
                        {t('stations.avgPrice') || 'avg price'}
                      </span>
                    </p>
                    {s.delta_vs_national_pct != null && (
                      <p className={`text-2xs tabular-nums whitespace-nowrap ${s.delta_vs_national_pct <= 0 ? 'text-green-500' : 'text-red-500'}`}>
                        {s.delta_vs_national_pct > 0 ? '+' : ''}{s.delta_vs_national_pct.toFixed(1)}% {t('stations.vsNational') || 'vs national avg'}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

    </>
  )
}

function FuelRow({ entry, vehicle, showVehicle }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  const economy = useFuelEconomyFormat()
  const pending = pendingElectric(entry)
  const reason = measurementReason(entry, t)
  return (
    <>
      <div className="w-10 h-10 rounded-lg bg-amber-500/10 flex items-center justify-center shrink-0">
        <span className="material-icons-outlined icon-sm text-amber-500" aria-hidden="true">local_gas_station</span>
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium">
            {pending ? t('electricReview.review') : entry.liters != null
              ? litersToDisplayVolume(entry.liters, user).toFixed(2) + ' ' + volumeUnitLabel(user, t) : NO_VALUE}
          </p>
          {!pending && entry.is_full_tank && (
            <span className="badge badge-sm bg-green-500/10 text-green-500">{t('fleetLog.fullTank')}</span>
          )}
        </div>
        <RecordContext entry={entry} vehicle={vehicle} showVehicle={showVehicle} />
        {reason && (
          <p className="text-2xs text-(--color-text-muted) flex items-start gap-1 mt-0.5">
            <span className="material-icons-outlined icon-xs" aria-hidden="true">info</span>
            <span>{reason}</span>
          </p>
        )}
      </div>
      <div className="text-right shrink-0">
        <RecordAmount entry={entry} amount={entry.total_price ?? entry.amount ?? entry.cost} />
        {!pending && entry.fuel_efficiency != null && (
          <p className="text-2xs text-(--color-text-muted)">
            {formatFuelEconomy(entry.fuel_efficiency, vehicle?.distance_unit || DEFAULT_DISTANCE_UNIT, 1, economy.options)}
          </p>
        )}
      </div>
    </>
  )
}

export default function FuelEntries() {
  const { t } = useTranslation()
  return (
    <FleetLog
      kind="fuel"
      title={t('fleetLog.fuelTitle')}
      addPath="/fuel/add"
      loadPage={loadPage}
      rowPath={reviewPath}
      empty={{ icon: 'local_gas_station', title: t('empty.fuelTitle'), description: t('empty.fuelDesc'), actionLabel: t('empty.fuelCta') }}
      renderRow={(entry, context) => <FuelRow entry={entry} {...context} />}
    >
      {summary => <FuelSummary {...summary} />}
    </FleetLog>
  )
}
