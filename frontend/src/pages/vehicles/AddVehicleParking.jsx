import { addCalendarYears, localDate, parseCalendarDate } from '../../utils/dateFormat'
import useExpenseNavigation from '../../hooks/useExpenseNavigation'
import { saveExpenseWithReceipt } from '../../utils/receiptExpense'
import VehicleRecordForm from '../../components/vehicles/VehicleRecordForm'
import useInvoiceReview from '../../hooks/useInvoiceReview'
import { InvoiceSource, InvoiceConfirmation } from '../../components/vehicles/InvoiceReview'
import { useState } from 'react'
import { isOfflineWriteError, announceOfflineSaved } from '../../utils/offlineWrite'
import { useForm, useWatch } from 'react-hook-form'
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges'
import { useTranslation, useCurrency } from '../../contexts/LanguageContext'
import api from '../../services/api'
import ReceiptUpload from '../../components/ReceiptUpload'
import { UNKNOWN_CURRENCY_SYMBOL, formCurrency, withoutUnknownCurrency } from '../../utils/entryCurrency'
import { withSavedOption } from '../../utils/savedOption'
import { lowestAmount } from '../../utils/statedAmount'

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
  parking: (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 17V7h4a3 3 0 0 1 0 6H9"/>
    </svg>
  ),
  recurring: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 2.1l4 4-4 4"/>
      <path d="M3 12.2v-2a4 4 0 0 1 4-4h12.8"/>
      <path d="M7 21.9l-4-4 4-4"/>
      <path d="M21 11.8v2a4 4 0 0 1-4 4H4.2"/>
    </svg>
  ),
}

// Hidden form values must never turn a reviewed payment into a renewal.
function reviewedParkingFields(data) {
  const permit = data.parking_type === 'monthly'
  const recurring = permit && data.recurring === true
  return {
    date: data.date, location: data.location, parking_type: data.parking_type,
    currency: data.currency, notes: data.notes, recurring,
    ...(data.parking_type !== 'fine' && { start_time: data.start_time, end_time: data.end_time }),
    ...(permit && { permit_number: data.permit_number || null, permit_expires: data.permit_expires || null }),
    ...(recurring && { recurrence_type: data.recurrence_type }),
  }
}

const parkingApi = {
  create: (data, config) => api.post('/parking', data, config),
  get: (id) => api.get(`/parking/${id}`),
  update: (id, data, config) => api.put(`/parking/${id}`, data, config),
}

// Types the server accepts and this form does not offer for a new record.
const SAVED_TYPE_LABELS = { hourly: 'parkingTypes.hourly', daily: 'parkingTypes.daily', permit: 'parkingTypes.permit' }

export default function AddVehicleParking() {
  return <VehicleRecordForm acceptReceipt="parking" form={ParkingForm} getRecord={parkingApi.get} />
}

function ParkingForm({ vehicleId, editId, vehicle, entry, mutation, prefill, owner }) {
  const isEditMode = !!editId
  const navigate = useExpenseNavigation(vehicleId)
  const { t } = useTranslation()
  const { currency, symbolFor } = useCurrency()
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [receiptFile, setReceiptFile] = useState(null)
  
  const receipt = prefill?.receipt
  const review = useInvoiceReview(receipt, owner, navigate)
  const { register, resetField, clearErrors, handleSubmit, formState: { errors, isDirty }, control, watch } = useForm({
    defaultValues: {
      date: entry?.date?.split('T')[0] || prefill?.date || (receipt ? '' : localDate()),
      parking_type: entry?.parking_type || '',
      location: entry?.location || prefill?.vendor || '',
      amount: entry?.amount ?? prefill?.amount ?? '',
      currency: formCurrency(entry, prefill, currency.code),
      // The time inputs use HH:MM from the stored datetimes.
      start_time: entry?.start_datetime?.slice(11, 16) || '',
      end_time: entry?.end_datetime?.slice(11, 16) || '',
      notes: entry?.notes || '',
      recurring: entry?.recurring || false,
      recurrence_type: entry?.recurrence_type || (receipt ? '' : 'monthly'),
      permit_number: entry?.permit_number || '',
      permit_expires: entry?.permit_expires?.split('T')[0] || '',
      fine_reason: entry?.fine_reason || '',
      fine_status: entry?.fine_status || 'pending',
    }
  })
  const entryCurrencySymbol = watch('currency') ? symbolFor(watch('currency')) : UNKNOWN_CURRENCY_SYMBOL

  // Watch recurring and parking type
  const isRecurring = useWatch({ control, name: 'recurring' })
  const parkingType = useWatch({ control, name: 'parking_type' })
  const isFine = parkingType === 'fine'

  const showPermit = receipt ? parkingType === 'monthly' : !isFine

  function resetPermit() {
    if (!receipt) return
    for (const name of ['permit_number', 'permit_expires', 'recurring', 'recurrence_type']) {
      resetField(name)
    }
  }

  function validParkingDate(value) {
    // Match check_plausible_date on the server, independent of the browser time zone.
    const latest = addCalendarYears(new Date().toISOString().slice(0, 10), 50)
    return parseCalendarDate(value) && value >= '1900-01-01' && value <= latest
  }

  function validateExpiry(value, data) {
    if (!value) return !data.recurring || t('receiptReview.expiryRequired')
    return (validParkingDate(value) && value >= data.date) || t('receiptReview.invalidExpiry')
  }

  const markSaved = useUnsavedChanges(isDirty || prefill || receiptFile)

  const onSubmit = async (data) => {
    if (!review.beginSave()) return
    setIsSubmitting(true)
    setError('')
    
    try {
      const isFineEntry = data.parking_type === 'fine'
      const payload = withoutUnknownCurrency({
        ...(receipt ? reviewedParkingFields(data) : { ...data, recurring: isFineEntry ? false : data.recurring }),
        ...review.link,
        vehicle_id: parseInt(vehicleId),
        amount: parseFloat(data.amount),
        // Fine fields only apply to fines; a fine is never a recurring permit.
        fine_reason: isFineEntry ? (data.fine_reason || null) : null,
        fine_status: isFineEntry ? (data.fine_status || 'pending') : null,
      })
      
      if (receiptFile || receipt) {
        await saveExpenseWithReceipt({ resource: 'parking', editId,
          payload, config: mutation.options(), file: receiptFile, attachmentId: receipt?.attachmentId })
      } else if (isEditMode) {
        await parkingApi.update(editId, payload, mutation.options())
      } else {
        await parkingApi.create(payload, mutation.options())
      }

      if (!markSaved()) return
      navigate(`/vehicles/${vehicleId}`)
    } catch (err) {
      if (isOfflineWriteError(err)) {
        announceOfflineSaved(t)
        if (!markSaved()) return
        navigate(`/vehicles/${vehicleId}`)
        return
      }
      const body = err.response?.data
      review.unlock()
      setError((err.message === 'RECEIPT_ALREADY_QUEUED' && t('receiptReview.pending'))
        || (body?.message_key && t(body.message_key))
        || body?.error
        || err.message
        || t('addParking.error')
        || 'Failed to add parking entry')
    } finally {
      setIsSubmitting(false)
    }
  }
  
  // A record keeps the type it was saved with, also one this list does not offer for new records.
  const parkingTypes = withSavedOption([
    { value: 'street', label: t('parkingTypes.street') || 'Street Parking' },
    { value: 'garage', label: t('parkingTypes.garage') || 'Parking Garage' },
    { value: 'lot', label: t('parkingTypes.lot') || 'Parking Lot' },
    { value: 'monthly', label: t('parkingTypes.monthly') || 'Monthly Permit' },
    { value: 'airport', label: t('parkingTypes.airport') || 'Airport Parking' },
    { value: 'valet', label: t('parkingTypes.valet') || 'Valet' },
    { value: 'fine', label: t('parkingTypes.fine') || 'Parking Fine' },
    { value: 'other', label: t('parkingTypes.other') || 'Other' },
  ], entry?.parking_type, entry?.parking_type && SAVED_TYPE_LABELS[entry.parking_type] && t(SAVED_TYPE_LABELS[entry.parking_type]))

  return (
    <div className="pb-4">
      {/* Header */}
      <div className="bg-(--color-bg-card) border-b border-(--color-border) px-4 py-3 flex items-center gap-3">
        <button aria-label={t('common.close')} onClick={review.close} disabled={!!receipt && isSubmitting} className="btn-icon">
          {Icons.close}
        </button>
        <div className="flex-1">
          <h1 className="text-base font-semibold">
            {isEditMode ? (t('common.edit') || 'Edit') + ' ' + (t('expenses.parking') || 'Parking') : (t('addParking.title') || 'Add Parking')}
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
      
      <form onSubmit={handleSubmit(onSubmit)} onChange={review.onChange} className="p-4 space-y-4">
        {error && !receipt && (
          <div role="alert" className="bg-red-500/10 border border-red-500/20 text-red-500 px-4 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}
        
        {/* Vehicle Info */}
        <div className="card flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-purple-500/10 flex items-center justify-center text-purple-500">
            {Icons.parking}
          </div>
          <div className="flex-1">
            <p className="font-medium">{vehicle?.name}</p>
            <p className="text-xs text-(--color-text-secondary)">
              {vehicle?.make} {vehicle?.model} • {vehicle?.license_plate}
            </p>
          </div>
        </div>
        
        {receipt && <InvoiceSource prefill={prefill} />}
        <fieldset className="min-w-0 space-y-4" disabled={!!receipt && isSubmitting}>
        {/* Parking Details */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="parking_type" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addParking.parkingType') || 'Parking Type'} *
            </label>
            <select 
              id="parking_type"
              {...register('parking_type', { onChange: resetPermit, required: t('addParking.typeRequired') || 'Parking type is required' })}
              className="input"
            >
              <option value="">{t('addParking.selectType') || 'Select parking type'}</option>
              {parkingTypes.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            {errors.parking_type && (
              <p role="alert" className="text-xs text-red-500 mt-1">{errors.parking_type.message}</p>
            )}
          </div>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="date" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.date') || 'Date'} *
              </label>
              <input
                id="date"
                type="date"
                {...register('date', {
                  required: t('addParking.dateRequired') || 'Date is required',
                  validate: receipt ? value => validParkingDate(value) || t('validation.invalidDate') : undefined,
                })}
                className="input"
              />
              {receipt && errors.date && <p role="alert" className="text-xs text-red-500 mt-1">{errors.date.message}</p>}
            </div>
            
            <div>
              <label htmlFor="amount" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.amount') || 'Amount'} ({entryCurrencySymbol}) *
              </label>
              <input
                id="amount"
                type="number" inputMode="decimal"
                step="0.01"
                {...register('amount', {
                  ...review.rules.total_cost,
                  required: t('addParking.amountRequired') || 'Amount is required',
                  min: { value: lowestAmount(entry, prefill), message: t('addParking.invalidAmount') || 'Invalid amount' }
                })}
                className="input"
                placeholder="0.00"
              />
              {errors.amount && (
                <p role="alert" className="text-xs text-red-500 mt-1">{errors.amount.message}</p>
              )}
            </div>
          </div>
          
          <div>
            <label htmlFor="location" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addParking.location') || 'Location'}
            </label>
            <input
              id="location"
              maxLength={receipt ? 255 : undefined}
              type="text"
              {...register('location')}
              className="input"
              placeholder={t('addParking.locationPlaceholder') || 'Where did you park?'}
            />
          </div>
        </div>

        {/* Fine details — only for parking fines (F14) */}
        {isFine && (
          <div className="card space-y-4">
            <h3 className="text-sm font-medium text-(--color-text-secondary)">
              {t('addParking.fineDetails') || 'Fine Details'}
            </h3>

            <div>
              <label htmlFor="fine_reason" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.fineReason') || 'Reason'}
              </label>
              <input
                id="fine_reason"
                maxLength={receipt ? 255 : undefined}
                type="text"
                {...register('fine_reason')}
                className="input"
                placeholder={t('addParking.fineReasonPlaceholder') || 'e.g. Overstayed parking time'}
              />
            </div>

            <div>
              <label htmlFor="fine_status" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.fineStatus') || 'Status'}
              </label>
              <select id="fine_status" {...register('fine_status')} className="input">
                <option value="pending">{t('parking.pending') || 'Unpaid'}</option>
                <option value="contested">{t('parking.contested') || 'Contested'}</option>
                <option value="paid">{t('parking.paid') || 'Paid'}</option>
              </select>
            </div>

            <div className="bg-orange-500/5 border border-orange-500/20 rounded-xl p-3">
              <p className="text-xs text-orange-600 dark:text-orange-400">
                {t('addParking.fineNote') || 'Unpaid fines stay visible on the dashboard until marked as paid.'}
              </p>
            </div>
          </div>
        )}

        {/* Time */}
        {!isFine && (
        <div className="card space-y-4">
          <h3 className="text-sm font-medium text-(--color-text-secondary)">
            {t('addParking.duration') || 'Duration (Optional)'}
          </h3>
          
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="start_time" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.startTime') || 'Start Time'}
              </label>
              <input
                id="start_time"
                type="time"
                {...register('start_time')}
                className="input"
              />
            </div>
            
            <div>
              <label htmlFor="end_time" className="block text-xs text-(--color-text-muted) mb-1">
                {t('addParking.endTime') || 'End Time'}
              </label>
              <input
                id="end_time"
                type="time"
                {...register('end_time')}
                className="input"
              />
            </div>
          </div>
        </div>
        )}

        {/* A reviewed permit can have an expiry without a repeating payment. */}
        {showPermit && (
        <div className="card space-y-4">
          {!receipt && <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-purple-500/10 flex items-center justify-center text-purple-500">
                {Icons.recurring}
              </div>
              <div>
                <p className="font-medium text-sm">{t('recurring.parkingPermit') || 'Parking Permit/Subscription'}</p>
                <p className="text-xs text-(--color-text-muted)">
                  {t('recurring.parkingDescription') || 'For monthly permits or recurring parking subscriptions'}
                </p>
              </div>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                aria-label={t('recurring.parkingPermit')}
                type="checkbox"
                {...register('recurring')}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-gray-200 dark:bg-gray-700 peer-focus:outline-hidden rounded-full peer peer-checked:after:translate-x-full peer-checked:rtl:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:inset-s-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-purple-500"></div>
            </label>
          </div>}

          {(receipt || isRecurring) && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="permit_number" className="block text-xs text-(--color-text-muted) mb-1">
                    {t('recurring.permitNumber') || 'Permit Number'}
                  </label>
                  <input
                    id="permit_number"
                    maxLength={receipt ? 50 : undefined}
                    type="text"
                    {...register('permit_number')}
                    className="input"
                    placeholder={t('addParking.optional') || 'Optional'}
                  />
                </div>
                
                <div>
                  <label htmlFor="permit_expires" className="block text-xs text-(--color-text-muted) mb-1">
                    {t('recurring.expiresOn') || 'Expires On'}{receipt && isRecurring && ' *'}
                  </label>
                  <input
                    id="permit_expires"
                    type="date"
                    {...register('permit_expires', receipt ? { validate: validateExpiry } : undefined)}
                    className="input"
                  />
                  {errors.permit_expires && <p role="alert" className="text-xs text-red-500 mt-1">{errors.permit_expires.message}</p>}
                </div>
              </div>
          )}

          {receipt && (
            <label htmlFor="recurring" className="flex min-h-11 items-center gap-3 text-sm cursor-pointer">
              <input type="checkbox" id="recurring" className="w-5 h-5 shrink-0"
                {...register('recurring', { onChange: event => {
                  if (!event.target.checked) {
                    resetField('recurrence_type')
                    clearErrors('permit_expires')
                  }
                } })} />
              {t('receiptReview.repeatParking')}
            </label>
          )}

          {isRecurring && (
            <div className="space-y-4 pt-2 border-t border-(--color-border)">
              <div>
                <label htmlFor="recurrence_type" className="block text-xs text-(--color-text-muted) mb-1">
                  {t('recurring.frequency') || 'Renewal Frequency'}{receipt && ' *'}
                </label>
                <select
                  id="recurrence_type"
                  {...register('recurrence_type', receipt ? { required: t('receiptReview.frequencyRequired') } : undefined)}
                  className="input"
                >
                  {receipt && <option value="">{t('receiptReview.chooseFrequency')}</option>}
                  <option value="weekly">{t('recurring.weekly') || 'Weekly'}</option>
                  <option value="monthly">{t('recurring.monthly') || 'Monthly'}</option>
                  <option value="quarterly">{t('recurring.quarterly') || 'Quarterly (every 3 months)'}</option>
                  <option value="annual">{t('recurring.annual') || 'Annual (yearly)'}</option>
                </select>
                {errors.recurrence_type && <p role="alert" className="text-xs text-red-500 mt-1">{errors.recurrence_type.message}</p>}
              </div>
              
              <div className="bg-purple-500/5 border border-purple-500/20 rounded-xl p-3">
                <p className="text-xs text-purple-600 dark:text-purple-400">
                  <strong>{t('recurring.note') || 'Note'}:</strong> {t('recurring.parkingNote') || 'A reminder will be created to renew your parking permit before it expires.'}
                </p>
              </div>
            </div>
          )}
        </div>
        )}

        {/* Notes */}
        <div className="card space-y-4">
          <div>
            <label htmlFor="notes" className="block text-xs text-(--color-text-muted) mb-1">
              {t('addParking.notes') || 'Notes'}
            </label>
            <textarea
              id="notes"
              {...register('notes')}
              className="input resize-none"
              rows={2}
              placeholder={t('addParking.optionalNotes') || 'Optional notes...'}
            />
          </div>
        </div>
        
        {receipt && <InvoiceConfirmation kind={receipt.kind} review={review} error={error}
          busy={isSubmitting} spinner={Icons.spinner} />}
        </fieldset>

        {/* Receipt Upload */}
        {!receipt && <div className="card">
          <ReceiptUpload
            durableDraft
            selectedFile={receiptFile}
            onFileSelect={setReceiptFile}
            onFileRemove={() => setReceiptFile(null)}
            label={t('receipt.parkingReceipt') || 'Parking Receipt'}
            disabled={isSubmitting}
          />
        </div>}
      </form>
    </div>
  )
}
