import { normalizeDistanceUnit } from '../../utils/fuelEconomy'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { addCalendarYears, localDate, parseCalendarDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import useInvoiceReview from '../../hooks/useInvoiceReview'
import { InvoiceSource, InvoiceConfirmation } from '../../components/vehicles/InvoiceReview'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import { useState } from 'react'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm } from 'react-hook-form'
import { consumableApi } from '../../services/api'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import ReceiptUpload from '../../components/ReceiptUpload'
import { UNKNOWN_CURRENCY_SYMBOL, formCurrency, withoutUnknownCurrency } from '../../utils/entryCurrency'
import { isCredit } from '../../utils/statedAmount'

const Icons = {
  close: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  ),
  spinner: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="animate-spin">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  ),
}

// Consumable categories — labels resolved via i18n (consumableTypes.*)
const CONSUMABLE_TYPES = [
  'tire', 'battery', 'wipers', 'brake_pads', 'brake_discs',
  'air_filter', 'oil_filter', 'cabin_filter', 'fuel_filter',
  'coolant', 'spark_plugs', 'belt', 'other',
]

// FIX-079: one date and one reading stand for the purchase and for the installation. A new item gets
// both from them. A saved item may hold different facts for each, so an edit sends only the fact the
// field was loaded from, and its counterpart only where the two were the same before.
const dayOf = value => value?.split('T')[0] ?? null

function purchaseAndInstallFacts(data, entry, dirtyFields) {
  const reading = data.odometer === '' ? null : parseInt(data.odometer)
  if (!entry) return { date: data.date, install_date: data.date, odometer: reading, install_odometer: reading }
  return {
    ...(dirtyFields.date && changedDate(data.date, entry)),
    ...(dirtyFields.odometer && changedReading(reading, entry)),
  }
}

function changedDate(date, entry) {
  const installedOnPurchaseDay = dayOf(entry.install_date) === dayOf(entry.date)
  return installedOnPurchaseDay ? { date, install_date: date } : { date }
}

function changedReading(reading, entry) {
  const hasInstallReading = entry.install_odometer !== null && entry.install_odometer !== undefined
  if (!hasInstallReading) return { odometer: reading }
  const sameReadingForBoth = entry.odometer === entry.install_odometer
  return sameReadingForBoth ? { odometer: reading, install_odometer: reading } : { install_odometer: reading }
}

export default function AddVehicleConsumable() {
  return <VehicleRecordForm acceptReceipt="consumable" form={ConsumableForm} getRecord={consumableApi.get} />
}

function validPurchaseDate(value) {
  const latest = addCalendarYears(new Date().toISOString().slice(0, 10), 50)
  return parseCalendarDate(value) && value >= '1900-01-01' && value <= latest
}

function ConsumableForm({ vehicleId, editId, vehicle, entry, mutation, prefill, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { currency, symbolFor } = useCurrency()

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  // A reviewed document supplies no replacement or wear defaults.
  const replacement = receipt ? null : prefill
  // Entry.to_dict falls back to title when the description is empty.
  const hasDescription = !!entry?.description && entry.description !== entry.title

  // New consumables may carry a replacement part or a bank statement prefill.
  const { register, handleSubmit, formState: { isDirty, errors, dirtyFields }, watch } = useForm({
    defaultValues: {
      consumable_type: entry?.consumable_type ?? replacement?.consumable_type ?? (receipt ? '' : 'tire'),
      ...(receipt && { description: prefill.consumableDescription?.trim() || '' }),
      ...(hasDescription && { description: entry.description }),
      brand: entry?.brand ?? replacement?.brand ?? '',
      date: entry?.date?.split('T')[0] ?? prefill?.date ?? (receipt ? '' : localDate()),
      odometer: entry ? (entry.install_odometer ?? entry.odometer ?? '') : (receipt ? '' : vehicle.current_mileage || ''),
      amount: entry?.amount ?? prefill?.amount ?? '',
      currency: formCurrency(entry, prefill, currency.code),
      quantity: entry?.quantity ?? replacement?.quantity ?? 1,
      expected_lifespan_km: entry?.expected_lifespan_km ?? replacement?.expected_lifespan_km ?? '',
      expected_lifespan_months: entry?.expected_lifespan_months ?? replacement?.expected_lifespan_months ?? '',
      warranty_months: entry?.warranty_months ?? '',
      notes: entry?.notes || '',
    },
  })
  const entryCurrencySymbol = watch('currency') ? symbolFor(watch('currency')) : UNKNOWN_CURRENCY_SYMBOL
  const positiveCount = receipt ? {
    validate: value => value === '' || (/^\d+$/.test(value) && +value > 0 && +value <= 2147483647)
      || t('validation.invalidNumber'),
  } : undefined
  const fieldError = name => receipt && errors[name] && (
    <p role="alert" className="text-xs text-red-500 mt-1">{errors[name].message}</p>
  )

  const markSaved = useUnsavedChanges(isDirty || receiptFile || receipt)

  const onSubmit = async (data) => {
    if (!review.beginSave()) return
    setIsSubmitting(true)
    setError('')
    try {
      const payload = withoutUnknownCurrency({
        ...review.link,
        ...((receipt || hasDescription) && { description: data.description.trim() }),
        vehicle_id: parseInt(vehicleId),
        consumable_type: data.consumable_type,
        brand: data.brand || null,
        ...purchaseAndInstallFacts(data, entry, dirtyFields),
        currency: data.currency,
        amount: data.amount === '' ? 0 : parseFloat(data.amount),
        quantity: data.quantity === '' ? 1 : parseInt(data.quantity),
        expected_lifespan_km: data.expected_lifespan_km === '' ? null : parseInt(data.expected_lifespan_km),
        expected_lifespan_months: data.expected_lifespan_months === '' ? null : parseInt(data.expected_lifespan_months),
        warranty_months: data.warranty_months === '' ? null : parseInt(data.warranty_months),
        notes: data.notes || null,
      })

      if (receiptFile || receipt) {
        await saveExpenseWithReceipt({ resource: 'consumables', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: receipt?.attachmentId ?? null })
      } else if (isEditMode) {
        await consumableApi.update(editId, payload, mutation.options())
      } else {
        await consumableApi.create(payload, mutation.options())
      }

      if (!markSaved()) return
      navigate(`/vehicles/${vehicleId}/consumables`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        navigate(`/vehicles/${vehicleId}/consumables`)
        return
      }
      // Prefer the server's message_key so the reason (malformed date,
      // non-numeric cost, odometer or lifespan) is shown in the user's own language.
      const data = err.response?.data
      review.unlock()
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (data?.message_key && t(data.message_key))
        || data?.error
        || err.message
        || t('addConsumable.error')
        || 'Failed to save consumable')
    } finally {
      setIsSubmitting(false)
    }
  }

  // `mi` is a supported legacy spelling of miles (FIX-088).
  const distanceUnit = normalizeDistanceUnit(vehicle?.distance_unit) === 'miles' ? (t('common.miles') || 'mi') : (t('common.km') || 'km')

  return (
    <div className="max-w-xl mx-auto px-4 py-6">
      <div className="flex items-center justify-between gap-3 mb-6">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold">
            {isEditMode ? (t('addConsumable.editTitle') || 'Edit Consumable') : (t('addConsumable.title') || 'Add Consumable')}
          </h1>
          <p className="text-sm text-(--color-text-secondary) wrap-anywhere">{vehicle.name}</p>
        </div>
        <button onClick={receipt ? review.close : () => navigate(`/vehicles/${vehicleId}/consumables`)}
          disabled={!!receipt && isSubmitting} className="btn-icon" aria-label={t('common.close') || 'Close'}>
          {Icons.close}
        </button>
      </div>

      {error && !receipt && (
        <div className="mb-4 p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-sm text-red-600 dark:text-red-400" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit(onSubmit)} onChange={review.onChange} className="space-y-4">
        {receipt && <InvoiceSource prefill={prefill} />}
        <fieldset className="min-w-0 space-y-4" disabled={!!receipt && isSubmitting}>
        {/* Type */}
        <div>
          <label className="label" htmlFor="consumable_type">{t('addConsumable.type') || 'Type'}{receipt && ' *'}</label>
          <select id="consumable_type" className="input" {...register('consumable_type', {
            required: receipt ? t('receiptReview.consumableTypeRequired') : true,
          })}>
            {receipt && <option value="">{t('receiptReview.chooseConsumableType')}</option>}
            {CONSUMABLE_TYPES.map((typeKey) => (
              <option key={typeKey} value={typeKey}>
                {t(`consumableTypes.${typeKey}`) || typeKey}
              </option>
            ))}
          </select>
          {fieldError('consumable_type')}
        </div>

        {(receipt || hasDescription) && <div>
          <label htmlFor="description" className="label">{t('receiptReview.consumableDescription')}{receipt && ' *'}</label>
          <textarea id="description" rows={2} className="input" {...register('description', receipt ? {
            validate: value => !!value.trim() || t('receiptReview.descriptionRequired'),
          } : undefined)} />
          {fieldError('description')}
        </div>}

        {/* Brand + Quantity */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="brand">{t('addConsumable.brand') || 'Brand'}</label>
            <input id="brand" type="text" maxLength={receipt ? 100 : undefined} className="input" placeholder={t('common.optional') || 'Optional'} {...register('brand')} />
          </div>
          <div>
            <label className="label" htmlFor="quantity">{t('addConsumable.quantity') || 'Quantity'}</label>
            <input id="quantity" type="number" inputMode="numeric" min="1" className="input" {...register('quantity', positiveCount)} />
            {fieldError('quantity')}
          </div>
        </div>

        {/* Date + Cost */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="date">
              {receipt ? t('receiptReview.consumableDate') + ' *' : (t('addConsumable.installDate') || 'Install Date')}
            </label>
            <input id="date" type="date" className="input" {...register('date', {
              required: receipt ? t('validation.required') : true,
              validate: receipt ? value => validPurchaseDate(value) || t('validation.invalidDate') : undefined,
            })} />
            {fieldError('date')}
          </div>
          <div>
            <label className="label" htmlFor="amount">
              {receipt ? t('receiptReview.consumableAmount') : (t('addConsumable.cost') || 'Cost')} ({entryCurrencySymbol}){receipt && ' *'}
            </label>
            <input id="amount" type="number" inputMode="decimal" step="0.01" min={receipt ? 0.01 : isCredit(entry, prefill) ? undefined : 0}
              className="input" placeholder="0.00" {...register('amount', review.rules.total_cost)} />
            {fieldError('amount')}
          </div>
        </div>

        {/* Odometer at install */}
        <div>
          <label className="label" htmlFor="odometer">
            {t('addConsumable.installOdometer') || 'Odometer at install'} ({distanceUnit})
          </label>
          <input id="odometer" type="number" inputMode="numeric" min="0" className="input" {...register('odometer', review.rules.mileage)} />
          {fieldError('odometer')}
        </div>

        {/* Expected lifespan — drives the wear estimate */}
        <fieldset className="border border-(--color-border) rounded-xl p-3">
          <legend className="px-1 text-xs text-(--color-text-muted)">{t('addConsumable.lifespanLegend') || 'Expected lifespan (for wear estimate)'}</legend>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="expected_lifespan_km">{t('addConsumable.lifespanKm') || 'Distance'} ({distanceUnit})</label>
              <input id="expected_lifespan_km" type="number" inputMode="numeric" min={receipt ? 1 : 0} className="input" placeholder={t('common.optional') || 'Optional'} {...register('expected_lifespan_km', positiveCount)} />
              {fieldError('expected_lifespan_km')}
            </div>
            <div>
              <label className="label" htmlFor="expected_lifespan_months">{t('addConsumable.lifespanMonths') || 'Months'}</label>
              <input id="expected_lifespan_months" type="number" inputMode="numeric" min={receipt ? 1 : 0} className="input" placeholder={t('common.optional') || 'Optional'} {...register('expected_lifespan_months', positiveCount)} />
              {fieldError('expected_lifespan_months')}
            </div>
          </div>
          <p className="text-2xs text-(--color-text-muted) mt-2">
            {t('addConsumable.lifespanHint') || 'Set at least one to track wear. Whichever is reached first determines the estimate.'}
          </p>
        </fieldset>

        {/* Warranty */}
        <div>
          <label className="label" htmlFor="warranty_months">{t('addConsumable.warrantyMonths') || 'Warranty (months)'}</label>
          <input id="warranty_months" type="number" inputMode="numeric" min="0" className="input" placeholder={t('common.optional') || 'Optional'} {...register('warranty_months', review.rules.warranty_months)} />
          {fieldError('warranty_months')}
        </div>

        {/* Notes */}
        <div>
          <label className="label" htmlFor="notes">{t('common.notes') || 'Notes'}</label>
          <textarea id="notes" rows="2" className="input" placeholder={t('common.optional') || 'Optional'} {...register('notes')} />
        </div>

        {receipt && <InvoiceConfirmation kind={receipt.kind} review={review} error={error}
          busy={isSubmitting} spinner={Icons.spinner} />}
        </fieldset>

        {/* Receipt */}
        {!receipt && !isEditMode && (
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={setReceiptFile}
            onFileRemove={() => setReceiptFile(null)}
          />
        )}

        {!receipt && <button type="submit" disabled={isSubmitting} className="btn-primary w-full flex items-center justify-center gap-2">
          {isSubmitting && Icons.spinner}
          <span>{isEditMode ? (t('common.save') || 'Save') : (t('addConsumable.submit') || 'Add Consumable')}</span>
        </button>}
      </form>
    </div>
  )
}
