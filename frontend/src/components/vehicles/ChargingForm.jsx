import { useEffect, useRef, useState } from 'react'
import { useCurrency, useTranslation } from '../../contexts/LanguageContext'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { attachmentApi } from '../../services/api'
import { chargingApi } from '../../services/chargingApi'
import { chargeFieldError, decimalField, evidenceFields, initialCharge, sessionValues } from '../../utils/chargingForm'
import { belowLatestReadingHint } from '../../utils/fuelMeasurement'
import { mutationOptions } from '../../utils/mutationProtocol'
import { ACKNOWLEDGEMENT_TIMEOUT_CODE } from '../../config/offlineStorage'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { supportsChargingQueue } from '../../utils/chargingQueue'
import { announceOfflineSaved, isOfflineWriteError } from '../../utils/offlineWrite'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import { receiptUploadKey } from '../../utils/receiptProtocol'
import ReceiptUpload from '../ReceiptUpload'

export default function ChargingForm(props) {
  const { vehicleId, vehicle, entry, sourceControls, onCancel } = props
  const { t } = useTranslation()
  const navigate = useExpenseNavigation(vehicleId)
  const [defaults, setDefaults] = useState(null)
  const [busy, setBusy] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)
  const [queue, setQueue] = useState(false)
  const [identity] = useState(() => props.owner || getBoundIdentity())
  const disabled = vehicle.archived || vehicle.charging_writes_enabled === false || defaults?.enabled === false
  const leave = () => navigate('/vehicles/' + vehicleId)

  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  useEffect(() => {
    if (!identity || disabled) return
    let pending
    const probe = () => {
      setQueue(false)
      const check = supportsChargingQueue()
      pending = check
      check.then(supported => { if (pending === check) setQueue(supported) })
    }
    probe()
    navigator.serviceWorker?.addEventListener('controllerchange', probe)
    return () => {
      pending = null
      navigator.serviceWorker?.removeEventListener('controllerchange', probe)
    }
  }, [identity, disabled])
  useEffect(() => {
    // Start with an empty rate offline. Reconnecting must never replace a
    // draft's manually entered tariff or change the amount being reviewed.
    if (!disabled && !online && queue && !defaults) {
      setDefaults({ enabled: true, currency: null, tariff_per_kwh: null })
    }
  }, [disabled, online, defaults, queue])
  useEffect(() => {
    if (disabled || !online || defaults !== null) return
    let active = true
    chargingApi.getDefaults().then(({ data }) => {
      if (active) setDefaults(typeof data?.enabled === 'boolean' ? data : false)
    }).catch(() => { if (active) setDefaults(false) })
    return () => { active = false }
  }, [disabled, online, defaults])

  return <div className="mx-auto max-w-2xl pb-24">
    <header className="flex items-center gap-3 border-b border-(--color-border) bg-(--color-bg-card) px-4 py-2">
      <div className="flex-1 min-w-0">
        <h1 className="text-lg font-semibold">{t(entry ? 'chargingForm.edit' : 'chargingForm.add')}</h1>
        <p className="truncate text-sm text-(--color-text-secondary)">{vehicle.name}</p>
      </div>
      <button className="btn btn-secondary min-h-11" disabled={busy} onClick={onCancel || leave}>{t('common.close')}</button>
    </header>
    {sourceControls}
    {disabled ? <p role="alert" className="card m-4">{t(vehicle.archived ? 'dashboardLayout.vehicleUnavailable' : 'chargingForm.disabled')}</p>
      : <>
        {!online && <p role={queue ? 'status' : 'alert'} className="card m-4">{t(queue ? 'chargingForm.offline' : 'chargingForm.online')}</p>}
        {defaults ? <Editor {...props} {...{ defaults, setDefaults, busy, setBusy, online, identity, queue }} onSaved={props.onSaved || leave} />
          : online && (defaults === false ? <div className="card m-4 space-y-3">
            <p role="alert">{t('chargingForm.loadFailed')}</p>
            <button className="btn btn-secondary" onClick={() => setDefaults(null)}>{t('common.retry')}</button>
          </div> : <p role="status" className="p-4">{t('common.loading')}</p>)}
      </>}
  </div>
}

function Editor({ vehicle, vehicleId, entry, prefill, defaults, setDefaults, identity, online, queue,
  busy, setBusy, onDirtyChange, onSavingChange, onSaved }) {
  const { t } = useTranslation()
  const { currency, formatCurrency } = useCurrency()
  const [initial] = useState(() => initialCharge(entry, prefill, currency.code, defaults))
  const [draft, setDraft] = useState(initial)
  const [file, setFile] = useState(null)
  const [confirmed, setConfirmed] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [invalid, setInvalid] = useState('')
  const [retry, setRetry] = useState(null)
  const saving = useRef(false)
  const uploaded = useRef(null)
  const rates = useRef(new Map())
  const defaultIntent = useRef(null)
  const receipt = prefill?.receipt
  const dirty = Boolean(file || prefill || Object.keys(initial).some(key => draft[key] !== initial[key]))
  const markSaved = useUnsavedChanges(dirty)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => { onSavingChange?.(busy) }, [busy, onSavingChange])

  const preview = sessionValues(draft)
  const unit = ['mi', 'miles'].includes(vehicle.distance_unit) ? 'mi' : vehicle.distance_unit === 'km' ? 'km' : null
  const electricMeter = vehicle.fuel_type === 'plugin_hybrid' && unit
  const hint = !entry && unit && belowLatestReadingHint(draft.odometer, vehicle.current_mileage, unit, t)
  const home = draft.location_type === 'home'
  const bound = () => !identity || sameIdentity(identity, getBoundIdentity())
  const options = () => ({ ...mutationOptions(entry), _receiptIdentity: identity })

  function change(event) {
    const { name, value } = event.target
    const next = { ...draft, [name]: name === 'currency' ? value.toUpperCase() : value }
    if (name === 'location_type' || name === 'currency') {
      // Never carry a suggested home price over to a public site or another currency.
      rates.current.set(draft.location_type + draft.currency, draft.tariff_per_kwh)
      next.tariff_per_kwh = rates.current.get(next.location_type + next.currency) ??
        (!entry && next.location_type === 'home' && next.currency === defaults.currency ? defaults.tariff_per_kwh : '')
    }
    if (receipt) setConfirmed(false)
    setDraft(next)
    setMessage('')
    setError('')
    setInvalid('')
  }

  function reject(field, key = chargeFieldError(field)) {
    setInvalid(field)
    setMessage('')
    setError('chargingForm.' + key)
    const input = document.getElementById(field)
    const section = input?.closest('details')
    if (section) section.open = true
    input?.focus()
  }

  async function saveDefault(clear) {
    if (saving.current || !navigator.onLine) return
    if (!bound()) return setError('auth.sessionExpired')
    const rate = decimalField('tariff_per_kwh', draft.tariff_per_kwh)
    if (!clear && rate == null) return reject('tariff_per_kwh')
    if (!clear && !/^[A-Z]{3}$/.test(draft.currency)) return reject('currency')
    saving.current = true
    setBusy(true)
    setMessage('')
    setError('')
    const tariff = clear ? null : rate
    const code = clear ? null : draft.currency
    if (defaultIntent.current?.tariff !== tariff || defaultIntent.current?.code !== code) {
      defaultIntent.current = { tariff, code, config: { ...mutationOptions(), _receiptIdentity: identity } }
    }
    try {
      const { data } = await chargingApi.setDefaults({
        tariff_per_kwh: tariff, currency: code,
      }, defaultIntent.current.config)
      defaultIntent.current = null
      setDefaults(data)
      setMessage(clear ? 'chargingForm.defaultCleared' : 'chargingForm.defaultSaved')
    } catch (err) {
      setMessage(err.response?.data?.message_key || 'chargingForm.defaultFailed')
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  async function submit(event) {
    event.preventDefault()
    if (saving.current || (!navigator.onLine && !queue) || (receipt && !confirmed)) return
    if (!bound()) return setError('auth.sessionExpired')
    if (!draft.date) return reject('date')
    if (preview.invalid) return reject(preview.invalid)
    const { data } = preview
    if (!data.energy_kwh && !data.billed_total) return reject('energy_kwh', 'required')
    // Leave unknown or unchanged evidence alone, including on offline replay.
    // An explicit clear of an existing reading still sends null.
    for (const key of evidenceFields) {
      if (draft[key] === initial[key] || data[key] === (entry?.[key] ?? null)) delete data[key]
    }
    if (!unit || entry?.odometer === data.odometer) delete data.odometer
    if (data.location_type === 'unknown') delete data.location_type
    saving.current = true
    setBusy(true)
    setError('')
    let request = retry
    try {
      if (!request) {
        if (!queue && file && !uploaded.current) {
          const response = await attachmentApi.upload(file, {
            vehicleId, category: 'receipt', identity, operationKey: receiptUploadKey(file),
          })
          const attachment = response.data.attachment
          if (!attachment?.id || !attachment.revision) throw new Error()
          uploaded.current = { attachmentId: attachment.id, revision: attachment.revision, filename: attachment.filename }
        }
        // OCR may have advanced the revision of this form's upload. Only
        // recheck on an explicit retry after the server refused the link.
        if (uploaded.current?.refresh) {
          const previous = uploaded.current
          const { data: current } = await attachmentApi.get(previous.attachmentId)
          if (!bound() || current.id !== previous.attachmentId || !previous.filename ||
              current.filename !== previous.filename || String(current.vehicle_id) !== vehicleId ||
              current.expense_link !== null || current.entry_id != null || current.category !== 'receipt' ||
              !Number.isSafeInteger(current.revision) || current.revision <= previous.revision) {
            setError('receiptReview.unavailable')
            return
          }
          uploaded.current = { ...previous, revision: current.revision, refresh: false }
        }
        const document = receipt || uploaded.current
        if (document) {
          data.receipt_attachment_id = document.attachmentId
          data.receipt_revision = document.revision
        }
        request = { data, config: options(), local: queue && Boolean(file || document) }
      }
      if (request.local) {
        const attachmentId = request.data.receipt_attachment_id
        const saved = await saveExpenseWithReceipt({
          resource: 'charging', editId: entry?.id, config: request.config,
          payload: { ...request.data, vehicle_id: Number(vehicleId) },
          file: attachmentId ? null : file, attachmentId,
        })
        if (!saved.receiptPending) throw new Error('Missing receipt acknowledgement')
        if (markSaved()) onSaved()
        return
      }
      const response = entry
        ? await chargingApi.update(vehicleId, entry.id, request.data, request.config)
        : await chargingApi.create(vehicleId, request.data, request.config)
      if (!response.data?.entry?.id) throw new Error('Missing session acknowledgement')
      if (markSaved()) onSaved()
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (markSaved()) onSaved()
        return
      }
      if (request?.local) {
        // If the acknowledgement was lost the worker may already have saved
        // both rows. Preserve the exact intent even if the controller changes.
        if (err.code === ACKNOWLEDGEMENT_TIMEOUT_CODE) setRetry(request)
        setError(err.message === 'RECEIPT_ALREADY_QUEUED' ? 'receiptReview.pending' : 'chargingForm.storageFailed')
        return
      }
      const status = err.response?.status
      if (!request) setError(uploaded.current ? 'receiptReview.unavailable' : 'chargingForm.uploadFailed')
      else if (!status || status >= 500 || status === 408) {
        // An acknowledgement may have been lost. Retry the exact same intent.
        setRetry(request)
        setError('chargingForm.failed')
      } else {
        setRetry(null)
        const problem = err.response.data
        if (problem?.code === 'RECEIPT_PARENT_MISMATCH') {
          if (uploaded.current) uploaded.current.refresh = true
          setError(uploaded.current ? 'chargingForm.uploaded' : 'receiptReview.unavailable')
          return
        }
        if (problem?.field && Object.hasOwn(draft, problem.field)) {
          setInvalid(problem.field)
          if (evidenceFields.includes(problem.field)) document.getElementById('charge-evidence')?.setAttribute('open', '')
        }
        setError([409, 412, 428].includes(status) ? 'chargingForm.conflict' :
          problem?.code === 'CHARGING_DISABLED' ? 'chargingForm.disabled' :
            problem?.message_key || 'chargingForm.invalid')
      }
    } finally {
      setBusy(false)
      saving.current = false
    }
  }

  const field = name => ({
    id: name, name, value: draft[name], onChange: change, 'aria-invalid': invalid === name,
    'aria-describedby': invalid === name ? 'charge-error' : name === 'odometer' && hint ? 'charge-reading-hint' :
      name === 'session_order' ? 'charge-order-hint' : name === 'electric_odometer' && electricMeter ? 'charge-electric-hint' : undefined,
    className: 'input min-h-11 min-w-0 w-full aria-invalid:ring-2 aria-invalid:ring-red-500',
  })
  const text = (name, label, attrs) => <div className="min-w-0">
    <label className="label" htmlFor={name}>{label}</label>
    <input aria-label={label} {...field(name)} {...attrs} />
  </div>
  const decimal = (name, key) => text(name, t('chargingForm.' + key), { inputMode: 'decimal' })
  const select = (name, key, choices) => <div className="min-w-0">
    <label className="label" htmlFor={name}>{t('chargingForm.' + key)}</label>
    <select aria-label={t('chargingForm.' + key)} {...field(name)}>{choices.map(([value, label]) =>
      <option value={value} key={value}>{label ? t(label, { value }) : value.toUpperCase()}</option>)}</select>
  </div>
  const unknown = ['unknown', 'chargingForm.unknown']
  const pair = 'grid grid-cols-1 sm:grid-cols-2 gap-4'
  const help = 'text-sm text-(--color-text-secondary)'
  return <form onSubmit={submit} className="p-4 space-y-4">
    <fieldset className="space-y-4 min-w-0" disabled={busy || !!retry}>
      <div className="card space-y-4">
        <div className={pair}>
          {text('date', t('addFuel.date'), { type: 'date', required: true })}
          {select('location_type', 'location', [
            ...(entry?.location_type === 'unknown' ? [unknown] : []), ['home', 'financial.home'], ['public', 'financial.public'],
          ])}
          {text('site_name', t('chargingForm.site'), { maxLength: 255 })}
          {select('charger_type', 'charger', [unknown, ['ac'], ['dc']])}
        </div>
      </div>
      <div className="card space-y-4">
        <div className={pair}>
          {decimal('energy_kwh', 'energy')}
          {select('energy_basis', 'basis', [['metered', 'financial.metered'], ['estimated', 'financial.estimated']])}
        </div>
        <p className={help}>{t('chargingForm.billOnly')}</p>
        {draft.energy_basis === 'metered' && select('measurement_point', 'point',
          [unknown, ['supply', 'chargingForm.supply'], ['charger', 'chargingForm.output']])}
        {unit ? text('odometer', t('addFuel.odometer') + ' (' + unit + ')', { inputMode: 'numeric' }) :
          <p className={help}>{t('chargingForm.unknownDistance')}</p>}
        {hint && <p id="charge-reading-hint" role="status" className={help}>{hint}</p>}
        <details id="charge-evidence" className="space-y-3 border-t border-(--color-border) pt-2"
          open={evidenceFields.some(key => initial[key] !== '')}>
          <summary className="min-h-11 py-3 cursor-pointer font-medium rounded focus-visible:ring-2 focus-visible:ring-(--color-accent)">
            {t('chargingForm.evidence')}
          </summary>
          <p className={help}>{t('chargingForm.evidenceHint')}</p>
          <div className={pair}>
            {decimal('end_charge_percent', 'endPercent')}
            {text('session_order', t('chargingForm.order'), { inputMode: 'numeric' })}
          </div>
          <p id="charge-order-hint" className={help}>{t('chargingForm.orderHint')}</p>
          {select('history_complete', 'coverage', [
            ['', 'chargingForm.unknown'], ['true', 'chargingForm.complete'], ['false', 'chargingForm.gap'],
          ])}
          {electricMeter ? <>
            {text('electric_odometer', t('chargingForm.electricOdometer') + ' (' + unit + ')', { inputMode: 'numeric' })}
            <p id="charge-electric-hint" className={help}>{t('chargingForm.electricHint')}</p>
          </> : initial.electric_odometer !== '' && select('electric_odometer', 'electricOdometer', [
            [initial.electric_odometer, 'chargingForm.keepElectric'], ['', 'chargingForm.removeElectric'],
          ])}
        </details>
      </div>
      <div className="card space-y-4">
        <h2 className="font-semibold">{t('chargingForm.cost')}</h2>
        <div className={pair}>
          {decimal('tariff_per_kwh', 'tariff')}
          {text('currency', t('settings.currency'), { maxLength: 3, required: true, autoCapitalize: 'characters' })}
        </div>
        {home && <div className="space-y-2 rounded-lg bg-(--color-bg-tertiary) p-3">
          {defaults.tariff_per_kwh != null && <p className="font-medium text-sm">{t('chargingForm.default')} · {defaults.tariff_per_kwh} {defaults.currency}/kWh</p>}
          <p className={help}>{t('chargingForm.defaultHint')}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-secondary min-h-11 border border-(--color-border)" disabled={!online} onClick={() => saveDefault(false)}>{t('chargingForm.saveDefault')}</button>
            {defaults.tariff_per_kwh != null && <button type="button" className="btn btn-secondary min-h-11 border border-(--color-border)" disabled={!online} onClick={() => saveDefault(true)}>{t('chargingForm.clearDefault')}</button>}
          </div>
          {message && <p role="status">{t(message)}</p>}
        </div>}
        <div className={pair}>
          {decimal('fixed_fee', 'fee')}
          {decimal('billed_total', 'bill')}
        </div>
        <p className={help}>{t('chargingForm.billHint')}</p>
        <div className="flex flex-wrap justify-between gap-2 border-t border-(--color-border) pt-3 font-semibold">
          <span>{t('chargingForm.total')}{preview.total != null &&
            <small className="block font-normal">{t(preview.data.billed_total != null ? 'financial.billed' : 'financial.calculated')}</small>}</span>
          <output aria-live="polite">{preview.total == null ? t('financial.costUnknown') :
            formatCurrency(Number(preview.total), { currency: draft.currency, decimals: 2 })}</output>
        </div>
      </div>
      <div className="card space-y-4">
        <div>
          <label htmlFor="notes" className="label">{t('addFuel.notes')}</label>
          <textarea {...field('notes')} aria-label={t('addFuel.notes')} rows={3} />
        </div>
        {entry?.attachments?.map(item => <a key={item.id} className="block break-all underline"
          href={attachmentApi.getViewUrl(item.id)} target="_blank" rel="noreferrer">{item.original_filename || t('common.attachment')}</a>)}
        {receipt && <a href={attachmentApi.getViewUrl(receipt.attachmentId)} target="_blank" rel="noreferrer"
          className="block underline">{t('receiptReview.source')}</a>}
        {receipt ? <label className="flex items-center gap-3 min-h-11">
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} required />
          {t('chargingForm.confirm')}
        </label> : <ReceiptUpload label={t('reconciliation.receipt')} selectedFile={file} durableDraft={queue} disabled={busy || !!retry}
          onFileSelect={value => { uploaded.current = null; setFile(value) }}
          onFileRemove={() => { uploaded.current = null; setFile(null) }} />}
      </div>
    </fieldset>
    {busy && <p role="status">{t('common.saving')}</p>}
    {error && <div id="charge-error" role="alert" className="card border-l-4 border-red-500">
      <p>{t(error)}</p>{uploaded.current && error === 'chargingForm.invalid' && <p>{t('chargingForm.uploaded')}</p>}
    </div>}
    <button className="btn btn-primary min-h-12 w-full" type="submit" disabled={(!online && !queue) || busy || (receipt && !confirmed)}>
      {t(retry ? 'common.retry' : 'common.save')}
    </button>
  </form>
}
