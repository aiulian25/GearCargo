import { useEffect, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import ExpensePagination from '../../components/ui/ExpensePagination'
import { useTranslation } from '../../contexts/LanguageContext'
import { useDateFormat } from '../../hooks/useDateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import { attachmentApi, vehicleApi } from '../../services/api'
import { mutationOptions } from '../../utils/mutationProtocol'

const FUEL_TYPES = {
  petrol: 'fuel.petrol', diesel: 'fuel.diesel', regular: 'electricReview.regular',
  premium: 'electricReview.premium', gasoline: 'electricReview.gasoline',
  e85: 'E85', lpg: 'fuel.lpg', cng: 'CNG', other: 'electricReview.other',
}
const VOLUME_UNITS = { liters: 'units.liters', us_gallons: 'units.gallonsUs', imperial_gallons: 'units.gallonsUk' }
const ACTIONS = { charging: 'chargeButton', fuel: 'fuelButton', undo: 'undo' }
const fuelLabel = (type, t) => FUEL_TYPES[type]?.includes('.') ? t(FUEL_TYPES[type]) : FUEL_TYPES[type]
const yesNo = (value, t) => value == null ? '—' : t(value ? 'common.yes' : 'common.no')

// Keep the actual storage units and decimal strings visible even on gallon accounts.
function Original({ entry, distanceUnit }) {
  const { t } = useTranslation()
  const original = entry.original
  const currency = original.currency || t('financial.unknownCurrency')
  const stored = (value, unit) => value == null ? '—' : value + ' ' + unit
  const fields = [
    ['common.date', original.date],
    ['addFuel.fuelType', original.fuel_type],
    ['electricReview.quantity', stored(original.liters, 'L')],
    ['electricReview.unitPrice', stored(original.price_per_liter, currency + '/L')],
    ['electricReview.total', stored(original.total_price, currency)],
    ['electricReview.amount', stored(original.amount, currency)],
    ['addFuel.fullTank', yesNo(original.full_tank, t)],
    ['addFuel.odometer', stored(original.odometer, distanceUnit || t('units.unknown'))],
    ['addFuel.station', [original.station, original.station_address].filter(Boolean).join(', ') || '—'],
  ]
  return <>
    <h3 className="text-sm font-semibold">{t('electricReview.original')}</h3>
    <dl className="grid gap-2 grid-cols-2 sm:grid-cols-4 text-sm">
      {fields.map(([key, value]) => <div key={key}>
        <dt className="text-xs text-(--color-text-secondary)">{t(key)}</dt>
        <dd className="tabular-nums">{value}</dd>
      </div>)}
    </dl>
    {entry.title && <p className="text-sm font-medium">{entry.title}</p>}
    {entry.notes && <p className="text-sm whitespace-pre-wrap">{entry.notes}</p>}
    {entry.sources?.map((source, index) => <p key={index} className="text-xs text-(--color-text-secondary)">
      {t('electricReview.source')} · {[source.format, source.kind, source.source_id].filter(Boolean).join(' · ')}
    </p>)}
    {entry.attachments?.map(file => <a key={file.id} className="flex items-center min-h-11 underline"
      href={attachmentApi.getViewUrl(file.id)} target="_blank" rel="noopener noreferrer">
      {t('common.attachment')} · {file.original_filename || file.id}
    </a>)}
  </>
}

function History({ events }) {
  const { t } = useTranslation()
  const { formatDateTime } = useDateFormat()
  if (!events?.length) return null
  return <details>
    <summary className="cursor-pointer py-3 text-sm font-medium">{t('electricReview.events')} ({events.length})</summary>
    <ol className="space-y-2 text-sm">
      {events.map((event, index) => {
        const details = [formatDateTime(event.at), t('electricReview.' + event.action)]
        if (event.action === 'charging') details.push(event.energy_kwh + ' kWh', t('financial.' + event.energy_basis), t('financial.' + event.location_type))
        if (event.action === 'fuel') details.push(fuelLabel(event.fuel_type, t), event.volume + ' ' + t(VOLUME_UNITS[event.volume_unit]))
        return <li key={index}>{details.join(' · ')}</li>
      })}
    </ol>
  </details>
}

function Choice({ label, name, children }) {
  const { t } = useTranslation()
  return <label className="block text-sm min-w-0">{t(label)}
    <select name={name} required className="input mt-1 w-full min-h-11" defaultValue="">
      <option value="" disabled>{t('electricReview.choose')}</option>
      {children}
    </select>
  </label>
}

function Decision({ vehicleId, entry, action, onClose, onSaved, reload }) {
  const { t } = useTranslation()
  const form = useRef(null)
  const intent = useRef(null)
  const busy = useRef(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  useEffect(() => { form.current?.focus() }, [])
  const submit = async event => {
    event.preventDefault()
    if (busy.current || error === 'conflict') return
    const decision = { action, ...Object.fromEntries(new FormData(form.current)) }
    if (action === 'fuel') decision.full_tank = decision.full_tank === 'yes'
    // Retrying after a lost response must carry the original body, key and revision.
    const body = JSON.stringify(decision)
    if (intent.current?.body !== body) intent.current = { body, options: mutationOptions(entry) }
    busy.current = true
    setSaving(true)
    setError(null)
    try {
      const { data } = await vehicleApi.reviewElectric(vehicleId, entry.id, decision, intent.current.options)
      if (data?.entry?.id !== entry.id || !data.entry.original || !Number.isSafeInteger(data.entry.revision)) {
        throw new Error('Incomplete review response')
      }
      onSaved(data.entry)
    } catch (failure) {
      const status = failure.response?.status
      setError([403, 404, 409, 412, 428].includes(status) ? 'conflict'
        : status === 400 || status === 422 ? 'invalid' : 'failed')
    } finally {
      setSaving(false)
      busy.current = false
    }
  }
  return <form ref={form} onSubmit={submit} tabIndex={-1} className="border-t border-(--color-border) pt-4 space-y-3"
    aria-label={t('electricReview.' + ACTIONS[action])}>
    <fieldset disabled={saving || error === 'conflict'} className="min-w-0 space-y-3">
      <legend className="text-base font-semibold">{t('electricReview.' + ACTIONS[action])}</legend>
      {action === 'undo' ? <p className="text-sm">{t('electricReview.undoHint')}</p> : <>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="text-sm">{t(action === 'charging' ? 'electricReview.energy' : 'electricReview.volume')}
            <input type="number" inputMode="decimal" name={action === 'charging' ? 'energy_kwh' : 'volume'}
              required min={action === 'charging' ? '0.001' : '0.000000000001'}
              step={action === 'charging' ? '0.001' : 'any'} className="input mt-1 min-h-11 w-full" />
          </label>
          {action === 'charging' ? <>
            <Choice label="electricReview.basis" name="energy_basis">
              <option value="metered">{t('financial.metered')}</option>
              <option value="estimated">{t('financial.estimated')}</option>
            </Choice>
            <Choice label="electricReview.location" name="location_type">
              {['home', 'public', 'unknown'].map(type => <option key={type} value={type}>{t('financial.' + type)}</option>)}
            </Choice>
          </> : <>
            <Choice label="electricReview.unit" name="volume_unit">
              {Object.entries(VOLUME_UNITS).map(([unit, label]) => <option key={unit} value={unit}>{t(label)}</option>)}
            </Choice>
            <Choice label="addFuel.fuelType" name="fuel_type">
              {Object.keys(FUEL_TYPES).map(type => <option key={type} value={type}>{fuelLabel(type, t)}</option>)}
            </Choice>
            <Choice label="addFuel.fullTank" name="full_tank">
              <option value="yes">{t('common.yes')}</option>
              <option value="no">{t('common.no')}</option>
            </Choice>
          </>}
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" className="size-5 shrink-0" required />{t('electricReview.checked')}
        </label>
      </>}
    </fieldset>
    {error && <p role="alert">{t('electricReview.' + error)}</p>}
    <div className="flex flex-wrap gap-2">
      {error === 'conflict'
        ? <button type="button" className="btn btn-primary" onClick={reload}>{t('electricReview.reload')}</button>
        : <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? <span role="status">{t('common.saving')}</span> : error === 'failed' ? t('common.retry')
            : action === 'undo' ? t('common.confirm') : t('electricReview.apply')}
        </button>}
      <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>{t('common.cancel')}</button>
    </div>
  </form>
}

function ReviewList({ id, entryId, page, setPage }) {
  const { t } = useTranslation()
  const { formatDate } = useDateFormat()
  const [preview, setPreview] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [selection, setSelection] = useState(null)
  const [saved, setSaved] = useState(null)
  const opener = useRef(null)
  useEffect(() => {
    if (selection || !preview) return
    if (saved) document.getElementById('record-' + saved)?.focus()
    else if (opener.current) document.getElementById(opener.current)?.focus()
    opener.current = null
  }, [selection, preview, saved])
  useEffect(() => {
    let active = true
    vehicleApi.getElectricReview(id, page, entryId).then(({ data }) => {
      if (!active) return
      const entries = entryId ? [data.entry] : data.entries
      if (!Array.isArray(entries) || entries.some(row => !row?.original || !Number.isSafeInteger(row.revision))
        || (entryId && String(data.entry.id) !== entryId)) throw new Error('Invalid review')
      setPreview({ ...data, entries })
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id, entryId, page, attempt])

  const reload = () => {
    setSelection(null)
    setFailed(false)
    setPreview(null)
    setAttempt(n => n + 1)
  }
  if (failed) return <p role="alert">{t('expensePages.loadFailed')}{' '}
    <button onClick={reload} className="btn btn-secondary">{t('common.retry')}</button></p>
  if (!preview) return <p role="status">{t('common.loading')}</p>
  return <>
    {preview.archived && <p role="status">{t('archive.viewingArchived')}</p>}
    {saved && <p role="status">{t('electricReview.saved')} #{saved}</p>}
    {preview.entries.length === 0 && <p>{t('electricReview.empty')}</p>}
    {preview.entries.map(entry => {
      const selected = selection?.id === entry.id
      const actions = entry.status === 'pending' ? ['charging', 'fuel'] : entry.can_undo ? ['undo'] : []
      return <article key={entry.id} className="card space-y-3" aria-labelledby={'review-' + entry.id}
        tabIndex={-1} id={'record-' + entry.id}>
        <header className="flex flex-wrap gap-2 justify-between">
          <h2 id={'review-' + entry.id} className="font-semibold">{formatDate(entry.date)} · #{entry.id}</h2>
          <span className="font-semibold tabular-nums">{entry.effective_amount != null
            ? entry.effective_amount + ' ' + (entry.currency || t('financial.unknownCurrency'))
            : t('financial.costUnknown')}</span>
        </header>
        <p className="text-sm font-medium text-(--color-text-secondary)">{t('electricReview.' + entry.status)}</p>
        <Original entry={entry} distanceUnit={preview.distance_unit} />
        <History events={entry.events} />
        {!preview.archived && (selected
          ? <Decision vehicleId={id} entry={entry} action={selection.action} reload={reload}
            onClose={() => setSelection(null)}
            onSaved={updated => {
              setPreview({ ...preview, entries: preview.entries.map(row => row.id === entry.id ? updated : row) })
              setSaved(entry.id)
              setSelection(null)
            }} />
          : <div className="flex flex-wrap gap-2">
            {actions.map(action => <button key={action} id={action + '-' + entry.id}
              disabled={!!selection} className="btn btn-secondary min-h-11"
              onClick={event => { opener.current = event.currentTarget.id; setSaved(null); setSelection({ id: entry.id, action }) }}>
              {t('electricReview.' + ACTIONS[action])}
            </button>)}
            {!actions.length && <p className="text-sm">{t('electricReview.locked')}</p>}
          </div>)}
      </article>
    })}
    {!entryId && preview.pages > 1 && <ExpensePagination data={preview} page={page} onPage={setPage} loading={!!selection} />}
  </>
}

export default function ElectricReview() {
  const { id } = useParams()
  const { t } = useTranslation()
  const navigate = useExpenseNavigation(id)
  const [params, setParams] = useSearchParams()
  const entryId = params.get('entry')
  const page = Number(params.get('page')) || 1
  const valid = /^[1-9]\d*$/.test(id) && (entryId == null || /^[1-9]\d*$/.test(entryId))
    && Number.isSafeInteger(page) && page > 0
  return <section className="max-w-3xl mx-auto px-4 py-6 space-y-4 pb-28 wrap-anywhere [&_*]:scroll-my-28 [&_*:focus-visible]:outline-2 [&_*:focus-visible]:outline-offset-2">
    <div className="flex flex-wrap justify-between items-center gap-2">
      <button className="btn btn-secondary" onClick={() => navigate('/vehicles/' + id + '/expenses')}>{t('common.back')}</button>
      {entryId && <Link to={'/vehicles/' + id + '/fuel/review'} className="underline">{t('electricReview.all')}</Link>}
    </div>
    <h1 className="text-xl font-semibold">{t('electricReview.title')}</h1>
    <p className="text-sm">{t('electricReview.intro')}</p>
    <p className="text-sm text-(--color-text-secondary)">{t('electricReview.online')}</p>
    {valid ? <ReviewList key={id + '/' + entryId + '/' + page} id={id} page={page} entryId={entryId}
      setPage={next => setParams({ page: next })} /> : <p role="alert">{t('expensePages.loadFailed')}</p>}
  </section>
}
