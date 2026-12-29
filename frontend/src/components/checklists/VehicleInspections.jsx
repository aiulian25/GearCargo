import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { validTaskOptions } from '../../hooks/useTaskOptions'
import { checklistApi } from '../../services/api'
import { parseInstant, parseCalendarDate } from '../../utils/dateFormat'
import { mutationOptions } from '../../utils/mutationProtocol'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { LinkedTask, TaskEditor } from './InspectionTask'

const field = 'input min-h-11 min-w-0 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const button = 'btn min-h-11 scroll-my-28 focus-visible:ring-(--color-text-primary)'
const lists = ['winter', 'summer', 'pre_purchase', 'state_inspection']
const badges = {
  unchecked: 'bg-(--color-bg-tertiary) text-(--color-text-secondary)',
  passed: 'bg-green-500/10 text-green-800 dark:text-green-300',
  failed: 'bg-amber-500/10 text-amber-800 dark:text-amber-300',
}
const positive = value => Number.isSafeInteger(value) && value > 0
const label = (item, t) => item.custom_label || t(`seasonalChecklists.items.${item.item_id}`)
const period = (item, t) => t('inspections.period', { year: item.season_year, number: item.occurrence })
const inScope = (data, list, vehicle) => data?.inspection_version === 1 && data.vehicle_id === vehicle
  && data.checklist_id === list && positive(data.season_year) && positive(data.occurrence)

// A missing result is represented explicitly. Don't treat a failed or
// incompatible read as a fresh inspection, especially before a reset.
function validItem(item) {
  if (typeof item?.item_id !== 'string' || !item.item_id ||
    typeof item.status !== 'string' || !Object.hasOwn(badges, item.status)) return false
  if (item.item_id.startsWith('custom_')
    ? typeof item.custom_label !== 'string' || !item.custom_label.trim()
    : item.custom_label !== null) return false
  if (item.note !== null && (item.status !== 'failed' || typeof item.note !== 'string')) return false
  return item.id === null
    ? item.revision === null && item.updated_at === null && item.status === 'unchecked'
    : positive(item.id) && positive(item.revision) && !!parseInstant(item.updated_at)
}

// A missing or malformed task must never enable a second creation.
function validTask({ task, id }, optionsVersion) {
  if (task === null) return true
  if (!id || !task) return false
  if (task.state === 'deleted') return task.id === null
  return ['open', 'completed'].includes(task.state) && positive(task.id)
    && typeof task.title === 'string' && !!task.title.trim()
    && (task.priority === null || ['low', 'medium', 'high'].includes(task.priority))
    && (task.due_date === null || !!parseCalendarDate(task.due_date))
    && (optionsVersion !== 1 || validTaskOptions(task))
}

function validSnapshot(data, list, vehicle) {
  return inScope(data, list, vehicle) && positive(data.vehicle_revision) && typeof data.can_reset === 'boolean'
    && Array.isArray(data.items) && data.items.length > 0 && data.items.every(validItem)
    && new Set(data.items.map(item => item.item_id)).size === data.items.length
    && Array.isArray(data.history) && data.history.every(item => validItem(item) && item.id !== null
      && positive(item.occurrence) && positive(item.season_year) && (item.reset_at === null || parseInstant(item.reset_at)))
    && (data.task_version !== 1 || [...data.items, ...data.history].every(item => validTask(item, data.task_options_version)))
    && (data.history_next === null || positive(data.history_next))
}

// A later reset or removal can move the item to a different history page.
// If the result is present, verify the link before offering any further action.
function checkTaskRefresh(snapshot, receipt) {
  const item = snapshot.items.find(row => row.id === receipt.result_id)
    ?? snapshot.history.find(row => row.id === receipt.result_id)
  if (snapshot.task_version !== 1 || (item && item.task?.state !== 'deleted' && item.task?.id !== receipt.todo_id)) {
    throw new Error('Inspection task link unavailable')
  }
}

function InspectionEditor({ item, busy, disabled, onSave, onCancel }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState(item.status)
  const [note, setNote] = useState(item.note ?? '')
  const text = status === 'failed' && note.trim() ? note.trim() : null
  const changed = status !== item.status || text !== item.note
  useUnsavedChanges(changed)
  return (
    <form className="space-y-3 mt-2" onSubmit={event => {
      event.preventDefault()
      if (changed && !disabled) onSave({ item_id: item.item_id, result_revision: item.revision, status, note: text })
    }} onKeyDown={event => { if (!busy && event.key === 'Escape') onCancel() }}>
      <div>
        <label className="label" htmlFor="inspection-status">{t('inspections.outcome')}</label>
        <select id="inspection-status" autoFocus className={field} value={status} disabled={busy}
          onChange={event => setStatus(event.target.value)}>
          {Object.keys(badges).map(value => <option key={value} value={value}>{t(`inspections.${value}`)}</option>)}
        </select>
      </div>
      {status === 'failed' && <div>
        <label className="label" htmlFor="inspection-note">{t('inspections.note')}</label>
        <textarea id="inspection-note" className={field} value={note} maxLength={500} disabled={busy}
          onChange={event => setNote(event.target.value)} rows={3} />
      </div>}
      <p className="text-xs text-(--color-text-secondary)">{t('inspections.switchHint')}</p>
      <div className="flex flex-wrap gap-2">
        <button id="inspection-save" className={button + ' btn-primary'} disabled={disabled || !changed}>
          {t(item.id ? 'inspections.update' : 'inspections.save')}
        </button>
        <button id="inspection-cancel" type="button" className={button + ' btn-secondary'} disabled={busy}
          onClick={onCancel}>{t('common.cancel')}</button>
      </div>
    </form>
  )
}

function Outcome({ item }) {
  const { t } = useTranslation()
  return (
    <>
      <span className="flex flex-wrap items-center justify-between gap-2">
        <bdi className="font-medium min-w-0">{label(item, t)}</bdi>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${badges[item.status]}`}>
          {t(`inspections.${item.status}`)}
        </span>
      </span>
      {item.note && <bdi className="block whitespace-pre-wrap mt-1 text-(--color-text-secondary)">{item.note}</bdi>}
    </>
  )
}

function Inspection({ list, vehicle, vehicleName, owner, busy, setBusy }) {
  const { t } = useTranslation()
  const { formatDateTime } = useDateFormat()
  const [data, setData] = useState(null)
  const [editing, setEditing] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const [offline, setOffline] = useState(!navigator.onLine)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historyError, setHistoryError] = useState(false)
  const controller = useRef(null)
  const sending = useRef(false)
  const intent = useRef(null)
  const opener = useRef(null)
  const taskTarget = useRef(null)
  const reload = error && error !== 'saveFailed' && error !== 'taskInvalid'
  const disabled = busy || offline || !!reload

  useEffect(() => {
    const connection = () => setOffline(!navigator.onLine)
    window.addEventListener('online', connection)
    window.addEventListener('offline', connection)
    return () => {
      window.removeEventListener('online', connection)
      window.removeEventListener('offline', connection)
    }
  }, [])

  useEffect(() => {
    const active = new AbortController()
    controller.current = active
    readInspection(list, vehicle, active.signal)
      .then(snapshot => { if (!active.signal.aborted) setData(snapshot) })
      .catch(failure => { if (!active.signal.aborted) setError(errorKey(failure, 'loadFailed')) })
    return () => active.abort()
  }, [attempt, list, vehicle])

  // Restore keyboard position after saving or retrying a failed read.
  const heading = useRef(null)
  const alert = useRef(null)
  useLayoutEffect(() => {
    if (!busy && !confirm && !editing && opener.current && (data || error)) {
      const linked = taskTarget.current && document.getElementById(`inspection-link-${taskTarget.current}`)
      const target = linked ?? opener.current
      taskTarget.current = null
      opener.current = null
      if (target.isConnected && !target.disabled) target.focus()
      else (alert.current ?? heading.current)?.focus()
    }
  }, [busy, editing, confirm, data, error])

  function close() {
    setEditing(null)
    setConfirm(false)
    if (!reload) setError(null)
  }

  function retry(event) {
    opener.current = event.currentTarget
    close()
    setError(null)
    setNotice(null)
    setData(null)
    setHistoryError(false)
    intent.current = null
    setAttempt(n => n + 1)
  }

  async function save(changes, action = changes ? 'save' : 'reset') {
    if (disabled || sending.current || loadingHistory || !navigator.onLine) return
    const { vehicle_revision, season_year, occurrence, items } = data
    const isTask = action === 'task'
    const body = { vehicle_revision, season_year, occurrence, ...(changes ?? {
      results: items.filter(item => item.id).map(({ id, revision }) => ({ id, revision })),
    }) }
    const fingerprint = JSON.stringify(body)
    const signal = controller.current.signal
    sending.current = true
    setBusy(true)
    let acknowledged = false
    setError(null)
    setNotice(null)
    try {
      // Retry the original intent after a lost response. Editing an input
      // starts a new intent against the same displayed revision.
      if (intent.current?.fingerprint !== fingerprint) {
        intent.current = { fingerprint, options: mutationOptions(null) }
      }
      const write = {
        task: checklistApi.createInspectionTask,
        save: checklistApi.saveInspection,
        reset: checklistApi.resetInspection,
      }[action]
      const { data: result } = await write(list, vehicle, body, { ...intent.current.options, _offlineIdentity: owner, signal })
      if (signal.aborted) return
      if (!inScope(result, list, vehicle) || result.action !== action || result.occurrence !== occurrence ||
          result.season_year !== season_year || (changes ? !positive(result.result_id) : result.result_id !== null) ||
          (isTask && (result.result_id !== changes.result_id || !positive(result.todo_id) || typeof result.created !== 'boolean'))) {
        throw new Error('Invalid inspection receipt')
      }
      acknowledged = true
      intent.current = null
      setEditing(null)
      setConfirm(false)
      if (isTask) taskTarget.current = result.result_id
      setNotice(isTask ? (result.created ? 'taskCreated' : 'taskExisting') : changes ? 'saved' : 'resetDone')
      // A receipt confirms the write even if reading current history fails.
      // A retry in that case must only reload, never resubmit an inspection.
      const snapshot = await readInspection(list, vehicle, signal)
      if (!signal.aborted) {
        if (isTask) checkTaskRefresh(snapshot, result)
        setData(snapshot)
        setHistoryError(false)
      }
    } catch (failure) {
      if (!signal.aborted) {
        if (acknowledged) setData(null)
        const invalidTask = isTask && !acknowledged && failure?.response?.status === 400
        setError(invalidTask ? 'taskInvalid' : errorKey(failure, acknowledged ? 'loadFailed' : 'saveFailed'))
      }
    } finally {
      sending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  async function older() {
    const signal = controller.current.signal
    setHistoryError(false)
    setLoadingHistory(true)
    try {
      const page = await readInspection(list, vehicle, signal, data.history_next)
      if (signal.aborted) return
      if (page.occurrence !== data.occurrence || page.season_year !== data.season_year ||
          page.vehicle_revision !== data.vehicle_revision || page.task_version !== data.task_version ||
          page.task_options_version !== data.task_options_version || page.workshop_version !== data.workshop_version) {
        setError('changed')
        return
      }
      const seen = new Set(data.history.map(row => row.id))
      setData({ ...data, history: [...data.history, ...page.history.filter(row => !seen.has(row.id))], history_next: page.history_next })
    } catch {
      if (!signal.aborted) setHistoryError(true)
    } finally {
      if (!signal.aborted) setLoadingHistory(false)
    }
  }

  function open(event, item, task = false) {
    if (busy || reload) return
    opener.current = event.currentTarget
    setEditing(item ? { item, task } : null)
    setConfirm(!item)
    setNotice(null)
    setError(null)
  }

  const message = (
    <>
      {busy && <p role="status">{t(editing?.task || notice?.startsWith('task') ? 'inspections.taskSaving' : 'inspections.saving')}</p>}
      {notice && !busy && <p role="status" id="inspection-success">{t(`inspections.${notice}`)}</p>}
      {error && <div className="space-y-2">
        <p role="alert" tabIndex={-1} ref={alert} id="inspection-error">{t(`inspections.${error}`)}</p>
        {reload && <button id="inspection-retry" type="button" onClick={retry} disabled={offline}
          className={button + ' btn-secondary'}>{t('common.retry')}</button>}
      </div>}
    </>
  )
  if (!data) return error ? message : <p role="status">{t('common.loading')}</p>
  return (
    <section aria-labelledby="inspection-heading" className="mt-4 space-y-3 wrap-anywhere">
      <h2 id="inspection-heading" ref={heading} tabIndex={-1} className="scroll-my-28 font-semibold">{period(data, t)}</h2>
      {offline && <p role="status">{t('inspections.online')}</p>}
      {!editing && !confirm && message}
      <ul className="space-y-2">
        {data.items.map(item => {
          const expanded = editing?.item === item
          const plan = expanded && editing.task
          return (
            <li key={item.item_id} data-inspection-item={item.item_id}
              className="rounded-xl bg-(--color-bg-secondary) border border-(--color-border) p-3">
              <button type="button" data-status={item.status} aria-expanded={expanded && !plan} disabled={busy || confirm || !!reload || editing?.task}
                className="block text-left w-full min-h-11 rounded-md scroll-my-28 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-(--color-accent)"
                onClick={event => expanded ? close() : open(event, item)}>
                <Outcome item={item} />
              </button>
              {data.task_version === 1 && item.task && <LinkedTask task={item.task} vehicle={vehicle}
                workshop={data.workshop_version === 1}
                disabled={disabled || confirm || !!editing} resultId={item.id} />}
              {data.task_version === 1 && item.status === 'failed' && !item.task && <button type="button"
                data-inspection-task="create" hidden={plan} className={button + ' btn-secondary mt-2'}
                aria-label={`${t('inspections.taskOffer')} · ${label(item, t)}`}
                disabled={disabled || !!editing || confirm || loadingHistory} onClick={event => open(event, item, true)}>
                {t('inspections.taskOffer')}
              </button>}
              {expanded && <>
                {plan
                  ? <TaskEditor item={item} title={label(item, t)} vehicleName={vehicleName} busy={busy}
                    supportsOptions={data.task_options_version === 1}
                    disabled={disabled || loadingHistory} onSave={changes => save(changes, 'task')} onCancel={close} />
                  : <InspectionEditor item={item} busy={busy} disabled={disabled || loadingHistory} onSave={save} onCancel={close} />}
                {message}
              </>}
            </li>
          )
        })}
      </ul>
      <button id="inspection-reset" type="button" className={button + ' btn-secondary'}
        disabled={disabled || !!editing || loadingHistory || !data.can_reset} onClick={event => open(event, null)}>
        {t('inspections.reset')}
      </button>
      {confirm && <div className="space-y-2">
        <p id="inspection-confirm-question">{t('inspections.confirm')}</p>
        <div className="flex flex-wrap gap-2">
          <button id="inspection-confirm" type="button" className={button + ' btn-primary'} autoFocus
            aria-describedby="inspection-confirm-question" disabled={disabled} onClick={() => save(null)}>
            {t('inspections.start')}
          </button>
          <button type="button" disabled={busy} onClick={close} className={button + ' btn-secondary'}>{t('common.cancel')}</button>
        </div>
        {message}
      </div>}
      <div id="inspection-history" className="space-y-2 border-t border-(--color-border) pt-4">
        <h3 className="font-semibold">{t('inspections.history')}</h3>
        {!data.history.length && <p className="text-(--color-text-secondary)">{t('inspections.empty')}</p>}
        <ul className="divide-y divide-(--color-border)">
          {data.history.map(item => (
            <li key={item.id} data-history-item={item.item_id} className="py-3">
              <Outcome item={item} />
              {data.task_version === 1 && item.task && <LinkedTask task={item.task} vehicle={vehicle}
                workshop={data.workshop_version === 1}
                disabled={disabled || confirm || !!editing} resultId={item.id} />}
              <p className="text-xs text-(--color-text-secondary) mt-1">{period(item, t)} · <time dateTime={item.updated_at}>
                {formatDateTime(item.updated_at)}
              </time></p>
            </li>
          ))}
        </ul>
        {historyError && <p role="alert">{t('inspections.historyFailed')}</p>}
        {loadingHistory && <p role="status">{t('common.loading')}</p>}
        {data.history_next && <button id="inspection-older" className={button + ' btn-secondary'}
          disabled={disabled || loadingHistory || confirm} onClick={older}>{t('inspections.older')}</button>}
      </div>
    </section>
  )
}

async function readInspection(list, vehicle, signal, before) {
  const response = await checklistApi.getInspection(list, vehicle, signal, before)
  if (response.headers?.['x-gearcargo-cached'] === '1' || !validSnapshot(response.data, list, vehicle)) {
    throw new Error('Invalid inspection snapshot')
  }
  return response.data
}

function errorKey(failure, fallback) {
  if (failure?.response?.data?.code === 'VEHICLE_ARCHIVED') return 'archived'
  return [404, 409, 428].includes(failure?.response?.status) ? 'changed' : fallback
}

export default function VehicleInspections({ garage, checklists, children }) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState('')
  const [list, setList] = useState(() => checklists.find(entry => lists.includes(entry.id))?.id ?? lists[0])
  const [owner, setOwner] = useState(getBoundIdentity)
  // A recommendations retry can replace the garage during a save.
  const [savingVehicle, setSavingVehicle] = useState(null)
  const nameCounts = new Map()
  for (const car of garage ?? []) nameCounts.set(car.name, (nameCounts.get(car.name) ?? 0) + 1)
  const vehicleName = car => nameCounts.get(car.name) > 1 ? `${car.name} · #${car.id}` : car.name
  const busy = !!savingVehicle
  const vehicle = savingVehicle ?? garage?.find(car => car.id === Number(selected))
  useEffect(() => {
    const invalidate = () => {
      if (!sameIdentity(owner, getBoundIdentity())) setOwner(null)
    }
    window.addEventListener('offline-identity-changed', invalidate)
    return () => window.removeEventListener('offline-identity-changed', invalidate)
  }, [owner])
  return (
    <>
      {garage && sameIdentity(owner, getBoundIdentity()) && <div className="card mb-4 text-sm">
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="min-w-0">
            <label htmlFor="inspection-vehicle" className="label">{t('inspections.inspect')}</label>
            <select id="inspection-vehicle" value={vehicle ? selected : ''} className={field}
              disabled={busy || !garage.length} onChange={event => !busy && setSelected(event.target.value)}>
              <option value="">{t('inspections.account')}</option>
              {garage.map(car => <option key={car.id} value={car.id}>
                {vehicleName(car)}
              </option>)}
            </select>
          </div>
          {vehicle && <div className="min-w-0">
            <label htmlFor="inspection-checklist" className="label">{t('inspections.list')}</label>
            <select id="inspection-checklist" value={list} className={field} disabled={busy} onChange={event => !busy && setList(event.target.value)}>
              {checklists.filter(entry => lists.includes(entry.id)).map(entry =>
                <option key={entry.id} value={entry.id}>{t(`seasonalChecklists.${entry.id}.title`)}</option>)}
            </select>
          </div>}
        </div>
        <p className="mt-2 text-xs text-(--color-text-secondary)">{t(garage.length ? 'inspections.hint' : 'inspections.noVehicles')}</p>
        {vehicle && <Inspection key={vehicle.id + ':' + list} vehicle={vehicle.id} vehicleName={vehicleName(vehicle)} list={list} owner={owner}
          busy={busy} setBusy={active => setSavingVehicle(active ? vehicle : null)} />}
      </div>}
      <div hidden={!!vehicle}>{children}</div>
    </>
  )
}
