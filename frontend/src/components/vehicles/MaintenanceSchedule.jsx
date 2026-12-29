import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from '../../contexts/LanguageContext'
import { reminderApi, vehicleApi } from '../../services/api'
import { canSchedule, scheduleRequest, validPreview } from '../../utils/maintenancePreview'
import { mutationOptions } from '../../utils/mutationProtocol'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { reminderPath } from '../../utils/reminderRoutes'

const messages = {
  MAINTENANCE_MATCH: 'match',
  MAINTENANCE_MANUAL: 'protected',
  MAINTENANCE_CLOSED: 'closed',
  VEHICLE_ARCHIVED: 'archived',
  REVISION_CONFLICT: 'changed',
}

export default function MaintenanceSchedule({
  snapshot, component, draft, result, change, cached, onRefresh, pending, setPending,
}) {
  const { t } = useTranslation()
  const label = name => t(`maintenancePreview.${name}`)
  const [offline, setOffline] = useState(!navigator.onLine)
  const [owner] = useState(getBoundIdentity)
  const [locked, setLocked] = useState(null)
  const [lastOutcome, setOutcome] = useState(null)
  const request = useRef(null)
  const intents = useRef({})
  const { scheduled, last_service: last, key } = component
  const outcome = lastOutcome?.key === key ? lastOutcome : null
  const supported = canSchedule(snapshot, component)
  const closed = component.closed && last
  const { dueDate, dueMileage, errors } = result
  const badLead = !!dueDate && (!/^\d+$/.test(draft.days) || Number(draft.days) > 365)
  const invalid = (!dueDate && dueMileage === null) || badLead || Object.keys(errors).length > 0
  const payload = scheduleRequest(snapshot, component, draft, t(`vehicleHealth.components_${key}`))
  const fingerprint = JSON.stringify(payload)
  const saved = outcome?.id
  const link = reminderPath(saved ?? scheduled?.id)
  const readOnly = cached || offline || !supported || closed || scheduled?.manual || locked || !owner

  useEffect(() => {
    const connection = () => setOffline(!navigator.onLine)
    window.addEventListener('online', connection)
    window.addEventListener('offline', connection)
    return () => {
      request.current?.abort()
      window.removeEventListener('online', connection)
      window.removeEventListener('offline', connection)
    }
  }, [])

  async function save() {
    if (readOnly || !navigator.onLine || invalid || request.current) return
    const controller = new AbortController()
    const { signal } = controller
    request.current = controller
    setPending(true)
    setOutcome(null)
    try {
      // A missing reply can follow a committed save. Replay the original
      // request verbatim, but start a new operation for changed inputs.
      if (intents.current[key]?.fingerprint !== fingerprint) {
        intents.current[key] = { fingerprint, options: mutationOptions(null) }
      }
      const { data } = await reminderApi.saveMaintenance(payload, {
        ...intents.current[key].options, _offlineIdentity: owner, signal,
      })
      if (signal.aborted) return
      const record = data?.reminder
      if (!reminderPath(record?.id) || (scheduled && scheduled.id !== record.id) || record.vehicle_id !== snapshot.vehicle_id ||
          record.maintenance_component !== key || !['created', 'updated', 'unchanged'].includes(data.outcome)) {
        throw new Error('Invalid maintenance receipt')
      }
      delete intents.current[key]
      const confirmation = { key, id: record.id, status: data.outcome, fingerprint }
      // A successful POST is durable even if the new snapshot is unavailable.
      // Never retry that write to recover from a failed read.
      try {
        const fresh = await vehicleApi.getMaintenancePreview(snapshot.vehicle_id, signal)
        if (signal.aborted) return
        const next = fresh.data?.components?.find(item => item.key === key)
        if (!next || !validPreview(fresh.data, snapshot.vehicle_id) || !canSchedule(fresh.data, next) ||
            fresh.headers?.['x-gearcargo-cached'] === '1' || snapshot.revision !== fresh.data.revision ||
            next.last_service?.id !== last?.id || next.last_service?.revision !== last?.revision ||
            next.scheduled?.id !== record.id || next.scheduled.revision !== record.revision) {
          throw new Error('Stale maintenance preview')
        }
        onRefresh(fresh.data)
        // A newly created reminder now has an id and revision. Keep its
        // success notice only while the just-saved values are still shown.
        const current = scheduleRequest(fresh.data, next, draft, next.scheduled.title)
        setOutcome({ ...confirmation, fingerprint: JSON.stringify(current) })
      } catch {
        if (signal.aborted) return
        setLocked('refreshFailed')
        setOutcome({ ...confirmation, stale: true })
      }
    } catch (error) {
      if (signal.aborted) return
      const { response } = error
      const reason = messages[response?.data?.code] ?? (response?.status === 409 ? 'changed' : 'saveFailed')
      if (reason === 'archived') setLocked('archived')
      setOutcome({ key, error: reason, fingerprint })
    } finally {
      request.current = null
      if (!signal.aborted) setPending(false)
    }
  }

  return (
    <section className="space-y-3 border-t border-(--color-border) pt-3">
      {!cached && !supported && <p role="status">{label('readOnly')}</p>}
      {!cached && offline && <p role="status">{label('onlineOnly')}</p>}
      {supported && scheduled?.manual && <p role="status">{label('protected')}</p>}
      {supported && closed && <p role="status">{label('closed')}</p>}
      {supported && component.closed && !last && <p role="status">{label('newStart')}</p>}
      {locked && (!outcome || (outcome.error && outcome.fingerprint !== fingerprint)) && <p role="status">{label(locked)}</p>}
      {!readOnly && (
        <>
          {scheduled && component.interval && scheduled.basis.distance !== component.interval &&
            <p id="preview-interval-change" className="font-medium">{label('intervalChange')}</p>}
          <fieldset className="min-w-0 space-y-2" disabled={pending}>
            <legend className="font-semibold">{t('reminderDelivery.title')}</legend>
            <div className="flex flex-wrap gap-x-5">
              {['email', 'push'].map(channel => (
                <label key={channel} className="inline-flex min-h-11 gap-2 items-center">
                  <input id={'preview-' + channel} type="checkbox" checked={draft[channel]}
                    className="size-5 scroll-my-28 accent-(--color-accent) focus-visible:outline-2 focus-visible:outline-offset-2"
                    onChange={event => change({ [channel]: event.target.checked })} />
                  {t(`reminderDelivery.${channel}`)}
                </label>
              ))}
            </div>
            {dueDate && (
              <div className="space-y-1">
                <label htmlFor="preview-days" className="block">{t('reminderDelivery.leadDays')}</label>
                <input id="preview-days" type="number" inputMode="numeric" min="0" max="365" step="1"
                  className="input max-w-36 min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)"
                  value={draft.days} onChange={event => change({ days: event.target.value })}
                  aria-invalid={badLead} aria-describedby={badLead ? 'preview-days-error' : undefined} />
                {badLead && <p id="preview-days-error" role="alert" className="text-red-700 dark:text-red-300">{label('badLead')}</p>}
              </div>
            )}
            <p className="text-(--color-text-secondary)">{label('delivery')}</p>
          </fieldset>
          <button type="button" id="preview-save" onClick={save} disabled={pending || invalid}
            className="btn btn-primary min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)">
            {label(scheduled ? 'update' : 'create')}
          </button>
        </>
      )}
      {pending && <p role="status">{label('saving')}</p>}
      {outcome?.error && outcome.fingerprint === fingerprint && (
        <p id="preview-failure" role="alert" className="text-red-700 dark:text-red-300">{label(outcome.error)}</p>
      )}
      {saved && (outcome.stale || outcome.fingerprint === fingerprint) && <p id="preview-success" role="status">{label(outcome.status)} {outcome.stale && label('refreshFailed')}</p>}
      {link && <Link id="preview-reminder-link" to={link} className="btn btn-secondary min-h-11 scroll-my-28">
        {label('view')}
      </Link>}
    </section>
  )
}
