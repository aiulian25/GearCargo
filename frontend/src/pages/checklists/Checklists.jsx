import { nonNegativeWholeNumber } from '../../utils/wholeNumber'
import { calendarDaysBetween, parseCalendarDate } from '../../utils/dateFormat'
import { useState, useEffect, useMemo, useRef } from 'react'
import { Link } from 'react-router-dom'
import { checklistApi, vehicleApi } from '../../services/api'
import { useTranslation } from '../../contexts/LanguageContext'
import { useAuth } from '../../contexts/AuthContext'
import SeasonalChecklists from '../../components/checklists/SeasonalChecklists'
import { formatFuelEconomy, resolveFuelSystem } from '../../utils/fuelEconomy'
import { useOperationKey } from '../../hooks/useMutationIntent'

// SVG Icons
const Icons = {
  checklist: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>
      <rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 14l2 2 4-4"/>
    </svg>
  ),
  clock: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
    </svg>
  ),
  wrench: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
    </svg>
  ),
  fuel: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 22V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17"/><path d="M15 22H3"/><path d="M15 11h3a2 2 0 0 1 2 2v4a2 2 0 0 0 4 0V8l-4-3"/>
      <rect x="6" y="6" width="6" height="5" rx="1"/>
    </svg>
  ),
  shield: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
    </svg>
  ),
  car: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 16H9m10 0h3v-3.15a1 1 0 0 0-.84-.99L16 11l-2.7-3.6a1 1 0 0 0-.8-.4H5.24a2 2 0 0 0-1.8 1.1l-.8 1.63A6 6 0 0 0 2 12.42V16h2"/>
      <circle cx="6.5" cy="16.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/>
    </svg>
  ),
  check: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12"/>
    </svg>
  ),
}

export default function Checklists() {
  const { t } = useTranslation()
  const [garage, setGarage] = useState(null)
  return (
    <div className="p-4 pb-24">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-(--color-accent)/10 flex items-center justify-center text-(--color-accent) shrink-0">
          {Icons.checklist}
        </div>
        <h1 className="text-lg font-semibold min-w-0">{t('checklistsPage.title')}</h1>
      </div>
      <div className="mb-6">
        <SeasonalChecklists showOnlyInSeason={false} garage={garage} />
      </div>
      <VehicleRecommendations onGarage={setGarage} />
    </div>
  )
}

// Both service and fuel signals may be null. A missing signal is not an
// all-clear, and a malformed row should not discard the rest of the garage.
function validRow(row) {
  return Number.isInteger(row?.id) && typeof row.name === 'string'
    && (row.next_service_days === null ? row.next_service === null
      : Number.isInteger(row.next_service_days) && parseCalendarDate(row.next_service))
    && (row.next_service_title == null || typeof row.next_service_title === 'string')
    && (row.avg_consumption === null || Number.isFinite(row.avg_consumption))
    && (row.insurance_expiry === null || parseCalendarDate(row.insurance_expiry))
    && (row.tax_due_date === null || parseCalendarDate(row.tax_due_date))
}

const priorityOrder = { high: 0, medium: 1, low: 2 }

function buildAlerts({ vehicles, asOf }, completed, t, distanceUnit, fuelSystem) {
  const alerts = []
  const mpgLabel = t(fuelSystem === 'us' ? 'units.mpgUs' : 'units.mpgUk')
  for (const car of vehicles) {
    const vehicle = { vehicleId: car.id, vehicleName: car.name }
    const days = car.next_service_days
    // Logging a health action doesn't close an underlying reminder. Keep the
    // clicked occurrence and the log entry itself hidden for this visit only.
    const ref = car.next_service_ref ?? car.next_service_title
    const occurrence = `${car.id}:${car.next_service}:${ref}`
    if (days !== null && !completed.has(occurrence) && !completed.has(car.next_service_ref)) {
      alerts.push({
        ...vehicle,
        id: `service-${car.id}`,
        type: 'service_due',
        title: car.next_service_title || t('checklistsPage.serviceDue'),
        occurrence,
        daysUntil: days,
        priority: days <= 7 ? 'high' : days <= 30 ? 'medium' : 'low',
        icon: Icons.wrench,
        color: 'text-blue-500',
        bgColor: 'bg-blue-500/10',
      })
    }

    function expiry(date, type, title, icon, color, bgColor) {
      if (!date) return
      const daysUntil = calendarDaysBetween(date, asOf)
      if (daysUntil > 0 && daysUntil <= 60) {
        alerts.push({
          ...vehicle, id: `${type}-${car.id}`, type, title: t(title), daysUntil,
          priority: daysUntil <= 14 ? 'high' : daysUntil <= 30 ? 'medium' : 'low',
          icon, color, bgColor,
        })
      }
    }
    expiry(car.insurance_expiry, 'insurance', 'checklistsPage.insuranceExpiry',
      Icons.shield, 'text-green-500', 'bg-green-500/10')
    expiry(car.tax_due_date, 'tax', 'checklistsPage.taxDue',
      Icons.clock, 'text-rose-500', 'bg-rose-500/10')

    // The grouped read always supplies L/100km. Convert only for display.
    if (car.avg_consumption > 12) {
      alerts.push({
        ...vehicle,
        id: `fuel-${car.id}`,
        type: 'fuel_efficiency',
        title: t('checklistsPage.highFuelConsumption'),
        consumption: formatFuelEconomy(car.avg_consumption, car.distance_unit || distanceUnit, 1, { system: fuelSystem, mpgLabel }),
        priority: 'low',
        icon: Icons.fuel,
        color: 'text-amber-500',
        bgColor: 'bg-amber-500/10',
      })
    }
  }
  return alerts.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]
    || (a.daysUntil ?? Infinity) - (b.daysUntil ?? Infinity))
}

function VehicleRecommendations({ onGarage }) {
  const { t } = useTranslation()
  const { user } = useAuth()
  // F16: MPG gallon system (US vs Imperial) follows the user's region.
  const fuelSystem = resolveFuelSystem({ country: user?.country_preference, currency: user?.currency, volumeUnit: user?.volume_unit })
  const [snapshot, setSnapshot] = useState({ vehicles: [] })
  const [completed, setCompleted] = useState(() => new Set())
  const recommendations = useMemo(() => buildAlerts(snapshot, completed, t, user?.distance_unit, fuelSystem),
    [snapshot, completed, t, user?.distance_unit, fuelSystem])
  const [status, setStatus] = useState('loading')
  const [attempt, setAttempt] = useState(0)
  const heading = useRef(null)
  const trigger = useRef(null)

  // Mark Done state
  const [completingRec, setCompletingRec] = useState(null)
  const [recForm, setRecForm] = useState({ mileage: '', notes: '' })
  const completion = useOperationKey(JSON.stringify([completingRec?.occurrence, recForm.mileage, recForm.notes]))
  const [completing, setCompleting] = useState(false)
  const [recError, setRecError] = useState(null)
  const [recSuccess, setRecSuccess] = useState(false)

  const handleMarkDone = (rec, e) => {
    e.preventDefault()
    e.stopPropagation()
    trigger.current = e.currentTarget
    setCompletingRec(rec)
    setRecForm({ mileage: '', notes: '' })
    setRecError(null)
    setRecSuccess(false)
  }

  const handleCompleteSubmit = async () => {
    if (!completingRec || completing || recSuccess) return
    setCompleting(true)
    setRecError(null)
    try {
      const payload = {
        component: 'general_service',
      }
      // Zero is a reading, and "1e3" is 1000, not 1; a fraction is refused, not cut (FIX-085).
      const mileage = nonNegativeWholeNumber(recForm.mileage)
      if (Number.isNaN(mileage)) {
        setRecError(t('validation.wholeNumber'))
        return
      }
      if (mileage !== null) payload.mileage = mileage
      if (recForm.notes.trim()) {
        payload.notes = recForm.notes.trim()
      }
      const { data } = await vehicleApi.completeHealthAction(completingRec.vehicleId, payload, completion.request)
      completion.finish()
      setRecSuccess(true)
      setCompleted(prev => new Set(prev).add(completingRec.occurrence).add(`service:${data.service_entry_id}`))
      refreshAlerts()
    } catch (err) {
      setRecError(err.response?.data?.error || t('common.failed') || 'Failed. Please try again.')
    } finally {
      setCompleting(false)
    }
  }

  function closeDialog() {
    setCompletingRec(null)
    setRecError(null)
    setRecSuccess(false)
    const target = trigger.current?.isConnected ? trigger.current : heading.current
    target?.focus()
  }

  const handleCloseRecModal = () => {
    if (!completing) closeDialog()
  }

  useEffect(() => {
    if (!recSuccess) return
    const timer = setTimeout(closeDialog, 1000)
    return () => clearTimeout(timer)
  }, [recSuccess])

  useEffect(() => {
    let active = true
    async function loadAlerts() {
      const { data } = await checklistApi.getRecommendations()
      if (!active) return
      // Older grouped responses predate as_of. Service offsets also use UTC.
      const asOf = data?.as_of ?? new Date().toISOString().slice(0, 10)
      if (!Array.isArray(data?.vehicles) || !parseCalendarDate(asOf)) {
        throw new Error('Missing checklist recommendations')
      }
      const vehicles = data.vehicles.filter(validRow)
      setSnapshot({ vehicles, asOf })
      // Inspections use the same active, owner-scoped list. No third
      // request on opening Checklists, even with many vehicles.
      if (vehicles.length || data.vehicles.length === 0) onGarage(vehicles)
      setStatus(vehicles.length === data.vehicles.length ? 'ready' : vehicles.length ? 'partial' : 'failed')
    }
    loadAlerts().catch(() => {
      if (active) setStatus('failed')
    })
    return () => { active = false }
  }, [attempt, onGarage])

  function refreshAlerts() {
    setStatus('loading')
    setAttempt(value => value + 1)
  }

  function retry() {
    heading.current.focus({ preventScroll: true })
    refreshAlerts()
  }

  const getPriorityBadge = (priority) => {
    const styles = {
      high: 'bg-red-500/20 text-red-500',
      medium: 'bg-amber-500/20 text-amber-500',
      low: 'bg-green-500/20 text-green-500',
    }
    const labels = {
      high: t('checklistsPage.urgent') || 'Urgent',
      medium: t('checklistsPage.soon') || 'Soon',
      low: t('checklistsPage.info') || 'Info',
    }
    return (
      <span className={`text-2xs px-2 py-0.5 rounded-full font-medium ${styles[priority]}`}>
        {labels[priority]}
      </span>
    )
  }

  return (
    <section aria-labelledby="vehicle-alerts-title">
      <h2 id="vehicle-alerts-title" ref={heading} tabIndex={-1} className="mb-4 text-sm font-semibold text-(--color-text-secondary)">
        {t('checklistsPage.vehicleAlerts')}
      </h2>

      {status === 'loading' && (
        <div className="space-y-3">
          <p role="status" className="text-sm text-(--color-text-secondary)">{t('checklistsPage.loadingAlerts')}</p>
          {!recommendations.length && <>
            <div aria-hidden="true" className="skeleton h-20 rounded-xl" />
            <div aria-hidden="true" className="skeleton h-20 rounded-xl" />
          </>}
        </div>
      )}
      {(status === 'failed' || status === 'partial') && (
        <div className="card mb-3 flex flex-wrap items-center justify-between gap-3 text-sm">
          <p id="vehicle-alerts-error" role="alert">
            {t(status === 'partial' ? 'checklistsPage.alertsIncomplete' : 'checklistsPage.alertsUnavailable')}
          </p>
          <button type="button" onClick={retry} aria-describedby="vehicle-alerts-error" className="btn btn-secondary scroll-my-24">
            {t('common.retry')}
          </button>
        </div>
      )}

      {/* Recommendations List */}
      {status === 'ready' && recommendations.length === 0 && (
        <div className="card text-center py-12">
          <div className="w-16 h-16 rounded-full bg-green-500/10 flex items-center justify-center mx-auto mb-4">
            <span className="text-green-500">{Icons.check}</span>
          </div>
          <h3 className="text-sm font-medium mb-1">
            {t('checklistsPage.allGood') || 'All Good!'}
          </h3>
          <p className="text-xs text-(--color-text-secondary)">
            {t('checklistsPage.noRecommendations') || 'No urgent recommendations for your vehicles'}
          </p>
        </div>
      )}
      {recommendations.length > 0 && (
        <div className="space-y-3">
          {recommendations.map(rec => {
            const canMarkDone = rec.type === 'service_due'
            const cardContent = (
              <>
                <div className={`w-10 h-10 rounded-xl ${rec.bgColor} flex items-center justify-center shrink-0 ${rec.color}`}>
                  {rec.icon}
                </div>
                
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <p className="text-sm font-medium truncate">{rec.title}</p>
                    {getPriorityBadge(rec.priority)}
                  </div>
                  <p className="text-xs text-(--color-text-secondary) flex items-center gap-1">
                    <span className="text-(--color-text-muted)">{Icons.car}</span>
                    {rec.vehicleName}
                  </p>
                  <p className="text-xs text-(--color-text-muted) mt-1">
                    {rec.consumption ?? (rec.daysUntil < 0
                      ? t('checklistsPage.overdue')
                      : rec.daysUntil === 0 ? t('common.today')
                        : `${rec.daysUntil} ${t('common.days')} ${t('checklistsPage.remaining')}`)}
                  </p>
                </div>
              </>
            )

            if (canMarkDone) {
              return (
                <div key={rec.id} className="card flex items-start gap-3 touch-manipulation">
                  <Link
                    to={`/vehicles/${rec.vehicleId}`}
                    className="flex items-start gap-3 flex-1 min-w-0"
                  >
                    {cardContent}
                  </Link>
                  <button
                    onClick={(e) => handleMarkDone(rec, e)}
                    className="shrink-0 flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium border border-green-500/40 text-green-600 dark:text-green-400 bg-green-500/10 hover:bg-green-500/20 active:scale-95 transition-all touch-manipulation self-center"
                    aria-label={`${t('vehicleHealth.markDone') || 'Mark as Done'}: ${rec.title}`}
                  >
                    {Icons.check}
                    <span className="hidden sm:inline">{t('vehicleHealth.markDone') || 'Done'}</span>
                  </button>
                </div>
              )
            }

            return (
              <Link
                key={rec.id}
                to={`/vehicles/${rec.vehicleId}`}
                className="card flex items-start gap-3 touch-manipulation"
              >
                {cardContent}
                <span className="material-icons-outlined icon-sm text-(--color-text-muted) shrink-0">
                  chevron_right
                </span>
              </Link>
            )
          })}
        </div>
      )}

      {/* Summary */}
      {status === 'ready' && recommendations.length > 0 && (
        <div className="mt-6 grid grid-cols-3 gap-3">
          <div className="card text-center py-3">
            <p className="text-lg font-semibold text-red-500">
              {recommendations.filter(r => r.priority === 'high').length}
            </p>
            <p className="text-2xs text-(--color-text-muted)">
              {t('checklistsPage.urgent') || 'Urgent'}
            </p>
          </div>
          <div className="card text-center py-3">
            <p className="text-lg font-semibold text-amber-500">
              {recommendations.filter(r => r.priority === 'medium').length}
            </p>
            <p className="text-2xs text-(--color-text-muted)">
              {t('checklistsPage.soon') || 'Soon'}
            </p>
          </div>
          <div className="card text-center py-3">
            <p className="text-lg font-semibold text-green-500">
              {recommendations.filter(r => r.priority === 'low').length}
            </p>
            <p className="text-2xs text-(--color-text-muted)">
              {t('checklistsPage.info') || 'Info'}
            </p>
          </div>
        </div>
      )}

      {/* Mark Done Modal */}
      {completingRec && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
          onClick={handleCloseRecModal}
          role="presentation"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="rec-mark-done-title"
            onKeyDown={event => {
              if (event.key === 'Escape') handleCloseRecModal()
              if (event.key !== 'Tab') return
              const fields = event.currentTarget.querySelectorAll('input:enabled, textarea:enabled, button:enabled')
              const first = fields[0], last = fields[fields.length - 1]
              if (event.shiftKey ? event.target === first : event.target === last) {
                event.preventDefault()
                const target = event.shiftKey ? last : first
                target.focus()
              }
            }}
            className="bg-(--color-bg-card) rounded-2xl border border-(--color-border) w-full max-w-sm shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="px-5 pt-5 pb-4 border-b border-(--color-border)">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-green-500/10 text-green-500 shrink-0">
                  {Icons.check}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 id="rec-mark-done-title" className="font-semibold text-base">
                    {t('vehicleHealth.markDoneTitle') || 'Log Completed Service'}
                  </h3>
                  <p className="text-xs text-(--color-text-secondary) truncate mt-0.5">
                    {completingRec.title} — {completingRec.vehicleName}
                  </p>
                </div>
              </div>
            </div>

            {/* Modal body */}
            <div className="px-5 py-4 space-y-4">
              {/* Mileage — optional */}
              <div>
                <label htmlFor="rec-mark-done-mileage" className="block text-sm font-medium mb-1.5">
                  {t('vehicleHealth.markDoneMileageOptional') || 'Mileage at Service (optional)'}
                </label>
                <input
                  id="rec-mark-done-mileage"
                  autoFocus
                  type="number"
                  inputMode="numeric"
                  min="0"
                  max="9999999"
                  value={recForm.mileage}
                  onChange={(e) => setRecForm(prev => ({ ...prev, mileage: e.target.value }))}
                  className="input w-full"
                  disabled={completing}
                  aria-label={t('vehicleHealth.markDoneMileage') || 'Mileage at Service'}
                />
              </div>

              {/* Notes — optional */}
              <div>
                <label htmlFor="rec-mark-done-notes" className="block text-sm font-medium mb-1.5">
                  {t('vehicleHealth.markDoneNotes') || 'Notes (optional)'}
                </label>
                <textarea
                  id="rec-mark-done-notes"
                  rows={2}
                  value={recForm.notes}
                  onChange={(e) => setRecForm(prev => ({ ...prev, notes: e.target.value }))}
                  className="input w-full resize-none"
                  disabled={completing}
                  maxLength={500}
                />
              </div>

              {/* Error */}
              {recError && (
                <p role="alert" className="text-xs text-red-500 bg-red-500/10 rounded-lg px-3 py-2">
                  {recError}
                </p>
              )}

              {/* Success */}
              {recSuccess && (
                <p role="status" className="text-xs text-green-600 dark:text-green-400 bg-green-500/10 rounded-lg px-3 py-2 flex items-center gap-2">
                  {Icons.check}
                  {t('vehicleHealth.markDoneSuccess') || 'Service recorded successfully'}
                </p>
              )}
            </div>

            {/* Modal footer */}
            <div className="px-5 pb-5 flex gap-3">
              <button
                onClick={handleCloseRecModal}
                disabled={completing}
                className="flex-1 btn btn-secondary"
              >
                {t('vehicleHealth.markDoneCancel') || 'Cancel'}
              </button>
              <button
                onClick={handleCompleteSubmit}
                disabled={completing || recSuccess}
                className="flex-1 btn btn-primary flex items-center justify-center gap-2"
              >
                {completing ? (
                  <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                ) : (
                  Icons.check
                )}
                {t('vehicleHealth.markDoneConfirm') || 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
