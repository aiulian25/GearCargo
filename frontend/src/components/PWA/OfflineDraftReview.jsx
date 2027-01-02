import { lazy, Suspense, useEffect, useState } from 'react'
import { chargingTarget } from '../../utils/mutationProtocol'
import { useTranslation } from '../../contexts/LanguageContext'

const ChargingDraftReview = lazy(() => import('./ChargingDraftReview'))

const fieldLabel = name => name.replaceAll('_', ' ').replace(/^./, value => value.toUpperCase())
const textValue = value => value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value)

// What identifies a record to the server, not to the person who has to recognise it.
const TECHNICAL_FIELDS = new Set(['id', 'revision', 'user_id', 'created_at', 'updated_at'])
const hasContent = value => value !== null && value !== undefined && value !== ''

// FIX-265: a deletion has no draft to compare, so the comparison was an empty table above an enabled
// button, and a record that someone had changed meanwhile was deleted unseen. Show the saved record.
function savedRecordRows(current) {
  return Object.entries(current || {}).filter(([key, value]) => !TECHNICAL_FIELDS.has(key) && hasContent(value))
}

function SavedRecord({ rows, tr }) {
  return <div className="overflow-x-auto"><table className="w-full text-left">
    <thead><tr><th>{tr('field')}</th><th>{tr('savedRecord')}</th></tr></thead>
    <tbody>{rows.map(([key, value]) => <tr key={key}><th>{fieldLabel(key)}</th><td className="p-2 break-all">{textValue(value)}</td></tr>)}</tbody>
  </table></div>
}

// Ordinary JSON form fields retain their types. Nested form sections are
// editable; arrays use one JSON value per field rather than silently flattening.
function DraftFields({ value, onChange, prefix = '' }) {
  return Object.entries(value).map(([key, item]) => {
    const label = `${prefix}${fieldLabel(key)}`
    if (value.receipt_attachment_id && ['receipt_attachment_id', 'receipt_revision', 'vehicle_id'].includes(key)) {
      return <p key={key} className="text-sm break-all">{label} · {item}</p>
    }
    const set = next => onChange({ ...value, [key]: next })
    if (item && typeof item === 'object' && !Array.isArray(item)) return <fieldset key={key} className="border p-2 space-y-2"><legend>{label}</legend><DraftFields value={item} onChange={set} /></fieldset>
    if (Array.isArray(item)) return <div key={key}><p>{label}</p>{item.map((entry, index) => <DraftFields key={index} value={{ [index + 1]: entry }} prefix={`${label} `} onChange={next => set(item.map((old, at) => at === index ? next[index + 1] : old))} />)}</div>
    return <label key={key} className="block text-sm">{label}
      {typeof item === 'boolean' ? <input className="ml-2" type="checkbox" checked={item} onChange={event => set(event.target.checked)} />
        : <input className="block w-full rounded border bg-white dark:bg-gray-800 p-2" type={typeof item === 'number' ? 'number' : 'text'} step="any"
          value={item ?? ''} onChange={event => set(typeof item === 'number' ? (event.target.value === '' ? null : Number(event.target.value)) : event.target.value)} />}
    </label>
  })
}

export default function OfflineDraftReview({ reviewPaused, onChanged }) {
  const { t } = useTranslation()
  const tr = key => t(`pwa.sync.recovery.${key}`)
  const [entries, setEntries] = useState([])
  const [selected, setSelected] = useState(null)
  const [draft, setDraft] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(null)
  // The draft whose deletion of the shown version is being confirmed.
  const [deletion, setDeletion] = useState(null)
  useEffect(() => {
    let current = true
    reviewPaused('list').then(result => { if (current) setEntries(result.entries) }).catch(failure => { if (current) setError(failure.message) })
    return () => { current = false }
  }, [reviewPaused])
  const run = async (type, row, body = draft) => {
    setBusy(true); setError('')
    try {
      await reviewPaused({ type, id: row.id, version: row.version, body, currentRevision: row.current?.revision })
      setEntries((await reviewPaused('list')).entries)
      setSelected(null); setDiscard(null); setDeletion(null)
      onChanged?.()
    } catch (failure) { setError(failure.message) } finally { setBusy(false) }
  }
  const select = row => {
    setError('')
    setDeletion(null)
    setSelected(row)
    try { setDraft(JSON.parse(row.body) || {}) } catch { setDraft({}) }
  }
  return <div className="space-y-3">
    <p>{tr('localOnly')}</p>
    {entries.map(row => {
      const charge = chargingTarget(new URL(row.path, window.location.origin), row.method, window.location.origin)
      const title = charge ? `${t('financial.charging')} · ${t('common.vehicle')} #${charge.vehicleId}` : row.path.replace('/api/', '')
      const isDeletion = row.method === 'DELETE'
      const saved = savedRecordRows(row.current)
      const isConflict = row.reason === 'mutation_conflict'
      const canRetry = row.recoverable && ['validation_failed', 'mutation_conflict'].includes(row.reason)
        && (!isConflict || (row.error?.code === 'REVISION_CONFLICT' && row.current?.revision))
      // A deletion that conflicted may be retried only against a version the person can see here.
      const canDeleteSeenVersion = !isConflict || saved.length > 0
      return <article key={row.id} className="border rounded p-3 space-y-2">
        <p className="font-medium">{row.method === 'POST' ? tr('create') : row.method === 'DELETE' ? tr('delete') : tr('edit')} · {title}</p>
        <p>{new Date(row.timestamp).toLocaleString()}</p>
        <p>{tr(row.reason)}</p>
        {row.error?.httpStatus && <p>{tr('serverStatus')}: {row.error.httpStatus}</p>}
        <button type="button" disabled={busy} className="min-h-11 underline" onClick={() => select(row)}>{tr('reviewDraft')}</button>
        {selected?.id === row.id && <div className="space-y-3">
          {charge ? <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
            <ChargingDraftReview target={charge} row={row} draft={draft} busy={busy} onRepair={body => run('repair', row, body)} />
          </Suspense> : <>
            {row.reason === 'mutation_conflict' && !isDeletion && <>
              <p>{tr('compare')}</p>
              <div className="overflow-x-auto"><table className="w-full text-left"><thead><tr><th>{tr('field')}</th><th>{tr('yourDraft')}</th><th>{tr('savedRecord')}</th></tr></thead>
                <tbody>{Object.entries(draft).map(([key, value]) => <tr key={key}><th>{fieldLabel(key)}</th><td className="p-2 break-all">{textValue(value)}</td><td className="p-2 break-all">{textValue(row.current?.[key])}</td></tr>)}</tbody></table></div>
            </>}
            {row.reason === 'mutation_conflict' && isDeletion && (saved.length > 0
              ? <><p>{tr('deleteChanged')}</p><SavedRecord rows={saved} tr={tr} /></>
              : <p role="alert">{tr('deleteUnseen')}</p>)}
            {canRetry && !isDeletion && <>
              <DraftFields value={draft} onChange={setDraft} />
              <button type="button" disabled={busy || !navigator.onLine} className="rounded bg-blue-600 text-white p-2" onClick={() => run('repair', row)}>{tr('apply')}</button>
            </>}
            {canRetry && isDeletion && canDeleteSeenVersion && <>
              <button type="button" disabled={busy || !navigator.onLine} className="rounded bg-red-600 text-white p-2" onClick={() => setDeletion(row.id)}>{tr('deleteThisVersion')}</button>
              {deletion === row.id && <div role="alert"><p>{tr('deleteConfirm')}</p>
                <button type="button" disabled={busy || !navigator.onLine} onClick={() => run('repair', row)}>{t('common.confirm')}</button>
                <button type="button" onClick={() => setDeletion(null)} className="ml-3">{t('common.cancel')}</button></div>}
            </>}
            {!canRetry && <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(draft, null, 2)}</pre>}
          </>}
          {row.recoverable && ['sign_in_required', 'identity_changed', 'retention_expired'].includes(row.reason) && <button type="button" disabled={busy || !navigator.onLine} className="rounded bg-blue-600 text-white p-2" onClick={() => run('resume', row)}>{tr('resume')}</button>}
          <button type="button" disabled={busy} className="ml-3 underline" onClick={() => setDiscard(row.id)}>{tr('discard')}</button>
          {discard === row.id && <div role="alert"><p>{t('pwa.sync.discardConfirm')}</p><button type="button" disabled={busy} onClick={() => run('discard', row)}>{t('common.confirm')}</button><button type="button" onClick={() => setDiscard(null)} className="ml-3">{t('common.cancel')}</button></div>}
        </div>}
      </article>
    })}
    {error && <p role="alert">{error}</p>}
  </div>
}
