import { useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router-dom'
import ReceiptScanStatus from '../../components/ui/ReceiptScanStatus'
import { useTranslation } from '../../contexts/LanguageContext'
import useReceiptScan from '../../hooks/useReceiptScan'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { attachmentApi, vehicleApi } from '../../services/api'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { privateNavigationState } from '../../utils/privateNavigation'
import { documentAction, insuranceOnly, validReceiptParam } from '../../utils/receiptReview'
import { parseReceiptSuggestions } from '../../utils/receiptSuggestions'

// The values the fuel page's energy switch reads from its address.
const LIQUID_FUEL = 'fuel', ELECTRICITY = 'charging'
const currencies = 'AUD BGN CAD CHF CNY CZK DKK EUR GBP HUF JPY MDL MXN NOK NZD PLN RON SEK USD'.split(' ')
const units = { liters: 'units.liters', gallons_us: 'units.gallonsUs', gallons_uk: 'units.gallonsUk' }
const nextStep = {
  fuel: 'receiptReview.continueFuel', service: 'receiptReview.continueService', repair: 'receiptReview.continueRepair',
  parking: 'receiptReview.continueParking',
  tax: 'receiptReview.continueTax',
  insurance: 'receiptReview.continueInsurance',
  consumable: 'receiptReview.continueConsumable',
}

function receiptRevision(file, kind) {
  const revision = file[`${kind}_receipt_revision`]
  return Number.isSafeInteger(revision) && revision > 0 && revision === file.revision ? revision : null
}

async function loadReceipt(id, attachmentId) {
  const [{ data: vehicle }, { data: file }] = await Promise.all([
    vehicleApi.getHeader(id), attachmentApi.get(Number(attachmentId)),
  ])
  const action = documentAction(vehicle, file)
  if (!action || String(vehicle.id) !== id || String(file.id) !== attachmentId) return null
  if (!action.linked && insuranceOnly(file) && !receiptRevision(file, 'insurance')) return null
  return { vehicle, file, action }
}

export default function ReceiptReview() {
  const { id, attachmentId } = useParams()
  return <ReviewLoader key={`${id}:${attachmentId}`} id={id} attachmentId={attachmentId} />
}

function ReviewLoader({ id, attachmentId }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [owner, setOwner] = useState(getBoundIdentity)
  const [result, setResult] = useState()
  const [attempt, setAttempt] = useState(0)
  const valid = validReceiptParam(id) && validReceiptParam(attachmentId) && sameIdentity(owner, getBoundIdentity())
  useEffect(() => {
    if (!valid) return
    let active = true
    const onIdentity = () => {
      if (!sameIdentity(owner, getBoundIdentity())) {
        active = false
        setOwner(null)
        setResult(null)
      }
    }
    window.addEventListener('offline-identity-changed', onIdentity)
    Promise.resolve().then(async () => {
      if (!active) return
      const data = await loadReceipt(id, attachmentId).catch(() => null)
      if (active) setResult(data)
    })
    return () => {
      active = false
      window.removeEventListener('offline-identity-changed', onIdentity)
    }
  }, [id, attachmentId, owner, valid, attempt])

  const back = `/vehicles/${id}/search?open=${attachmentId}`
  if (!valid || result === null) {
    return (
      <div className="card m-4 space-y-3">
        <p role="alert">{t('receiptReview.unavailable')}</p>
        {valid && <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary min-h-11" onClick={() => navigate(back, { replace: true })}>
            {t('shareTarget.viewDocuments')}
          </button>
          <button type="button" className="btn btn-primary min-h-11" onClick={() => {
            setResult(undefined)
            setAttempt(n => n + 1)
          }}>{t('common.retry')}</button>
        </div>}
      </div>
    )
  }
  if (!result) return <p role="status" className="p-4">{t('common.loading')}</p>
  if (result.action.linked) return <Navigate replace to={result.action.path} />
  return <ReviewEditor owner={owner} vehicle={result.vehicle} file={result.file} back={back} />
}

function ReceiptPreview({ file }) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const [pdf, setPdf] = useState(null)
  const name = file.original_filename || file.filename || t('receiptReview.source')
  useEffect(() => {
    if (!file.is_pdf) return
    const request = new AbortController()
    let url
    attachmentApi.download(file.id, request.signal).then(({ data }) => {
      if (request.signal.aborted) return
      url = URL.createObjectURL(data)
      setPdf(url)
    }).catch(() => {
      if (!request.signal.aborted) setFailed(true)
    })
    return () => {
      request.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [file])

  if (failed) return <p className="text-sm" role="status">{t('receiptReview.sourceError')}</p>
  if (file.is_pdf) return pdf
    ? <iframe title={name} src={`${pdf}#toolbar=0`} onError={() => setFailed(true)}
      className="w-full h-[40dvh] lg:h-[50dvh] rounded-xl" />
    : <p role="status">{t('common.loading')}</p>
  return <img alt={name} src={attachmentApi.getViewUrl(file.id)} onError={() => setFailed(true)}
    className="w-full max-h-[36dvh] lg:max-h-[50dvh] object-contain rounded-xl bg-(--color-bg-tertiary)" />
}

function ReviewEditor({ owner, vehicle, file, back }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { scan, actOnScan } = useReceiptScan(file.id)
  const text = scan?.status === 'ready' ? scan.text : ''
  const { suggestions, review } = useMemo(() => parseReceiptSuggestions(text), [text])
  const [edits, setEdits] = useState({})
  const [error, setError] = useState(null)
  // A fuel receipt can be an electricity bill. Choosing that here lets a genuine zero bill through,
  // which a liquid fill never is; review used to refuse it before the choice existed (FIX-228).
  const [energy, setEnergy] = useState(LIQUID_FUEL)
  const [checking, setChecking] = useState(false)
  const pending = useRef(null)
  useEffect(() => () => { pending.current = null }, [])
  const release = useUnsavedChanges(Object.keys(edits).length > 0)

  // Separate overrides from recognition. Even an explicitly emptied input
  // belongs to the user for the rest of this review, including a scan retry.
  const unit = edits.unit ?? suggestions.fuelVolume?.unit ?? suggestions.unitPrice?.unit ?? ''
  const policyOnly = insuranceOnly(file)
  const categories = Object.keys(nextStep)
    .filter(key => policyOnly ? key === 'insurance' : key === 'fuel' || receiptRevision(file, key))
    .map(key => [key, t(key === 'consumable' ? 'consumables.title' : `expenses.${key}`)])
  function value(field) {
    if (field === 'unit') return unit
    if (field in edits) return edits[field]
    if (field === 'category' && policyOnly) return 'insurance'
    const suggestion = suggestions[field]
    // Some tickets name the car park only on the merchant line. Never
    // replace a damaged, conflicting or manually cleared location with it.
    if (field === 'parkingLocation' && !suggestion && !review.parkingLocation && suggestions.category?.value === 'parking') {
      return edits.merchant ?? suggestions.merchant?.value ?? ''
    }
    if (field === 'category' && !categories.some(([key]) => key === suggestion?.value)) return ''
    if (suggestion?.unit && suggestion.unit !== unit) return ''
    return suggestion?.value ?? ''
  }
  const kind = value('category')
  const isParking = kind === 'parking'
  const isTax = kind === 'tax'
  const isInsurance = kind === 'insurance'
  const isConsumable = kind === 'consumable'
  const multipleItems = isConsumable && review.consumableDescription?.reason === 'multipleItems'
  const amountField = isInsurance ? 'insurancePremium' : 'totalPaid'
  const workshop = kind === 'service' || kind === 'repair'
  const description = workshop || isTax || isConsumable ? kind + 'Description' : null
  const showMerchant = !isParking && !isTax && !isInsurance && !isConsumable
  // An item amount belongs to this selection. Never carry it into another
  // category or reuse a previously edited invoice total for a single item.
  const editKey = name => isConsumable && name === 'totalPaid' ? 'consumableAmount' : name
  const amountValue = isConsumable
    ? edits.consumableAmount ?? (multipleItems ? '' : suggestions.totalPaid?.value ?? '')
    : value(amountField)
  const electricity = kind === 'fuel' && energy === ELECTRICITY
  const showFuel = !electricity && (kind === 'fuel' || (!kind && !policyOnly && categories.length === 1 && !review.category))
  const chooseWorkshop = review.category?.workshop && !kind
  const needsReview = Object.keys(review).some(key => {
    if (editKey(key) in edits || (key === 'category' && chooseWorkshop)) return false
    if (multipleItems && key === description) return false
    if (key === 'fuelVolume' || key === 'unitPrice') return showFuel
    if (key === 'parkingLocation') return isParking
    if (key === 'insuranceProvider' || key === 'insurancePremium') return isInsurance
    if (key === 'purchaseDate' || key === 'totalPaid') return !isInsurance
    if (key === 'merchant') return showMerchant
    return !key.endsWith('Description') || key === description
  })
  function change({ target: { name, value: next } }) {
    setError(null)
    setEdits(prev => {
      // A late scan must not assign a printed unit to a manual quantity.
      const measurement = name === 'fuelVolume' || name === 'unitPrice'
      return measurement ? { ...prev, unit, [name]: next } : { ...prev, [editKey(name)]: next }
    })
  }

  function leave(path, state) {
    pending.current = null
    if (release()) navigate(path, { replace: true, state })
  }

  async function submit(event) {
    event.preventDefault()
    if (pending.current || !sameIdentity(owner, getBoundIdentity()) || !event.currentTarget.reportValidity()
      || !categories.some(([key]) => key === kind)) return
    const amount = amountValue.replace(',', '.')
    const fuelVolume = value('fuelVolume').replace(',', '.')
    const unitPrice = value('unitPrice').replace(',', '.')
    if (isInsurance && !value('insuranceProvider').trim()) return setError('addInsurance.providerRequired')
    if (isConsumable && !value(description).trim()) return setError('receiptReview.descriptionRequired')
    const acceptedAmount = Number(amount) > 0 || (electricity && amount !== '' && Number(amount) === 0)
    if (!acceptedAmount) return setError(isInsurance ? 'addInsurance.invalidAmount' : 'addFuel.invalidAmount')
    if (kind === 'fuel' && !electricity && (![fuelVolume, unitPrice].every(n => !n || Number(n) > 0) || ((fuelVolume || unitPrice) && !unit))) {
      setError('receiptReview.invalid')
      return
    }
    // Check again in case another tab has linked the file or archived the vehicle.
    const check = loadReceipt(String(vehicle.id), String(file.id))
    pending.current = check
    setChecking(true)
    const current = await check.catch(() => null)
    if (pending.current !== check || !sameIdentity(owner, getBoundIdentity())) return
    pending.current = null
    setChecking(false)
    if (!current) return setError('receiptReview.unavailable')
    if (current.action.linked) return leave(current.action.path)
    // OCR can finish during review. Take the latest revision of the same
    // document, only from a server that can save this kind of expense and link together.
    const revision = receiptRevision(current.file, kind)
    if (file.filename !== current.file.filename || !revision) return setError('receiptReview.unavailable')
    const receipt = { kind, vehicleId: vehicle.id, attachmentId: file.id, revision }
    const prefill = isInsurance ? {
      provider: value('insuranceProvider').trim(), premium: amount, currency: value('currency'), receipt,
    } : {
      ...((showMerchant || isParking) && { vendor: value(isParking ? 'parkingLocation' : 'merchant').trim() }),
      date: value('purchaseDate'), currency: value('currency'), amount,
      receipt: kind === 'fuel' && !electricity ? { ...receipt, fuelVolume, unitPrice, unit } : receipt,
      ...(description && { [description]: value(description).trim() }),
    }
    const state = privateNavigationState({ prefill })
    const energyChoice = electricity ? `&energy=${ELECTRICITY}` : ''
    if (state) leave(`/vehicles/${vehicle.id}/${kind}/add?receipt=${file.id}${energyChoice}`, state)
  }

  function field(name, props = {}, choices, label = name) {
    const uncertain = review[name] && !(editKey(name) in edits)
    const help = [uncertain && `${name}-evidence`, multipleItems && name === amountField && 'item-help'].filter(Boolean)
    const control = {
      name, value: name === amountField ? amountValue : value(name), onChange: change, className: 'input min-w-0 min-h-11',
      'aria-describedby': help.join(' ') || undefined, ...props,
    }
    return (
      <div className="min-w-0">
        <label htmlFor={name} className="block text-sm font-medium mb-1">
          {t(`receiptReview.${label}`)}{props.required && ' *'}
        </label>
        {choices ? (
          <select id={name} {...control}>
            <option value="">{name === 'category' ? t('receiptReview.choose') : '—'}</option>
            {choices.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        ) : name === description
          ? <textarea id={name} rows={3} {...control} />
          : <input id={name} {...control} />}
        {uncertain && <p id={`${name}-evidence`} className="mt-1 text-xs text-amber-800 dark:text-amber-300 wrap-anywhere line-clamp-3">
          {review[name].evidence.map(line => line.text).join(' · ')}
        </p>}
      </div>
    )
  }

  const decimal = { inputMode: 'decimal', pattern: '[0-9]{1,8}([.,][0-9]{1,3})?', maxLength: 12 }
  return (
    <div className="mx-auto max-w-5xl p-4 space-y-4">
      <div>
        <p className="text-sm text-(--color-text-secondary) wrap-anywhere">{t('common.vehicle')} · {vehicle.name}</p>
        <h1 className="text-2xl font-bold">{t('receiptReview.title')}</h1>
      </div>
      <div className="grid lg:grid-cols-2 items-start gap-4">
        <section className="card min-w-0 lg:sticky lg:top-20">
          <h2 className="font-semibold mb-3 truncate">{file.original_filename || file.filename || t('receiptReview.source')}</h2>
          <ReceiptPreview file={file} />
          <ReceiptScanStatus scan={scan} actOnScan={actOnScan} banner />
          {text && <details className="text-sm mt-2">
            <summary className="cursor-pointer py-3 min-h-11 font-medium">{t('attachments.ocrText')}</summary>
            <pre className="whitespace-pre-wrap wrap-anywhere max-h-40 overflow-y-auto">{text}</pre>
          </details>}
          <button type="button" className="btn btn-secondary mt-3 w-full min-h-11" onClick={() => navigate(back)}>
            {t('shareTarget.viewDocuments')}
          </button>
        </section>
        <form autoComplete="off" className="card min-w-0 space-y-4" onSubmit={submit}>
          <p className="text-sm text-(--color-text-secondary)">{t(isInsurance ? 'receiptReview.insuranceCheck'
            : isConsumable ? 'receiptReview.consumableCheck' : 'receiptReview.check')}</p>
          {['parking', 'tax', 'insurance', 'consumable'].includes(suggestions.category?.value)
            && !receiptRevision(file, suggestions.category.value)
            && <p role="status" className="text-sm">{t(`receiptReview.${suggestions.category.value}`)}</p>}
          {chooseWorkshop && <p role="status" className="text-sm">{t('receiptReview.chooseWorkshopExpense')}</p>}
          {needsReview && <p role="status" className="text-sm">{t('receiptReview.unclear')}</p>}
          <fieldset disabled={checking} className="space-y-4 min-w-0">
            {field('category', { required: true }, categories)}
            {multipleItems && <p id="item-help" role="status" className="text-sm font-medium text-amber-800 dark:text-amber-300">
              {t('receiptReview.multipleItems')}
            </p>}
            {isConsumable && field(description, { required: true })}
            {isParking && field('parkingLocation', { maxLength: 255 })}
            {isTax && field(description)}
            {isInsurance && field('insuranceProvider', { maxLength: 255, required: true })}
            {showMerchant && field('merchant', { maxLength: 100 }, null, workshop ? 'workshop' : 'merchant')}
            {kind === 'fuel' && <fieldset>
              <legend className="label">{t('chargingForm.source')}</legend>
              <div className="grid grid-cols-2 gap-2">
                {[[LIQUID_FUEL, 'liquid'], [ELECTRICITY, 'electricity']].map(([choice, label]) =>
                  <label key={choice} className="flex items-center gap-2 cursor-pointer min-h-11 rounded-lg px-3 py-2 text-sm font-medium bg-(--color-bg-tertiary)">
                    <input type="radio" name="receipt-energy" value={choice} checked={energy === choice}
                      className="size-4 shrink-0 accent-(--color-accent)" onChange={() => setEnergy(choice)} />
                    {t('chargingForm.' + label)}
                  </label>)}
              </div>
            </fieldset>}
            {!isInsurance && field('purchaseDate', { required: true, type: 'date' }, null, kind && kind !== 'fuel' ? kind + 'Date' : 'purchaseDate')}
            {isInsurance && <p className="text-sm">{t('receiptReview.premiumHelp')}</p>}
            <div className="grid grid-cols-2 gap-3">
              {field(amountField, { ...decimal, pattern: '[0-9]{1,8}([.,][0-9]{1,2})?', required: true }, null, editKey(amountField))}
              {field('currency', { required: true }, currencies.map(code => [code, code]))}
            </div>
            {workshop && field(description)}
            {showFuel && <fieldset className="border-t border-(--color-border) pt-3 min-w-0">
              <legend className="pr-2 text-sm font-semibold">{t('receiptReview.measurements')}</legend>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 items-end">
                {field('fuelVolume', decimal)}
                {field('unitPrice', decimal)}
                {field('unit', { required: !!(value('fuelVolume') || value('unitPrice')) },
                  Object.entries(units).map(([key, label]) => [key, t(label)]))}
              </div>
            </fieldset>}
          </fieldset>
          {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{t(error)}</p>}
          <div className="flex flex-col sm:flex-row-reverse gap-2">
            <button type="submit" disabled={checking} className="btn btn-primary min-h-11 flex-1">
              {checking ? t('common.loading') : t(nextStep[kind] || 'common.continue')}
            </button>
            <button type="button" className="btn btn-secondary min-h-11" onClick={() => leave(back)}>{t('common.cancel')}</button>
          </div>
        </form>
      </div>
    </div>
  )
}
