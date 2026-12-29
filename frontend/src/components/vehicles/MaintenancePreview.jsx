import { useEffect, useState } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { vehicleApi } from '../../services/api'
import MaintenanceSchedule from './MaintenanceSchedule'
import { localeFor } from '../../utils/dateFormat'
import { initialProposal, matchingWork, proposal, validPreview } from '../../utils/maintenancePreview'

const control = 'input w-full min-w-0 min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const button = 'btn btn-secondary min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const secondary = 'text-(--color-text-secondary)'

// The service form stores a comma-separated list of type codes as its title.
// Preserve free text from imports and manual reminders.
const serviceTypes = ['oil_change', 'tire_rotation', 'brake_service', 'air_filter', 'cabin_filter',
  'transmission', 'coolant', 'spark_plugs', 'timing_belt', 'inspection', 'full_service', 'other']

function serviceName(title, t) {
  const codes = title.split(', ')
  if (!codes.every(code => serviceTypes.includes(code))) return title
  return codes.map(code => t(`serviceTypes.${code.replace(/_(.)/g, (_, c) => c.toUpperCase())}`)).join(', ')
}

function PreviewEditor({ snapshot, cached, onRefresh }) {
  const { t, language } = useTranslation()
  const { formatDate } = useDateFormat()
  const { components, distance_unit, current_mileage, today } = snapshot
  const [key, setKey] = useState(() => (components.find(item => item.interval) ?? components[0]).key)
  const [drafts, setDrafts] = useState({})
  const [pending, setPending] = useState(false)
  const component = components.find(item => item.key === key)
  const last = component.last_service
  const draft = drafts[key] ?? initialProposal(component)
  const result = proposal(draft, snapshot)
  const { dueDate, dueMileage, errors } = result
  const matches = matchingWork(snapshot.work, key, result)
  const unit = distance_unit && t(`common.${distance_unit}`)
  const distance = value => Number(value).toLocaleString(localeFor(language)) + ' ' + unit
  const label = (name, args) => t(`maintenancePreview.${name}`, args)

  const change = patch => setDrafts({ ...drafts, [key]: { ...draft, ...patch } })

  function refresh(data) {
    // Never apply an unreviewed revision to a draft for another component.
    // Leave the user's other drafts intact when the source is unchanged.
    const retained = { [key]: draft }
    for (const [name, values] of Object.entries(drafts)) {
      const original = snapshot.components.find(item => item.key === name)
      const next = data.components.find(item => item.key === name)
      if (name !== key && next && original.last_service?.id === next.last_service?.id &&
          original.last_service?.revision === next.last_service?.revision &&
          original.scheduled?.id === next.scheduled?.id && original.scheduled?.revision === next.scheduled?.revision) {
        retained[name] = values
      }
    }
    setDrafts(retained)
    onRefresh(data)
  }

  function field(name) {
    const id = 'preview-' + name
    const error = errors[name]
    const props = name === 'date' ? {
      type: 'date', min: '1900-01-01', max: today,
      // The native calendar's internal tab stops bypass the input's scroll
      // margin when returning from the matches list behind the sticky header.
      onFocus: event => event.currentTarget.scrollIntoView?.({ block: 'nearest', behavior: 'instant' }),
    } : { type: 'text', inputMode: 'numeric' }
    return (
      <div className="min-w-0 space-y-1">
        <label className="font-medium" htmlFor={id}>{label(name, { unit })}</label>
        <input {...props} id={id} className={control} value={draft[name]}
          aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined}
          onChange={event => change({ [name]: event.target.value })} />
        {error && <p id={id + '-error'} role="alert" className="text-red-700 dark:text-red-300">{label(error)}</p>}
      </div>
    )
  }

  return (
    <div className="grid lg:grid-cols-2 gap-5">
      <fieldset disabled={pending} className="min-w-0 space-y-4">
        <div className="space-y-1">
          <label className="font-medium" htmlFor="preview-component">{label('component')}</label>
          <select id="preview-component" value={key} className={control} onChange={event => setKey(event.target.value)}>
            {components.map(item => <option key={item.key} value={item.key}>{t(`vehicleHealth.components_${item.key}`)}</option>)}
          </select>
        </div>
        <div className={secondary} aria-live="polite">
          {last ? (
            <p className="wrap-anywhere">
              {label('latest')} · {last.title && <><bdi>{serviceName(last.title, t)}</bdi> · </>}{formatDate(last.date)}
              {last.odometer !== null && ' · ' + distance(last.odometer)}
            </p>
          ) : <p id="preview-missing-history">{label(distance_unit ? 'noHistory' : 'noDate')}</p>}
          <p>{!distance_unit ? label('unknownUnit') : component.interval
            ? label('saved', { interval: distance(component.interval) }) : label('noInterval')}</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 items-start">
          {field('date')}
          {field('months')}
          {distance_unit && field('odometer')}
          {distance_unit && field('distance')}
        </div>
        <button type="button" id="preview-reset" className={button}
          onClick={() => setDrafts({ ...drafts, [key]: initialProposal(component) })}>
          {label('reset')}
        </button>
      </fieldset>
      <div className="min-w-0 space-y-4">
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-tertiary) p-4 space-y-3"
          aria-live="polite" aria-atomic="true">
          <h3 className="font-semibold">{label('next')}</h3>
          {dueDate && (
            <div>
              <time id="preview-due-date" className="text-xl font-semibold" dateTime={dueDate}>{formatDate(dueDate)}</time>
              <p className={secondary}>{formatDate(draft.date)} + {Number(draft.months).toLocaleString(localeFor(language),
                { style: 'unit', unit: 'month', unitDisplay: 'long' })}</p>
              {dueDate <= today && <p className="font-medium">{label('dateReached')}</p>}
            </div>
          )}
          {dueMileage !== null && (
            <div>
              <p id="preview-due-mileage" data-value={dueMileage} className="text-xl font-semibold">{distance(dueMileage)}</p>
              <p className={secondary}>{distance(draft.odometer)} + {distance(draft.distance)}</p>
              {current_mileage !== null && current_mileage >= dueMileage && <p className="font-medium">{label('distanceReached')}</p>}
            </div>
          )}
          {dueDate && dueMileage !== null && <p>{label('earliest')}</p>}
          {!dueDate && dueMileage === null && <p>{label(Object.keys(errors).length ? 'unresolved' : 'start')}</p>}
        </section>
        <section id="preview-work" className="space-y-2">
          <h3 className="font-semibold">{label('existing')}</h3>
          {snapshot.work_truncated && <p id="preview-truncated" role="status">{label('truncated')}</p>}
          <p className={secondary} aria-live="polite">{matches.length || snapshot.work_truncated
            ? label('matchCount', { count: matches.length }) : label('none')}</p>
          {matches.length > 0 && (
            <ul tabIndex={0} aria-label={label('existing')}
              className="divide-y divide-(--color-border) max-h-72 overflow-auto wrap-anywhere scroll-my-28 focus-visible:outline-2">
              {matches.map(row => (
                <li key={row.kind + row.id} data-kind={row.kind} data-id={row.id} className="py-2">
                  <p className="font-medium">{label(row.kind)}{row.title && <> · <bdi>{row.kind === 'reminder' && !row.source_service_id
                    ? row.title : serviceName(row.title, t)}</bdi></>}</p>
                  <p>{[row.due_date && formatDate(row.due_date), row.due_mileage !== null && distance(row.due_mileage)]
                    .filter(Boolean).join(' · ') || label('unknownUnit')}</p>
                  <p className={secondary}>{row.reasons.map(reason => label(reason)).join(' · ')}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
        <MaintenanceSchedule snapshot={snapshot} component={component} draft={draft} change={change} result={result}
          cached={cached} pending={pending} setPending={setPending} onRefresh={refresh} />
      </div>
    </div>
  )
}

export default function MaintenancePreview({ vehicleId }) {
  const { t } = useTranslation()
  const { formatDate } = useDateFormat()
  const [attempt, setAttempt] = useState(0)
  const [view, setView] = useState({ loading: true })

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      // Skip an immediately unmounted preview, including StrictMode's first mount.
      await Promise.resolve()
      if (signal.aborted) return
      try {
        const { data, headers } = await vehicleApi.getMaintenancePreview(vehicleId, signal)
        if (signal.aborted) return
        if (!validPreview(data, vehicleId)) return setView({ failed: true })
        setView({ data, cached: headers?.['x-gearcargo-cached'] === '1' || !navigator.onLine })
      } catch (error) {
        if (signal.aborted) return
        const response = error.response
        setView(response?.status === 409 && response.data?.code === 'VEHICLE_ARCHIVED'
          ? { archived: true } : { failed: true })
      }
    }
    load()
    return () => controller.abort()
  }, [vehicleId, attempt])

  return (
    <div id="maintenance-preview" className="pt-4 space-y-4 text-sm">
      {view.loading && <p role="status">{t('common.loading')}</p>}
      {view.archived && <p id="preview-archived" role="status">{t('maintenancePreview.archived')}</p>}
      {view.failed && (
        <div role="alert" className="space-y-2">
          <p>{t('maintenancePreview.failed')}</p>
          <button type="button" className={button}
            onClick={() => { setView({ loading: true }); setAttempt(n => n + 1) }}>
            {t('common.retry')}
          </button>
        </div>
      )}
      {view.cached && <p id="preview-cached" role="status" className="font-medium">
        {t('maintenancePreview.cached', { date: formatDate(view.data.today) })}
      </p>}
      {view.data && (view.data.components.length ? (
        <>
          <p className={secondary}>{t('maintenancePreview.intro')}</p>
          <PreviewEditor snapshot={view.data} cached={view.cached} onRefresh={data => setView({ data })} />
        </>
      ) : <p id="preview-empty" role="status">{t('maintenancePreview.empty')}</p>)}
    </div>
  )
}
