import { Navigate } from 'react-router-dom'
import { localDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import EnergySource, { LiquidFuelOptions } from '../../components/vehicles/EnergySource'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState, useEffect, useRef } from 'react'
import { reviewedFuel } from '../../utils/reviewedFuel'
import { getBoundIdentity } from '../../utils/offlineIdentity'
import { sameIdentity } from '../../utils/offlinePolicy'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { fuelApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import { useAuth } from '../../contexts/AuthContext'
import {
  normalizeDistanceUnit, litersToDisplayVolume,
  pricePerLiterToDisplay, volumeUnitLabel, fuelFormPayload, editedFuelTotal, fuelInputsAsSaved, sameFuelTotal,
} from '../../utils/fuelEconomy'
import { electricReviewPath, pendingElectric, ODOMETER_HINT_ID, announceFuelWarnings, belowLatestReadingHint } from '../../utils/fuelMeasurement'
import ReceiptUpload from '../../components/ReceiptUpload'
import ScanReceiptBanner from '../../components/ui/ScanReceiptBanner'
import { hasStatedAmount } from '../../utils/statedAmount'

// SVG Icons
const Icons = {
  close: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
  spinner: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
      <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
    </svg>
  ),
  fuel: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 22V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17"/><path d="M15 22H3"/><path d="M15 11h3a2 2 0 0 1 2 2v4a2 2 0 0 0 4 0V8l-4-3"/>
      <rect x="6" y="6" width="6" height="5" rx="1"/>
    </svg>
  ),
}

export default function AddVehicleFuel() {
  return <VehicleRecordForm acceptReceipt="fuel" form={FuelEditor} getRecord={fuelApi.get} />
}

function FuelEditor(props) {
  if (pendingElectric(props.entry)) return <Navigate to={electricReviewPath(props.vehicleId, props.editId)} replace />
  return props.editId ? <FuelForm {...props} /> : <EnergySource {...props} form={FuelForm} />
}

function FuelForm({ vehicleId, editId, vehicle, entry, mutation, prefill, owner,
  sourceControls, onDirtyChange, onSavingChange }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t, language } = useTranslation()
  const { user } = useAuth()
  const { currency, symbolFor } = useCurrency()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  const receipt = prefill?.receipt
  // Keep the conversion and field labels on the same unit throughout review.
  const [review] = useState(() => receipt && reviewedFuel(receipt, user))
  const unitLabel = volumeUnitLabel(review?.displayUnit ?? user, t)
  const [confirmed, setConfirmed] = useState(false)
  const saving = useRef(false)
  const [uploadedAttachmentId, setUploadedAttachmentId] = useState(receipt?.attachmentId ?? null)
  const [enteredOdometer, setEnteredOdometer] = useState('')

  // Keep the original displayed values for notes-only edits and unit conversion.
  const [initialValues] = useState(() => entry ? {
    date: entry.date ? entry.date.split('T')[0] : localDate(),
    mileage: entry.odometer ?? '',
    // F27 — stored litres shown in the user's volume unit.
    liters: entry.liters != null
      ? Math.round(litersToDisplayVolume(entry.liters, user) * 100) / 100 : '',
    price_per_liter: entry.price_per_liter != null
      ? Math.round(pricePerLiterToDisplay(entry.price_per_liter, user) * 1000) / 1000 : '',
    total_cost: entry.total_price ?? '',
    currency: entry.currency || currency.code,
    is_full_tank: entry.full_tank ?? true,
    fuel_type: entry.fuel_type || '',
    station_name: entry.station || '',
    notes: entry.notes || '',
  } : null)
  const { register, handleSubmit, watch, setValue, getValues, formState: { errors, isDirty } } = useForm({
    defaultValues: initialValues ?? {
      date: prefill?.date || localDate(),
      mileage: receipt ? '' : vehicle.current_mileage || '',
      liters: review?.volumeInput ?? '',
      price_per_liter: review?.priceInput ?? '',
      total_cost: prefill?.amount ?? '',
      currency: prefill?.currency || currency.code,
      is_full_tank: true,
      fuel_type: '',
      station_name: prefill?.vendor || '',
      notes: '',
    }
  })
  const entryCurrencySymbol = symbolFor(watch('currency'))
  
  const liters = watch('liters')
  const pricePerLiter = watch('price_per_liter')
  const difference = review?.read({ liters, price_per_liter: pricePerLiter, total_cost: watch('total_cost') }).difference
  const money = amount => amount.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  
  // Opening an edit must not replace stored totals with rounded display math.
  // The total this form last calculated itself, to tell it from a bill that was saved or typed.
  const calculatedTotal = useRef(null)
  useEffect(() => {
    if (receipt || hasStatedAmount(prefill)) return
    const inputs = { liters, price_per_liter: pricePerLiter }
    const total = editedFuelTotal(inputs, user, initialValues, entry)
    if (total != null) {
      calculatedTotal.current = total
      setValue('total_cost', total)
      return
    }
    // FIX-186: quantity and price are back at their saved values, so the saved bill is the bill again.
    // It may differ from their product (a discount, a rounded pump price). A total typed since is kept.
    const showsOwnCalculation = calculatedTotal.current !== null &&
      sameFuelTotal(getValues('total_cost'), calculatedTotal.current)
    if (!fuelInputsAsSaved(inputs, initialValues) || !showsOwnCalculation) return
    calculatedTotal.current = null
    setValue('total_cost', initialValues.total_cost)
  }, [liters, pricePerLiter, setValue, getValues, initialValues, entry, user, receipt, prefill])

  const changed = Boolean(isDirty || receiptFile || (uploadedAttachmentId && !receipt))
  const markSaved = useUnsavedChanges(changed || prefill)
  useEffect(() => { onDirtyChange?.(changed) }, [changed, onDirtyChange])
  useEffect(() => { onSavingChange?.(isSubmitting) }, [isSubmitting, onSavingChange])

  const onSubmit = async (data) => {
    if (saving.current || (receipt && (!confirmed || !sameIdentity(owner, getBoundIdentity())))) return
    saving.current = true
    setIsSubmitting(true)
    setError('')
    
    try {
      const payload = {
        ...fuelFormPayload(data, user, initialValues),
        vehicle_id: parseInt(vehicleId),
      }
      if (receipt) {
        const values = review.read(data)
        payload.liters = values.liters
        payload.price_per_liter = values.price_per_liter
        payload.receipt_attachment_id = receipt.attachmentId
        payload.receipt_revision = receipt.revision
      }
      
      // Receipt saves go through the service worker and return no server body.
      let response = null
      if (receiptFile || uploadedAttachmentId) {
        await saveExpenseWithReceipt({ resource: 'fuel', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: uploadedAttachmentId })
      } else if (isEditMode) {
        response = await fuelApi.update(editId, payload, mutation.options())
      } else {
        response = await fuelApi.create(payload, mutation.options())
      }
      announceFuelWarnings(response?.data?.warnings, t, declaredDistanceUnit)

      if (!markSaved()) return
      navigate(`/vehicles/${vehicleId}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        navigate(`/vehicles/${vehicleId}`)
        return
      }
      // Prefer the server's message_key so the reason (malformed date,
      // non-numeric litres, price or odometer) is shown in the user's own language.
      const data = err.response?.data
      saving.current = false
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (data?.message_key && t(data.message_key))
        || data?.error
        || err.message
        || t('addFuel.error')
        || 'Failed to add fuel entry')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  const declaredDistanceUnit = vehicle?.distance_unit && (normalizeDistanceUnit(vehicle.distance_unit) === 'miles' ? 'mi' : 'km')
  const distUnit = declaredDistanceUnit || t('units.unknown')
  // While editing, the latest reading may be this fill's own or a later fill's, so every older fill would warn; the save response still reports a regression.
  const latestReading = isEditMode ? null : vehicle?.current_mileage
  const odometerHint = belowLatestReadingHint(enteredOdometer, latestReading, declaredDistanceUnit, t)

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={() => navigate(-1)} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.fuel') || 'Fuel') : (t('addFuel.title') || 'Add Fuel')}
          </h1>
          <p className="text-xs text-(--color-text-secondary)">{vehicle?.name}</p>
        </div>
        {!receipt && <button
          onClick={handleSubmit(onSubmit)}
          disabled={isSubmitting}
          className="btn btn-primary btn-sm"
        >
          {isSubmitting ? Icons.spinner : (t('common.save') || 'Save')}
        </button>}
      </div>
      
      {sourceControls}
      <form onSubmit={handleSubmit(onSubmit)} className="p-4 space-y-4"
        onChange={event => { if (receipt && event.target.id !== 'confirm_receipt') setConfirmed(false) }}>
        {error && !receipt && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-amber-500/10 flex items-center justify-center text-amber-500">
            {Icons.fuel}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {(vehicle?.current_mileage || 0).toLocaleString()} {vehicle?.distance_unit || 'km'}
            </p>
          </div>
        </div>
        
        {receipt && (
          <div className="card space-y-1 text-sm">
            <p className="font-semibold">{t('receiptReview.source')} · {money(Number(prefill.amount))} {prefill.currency}</p>
            <p>{t('receiptReview.attached')}</p>
            {receipt.fuelVolume && <p>{t('receiptReview.fuelVolume')} · {receipt.fuelVolume} {volumeUnitLabel({ volume_unit: receipt.unit }, t)}</p>}
            {receipt.unitPrice && <p>{t('receiptReview.unitPrice')} · {receipt.unitPrice} {prefill.currency}/{volumeUnitLabel({ volume_unit: receipt.unit }, t)}</p>}
          </div>
        )}

        <fieldset className="min-w-0 space-y-4" disabled={!!receipt && isSubmitting}>
        {/* Date & Odometer */}
        <div className="card space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.date') || 'Date'} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', { required: t('addFuel.dateRequired') || 'Date is required' })}
                className="input"
              />
              {errors.date && <p role="alert" className="text-xs text-red-500 mt-1">{errors.date.message}</p>}
            </div>
            
            <div>
              <label htmlFor="mileage" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.odometer') || 'Odometer'} ({distUnit}) {!receipt && !isEditMode && '*'}
              </label>
              <input
                id="mileage"
                type="number" inputMode="decimal"
                {...register('mileage', {
                  required: !receipt && !isEditMode && (t('addFuel.mileageRequired') || 'Mileage is required'),
                  validate: value => !receipt || value === '' || (Number.isInteger(+value) && +value <= 2147483647) || t('addFuel.invalidMileage'),
                  min: { value: 0, message: t('addFuel.invalidMileage') || 'Invalid mileage' },
                  // Checked on blur: every prefix of a normal reading is below the latest one.
                  onBlur: event => setEnteredOdometer(event.target.value),
                })}
                aria-describedby={ODOMETER_HINT_ID}
                className="input"
                placeholder={receipt ? t('addFuel.optional') : '0'}
              />
              {errors.mileage && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.mileage.message}</p>
              )}
              <p id={ODOMETER_HINT_ID} role="status" aria-live="polite" className="text-xs text-amber-700 dark:text-amber-400 mt-1 empty:mt-0">
                {odometerHint}
              </p>
            </div>
          </div>
        </div>
        
        {/* Fuel Details */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addFuel.fuelDetails') || 'Fuel Details'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="liters" className="block text-xs text-(--color-text-muted) mb-1">
                {unitLabel} *
              </label>
              <input
                id="liters"
                type="number" inputMode="decimal"
                step={receipt ? '0.001' : '0.01'}
                {...register('liters', {
                  required: !isEditMode && (t('addFuel.litersRequired') || 'Liters is required'),
                  validate: (_, values) => !review || review.read(values).validVolume || t('addFuel.invalidAmount'),
                  min: { value: 0, message: t('addFuel.invalidAmount') || 'Invalid amount' }
                })}
                className="input"
                placeholder="0.00"
              />
              {errors.liters && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.liters.message}</p>
              )}
            </div>
            
            <div>
              <label htmlFor="price_per_liter" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.pricePerUnit', { unit: unitLabel })} ({entryCurrencySymbol}) {!receipt && !isEditMode && '*'}
              </label>
              <input
                id="price_per_liter"
                type="number" inputMode="decimal"
                step="0.001"
                {...register('price_per_liter', { 
                  required: !receipt && !isEditMode && (t('addFuel.priceRequired') || 'Price is required'),
                  validate: (_, values) => !review || review.read(values).validPrice || t('addFuel.invalidAmount'),
                })}
                className="input"
                placeholder={receipt ? t('addFuel.optional') : '0.000'}
              />
              {errors.price_per_liter && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.price_per_liter.message}</p>
              )}
            </div>
          </div>
          
          <div>
            <label htmlFor="total_cost" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addFuel.totalCost') || 'Total Cost'} ({entryCurrencySymbol}){receipt && ' *'}
            </label>
            <input
              id="total_cost"
              type="number" inputMode="decimal"
              step="0.01"
              {...register('total_cost', {
                validate: (_, values) => !review || review.read(values).validTotal || t('addFuel.invalidAmount'),
              })}
              className={receipt ? 'input' : 'input bg-(--color-bg-tertiary)'}
              placeholder={receipt ? '0.00' : (t('addFuel.calculatedAuto') || 'Calculated automatically')}
              aria-describedby={difference ? 'receipt_discrepancy' : undefined}
            />
            {errors.total_cost && <p role="alert" className="text-xs text-red-500 mt-1">{errors.total_cost.message}</p>}
            {difference && <p id="receipt_discrepancy" role="status"
              className="mt-2 rounded-lg p-3 bg-amber-500/10 text-sm text-amber-800 dark:text-amber-300">
              {t('receiptReview.difference', { calculated: money(difference.calculated),
                delta: money(difference.delta), currency: prefill.currency })}
            </p>}
          </div>
          
          <div className="flex items-center gap-3">
            <input
              type="checkbox"
              id="is_full_tank"
              {...register('is_full_tank')}
              className="w-5 h-5 rounded-sm border-(--color-border) text-(--color-accent) focus:ring-(--color-accent)"
            />
            <label htmlFor="is_full_tank" className="text-sm">
              {t('addFuel.fullTank') || 'Full tank fill-up'}
            </label>
          </div>
        </div>
        
        {/* Additional */}
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addFuel.additional') || 'Additional'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="fuel_type" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.fuelType') || 'Fuel Type'}
              </label>
              <select id="fuel_type" {...register('fuel_type')} className="input">
                <LiquidFuelOptions original={entry?.fuel_type} />
              </select>
            </div>
            
            <div>
              <label htmlFor="station_name" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addFuel.station') || 'Station'}
              </label>
              <input
                id="station_name"
                type="text"
                maxLength={receipt ? 100 : undefined}
                {...register('station_name')}
                className="input"
                placeholder={t('addFuel.optional') || 'Optional'}
              />
            </div>
          </div>
          
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addFuel.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addFuel.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {receipt && <div className="card space-y-3">
          <label htmlFor="confirm_receipt" className="flex min-h-11 items-center gap-3 text-sm cursor-pointer">
            <input id="confirm_receipt" type="checkbox" checked={confirmed} className="w-5 h-5 shrink-0"
              aria-describedby={difference ? 'receipt_discrepancy' : undefined}
              onChange={event => setConfirmed(event.target.checked)} />
            {t('receiptReview.confirm')}
          </label>
          {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          <button type="submit" className="btn btn-primary w-full min-h-11"
            disabled={!confirmed || isSubmitting}>
            {isSubmitting ? Icons.spinner : t('common.save')}
          </button>
        </div>}
        </fieldset>

        {/* Receipt Upload + OCR Scan Banner */}
        {!receipt && <div className="card">
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={(f) => { setReceiptFile(f); setUploadedAttachmentId(null) }}
            onFileRemove={() => { setReceiptFile(null); setUploadedAttachmentId(null) }}
            label={t('receipt.fuelReceipt') || 'Fuel Receipt'}
            disabled={isSubmitting}
          />
          <ScanReceiptBanner
            receiptFile={receiptFile}
            vehicleId={parseInt(vehicleId)}
            onUploadComplete={(id) => setUploadedAttachmentId(id)}
          />
        </div>}
      </form>
    </div>
  )
}
