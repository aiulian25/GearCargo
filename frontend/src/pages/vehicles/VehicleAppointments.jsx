import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useFieldArray, useForm } from 'react-hook-form'
import toast from 'react-hot-toast'
import { appointmentApi, vehicleApi, serviceApi, repairApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { useAuth } from '../../contexts/AuthContext'
import { useMutationIntent } from '../../hooks/useMutationIntent'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { mutationOptions } from '../../utils/mutationProtocol'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { workshopExpenseTitle } from '../../utils/workshopExpense'
import { appointmentTime } from '../../utils/appointmentTime'
import { useConfirm } from '../../components/ui/ConfirmDialog'
import FormField from '../../components/ui/FormField'
import { SkeletonList } from '../../components/ui/Skeleton'
import EmptyState from '../../components/ui/EmptyState'

const TARGETS = ['reminder_id', 'todo_id', 'service_id']

// Resolve only an ID from the URL. Work may not yet be in the due feed.
async function selection(params) {
  const tasks = params.getAll('todo')
  const visits = params.getAll('visit')
  if (!tasks.length && !visits.length) return {}
  const id = Number(tasks[0] ?? visits[0])
  if (tasks.length + visits.length !== 1 || !Number.isSafeInteger(id) || id < 1 || id > 2147483647 || String(id) !== (tasks[0] ?? visits[0])) {
    return { invalid: tasks.length ? 'taskUnavailable' : 'visitUnavailable' }
  }
  if (visits.length) return { visitId: id }
  const { data } = await appointmentApi.task(id).catch(error => {
    if (error.response?.status === 404) return { data: null }
    throw error
  })
  if (data?.id !== id || data.workshop_version !== 1 || data.completed !== false ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 ||
      typeof data.title !== 'string' || !data.title.trim() || data.title.length > 255) {
    return { invalid: 'taskUnavailable' }
  }
  return { task: data }
}

// Keep the potentially long service and repair histories off the planning path.
function CompleteVisit({ visits, ...props }) {
  const { t } = useTranslation()
  const [expenses, setExpenses] = useState(null)
  const [error, setError] = useState(false)
  const id = props.vehicle.id
  useEffect(() => {
    if (error) return
    let active = true
    const linked = new Set(visits.flatMap(visit => visit.expenses.map(entry => entry.entry_id)))
    async function loadExpenses(api) {
      const available = []
      let page = 1, pages
      do {
        const { data } = await api.getByVehicle(id, page++)
        if (!active) return
        pages = data.pages
        if (!Number.isSafeInteger(pages) || pages < 0) throw new Error('Incomplete expense history')
        for (const entry of data.entries) {
          if (entry.vehicle_id !== id || !Number.isSafeInteger(entry.id) || entry.id < 1 ||
              entry.type !== (api === serviceApi ? 'service' : 'repair') || !Number.isFinite(entry.amount) ||
              (entry.title != null && typeof entry.title !== 'string')) throw new Error('Mismatched expense')
          if (!linked.has(entry.id)) available.push(entry)
        }
      } while (page <= pages)
      return available
    }
    Promise.all([loadExpenses(serviceApi), loadExpenses(repairApi)]).then(groups => {
      if (active) setExpenses(groups.flat())
    }).catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [id, visits, error])
  if (expenses) return <VisitForm {...props} expenses={expenses} completing />
  return <div className="card space-y-3">
    {error ? <>
      <p role="alert">{t('appointments.expenseError')}</p>
      <button className="btn btn-secondary" onClick={() => setError(false)}>{t('appointments.refresh')}</button>
    </> : <SkeletonList rows={2} />}
    <button className="btn btn-secondary" onClick={props.onClose}>{t('common.cancel')}</button>
  </div>
}

function VisitForm({ record, vehicle, work = [], selected, expenses, completing, onSaved, onClose }) {
  const { t } = useTranslation()
  const { formatCurrency } = useCurrency()
  const { user } = useAuth()
  const intent = useMutationIntent()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const { register, control, watch, handleSubmit, formState: { isDirty } } = useForm({ defaultValues: completing ? { entry_ids: [], resolved_task_ids: [], no_cost: false } : {
    title: record?.title || selected?.title || '', shop_name: record?.shop_name || '', shop_contact: record?.shop_contact || '', notes: record?.notes || '',
    time_zone: record?.time_zone || user?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    start_local: record?.start_local || '', end_local: record?.end_local || '', start_fold: record?.start_fold ?? '', end_fold: record?.end_fold ?? '',
    prepare_minutes: record?.prepare_minutes ?? 1440, notify_push: record?.notify_push || false, notify_email: record?.notify_email || false,
    tasks: record?.tasks || (selected ? [{ ...selected, done: false }] : []),
  } })
  const noCost = completing && watch('no_cost')
  const hasCost = completing && watch('entry_ids').length > 0
  const { fields, append, remove } = useFieldArray({ control, name: 'tasks', keyName: 'formKey' })
  const choices = (selected ? [selected, ...work.filter(item => item.todo_id !== selected.todo_id)] : work)
    .filter(item => !fields.some(task => TARGETS.some(key => item[key] && item[key] === task[key])))
  const completionTitle = useRef(null)
  useEffect(() => { completionTitle.current?.focus() }, [])
  const markSaved = useUnsavedChanges(isDirty)
  useEffect(() => { if (record) intent.capture(record) }, [record, intent])
  const field = (name, type = 'text', props = {}) => <FormField id={`visit-${name}`} label={t(`appointments.${name}`)}>
    <input id={`visit-${name}`} className="input w-full min-w-0 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-(--color-text-primary) dark:scheme-dark" type={type} {...register(name)} {...props} />
  </FormField>
  const submit = async data => {
    if (busy || (completing && hasCost === noCost)) return
    setBusy(true); setError('')
    try {
      let result
      if (completing) result = await appointmentApi.action(record.id, 'complete', {
        entry_ids: (data.entry_ids || []).map(Number), resolved_task_ids: (data.resolved_task_ids || []).map(Number), no_cost: data.no_cost,
      }, intent.options())
      else {
        const payload = { ...data, vehicle_id: vehicle.id, prepare_minutes: Number(data.prepare_minutes),
          start_fold: data.start_fold === '' ? null : Number(data.start_fold), end_fold: data.end_fold === '' ? null : Number(data.end_fold) }
        result = record ? await appointmentApi.update(record.id, payload, intent.options()) : await appointmentApi.create(payload, intent.options())
      }
      if (markSaved()) { onSaved(result.data); toast.success(t('appointments.saved')) }
    } catch (err) {
      if (!record && isOfflineWriteError(err) && markSaved()) { announceOfflineSaved(t); onSaved(null); return }
      const key = err.response?.data?.message_key
      setError(err.response?.status === 409 ? t('appointments.conflict') : t(key?.startsWith('appointments.') ? key : 'appointments.invalid'))
    } finally { setBusy(false) }
  }
  return <form className="card p-4 space-y-4" aria-label={t(completing ? 'appointments.complete' : 'appointments.details')} onSubmit={handleSubmit(submit)}>
    <h2 className="font-semibold" ref={completing ? completionTitle : null} tabIndex={-1}>{t(completing ? 'appointments.complete' : 'appointments.details')}</h2>
    {completing ? <>
      <p>{t('appointments.expenseHint')}</p>
      <div className="flex flex-wrap gap-3">{['service', 'repair'].map(kind => <Link key={kind} className="underline" to={`/vehicles/${vehicle.id}/${kind}/add`} state={{ workshopReturnTo: `/vehicles/${vehicle.id}/appointments` }}>{t(`appointments.add_${kind}`)}</Link>)}</div>
      {expenses.map(entry => <label key={entry.id} className="flex gap-2 items-start"><input type="checkbox" value={entry.id} disabled={noCost} {...register('entry_ids')} /><span>{workshopExpenseTitle(entry, t)} · {entry.date} · {formatCurrency(entry.amount, { currency: entry.currency })}</span></label>)}
      <label className="flex gap-2"><input type="checkbox" disabled={hasCost} {...register('no_cost')} />{t('appointments.no_cost')}</label>
      <fieldset className="min-w-0 space-y-2"><legend className="font-semibold">{t('appointments.resolveWork')}</legend><p className="text-sm text-(--color-text-muted)">{t('appointments.resolveHint')}</p>
        {record.tasks.filter(task => !task.done).map(task => <label key={task.id} className="flex gap-2"><input type="checkbox" value={task.id} {...register('resolved_task_ids')} />{task.title}</label>)}
      </fieldset>
    </> : <>
      {field('title', 'text', { required: true, maxLength: 255, autoFocus: true })}
      {selected && fields.some(item => item.todo_id === selected.todo_id) &&
        <p className="text-sm font-medium" role="status">{t('appointments.linkedTask')} · <bdi>{selected.title}</bdi></p>}
      {field('shop_name', 'text', { maxLength: 100 })}{field('shop_contact', 'text', { maxLength: 255 })}
      <p className="text-sm text-(--color-text-muted)">{t('appointments.manualHint')}</p>
      {field('time_zone', 'text', { required: true, placeholder: 'Europe/London' })}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{field('start_local', 'datetime-local', { required: true })}{field('end_local', 'datetime-local', { required: true })}</div>
      <details><summary>{t('appointments.dstChoices')}</summary><p className="text-sm mt-2">{t('appointments.dstHint')}</p>
        <div className="grid sm:grid-cols-2 gap-3">{['start_fold', 'end_fold'].map(name => <FormField key={name} id={`visit-${name}`} label={t(`appointments.${name}`)}>
          <select id={`visit-${name}`} className="input w-full" {...register(name)}><option value="">{t('appointments.chooseIfRepeated')}</option><option value="0">{t('appointments.earlier')}</option><option value="1">{t('appointments.later')}</option></select>
        </FormField>)}</div>
      </details>
      {field('prepare_minutes', 'number', { min: 0, max: 43200, required: true })}
      <p className="text-sm text-(--color-text-muted)">{t('appointments.preparationHint')}</p>
      <div className="flex flex-wrap gap-4">{['notify_push', 'notify_email'].map(name => <label key={name} className="flex gap-2"><input type="checkbox" {...register(name)} />{t(`appointments.${name}`)}</label>)}</div>
      <fieldset className="min-w-0 space-y-3"><legend className="font-semibold">{t('appointments.checklist')}</legend>
        {fields.map((task, index) => <div key={task.formKey} className="flex gap-2 items-center">
          <input type="checkbox" disabled={TARGETS.some(key => task[key])} aria-label={`${t('appointments.prepared')}: ${task.title}`} {...register(`tasks.${index}.done`)} />
          <input className="input min-w-0 flex-1" aria-label={`${t('appointments.task')} ${index + 1}`} required maxLength={255} {...register(`tasks.${index}.title`)} />
          <button type="button" className="text-sm underline" onClick={() => remove(index)}>{t('common.delete')}</button>
        </div>)}
        <button type="button" className="btn btn-secondary" onClick={() => append({ title: '', done: false })}>{t('appointments.addTask')}</button>
        {choices.length > 0 && <div className="space-y-2"><p>{t('appointments.linkWork')}</p>{choices.map((item, index) => <button key={index} type="button" className="btn btn-secondary block max-w-full wrap-anywhere"
          onClick={() => append({ ...item, done: false })}>{item.title}</button>)}</div>}
      </fieldset>
      <FormField id="visit-notes" label={t('appointments.notes')}><textarea id="visit-notes" className="input w-full" maxLength={10000} {...register('notes')} /></FormField>
      {!record && <p className="text-sm text-(--color-text-muted)">{t('appointments.offlineHint')}</p>}
    </>}
    {error && <p role="alert" className="text-red-500">{error}</p>}
    {busy && <p role="status">{t('common.saving')}</p>}
    <div className="flex flex-wrap gap-3"><button className="btn btn-primary" type="submit" disabled={busy || (completing && hasCost === noCost)}>{t(completing ? 'appointments.complete' : 'common.save')}</button><button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>{t('common.cancel')}</button></div>
  </form>
}

export default function VehicleAppointments() {
  const { id } = useParams()
  return <VehicleAppointmentsPage key={id} id={id} />
}

function VehicleAppointmentsPage({ id }) {
  const { t, language } = useTranslation()
  const { formatCurrency } = useCurrency()
  const confirm = useConfirm()
  const [params, setParams] = useSearchParams()
  const actionKeys = useRef({})
  const pending = useRef(null)
  const [linkedError, setLinkedError] = useState('')
  const [data, setData] = useState(null)
  const [form, setForm] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const load = useCallback(() => setRefreshKey(n => n + 1), [])
  useEffect(() => {
    const linked = params.has('visit') || params.has('todo')
    // Replacing a consumed URL must not fetch again or reset the draft.
    if (!linked && pending.current?.consumed && pending.current.refreshKey === refreshKey) return
    let active = true
    setLoading(true); setError(false); setLinkedError(''); setForm(null)
    if (pending.current?.params !== params || pending.current.refreshKey !== refreshKey) {
      pending.current = { params, refreshKey, result: Promise.all([
        vehicleApi.getHeader(id), appointmentApi.list(id), appointmentApi.work(id), selection(params),
      ]) }
    }
    pending.current.result.then(([vehicle, visits, work, { task, visitId, invalid }]) => {
      if (!active) return
      const car = vehicle.data
      const rows = visits.data.appointments
      if (String(car?.id) !== id || !Array.isArray(rows) || !Array.isArray(work.data.work)) throw new Error('Incomplete visit list')
      const focusId = rows.some(v => v.id === visitId && v.vehicle_id === car.id) ? visitId : null
      setData({ vehicle: car, visits: rows, work: work.data.work, focusId })
      if (invalid) setLinkedError(invalid)
      else if (visitId && !focusId) setLinkedError('visitUnavailable')
      else if (task) {
        if (car.archived !== false || task.vehicle_id !== car.id) setLinkedError('taskUnavailable')
        else setForm({ selected: { title: task.title, todo_id: task.id, todo_revision: task.revision } })
      }
      setLoading(false)
      if (linked) {
        pending.current = { consumed: true, refreshKey }
        const remaining = new URLSearchParams(params)
        remaining.delete('todo'); remaining.delete('visit')
        setParams(remaining, { replace: true })
      }
    }).catch(() => { if (active) { setError(true); setLoading(false) } })
    return () => { active = false }
  }, [id, params, refreshKey, setParams])
  useEffect(() => {
    if (data?.focusId) document.getElementById(`visit-${data.focusId}`)?.focus()
  }, [data?.focusId])
  useEffect(() => {
    const refresh = event => { if (!form && ['SYNC_SUCCESS', 'SYNC_COMPLETE'].includes(event.data?.type)) load() }
    navigator.serviceWorker?.addEventListener('message', refresh)
    return () => navigator.serviceWorker?.removeEventListener('message', refresh)
  }, [load, form])
  const saved = visit => {
    setForm(null)
    if (visit) setData(prev => ({
      ...prev,
      visits: prev.visits.some(v => v.id === visit.id) ? prev.visits.map(v => v.id === visit.id ? visit : v) : [visit, ...prev.visits],
      work: prev.work.filter(item => !visit.tasks.some(task => task.done && TARGETS.some(key => item[key] && item[key] === task[key]))),
    }))
  }
  const close = async () => { if (await confirm({ title: t('appointments.discard'), message: t('appointments.discardHint'), destructive: true })) setForm(null) }
  const action = async (visit, kind) => {
    if (!await confirm({ title: t(`appointments.${kind}`), message: t(`appointments.${kind}Hint`), destructive: kind === 'cancel' })) return
    setBusy(true)
    try {
      const key = `${visit.id}-${visit.revision}-${kind}`
      actionKeys.current[key] ||= crypto.randomUUID()
      saved((await appointmentApi.action(visit.id, kind, kind === 'confirm' ? { arranged_externally: true } : {}, mutationOptions(visit, actionKeys.current[key]))).data)
    } catch { toast.error(t('appointments.conflict')) } finally { setBusy(false) }
  }
  return <div className="max-w-3xl mx-auto px-4 py-6 space-y-4 wrap-anywhere [&_*]:scroll-my-28 [&_*:focus-visible]:outline-2 [&_*:focus-visible]:outline-offset-2 [&_*:focus-visible]:outline-(--color-text-primary)"
    onFocus={event => event.target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' })}>
    <Link className="underline text-sm" to={`/vehicles/${id}/alerts`}>{t('common.back')}</Link>
    <div className="flex flex-wrap justify-between gap-3"><div><h1 className="text-xl font-semibold">{t('appointments.heading')}</h1><p className="text-sm text-(--color-text-muted)">{data?.vehicle.name}</p></div>
      {data && !data.vehicle.archived && !form && !loading && !error && <button className="btn btn-primary" onClick={() => setForm({})}>{t('appointments.plan')}</button>}</div>
    {!form && <button className="btn btn-secondary btn-sm" disabled={loading} onClick={load}>{t('appointments.refresh')}</button>}
    {loading ? <SkeletonList rows={3} /> : error ? <p role="alert">{t('appointments.loadError')}</p> : <>
      {data.vehicle.archived && <p>{t('appointments.archived')}</p>}
      {linkedError && <p role="alert">{t(`appointments.${linkedError}`)}</p>}
      {form?.completing
        ? <CompleteVisit record={form.record} vehicle={data.vehicle} visits={data.visits} onSaved={saved} onClose={close} />
        : form && <VisitForm key={form.record?.id || 'new'} {...form} vehicle={data.vehicle} work={data.work} onSaved={saved} onClose={close} />}
      {!data.visits.length && !form && <EmptyState title={t('appointments.empty')} description={t('appointments.manualHint')} />}
      {data.visits.map(visit => <article key={visit.id} id={`visit-${visit.id}`} tabIndex={-1} aria-labelledby={`visit-heading-${visit.id}`} className="card p-4 space-y-3 focus:outline-2 focus:outline-(--color-text-primary)">
        <div className="flex flex-wrap justify-between gap-3"><h2 id={`visit-heading-${visit.id}`} className="font-semibold">{visit.title}</h2><span className="text-sm">{t(`appointments.${visit.status}`)}</span></div>
        <p>{appointmentTime(visit.start_at, visit.time_zone, language)} → {appointmentTime(visit.end_at, visit.time_zone, language)} <span className="text-sm">({visit.time_zone})</span></p>
        {visit.shop_name && <p>{visit.shop_name}</p>}{visit.shop_contact && <p className="break-words">{visit.shop_contact}</p>}
        {visit.notes && <p className="whitespace-pre-wrap break-words">{visit.notes}</p>}
        {visit.dropoff_at && <p>{t('appointments.droppedOff')}: {appointmentTime(visit.dropoff_at, visit.time_zone, language)}</p>}
        {visit.pickup_at && <p>{t('appointments.pickedUp')}: {appointmentTime(visit.pickup_at, visit.time_zone, language)}</p>}
        {visit.tasks.length > 0 && <ul className="space-y-1">{visit.tasks.map(task => <li key={task.id}>{task.done ? '✓ ' : '○ '}{task.title}</li>)}</ul>}
        {visit.expenses.map(expense => <Link key={expense.id} className="block underline" to={`/vehicles/${id}/${expense.type}/add?edit=${expense.entry_id}`}>{workshopExpenseTitle(expense, t)} · {formatCurrency(expense.amount, { currency: expense.currency })} · {t('appointments.linkedOnce')}</Link>)}
        {!data.vehicle.archived && !form && !['completed', 'cancelled'].includes(visit.status) && <div className="flex flex-wrap gap-2">
          <button className="btn btn-secondary" disabled={busy} onClick={() => setForm({ record: visit })}>{t('common.edit')}</button>
          {visit.status === 'requested' && <button className="btn btn-secondary" disabled={busy} onClick={() => action(visit, 'confirm')}>{t('appointments.confirm')}</button>}
          {visit.status === 'confirmed' && !visit.dropoff_at && <button className="btn btn-secondary" disabled={busy} onClick={() => action(visit, 'dropoff')}>{t('appointments.dropoff')}</button>}
          {visit.status === 'confirmed' && visit.dropoff_at && <button className="btn btn-primary" disabled={busy} onClick={() => setForm({ record: visit, completing: true })}>{t('appointments.complete')}</button>}
          <button className="btn btn-secondary" disabled={busy} onClick={() => action(visit, 'cancel')}>{t('appointments.cancel')}</button>
        </div>}
      </article>)}
    </>}
  </div>
}
